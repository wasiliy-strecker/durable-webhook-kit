# durable-webhook-kit

Durable outbound webhook delivery primitives for Node.js 22 and newer.

```bash
pnpm add durable-webhook-kit pg
```

```ts
import { Pool } from 'pg'
import { createWebhookEvent, serializeWebhookEvent } from 'durable-webhook-kit'
import {
  PostgresDeliveryStore,
  runPostgresMigrations,
} from 'durable-webhook-kit/postgres'

const pool = new Pool({ connectionString: process.env.DATABASE_URL })
await runPostgresMigrations(pool)

const store = new PostgresDeliveryStore(pool)
const event = createWebhookEvent({
  id: 'evt_order_42',
  occurredAt: new Date(),
  payload: { orderId: 'order_42' },
  type: 'order.created',
})

await store.enqueue({
  ...serializeWebhookEvent(event),
  destinationId: 'merchant-primary',
  event,
  idempotencyKey: 'request-42',
  now: new Date(),
})
```

Package exports:

- root: stable events, canonical serialization, HMAC signatures, retry
  decisions, and framework-independent contracts
- `/postgres`: transaction-safe migrations and durable store
- `/worker`: bounded orchestration and SSRF-safe signed HTTP transport
- `/testkit`: deterministic clock, destination, and transport adapters

The exact guarantees, concurrency model, executable receiver profiles, and
published API checks live in the
[repository](https://github.com/wasiliy-strecker/durable-webhook-kit).
