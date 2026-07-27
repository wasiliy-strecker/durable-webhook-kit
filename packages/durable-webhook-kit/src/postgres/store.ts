import { randomUUID } from 'node:crypto'

import type { Pool, PoolClient, QueryResultRow } from 'pg'

import { createWebhookEvent, serializeWebhookEvent } from '../core/event.js'
import type { JsonValue } from '../core/json.js'
import type {
  AttemptCompletion,
  AttemptOutcome,
  ClaimedDelivery,
  ClaimDueDeliveriesInput,
  CompleteAttemptInput,
  CompleteAttemptResult,
  DeliveryAttempt,
  DeliveryDetails,
  DeliveryRecord,
  DeliveryStatus,
  DeliveryStore,
  EnqueueDeliveryInput,
  EnqueueDeliveryResult,
  ListDeliveriesQuery,
  ReplayDeadDeliveryInput,
} from '../core/store.js'
import { PostgresDeliveryStoreError } from './errors.js'

export interface PostgresDeliveryStoreOptions {
  readonly createId?: () => string
}

interface DeliveryRow extends QueryResultRow {
  attempt_count: number
  body: string
  created_at: Date | string
  destination_id: string
  event_id: string
  event_type: string
  id: string
  idempotency_key: string
  last_error_code: string | null
  lease_expires_at: Date | string | null
  lease_owner: string | null
  next_attempt_at: Date | string
  occurred_at: Date | string
  payload: unknown
  status: DeliveryStatus
  updated_at: Date | string
}

interface AttemptRow extends QueryResultRow {
  attempt_number: number
  delivery_id: string
  duration_ms: number
  error_code: string | null
  finished_at: Date | string
  id: string
  outcome: AttemptOutcome
  response_excerpt: string | null
  started_at: Date | string
  status_code: number | null
  worker_id: string
}

interface DestinationRow extends QueryResultRow {
  id: string
}

const deliveryColumns = `
  d.id,
  d.event_id,
  d.destination_id,
  d.idempotency_key,
  d.status,
  d.attempt_count,
  d.next_attempt_at,
  d.lease_owner,
  d.lease_expires_at,
  d.last_error_code,
  d.created_at,
  d.updated_at,
  e.type AS event_type,
  e.occurred_at,
  e.payload,
  e.body
`

const deliveryIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const maximumResponseExcerptLength = 4_096

export class PostgresDeliveryStore implements DeliveryStore {
  private readonly createId: () => string

  constructor(
    private readonly pool: Pool,
    options: PostgresDeliveryStoreOptions = {},
  ) {
    this.createId = options.createId ?? randomUUID
  }

  async enqueue(input: EnqueueDeliveryInput): Promise<EnqueueDeliveryResult> {
    validateEnqueueInput(input)
    const canonical = serializeWebhookEvent(input.event)
    if (canonical.body !== input.body) {
      throw invalidInput(
        'body must exactly match the canonical serialized webhook event',
      )
    }

    return this.withTransaction(async (client) => {
      await client.query(
        `INSERT INTO webhook_destinations (id, created_at)
         VALUES ($1, $2)
         ON CONFLICT (id) DO NOTHING`,
        [input.destinationId, input.now],
      )
      await client.query(
        `SELECT id
         FROM webhook_destinations
         WHERE id = $1
         FOR UPDATE`,
        [input.destinationId],
      )
      const idempotentDelivery = await selectDeliveryByIdempotency(
        client,
        input.destinationId,
        input.idempotencyKey,
      )
      if (idempotentDelivery) {
        if (
          idempotentDelivery.event_id !== input.event.id ||
          idempotentDelivery.body !== input.body
        ) {
          throw new PostgresDeliveryStoreError(
            'idempotency-conflict',
            `Idempotency key "${input.idempotencyKey}" is already bound to another delivery for destination "${input.destinationId}".`,
          )
        }
        return Object.freeze({
          created: false,
          delivery: mapDelivery(idempotentDelivery),
        })
      }

      await client.query(
        `INSERT INTO webhook_events (
           id, type, occurred_at, payload, body, created_at
         )
         VALUES ($1, $2, $3, $4::jsonb, $5, $6)
         ON CONFLICT (id) DO NOTHING`,
        [
          input.event.id,
          input.event.type,
          input.event.occurredAt,
          JSON.stringify(input.event.payload),
          input.body,
          input.now,
        ],
      )
      const existingEvent = await client.query<{
        body: string
        type: string
      }>(
        `SELECT body, type
         FROM webhook_events
         WHERE id = $1`,
        [input.event.id],
      )
      const eventRow = existingEvent.rows[0]
      if (
        !eventRow ||
        eventRow.body !== input.body ||
        eventRow.type !== input.event.type
      ) {
        throw new PostgresDeliveryStoreError(
          'event-conflict',
          `Webhook event "${input.event.id}" already exists with different content.`,
        )
      }

      const inserted = await client.query<DeliveryRow>(
        `INSERT INTO webhook_deliveries (
           id,
           event_id,
           destination_id,
           idempotency_key,
           status,
           attempt_count,
           next_attempt_at,
           created_at,
           updated_at
         )
         VALUES ($1, $2, $3, $4, 'pending', 0, $5, $5, $5)
         ON CONFLICT (destination_id, idempotency_key) DO NOTHING
         RETURNING
           id,
           event_id,
           destination_id,
           idempotency_key,
           status,
           attempt_count,
           next_attempt_at,
           lease_owner,
           lease_expires_at,
           last_error_code,
           created_at,
           updated_at,
           $6::text AS event_type,
           $7::timestamptz AS occurred_at,
           $8::jsonb AS payload,
           $9::text AS body`,
        [
          this.createId(),
          input.event.id,
          input.destinationId,
          input.idempotencyKey,
          input.now,
          input.event.type,
          input.event.occurredAt,
          JSON.stringify(input.event.payload),
          input.body,
        ],
      )
      if (inserted.rows[0]) {
        return Object.freeze({
          created: true,
          delivery: mapDelivery(inserted.rows[0]),
        })
      }
      throw new Error(
        'Delivery insert conflicted despite holding the destination lock.',
      )
    })
  }

  async claimDue(
    input: ClaimDueDeliveriesInput,
  ): Promise<readonly ClaimedDelivery[]> {
    validateClaimInput(input)
    const leaseExpiresAt = new Date(input.now.getTime() + input.leaseDurationMs)
    const rows = await this.withTransaction(async (client) => {
      const lockedDestinations = await client.query<DestinationRow>(
        `SELECT destination.id
         FROM webhook_destinations destination
         WHERE EXISTS (
           SELECT 1
           FROM webhook_deliveries due
           WHERE due.destination_id = destination.id
             AND (
               (due.status = 'pending' AND due.next_attempt_at <= $1)
               OR
               (due.status = 'leased' AND due.lease_expires_at <= $1)
             )
         )
         AND NOT EXISTS (
           SELECT 1
           FROM webhook_deliveries active
           WHERE active.destination_id = destination.id
             AND active.status = 'leased'
             AND active.lease_expires_at > $1
         )
         ORDER BY destination.id
         FOR UPDATE OF destination SKIP LOCKED
         LIMIT $2`,
        [input.now, input.limit],
      )
      const destinationIds = lockedDestinations.rows.map(({ id }) => id)
      if (destinationIds.length === 0) {
        return [] as DeliveryRow[]
      }

      const claimed = await client.query<DeliveryRow>(
        `WITH candidates AS (
           SELECT candidate.id
           FROM unnest($4::text[]) AS locked_destination(id)
           CROSS JOIN LATERAL (
             SELECT delivery.id
             FROM webhook_deliveries delivery
             WHERE delivery.destination_id = locked_destination.id
               AND (
                 (
                   delivery.status = 'pending'
                   AND delivery.next_attempt_at <= $1
                 )
                 OR
                 (
                   delivery.status = 'leased'
                   AND delivery.lease_expires_at <= $1
                 )
               )
               AND NOT EXISTS (
                 SELECT 1
                 FROM webhook_deliveries active
                 WHERE active.destination_id = locked_destination.id
                   AND active.status = 'leased'
                   AND active.lease_expires_at > $1
               )
             ORDER BY
               delivery.next_attempt_at,
               delivery.created_at,
               delivery.id
             FOR UPDATE SKIP LOCKED
             LIMIT 1
           ) candidate
         ),
         claimed AS (
           UPDATE webhook_deliveries delivery
           SET
             status = 'leased',
             lease_owner = $2,
             lease_expires_at = $3,
             updated_at = $1
           FROM candidates
           WHERE delivery.id = candidates.id
           RETURNING delivery.*
         )
         SELECT
           claimed.id,
           claimed.event_id,
           claimed.destination_id,
           claimed.idempotency_key,
           claimed.status,
           claimed.attempt_count,
           claimed.next_attempt_at,
           claimed.lease_owner,
           claimed.lease_expires_at,
           claimed.last_error_code,
           claimed.created_at,
           claimed.updated_at,
           event.type AS event_type,
           event.occurred_at,
           event.payload,
           event.body
         FROM claimed
         JOIN webhook_events event ON event.id = claimed.event_id
         ORDER BY claimed.destination_id`,
        [input.now, input.workerId, leaseExpiresAt, destinationIds],
      )
      return claimed.rows
    })

    return Object.freeze(
      rows.map((row) => {
        const delivery = mapDelivery(row)
        if (
          delivery.status !== 'leased' ||
          !delivery.leaseOwner ||
          !delivery.leaseExpiresAt
        ) {
          throw new Error('Claimed delivery is missing lease metadata.')
        }
        return Object.freeze({
          ...delivery,
          leaseExpiresAt: delivery.leaseExpiresAt,
          leaseOwner: delivery.leaseOwner,
          status: 'leased' as const,
        })
      }),
    )
  }

  async completeAttempt(
    input: CompleteAttemptInput,
  ): Promise<CompleteAttemptResult> {
    validateCompletionInput(input)
    return this.withTransaction(async (client) => {
      const selected = await client.query<DeliveryRow>(
        `SELECT ${deliveryColumns}
         FROM webhook_deliveries d
         JOIN webhook_events e ON e.id = d.event_id
         WHERE d.id = $1
         FOR UPDATE OF d`,
        [input.deliveryId],
      )
      const row = selected.rows[0]
      if (
        !row ||
        row.status !== 'leased' ||
        row.lease_owner !== input.workerId ||
        !row.lease_expires_at ||
        readDate(row.lease_expires_at).getTime() <=
          input.attempt.finishedAt.getTime()
      ) {
        return Object.freeze({
          applied: false,
          reason: 'lease-lost' as const,
        })
      }

      const attemptNumber = row.attempt_count + 1
      const outcome = completionOutcome(input.completion)
      const errorCode =
        input.attempt.errorCode ??
        (input.completion.kind === 'succeeded'
          ? null
          : input.completion.errorCode)
      const attempt = await client.query<AttemptRow>(
        `INSERT INTO webhook_attempts (
           id,
           delivery_id,
           attempt_number,
           worker_id,
           started_at,
           finished_at,
           duration_ms,
           outcome,
           status_code,
           error_code,
           response_excerpt
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING *`,
        [
          this.createId(),
          input.deliveryId,
          attemptNumber,
          input.workerId,
          input.attempt.startedAt,
          input.attempt.finishedAt,
          input.attempt.durationMs,
          outcome,
          input.attempt.statusCode ?? null,
          errorCode,
          input.attempt.responseExcerpt ?? null,
        ],
      )

      const nextStatus =
        input.completion.kind === 'succeeded'
          ? 'succeeded'
          : input.completion.kind === 'retry'
            ? 'pending'
            : 'dead'
      const nextAttemptAt =
        input.completion.kind === 'retry'
          ? input.completion.nextAttemptAt
          : readDate(row.next_attempt_at)
      const lastErrorCode =
        input.completion.kind === 'succeeded'
          ? null
          : input.completion.errorCode
      const updated = await client.query<DeliveryRow>(
        `UPDATE webhook_deliveries d
         SET
           status = $2,
           attempt_count = $3,
           next_attempt_at = $4,
           lease_owner = NULL,
           lease_expires_at = NULL,
           last_error_code = $5,
           updated_at = $6
         FROM webhook_events e
         WHERE d.id = $1
           AND e.id = d.event_id
         RETURNING ${deliveryColumns}`,
        [
          input.deliveryId,
          nextStatus,
          attemptNumber,
          nextAttemptAt,
          lastErrorCode,
          input.attempt.finishedAt,
        ],
      )
      const attemptRow = attempt.rows[0]
      const deliveryRow = updated.rows[0]
      if (!attemptRow || !deliveryRow) {
        throw new Error('Attempt completion did not return persisted records.')
      }
      return Object.freeze({
        applied: true as const,
        attempt: mapAttempt(attemptRow),
        delivery: mapDelivery(deliveryRow),
      })
    })
  }

  async getDelivery(id: string): Promise<DeliveryDetails | undefined> {
    validateIdentifier('delivery ID', id)
    const delivery = await this.pool.query<DeliveryRow>(
      `SELECT ${deliveryColumns}
       FROM webhook_deliveries d
       JOIN webhook_events e ON e.id = d.event_id
       WHERE d.id = $1`,
      [id],
    )
    const row = delivery.rows[0]
    if (!row) {
      return undefined
    }
    const attempts = await this.pool.query<AttemptRow>(
      `SELECT *
       FROM webhook_attempts
       WHERE delivery_id = $1
       ORDER BY attempt_number`,
      [id],
    )
    return Object.freeze({
      attempts: Object.freeze(attempts.rows.map(mapAttempt)),
      delivery: mapDelivery(row),
    })
  }

  async listDeliveries(
    query: ListDeliveriesQuery = {},
  ): Promise<readonly DeliveryRecord[]> {
    const limit = query.limit ?? 50
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw invalidInput('list limit must be an integer from 1 to 100')
    }
    if (query.status && !isDeliveryStatus(query.status)) {
      throw invalidInput(`unknown delivery status "${String(query.status)}"`)
    }
    const result = await this.pool.query<DeliveryRow>(
      `SELECT ${deliveryColumns}
       FROM webhook_deliveries d
       JOIN webhook_events e ON e.id = d.event_id
       WHERE ($1::text IS NULL OR d.status = $1)
       ORDER BY d.created_at DESC, d.id DESC
       LIMIT $2`,
      [query.status ?? null, limit],
    )
    return Object.freeze(result.rows.map(mapDelivery))
  }

  async releaseLeases(workerId: string, now: Date): Promise<number> {
    validateIdentifier('worker ID', workerId)
    validateDate('release time', now)
    const result = await this.pool.query(
      `UPDATE webhook_deliveries
       SET
         status = 'pending',
         next_attempt_at = LEAST(next_attempt_at, $2),
         lease_owner = NULL,
         lease_expires_at = NULL,
         updated_at = $2
       WHERE status = 'leased'
         AND lease_owner = $1`,
      [workerId, now],
    )
    return result.rowCount ?? 0
  }

  async replayDead(
    input: ReplayDeadDeliveryInput,
  ): Promise<DeliveryRecord | undefined> {
    validateIdentifier('delivery ID', input.deliveryId)
    validateDate('replay time', input.now)
    const result = await this.pool.query<DeliveryRow>(
      `UPDATE webhook_deliveries d
       SET
         status = 'pending',
         next_attempt_at = $2,
         last_error_code = NULL,
         updated_at = $2
       FROM webhook_events e
       WHERE d.id = $1
         AND d.status = 'dead'
         AND e.id = d.event_id
       RETURNING ${deliveryColumns}`,
      [input.deliveryId, input.now],
    )
    const row = result.rows[0]
    return row ? mapDelivery(row) : undefined
  }

  private async withTransaction<T>(
    operation: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const result = await operation(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }
}

async function selectDeliveryByIdempotency(
  client: PoolClient,
  destinationId: string,
  idempotencyKey: string,
): Promise<DeliveryRow | undefined> {
  const result = await client.query<DeliveryRow>(
    `SELECT ${deliveryColumns}
     FROM webhook_deliveries d
     JOIN webhook_events e ON e.id = d.event_id
     WHERE d.destination_id = $1
       AND d.idempotency_key = $2`,
    [destinationId, idempotencyKey],
  )
  return result.rows[0]
}

function mapDelivery(row: DeliveryRow): DeliveryRecord {
  const event = createWebhookEvent({
    id: row.event_id,
    occurredAt: readDate(row.occurred_at),
    payload: row.payload as JsonValue,
    type: row.event_type,
  })
  return Object.freeze({
    attemptCount: row.attempt_count,
    body: row.body,
    createdAt: readDate(row.created_at),
    destinationId: row.destination_id,
    event,
    id: row.id,
    idempotencyKey: row.idempotency_key,
    lastErrorCode: row.last_error_code,
    leaseExpiresAt: readNullableDate(row.lease_expires_at),
    leaseOwner: row.lease_owner,
    nextAttemptAt: readDate(row.next_attempt_at),
    status: row.status,
    updatedAt: readDate(row.updated_at),
  })
}

function mapAttempt(row: AttemptRow): DeliveryAttempt {
  return Object.freeze({
    deliveryId: row.delivery_id,
    durationMs: row.duration_ms,
    errorCode: row.error_code,
    finishedAt: readDate(row.finished_at),
    id: row.id,
    number: row.attempt_number,
    outcome: row.outcome,
    responseExcerpt: row.response_excerpt,
    startedAt: readDate(row.started_at),
    statusCode: row.status_code,
    workerId: row.worker_id,
  })
}

function readDate(value: Date | string): Date {
  const date = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(date.getTime())) {
    throw new Error('PostgreSQL returned an invalid timestamp.')
  }
  return date
}

function readNullableDate(value: Date | string | null): Date | null {
  return value === null ? null : readDate(value)
}

function completionOutcome(completion: AttemptCompletion): AttemptOutcome {
  switch (completion.kind) {
    case 'dead':
      return 'dead'
    case 'retry':
      return 'retry-scheduled'
    case 'succeeded':
      return 'succeeded'
  }
}

function validateEnqueueInput(input: EnqueueDeliveryInput): void {
  validateIdentifier('destination ID', input.destinationId)
  validateIdempotencyKey(input.idempotencyKey)
  validateDate('enqueue time', input.now)
}

function validateClaimInput(input: ClaimDueDeliveriesInput): void {
  validateIdentifier('worker ID', input.workerId)
  validateDate('claim time', input.now)
  if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100) {
    throw invalidInput('claim limit must be an integer from 1 to 100')
  }
  if (
    !Number.isInteger(input.leaseDurationMs) ||
    input.leaseDurationMs < 1 ||
    input.leaseDurationMs > 300_000
  ) {
    throw invalidInput(
      'lease duration must be an integer from 1 to 300000 milliseconds',
    )
  }
}

function validateCompletionInput(input: CompleteAttemptInput): void {
  validateIdentifier('delivery ID', input.deliveryId)
  validateIdentifier('worker ID', input.workerId)
  validateDate('attempt start time', input.attempt.startedAt)
  validateDate('attempt finish time', input.attempt.finishedAt)
  if (input.attempt.finishedAt < input.attempt.startedAt) {
    throw invalidInput('attempt finish time cannot precede its start time')
  }
  if (
    !Number.isInteger(input.attempt.durationMs) ||
    input.attempt.durationMs < 0
  ) {
    throw invalidInput('attempt duration must be a non-negative integer')
  }
  if (
    input.attempt.statusCode !== undefined &&
    (!Number.isInteger(input.attempt.statusCode) ||
      input.attempt.statusCode < 100 ||
      input.attempt.statusCode > 599)
  ) {
    throw invalidInput('attempt status code must be from 100 to 599')
  }
  if (
    input.attempt.responseExcerpt !== undefined &&
    input.attempt.responseExcerpt.length > maximumResponseExcerptLength
  ) {
    throw invalidInput(
      `response excerpt cannot exceed ${maximumResponseExcerptLength} characters`,
    )
  }
  if (input.attempt.errorCode !== undefined) {
    validateErrorCode(input.attempt.errorCode)
  }
  if (input.completion.kind !== 'succeeded') {
    validateErrorCode(input.completion.errorCode)
  }
  if (input.completion.kind === 'retry') {
    validateDate('next attempt time', input.completion.nextAttemptAt)
    if (input.completion.nextAttemptAt < input.attempt.finishedAt) {
      throw invalidInput('next attempt time cannot precede attempt completion')
    }
  }
}

function validateIdentifier(name: string, value: string): void {
  if (!deliveryIdPattern.test(value)) {
    throw invalidInput(
      `${name} must be 1-128 characters using letters, numbers, ".", "_", ":", or "-"`,
    )
  }
}

function validateIdempotencyKey(value: string): void {
  if (value.trim().length === 0 || value.length > 256) {
    throw invalidInput('idempotency key must contain 1-256 characters')
  }
}

function validateErrorCode(value: string): void {
  if (
    value.length === 0 ||
    value.length > 128 ||
    !/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(value)
  ) {
    throw invalidInput(
      'error codes must be 1-128 lowercase segments separated by ".", "_", or "-"',
    )
  }
}

function validateDate(name: string, value: Date): void {
  if (!Number.isFinite(value.getTime())) {
    throw invalidInput(`${name} must be a valid date`)
  }
}

function isDeliveryStatus(value: string): value is DeliveryStatus {
  return ['dead', 'leased', 'pending', 'succeeded'].includes(value)
}

function invalidInput(reason: string): PostgresDeliveryStoreError {
  return new PostgresDeliveryStoreError(
    'invalid-input',
    `Invalid PostgreSQL delivery input: ${reason}.`,
  )
}
