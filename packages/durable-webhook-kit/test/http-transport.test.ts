import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, describe, expect, it } from 'vitest'

import {
  createWebhookEvent,
  serializeWebhookEvent,
  verifyWebhookSignature,
  type ClaimedDelivery,
} from '../src/index.js'
import {
  HttpWebhookTransport,
  WebhookTransportError,
  type DeliveryTransportInput,
} from '../src/worker.js'

const baseTime = new Date('2026-07-27T12:00:00.000Z')
const secret = 'a-secure-test-secret-with-at-least-32-bytes'
const servers: Server[] = []

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(async (server) => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    }),
  )
})

function delivery(): ClaimedDelivery {
  const event = createWebhookEvent({
    id: 'evt_http_1',
    occurredAt: baseTime,
    payload: { orderId: 'order_42' },
    type: 'order.created',
  })
  return {
    attemptCount: 0,
    body: serializeWebhookEvent(event).body,
    createdAt: baseTime,
    destinationId: 'destination-a',
    event,
    id: '018f6f3c-89d8-7def-a654-0242ac120002',
    idempotencyKey: 'request-1',
    lastErrorCode: null,
    leaseExpiresAt: new Date(baseTime.getTime() + 30_000),
    leaseOwner: 'worker-a',
    nextAttemptAt: baseTime,
    status: 'leased',
    updatedAt: baseTime,
  }
}

async function listen(
  handler: RequestListener,
): Promise<{ readonly server: Server; readonly url: string }> {
  const server = createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address() as AddressInfo
  return { server, url: `http://127.0.0.1:${address.port}/webhooks` }
}

function transportInput(
  url: string,
  overrides: Partial<DeliveryTransportInput['destination']> = {},
): DeliveryTransportInput {
  return {
    delivery: delivery(),
    destination: {
      id: 'destination-a',
      secret,
      url,
      ...overrides,
    },
  }
}

describe('HttpWebhookTransport', () => {
  it('pins the address, sends the exact signed body, and bounds response evidence', async () => {
    let receivedBody = ''
    let receivedHeaders: Readonly<Record<string, string | undefined>> = {}
    const { url } = await listen((request, response) => {
      request.setEncoding('utf8')
      request.on('data', (chunk: string) => {
        receivedBody += chunk
      })
      request.on('end', () => {
        receivedHeaders = Object.fromEntries(
          Object.entries(request.headers).map(([name, value]) => [
            name,
            Array.isArray(value) ? value[0] : value,
          ]),
        )
        response.statusCode = 503
        response.setHeader('Retry-After', '5')
        response.end('x'.repeat(5_000))
      })
    })
    const input = transportInput(url, {
      headers: { 'X-Tenant': 'merchant-42' },
    })
    const transport = new HttpWebhookTransport({
      allowInsecureHttp: true,
      allowPrivateNetworks: true,
      clock: () => new Date(baseTime),
      userAgent: 'delivery-tests/1.0',
    })

    const result = await transport.send(input)

    expect(result).toEqual({
      kind: 'response',
      responseExcerpt: 'x'.repeat(4_096),
      retryAfter: '5',
      statusCode: 503,
    })
    expect(receivedBody).toBe(input.delivery.body)
    expect(receivedHeaders['content-type']).toBe(
      'application/json; charset=utf-8',
    )
    expect(receivedHeaders['user-agent']).toBe('delivery-tests/1.0')
    expect(receivedHeaders['x-tenant']).toBe('merchant-42')
    expect(
      verifyWebhookSignature({
        body: receivedBody,
        headers: receivedHeaders,
        now: baseTime,
        secret,
      }),
    ).toEqual({ valid: true })
  })

  it('returns redirects to the worker instead of following them', async () => {
    const { url } = await listen((_request, response) => {
      response.statusCode = 302
      response.setHeader('Location', 'http://127.0.0.1/internal')
      response.end('redirect blocked')
    })
    const transport = new HttpWebhookTransport({
      allowInsecureHttp: true,
      allowPrivateNetworks: true,
      clock: () => baseTime,
    })

    await expect(transport.send(transportInput(url))).resolves.toEqual({
      kind: 'response',
      responseExcerpt: 'redirect blocked',
      statusCode: 302,
    })
  })

  it('supports zero-byte evidence and a non-aborted caller signal', async () => {
    const { url } = await listen((_request, response) => {
      response.statusCode = 200
      response.end('not retained')
    })
    const transport = new HttpWebhookTransport({
      allowInsecureHttp: true,
      allowPrivateNetworks: true,
      maxResponseBytes: 0,
    })

    await expect(
      transport.send({
        ...transportInput(url),
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({
      kind: 'response',
      responseExcerpt: '',
      statusCode: 200,
    })
  })

  it('normalizes timeouts and caller cancellation as retryable failures', async () => {
    const { url } = await listen(() => undefined)
    const transport = new HttpWebhookTransport({
      allowInsecureHttp: true,
      allowPrivateNetworks: true,
      clock: () => baseTime,
    })

    await expect(
      transport.send(transportInput(url, { timeoutMs: 20 })),
    ).resolves.toEqual({
      errorCode: 'network.timeout',
      kind: 'failure',
      retryable: true,
    })

    const controller = new AbortController()
    controller.abort()
    await expect(
      transport.send({
        ...transportInput(url),
        signal: controller.signal,
      }),
    ).resolves.toEqual({
      errorCode: 'network.aborted',
      kind: 'failure',
      retryable: true,
    })
  })

  it('rejects insecure HTTP and private literal addresses by default', async () => {
    const transport = new HttpWebhookTransport({ clock: () => baseTime })

    await expect(
      transport.send(transportInput('http://127.0.0.1/webhook')),
    ).resolves.toMatchObject({
      errorCode: 'security.insecure-http',
      retryable: false,
    })
    await expect(
      transport.send(transportInput('https://127.0.0.1/webhook')),
    ).resolves.toMatchObject({
      errorCode: 'security.private-address',
      retryable: false,
    })
    await expect(
      transport.send(transportInput('https://[::1]/webhook')),
    ).resolves.toMatchObject({
      errorCode: 'security.private-address',
      retryable: false,
    })
  })

  it('fails closed when any DNS answer is private or malformed', async () => {
    const mixed = new HttpWebhookTransport({
      clock: () => baseTime,
      resolver: () =>
        Promise.resolve([
          { address: '93.184.216.34', family: 4 },
          { address: '10.0.0.4', family: 4 },
        ]),
    })
    const malformed = new HttpWebhookTransport({
      allowPrivateNetworks: true,
      clock: () => baseTime,
      resolver: () =>
        Promise.resolve([{ address: 'not-an-address', family: 4 }]),
    })

    await expect(
      mixed.send(transportInput('https://receiver.example.test/webhook')),
    ).resolves.toMatchObject({
      errorCode: 'security.private-address',
      retryable: false,
    })
    await expect(
      malformed.send(transportInput('https://receiver.example.test/webhook')),
    ).resolves.toMatchObject({
      errorCode: 'network.dns',
      retryable: true,
    })
  })

  it('classifies resolver errors and empty answers as transient DNS failures', async () => {
    const throwing = new HttpWebhookTransport({
      clock: () => baseTime,
      resolver: () => Promise.reject(new Error('DNS unavailable')),
    })
    const empty = new HttpWebhookTransport({
      clock: () => baseTime,
      resolver: () => Promise.resolve([]),
    })

    for (const transport of [throwing, empty]) {
      await expect(
        transport.send(transportInput('https://receiver.example.test/webhook')),
      ).resolves.toEqual({
        errorCode: 'network.dns',
        kind: 'failure',
        retryable: true,
      })
    }
  })

  it.each([
    [
      'different destination',
      {
        input: transportInput('https://receiver.example.test', {
          id: 'destination-b',
        }),
        result: 'configuration.destination-mismatch',
      },
    ],
    [
      'malformed URL',
      {
        input: transportInput('not-a-url'),
        result: 'configuration.url',
      },
    ],
    [
      'embedded credentials',
      {
        input: transportInput('https://user:password@receiver.example.test'),
        result: 'configuration.url',
      },
    ],
    [
      'URL fragment',
      {
        input: transportInput('https://receiver.example.test/webhook#fragment'),
        result: 'configuration.url',
      },
    ],
    [
      'reserved header',
      {
        input: transportInput('https://receiver.example.test', {
          headers: { 'Webhook-Signature': 'forged' },
        }),
        result: 'configuration.header',
      },
    ],
    [
      'invalid header value',
      {
        input: transportInput('https://receiver.example.test', {
          headers: { 'X-Tenant': 'line-one\nline-two' },
        }),
        result: 'configuration.header',
      },
    ],
    [
      'invalid timeout',
      {
        input: transportInput('https://receiver.example.test', {
          timeoutMs: 0,
        }),
        result: 'configuration.timeout',
      },
    ],
  ])('rejects %s configuration', async (_name, fixture) => {
    const transport = new HttpWebhookTransport({
      allowPrivateNetworks: true,
      clock: () => baseTime,
      resolver: () => Promise.resolve([{ address: '127.0.0.1', family: 4 }]),
    })

    await expect(transport.send(fixture.input)).resolves.toMatchObject({
      errorCode: fixture.result,
      kind: 'failure',
      retryable: false,
    })
  })

  it('rejects invalid transport construction and clock inputs', async () => {
    expect(() => new HttpWebhookTransport({ maxResponseBytes: -1 })).toThrow(
      'Maximum response bytes',
    )
    const transport = new HttpWebhookTransport({
      allowPrivateNetworks: true,
      clock: () => new Date(Number.NaN),
      resolver: () => Promise.resolve([{ address: '127.0.0.1', family: 4 }]),
    })

    await expect(
      transport.send(transportInput('https://receiver.example.test/webhook')),
    ).resolves.toMatchObject({
      errorCode: 'configuration.url',
      retryable: false,
    })
  })

  it('normalizes signing failures without exposing the secret', async () => {
    const transport = new HttpWebhookTransport({
      allowPrivateNetworks: true,
      clock: () => baseTime,
      resolver: () => Promise.resolve([{ address: '127.0.0.1', family: 4 }]),
    })

    await expect(
      transport.send(
        transportInput('https://receiver.example.test/webhook', {
          secret: 'too-short',
        }),
      ),
    ).resolves.toEqual({
      errorCode: 'network.error',
      kind: 'failure',
      retryable: true,
    })
  })

  it('normalizes a refused connection as a retryable network failure', async () => {
    const temporary = await listen((_request, response) => {
      response.end()
    })
    const address = temporary.server.address() as AddressInfo
    await new Promise<void>((resolve) => {
      temporary.server.close(() => resolve())
    })
    servers.splice(servers.indexOf(temporary.server), 1)
    const transport = new HttpWebhookTransport({
      allowInsecureHttp: true,
      allowPrivateNetworks: true,
      clock: () => baseTime,
    })

    await expect(
      transport.send(
        transportInput(`http://127.0.0.1:${address.port}/webhook`),
      ),
    ).resolves.toEqual({
      errorCode: 'network.refused',
      kind: 'failure',
      retryable: true,
    })
  })

  it('exposes structured transport errors without leaking configuration', () => {
    const error = new WebhookTransportError(
      'network.dns',
      'DNS unavailable.',
      true,
    )

    expect(error).toMatchObject({
      code: 'network.dns',
      name: 'WebhookTransportError',
      retryable: true,
    })
  })
})
