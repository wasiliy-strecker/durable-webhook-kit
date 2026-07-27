# Executable failure lab

The operations console offers five deterministic receiver profiles. Each
profile passes through PostgreSQL, the production worker, signature creation,
the HTTP transport, and attempt completion.

| Profile      | Receiver behavior                       | Expected delivery state                 |
| ------------ | --------------------------------------- | --------------------------------------- |
| Healthy      | `204` immediately                       | `succeeded` after one attempt           |
| Flaky        | `503`, `503`, then `204`                | two scheduled retries, then `succeeded` |
| Rate-limited | `429` with `Retry-After: 2`, then `204` | delayed retry, then `succeeded`         |
| Rejecting    | `422`                                   | `dead` after one attempt                |
| Timing out   | responds after the transport timeout    | bounded retries, then `dead`            |

## Run it

```bash
docker compose up -d postgres
pnpm install --frozen-lockfile
pnpm dev
```

Open:

- operations console: <http://127.0.0.1:4173>
- OpenAPI UI: <http://127.0.0.1:8787/docs>
- readiness: <http://127.0.0.1:8787/api/health>

The Vite server proxies `/api` to Fastify. The simulator endpoints are hidden
from the public OpenAPI document because they are test infrastructure rather
than control-plane API.

## Inspect the evidence

After sending an event:

1. watch the status badge move from pending to in flight
2. open the delivery drawer
3. compare the attempt outcome, HTTP status or normalized network error,
   duration, and bounded response excerpt
4. replay a dead delivery and confirm that its ID and old attempts remain

The browser journey in CI executes the healthy and permanent-rejection paths.
PostgreSQL integration tests separately race concurrent claimers and verify
lease expiry, late completion rejection, retry scheduling, and replay history.
