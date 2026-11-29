import { describe, expect, it, vi } from 'vitest'
import { HttpError } from '../../../src/copy/errorMapper'
import {
  getDelegate,
  requireBodyField,
  transformResult,
  validateBody,
} from '../../../src/copy/operationRuntime'

describe('getExtendedClient', () => {
  it('defers the optional import without a connector and reuses the later extension', async () => {
    vi.resetModules()
    const extension = { name: 'speed' }
    const speedExtension = vi.fn(() => extension)
    const load = vi.fn(() => ({ speedExtension }))
    vi.doMock('prisma-sql', load)
    try {
      const { getExtendedClient } = await import(
        '../../../src/copy/operationRuntime'
      )
      const extended = { name: 'extended' }
      const base = { $extends: vi.fn(() => extended) }
      expect(await getExtendedClient({ prisma: base })).toBe(base)
      expect(load).not.toHaveBeenCalled()
      expect(speedExtension).not.toHaveBeenCalled()
      expect(base.$extends).not.toHaveBeenCalled()

      const sqlite = {}
      expect(await getExtendedClient({ prisma: base, sqlite })).toBe(extended)
      expect(await getExtendedClient({ prisma: base, sqlite })).toBe(extended)
      expect(load).toHaveBeenCalledTimes(1)
      expect(speedExtension).toHaveBeenCalledTimes(1)
      expect(speedExtension).toHaveBeenCalledWith({
        postgres: undefined,
        sqlite,
        debug: process.env.DEBUG === 'true',
      })
      expect(base.$extends).toHaveBeenCalledExactlyOnceWith(extension)
    } finally {
      vi.doUnmock('prisma-sql')
      vi.resetModules()
    }
  })
})

describe('getDelegate', () => {
  it('returns an existing delegate', () => {
    const user = { findMany: async () => [] }

    expect(getDelegate({ user }, 'user')).toBe(user)
  })

  it.each([
    [null, 'PrismaClient is not a valid object'],
    [{}, 'Prisma delegate not found: user'],
    [{ user: null }, 'Prisma delegate not found: user'],
  ])('rejects invalid client or delegate %#', (client, message) => {
    expect(() => getDelegate(client, 'user')).toThrowError(HttpError)
    expect(() => getDelegate(client, 'user')).toThrow(message)
  })
})

describe('validateBody', () => {
  it('returns a sanitized object body', () => {
    const input = JSON.parse(
      '{"name":"A","nested":{"constructor":1,"value":2}}',
    )

    expect(validateBody(input)).toEqual({
      name: 'A',
      nested: { value: 2 },
    })
  })

  it.each([undefined, null, false, 'body', [], 1])(
    'rejects non-object body %s',
    (body) => {
      expect(() => validateBody(body)).toThrow(
        'Request body must be a JSON object',
      )
    },
  )
})

describe('requireBodyField', () => {
  it('accepts present values including null', () => {
    expect(() => requireBodyField({ data: null }, 'data')).not.toThrow()
  })

  it.each([{}, { data: undefined }])('rejects missing data %#', (body) => {
    expect(() => requireBodyField(body, 'data')).toThrow(
      'Missing required field: data',
    )
  })
})

describe('transformResult', () => {
  it('converts bigint and byte values recursively', () => {
    const date = new Date('2026-01-02T03:04:05.000Z')
    const result = transformResult({
      id: 9007199254740993n,
      data: Buffer.from('hello'),
      bytes: new Uint8Array([1, 2, 3]),
      date,
      nested: [1n, { value: 2n }],
    })

    expect(result).toEqual({
      id: '9007199254740993',
      data: 'aGVsbG8=',
      bytes: 'AQID',
      date,
      nested: ['1', { value: '2' }],
    })
  })

  it('preserves an own __proto__ field when another value is transformed', () => {
    const input: Record<string, unknown> = JSON.parse('{"__proto__":{"label":"kept"},"id":1}')
    input.id = 1n
    const result = transformResult(input)
    if (!result || typeof result !== 'object') throw new Error('Expected an object')

    expect(result).not.toBe(input)
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype)
    expect(Object.hasOwn(result, '__proto__')).toBe(true)
    expect(JSON.stringify(result)).toBe('{"__proto__":{"label":"kept"},"id":"1"}')
    expect(Object.hasOwn(input, '__proto__')).toBe(true)
    expect(input.id).toBe(1n)
    expect(Object.getPrototypeOf(input)).toBe(Object.prototype)
  })

  it('preserves references when no transformation is needed', () => {
    const input = { nested: { value: 1 }, items: ['a', true] }

    expect(transformResult(input)).toBe(input)
  })
})
