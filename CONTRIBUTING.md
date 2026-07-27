# Contributing

Changes should describe the delivery guarantee or failure mode they affect and
include executable evidence.

## Local verification

```bash
pnpm install --frozen-lockfile
pnpm verify
```

## Design rules

- PostgreSQL remains the single durable source in `v0.1.0`.
- Never describe at-least-once delivery as exactly once.
- Keep clocks, randomness, destination lookup, stores, and transports
  replaceable in tests.
- Persist attempt history instead of hiding failures in logs.
- Bound concurrency, response bodies, retries, and shutdown time.
- Never write webhook secrets or full response bodies to logs.
