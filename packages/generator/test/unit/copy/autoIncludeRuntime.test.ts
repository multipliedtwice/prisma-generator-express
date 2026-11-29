import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import express from 'express'
import type { Server } from 'node:http'
import { runAutoIncludeProgressive } from '../../../src/copy/autoIncludeRuntime'
import { runGuardedAutoIncludeProgressive } from '../../../src/copy/autoIncludeRuntimeGuarded'
import { models } from './autoIncludeFixtures'

let server: Server
let address = ''
let childCalls: unknown[] = []
let rootCalls = 0
let receiverPreserved = false

beforeAll(async () => {
  const app = express()
  app.get('/:kind', async (req, res) => {
    const root = {
      async findMany() {
        rootCalls++
        return [{ id: 1, name: 'Ada' }]
      },
      guard(_shape: Record<string, unknown>, _caller?: string) {
        return {
          resolve() {
            return {
              shape: { select: { name: true, posts: { select: { title: true } } } },
              body: {},
              effectiveReadBody: { select: { name: true, posts: { select: { title: true } } } },
              matchedKey: 'default', wasDynamic: false,
            }
          },
          async findFirst() {
            rootCalls++
            return { id: 1, name: 'Ada' }
          },
        }
      },
    }
    const child = {
      async findMany(this: { findMany: (args?: unknown) => Promise<unknown> }, args?: unknown) {
        receiverPreserved = this === child
        childCalls.push(args)
        if (req.params.kind === 'failure') throw new Error('child failed')
        return [{ title: 'First', userId: 1 }]
      },
      guard(_shape: Record<string, unknown>, _caller?: string) {
        return this
      },
    }
    const prisma = { user: root, post: child }
    const variantConfig = { mode: 'autoInclude' as const, fallback: 'error' as const }
    const controller = new AbortController()
    if (req.params.kind === 'aborted') controller.abort()
    if (req.params.kind === 'guarded') {
      await runGuardedAutoIncludeProgressive({
        req, res, ctx: { prisma, guardShape: { select: { name: true, posts: { select: { title: true } } } } },
        args: {}, baseOp: 'findFirst', modelName: 'User', delegateKey: 'user', models,
        variantConfig, coreQueryFn: async () => null, signal: controller.signal,
      })
      return
    }
    await runAutoIncludeProgressive({
      req, res, ctx: { prisma },
      args: { select: { name: true, posts: { select: { title: true } } } },
      baseOp: 'findMany', modelName: 'User', delegateKey: 'user', models,
      variantConfig, coreQueryFn: async () => null, signal: controller.signal,
    })
  })
  await new Promise<void>((resolve, reject) => {
    server = app.listen(0, '127.0.0.1', (err) => err ? reject(err) : resolve())
  })
  const bound = server.address()
  if (!bound || typeof bound === 'string') throw new Error('Expected loopback port')
  address = `http://127.0.0.1:${bound.port}`
})

afterAll(async () => {
  if (server) await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()))
})

async function events(kind: string): Promise<unknown[]> {
  const response = await fetch(`${address}/${kind}`)
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toContain('text/event-stream')
  const text = await response.text()
  return text.split('\n\n').filter((part) => part.startsWith('data: ')).map((part) => JSON.parse(part.slice(6)))
}

describe('auto-include streaming runtime', () => {
  it('streams many results with hidden link fields removed and preserves delegate receiver', async () => {
    childCalls = []; rootCalls = 0; receiverPreserved = false
    const output = await events('many')
    expect(rootCalls).toBe(1)
    expect(receiverPreserved).toBe(true)
    expect(childCalls).toEqual([{ select: { title: true, userId: true }, where: { userId: { in: [1] } } }])
    expect(output).toContainEqual({ type: 'rootArray', data: [{ name: 'Ada' }] })
    expect(output).toContainEqual({ type: 'relationBatch', relationPath: 'posts', values: [[{ title: 'First' }]] })
    expect(output).toContainEqual({ type: 'result', data: [{ name: 'Ada', posts: [{ title: 'First' }] }] })
    const rootIndex = output.findIndex((event) => JSON.stringify(event) === JSON.stringify({ type: 'rootArray', data: [{ name: 'Ada' }] }))
    const relationIndex = output.findIndex((event) => JSON.stringify(event) === JSON.stringify({ type: 'relationBatch', relationPath: 'posts', values: [[{ title: 'First' }]] }))
    const resultIndex = output.findIndex((event) => JSON.stringify(event) === JSON.stringify({ type: 'result', data: [{ name: 'Ada', posts: [{ title: 'First' }] }] }))
    expect(rootIndex).toBeGreaterThanOrEqual(0)
    expect(relationIndex).toBeGreaterThan(rootIndex)
    expect(resultIndex).toBeGreaterThan(relationIndex)
  })

  it('streams a guarded relation with the guarded child query', async () => {
    childCalls = []; rootCalls = 0; receiverPreserved = false
    const output = await events('guarded')
    expect(rootCalls).toBe(1)
    expect(receiverPreserved).toBe(true)
    expect(childCalls).toEqual([{ select: { title: true, userId: true }, where: { userId: { in: [1] } } }])
    expect(output).toContainEqual({ type: 'field', key: 'posts', value: [{ title: 'First' }] })
    expect(output).toContainEqual({ type: 'result', data: { name: 'Ada', posts: [{ title: 'First' }] } })
    const rootIndex = output.findIndex((event) => JSON.stringify(event) === JSON.stringify({ type: 'field', key: 'name', value: 'Ada' }))
    const relationIndex = output.findIndex((event) => JSON.stringify(event) === JSON.stringify({ type: 'field', key: 'posts', value: [{ title: 'First' }] }))
    const resultIndex = output.findIndex((event) => JSON.stringify(event) === JSON.stringify({ type: 'result', data: { name: 'Ada', posts: [{ title: 'First' }] } }))
    expect(rootIndex).toBeGreaterThanOrEqual(0)
    expect(relationIndex).toBeGreaterThan(rootIndex)
    expect(resultIndex).toBeGreaterThan(relationIndex)
  })

  it('reports a child failure without a successful result', async () => {
    childCalls = []; rootCalls = 0
    const output = await events('failure')
    expect(childCalls).toHaveLength(1)
    expect(output).toContainEqual(expect.objectContaining({ type: 'error' }))
    expect(output).not.toContainEqual(expect.objectContaining({ type: 'result' }))
  })

  it('does not start a query when already aborted', async () => {
    childCalls = []; rootCalls = 0
    expect(await events('aborted')).toEqual([])
    expect(rootCalls).toBe(0)
    expect(childCalls).toHaveLength(0)
  })
})
