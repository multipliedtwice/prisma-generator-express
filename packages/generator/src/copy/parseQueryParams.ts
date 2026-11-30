import { isObject, isSafeKey, sanitizeKeys } from './misc'

type QueryParams =
  | string
  | Record<string, unknown>
  | string[]
  | Record<string, unknown>[]
  | undefined

const NUMERIC_KEYS = new Set(['take', 'skip'])
const INTEGER_RE = /^-?\d+$/

const LITERALS = new Map<string, boolean | null>([
  ['true', true],
  ['false', false],
  ['null', null],
])

const looksLikeJson = (value: string): boolean =>
  value.startsWith('{') || value.startsWith('[') || value.startsWith('"')

const tryParseJson = (value: string): { ok: true; value: unknown } | { ok: false } => {
  try {
    return { ok: true, value: sanitizeKeys(JSON.parse(value)) }
  } catch {
    return { ok: false }
  }
}

const parseQueryValue = (value: string, key?: string): unknown => {
  if (looksLikeJson(value)) {
    const json = tryParseJson(value)
    if (json.ok) return json.value
  }
  if (LITERALS.has(value)) return LITERALS.get(value)
  if (key && NUMERIC_KEYS.has(key) && INTEGER_RE.test(value)) {
    return parseInt(value, 10)
  }
  return value
}

export const parseQueryParams = (params: QueryParams): unknown => {
  if (typeof params === 'string') return parseQueryValue(params)
  if (Array.isArray(params)) {
    return params.map((item) =>
      typeof item === 'string' ? parseQueryValue(item) : sanitizeKeys(item),
    )
  }
  if (isObject(params)) {
    const parsedParams: Record<string, unknown> = {}
    for (const key of Object.keys(params)) {
      if (!isSafeKey(key)) continue
      const raw = params[key]
      parsedParams[key] =
        typeof raw === 'string' ? parseQueryValue(raw, key) : sanitizeKeys(raw)
    }
    return parsedParams
  }
  return params
}
