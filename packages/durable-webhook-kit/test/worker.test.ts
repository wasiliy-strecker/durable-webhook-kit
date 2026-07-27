import { randomUUID } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  createWebhookEvent,
  serializeWebhookEvent,
  type ClaimedDelivery,
  type CompleteAttemptInput,
  type CompleteAttemptResult,
  type DeliveryDetails,
  type DeliveryRecord,
  type DeliveryStore,
  type EnqueueDeliveryInput,
  type EnqueueDeliveryResult,
  type ListDeliveriesQuery,
  type ReplayDeadDeliveryInput,
} from '../src/index.js'
import {
  ManualClock,
  ScriptedDeliveryTransport,
  StaticDestinationProvider,
} from '../src/testkit.js'
import {
  WebhookDeliveryWorker,
  type WebhookWorkerEvent,
} from '../src/worker.js'

const baseTime = new Date('2026-07-27T12:00:00.000Z')
const secret = 'a-secure-test-secret-with-at-least-32-bytes'

function claimedDelivery(
  overrides: Partial<ClaimedDelivery> = {},
): ClaimedDelivery {
  const event = createWebhookEvent({
    id: 'evt_worker_1',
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
    id: randomUUID(),
    idempotencyKey: 'request-1',
    lastErrorCode: null,
    leaseExpiresAt: new Date(baseTime.getTime() + 30_000),
    leaseOwner: 'worker-a',
    nextAttemptAt: baseTime,
    status: 'leased',
    updatedAt: baseTime,
    ...overrides,
  }
}

class RecordingStore implements DeliveryStore {
  readonly completions: CompleteAttemptInput[] = []
  readonly releases: Array<{ readonly now: Date; readonly workerId: string }> =
    []
  claimFailures = false
  completeFailures = false
  leaseLost = false

  constructor(readonly claims: ClaimedDelivery[]) {}

  claimDue(): Promise<readonly ClaimedDelivery[]> {
    if (this.claimFailures) {
      return Promise.reject(new Error('Database temporarily unavailable.'))
    }
    return Promise.resolve(this.claims.splice(0))
  }

  completeAttempt(input: CompleteAttemptInput): Promise<CompleteAttemptResult> {
    this.completions.push(input)
    if (this.completeFailures) {
      return Promise.reject(new Error('Completion failed.'))
    }
    if (this.leaseLost) {
      return Promise.resolve({ applied: false, reason: 'lease-lost' })
    }
    const claimedBase = claimedDelivery({
      attemptCount: 1,
      id: input.deliveryId,
    })
    const claimed: DeliveryRecord = {
      ...claimedBase,
      leaseExpiresAt: null,
      leaseOwner: null,
      status:
        input.completion.kind === 'succeeded'
          ? 'succeeded'
          : input.completion.kind === 'retry'
            ? 'pending'
            : 'dead',
    }
    return Promise.resolve({
      applied: true,
      attempt: {
        deliveryId: input.deliveryId,
        durationMs: input.attempt.durationMs,
        errorCode: input.attempt.errorCode ?? null,
        finishedAt: input.attempt.finishedAt,
        id: randomUUID(),
        number: 1,
        outcome:
          input.completion.kind === 'succeeded'
            ? 'succeeded'
            : input.completion.kind === 'retry'
              ? 'retry-scheduled'
              : 'dead',
        responseExcerpt: input.attempt.responseExcerpt ?? null,
        startedAt: input.attempt.startedAt,
        statusCode: input.attempt.statusCode ?? null,
        workerId: input.workerId,
      },
      delivery: claimed,
    })
  }

  enqueue(_input: EnqueueDeliveryInput): Promise<EnqueueDeliveryResult> {
    return Promise.reject(new Error('Not used by worker tests.'))
  }

  getDelivery(_id: string): Promise<DeliveryDetails | undefined> {
    return Promise.resolve(undefined)
  }

  listDeliveries(
    _query?: ListDeliveriesQuery,
  ): Promise<readonly DeliveryRecord[]> {
    return Promise.resolve([])
  }

  releaseLeases(workerId: string, now: Date): Promise<number> {
    this.releases.push({ now, workerId })
    return Promise.resolve(0)
  }

  replayDead(
    _input: ReplayDeadDeliveryInput,
  ): Promise<DeliveryRecord | undefined> {
    return Promise.resolve(undefined)
  }
}

function createWorker(
  store: RecordingStore,
  transport: ScriptedDeliveryTransport,
  options: {
    readonly clock?: ManualClock
    readonly destinations?: StaticDestinationProvider
    readonly observer?: (event: WebhookWorkerEvent) => void
    readonly random?: () => number
  } = {},
): WebhookDeliveryWorker {
  return new WebhookDeliveryWorker({
    clock: options.clock?.now ?? (() => new Date(baseTime)),
    destinations:
      options.destinations ??
      new StaticDestinationProvider([
        {
          id: 'destination-a',
          secret,
          url: 'https://receiver.example.test/webhooks',
        },
      ]),
    ...(options.observer ? { observer: options.observer } : {}),
    random: options.random ?? (() => 0),
    store,
    transport,
    workerId: 'worker-a',
  })
}

describe('WebhookDeliveryWorker', () => {
  it('completes a successful response and emits metadata-only events', async () => {
    const delivery = claimedDelivery()
    const store = new RecordingStore([delivery])
    const transport = new ScriptedDeliveryTransport()
    const events: WebhookWorkerEvent[] = []
    transport.enqueue({
      kind: 'response',
      responseExcerpt: '{"accepted":true}',
      statusCode: 204,
    })

    const result = await createWorker(store, transport, {
      observer: (event) => events.push(event),
    }).runOnce(new AbortController().signal)

    expect(result).toEqual({
      claimed: 1,
      completed: 1,
      failed: 0,
      leaseLost: 0,
    })
    expect(store.completions[0]).toMatchObject({
      attempt: {
        responseExcerpt: '{"accepted":true}',
        statusCode: 204,
      },
      completion: { kind: 'succeeded' },
      deliveryId: delivery.id,
    })
    expect(events.map(({ type }) => type)).toEqual([
      'cycle.claimed',
      'delivery.completed',
    ])
    expect(transport.requests[0]?.delivery.id).toBe(delivery.id)
  })

  it('honors Retry-After for a transient HTTP response', async () => {
    const clock = new ManualClock(baseTime)
    const store = new RecordingStore([claimedDelivery()])
    const transport = new ScriptedDeliveryTransport()
    transport.enqueue({
      kind: 'response',
      responseExcerpt: 'busy',
      retryAfter: '7',
      statusCode: 503,
    })

    await createWorker(store, transport, { clock }).runOnce()

    expect(store.completions[0]).toMatchObject({
      attempt: { errorCode: 'http.503', statusCode: 503 },
      completion: {
        errorCode: 'http.503',
        kind: 'retry',
        nextAttemptAt: new Date(baseTime.getTime() + 7_000),
      },
    })
  })

  it('marks permanent responses and transport policy failures dead', async () => {
    const store = new RecordingStore([
      claimedDelivery({ id: randomUUID() }),
      claimedDelivery({ id: randomUUID() }),
    ])
    const transport = new ScriptedDeliveryTransport()
    transport.enqueue({
      kind: 'response',
      responseExcerpt: 'invalid payload',
      statusCode: 422,
    })
    transport.enqueue({
      errorCode: 'security.private-address',
      kind: 'failure',
      retryable: false,
    })

    await createWorker(store, transport).runOnce()

    expect(store.completions.map(({ completion }) => completion)).toEqual([
      { errorCode: 'http.422', kind: 'dead' },
      { errorCode: 'security.private-address', kind: 'dead' },
    ])
  })

  it('stops retrying after the configured maximum attempt', async () => {
    const store = new RecordingStore([claimedDelivery({ attemptCount: 7 })])
    const transport = new ScriptedDeliveryTransport()
    transport.enqueue({
      errorCode: 'network.timeout',
      kind: 'failure',
      retryable: true,
    })

    await createWorker(store, transport).runOnce()

    expect(store.completions[0]).toMatchObject({
      attempt: { errorCode: 'network.timeout' },
      completion: { errorCode: 'attempts.exhausted', kind: 'dead' },
    })
  })

  it('treats a missing destination as a permanent configuration error', async () => {
    const store = new RecordingStore([claimedDelivery()])
    const transport = new ScriptedDeliveryTransport()

    await createWorker(store, transport, {
      destinations: new StaticDestinationProvider(),
    }).runOnce()

    expect(store.completions[0]).toMatchObject({
      attempt: { errorCode: 'destination.not-found' },
      completion: { errorCode: 'destination.not-found', kind: 'dead' },
    })
    expect(transport.requests).toEqual([])
  })

  it('turns an unexpected provider or transport exception into a retry', async () => {
    const store = new RecordingStore([claimedDelivery()])
    const transport = new ScriptedDeliveryTransport()

    await createWorker(store, transport).runOnce()

    expect(store.completions[0]).toMatchObject({
      attempt: { errorCode: 'transport.unexpected' },
      completion: {
        errorCode: 'transport.unexpected',
        kind: 'retry',
      },
    })
  })

  it('reports lease loss without counting the stale completion', async () => {
    const events: WebhookWorkerEvent[] = []
    const store = new RecordingStore([claimedDelivery()])
    store.leaseLost = true
    const transport = new ScriptedDeliveryTransport()
    transport.enqueue({
      kind: 'response',
      responseExcerpt: '',
      statusCode: 200,
    })

    const result = await createWorker(store, transport, {
      observer: (event) => events.push(event),
    }).runOnce()

    expect(result).toEqual({
      claimed: 1,
      completed: 0,
      failed: 0,
      leaseLost: 1,
    })
    expect(events.at(-1)?.type).toBe('delivery.lease-lost')
  })

  it('isolates persistence and observer failures from the batch', async () => {
    const store = new RecordingStore([claimedDelivery()])
    store.completeFailures = true
    const transport = new ScriptedDeliveryTransport()
    transport.enqueue({
      kind: 'response',
      responseExcerpt: '',
      statusCode: 200,
    })

    const result = await createWorker(store, transport, {
      observer: () => {
        throw new Error('Metrics backend unavailable.')
      },
    }).runOnce()

    expect(result.failed).toBe(1)
  })

  it('releases owned leases when its abort signal stops the run loop', async () => {
    const store = new RecordingStore([])
    const transport = new ScriptedDeliveryTransport()
    const controller = new AbortController()
    controller.abort()

    await createWorker(store, transport).run(controller.signal)

    expect(store.releases).toEqual([{ now: baseTime, workerId: 'worker-a' }])
  })

  it('rejects a second run loop for the same worker instance', async () => {
    const store = new RecordingStore([])
    const transport = new ScriptedDeliveryTransport()
    const controller = new AbortController()
    const worker = new WebhookDeliveryWorker({
      destinations: new StaticDestinationProvider(),
      pollIntervalMs: 10,
      store,
      transport,
      workerId: 'worker-a',
    })

    const running = worker.run(controller.signal)
    await expect(worker.run(controller.signal)).rejects.toThrow(
      'already running',
    )
    controller.abort()
    await running
  })

  it('continues after a claim failure until it is stopped', async () => {
    const events: WebhookWorkerEvent[] = []
    const store = new RecordingStore([])
    store.claimFailures = true
    const transport = new ScriptedDeliveryTransport()
    const controller = new AbortController()
    const worker = new WebhookDeliveryWorker({
      destinations: new StaticDestinationProvider(),
      observer: (event) => {
        events.push(event)
        if (event.type === 'worker.error') {
          controller.abort()
        }
      },
      pollIntervalMs: 10,
      store,
      transport,
      workerId: 'worker-a',
    })

    await worker.run(controller.signal)

    expect(events).toContainEqual({
      errorCode: 'worker.internal',
      type: 'worker.error',
    })
    expect(store.releases).toHaveLength(1)
  })

  it.each([
    [{ workerId: '' }, 'Worker ID'],
    [{ batchSize: 0 }, 'batch size'],
    [{ leaseDurationMs: 300_001 }, 'lease duration'],
    [{ pollIntervalMs: 9 }, 'poll interval'],
    [
      {
        retryPolicy: {
          baseDelayMs: 1,
          maxAttempts: 0,
          maxDelayMs: 1,
          maxRetryAfterMs: 1,
        },
      },
      'maxAttempts',
    ],
  ])('rejects invalid worker option %j', (override, message) => {
    expect(
      () =>
        new WebhookDeliveryWorker({
          destinations: new StaticDestinationProvider(),
          store: new RecordingStore([]),
          transport: new ScriptedDeliveryTransport(),
          workerId: 'worker-a',
          ...override,
        }),
    ).toThrow(message)
  })

  it('rejects an invalid injected clock', async () => {
    const worker = new WebhookDeliveryWorker({
      clock: () => new Date(Number.NaN),
      destinations: new StaticDestinationProvider(),
      store: new RecordingStore([]),
      transport: new ScriptedDeliveryTransport(),
      workerId: 'worker-a',
    })

    await expect(worker.runOnce()).rejects.toThrow('invalid date')
  })
})

describe('worker testkit', () => {
  it('controls time without exposing mutable Date references', () => {
    const clock = new ManualClock(baseTime)

    expect(clock.advance(250)).toEqual(new Date(baseTime.getTime() + 250))
    expect(clock.set(baseTime)).toEqual(baseTime)
    expect(() => clock.advance(-1)).toThrow('non-negative')
    expect(() => clock.set(new Date(Number.NaN))).toThrow('valid date')
    expect(() => new ManualClock(new Date(Number.NaN))).toThrow('valid')
  })

  it('adds, resolves, and removes static destinations', async () => {
    const destinations = new StaticDestinationProvider()
    destinations.set({
      id: 'destination-a',
      secret,
      url: 'https://receiver.example.test',
    })

    expect(await destinations.getDestination('destination-a')).toMatchObject({
      id: 'destination-a',
    })
    expect(destinations.remove('destination-a')).toBe(true)
    expect(await destinations.getDestination('destination-a')).toBeUndefined()
  })

  it('fails loudly when a scripted transport has no remaining result', async () => {
    const transport = new ScriptedDeliveryTransport()

    await expect(
      transport.send({
        delivery: claimedDelivery(),
        destination: {
          id: 'destination-a',
          secret,
          url: 'https://receiver.example.test',
        },
      }),
    ).rejects.toThrow('no result')
  })
})
