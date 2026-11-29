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
function walk(
  ctx: WalkContext,
  modelName: string,
  parentPath: string,
  parentArgs: Record<string, unknown>,
  depth: number,
): WalkResult {
  if (depth >= ctx.maxDepth) {
    return {
      unsupportedReason: 'nested depth reached maxDepth=' + ctx.maxDepth,
    }
  }
  if (ctx.stages.length >= ctx.maxStages) {
    return { unsupportedReason: 'stages reached maxStages=' + ctx.maxStages }
  }

  const model = ctx.models[modelName]
  if (!model) {
    return {
      unsupportedReason: 'model ' + modelName + ' not in relation metadata',
    }
  }

  const select = parentArgs.select
  const include = parentArgs.include
  const omit = parentArgs.omit

  function validateProjectionRequest(): WalkResult | null {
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
  const projectionFailure = validateProjectionRequest()
  if (projectionFailure) return projectionFailure
  function prepareProjection() {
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
  const prepared = prepareProjection()
  if (!prepared) return {}
  const { projection, isSelectMode, localOmit } = prepared
  function splitProjection(projection: Record<string, unknown>) {
    const updatedProjection: Record<string, unknown> = {}

    const relationBranches: Array<{ name: string; value: unknown }> = []

    for (const [key, value] of Object.entries(projection)) {
      if (model.relations[key]) {
        if (value === false || value === null || value === undefined) {
          if (isSelectMode) {
            updatedProjection[key] = value
          }
          continue
        }
        relationBranches.push({ name: key, value })
      } else {
        updatedProjection[key] = value
      }
    }

    return { updatedProjection, relationBranches }
  }
  const { updatedProjection, relationBranches } = splitProjection(projection)
  if (relationBranches.length === 0) {
    return {
      projectionAfterStrip: isSelectMode ? updatedProjection : undefined,
    }
  }

  function planRelation(branch: { name: string; value: unknown }, projection: Record<string, unknown>): WalkResult | null {
    if (ctx.stages.length >= ctx.maxStages) {
      return { unsupportedReason: 'stages reached maxStages=' + ctx.maxStages }
    }

    const relation = model.relations[branch.name]

    function validateRelationMetadata(): WalkResult | null {
      if (relation.direction === 'implicitM2M') {
        return { unsupportedReason: 'implicit many-to-many not supported in MVP' }
      }
      const linkIssue = relationLinkIssue(relation)
      if (linkIssue) return linkIssue
      if (!ctx.models[relation.type]) {
        return {
          unsupportedReason:
            'target model ' +
            relation.type +
            ' not in relation metadata for ' +
            (parentPath ? parentPath + '.' : '') +
            branch.name,
        }
      }

      return null
    }
    const metadataFailure = validateRelationMetadata()
    if (metadataFailure) return metadataFailure
    if (branch.value !== true && !isPlainObject(branch.value)) {
      return {
        unsupportedReason:
          'invalid relation projection value for ' +
          branch.name +
          ' (expected true or plain object)',
      }
    }

    function validateParentLinks(): WalkResult | null {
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
    const linkFailure = validateParentLinks()
    if (linkFailure) return linkFailure
    function includeParentLinks(): void {
      for (const linkField of relation.parentLinkFields) {
        if (isSelectMode && !isPubliclySelected(projection, linkField)) {
          updatedProjection[linkField] = true
          const fullPath = parentPath ? parentPath + '.' + linkField : linkField
          ctx.internalFieldPaths.push(fullPath)
        }
      }

    }
    includeParentLinks()
    const relationArgs: Record<string, unknown> =
      branch.value === true ? {} : branch.value

    function validateRelationArgs(): WalkResult | null {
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
    const argsFailure = validateRelationArgs()
    if (argsFailure) return argsFailure
    const relationPath = parentPath
      ? parentPath + '.' + branch.name
      : branch.name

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

    function planNestedProjection(): WalkResult | null {
      const hasNestedProjection =
        isPlainObject(relationArgs.select) ||
        isPlainObject(relationArgs.include) ||
        isPlainObject(relationArgs.omit)

      if (hasNestedProjection) {
        const nested = walk(
          ctx,
          relation.type,
          relationPath,
          relationArgs,
          depth + 1,
        )
        if (nested.unsupportedReason) return nested

        if (nested.projectionAfterStrip) {
          ctx.stages[stageIndex].stageArgs.select = nested.projectionAfterStrip
        }
        if (isPlainObject(relationArgs.omit)) {
          ctx.stages[stageIndex].stageArgs.omit = relationArgs.omit
        }
      }
      return null
    }
    const nestedFailure = planNestedProjection()
    if (nestedFailure) return nestedFailure
    return null
  }
  for (const branch of relationBranches) {
    const failure = planRelation(branch, projection)
    if (failure) return failure
  }
  return { projectionAfterStrip: isSelectMode ? updatedProjection : undefined }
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
