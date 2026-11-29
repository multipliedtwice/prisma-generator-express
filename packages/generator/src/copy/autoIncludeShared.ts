import type { Request, Response } from 'express'
import { isPlainObject } from './misc'
import { sendSSEField, sendSSEProgress, emitTerminalSSEError, runSingleResultSSE } from './sse'

export function createClientGoneChecker(
  res: Response,
  signal?: AbortSignal,
): () => boolean {
  return () => signal?.aborted === true || res.writableEnded || res.destroyed
}


export function stripInternalAtScope(
  target: Record<string, unknown>,
  internalPaths: string[],
  scopePath: string,
): void {
  const prefix = scopePath === '' ? '' : scopePath + '.'
  for (const fullPath of internalPaths) {
    if (!fullPath.startsWith(prefix)) continue
    const relative = fullPath.slice(prefix.length)
    if (relative === '' || relative.includes('.')) continue
    delete target[relative]
  }
}


export function buildPublicForStage(
  result: unknown,
  internalFieldPaths: string[],
  scopePath: string,
): unknown {
  const process = (item: unknown): unknown => {
    if (!isPlainObject(item)) return item
    const copy: Record<string, unknown> = { ...item }
    stripInternalAtScope(copy, internalFieldPaths, scopePath)
    return copy
  }
  if (Array.isArray(result)) return result.map(process)
  return process(result)
}


function sendAutoIncludeRootFields(
  res: Response,
  root: Record<string, unknown>,
  isClientGone: () => boolean,
): boolean {
  for (const [key, value] of Object.entries(root)) {
    if (isClientGone()) return false
    if (!sendSSEField(res, key, value)) return false
  }
  return true
}

export function handleAutoIncludeFallback(
  options: { req: Request; res: Response; variantConfig: { fallback?: 'singleResult' | 'error' }; coreQueryFn: () => Promise<unknown> },
  message: string,
): Promise<void> {
  if (options.variantConfig.fallback === 'error') {
    emitTerminalSSEError(options.res, message)
    return Promise.resolve()
  }
  return runSingleResultSSE({
    req: options.req,
    res: options.res,
    coreQueryFn: options.coreQueryFn,
  })
}

export function prepareAutoIncludeRoot(
  rootResult: Record<string, unknown>,
  plan: { internalFieldPaths: string[] },
): { internal: Record<string, unknown>; publicRoot: Record<string, unknown>; publicState: Record<string, unknown> } {
  const internal: Record<string, unknown> = { ...rootResult }
  const publicRoot: Record<string, unknown> = { ...rootResult }
  stripInternalAtScope(publicRoot, plan.internalFieldPaths, '')
  const publicState: Record<string, unknown> = { ...publicRoot }
  return { internal, publicRoot, publicState }
}

export function startAutoIncludeRoot(
  res: Response,
  root: Record<string, unknown>,
  isClientGone: () => boolean,
  plan: { stages: readonly unknown[] },
): boolean {
  if (!sendAutoIncludeRootFields(res, root, isClientGone)) return false
  if (isClientGone()) return false
  return sendSSEProgress(res, 'root', 0, plan.stages.length)
}
