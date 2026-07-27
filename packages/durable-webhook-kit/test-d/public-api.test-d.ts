import { expectAssignable, expectType } from 'tsd'
import type { Pool } from 'pg'

import {
  calculateRetryDecision,
  canonicalizeJson,
  createWebhookEvent,
  serializeWebhookEvent,
  type DeliveryStore,
  type JsonValue,
  type WebhookEvent,
} from 'durable-webhook-kit'
import {
  POSTGRES_SCHEMA_VERSION,
  PostgresDeliveryStore,
  PostgresDeliveryStoreError,
  runPostgresMigrations,
} from 'durable-webhook-kit/postgres'

interface OrderPayload {
  readonly amount: number
  readonly currency: string
}

const event = createWebhookEvent({
  id: 'evt_1',
  occurredAt: new Date(),
  payload: {
    amount: 42,
    currency: 'EUR',
  } satisfies OrderPayload,
  type: 'order.created',
})

expectAssignable<WebhookEvent<OrderPayload & JsonValue>>(event)
expectType<string>(serializeWebhookEvent(event).body)
expectType<string>(canonicalizeJson(event.payload))
expectType<'dead' | 'retry'>(
  calculateRetryDecision({
    attemptNumber: 1,
    now: new Date(),
    random: () => 0.5,
  }).kind,
)

declare const store: DeliveryStore
expectAssignable<Promise<readonly unknown[]>>(
  store.claimDue({
    leaseDurationMs: 30_000,
    limit: 8,
    now: new Date(),
    workerId: 'worker-1',
  }),
)

declare const pool: Pool
expectAssignable<DeliveryStore>(new PostgresDeliveryStore(pool))
expectType<1>(POSTGRES_SCHEMA_VERSION)
expectType<Promise<void>>(runPostgresMigrations(pool))
expectAssignable<Error>(
  new PostgresDeliveryStoreError('invalid-input', 'Invalid input'),
)
