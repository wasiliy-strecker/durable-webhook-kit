import { lookup } from 'node:dns/promises'
import {
  request as requestHttp,
  validateHeaderName,
  validateHeaderValue,
  type IncomingMessage,
} from 'node:http'
import { request as requestHttps } from 'node:https'
import { isIP } from 'node:net'

import { createSignatureHeaders } from '../core/signature.js'
import type { ClaimedDelivery } from '../core/store.js'
import type { WebhookDestination } from './destination.js'
import { isPublicAddress } from './security.js'

export interface ResolvedAddress {
  readonly address: string
  readonly family: 4 | 6
}

export type HostResolver = (
  hostname: string,
) => Promise<readonly ResolvedAddress[]>

export interface DeliveryTransportInput {
  readonly delivery: ClaimedDelivery
  readonly destination: WebhookDestination
  readonly signal?: AbortSignal
}

export type DeliveryTransportResult =
  | {
      readonly kind: 'failure'
      readonly errorCode: string
      readonly responseExcerpt?: string
      readonly retryable: boolean
    }
  | {
      readonly kind: 'response'
      readonly responseExcerpt: string
      readonly retryAfter?: string
      readonly statusCode: number
    }

export interface DeliveryTransport {
  send(input: DeliveryTransportInput): Promise<DeliveryTransportResult>
}

export interface HttpWebhookTransportOptions {
  readonly allowInsecureHttp?: boolean
  readonly allowPrivateNetworks?: boolean
  readonly clock?: () => Date
  readonly maxResponseBytes?: number
  readonly resolver?: HostResolver
  readonly userAgent?: string
}

export type WebhookTransportErrorCode =
  | 'configuration.destination-mismatch'
  | 'configuration.header'
  | 'configuration.timeout'
  | 'configuration.url'
  | 'network.dns'
  | 'network.empty-response'
  | 'network.error'
  | 'security.insecure-http'
  | 'security.private-address'

export class WebhookTransportError extends Error {
  constructor(
    readonly code: WebhookTransportErrorCode,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message)
    this.name = 'WebhookTransportError'
  }
}

const defaultMaximumResponseBytes = 4_096
const defaultTimeoutMs = 10_000
const maximumTimeoutMs = 120_000
const reservedHeaders = new Set([
  'connection',
  'content-length',
  'content-type',
  'host',
  'transfer-encoding',
  'webhook-id',
  'webhook-signature',
  'webhook-timestamp',
])

export class HttpWebhookTransport implements DeliveryTransport {
  private readonly allowInsecureHttp: boolean
  private readonly allowPrivateNetworks: boolean
  private readonly clock: () => Date
  private readonly maxResponseBytes: number
  private readonly resolver: HostResolver
  private readonly userAgent: string

  constructor(options: HttpWebhookTransportOptions = {}) {
    this.allowInsecureHttp = options.allowInsecureHttp ?? false
    this.allowPrivateNetworks = options.allowPrivateNetworks ?? false
    this.clock = options.clock ?? (() => new Date())
    this.maxResponseBytes =
      options.maxResponseBytes ?? defaultMaximumResponseBytes
    this.resolver = options.resolver ?? resolveHostname
    this.userAgent =
      options.userAgent ??
      'durable-webhook-kit/0.1 (+https://github.com/wasiliy-strecker/durable-webhook-kit)'

    if (
      !Number.isInteger(this.maxResponseBytes) ||
      this.maxResponseBytes < 0 ||
      this.maxResponseBytes > 65_536
    ) {
      throw new RangeError(
        'Maximum response bytes must be an integer from 0 to 65536.',
      )
    }
  }

  async send(input: DeliveryTransportInput): Promise<DeliveryTransportResult> {
    try {
      return await this.sendValidated(input)
    } catch (error) {
      if (error instanceof WebhookTransportError) {
        return Object.freeze({
          errorCode: error.code,
          kind: 'failure' as const,
          retryable: error.retryable,
        })
      }
      return Object.freeze({
        errorCode: normalizeNetworkError(error),
        kind: 'failure' as const,
        retryable: true,
      })
    }
  }

  private async sendValidated(
    input: DeliveryTransportInput,
  ): Promise<DeliveryTransportResult> {
    if (input.destination.id !== input.delivery.destinationId) {
      throw permanentError(
        'configuration.destination-mismatch',
        'Resolved destination does not match the claimed delivery.',
      )
    }

    const destinationUrl = parseDestinationUrl(input.destination.url)
    const timeoutMs = readTimeout(input.destination.timeoutMs)
    const address = await this.resolveAddress(destinationUrl)
    const requestUrl = createPinnedUrl(destinationUrl, address)
    const now = this.clock()
    if (!Number.isFinite(now.getTime())) {
      throw permanentError(
        'configuration.url',
        'Transport clock returned an invalid date.',
      )
    }
    const headers = createRequestHeaders(
      input,
      destinationUrl,
      now,
      this.userAgent,
    )
    const requestOptions: PerformRequestInput['requestOptions'] =
      destinationUrl.protocol === 'https:' &&
      isIP(normalizeHostname(destinationUrl.hostname)) === 0
        ? { headers, method: 'POST', servername: destinationUrl.hostname }
        : { headers, method: 'POST' }

    return await performRequest({
      body: input.delivery.body,
      maxResponseBytes: this.maxResponseBytes,
      requestOptions,
      requestUrl,
      ...(input.signal ? { signal: input.signal } : {}),
      timeoutMs,
    })
  }

  private async resolveAddress(url: URL): Promise<ResolvedAddress> {
    if (url.protocol === 'http:' && !this.allowInsecureHttp) {
      throw permanentError(
        'security.insecure-http',
        'Plain HTTP destinations are disabled.',
      )
    }
    const hostname = normalizeHostname(url.hostname)
    let addresses: readonly ResolvedAddress[]
    const literalFamily = isIP(hostname)
    if (literalFamily === 4 || literalFamily === 6) {
      addresses = [{ address: hostname, family: literalFamily }]
    } else {
      try {
        addresses = await this.resolver(hostname)
      } catch {
        throw transientError(
          'network.dns',
          'Destination hostname resolution failed.',
        )
      }
    }
    if (addresses.length === 0) {
      throw transientError(
        'network.dns',
        'Destination hostname resolved to no addresses.',
      )
    }
    if (
      !this.allowPrivateNetworks &&
      addresses.some((address) => !isPublicAddress(address))
    ) {
      throw permanentError(
        'security.private-address',
        'Destination resolves to a private, local, or reserved address.',
      )
    }
    const selected = addresses[0]
    if (!selected || isIP(selected.address) !== selected.family) {
      throw transientError(
        'network.dns',
        'Destination resolver returned an invalid address.',
      )
    }
    return selected
  }
}

interface PerformRequestInput {
  readonly body: string
  readonly maxResponseBytes: number
  readonly requestOptions: {
    readonly headers: Readonly<Record<string, string>>
    readonly method: 'POST'
    readonly servername?: string
  }
  readonly requestUrl: URL
  readonly signal?: AbortSignal
  readonly timeoutMs: number
}

async function performRequest(
  input: PerformRequestInput,
): Promise<DeliveryTransportResult> {
  return await new Promise((resolve) => {
    const requestFunction =
      input.requestUrl.protocol === 'https:' ? requestHttps : requestHttp
    let timedOut = false
    const request = requestFunction(
      input.requestUrl,
      input.requestOptions,
      (response) => {
        readResponse(response, input.maxResponseBytes)
          .then(resolve)
          .catch((error: unknown) => {
            resolve(networkFailure(error))
          })
      },
    )

    const onAbort = (): void => {
      request.destroy(abortError())
    }
    if (input.signal?.aborted) {
      onAbort()
    } else {
      input.signal?.addEventListener('abort', onAbort, { once: true })
    }
    request.setTimeout(input.timeoutMs, () => {
      timedOut = true
      request.destroy(new Error('Webhook request timed out.'))
    })
    request.once('close', () => {
      input.signal?.removeEventListener('abort', onAbort)
    })
    request.once('error', (error) => {
      resolve(
        Object.freeze({
          errorCode: timedOut
            ? 'network.timeout'
            : normalizeNetworkError(error),
          kind: 'failure' as const,
          retryable: true,
        }),
      )
    })
    request.end(input.body)
  })
}

async function readResponse(
  response: IncomingMessage,
  maximumBytes: number,
): Promise<DeliveryTransportResult> {
  const statusCode = response.statusCode
  if (!statusCode) {
    response.resume()
    throw transientError(
      'network.empty-response',
      'Destination returned no HTTP status.',
    )
  }

  const chunks: Buffer[] = []
  let collectedBytes = 0
  for await (const value of response as AsyncIterable<Uint8Array>) {
    const chunk = Buffer.from(value)
    const remaining = maximumBytes - collectedBytes
    if (remaining > 0) {
      chunks.push(chunk.subarray(0, remaining))
      collectedBytes += Math.min(chunk.length, remaining)
    }
  }
  const retryAfter = response.headersDistinct['retry-after']?.[0]
  const result = {
    kind: 'response' as const,
    responseExcerpt: Buffer.concat(chunks).toString('utf8'),
    statusCode,
    ...(retryAfter === undefined ? {} : { retryAfter }),
  }
  return Object.freeze(result)
}

function createRequestHeaders(
  input: DeliveryTransportInput,
  destinationUrl: URL,
  now: Date,
  userAgent: string,
): Readonly<Record<string, string>> {
  const customHeaders = input.destination.headers ?? {}
  for (const [name, value] of Object.entries(customHeaders)) {
    const normalizedName = name.toLowerCase()
    if (reservedHeaders.has(normalizedName)) {
      throw permanentError(
        'configuration.header',
        `Destination header "${name}" is managed by the transport.`,
      )
    }
    try {
      validateHeaderName(name)
      validateHeaderValue(name, value)
    } catch {
      throw permanentError(
        'configuration.header',
        `Destination header "${name}" is not a valid HTTP header.`,
      )
    }
  }

  const bodyLength = Buffer.byteLength(input.delivery.body, 'utf8')
  return Object.freeze({
    ...customHeaders,
    ...createSignatureHeaders({
      body: input.delivery.body,
      secret: input.destination.secret,
      timestamp: Math.floor(now.getTime() / 1_000),
      webhookId: input.delivery.id,
    }),
    'Content-Length': String(bodyLength),
    'Content-Type': 'application/json; charset=utf-8',
    Host: destinationUrl.host,
    'User-Agent': userAgent,
  })
}

function parseDestinationUrl(value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw permanentError('configuration.url', 'Destination URL is not valid.')
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.hash.length > 0 ||
    url.hostname.length === 0 ||
    value.length > 2_048
  ) {
    throw permanentError(
      'configuration.url',
      'Destination URL must be an HTTP(S) URL without credentials or fragments.',
    )
  }
  return url
}

function readTimeout(value: number | undefined): number {
  const timeoutMs = value ?? defaultTimeoutMs
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > maximumTimeoutMs
  ) {
    throw permanentError(
      'configuration.timeout',
      `Destination timeout must be an integer from 1 to ${maximumTimeoutMs} milliseconds.`,
    )
  }
  return timeoutMs
}

function createPinnedUrl(url: URL, address: ResolvedAddress): URL {
  const pinned = new URL(url)
  pinned.hostname =
    address.family === 6 ? `[${address.address}]` : address.address
  return pinned
}

function normalizeHostname(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname
}

async function resolveHostname(
  hostname: string,
): Promise<readonly ResolvedAddress[]> {
  const addresses = await lookup(hostname, { all: true, verbatim: true })
  return Object.freeze(
    addresses.flatMap(({ address, family }) =>
      family === 4 || family === 6 ? [Object.freeze({ address, family })] : [],
    ),
  )
}

function networkFailure(error: unknown): DeliveryTransportResult {
  if (error instanceof WebhookTransportError) {
    return Object.freeze({
      errorCode: error.code,
      kind: 'failure',
      retryable: error.retryable,
    })
  }
  return Object.freeze({
    errorCode: normalizeNetworkError(error),
    kind: 'failure',
    retryable: true,
  })
}

function normalizeNetworkError(error: unknown): string {
  if (error instanceof Error && error.name === 'AbortError') {
    return 'network.aborted'
  }
  const code =
    error &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string'
      ? error.code
      : undefined
  switch (code) {
    case 'ECONNREFUSED':
      return 'network.refused'
    case 'ECONNRESET':
      return 'network.reset'
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return 'network.dns'
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
    case 'CERT_HAS_EXPIRED':
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
      return 'network.tls'
    default:
      return 'network.error'
  }
}

function abortError(): Error {
  const error = new Error('Webhook request aborted.')
  error.name = 'AbortError'
  return error
}

function permanentError(
  code: WebhookTransportErrorCode,
  message: string,
): WebhookTransportError {
  return new WebhookTransportError(code, message, false)
}

function transientError(
  code: WebhookTransportErrorCode,
  message: string,
): WebhookTransportError {
  return new WebhookTransportError(code, message, true)
}
