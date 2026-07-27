import type { Pool } from 'pg'

export const POSTGRES_SCHEMA_VERSION = 1

const migrationLockId = 1_847_236_491

const initialSchema = `
  CREATE TABLE IF NOT EXISTS durable_webhook_migrations (
    version integer PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );

  CREATE TABLE IF NOT EXISTS webhook_destinations (
    id text PRIMARY KEY,
    created_at timestamptz NOT NULL
  );

  CREATE TABLE IF NOT EXISTS webhook_events (
    id text PRIMARY KEY,
    type text NOT NULL,
    occurred_at timestamptz NOT NULL,
    payload jsonb NOT NULL,
    body text NOT NULL,
    created_at timestamptz NOT NULL
  );

  CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id uuid PRIMARY KEY,
    event_id text NOT NULL REFERENCES webhook_events(id) ON DELETE RESTRICT,
    destination_id text NOT NULL REFERENCES webhook_destinations(id) ON DELETE RESTRICT,
    idempotency_key text NOT NULL,
    status text NOT NULL CHECK (status IN ('pending', 'leased', 'succeeded', 'dead')),
    attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    next_attempt_at timestamptz NOT NULL,
    lease_owner text,
    lease_expires_at timestamptz,
    last_error_code text,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE (destination_id, idempotency_key),
    CHECK (
      (
        status = 'leased'
        AND lease_owner IS NOT NULL
        AND lease_expires_at IS NOT NULL
      )
      OR
      (
        status <> 'leased'
        AND lease_owner IS NULL
        AND lease_expires_at IS NULL
      )
    )
  );

  CREATE INDEX IF NOT EXISTS webhook_deliveries_due_idx
    ON webhook_deliveries (next_attempt_at, created_at)
    WHERE status IN ('pending', 'leased');

  CREATE INDEX IF NOT EXISTS webhook_deliveries_destination_status_idx
    ON webhook_deliveries (destination_id, status, lease_expires_at);

  CREATE TABLE IF NOT EXISTS webhook_attempts (
    id uuid PRIMARY KEY,
    delivery_id uuid NOT NULL REFERENCES webhook_deliveries(id) ON DELETE CASCADE,
    attempt_number integer NOT NULL CHECK (attempt_number >= 1),
    worker_id text NOT NULL,
    started_at timestamptz NOT NULL,
    finished_at timestamptz NOT NULL,
    duration_ms integer NOT NULL CHECK (duration_ms >= 0),
    outcome text NOT NULL CHECK (outcome IN ('succeeded', 'retry-scheduled', 'dead')),
    status_code integer CHECK (status_code BETWEEN 100 AND 599),
    error_code text,
    response_excerpt text CHECK (
      response_excerpt IS NULL OR char_length(response_excerpt) <= 4096
    ),
    UNIQUE (delivery_id, attempt_number)
  );
`

export async function runPostgresMigrations(pool: Pool): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock($1)', [migrationLockId])
    await client.query(initialSchema)
    await client.query(
      `INSERT INTO durable_webhook_migrations (version)
       VALUES ($1)
       ON CONFLICT (version) DO NOTHING`,
      [POSTGRES_SCHEMA_VERSION],
    )
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}
