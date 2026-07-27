# Durable Webhook Kit

[![CI](https://github.com/wasiliy-strecker/durable-webhook-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/wasiliy-strecker/durable-webhook-kit/actions/workflows/ci.yml)
[![Node 22+](https://img.shields.io/badge/node-22%2B-5fa04e)](https://nodejs.org/)
[![PostgreSQL 17](https://img.shields.io/badge/PostgreSQL-17-4169e1)](https://www.postgresql.org/)
[![License MIT](https://img.shields.io/badge/license-MIT-4bd6b2)](LICENSE)

Durable outbound webhook delivery for Node.js with PostgreSQL leases, signed
requests, bounded retries, replay tooling, and observable failure semantics.

This is a library-first reference implementation, not a CRUD showcase. It
defines what happens under concurrent enqueue, worker races, DNS rebinding,
timeouts, lost responses, exhausted retries, process shutdown, and manual
replay.

## See the complete flow

```bash
corepack enable
pnpm install --frozen-lockfile
docker compose up -d postgres
pnpm dev
```

Open the [operations console](http://127.0.0.1:4173) and choose a healthy,
flaky, rate-limited, rejecting, or timing-out receiver. OpenAPI is available at
<http://127.0.0.1:8787/docs>.

The demo is not a parallel fake implementation. React calls the Fastify
control plane, which enqueues into PostgreSQL and uses the published worker and
HTTP transport to reach signed receiver endpoints.

## Architecture

```text
Node application
  └─ enqueue canonical event + idempotency key
          │
          ▼
PostgreSQL events, deliveries, attempts, schedules, and leases
          │
          ▼
Bounded worker → DNS-pinned HTTP transport → signed destination request
          │
          ├─ 2xx                         → succeeded
          ├─ timeout / 408 / 425 / 429 / 5xx → scheduled retry
          └─ permanent / exhausted       → dead
                                             │
                                             └─ explicit replay
```

The [architecture note](docs/architecture.md) explains the module boundaries,
two-statement claim transaction, and ambiguous network outcomes.

## Guarantees without marketing shortcuts

- delivery is **at least once**, never described as exactly once
- the canonical body and stable delivery ID are reused byte-for-byte
- enqueue is idempotent per destination and rejects changed content
- one active lease per destination preserves downstream backpressure
- late workers cannot overwrite state after losing a lease
- attempts are append-only and survive dead-delivery replay
- HTTPS and public addresses are the transport defaults
- all DNS answers are checked and the selected address is pinned
- redirects are never followed and response evidence is bounded
- retry count, delay, `Retry-After`, concurrency, and shutdown are bounded

Exact contracts live in:

- [core delivery semantics](docs/core-contract.md)
- [PostgreSQL store and leasing](docs/postgres-store.md)
- [worker and outbound security](docs/worker-and-transport.md)
- [executable failure lab](docs/failure-lab.md)

## Repository map

```text
packages/durable-webhook-kit/
  src/core/       deterministic contracts
  src/postgres/   durable state and concurrency
  src/worker/     orchestration and HTTP boundary
  src/testkit/    consumer test adapters

apps/control-plane/  Fastify, OpenAPI, SSE, receiver profiles
apps/console/        React and Vite operations console
e2e/                 Playwright delivery journeys
```

| Package export                 | Purpose                                           |
| ------------------------------ | ------------------------------------------------- |
| `durable-webhook-kit`          | Events, canonical JSON, HMAC, retries, interfaces |
| `durable-webhook-kit/postgres` | Migrations and `DeliveryStore`                    |
| `durable-webhook-kit/worker`   | Worker and SSRF-safe HTTP transport               |
| `durable-webhook-kit/testkit`  | Manual clock and scripted adapters                |

## Minimal library setup

```ts
import { Pool } from 'pg'
import {
  PostgresDeliveryStore,
  runPostgresMigrations,
} from 'durable-webhook-kit/postgres'
import {
  HttpWebhookTransport,
  WebhookDeliveryWorker,
} from 'durable-webhook-kit/worker'

const pool = new Pool({ connectionString: process.env.DATABASE_URL })
await runPostgresMigrations(pool)

const store = new PostgresDeliveryStore(pool)
const worker = new WebhookDeliveryWorker({
  destinations,
  store,
  transport: new HttpWebhookTransport(),
  workerId: `worker-${process.pid}`,
})

await worker.run(shutdownSignal)
```

Destination secrets remain behind the application-provided
`DestinationProvider`; they are never stored in delivery records or emitted by
observer events.

## Verification

```bash
pnpm verify             # format, lint, types, unit tests, builds, package API
pnpm test:integration   # PostgreSQL 17 concurrency and lifecycle tests
pnpm test:e2e           # real browser delivery journeys
```

CI verifies Node.js 22, 24, and 26. The reusable package is built as ESM and
CommonJS with declarations and source maps, then checked by Publint,
`@arethetypeswrong/cli`, and `tsd`. PostgreSQL and browser jobs run against real
services rather than mocked persistence.

See the [release process](docs/releasing.md) and [changelog](CHANGELOG.md).

## Security

Report vulnerabilities privately through GitHub Security Advisories. See
[SECURITY.md](SECURITY.md) for the outbound request boundary and secret
handling rules.

## License

[MIT](LICENSE)
