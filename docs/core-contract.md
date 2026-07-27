# Core delivery contract

The package root defines the data and failure semantics used by every storage
and transport adapter. It performs no database or network I/O.

## Stable event body

`createWebhookEvent` validates the event ID, type, timestamp, and JSON payload.
`serializeWebhookEvent` produces one canonical body whose object keys are
sorted recursively. Arrays retain their order, negative zero becomes zero, and
values that normal JSON serialization would silently discard are rejected.

The resulting body is persisted once and reused byte-for-byte for every
attempt. A retry therefore cannot change because application objects were
mutated or serialized in a different key order.

## Signature

Each request contains:

- `Webhook-Id`: the stable delivery ID
- `Webhook-Timestamp`: Unix time in seconds for this attempt
- `Webhook-Signature`: `v1=` followed by a hexadecimal HMAC-SHA256 digest

The signed input is:

```text
<webhook-id>.<timestamp>.<exact-body>
```

Verification is timing-safe and rejects timestamps more than five minutes from
the receiver clock by default. Signing secrets must contain at least 32 UTF-8
bytes.

## Retry classification

All `2xx` responses succeed. Network failures, timeouts, `408`, `425`, `429`,
and `5xx` responses are transient. Redirects and all remaining HTTP statuses
are permanent failures.

The default policy permits eight total attempts. Delay uses exponential
full-jitter capped at ten minutes. A valid `Retry-After` value is honored when
it exceeds the jitter delay and is also capped at ten minutes.

Clocks and randomness are explicit inputs, so tests can make scheduling exact.

## Store boundary

`DeliveryStore` separates orchestration from persistence. Lease ownership is
checked when completing an attempt. If a lease expired or moved to another
worker, completion returns `lease-lost` instead of overwriting newer state.

The interface intentionally describes at-least-once delivery. A destination
can process a request before its response is lost; the next attempt will reuse
the stable `Webhook-Id` so receivers can deduplicate it.
