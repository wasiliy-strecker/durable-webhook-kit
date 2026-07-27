# Durable Webhook Kit

Durable outbound webhook delivery for Node.js with PostgreSQL leases, signed
requests, bounded retries, replay tooling, and observable failure semantics.

This repository is being built as a library-first reference implementation.
The `v0.1.0` contract will make its guarantees explicit: PostgreSQL is the
single durable source, delivery is at least once, and receivers use a stable
webhook ID to make repeated attempts idempotent.

## Planned shape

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

The repository will include the reusable package, a Fastify control plane, a
React operations console, deterministic receiver profiles, and executable
failure evidence.

## Development

Requirements are Node.js 22.12 or newer, pnpm 11, and Docker for PostgreSQL
integration tests.

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm verify
docker compose up -d postgres
```

## License

[MIT](LICENSE)
