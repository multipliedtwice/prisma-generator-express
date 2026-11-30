import { isPlainObject } from './misc'
import { hasWhereLikeRelationReference, hasOrderOrCursorRelationReference, relationLinkIssue } from './autoIncludePlanner'
import type { ModelRelationField, ModelRelationMap } from './autoIncludePlanner'

export type GuardedAutoIncludeStage = {
  relationPath: string
  parentPath: string
  relationName: string
  relationField: ModelRelationField
  stageArgs: Record<string, unknown>
  stageShape: Record<string, unknown>
  depth: number
}

export type GuardedAutoIncludePlan = {
  rootArgs: Record<string, unknown>
  rootShape: Record<string, unknown>
  stages: GuardedAutoIncludeStage[]
  internalFieldPaths: string[]
  unsupportedReason?: string
}

export type GuardedAutoIncludePlannerInput = {
  rootModelName: string
  models: Record<string, ModelRelationMap>
  effectiveReadBody: Record<string, unknown>
  shape: Record<string, unknown>
  maxDepth?: number
  maxStages?: number
}

export const DEFAULT_GUARDED_MAX_DEPTH = 3
export const DEFAULT_GUARDED_MAX_STAGES = 20

const ALLOWED_TO_ONE_STAGE_ARGS = new Set(['select', 'include', 'omit'])
const ALLOWED_TO_MANY_STAGE_ARGS = new Set([
  'select',
  'include',
  'omit',
  'where',
  'orderBy',
  'take',
  'skip',
  'cursor',
  'distinct',
])

function containsCountProjection(value: unknown): boolean {
  if (!isPlainObject(value)) return false
  if ('_count' in value) return true
  for (const child of Object.values(value)) {
    if (containsCountProjection(child)) return true
  }
  return false
}

function projectionHasCount(node: Record<string, unknown>): boolean {
  return (
    containsCountProjection(node.select) ||
    containsCountProjection(node.include)
  )
}

function logicalBranchMentionsField(sub: unknown, fieldName: string): boolean {
  if (!Array.isArray(sub)) return whereMentionsField(sub, fieldName)
  for (const item of sub) if (whereMentionsField(item, fieldName)) return true
  return false
}
function whereMentionsField(where: unknown, fieldName: string): boolean {
  if (!isPlainObject(where)) return false
  for (const key of Object.keys(where)) {
    if (key === fieldName) return true
    if (key === 'AND' || key === 'OR' || key === 'NOT') {
      const sub = where[key]
      if (logicalBranchMentionsField(sub, fieldName)) return true
    }
  }
  return false
}

function rejectIncludeOrOmit(
  node: Record<string, unknown>,
  label: string,
): string | null {
  if (isPlainObject(node.include)) {
    return label + ' uses include (guarded MVP supports select only)'
  }
  if (isPlainObject(node.omit)) {
    return label + ' uses omit (guarded MVP supports select only)'
  }
  return null
}

type WalkContext = {
  models: Record<string, ModelRelationMap>
  stages: GuardedAutoIncludeStage[]
  internalFieldPaths: string[]
  maxDepth: number
  maxStages: number
}

type WalkResult = {
  unsupportedReason?: string
  bodyProjectionAfterStrip?: Record<string, unknown>
  shapeProjectionAfterStrip?: Record<string, unknown>
}

function isRejectableWhere(value: unknown): boolean {
  return value !== undefined && !isPlainObject(value)
}

type Reason = string | null

type Check = () => Reason

const when =
  (test: () => boolean, reason: string): Check =>
  () =>
    test() ? reason : null

function firstFailure(checks: Check[]): WalkResult | null {
  for (const check of checks) {
    const reason = check()
    if (reason) return { unsupportedReason: reason }
  }
  return null
}

const stagesLimitIssue = (ctx: WalkContext): WalkResult | null =>
  ctx.stages.length >= ctx.maxStages
    ? { unsupportedReason: 'stages reached maxStages=' + ctx.maxStages }
    : null

function rootPreconditionIssue(
  ctx: WalkContext,
  modelName: string,
): WalkResult | null {
  const stagesIssue = stagesLimitIssue(ctx)
  if (stagesIssue) return stagesIssue
  if (!ctx.models[modelName]) {
    return {
      unsupportedReason: 'model ' + modelName + ' not in relation metadata',
    }
  }
  return null
}

function validateRoot(
  model: ModelRelationMap,
  parentBody: Record<string, unknown>,
  parentShape: Record<string, unknown>,
): WalkResult | null {
  return firstFailure([
    () => rejectIncludeOrOmit(parentBody, 'root body'),
    () => rejectIncludeOrOmit(parentShape, 'root shape'),
    when(
      () =>projectionHasCount(parentBody),
      '_count in root body not supported in guarded MVP',
    ),
    when(
      () =>projectionHasCount(parentShape),
      '_count in root shape not supported in guarded MVP',
    ),
    when(
      () =>isRejectableWhere(parentBody.where),
      'root body where must be a plain object',
    ),
    when(
      () =>isRejectableWhere(parentShape.where),
      'root shape where must be a plain object',
    ),
    when(
      () =>hasWhereLikeRelationReference(parentBody, model),
      'root body where/orderBy/cursor relation ref not supported',
    ),
    when(
      () =>hasWhereLikeRelationReference(parentShape, model),
      'root shape where/orderBy/cursor relation ref not supported',
    ),
  ])
}

type RelationBranch = {
  name: string
  bodyValue: unknown
  shapeValue: unknown
}

type RootProjection = {
  body: Record<string, unknown>
  shape: Record<string, unknown>
  branches: RelationBranch[]
}

const isDroppedValue = (value: unknown): boolean =>
  value === false || value === null || value === undefined

function copyRootEntry(
  acc: RootProjection,
  shapeProjection: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  acc.body[key] = value
  if (key in shapeProjection) {
    acc.shape[key] = shapeProjection[key]
  }
}

function collectRootEntry(
  model: ModelRelationMap,
  acc: RootProjection,
  shapeProjection: Record<string, unknown>,
  key: string,
  value: unknown,
): WalkResult | null {
  if (!model.relations[key] || isDroppedValue(value)) {
    copyRootEntry(acc, shapeProjection, key, value)
    return null
  }
  const shapeBranch = shapeProjection[key]
  if (shapeBranch === undefined) {
    return {
      unsupportedReason:
        'body projects relation "' +
        key +
        '" not present in guard shape at root',
    }
  }
  acc.branches.push({ name: key, bodyValue: value, shapeValue: shapeBranch })
  return null
}

function collectRootProjection(
  model: ModelRelationMap,
  acc: RootProjection,
  bodyProjection: Record<string, unknown>,
  shapeProjection: Record<string, unknown>,
): WalkResult | null {
  for (const [key, value] of Object.entries(bodyProjection)) {
    const failure = collectRootEntry(model, acc, shapeProjection, key, value)
    if (failure) return failure
  }
  return null
}

function validateGuardedRelationMetadata(
  ctx: WalkContext,
  relation: ModelRelationField,
  branch: RelationBranch,
): WalkResult | null {
  if (relation.direction === 'implicitM2M') {
    return {
      unsupportedReason: 'implicit many-to-many not supported in guarded MVP',
    }
  }
  const linkIssue = relationLinkIssue(relation)
  if (linkIssue) return linkIssue
  if (relation.parentLinkFields.length !== 1) {
    return {
      unsupportedReason:
        'composite link fields not supported for guarded stage ' +
        relation.name,
    }
  }
  if (!ctx.models[relation.type]) {
    return {
      unsupportedReason:
        'target model ' +
        relation.type +
        ' not in relation metadata for ' +
        branch.name,
    }
  }

  return null
}

const isTrueOrObject = (value: unknown): boolean =>
  value === true || isPlainObject(value)

function validateRelationValues(branch: RelationBranch): WalkResult | null {
  return firstFailure([
    when(
      () =>!isTrueOrObject(branch.bodyValue),
      'invalid relation projection body for ' + branch.name,
    ),
    when(
      () =>!isTrueOrObject(branch.shapeValue),
      'invalid relation projection shape for ' + branch.name,
    ),
  ])
}

function unsupportedArgReason(
  kind: string,
  args: Record<string, unknown>,
  allowedArgs: Set<string>,
  relation: ModelRelationField,
): Reason {
  for (const key of Object.keys(args)) {
    if (!allowedArgs.has(key)) {
      return (
        'unsupported ' +
        kind +
        ' arg "' +
        key +
        '" for ' +
        (relation.isList ? 'to-many' : 'to-one') +
        ' relation ' +
        relation.name
      )
    }
  }
  return null
}

function validateStageArgs(
  relation: ModelRelationField,
  bodyArgs: Record<string, unknown>,
  shapeArgs: Record<string, unknown>,
): WalkResult | null {
  const allowedArgs = relation.isList
    ? ALLOWED_TO_MANY_STAGE_ARGS
    : ALLOWED_TO_ONE_STAGE_ARGS
  return firstFailure([
    () => unsupportedArgReason('body', bodyArgs, allowedArgs, relation),
    () => unsupportedArgReason('shape', shapeArgs, allowedArgs, relation),
  ])
}

function validateStageProjection(
  relation: ModelRelationField,
  bodyArgs: Record<string, unknown>,
  shapeArgs: Record<string, unknown>,
): WalkResult | null {
  const name = relation.name
  const selectOnly = ' (guarded MVP supports select only)'
  const countSuffix = ' not supported in guarded MVP'
  return firstFailure([
    when(
      () =>isPlainObject(bodyArgs.include),
      'stage body uses include for ' + name + selectOnly,
    ),
    when(
      () =>isPlainObject(bodyArgs.omit),
      'stage body uses omit for ' + name + selectOnly,
    ),
    when(
      () =>isPlainObject(shapeArgs.include),
      'stage shape uses include for ' + name + selectOnly,
    ),
    when(
      () =>isPlainObject(shapeArgs.omit),
      'stage shape uses omit for ' + name + selectOnly,
    ),
    when(
      () =>projectionHasCount(bodyArgs),
      '_count in stage body for ' + name + countSuffix,
    ),
    when(
      () =>projectionHasCount(shapeArgs),
      '_count in stage shape for ' + name + countSuffix,
    ),
  ])
}

function validateStageFilters(
  targetModel: ModelRelationMap,
  relation: ModelRelationField,
  childKey: string,
  bodyArgs: Record<string, unknown>,
  shapeArgs: Record<string, unknown>,
): WalkResult | null {
  const name = relation.name
  const collisionSuffix = ' already mentions child link field "' + childKey + '"'
  return firstFailure([
    when(
      () =>isRejectableWhere(bodyArgs.where),
      'stage body where must be a plain object for ' + name,
    ),
    when(
      () =>isRejectableWhere(shapeArgs.where),
      'stage shape where must be a plain object for ' + name,
    ),
    when(
      () =>hasOrderOrCursorRelationReference(bodyArgs, targetModel),
      'stage body orderBy/cursor relation ref not supported for ' + name,
    ),
    when(
      () =>hasOrderOrCursorRelationReference(shapeArgs, targetModel),
      'stage shape orderBy/cursor relation ref not supported for ' + name,
    ),
    when(
      () =>whereMentionsField(bodyArgs.where, childKey),
      'FK collision: stage body where for ' + name + collisionSuffix,
    ),
    when(
      () =>whereMentionsField(shapeArgs.where, childKey),
      'FK collision: stage shape where for ' + name + collisionSuffix,
    ),
  ])
}

const toArgs = (value: unknown): Record<string, unknown> =>
  isPlainObject(value) ? value : {}

function planGuardedRelation(
  ctx: WalkContext,
  model: ModelRelationMap,
  acc: RootProjection,
  branch: RelationBranch,
): WalkResult | null {
  const stagesIssue = stagesLimitIssue(ctx)
  if (stagesIssue) return stagesIssue

  const relation = model.relations[branch.name]

  const metadataFailure = validateGuardedRelationMetadata(ctx, relation, branch)
  if (metadataFailure) return metadataFailure
  const valuesFailure = validateRelationValues(branch)
  if (valuesFailure) return valuesFailure

  const parentKey = relation.parentLinkFields[0]
  const childKey = relation.childLinkFields[0]

  if (acc.body[parentKey] !== true) {
    acc.body[parentKey] = true
    ctx.internalFieldPaths.push(parentKey)
  }
  if (acc.shape[parentKey] !== true) {
    acc.shape[parentKey] = true
  }

  const relationBodyArgs = toArgs(branch.bodyValue)
  const relationShapeArgs = toArgs(branch.shapeValue)

  const failure =
    validateStageArgs(relation, relationBodyArgs, relationShapeArgs) ||
    validateStageProjection(relation, relationBodyArgs, relationShapeArgs) ||
    validateStageFilters(
      ctx.models[relation.type],
      relation,
      childKey,
      relationBodyArgs,
      relationShapeArgs,
    )
  if (failure) return failure
  const stageArgs: Record<string, unknown> = { ...relationBodyArgs }
  const stageShape: Record<string, unknown> = { ...relationShapeArgs }

  injectChildFkIntoStageProjection(
    stageArgs,
    stageShape,
    childKey,
    branch.name,
    ctx.internalFieldPaths,
  )

  injectChildFkPermissionIntoStageShape(stageShape, childKey)

  ctx.stages.push({
    relationPath: branch.name,
    parentPath: '',
    relationName: branch.name,
    relationField: relation,
    stageArgs,
    stageShape,
    depth: 1,
  })
  return null
}

function selectProjections(
  parentBody: Record<string, unknown>,
  parentShape: Record<string, unknown>,
) {
  const bodyProjection = isPlainObject(parentBody.select)
    ? parentBody.select
    : null
  const shapeProjection = isPlainObject(parentShape.select)
    ? parentShape.select
    : null
  if (!bodyProjection || !shapeProjection) return null
  return { bodyProjection, shapeProjection }
}

function walkRoot(
  ctx: WalkContext,
  modelName: string,
  parentBody: Record<string, unknown>,
  parentShape: Record<string, unknown>,
): WalkResult {
  const preconditionIssue = rootPreconditionIssue(ctx, modelName)
  if (preconditionIssue) return preconditionIssue

  const model = ctx.models[modelName]
  const rootFailure = validateRoot(model, parentBody, parentShape)
  if (rootFailure) return rootFailure
  const projections = selectProjections(parentBody, parentShape)
  if (!projections) {
    return {}
  }
  const { bodyProjection, shapeProjection } = projections

  const acc: RootProjection = { body: {}, shape: {}, branches: [] }
  const projectionFailure = collectRootProjection(
    model,
    acc,
    bodyProjection,
    shapeProjection,
  )
  if (projectionFailure) return projectionFailure
  for (const branch of acc.branches) {
    const failure = planGuardedRelation(ctx, model, acc, branch)
    if (failure) return failure
  }
  return {
    bodyProjectionAfterStrip: acc.body,
    shapeProjectionAfterStrip: acc.shape,
  }
}

function injectChildFkIntoStageProjection(
  stageArgs: Record<string, unknown>,
  stageShape: Record<string, unknown>,
  childKey: string,
  relationPath: string,
  internalFieldPaths: string[],
): void {
  const bodySelect = stageArgs.select
  const shapeSelect = stageShape.select

  if (isPlainObject(bodySelect)) {
    if ((bodySelect as Record<string, unknown>)[childKey] !== true) {
      const next: Record<string, unknown> = { ...bodySelect, [childKey]: true }
      stageArgs.select = next
      internalFieldPaths.push(relationPath + '.' + childKey)
    }
  }

  if (isPlainObject(shapeSelect)) {
    if ((shapeSelect as Record<string, unknown>)[childKey] !== true) {
      const next: Record<string, unknown> = { ...shapeSelect, [childKey]: true }
      stageShape.select = next
    }
  }
}

function injectChildFkPermissionIntoStageShape(
  stageShape: Record<string, unknown>,
  childKey: string,
): void {
  const existingWhere = stageShape.where
  const nextWhere: Record<string, unknown> = isPlainObject(existingWhere)
    ? { ...existingWhere }
    : {}
  nextWhere[childKey] = { in: true }
  stageShape.where = nextWhere
}

export function planGuardedAutoInclude(
  input: GuardedAutoIncludePlannerInput,
): GuardedAutoIncludePlan {
  const maxDepth = input.maxDepth ?? DEFAULT_GUARDED_MAX_DEPTH
  const maxStages = input.maxStages ?? DEFAULT_GUARDED_MAX_STAGES

  const ctx: WalkContext = {
    models: input.models,
    stages: [],
    internalFieldPaths: [],
    maxDepth,
    maxStages,
  }

  const result = walkRoot(
    ctx,
    input.rootModelName,
    input.effectiveReadBody,
    input.shape,
  )

  if (result.unsupportedReason) {
    return {
      rootArgs: input.effectiveReadBody,
      rootShape: input.shape,
      stages: [],
      internalFieldPaths: [],
      unsupportedReason:
        'guarded auto-progressive fallback: ' + result.unsupportedReason,
    }
  }

  const rootArgs: Record<string, unknown> = { ...input.effectiveReadBody }
  const rootShape: Record<string, unknown> = { ...input.shape }

  if (result.bodyProjectionAfterStrip) {
    rootArgs.select = result.bodyProjectionAfterStrip
    delete rootArgs.include
    delete rootArgs.omit
  }

  if (result.shapeProjectionAfterStrip) {
    rootShape.select = result.shapeProjectionAfterStrip
    delete rootShape.include
    delete rootShape.omit
  }

  return {
    rootArgs,
    rootShape,
    stages: ctx.stages,
    internalFieldPaths: ctx.internalFieldPaths,
  }
}
