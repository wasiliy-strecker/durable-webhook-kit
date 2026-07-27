# durable-webhook-kit

Durable outbound webhook delivery primitives for Node.js.

The package root exposes stable events, canonical serialization, HMAC
signatures, retry decisions, and the framework-independent store contract.
`durable-webhook-kit/postgres` adds the PostgreSQL implementation and
transaction-safe migrations.

See the
[repository](https://github.com/wasiliy-strecker/durable-webhook-kit) for the
delivery guarantees and executable failure evidence.
