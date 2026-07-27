import { WebhookContractError } from './errors.js'

export type JsonPrimitive = boolean | null | number | string
export type JsonObject = { readonly [key: string]: JsonValue }
export type JsonValue = JsonObject | JsonPrimitive | readonly JsonValue[]

export function canonicalizeJson(value: JsonValue): string {
  return serializeJson(value, new Set<object>(), '$')
}

export function assertJsonValue(value: unknown): asserts value is JsonValue {
  serializeJson(value, new Set<object>(), '$')
}

function serializeJson(
  value: unknown,
  ancestors: Set<object>,
  path: string,
): string {
  if (value === null || typeof value === 'boolean') {
    return String(value)
  }
  if (typeof value === 'string') {
    return JSON.stringify(value)
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw invalidJson(path, 'numbers must be finite')
    }
    return Object.is(value, -0) ? '0' : String(value)
  }
  if (typeof value !== 'object') {
    throw invalidJson(path, `unsupported value type "${typeof value}"`)
  }
  if (ancestors.has(value)) {
    throw invalidJson(path, 'cyclic values are not supported')
  }

  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      return serializeArray(value, ancestors, path)
    }
    return serializeObject(value, ancestors, path)
  } finally {
    ancestors.delete(value)
  }
}

function serializeArray(
  value: readonly unknown[],
  ancestors: Set<object>,
  path: string,
): string {
  const entries: string[] = []
  for (let index = 0; index < value.length; index += 1) {
    if (!(index in value)) {
      throw invalidJson(`${path}[${index}]`, 'sparse arrays are not supported')
    }
    entries.push(serializeJson(value[index], ancestors, `${path}[${index}]`))
  }
  return `[${entries.join(',')}]`
}

function serializeObject(
  value: object,
  ancestors: Set<object>,
  path: string,
): string {
  const prototype = Object.getPrototypeOf(value) as object | null
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalidJson(path, 'objects must use Object.prototype or null')
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw invalidJson(path, 'symbol properties are not supported')
  }

  const record = value as Readonly<Record<string, unknown>>
  const entries = Object.keys(record)
    .sort()
    .map((key) => {
      const nextPath = `${path}.${key}`
      return `${JSON.stringify(key)}:${serializeJson(record[key], ancestors, nextPath)}`
    })

  return `{${entries.join(',')}}`
}

function invalidJson(path: string, reason: string): WebhookContractError {
  return new WebhookContractError(
    'invalid-json',
    `Invalid JSON value at ${path}: ${reason}.`,
  )
}
