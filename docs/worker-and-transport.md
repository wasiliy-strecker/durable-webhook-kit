# Worker and HTTP transport

`durable-webhook-kit/worker` turns claimed store records into signed HTTP
attempts. Destination lookup, transport, clocks, randomness, and observability
remain interfaces so an application can supply its own secret manager and
telemetry.

```ts
import {
  HttpWebhookTransport,
  WebhookDeliveryWorker,
} from 'durable-webhook-kit/worker'

const worker = new WebhookDeliveryWorker({
  destinations,
  store,
  transport: new HttpWebhookTransport(),
  workerId: `delivery-worker-${process.pid}`,
})

await worker.run(shutdownController.signal)
```

## Failure decisions

The worker stores one append-only attempt for every network outcome.

| Outcome                                            | State transition  |
| -------------------------------------------------- | ----------------- |
| `2xx`                                              | `succeeded`       |
| Network error, timeout, `408`, `425`, `429`, `5xx` | full-jitter retry |
| Redirect, remaining `3xx` or `4xx`                 | `dead`            |
| Invalid or missing destination                     | `dead`            |
| Attempts exhausted                                 | `dead`            |
| Lease lost before completion                       | no stale write    |

`Retry-After` is honored within the policy cap. The stable delivery ID and
exact stored body are signed again on every attempt.

## SSRF boundary

The HTTP transport is deny-by-default:

- HTTPS is required unless insecure HTTP is explicitly enabled
- URL credentials and fragments are rejected
- custom headers cannot replace signature, host, length, or connection headers
- all DNS answers are checked, including mixed public/private responses
- loopback, private, link-local, multicast, documentation, and reserved ranges
  are blocked for IPv4 and IPv6
- the checked address is pinned for the connection to prevent DNS rebinding
- redirects are returned to the worker and never followed
- response evidence is truncated to 4096 bytes by default

`allowPrivateNetworks` and `allowInsecureHttp` exist for controlled local test
environments. They should not be enabled for user-controlled destinations.

## Operations

Lease duration must exceed the largest destination timeout plus database
completion time. The worker claims at most the configured batch size, while the
PostgreSQL store permits only one active delivery per destination.

Aborting `run` stops polling and releases leases owned by that worker. Observer
callbacks receive IDs, counts, and outcome codes, never secrets or payload
bodies. Observer failure cannot change delivery state.

The `durable-webhook-kit/testkit` subpath provides a manual clock, static
destination provider, and scripted transport for deterministic application
tests.
