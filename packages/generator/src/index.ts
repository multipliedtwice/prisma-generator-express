/**
 * Public, compiled configuration metadata (M8.7).
 *
 * Re-exported here for consumers of the installed package. See src/guardOptions.ts.
 *
 * Authoritative for the seven Hono guard controls only — `GUARD_METADATA_SCOPE`
 * lists what is not described yet.
 */
export {
  GUARD_OPTION_METADATA,
  GUARD_METADATA_SCOPE,
  UPSTREAM_GUARD_DEFAULTS,
  HARDENED_GUARD_PROFILE,
  resolveGuardPolicy,
} from './guardOptions'
export type {
  GuardPolicy,
  GuardOptionMetadata,
  GuardResolutionOrder,
} from './guardOptions'

import {
  generatorHandler,
  GeneratorOptions,
  DMMF,
} from '@prisma/generator-helper'
import path from 'path'
import { generateUnifiedHandler } from './generators/generateUnifiedHandler'
import { generateFastifyHandler } from './generators/generateFastifyHandler'
import { generateHonoHandler } from './generators/generateHonoHandler'
import { generateRouterFunction } from './generators/generateRouter'
import { generateFastifyRouterFunction } from './generators/generateRouterFastify'
import { generateHonoRouterFunction } from './generators/generateRouterHono'
import { generateHonoRouterParts } from './generators/generateRouterPartsHono'
import { generateHonoOpenApiRoutes } from './generators/generateHonoOpenApi'
import { generateModelMcp } from './generators/generateModelMcp'
import { generateMcpApp, generateMcpMount } from './generators/generateMcpApp'
import { generateScalarUIHandler } from './generators/generateUnifiedScalarUI'
import { generateUnifiedDocs } from './generators/generateUnifiedDocs'
import { generateQueryBuilderHelper } from './generators/generateQueryBuilderHelper'
import { generateModelCore } from './generators/generateOperationCore'
import {
  generateRelationMeta,
  generateRelationModelsIndex,
} from './generators/generateRelationMeta'
import { generateModelMetadata } from './generators/generateModelMetadata'
import {
  getRelativeClientPath,
  getRelativeClientTypeImport,
  getGuardShapesImport,
} from './generators/generateImportPrismaStatement'
import { writeFileSafely } from './utils/writeFileSafely'
import {
  assertMcpGuardCompatibility,
  assertMcpGuardVersion,
} from './utils/mcpGate'
import { copyFiles } from './utils/copyFiles'
import { resolveImportStyle, ImportStyle } from './utils/resolveImportStyle'
import { parsePathCase, modelPathSegment, PathCase } from './utils/pathCasing'
import {
  GENERATOR_NAME,
  Target,
  WriteStrategy,
  FindManyPaginatedMode,
} from './constants'

const GENERATOR_OFF_RE = /^\s*generator off\s*$/m

function getTarget(options: GeneratorOptions): Target {
  const raw = String(
    (options.generator.config as Record<string, unknown>).target ?? 'express',
  ).toLowerCase()
  if (raw === 'express' || raw === 'fastify' || raw === 'hono') return raw
  throw new Error(
    `Invalid target "${raw}". Expected "express", "fastify", or "hono".`,
  )
}

function getWriteStrategy(options: GeneratorOptions): WriteStrategy {
  const raw = String(
    (options.generator.config as Record<string, unknown>).writeStrategy ??
      'regular',
  )
  const lower = raw.toLowerCase()
  if (lower === 'regular') return 'regular'
  if (lower === 'throwonnonreturning') return 'throwOnNonReturning'
  if (lower === 'throwonregular') {
    console.warn(
      '[prisma-generator-express] writeStrategy="throwOnRegular" is deprecated. Use "throwOnNonReturning" instead.',
    )
    return 'throwOnNonReturning'
  }
  if (lower === 'forcereturn') return 'forceReturn'
  throw new Error(
    `Invalid writeStrategy "${raw}". Expected "regular", "throwOnNonReturning", or "forceReturn".`,
  )
}

function getFindManyPaginatedMode(
  options: GeneratorOptions,
): FindManyPaginatedMode {
  const raw = String(
    (options.generator.config as Record<string, unknown>)
      .findManyPaginatedMode ?? 'promiseAll',
  )
  const lower = raw.toLowerCase()
  if (lower === 'transaction') return 'transaction'
  if (lower === 'promiseall') return 'promiseAll'
  throw new Error(
    `Invalid findManyPaginatedMode "${raw}". Expected "transaction" or "promiseAll".`,
  )
}

function getPathCase(options: GeneratorOptions): PathCase {
  return parsePathCase(
    (options.generator.config as Record<string, unknown>).pathCase,
  )
}

const TRUE_TOKENS = new Set(['true', '1', 'yes'])
const FALSE_TOKENS = new Set(['false', '0', 'no', ''])

function parseBoolToken(raw: string): boolean | undefined {
  const lower = raw.trim().toLowerCase()
  if (TRUE_TOKENS.has(lower)) return true
  if (FALSE_TOKENS.has(lower)) return false
  return undefined
}

function getMcp(options: GeneratorOptions): boolean {
  const raw = (options.generator.config as Record<string, unknown>).mcp
  if (raw === undefined || raw === null) return false
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'string') {
    const parsed = parseBoolToken(raw)
    if (parsed !== undefined) return parsed
  }
  throw new Error(
    'Invalid mcp option "' + String(raw) + '". Expected true or false.',
  )
}

function readDropGuardEnv(name: string): boolean {
  const envVal = process.env[name]
  if (envVal === undefined) return false
  return TRUE_TOKENS.has(envVal.trim().toLowerCase())
}

function getDropGuard(options: GeneratorOptions): boolean {
  const raw = (options.generator.config as Record<string, unknown>).dropGuard
  if (raw === undefined || raw === null) return false
  if (typeof raw === 'boolean') return raw
  if (typeof raw !== 'string') return false
  const parsed = parseBoolToken(raw)
  if (parsed !== undefined) return parsed
  return readDropGuardEnv(raw.trim())
}

function validateClientGeneratorPresent(options: GeneratorOptions): void {
  getRelativeClientPath(
    options,
    options.dmmf.datamodel.models[0]?.name ?? 'Model',
  )
}

generatorHandler({
  onManifest() {
    return {
      version: require('../package.json').version,
      defaultOutput: '../generated/output',
      prettyName: GENERATOR_NAME,
    }
  },

  async onGenerate(options: GeneratorOptions) {
    await runGenerate(options)
  },
})

/**
 * The full generation path, exported so tests exercise what `prisma generate`
 * runs — including the mcp/dropGuard gate — instead of re-implementing pieces.
 */
function prepareGeneration(options: GeneratorOptions) {
  const target = getTarget(options)
  const writeStrategy = getWriteStrategy(options)
  const findManyPaginatedMode = getFindManyPaginatedMode(options)
  const dropGuard = getDropGuard(options)
  const mcp = getMcp(options)
  const pathCase = getPathCase(options)

  assertMcpGuardCompatibility(mcp, dropGuard)
  assertMcpGuardVersion(mcp, options.schemaPath)

  const manifestDefaultAbs = path.resolve(
    __dirname,
    '..',
    'generated',
    'output',
  )
  const currentOutput = options.generator.output?.value
  const isUnsetOrManifestDefault =
    !currentOutput || path.resolve(currentOutput) === manifestDefaultAbs

  if (isUnsetOrManifestDefault) {
    const schemaDir = path.dirname(options.schemaPath)
    const outputPath = path.join(schemaDir, 'generated', target)
    options.generator.output = { value: outputPath, fromEnvVar: null }
  }

  const importStyle = resolveImportStyle(options)

  console.log(`\n═══ Prisma Generator (${target.toUpperCase()}) ═══`)
  if (mcp) console.log(`  MCP: enabled (reads + opt-in writes)`)
  console.log(`  Target: ${target}`)
  console.log(`  Output: ${options.generator.output?.value}`)
  console.log(`  Import style: ${importStyle}`)
  console.log(`  Write strategy: ${writeStrategy}`)
  console.log(`  findManyPaginated mode: ${findManyPaginatedMode}`)
  console.log(`  Path case: ${pathCase}`)

  if (dropGuard) {
    console.log('')
    console.log('  !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!')
    console.log('  !!!!! GUARD IS DROPPED (generator config) !!!!!')
    console.log('  !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!')
    console.log('')
  }

  if (options.dmmf.datamodel.models.length > 0) {
    validateClientGeneratorPresent(options)
  }

  return {
    target,
    writeStrategy,
    findManyPaginatedMode,
    dropGuard,
    mcp,
    pathCase,
    importStyle,
  }
}

async function writeMcpModels(
  options: GeneratorOptions,
  allModels: DMMF.Model[],
  modelNames: string[],
  generation: { importStyle: ImportStyle; writeStrategy: WriteStrategy },
): Promise<void> {
  const { importStyle, writeStrategy } = generation
  // after the loop: each tool factory narrows schemas with THIS model's
  // metadata plus the metadata of every model it relates to
  for (const model of allModels) {
    if (!modelNames.includes(model.name)) continue
    await writeFileSafely({
      content: generateModelMcp({
        model,
        allModels: allModels.filter((m) =>
          modelNames.includes(m.name),
        ) as DMMF.Model[],
        importStyle,
        writeStrategy,
      }),
      options,
      model: model as DMMF.Model,
      operation: 'Mcp',
    })
  }
}

function handlerForTarget(
  target: Target,
): (opts: { model: DMMF.Model; importStyle: ImportStyle }) => string {
  return target === 'fastify'
    ? generateFastifyHandler
    : target === 'hono'
      ? generateHonoHandler
      : generateUnifiedHandler
}

export async function runGenerate(options: GeneratorOptions): Promise<void> {
  {
    const {
      target,
      writeStrategy,
      findManyPaginatedMode,
      dropGuard,
      mcp,
      pathCase,
      importStyle,
    } = prepareGeneration(options)

    await copyFiles(options, target, importStyle, mcp)

    const modelNames: string[] = []
    let guardArtifactsSeen = false
    const generateHandler = handlerForTarget(target)

    const allModels = options.dmmf.datamodel.models as DMMF.Model[]

    for (const model of options.dmmf.datamodel.models) {
      if (model.documentation && GENERATOR_OFF_RE.test(model.documentation)) {
        console.log(`  Skipping: ${model.name} (generator off)`)
        continue
      }
      modelNames.push(model.name)

      const guardShapesImport = getGuardShapesImport(options, model.name)
      if (guardShapesImport) guardArtifactsSeen = true

      await writeFileSafely({
        content: generateModelMetadata({
          model: model as DMMF.Model,
          enums: options.dmmf.datamodel.enums as DMMF.DatamodelEnum[],
          importStyle,
        }),
        options,
        model: model as DMMF.Model,
        operation: 'Metadata',
      })

      await writeFileSafely({
        content: generateModelCore({
          model: model as DMMF.Model,
          importStyle,
          writeStrategy,
          findManyPaginatedMode,
        }),
        options,
        model: model as DMMF.Model,
        operation: 'Core',
      })

      await writeFileSafely({
        content: generateHandler({ model: model as DMMF.Model, importStyle }),
        options,
        model: model as DMMF.Model,
        operation: 'Handlers',
      })

      const writeRouterArtifacts = async (): Promise<void> => {
        const routerContent =
          target === 'fastify'
            ? generateFastifyRouterFunction({
                model: model as DMMF.Model,
                enums: options.dmmf.datamodel.enums as DMMF.DatamodelEnum[],
                guardShapesImport,
                clientImport: getRelativeClientTypeImport(options, model.name),
                importStyle,
                writeStrategy,
                findManyPaginatedMode,
                dropGuard,
                pathCase,
              })
            : target === 'hono'
              ? generateHonoRouterFunction({
                  model: model as DMMF.Model,
                  enums: options.dmmf.datamodel.enums as DMMF.DatamodelEnum[],
                  guardShapesImport,
                  clientImport: getRelativeClientTypeImport(
                    options,
                    model.name,
                  ),
                  importStyle,
                  writeStrategy,
                  dropGuard,
                  pathCase,
                })
              : generateRouterFunction({
                  model: model as DMMF.Model,
                  enums: options.dmmf.datamodel.enums as DMMF.DatamodelEnum[],
                  guardShapesImport,
                  clientImport: getRelativeClientTypeImport(
                    options,
                    model.name,
                  ),
                  importStyle,
                  writeStrategy,
                  findManyPaginatedMode,
                  dropGuard,
                  pathCase,
                })

        await writeFileSafely({
          content: routerContent,
          options,
          model: model as DMMF.Model,
          operation: 'Router',
        })

        if (target === 'hono') {
          await writeFileSafely({
            content: generateHonoRouterParts({
              model: model as DMMF.Model,
              enums: options.dmmf.datamodel.enums as DMMF.DatamodelEnum[],
              guardShapesImport,
              clientImport: getRelativeClientTypeImport(options, model.name),
              importStyle,
              writeStrategy,
              dropGuard,
              pathCase,
            }),
            options,
            model: model as DMMF.Model,
            operation: 'RouterParts',
          })
          await writeFileSafely({
            content: generateHonoOpenApiRoutes({
              model: model as DMMF.Model,
              enums: options.dmmf.datamodel.enums as DMMF.DatamodelEnum[],
              guardShapesImport,
              clientImport: getRelativeClientTypeImport(options, model.name),
              importStyle,
              writeStrategy,
              pathCase,
            }),
            options,
            model: model as DMMF.Model,
            operation: 'OpenApiRoutes',
          })
        }
      }
      await writeRouterArtifacts()

      await writeFileSafely({
        content: generateScalarUIHandler({
          model: model as DMMF.Model,
          enums: options.dmmf.datamodel.enums as DMMF.DatamodelEnum[],
          target,
          importStyle,
          writeStrategy,
        }),
        options,
        model: model as DMMF.Model,
        operation: 'Docs',
      })

      if (target === 'express') {
        await writeFileSafely({
          content: generateRelationMeta({
            model: model as DMMF.Model,
            allModels,
            importStyle,
          }),
          options,
          model: model as DMMF.Model,
          operation: 'Relations',
        })
      }
    }

    if (target === 'express') {
      await writeFileSafely({
        content: generateRelationModelsIndex({ modelNames, importStyle }),
        options,
        operation: 'relationModelsIndex',
      })
    }

    if (mcp)
      await writeMcpModels(options, allModels, modelNames, {
        importStyle,
        writeStrategy,
      })

    const pathSegments = Object.fromEntries(
      modelNames.map((n) => [n, modelPathSegment(n, pathCase)]),
    )

    await writeFileSafely({
      content: generateUnifiedDocs(
        modelNames,
        pathSegments,
        target,
        importStyle,
      ),
      options,
      operation: 'combinedDocs',
    })

    await writeFileSafely({
      content: generateQueryBuilderHelper(options),
      options,
      operation: 'queryBuilder',
    })

    if (mcp) {
      await writeFileSafely({
        content: generateMcpApp({
          serverName: 'prisma-api',
          serverVersion: require('../package.json').version,
          importStyle,
        }),
        options,
        operation: 'mcpApp',
      })
      await writeFileSafely({
        content: generateMcpMount({ target, importStyle }),
        options,
        operation: 'mcpMount',
      })
    }

    if (modelNames.length > 0 && !guardArtifactsSeen) {
      console.log('')
      console.log(
        '  Note: prisma-guard not detected. Generated routes call Prisma directly',
      )
      console.log(
        '  unless your route configs define guard shapes or variants.',
      )
    }

    console.log('\n═══ Generation Complete ═══')
    console.log(`✓ ${modelNames.length} models (${target})`)
    console.log('')
  }
}
