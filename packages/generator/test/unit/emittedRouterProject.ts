import {
  copyFile,
  readFile,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import prettier from 'prettier'
import type { DMMF } from '@prisma/generator-helper'
import { generateModelMetadata } from '../../src/generators/generateModelMetadata'
import { generateModelCore } from '../../src/generators/generateOperationCore'
import { generateHonoHandler } from '../../src/generators/generateHonoHandler'
import { generateFastifyHandler } from '../../src/generators/generateFastifyHandler'
import { generateUnifiedHandler } from '../../src/generators/generateUnifiedHandler'
import { generateHonoRouterFunction } from '../../src/generators/generateRouterHono'
import { generateHonoRouterParts } from '../../src/generators/generateRouterPartsHono'
import { generateHonoOpenApiRoutes } from '../../src/generators/generateHonoOpenApi'
import { generateModelMcp } from '../../src/generators/generateModelMcp'
import {
  generateMcpApp,
  generateMcpMount,
} from '../../src/generators/generateMcpApp'
import { generateFastifyRouterFunction } from '../../src/generators/generateRouterFastify'
import { generateRouterFunction } from '../../src/generators/generateRouter'
import { OPERATION_METADATA } from '../../src/copy/operationDefinitions'
import {
  generateRelationMeta,
  generateRelationModelsIndex,
} from '../../src/generators/generateRelationMeta'
import { generateQueryBuilderHelper } from '../../src/generators/generateQueryBuilderHelper'

/**
 * A REAL emitted router, on disk, importable, running the REAL copied runtime.
 *
 * Most tests around this one assert properties of the emitted TEXT; that is the
 * right shape for claims about what ships, and the wrong one for claims about
 * what EXECUTING it does — construction runs `normalizeOperation` over every
 * enabled operation, and the guard-drop decision runs per request. So this lays
 * out what a generated project actually holds: the `src/copy` runtime beside a
 * per-model directory, `routeConfig.target.ts` copied from the requested
 * target, every emitted file put through the same prettier formatting as
 * `writeFileSafely` (which also normalizes recoverable generator artifacts the
 * TS parser forgives), and hands back the router path for a dynamic import.
 */
const COPY_DIR = resolve(__dirname, '../../src/copy')

export type EmittedTarget = 'hono' | 'express' | 'fastify'

async function emit(content: string): Promise<string> {
  return prettier.format(content, { parser: 'typescript' })
}

/**
 * The prisma-guard shape types a guarded router imports, as a permissive stub:
 * enough for `tsc` to prove every name the emitted route config references is
 * in scope, without running the guard generator.
 */
function guardShapesStub(modelName: string): string {
  return OPERATION_METADATA.filter((m) => m.name !== 'updateEach')
    .map((m) => {
      const prefix = `${modelName}${m.name.charAt(0).toUpperCase()}${m.name.slice(1)}Shape`
      return (
        `export type ${prefix} = Record<string, unknown>\n` +
        `export type ${prefix}Input<TCtx = unknown> = ${prefix} | ((ctx: TCtx) => ${prefix})\n`
      )
    })
    .join('')
}

async function writeMcpHarness(dir: string, args: { target: EmittedTarget }): Promise<void> {
  await writeFile(
    join(dir, 'mcpRuntime.ts'),
    await readFile(join(COPY_DIR, 'mcpRuntime.ts'), 'utf8'),
    'utf8',
  )
  await writeFile(
    join(dir, 'mcp.ts'),
    await emit(
      generateMcpApp({
        serverName: 'emitted-test-api',
        serverVersion: '0.0.0',
        importStyle: 'none' as never,
      }),
    ),
    'utf8',
  )
  await writeFile(
    join(dir, 'mcpMount.ts'),
    await emit(
      generateMcpMount({ target: args.target, importStyle: 'none' as never }),
    ),
    'utf8',
  )
}

async function writeExpressRelations(
  dir: string,
  modelDir: string,
  modelName: string,
  args: { model: DMMF.Model },
): Promise<void> {
  await writeFile(
    join(modelDir, `${modelName}Relations.ts`),
    await emit(
      generateRelationMeta({
        model: args.model,
        allModels: [args.model],
        importStyle: 'none' as never,
      }),
    ),
    'utf8',
  )
  await writeFile(
    join(dir, 'relationModels.ts'),
    await emit(
      generateRelationModelsIndex({
        modelNames: [modelName],
        importStyle: 'none' as never,
      }),
    ),
    'utf8',
  )
}

type EmittedRouterInput = {
  target: EmittedTarget
  model: DMMF.Model
  dropGuard?: boolean
  mcp?: boolean
  guardShapes?: boolean
}

function buildModelArtifacts(args: EmittedRouterInput, guardShapesImport: string | null) {
  const shared = {
    model: args.model,
    enums: [] as DMMF.DatamodelEnum[],
    guardShapesImport,
    importStyle: 'none' as never,
    writeStrategy: 'regular' as never,
    findManyPaginatedMode: 'transaction' as never,
    pathCase: 'raw' as never,
    dropGuard: args.dropGuard ?? false,
  }
  const routerText =
    args.target === 'hono'
      ? generateHonoRouterFunction(shared)
      : args.target === 'fastify'
        ? generateFastifyRouterFunction(shared)
        : generateRouterFunction(shared)
  const routerPartsText =
    args.target === 'hono' ? generateHonoRouterParts(shared) : null
  const openApiPartText =
    args.target === 'hono'
      ? generateHonoOpenApiRoutes({
          model: args.model,
          enums: [],
          guardShapesImport,
          importStyle: 'none' as never,
          writeStrategy: 'regular' as never,
          pathCase: 'raw' as never,
        })
      : null
  const handlerText = (
    args.target === 'hono'
      ? generateHonoHandler
      : args.target === 'fastify'
        ? generateFastifyHandler
        : generateUnifiedHandler
  )({ model: args.model, importStyle: 'none' as never })
  const coreText = generateModelCore({
    model: args.model,
    importStyle: 'none' as never,
    writeStrategy: 'regular' as never,
    findManyPaginatedMode: 'transaction' as never,
  })
  const metadataText = generateModelMetadata({
    model: args.model,
    enums: [],
    importStyle: 'none' as never,
  })

  return { routerText, routerPartsText, openApiPartText, handlerText, coreText, metadataText }
}

export async function writeEmittedRouterProject(args: EmittedRouterInput): Promise<{ routerPath: string; cleanup: () => Promise<void> }> {
  const modelName = args.model.name
  /**
   * Inside the package, not the system temp directory: the copied runtime has
   * bare imports (`yaml`, `hono`, …) that only resolve by walking up into the
   * repository's node_modules. Gitignored as `.emitted-router-*`, and removed
   * by each test's cleanup.
   */
  const dir = await mkdtemp(
    resolve(__dirname, `../../.emitted-router-${args.target}-`),
  )
  for (const name of await readdir(COPY_DIR)) {
    if (!name.endsWith('.ts')) continue
    await copyFile(join(COPY_DIR, name), join(dir, name))
  }
  await copyFile(
    join(COPY_DIR, `routeConfig.${args.target}.ts`),
    join(dir, 'routeConfig.target.ts'),
  )
  await writeFile(
    join(dir, 'queryBuilder.ts'),
    await emit(generateQueryBuilderHelper()),
    'utf8',
  )
  const guardShapesImport = args.guardShapes ? '../guardShapes' : null
  if (guardShapesImport) {
    await writeFile(
      join(dir, 'guardShapes.ts'),
      await emit(guardShapesStub(modelName)),
      'utf8',
    )
  }

  const { routerText, routerPartsText, openApiPartText, handlerText, coreText, metadataText } = buildModelArtifacts(args, guardShapesImport)

  if (args.mcp) await writeMcpHarness(dir, args)
  const modelDir = join(dir, modelName)
  await mkdir(modelDir, { recursive: true })
  const routerPath = join(modelDir, `${modelName}Router.ts`)
  await writeFile(routerPath, await emit(routerText), 'utf8')
  if (routerPartsText) {
    await writeFile(
      join(modelDir, `${modelName}RouterParts.ts`),
      await emit(routerPartsText),
      'utf8',
    )
  }
  if (openApiPartText) {
    await writeFile(
      join(modelDir, `${modelName}OpenApi.ts`),
      await emit(openApiPartText),
      'utf8',
    )
  }
  if (args.mcp) {
    await writeFile(
      join(modelDir, `${modelName}Mcp.ts`),
      await emit(
        generateModelMcp({
          model: args.model,
          allModels: [args.model],
          importStyle: 'none' as never,
          writeStrategy: 'regular',
        }),
      ),
      'utf8',
    )
  }
  await writeFile(
    join(modelDir, `${modelName}Handlers.ts`),
    await emit(handlerText),
    'utf8',
  )
  await writeFile(
    join(modelDir, `${modelName}Core.ts`),
    await emit(coreText),
    'utf8',
  )
  await writeFile(
    join(modelDir, `${modelName}Metadata.ts`),
    await emit(metadataText),
    'utf8',
  )
  if (args.target === 'express') await writeExpressRelations(dir, modelDir, modelName, args)
  return {
    routerPath,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  }
}

export async function importEmittedRouter(
  routerPath: string,
): Promise<Record<string, unknown>> {
  return (await import(pathToFileURL(routerPath).href)) as Record<
    string,
    unknown
  >
}

/**
 * The smallest model a router can be generated for, plus one tenant column so a
 * guard shape has something real to force.
 */
export const ARTICLE_MODEL = {
  name: 'Article',
  dbName: null,
  schema: null,
  fields: [
    {
      name: 'id',
      kind: 'scalar',
      isList: false,
      isRequired: true,
      isUnique: false,
      isId: true,
      isReadOnly: false,
      hasDefaultValue: false,
      type: 'String',
      isGenerated: false,
      isUpdatedAt: false,
    },
    {
      name: 'site_id',
      kind: 'scalar',
      isList: false,
      isRequired: true,
      isUnique: false,
      isId: false,
      isReadOnly: false,
      hasDefaultValue: false,
      type: 'String',
      isGenerated: false,
      isUpdatedAt: false,
    },
  ],
  primaryKey: null,
  uniqueFields: [],
  uniqueIndexes: [],
  isGenerated: false,
} as unknown as DMMF.Model

/**
 * A delegate that records how it was reached. `guard` present, because the kept
 * path asserts it exists and calls THROUGH it; the dropped path never touches it
 * and calls the operation directly with the forced query.
 */
export function recordingDelegate(): {
  prisma: Record<string, unknown>
  guardCalls: Array<Record<string, unknown>>
  findManyCalls: unknown[]
} {
  const guardCalls: Array<Record<string, unknown>> = []
  const findManyCalls: unknown[] = []
  const answer = async () => []
  const delegate: Record<string, unknown> = {
    findMany: async (query: unknown) => {
      findManyCalls.push(query)
      return []
    },
    findFirst: answer,
    findUnique: answer,
    findUniqueOrThrow: answer,
    findFirstOrThrow: answer,
    create: answer,
    createMany: answer,
    createManyAndReturn: answer,
    update: answer,
    updateMany: answer,
    updateManyAndReturn: answer,
    upsert: answer,
    delete: answer,
    deleteMany: answer,
    count: async () => 0,
    aggregate: answer,
    groupBy: answer,
    guard: (shape: Record<string, unknown>) => {
      guardCalls.push(shape)
      return delegate
    },
  }
  return { prisma: { article: delegate }, guardCalls, findManyCalls }
}
