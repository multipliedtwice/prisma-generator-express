import { isPlainObject } from './misc'

export type ModelRelationDirection =
  | 'parentOwnsFk'
  | 'childOwnsFk'
  | 'implicitM2M'

export type ModelRelationField = {
  name: string
  type: string
  isList: boolean
  isRequired: boolean
  direction: ModelRelationDirection
  parentLinkFields: string[]
  childLinkFields: string[]
}

export type ModelRelationMap = {
  name: string
  delegateKey: string
  scalarFields: string[]
  relations: Record<string, ModelRelationField>
}

export type AutoIncludeStage = {
  relationPath: string
  parentPath: string
  relationName: string
  relationField: ModelRelationField
  stageArgs: Record<string, unknown>
  depth: number
}

export type AutoIncludePlan = {
  rootArgs: Record<string, unknown>
  stages: AutoIncludeStage[]
  internalFieldPaths: string[]
  unsupportedReason?: string
}

export type AutoIncludePlannerInput = {
  rootModelName: string
  models: Record<string, ModelRelationMap>
  args: Record<string, unknown>
  maxDepth?: number
  maxStages?: number
}

export const DEFAULT_AUTO_INCLUDE_MAX_DEPTH = 3
export const DEFAULT_AUTO_INCLUDE_MAX_STAGES = 20

const ALLOWED_TO_ONE_ARGS = new Set(['select', 'include', 'omit'])
const ALLOWED_TO_MANY_ARGS = new Set([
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

function isPubliclySelected(
  projection: Record<string, unknown>,
  field: string,
): boolean {
  return projection[field] === true
}

function hasCountKey(value: unknown): boolean {
  if (!isPlainObject(value)) return false
  return '_count' in value
}

export function hasOrderOrCursorRelationReference(
  args: Record<string, unknown>,
  model: ModelRelationMap,
): boolean {
  const anyOrderByHasRelation = (v: unknown): boolean => {
    const list = Array.isArray(v) ? v : [v]
    for (const ob of list) {
      if (!isPlainObject(ob)) continue
      for (const key of Object.keys(ob)) if (model.relations[key]) return true
    }
    return false
  }

  if (args.orderBy && anyOrderByHasRelation(args.orderBy)) return true
  if (isPlainObject(args.cursor)) {
    for (const key of Object.keys(args.cursor)) {
      if (model.relations[key]) return true
    }
  }
  return false
}
export function hasWhereLikeRelationReference(
  args: Record<string, unknown>,
  model: ModelRelationMap,
): boolean {
  function hasRelationInLogicalBranch(sub: unknown): boolean {
    if (!Array.isArray(sub)) return hasRelationKeysInObj(sub)
    for (const item of sub) if (hasRelationKeysInObj(item)) return true
    return false
  }
  const hasRelationKeysInObj = (obj: unknown): boolean => {
    if (!isPlainObject(obj)) return false
    for (const key of Object.keys(obj)) {
      if (model.relations[key]) return true
      if (key === 'AND' || key === 'OR' || key === 'NOT') {
        const sub = obj[key]
        if (hasRelationInLogicalBranch(sub)) return true
      }
    }
    return false
  }

  if (hasRelationKeysInObj(args.where)) return true
  return hasOrderOrCursorRelationReference(args, model)
}

type WalkContext = {
  models: Record<string, ModelRelationMap>
  stages: AutoIncludeStage[]
  internalFieldPaths: string[]
  maxDepth: number
  maxStages: number
}

type WalkResult = {
  unsupportedReason?: string
  projectionAfterStrip?: Record<string, unknown>
}

export function relationLinkIssue(relation: ModelRelationField): WalkResult | null {
  if (
    relation.parentLinkFields.length === 0 ||
    relation.childLinkFields.length === 0
  ) {
    return {
      unsupportedReason: 'ambiguous relation metadata for ' + relation.name,
    }
  }
  if (relation.parentLinkFields.length !== relation.childLinkFields.length) {
    return {
      unsupportedReason: 'mismatched link field counts for ' + relation.name,
    }
  }
  return null
}
const stagesLimitIssue = (ctx: WalkContext): WalkResult | null =>
  ctx.stages.length >= ctx.maxStages
    ? { unsupportedReason: 'stages reached maxStages=' + ctx.maxStages }
    : null

function walkPreconditionIssue(
  ctx: WalkContext,
  modelName: string,
  depth: number,
): WalkResult | null {
  if (depth >= ctx.maxDepth) {
    return {
      unsupportedReason: 'nested depth reached maxDepth=' + ctx.maxDepth,
    }
  }
  const stagesIssue = stagesLimitIssue(ctx)
  if (stagesIssue) return stagesIssue
  if (!ctx.models[modelName]) {
    return {
      unsupportedReason: 'model ' + modelName + ' not in relation metadata',
    }
  }
  return null
}

function validateProjectionRequest(
  parentArgs: Record<string, unknown>,
  model: ModelRelationMap,
): WalkResult | null {
  const { select, include, omit } = parentArgs
  if (isPlainObject(select) && isPlainObject(include)) {
    return { unsupportedReason: 'select+include at same level' }
  }
  if (isPlainObject(select) && isPlainObject(omit)) {
    return { unsupportedReason: 'select+omit at same level' }
  }
  if (hasCountKey(select) || hasCountKey(include)) {
    return { unsupportedReason: '_count not supported in MVP' }
  }
  if (hasWhereLikeRelationReference(parentArgs, model)) {
    return {
      unsupportedReason:
        'relation used in where/orderBy/cursor is not supported in MVP',
    }
  }

  return null
}

function prepareProjection(parentArgs: Record<string, unknown>) {
  const { select, include, omit } = parentArgs
  const projection = isPlainObject(select)
    ? select
    : isPlainObject(include)
      ? include
      : null
  if (!projection) {
    return null
  }

  const isSelectMode = isPlainObject(select)
  const localOmit = isPlainObject(omit) ? omit : null
  return { projection, isSelectMode, localOmit }
}

function splitProjection(
  model: ModelRelationMap,
  projection: Record<string, unknown>,
  isSelectMode: boolean,
) {
  const updatedProjection: Record<string, unknown> = {}

  const relationBranches: Array<{ name: string; value: unknown }> = []

  for (const [key, value] of Object.entries(projection)) {
    if (!model.relations[key]) {
      updatedProjection[key] = value
      continue
    }
    if (value === false || value === null || value === undefined) {
      if (isSelectMode) {
        updatedProjection[key] = value
      }
      continue
    }
    relationBranches.push({ name: key, value })
  }

  return { updatedProjection, relationBranches }
}

type RelationBranch = { name: string; value: unknown }

type RelationScope = {
  ctx: WalkContext
  model: ModelRelationMap
  parentPath: string
  depth: number
  projection: Record<string, unknown>
  updatedProjection: Record<string, unknown>
  isSelectMode: boolean
  localOmit: Record<string, unknown> | null
}

const joinPath = (parentPath: string, name: string): string =>
  parentPath ? parentPath + '.' + name : name

function validateRelationMetadata(
  scope: RelationScope,
  relation: ModelRelationField,
  branch: RelationBranch,
): WalkResult | null {
  if (relation.direction === 'implicitM2M') {
    return { unsupportedReason: 'implicit many-to-many not supported in MVP' }
  }
  const linkIssue = relationLinkIssue(relation)
  if (linkIssue) return linkIssue
  if (!scope.ctx.models[relation.type]) {
    return {
      unsupportedReason:
        'target model ' +
        relation.type +
        ' not in relation metadata for ' +
        (scope.parentPath ? scope.parentPath + '.' : '') +
        branch.name,
    }
  }

  return null
}

function validateParentLinks(
  scope: RelationScope,
  relation: ModelRelationField,
): WalkResult | null {
  const { localOmit, parentPath } = scope
  for (const linkField of relation.parentLinkFields) {
    if (localOmit && localOmit[linkField] === true) {
      const where = parentPath ? parentPath + '.' : 'root.'
      return {
        unsupportedReason:
          'required parent link field omitted: ' + where + linkField,
      }
    }
  }

  return null
}

function includeParentLinks(
  scope: RelationScope,
  relation: ModelRelationField,
): void {
  const { ctx, isSelectMode, projection, updatedProjection, parentPath } = scope
  for (const linkField of relation.parentLinkFields) {
    if (isSelectMode && !isPubliclySelected(projection, linkField)) {
      updatedProjection[linkField] = true
      ctx.internalFieldPaths.push(joinPath(parentPath, linkField))
    }
  }
}

function validateRelationArgs(
  ctx: WalkContext,
  relation: ModelRelationField,
  relationArgs: Record<string, unknown>,
): WalkResult | null {
  const allowedArgs = relation.isList
    ? ALLOWED_TO_MANY_ARGS
    : ALLOWED_TO_ONE_ARGS
  for (const key of Object.keys(relationArgs)) {
    if (!allowedArgs.has(key)) {
      return {
        unsupportedReason:
          'unsupported arg "' +
          key +
          '" for ' +
          (relation.isList ? 'to-many' : 'to-one') +
          ' relation ' +
          relation.name,
      }
    }
  }

  const targetModel = ctx.models[relation.type]
  if (hasWhereLikeRelationReference(relationArgs, targetModel)) {
    return {
      unsupportedReason:
        'nested relation used in where/orderBy/cursor for ' +
        relation.name +
        ' is not supported in MVP',
    }
  }

  return null
}

function planNestedProjection(
  scope: RelationScope,
  relation: ModelRelationField,
  relationPath: string,
  relationArgs: Record<string, unknown>,
  stageIndex: number,
): WalkResult | null {
  const { ctx, depth } = scope
  const hasNestedProjection =
    isPlainObject(relationArgs.select) ||
    isPlainObject(relationArgs.include) ||
    isPlainObject(relationArgs.omit)

  if (!hasNestedProjection) return null

  const nested = walk(ctx, relation.type, relationPath, relationArgs, depth + 1)
  if (nested.unsupportedReason) return nested

  if (nested.projectionAfterStrip) {
    ctx.stages[stageIndex].stageArgs.select = nested.projectionAfterStrip
  }
  if (isPlainObject(relationArgs.omit)) {
    ctx.stages[stageIndex].stageArgs.omit = relationArgs.omit
  }
  return null
}

function planRelation(
  scope: RelationScope,
  branch: RelationBranch,
): WalkResult | null {
  const { ctx, parentPath, depth } = scope
  const stagesIssue = stagesLimitIssue(ctx)
  if (stagesIssue) return stagesIssue

  const relation = scope.model.relations[branch.name]

  const metadataFailure = validateRelationMetadata(scope, relation, branch)
  if (metadataFailure) return metadataFailure
  if (branch.value !== true && !isPlainObject(branch.value)) {
    return {
      unsupportedReason:
        'invalid relation projection value for ' +
        branch.name +
        ' (expected true or plain object)',
    }
  }

  const linkFailure = validateParentLinks(scope, relation)
  if (linkFailure) return linkFailure
  includeParentLinks(scope, relation)
  const relationArgs: Record<string, unknown> =
    branch.value === true ? {} : branch.value

  const argsFailure = validateRelationArgs(ctx, relation, relationArgs)
  if (argsFailure) return argsFailure
  const relationPath = joinPath(parentPath, branch.name)

  const { select: _s, include: _i, omit: _o, ...stageArgs } = relationArgs

  const stageIndex = ctx.stages.length

  ctx.stages.push({
    relationPath,
    parentPath,
    relationName: branch.name,
    relationField: relation,
    stageArgs,
    depth: depth + 1,
  })

  return planNestedProjection(scope, relation, relationPath, relationArgs, stageIndex)
}

function walk(
  ctx: WalkContext,
  modelName: string,
  parentPath: string,
  parentArgs: Record<string, unknown>,
  depth: number,
): WalkResult {
  const preconditionIssue = walkPreconditionIssue(ctx, modelName, depth)
  if (preconditionIssue) return preconditionIssue

  const model = ctx.models[modelName]
  const projectionFailure = validateProjectionRequest(parentArgs, model)
  if (projectionFailure) return projectionFailure
  const prepared = prepareProjection(parentArgs)
  if (!prepared) return {}
  const { projection, isSelectMode, localOmit } = prepared
  const { updatedProjection, relationBranches } = splitProjection(
    model,
    projection,
    isSelectMode,
  )
  const projectionAfterStrip = isSelectMode ? updatedProjection : undefined
  const scope: RelationScope = {
    ctx,
    model,
    parentPath,
    depth,
    projection,
    updatedProjection,
    isSelectMode,
    localOmit,
  }
  for (const branch of relationBranches) {
    const failure = planRelation(scope, branch)
    if (failure) return failure
  }
  return { projectionAfterStrip }
}

export function planAutoInclude(
  input: AutoIncludePlannerInput,
): AutoIncludePlan {
  const maxDepth = input.maxDepth ?? DEFAULT_AUTO_INCLUDE_MAX_DEPTH
  const maxStages = input.maxStages ?? DEFAULT_AUTO_INCLUDE_MAX_STAGES

  const ctx: WalkContext = {
    models: input.models,
    stages: [],
    internalFieldPaths: [],
    maxDepth,
    maxStages,
  }

  const result = walk(ctx, input.rootModelName, '', input.args, 0)

  if (result.unsupportedReason) {
    return {
      rootArgs: input.args,
      stages: [],
      internalFieldPaths: [],
      unsupportedReason:
        'auto-progressive fallback: ' + result.unsupportedReason,
    }
  }

  const rootArgs: Record<string, unknown> = { ...input.args }
  const rootModel = input.models[input.rootModelName]

  if (result.projectionAfterStrip) {
    rootArgs.select = result.projectionAfterStrip
    delete rootArgs.include
  } else if (rootModel && isPlainObject(input.args.include)) {
    const stripped = Object.fromEntries(
      Object.entries(input.args.include).filter(
        ([k]) => !rootModel.relations[k],
      ),
    )
    if (Object.keys(stripped).length > 0) {
      rootArgs.include = stripped
    } else {
      delete rootArgs.include
    }
  }

  return {
    rootArgs,
    stages: ctx.stages,
    internalFieldPaths: ctx.internalFieldPaths,
  }
}
