# Durable Webhook Kit

Durable outbound webhook delivery for Node.js with PostgreSQL leases, signed
requests, bounded retries, replay tooling, and observable failure semantics.

This repository is being built as a library-first reference implementation.
The `v0.1.0` contract will make its guarantees explicit: PostgreSQL is the
single durable source, delivery is at least once, and receivers use a stable
webhook ID to make repeated attempts idempotent.

## Architecture

```text
Node application
  └─ enqueue event with an idempotency key
          │
          ▼
PostgreSQL event, delivery, attempt, and lease records
          │
          ▼
Bounded worker → SSRF-safe HTTP transport → signed destination request
          │
          ├─ 2xx → succeeded
          ├─ transient → scheduled retry
          └─ permanent / exhausted → dead
```

The reusable library and its PostgreSQL and worker adapters are implemented.
A Fastify control plane, React operations console, deterministic receiver
profiles, and executable end-to-end failure evidence complete the reference
application.

## Core contract

The package currently defines canonical event serialization, HMAC-SHA256
signatures, timestamp verification, HTTP failure classification, full-jitter
retry scheduling, and the persistence boundary used by workers.

See the [core delivery contract](docs/core-contract.md) for exact headers,
retryable responses, and at-least-once semantics.

The [PostgreSQL store](docs/postgres-store.md) documents idempotent enqueue,
`SKIP LOCKED` leasing, attempt history, and dead-delivery replay.

The [worker and transport contract](docs/worker-and-transport.md) covers
failure decisions, graceful shutdown, destination isolation, and the
deny-by-default SSRF boundary.

## Development

Requirements are Node.js 22.12 or newer, pnpm 11, and Docker for PostgreSQL
integration tests.

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm verify
docker compose up -d postgres
pnpm test:integration
```

## License

[MIT](LICENSE)
