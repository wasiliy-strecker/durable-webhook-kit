import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { resolve } from 'node:path'

import {
  createSignatureHeaders,
  type ClaimedDelivery,
  type ClaimDueDeliveriesInput,
  type CompleteAttemptInput,
  type CompleteAttemptResult,
  type DeliveryAttempt,
  type DeliveryDetails,
  type DeliveryRecord,
  type DeliveryStatus,
  type DeliveryStore,
  type EnqueueDeliveryInput,
  type EnqueueDeliveryResult,
  type ListDeliveriesQuery,
  type ReplayDeadDeliveryInput,
} from 'durable-webhook-kit'
import { PostgresDeliveryStoreError } from 'durable-webhook-kit/postgres'
import { afterEach, describe, expect, it } from 'vitest'

import {
  DemoDestinationProvider,
  DemoReceiverState,
} from '../src/destinations.js'
import { ControlPlaneEventBus } from '../src/events.js'
import { buildControlPlane } from '../src/server.js'

const now = new Date('2026-07-27T12:00:00.000Z')
const applications: Array<Awaited<ReturnType<typeof buildControlPlane>>> = []

afterEach(async () => {
  await Promise.all(applications.splice(0).map((app) => app.close()))
})

class MemoryDeliveryStore implements DeliveryStore {
  readonly records = new Map<
    string,
    { attempts: DeliveryAttempt[]; delivery: DeliveryRecord }
  >()
  enqueueError: Error | undefined
  listError: Error | undefined
  replayConflict = false
  private sequence = 0

  claimDue(
    _input: ClaimDueDeliveriesInput,
  ): Promise<readonly ClaimedDelivery[]> {
    return Promise.resolve([])
  }

  completeAttempt(
    _input: CompleteAttemptInput,
  ): Promise<CompleteAttemptResult> {
    return Promise.resolve({ applied: false, reason: 'lease-lost' })
  }

  enqueue(input: EnqueueDeliveryInput): Promise<EnqueueDeliveryResult> {
    if (this.enqueueError) {
      return Promise.reject(this.enqueueError)
    }
    const existing = [...this.records.values()].find(
      ({ delivery }) =>
        delivery.destinationId === input.destinationId &&
        delivery.idempotencyKey === input.idempotencyKey,
    )
    if (existing) {
      return Promise.resolve({
        created: false,
        delivery: existing.delivery,
      })
    }
    this.sequence += 1
    const delivery: DeliveryRecord = Object.freeze({
      attemptCount: 0,
      body: input.body,
      createdAt: input.now,
      destinationId: input.destinationId,
      event: input.event,
      id: `delivery-${this.sequence}`,
      idempotencyKey: input.idempotencyKey,
      lastErrorCode: null,
      leaseExpiresAt: null,
      leaseOwner: null,
      nextAttemptAt: input.now,
      status: 'pending',
      updatedAt: input.now,
    })
    this.records.set(delivery.id, { attempts: [], delivery })
    return Promise.resolve({ created: true, delivery })
  }

  getDelivery(id: string): Promise<DeliveryDetails | undefined> {
    const entry = this.records.get(id)
    return Promise.resolve(
      entry
        ? {
            attempts: entry.attempts,
            delivery: entry.delivery,
          }
        : undefined,
    )
  }

  listDeliveries(
    query: ListDeliveriesQuery = {},
  ): Promise<readonly DeliveryRecord[]> {
    if (this.listError) {
      return Promise.reject(this.listError)
    }
    return Promise.resolve(
      [...this.records.values()]
        .map(({ delivery }) => delivery)
        .filter((delivery) => !query.status || delivery.status === query.status)
        .slice(0, query.limit ?? 50),
    )
  }

  releaseLeases(_workerId: string, _now: Date): Promise<number> {
    return Promise.resolve(0)
  }

  replayDead(
    input: ReplayDeadDeliveryInput,
  ): Promise<DeliveryRecord | undefined> {
    const entry = this.records.get(input.deliveryId)
    if (this.replayConflict || !entry || entry.delivery.status !== 'dead') {
      return Promise.resolve(undefined)
    }
    entry.delivery = Object.freeze({
      ...entry.delivery,
      lastErrorCode: null,
      nextAttemptAt: input.now,
      status: 'pending',
      updatedAt: input.now,
    })
    return Promise.resolve(entry.delivery)
  }

  seed(status: DeliveryStatus): DeliveryRecord {
    const id = randomUUID()
    const delivery: DeliveryRecord = Object.freeze({
      attemptCount: status === 'dead' ? 8 : 1,
      body: '{"seed":true}',
      createdAt: now,
      destinationId: 'demo-healthy',
      event: {
        id: `evt_${id}`,
        occurredAt: now.toISOString(),
        payload: { seed: true },
        type: 'seed.created',
      },
      id,
      idempotencyKey: id,
      lastErrorCode: status === 'dead' ? 'attempts.exhausted' : null,
      leaseExpiresAt:
        status === 'leased' ? new Date(now.getTime() + 30_000) : null,
      leaseOwner: status === 'leased' ? 'worker-a' : null,
      nextAttemptAt: now,
      status,
      updatedAt: now,
    })
    this.records.set(id, { attempts: [], delivery })
    return delivery
  }
}

async function createApplication(
  options: {
    readonly eventBus?: ControlPlaneEventBus
    readonly healthCheck?: () => Promise<void>
    readonly receiverState?: DemoReceiverState
    readonly store?: MemoryDeliveryStore
  } = {},
): Promise<{
  readonly app: Awaited<ReturnType<typeof buildControlPlane>>
  readonly destinations: DemoDestinationProvider
  readonly store: MemoryDeliveryStore
}> {
  const destinations = new DemoDestinationProvider('http://127.0.0.1:8787')
  const store = options.store ?? new MemoryDeliveryStore()
  const app = await buildControlPlane({
    clock: () => new Date(now),
    destinations,
    ...(options.eventBus ? { eventBus: options.eventBus } : {}),
    ...(options.healthCheck ? { healthCheck: options.healthCheck } : {}),
    ...(options.receiverState ? { receiverState: options.receiverState } : {}),
    store,
  })
  applications.push(app)
  return { app, destinations, store }
}

describe('control plane operations API', () => {
  it('reports readiness and publishes OpenAPI documentation', async () => {
    const { app } = await createApplication({
      healthCheck: () => Promise.resolve(),
    })

    const health = await app.inject({ method: 'GET', url: '/api/health' })
    const specification = await app.inject({
      method: 'GET',
      url: '/docs/json',
    })

    expect(health.json()).toEqual({ database: 'ready', status: 'ok' })
    expect(specification.statusCode).toBe(200)
    expect(specification.json()).toMatchObject({
      info: { title: 'Durable Webhook Kit API', version: '0.1.0' },
    })
  })

  it('returns degraded readiness without exposing the database error', async () => {
    const { app } = await createApplication({
      healthCheck: () => Promise.reject(new Error('password leaked here')),
    })

    const response = await app.inject({ method: 'GET', url: '/api/health' })

    expect(response.statusCode).toBe(503)
    expect(response.json()).toEqual({
      database: 'unavailable',
      status: 'degraded',
    })
    expect(response.body).not.toContain('password')
  })

  it('summarizes each status and exposes safe receiver metadata', async () => {
    const store = new MemoryDeliveryStore()
    for (const status of ['dead', 'leased', 'pending', 'succeeded'] as const) {
      store.seed(status)
    }
    const { app } = await createApplication({ store })

    const response = await app.inject({
      method: 'GET',
      url: '/api/dashboard',
    })

    expect(response.json()).toMatchObject({
      countLimit: 100,
      counts: { dead: 1, leased: 1, pending: 1, succeeded: 1 },
      generatedAt: now.toISOString(),
    })
    expect(response.json<{ profiles: unknown[] }>().profiles).toHaveLength(5)
    expect(response.body).not.toContain('demo-only-healthy-secret')
  })

  it('enqueues, lists, and inspects a canonical event', async () => {
    const events: string[] = []
    const eventBus = new ControlPlaneEventBus()
    eventBus.subscribe(({ type }) => events.push(type))
    const { app } = await createApplication({ eventBus })

    const created = await app.inject({
      method: 'POST',
      payload: {
        destinationId: 'demo-healthy',
        eventType: 'order.created',
        idempotencyKey: 'request-42',
        payload: { amount: 42, currency: 'EUR' },
      },
      url: '/api/events',
    })
    const deliveryId = created.json<{ delivery: { id: string } }>().delivery.id
    const listed = await app.inject({
      method: 'GET',
      url: '/api/deliveries?status=pending&limit=10',
    })
    const details = await app.inject({
      method: 'GET',
      url: `/api/deliveries/${deliveryId}`,
    })

    expect(created.statusCode).toBe(201)
    expect(created.json()).toMatchObject({
      created: true,
      delivery: {
        destinationId: 'demo-healthy',
        event: {
          payload: { amount: 42, currency: 'EUR' },
          type: 'order.created',
        },
        status: 'pending',
      },
    })
    expect(listed.json<{ items: unknown[] }>().items).toHaveLength(1)
    expect(details.json()).toMatchObject({
      attempts: [],
      delivery: { id: deliveryId },
    })
    expect(events).toEqual(['delivery.enqueued'])
  })

  it('makes an explicit event envelope idempotent across HTTP retries', async () => {
    const { app } = await createApplication()
    const payload = {
      destinationId: 'demo-healthy',
      eventId: 'evt_client_request_42',
      eventType: 'order.created',
      idempotencyKey: 'request-42',
      occurredAt: now.toISOString(),
      payload: { orderId: 'order-42' },
    }

    const first = await app.inject({
      method: 'POST',
      payload,
      url: '/api/events',
    })
    const duplicate = await app.inject({
      method: 'POST',
      payload,
      url: '/api/events',
    })
    const all = await app.inject({
      method: 'GET',
      url: '/api/deliveries',
    })

    expect(first.statusCode).toBe(201)
    expect(duplicate.statusCode).toBe(200)
    expect(duplicate.json()).toMatchObject({
      created: false,
      delivery: { id: first.json<{ delivery: { id: string } }>().delivery.id },
    })
    expect(all.json<{ items: unknown[] }>().items).toHaveLength(1)
  })

  it('returns useful validation and not-found responses', async () => {
    const { app } = await createApplication()

    const invalid = await app.inject({
      method: 'POST',
      payload: { destinationId: 'demo-healthy' },
      url: '/api/events',
    })
    const unknownDestination = await app.inject({
      method: 'POST',
      payload: {
        destinationId: 'not-configured',
        eventType: 'order.created',
        payload: {},
      },
      url: '/api/events',
    })
    const unknownDelivery = await app.inject({
      method: 'GET',
      url: '/api/deliveries/not-found',
    })

    expect(invalid.statusCode).toBe(400)
    expect(invalid.json<{ title: string }>().title).toBe(
      'Request validation failed',
    )
    expect(unknownDestination.statusCode).toBe(404)
    expect(unknownDelivery.statusCode).toBe(404)
  })

  it('maps store conflicts and unexpected failures to problem details', async () => {
    const store = new MemoryDeliveryStore()
    const { app } = await createApplication({ store })
    const payload = {
      destinationId: 'demo-healthy',
      eventType: 'order.created',
      payload: {},
    }
    store.enqueueError = new PostgresDeliveryStoreError(
      'event-conflict',
      'The immutable event changed.',
    )

    const conflict = await app.inject({
      method: 'POST',
      payload,
      url: '/api/events',
    })
    store.enqueueError = new PostgresDeliveryStoreError(
      'invalid-input',
      'The input is invalid.',
    )
    const invalid = await app.inject({
      method: 'POST',
      payload,
      url: '/api/events',
    })
    store.enqueueError = undefined
    store.listError = new Error('database password must not escape')
    const internal = await app.inject({
      method: 'GET',
      url: '/api/dashboard',
    })

    expect(conflict.statusCode).toBe(409)
    expect(conflict.json()).toMatchObject({ title: 'Delivery conflict' })
    expect(invalid.statusCode).toBe(400)
    expect(invalid.json()).toMatchObject({ title: 'Invalid delivery input' })
    expect(internal.statusCode).toBe(500)
    expect(internal.body).not.toContain('password')
  })

  it('replays only dead deliveries and retains their identity', async () => {
    const events: string[] = []
    const eventBus = new ControlPlaneEventBus()
    eventBus.subscribe(({ type }) => events.push(type))
    const store = new MemoryDeliveryStore()
    const dead = store.seed('dead')
    const pending = store.seed('pending')
    const { app } = await createApplication({ eventBus, store })

    const replayed = await app.inject({
      method: 'POST',
      url: `/api/deliveries/${dead.id}/replay`,
    })
    const conflicted = await app.inject({
      method: 'POST',
      url: `/api/deliveries/${pending.id}/replay`,
    })
    const missing = await app.inject({
      method: 'POST',
      url: '/api/deliveries/missing/replay',
    })

    expect(replayed.json()).toMatchObject({
      delivery: { id: dead.id, status: 'pending' },
    })
    expect(conflicted.statusCode).toBe(409)
    expect(missing.statusCode).toBe(404)
    expect(events).toEqual(['delivery.replayed'])
  })

  it('detects a replay race after the initial state check', async () => {
    const store = new MemoryDeliveryStore()
    const dead = store.seed('dead')
    store.replayConflict = true
    const { app } = await createApplication({ store })

    const response = await app.inject({
      method: 'POST',
      url: `/api/deliveries/${dead.id}/replay`,
    })

    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ title: 'Replay conflict' })
  })

  it('streams control-plane events to connected operations clients', async () => {
    const eventBus = new ControlPlaneEventBus()
    const { app } = await createApplication({ eventBus })
    await app.listen({ host: '127.0.0.1', port: 0 })
    const address = app.server.address() as AddressInfo
    const controller = new AbortController()
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/events`,
      { signal: controller.signal },
    )
    const reader = response.body?.getReader()
    const first = await reader?.read()
    eventBus.publish('delivery.updated', { deliveryId: 'delivery-1' }, now)
    const second = await reader?.read()
    controller.abort()

    const text = new TextDecoder().decode(
      Buffer.concat([
        Buffer.from(first?.value ?? []),
        Buffer.from(second?.value ?? []),
      ]),
    )
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    expect(text).toContain('event: connected')
    expect(text).toContain('delivery.updated')
  })

  it('serves the built console with an API-safe fallback', async () => {
    const destinations = new DemoDestinationProvider('http://127.0.0.1:8787')
    const app = await buildControlPlane({
      consoleRoot: resolve(import.meta.dirname, 'fixtures/public'),
      destinations,
      store: new MemoryDeliveryStore(),
    })
    applications.push(app)

    const document = await app.inject({
      headers: { accept: 'text/html' },
      method: 'GET',
      url: '/delivery/deep-link',
    })
    const missingApi = await app.inject({
      headers: { accept: 'application/json' },
      method: 'GET',
      url: '/api/not-real',
    })

    expect(document.statusCode).toBe(200)
    expect(document.body).toContain('Console fixture')
    expect(missingApi.statusCode).toBe(404)
    expect(missingApi.json()).toMatchObject({ title: 'Route not found' })
  })
})

describe('demo receiver profiles', () => {
  it('verifies exact-body signatures and recovers after flaky attempts', async () => {
    const { app, destinations } = await createApplication()
    const destination = await destinations.getDestination('demo-flaky')
    expect(destination).toBeDefined()
    const body = '{"event":"signed"}'
    const headers = createSignatureHeaders({
      body,
      secret: destination?.secret ?? '',
      timestamp: Math.floor(now.getTime() / 1_000),
      webhookId: 'delivery-flaky',
    })

    const responses = []
    for (let attempt = 0; attempt < 3; attempt += 1) {
      responses.push(
        await app.inject({
          headers: {
            ...headers,
            'content-type': 'application/json',
          },
          method: 'POST',
          payload: body,
          url: '/receiver/flaky',
        }),
      )
    }

    expect(responses.map(({ statusCode }) => statusCode)).toEqual([
      503, 503, 204,
    ])
  })

  it('models Retry-After, permanent rejection, and unknown profiles', async () => {
    const { app, destinations } = await createApplication()

    async function signedRequest(
      destinationId: string,
      path: string,
      webhookId: string,
    ) {
      const destination = await destinations.getDestination(destinationId)
      const body = '{"demo":true}'
      return await app.inject({
        headers: {
          ...createSignatureHeaders({
            body,
            secret: destination?.secret ?? '',
            timestamp: Math.floor(now.getTime() / 1_000),
            webhookId,
          }),
          'content-type': 'application/json',
        },
        method: 'POST',
        payload: body,
        url: path,
      })
    }

    const limited = await signedRequest(
      'demo-rate-limited',
      '/receiver/rate-limited',
      'delivery-limited',
    )
    const recovered = await signedRequest(
      'demo-rate-limited',
      '/receiver/rate-limited',
      'delivery-limited',
    )
    const healthy = await signedRequest(
      'demo-healthy',
      '/receiver/healthy',
      'delivery-healthy',
    )
    const rejected = await signedRequest(
      'demo-rejected',
      '/receiver/rejected',
      'delivery-rejected',
    )
    const unknown = await app.inject({
      method: 'POST',
      payload: {},
      url: '/receiver/unknown',
    })

    expect(limited.statusCode).toBe(429)
    expect(limited.headers['retry-after']).toBe('2')
    expect(recovered.statusCode).toBe(204)
    expect(healthy.statusCode).toBe(204)
    expect(rejected.statusCode).toBe(422)
    expect(unknown.statusCode).toBe(404)
  })

  it('rejects unsigned or modified requests', async () => {
    const { app } = await createApplication()

    const response = await app.inject({
      method: 'POST',
      payload: { modified: true },
      url: '/receiver/healthy',
    })

    expect(response.statusCode).toBe(401)
    expect(response.json()).toMatchObject({
      error: 'invalid-signature',
      reason: 'missing-header',
    })
  })

  it('models a receiver response that exceeds the transport timeout', async () => {
    const { app, destinations } = await createApplication()
    const destination = await destinations.getDestination('demo-slow')
    const body = '{"demo":"slow"}'

    const response = await app.inject({
      headers: {
        ...createSignatureHeaders({
          body,
          secret: destination?.secret ?? '',
          timestamp: Math.floor(now.getTime() / 1_000),
          webhookId: 'delivery-slow',
        }),
        'content-type': 'application/json',
      },
      method: 'POST',
      payload: body,
      url: '/receiver/slow',
    })

    expect(response.statusCode).toBe(204)
  })
})

describe('control-plane support components', () => {
  it('isolates event listeners and supports unsubscribe', () => {
    const bus = new ControlPlaneEventBus()
    const received: string[] = []
    bus.subscribe(() => {
      throw new Error('disconnected')
    })
    const unsubscribe = bus.subscribe(({ type }) => received.push(type))

    const first = bus.publish('first', { value: 1 }, now)
    unsubscribe()
    bus.publish('second', { value: 2 }, now)

    expect(first).toEqual({
      data: { value: 1 },
      id: 1,
      occurredAt: now.toISOString(),
      type: 'first',
    })
    expect(received).toEqual(['first'])
  })

  it('resolves profiles without exposing unknown destinations', async () => {
    const provider = new DemoDestinationProvider('http://127.0.0.1:8787///')

    expect(await provider.getDestination('demo-healthy')).toMatchObject({
      id: 'demo-healthy',
      url: 'http://127.0.0.1:8787/receiver/healthy',
    })
    expect(await provider.getDestination('unknown')).toBeUndefined()
    expect(provider.getProfileBySlug('unknown')).toBeUndefined()
    expect(provider.listProfiles()).toHaveLength(5)
  })

  it('tracks and resets receiver attempts', () => {
    const state = new DemoReceiverState()

    expect(state.nextAttempt('delivery-1')).toBe(1)
    expect(state.nextAttempt('delivery-1')).toBe(2)
    state.reset()
    expect(state.nextAttempt('delivery-1')).toBe(1)
  })
})
