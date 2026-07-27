# Reference architecture

The repository separates deterministic contracts, durable coordination,
network policy, and operator-facing application code. The Fastify and React
apps consume the same package exports that an external application would use.

```mermaid
flowchart LR
    A[Node application] -->|event + idempotency key| B[PostgreSQL store]
    B -->|SKIP LOCKED lease| C[Bounded worker]
    C --> D[Destination provider]
    C --> E[SSRF-safe HTTP transport]
    E -->|signed exact body| F[Receiver]
    F -->|2xx| G[Succeeded]
    F -->|transient / Retry-After| H[Scheduled retry]
    F -->|permanent / exhausted| I[Dead]
    G --> B
    H --> B
    I --> B
    B --> J[Fastify control plane]
    J -->|REST + SSE| K[React operations console]
```

## Package boundaries

| Export                         | Responsibility                                                              | I/O        |
| ------------------------------ | --------------------------------------------------------------------------- | ---------- |
| `durable-webhook-kit`          | Event envelopes, canonical JSON, signatures, retry policy, store interfaces | None       |
| `durable-webhook-kit/postgres` | Migrations, idempotent enqueue, leasing, attempts, replay                   | PostgreSQL |
| `durable-webhook-kit/worker`   | Destination lookup, delivery orchestration, HTTP and SSRF policy            | Network    |
| `durable-webhook-kit/testkit`  | Manual clock and deterministic adapters                                     | None       |

The control plane owns neither retry logic nor SQL. It translates HTTP input
into package calls and exposes stored evidence. The console owns no delivery
state and can reconnect at any time.

## Concurrency model

Enqueue locks a destination row before binding its idempotency key. Claiming is
a two-statement transaction:

1. lock eligible destination rows with `FOR UPDATE SKIP LOCKED`
2. use a fresh `READ COMMITTED` snapshot to reject any newly visible active
   lease and claim one candidate per destination

The second snapshot matters when one worker starts while another transaction
is committing. Completion locks the delivery and checks both lease owner and
expiry before appending an attempt.

## Failure semantics

The database transition and the remote side effect cannot be one atomic
transaction. If a receiver processes a request and its response is lost, the
worker retries the same delivery ID and exact body. This is why the project
promises at-least-once delivery and gives receivers a stable deduplication key.

No log line is treated as delivery state. Schedules, error codes, response
excerpts, and attempt outcomes are persisted.

## Demo-only trust boundary

The bundled receiver simulator runs on loopback. Its worker explicitly enables
plain HTTP and private networking so the complete workflow can run on one
machine. Library defaults remain HTTPS-only and public-network-only.
