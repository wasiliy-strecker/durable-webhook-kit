import { randomUUID } from 'node:crypto'

import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql'
import { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import {
  createWebhookEvent,
  serializeWebhookEvent,
  type CompleteAttemptInput,
  type EnqueueDeliveryInput,
  type JsonValue,
} from '../src/index.js'
import {
  POSTGRES_SCHEMA_VERSION,
  PostgresDeliveryStore,
  PostgresDeliveryStoreError,
  runPostgresMigrations,
} from '../src/postgres.js'

const baseTime = new Date('2026-07-27T12:00:00.000Z')
const leaseDurationMs = 30_000

let container: StartedPostgreSqlContainer | undefined
let pool: Pool
let store: PostgresDeliveryStore
let sequence = 0

beforeAll(async () => {
  let connectionString = process.env.DATABASE_URL
  if (!connectionString) {
    container = await new PostgreSqlContainer('postgres:17.6-alpine')
      .withDatabase('webhooks')
      .withUsername('webhooks')
      .withPassword('webhooks')
      .start()
    connectionString = container.getConnectionUri()
  }

  pool = new Pool({ connectionString, max: 20 })
  await runPostgresMigrations(pool)
  store = new PostgresDeliveryStore(pool)
})

afterAll(async () => {
  await pool?.end()
  await container?.stop()
})

beforeEach(async () => {
  sequence = 0
  await pool.query(
    `TRUNCATE
       webhook_attempts,
       webhook_deliveries,
       webhook_events,
       webhook_destinations
     CASCADE`,
  )
})

interface DeliveryFixtureOptions {
  readonly destinationId?: string
  readonly eventId?: string
  readonly idempotencyKey?: string
  readonly now?: Date
  readonly payload?: JsonValue
}

function deliveryFixture(
  options: DeliveryFixtureOptions = {},
): EnqueueDeliveryInput {
  sequence += 1
  const event = createWebhookEvent({
    id: options.eventId ?? `evt_${sequence}`,
    occurredAt: baseTime,
    payload: options.payload ?? { orderId: `order_${sequence}` },
    type: 'order.created',
  })

  return {
    body: serializeWebhookEvent(event).body,
    destinationId: options.destinationId ?? 'merchant-primary',
    event,
    idempotencyKey: options.idempotencyKey ?? `request_${sequence}`,
    now: options.now ?? baseTime,
  }
}

function claimInput(
  workerId: string,
  now = baseTime,
  limit = 10,
): {
  readonly leaseDurationMs: number
  readonly limit: number
  readonly now: Date
  readonly workerId: string
} {
  return { leaseDurationMs, limit, now, workerId }
}

function completionInput(
  deliveryId: string,
  workerId: string,
  completion: CompleteAttemptInput['completion'],
  startedAt = baseTime,
  finishedAt = new Date(baseTime.getTime() + 100),
): CompleteAttemptInput {
  return {
    attempt: {
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      finishedAt,
      responseExcerpt: '{"accepted":true}',
      startedAt,
      statusCode: completion.kind === 'succeeded' ? 204 : 503,
    },
    completion,
    deliveryId,
    workerId,
  }
}

describe('PostgreSQL migrations', () => {
  it('are safe to run repeatedly and record the schema version', async () => {
    await Promise.all([
      runPostgresMigrations(pool),
      runPostgresMigrations(pool),
      runPostgresMigrations(pool),
    ])

    const result = await pool.query<{ version: number }>(
      'SELECT version FROM durable_webhook_migrations ORDER BY version',
    )
    expect(result.rows).toEqual([{ version: POSTGRES_SCHEMA_VERSION }])
  })
})

describe('PostgresDeliveryStore enqueue', () => {
  it('persists the canonical event once and returns the existing delivery', async () => {
    const input = deliveryFixture()

    const created = await store.enqueue(input)
    const duplicate = await store.enqueue(input)
    const details = await store.getDelivery(created.delivery.id)

    expect(created.created).toBe(true)
    expect(duplicate).toEqual({
      created: false,
      delivery: created.delivery,
    })
    expect(details).toEqual({
      attempts: [],
      delivery: created.delivery,
    })
    expect(await store.listDeliveries({ status: 'pending' })).toEqual([
      created.delivery,
    ])
    expect(Object.isFrozen(created.delivery)).toBe(true)
  })

  it('allows one event to be delivered to independent destinations', async () => {
    const first = deliveryFixture()
    const second = {
      ...first,
      destinationId: 'merchant-secondary',
      idempotencyKey: 'secondary-request',
    }

    const [primary, secondary] = await Promise.all([
      store.enqueue(first),
      store.enqueue(second),
    ])

    expect(primary.delivery.event.id).toBe(second.event.id)
    expect(secondary.delivery.event.id).toBe(second.event.id)
    expect(primary.delivery.id).not.toBe(secondary.delivery.id)
  })

  it('rejects a reused event ID whose immutable content changed', async () => {
    await store.enqueue(
      deliveryFixture({ eventId: 'evt_immutable', payload: { version: 1 } }),
    )

    await expect(
      store.enqueue(
        deliveryFixture({
          destinationId: 'merchant-secondary',
          eventId: 'evt_immutable',
          payload: { version: 2 },
        }),
      ),
    ).rejects.toMatchObject({
      code: 'event-conflict',
      name: 'PostgresDeliveryStoreError',
    })
  })

  it('rejects an idempotency key reused for different content', async () => {
    await store.enqueue(
      deliveryFixture({
        eventId: 'evt_original',
        idempotencyKey: 'stable-key',
      }),
    )

    await expect(
      store.enqueue(
        deliveryFixture({
          eventId: 'evt_changed',
          idempotencyKey: 'stable-key',
        }),
      ),
    ).rejects.toEqual(
      expect.objectContaining({
        code: 'idempotency-conflict',
        name: 'PostgresDeliveryStoreError',
      }),
    )
  })

  it('rejects a body that differs from the canonical event bytes', async () => {
    const input = deliveryFixture()

    await expect(
      store.enqueue({ ...input, body: `${input.body}\n` }),
    ).rejects.toBeInstanceOf(PostgresDeliveryStoreError)
  })
})

describe('PostgresDeliveryStore leasing', () => {
  it('claims at most one due delivery per destination', async () => {
    await Promise.all([
      store.enqueue(
        deliveryFixture({
          destinationId: 'destination-a',
          idempotencyKey: 'a-1',
        }),
      ),
      store.enqueue(
        deliveryFixture({
          destinationId: 'destination-a',
          idempotencyKey: 'a-2',
        }),
      ),
      store.enqueue(
        deliveryFixture({
          destinationId: 'destination-b',
          idempotencyKey: 'b-1',
        }),
      ),
      store.enqueue(
        deliveryFixture({
          destinationId: 'destination-future',
          idempotencyKey: 'future-1',
          now: new Date(baseTime.getTime() + 60_000),
        }),
      ),
    ])

    const claimed = await store.claimDue(claimInput('worker-a'))
    const blocked = await store.claimDue(claimInput('worker-b'))

    expect(claimed.map(({ destinationId }) => destinationId)).toEqual([
      'destination-a',
      'destination-b',
    ])
    expect(blocked).toEqual([])
    expect(claimed.every(({ status }) => status === 'leased')).toBe(true)
  })

  it('uses row locks so concurrent workers cannot claim the same destination', async () => {
    await Promise.all([
      store.enqueue(
        deliveryFixture({
          destinationId: 'serial-destination',
          idempotencyKey: 'serial-1',
        }),
      ),
      store.enqueue(
        deliveryFixture({
          destinationId: 'serial-destination',
          idempotencyKey: 'serial-2',
        }),
      ),
    ])

    const claims = await Promise.all([
      store.claimDue(claimInput('worker-a', baseTime, 1)),
      store.claimDue(claimInput('worker-b', baseTime, 1)),
    ])

    expect(claims.flat()).toHaveLength(1)
  })

  it('reclaims an expired lease without accepting the old owner result', async () => {
    const enqueued = await store.enqueue(deliveryFixture())
    const [first] = await store.claimDue(claimInput('worker-old'))
    const reclaimedAt = new Date(baseTime.getTime() + leaseDurationMs)
    const [reclaimed] = await store.claimDue(
      claimInput('worker-new', reclaimedAt),
    )

    expect(first?.id).toBe(enqueued.delivery.id)
    expect(reclaimed?.id).toBe(enqueued.delivery.id)
    await expect(
      store.completeAttempt(
        completionInput(
          enqueued.delivery.id,
          'worker-old',
          { kind: 'succeeded' },
          baseTime,
          new Date(baseTime.getTime() + 100),
        ),
      ),
    ).resolves.toEqual({ applied: false, reason: 'lease-lost' })

    const completed = await store.completeAttempt(
      completionInput(
        enqueued.delivery.id,
        'worker-new',
        { kind: 'succeeded' },
        reclaimedAt,
        new Date(reclaimedAt.getTime() + 100),
      ),
    )
    expect(completed).toMatchObject({
      applied: true,
      delivery: { attemptCount: 1, status: 'succeeded' },
    })
  })

  it('releases only leases owned by the stopping worker', async () => {
    await Promise.all([
      store.enqueue(deliveryFixture({ destinationId: 'destination-a' })),
      store.enqueue(deliveryFixture({ destinationId: 'destination-b' })),
      store.enqueue(deliveryFixture({ destinationId: 'destination-c' })),
    ])
    await store.claimDue(claimInput('worker-a', baseTime, 2))
    await store.claimDue(claimInput('worker-b', baseTime, 1))

    expect(await store.releaseLeases('worker-a', baseTime)).toBe(2)
    expect(await store.releaseLeases('worker-a', baseTime)).toBe(0)
    expect(await store.listDeliveries({ status: 'pending' })).toHaveLength(2)
    expect(await store.listDeliveries({ status: 'leased' })).toHaveLength(1)
  })
})

describe('PostgresDeliveryStore attempt history', () => {
  it('records retry and dead outcomes, then replays without losing history', async () => {
    const { delivery } = await store.enqueue(deliveryFixture())
    await store.claimDue(claimInput('worker-a'))
    const retryAt = new Date(baseTime.getTime() + 5_000)

    const retried = await store.completeAttempt(
      completionInput(delivery.id, 'worker-a', {
        errorCode: 'http.transient',
        kind: 'retry',
        nextAttemptAt: retryAt,
      }),
    )
    expect(retried).toMatchObject({
      applied: true,
      attempt: { number: 1, outcome: 'retry-scheduled', statusCode: 503 },
      delivery: {
        attemptCount: 1,
        lastErrorCode: 'http.transient',
        status: 'pending',
      },
    })
    await expect(
      store.claimDue(claimInput('worker-b', new Date(retryAt.getTime() - 1))),
    ).resolves.toEqual([])

    await store.claimDue(claimInput('worker-b', retryAt))
    const finishedAt = new Date(retryAt.getTime() + 100)
    const dead = await store.completeAttempt(
      completionInput(
        delivery.id,
        'worker-b',
        { errorCode: 'attempts.exhausted', kind: 'dead' },
        retryAt,
        finishedAt,
      ),
    )
    expect(dead).toMatchObject({
      applied: true,
      attempt: { number: 2, outcome: 'dead' },
      delivery: { attemptCount: 2, status: 'dead' },
    })

    const replayed = await store.replayDead({
      deliveryId: delivery.id,
      now: new Date(finishedAt.getTime() + 1_000),
    })
    const details = await store.getDelivery(delivery.id)

    expect(replayed).toMatchObject({
      attemptCount: 2,
      id: delivery.id,
      lastErrorCode: null,
      status: 'pending',
    })
    expect(details?.attempts.map(({ outcome }) => outcome)).toEqual([
      'retry-scheduled',
      'dead',
    ])
    await expect(
      store.replayDead({ deliveryId: delivery.id, now: finishedAt }),
    ).resolves.toBeUndefined()
  })

  it('returns lease-lost for a missing delivery', async () => {
    await expect(
      store.completeAttempt(
        completionInput(randomUUID(), 'worker-a', { kind: 'succeeded' }),
      ),
    ).resolves.toEqual({ applied: false, reason: 'lease-lost' })
  })
})

describe('PostgresDeliveryStore validation', () => {
  it('rejects invalid claim and list bounds before querying', async () => {
    await expect(
      store.claimDue({ ...claimInput('worker-a'), limit: 0 }),
    ).rejects.toMatchObject({ code: 'invalid-input' })
    await expect(
      store.claimDue({ ...claimInput('worker-a'), leaseDurationMs: 300_001 }),
    ).rejects.toMatchObject({ code: 'invalid-input' })
    await expect(store.listDeliveries({ limit: 101 })).rejects.toMatchObject({
      code: 'invalid-input',
    })
    await expect(
      store.listDeliveries({ status: 'unknown' as never }),
    ).rejects.toMatchObject({ code: 'invalid-input' })
  })

  it('rejects malformed identifiers, keys, dates, and attempts', async () => {
    await expect(
      store.enqueue(
        deliveryFixture({
          destinationId: 'contains spaces',
        }),
      ),
    ).rejects.toMatchObject({ code: 'invalid-input' })
    await expect(
      store.enqueue(deliveryFixture({ idempotencyKey: '   ' })),
    ).rejects.toMatchObject({ code: 'invalid-input' })
    await expect(store.getDelivery('')).rejects.toMatchObject({
      code: 'invalid-input',
    })
    await expect(
      store.releaseLeases('worker-a', new Date(Number.NaN)),
    ).rejects.toMatchObject({ code: 'invalid-input' })

    const invalidAttempt = completionInput(randomUUID(), 'worker-a', {
      kind: 'succeeded',
    })
    await expect(
      store.completeAttempt({
        ...invalidAttempt,
        attempt: { ...invalidAttempt.attempt, durationMs: -1 },
      }),
    ).rejects.toMatchObject({ code: 'invalid-input' })
    await expect(
      store.completeAttempt({
        ...invalidAttempt,
        attempt: { ...invalidAttempt.attempt, statusCode: 99 },
      }),
    ).rejects.toMatchObject({ code: 'invalid-input' })
    await expect(
      store.completeAttempt({
        ...invalidAttempt,
        attempt: {
          ...invalidAttempt.attempt,
          responseExcerpt: 'x'.repeat(4_097),
        },
      }),
    ).rejects.toMatchObject({ code: 'invalid-input' })
  })
})
