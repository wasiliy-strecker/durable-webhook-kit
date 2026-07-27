import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

import { Pool } from 'pg'

import {
  PostgresDeliveryStore,
  runPostgresMigrations,
} from 'durable-webhook-kit/postgres'
import {
  HttpWebhookTransport,
  WebhookDeliveryWorker,
} from 'durable-webhook-kit/worker'

import { DemoDestinationProvider } from './destinations.js'
import { ControlPlaneEventBus } from './events.js'
import { buildControlPlane } from './server.js'

const port = readPort(process.env.PORT)
const host = process.env.HOST ?? '127.0.0.1'
const publicBaseUrl =
  process.env.RECEIVER_BASE_URL ?? `http://127.0.0.1:${port}`
const consoleRoot = resolve(import.meta.dirname, '../../console/dist')
const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgres://webhooks:webhooks@127.0.0.1:5434/webhooks',
})

await runPostgresMigrations(pool)

const store = new PostgresDeliveryStore(pool)
const destinations = new DemoDestinationProvider(publicBaseUrl)
const eventBus = new ControlPlaneEventBus()
const app = await buildControlPlane({
  ...(existsSync(consoleRoot) ? { consoleRoot } : {}),
  destinations,
  eventBus,
  healthCheck: async () => {
    await pool.query('SELECT 1')
  },
  logger: true,
  store,
})
const worker = new WebhookDeliveryWorker({
  destinations,
  leaseDurationMs: 10_000,
  observer: (event) => {
    eventBus.publish(event.type, { ...event })
  },
  pollIntervalMs: 250,
  store,
  transport: new HttpWebhookTransport({
    allowInsecureHttp: true,
    allowPrivateNetworks: true,
  }),
  workerId: `control-plane-${process.pid}`,
})
const shutdownController = new AbortController()

await app.listen({ host, port })
const workerPromise = worker.run(shutdownController.signal).catch((error) => {
  app.log.error({ error }, 'Delivery worker stopped unexpectedly')
  process.exitCode = 1
})

let stopping = false
async function shutdown(signal: string): Promise<void> {
  if (stopping) {
    return
  }
  stopping = true
  app.log.info({ signal }, 'Graceful shutdown started')
  shutdownController.abort()
  await workerPromise
  await app.close()
  await pool.end()
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void shutdown(signal).catch((error: unknown) => {
      app.log.error({ error, signal }, 'Graceful shutdown failed')
      process.exitCode = 1
    })
  })
}

function readPort(value: string | undefined): number {
  const parsed = value === undefined ? 8787 : Number(value)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
    throw new RangeError('PORT must be an integer from 1 to 65535.')
  }
  return parsed
}
