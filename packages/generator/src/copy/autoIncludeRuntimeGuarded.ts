import type { Request, Response } from 'express'
import { HttpError, LOG_PREFIX, mapError } from './errorMapper'
import {
  sendSSEField,
  sendSSEResult,
  sendSSEError,
  sendSSEProgress,
  runSingleResultSSE,
  safeSendError,
  withSSE,
} from './sse'
import {
  getDelegate,
  getExtendedClient,
  type OperationContext,
} from './operationRuntime'
import { isPlainObject } from './misc'
import { mapLimited } from './concurrency'
import {
  planGuardedAutoInclude,
  type GuardedAutoIncludePlan,
  type GuardedAutoIncludeStage,
} from './autoIncludePlannerGuarded'
import type { ModelRelationMap } from './autoIncludePlanner'
import { createClientGoneChecker, buildPublicForStage, startAutoIncludeRoot, handleAutoIncludeFallback, prepareAutoIncludeRoot } from './autoIncludeShared'
import type { AutoIncludeProgressiveVariantConfig } from './routeConfig'

const STAGE_CONCURRENCY = 4

type GuardedBaseOp =
  | 'findUnique'
  | 'findUniqueOrThrow'
  | 'findFirst'
  | 'findFirstOrThrow'

const GUARDED_BASE_OPS = new Set<string>([
  'findUnique',
  'findUniqueOrThrow',
  'findFirst',
  'findFirstOrThrow',
])

export function isGuardedAutoIncludeBaseOp(op: string): op is GuardedBaseOp {
  return GUARDED_BASE_OPS.has(op)
}

export type RunGuardedAutoIncludeOptions = {
  req: Request
  res: Response
  ctx: OperationContext
  args: Record<string, unknown>
  baseOp: GuardedBaseOp
  modelName: string
  delegateKey: string
  models: Record<string, ModelRelationMap>
  variantConfig: AutoIncludeProgressiveVariantConfig
  coreQueryFn: () => Promise<unknown>
  signal?: AbortSignal
}

type GuardedDelegate = {
  resolve: (body?: unknown) => {
    shape: Record<string, unknown>
    body: Record<string, unknown>
    effectiveReadBody: Record<string, unknown>
    matchedKey: string
    wasDynamic: boolean
  }
  findFirst: (args?: unknown) => Promise<unknown>
  findFirstOrThrow: (args?: unknown) => Promise<unknown>
  findUnique: (args?: unknown) => Promise<unknown>
  findUniqueOrThrow: (args?: unknown) => Promise<unknown>
  findMany: (args?: unknown) => Promise<unknown>
}

function guarded(
  delegate: unknown,
  shape: Record<string, unknown>,
  caller: string | undefined,
): GuardedDelegate {
  const d = delegate as {
    guard?: (shape: Record<string, unknown>, caller?: string) => unknown
  }
  if (typeof d.guard !== 'function') {
    throw new HttpError(
      500,
      'Guarded auto-include requires prisma-guard extension on PrismaClient.',
    )
  }
  return d.guard(shape, caller) as GuardedDelegate
}

function hasClientProjection(body: unknown): boolean {
  if (!isPlainObject(body)) return false
  return 'select' in body || 'include' in body || 'omit' in body
}

async function runRootQuery(
  extended: unknown,
  delegateKey: string,
  rootShape: Record<string, unknown>,
  rootArgs: Record<string, unknown>,
  baseOp: GuardedBaseOp,
  caller: string | undefined,
): Promise<unknown> {
  const rootDelegate = getDelegate(extended, delegateKey)
  const g = guarded(rootDelegate, rootShape, caller)
  return g[baseOp](rootArgs)
}

const emptyForRelation = (rel: GuardedAutoIncludeStage['relationField']): unknown =>
  rel.isList ? [] : null

function buildGuardedStageArgs(
  stage: GuardedAutoIncludeStage,
  childKey: string,
  linkVal: unknown,
): Record<string, unknown> {
  const stageArgs: Record<string, unknown> = { ...stage.stageArgs }

  if (stageArgs.where !== undefined && !isPlainObject(stageArgs.where)) {
    throw new HttpError(
      500,
      'Invalid guarded stage where for ' + stage.relationPath,
    )
  }

  const existingWhere = isPlainObject(stageArgs.where) ? stageArgs.where : {}
  stageArgs.where = {
    ...existingWhere,
    [childKey]: { in: [linkVal] },
  }
  return stageArgs
}

async function runStage(
  base: unknown,
  models: Record<string, ModelRelationMap>,
  stage: GuardedAutoIncludeStage,
  parentValue: unknown,
  caller: string | undefined,
): Promise<unknown> {
  const rel = stage.relationField
  const parentKey = rel.parentLinkFields[0]
  const childKey = rel.childLinkFields[0]

  if (!isPlainObject(parentValue)) {
    return emptyForRelation(rel)
  }

  const linkVal = parentValue[parentKey]
  if (linkVal === undefined || linkVal === null) {
    return emptyForRelation(rel)
  }

  const targetModel = models[rel.type]
  if (!targetModel) {
    throw new HttpError(
      500,
      'Target model not in relation metadata: ' + rel.type,
    )
  }

  const stageArgs = buildGuardedStageArgs(stage, childKey, linkVal)

  const stageDelegate = getDelegate(base, targetModel.delegateKey)
  const g = guarded(stageDelegate, stage.stageShape, caller)

  if (rel.isList) {
    return g.findMany(stageArgs)
  }
  return g.findFirst(stageArgs)
}

function finishGuardedResponse(
  res: Response,
  publicState: Record<string, unknown>,
  stageErrorMessage: string | null,
  isClientGone: () => boolean,
): void {
  if (isClientGone()) return

  if (stageErrorMessage) {
    safeSendError(res, stageErrorMessage)
    return
  }

  if (res.writableEnded || res.destroyed) return
  sendSSEResult(res, publicState)
}

async function runGuardedStages(args: {
  options: RunGuardedAutoIncludeOptions
  plan: GuardedAutoIncludePlan
  internal: Record<string, unknown>
  publicState: Record<string, unknown>
  isClientGone: () => boolean
}): Promise<void> {
  const { options, plan, internal, publicState, isClientGone } = args
  const { res, ctx, models, signal } = options
  const caller = ctx.guardCaller

  let completed = 0
  let stageErrorMessage: string | null = null
  const isAborted = () =>
    stageErrorMessage !== null ||
    signal?.aborted === true ||
    res.writableEnded ||
    res.destroyed

  async function processGuardedStage(stage: GuardedAutoIncludeStage): Promise<void> {
    if (isAborted()) return
    try {
      const stageResult = await runStage(
        ctx.prisma,
        models,
        stage,
        internal,
        caller,
      )

      if (isAborted()) return

      internal[stage.relationName] = stageResult
      const publicVal = buildPublicForStage(
        stageResult,
        plan.internalFieldPaths,
        stage.relationPath,
      )
      publicState[stage.relationName] = publicVal

      const okField = sendSSEField(res, stage.relationName, publicVal)
      if (!okField) return
    } catch (err) {
      if (isAborted()) return
      console.error(
        LOG_PREFIX,
        'guarded stage failed:',
        stage.relationPath,
        err,
      )
      stageErrorMessage = mapError(err).message
      return
    }

    if (isAborted()) return
    completed++
    const okProg = sendSSEProgress(
      res,
      stage.relationPath,
      completed,
      plan.stages.length,
    )
    if (!okProg) return
  }
  await mapLimited(plan.stages, STAGE_CONCURRENCY, processGuardedStage)

  finishGuardedResponse(res, publicState, stageErrorMessage, isClientGone)
}

async function runGuardedAutoIncludeSingle(
  options: RunGuardedAutoIncludeOptions,
  plan: GuardedAutoIncludePlan,
  extended: unknown,
): Promise<void> {
  const { res, ctx, baseOp, delegateKey, signal } = options
  const caller = ctx.guardCaller
  const isClientGone = createClientGoneChecker(res, signal)

  await withSSE({ res, signal, label: 'guarded-single' }, async () => {
    if (isClientGone()) return

    let rootResult: unknown
    try {
      rootResult = await runRootQuery(
        extended,
        delegateKey,
        plan.rootShape,
        plan.rootArgs,
        baseOp,
        caller,
      )
    } catch (err) {
      if (isClientGone()) return
      console.error(LOG_PREFIX, 'guarded root query failed:', err)
      sendSSEError(res, mapError(err).message)
      return
    }

    if (isClientGone()) return

    if (rootResult === null || !isPlainObject(rootResult)) {
      sendSSEResult(res, rootResult)
      return
    }

    const { internal, publicRoot, publicState } = prepareAutoIncludeRoot(rootResult, plan)
    if (!startAutoIncludeRoot(res, publicRoot, isClientGone, plan)) return

    await runGuardedStages({ options, plan, internal, publicState, isClientGone })
  })
}

export async function runGuardedAutoIncludeProgressive(
  options: RunGuardedAutoIncludeOptions,
): Promise<void> {
  if (hasClientProjection(options.args)) {
    return handleAutoIncludeFallback(
      options,
      'guarded auto-progressive fallback: client projection rejected under guarded MVP',
    )
  }

  const guardShape = options.ctx.guardShape
  if (!guardShape) {
    return handleAutoIncludeFallback(
      options,
      'guarded auto-progressive fallback: guardShape missing',
    )
  }

  let extended: unknown
  try {
    extended = await getExtendedClient(options.ctx)
  } catch (err) {
    return handleAutoIncludeFallback(
      options,
      'guarded auto-progressive fallback: getExtendedClient failed: ' +
        mapError(err).message,
    )
  }

  let resolved: {
    shape: Record<string, unknown>
    body: Record<string, unknown>
    effectiveReadBody: Record<string, unknown>
  }
  try {
    const rootDelegate = getDelegate(extended, options.delegateKey)
    const g = guarded(rootDelegate, guardShape, options.ctx.guardCaller)
    resolved = g.resolve(options.args)
  } catch (err) {
    return handleAutoIncludeFallback(
      options,
      'guarded auto-progressive fallback: resolve failed: ' +
        mapError(err).message,
    )
  }

  const plan = planGuardedAutoInclude({
    rootModelName: options.modelName,
    models: options.models,
    effectiveReadBody: resolved.effectiveReadBody,
    shape: resolved.shape,
  })

  if (plan.unsupportedReason) {
    return handleAutoIncludeFallback(options, plan.unsupportedReason)
  }

  if (plan.stages.length === 0) {
    return runSingleResultSSE({
      req: options.req,
      res: options.res,
      coreQueryFn: options.coreQueryFn,
    })
  }

  return runGuardedAutoIncludeSingle(options, plan, extended)
}
