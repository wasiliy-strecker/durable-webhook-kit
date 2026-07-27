# PostgreSQL store

`durable-webhook-kit/postgres` is the durable implementation of the
framework-independent `DeliveryStore` contract. PostgreSQL is the source of
truth for events, deliveries, attempts, schedules, and leases.

## Setup

```ts
import { Pool } from 'pg'
import {
  PostgresDeliveryStore,
  runPostgresMigrations,
} from 'durable-webhook-kit/postgres'

const pool = new Pool({ connectionString: process.env.DATABASE_URL })

await runPostgresMigrations(pool)
const store = new PostgresDeliveryStore(pool)
```

Migrations take a transaction-scoped advisory lock and are safe when several
application instances start at the same time.

## Idempotent enqueue

The unique key is `(destination_id, idempotency_key)`. Enqueue locks the
destination row before checking and inserting, so concurrent requests cannot
create two deliveries. Reusing the same key with different event content is a
conflict instead of silently returning an unrelated record.

An event body is immutable. The same event ID may be sent to multiple
destinations, but its type and canonical bytes cannot change.

## Lease model

Claims lock destination rows with `FOR UPDATE SKIP LOCKED`, then select
candidates in a second statement inside the same transaction. That second
statement gets a fresh `READ COMMITTED` snapshot, so a worker that acquires a
destination just after another transaction commits still observes its new
active lease. A claim selects at most one delivery per destination, preserving
per-destination backpressure while different destinations progress in
parallel.

A completion is accepted only while the worker still owns an unexpired lease.
Expired work can be reclaimed. A late worker receives `lease-lost` and cannot
overwrite the newer attempt.

Lease duration must therefore exceed the configured HTTP timeout. A graceful
worker shutdown calls `releaseLeases` so another instance can continue
immediately.

## Delivery guarantees

The store provides durable, at-least-once scheduling. It does not claim
exactly-once network delivery. A receiver can process a request before the
response is lost, so every retry keeps the stable delivery ID and receivers
must deduplicate it.

Attempt rows are append-only. Dead deliveries can be replayed without changing
their delivery ID or deleting prior evidence.
