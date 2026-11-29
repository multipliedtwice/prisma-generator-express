import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import express from 'express'
import { materializedViewsRouter } from '../../../src/copy/materializedRouter'

const queryCalls = vi.fn<(sql: string, ...values: unknown[]) => void>()
async function query<T = unknown>(sql: string, ...values: unknown[]): Promise<T> {
  queryCalls(sql, ...values)
  return JSON.parse('[{"total":"__bigint__"}]', (_key, value) =>
    value === '__bigint__' ? 9n : value,
  )
}
let server: Server
let base: string

beforeAll(async () => {
  const app = express()
  app.use(materializedViewsRouter({
    prisma: { $queryRawUnsafe: query },
    views: { report: { schema: 'analytics', relation: 'daily', allowedOrderBy: ['score'] } },
  }))
  server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing server address')
  base = `http://127.0.0.1:${address.port}`
})
afterAll(async () => {
  if (server) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
})
beforeEach(() => queryCalls.mockClear())

describe('materialized view order query', () => {
  it('uses nested order and pagination in the SQL and transforms the result', async () => {
    const order = encodeURIComponent(JSON.stringify({ score: { sort: 'desc', nulls: 'last' } }))
    const response = await fetch(`${base}/report?orderBy=${order}&take=7&skip=2`)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual([{ total: '9' }])
    expect(queryCalls).toHaveBeenCalledWith('SELECT * FROM "analytics"."daily" ORDER BY "score" DESC NULLS LAST LIMIT $1 OFFSET $2', 7, 2)
  })

  it.each(['{bad', '{"score":{"sort":"up"}}'])('rejects invalid order %s before querying', async (order) => {
    const response = await fetch(`${base}/report?orderBy=${encodeURIComponent(order)}`)
    expect(response.status).toBe(400)
    expect(queryCalls).not.toHaveBeenCalled()
  })
})
