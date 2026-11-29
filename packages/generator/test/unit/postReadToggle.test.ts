import { describe, it, expect } from 'vitest'
import type { DMMF } from '@prisma/generator-helper'
import { generateRouterFunction } from '../../src/generators/generateRouter'
import {
  normalizeOperation,
  resolvePostReadsEnabled,
} from '../../src/copy/routeConfig'
import { buildModelOpenApi } from '../../src/copy/buildModelOpenApi'
import {
  buildOperationArgsSchema,
  createGenericOperationSchemas,
} from '../../src/copy/operationSchemas'

const model = {
  name: 'User',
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
      name: 'email',
      kind: 'scalar',
      isList: false,
      isRequired: true,
      isUnique: true,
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

const emit = () =>
  generateRouterFunction({
    model,
    enums: [],
    guardShapesImport: null,
    importStyle: 'esm' as never,
    writeStrategy: 'regular' as never,
    findManyPaginatedMode: 'promiseAll' as never,
    dropGuard: false,
    pathCase: 'lower',
  })

describe('resolvePostReadsEnabled', () => {
  it('is enabled by default', () => {
    expect(resolvePostReadsEnabled(undefined, undefined)).toBe(true)
  })

  it('global disable wins when the operation says nothing', () => {
    expect(resolvePostReadsEnabled(true, undefined)).toBe(false)
  })

  it('operation value overrides the global in both directions', () => {
    expect(resolvePostReadsEnabled(true, false)).toBe(true)
    expect(resolvePostReadsEnabled(false, true)).toBe(false)
  })
})

describe('normalizeOperation carries the per-operation toggle', () => {
  it('keeps disablePostReads through normalization', () => {
    expect(
      normalizeOperation({ disablePostReads: true }).disablePostReads,
    ).toBe(true)
    expect(normalizeOperation({ before: [] }).disablePostReads).toBeUndefined()
  })
})

describe('emitted express router gates each POST read per operation', () => {
  it('resolves availability from config + opConfig at runtime', () => {
    const out = emit()
    expect(out).toContain(
      'resolvePostReadsEnabled(config.disablePostReads, opConfig.disablePostReads)',
    )
    expect(out).not.toContain('const postReadsEnabled')
    expect(out).toContain("from '../routeConfig")
  })

  it('embeds the model path segment into the route prefix', () => {
    const out = emit()
    expect(out).toContain("'/user'")
  })
})

describe('buildModelOpenApi honours per-operation POST read toggles', () => {
  const fields = [
    {
      name: 'id',
      type: { toString: () => 'String' },
      isId: true,
      isList: false,
      isRequired: true,
    },
  ] as never

  const build = (config: Record<string, unknown>) =>
    buildModelOpenApi(
      'User',
      fields,
      [],
      config as never,
      {
        format: 'json',
        writeStrategy: 'regular',
        pathSegment: 'user',
      } as never,
    ) as { paths: Record<string, unknown> }

  it('keeps generic projection options independent across consumers', () => {
    const separate = createGenericOperationSchemas()
    separate.PROJECTION_PROPS.select.description = 'changed'
    expect(
      buildOperationArgsSchema('findMany').properties?.select?.description,
    ).toBe('Select fields')
    const spec = build({ createManyAndReturn: true })
    expect(spec.paths['/user/many/return']).toMatchObject({
      post: {
        requestBody: {
          content: {
            'application/json': {
              schema: {
                properties: {
                  select: { type: 'object', description: 'Select fields' },
                  include: { type: 'object', description: 'Include relations' },
                  omit: {
                    type: 'object',
                    description: 'Omit fields from response',
                  },
                },
              },
            },
          },
        },
      },
    })
  })

  it('omits /read when findMany disables post reads only', () => {
    const spec = build({ findMany: { disablePostReads: true } })
    expect(spec.paths['/user/read']).toBeUndefined()
  })

  it('omits every post path under the global switch', () => {
    const spec = build({ disablePostReads: true })
    expect(Object.keys(spec.paths).filter((p) => p.endsWith('/read'))).toEqual(
      [],
    )
  })

  it('operation false re-enables against a global true', () => {
    const spec = build({
      disablePostReads: true,
      findUnique: { disablePostReads: false },
    })
    expect(spec.paths['/user/unique'] !== undefined).toBe(true)
    expect(spec.paths['/user/read']).toBeUndefined()
  })
})

it('preserves aggregate parameters and read/write field schemas', () => {
  const fields: Parameters<typeof buildModelOpenApi>[1] = [
    {
      name: 'tags',
      kind: 'scalar',
      type: 'String',
      isList: true,
      isRequired: true,
      hasDefaultValue: false,
      documentation: 'Article tags',
    },
    {
      name: 'state',
      kind: 'enum',
      type: 'State',
      isList: false,
      isRequired: false,
      hasDefaultValue: false,
      documentation: 'Article state',
    },
  ]
  const spec = buildModelOpenApi(
    'Article',
    fields,
    [{ name: 'State', values: [{ name: 'draft' }, { name: 'published' }] }],
    { findMany: {}, create: {}, update: {}, aggregate: {}, groupBy: {} },
    { format: 'json' },
  )
  if (typeof spec === 'string') throw new Error('Expected a JSON OpenAPI object')

  expect(Object.keys(spec.paths)).toEqual([
    '/article', '/article/read', '/article/aggregate', '/article/groupby',
  ])
  expect(Object.keys(spec.paths['/article'])).toEqual(['get', 'post', 'put'])

  expect(spec.paths['/article/aggregate'].get.parameters?.map((p) => p.name)).toEqual([
    'where', 'orderBy', 'cursor', 'take', 'skip', '_count', '_avg', '_sum', '_min', '_max',
  ])
  expect(spec.paths['/article/groupby'].get.parameters?.map((p) => p.name)).toEqual([
    'by', 'where', 'orderBy', 'having', 'take', 'skip', '_count', '_avg', '_sum', '_min', '_max',
  ])
  const expectedFields = {
    tags: { type: 'array', items: { type: 'string' }, description: 'Article tags' },
    state: {
      oneOf: [{ $ref: '#/components/schemas/State' }, { type: 'null' }],
      description: 'Article state',
    },
  }
  expect(spec.components.schemas.ArticleResponse).toMatchObject({ properties: expectedFields })
  expect(spec.components.schemas.ArticleCreateInput).toMatchObject({
    properties: expectedFields,
    required: ['tags'],
  })
  expect(spec.components.schemas.ArticleUpdateInput).toMatchObject({
    properties: {
      tags: {
        type: 'object',
        properties: { set: { type: 'array', items: { type: 'string' } } },
        description: 'Article tags',
      },
      state: { description: 'Article state' },
    },
  })
})
