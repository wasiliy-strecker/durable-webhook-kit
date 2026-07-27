import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

import fastifyStatic from '@fastify/static'
import swagger from '@fastify/swagger'
import swaggerUi from '@fastify/swagger-ui'
import {
  createWebhookEvent,
  serializeWebhookEvent,
  verifyWebhookSignature,
  type DeliveryRecord,
  type DeliveryStatus,
  type DeliveryStore,
} from 'durable-webhook-kit'
import { PostgresDeliveryStoreError } from 'durable-webhook-kit/postgres'
import Fastify, {
  type FastifyInstance,
  type FastifyServerOptions,
} from 'fastify'
import rawBody from 'fastify-raw-body'

import { DemoReceiverState } from './destinations.js'
import type { DemoDestinationProvider } from './destinations.js'
import { ControlPlaneEventBus } from './events.js'

export interface BuildControlPlaneOptions {
  readonly clock?: () => Date
  readonly consoleRoot?: string
  readonly destinations: DemoDestinationProvider
  readonly eventBus?: ControlPlaneEventBus
  readonly healthCheck?: () => Promise<void>
  readonly logger?: FastifyServerOptions['logger']
  readonly receiverState?: DemoReceiverState
  readonly store: DeliveryStore
}

interface CreateEventBody {
  readonly destinationId: string
  readonly eventId?: string
  readonly eventType: string
  readonly idempotencyKey?: string
  readonly occurredAt?: string
  readonly payload: unknown
}

interface DeliveryParameters {
  readonly id: string
}

interface ListDeliveryQuery {
  readonly limit?: number
  readonly status?: DeliveryStatus
}

interface ReceiverParameters {
  readonly profile: string
}

const deliveryStatuses = ['pending', 'leased', 'succeeded', 'dead'] as const

export async function buildControlPlane(
  options: BuildControlPlaneOptions,
): Promise<FastifyInstance> {
  const app = Fastify({ logger: options.logger ?? false })
  const clock = options.clock ?? (() => new Date())
  const eventBus = options.eventBus ?? new ControlPlaneEventBus()
  const receiverState = options.receiverState ?? new DemoReceiverState()

  await app.register(swagger, {
    openapi: {
      info: {
        description:
          'Reference control plane for durable outbound webhook delivery',
        title: 'Durable Webhook Kit API',
        version: '0.1.0',
      },
      tags: [
        { name: 'operations' },
        { name: 'deliveries' },
        { name: 'demo receiver' },
      ],
    },
  })
  await app.register(swaggerUi, { routePrefix: '/docs' })
  await app.register(rawBody, {
    encoding: 'utf8',
    field: 'rawBody',
    global: false,
    runFirst: true,
  })

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof PostgresDeliveryStoreError) {
      const statusCode = error.code === 'invalid-input' ? 400 : 409
      void reply.status(statusCode).send({
        detail: error.message,
        instance: request.url,
        status: statusCode,
        title:
          statusCode === 409 ? 'Delivery conflict' : 'Invalid delivery input',
        type: `https://durable-webhook-kit.dev/problems/${error.code}`,
      })
      return
    }
    if (error instanceof Error && 'validation' in error && error.validation) {
      void reply.status(400).send({
        detail: error.message,
        instance: request.url,
        status: 400,
        title: 'Request validation failed',
        type: 'https://durable-webhook-kit.dev/problems/validation',
      })
      return
    }
    request.log.error({ error, requestId: request.id }, 'Request failed')
    void reply.status(500).send({
      detail: 'The request could not be completed.',
      instance: request.url,
      status: 500,
      title: 'Internal server error',
      type: 'https://durable-webhook-kit.dev/problems/internal',
    })
  })

  app.get(
    '/api/health',
    {
      schema: {
        summary: 'Check process and database readiness',
        tags: ['operations'],
      },
    },
    async (_request, reply) => {
      try {
        await options.healthCheck?.()
        return { database: 'ready', status: 'ok' }
      } catch {
        return await reply.status(503).send({
          database: 'unavailable',
          status: 'degraded',
        })
      }
    },
  )

  app.get(
    '/api/dashboard',
    {
      schema: {
        summary: 'Read current delivery counts and recent activity',
        tags: ['operations'],
      },
    },
    async () => {
      const [pending, leased, succeeded, dead, recent] = await Promise.all([
        options.store.listDeliveries({ limit: 100, status: 'pending' }),
        options.store.listDeliveries({ limit: 100, status: 'leased' }),
        options.store.listDeliveries({ limit: 100, status: 'succeeded' }),
        options.store.listDeliveries({ limit: 100, status: 'dead' }),
        options.store.listDeliveries({ limit: 30 }),
      ])
      return {
        countLimit: 100,
        counts: {
          dead: dead.length,
          leased: leased.length,
          pending: pending.length,
          succeeded: succeeded.length,
        },
        deliveries: recent.map(toDeliveryDto),
        generatedAt: clock().toISOString(),
        profiles: options.destinations.listProfiles(),
      }
    },
  )

  app.get<{ Querystring: ListDeliveryQuery }>(
    '/api/deliveries',
    {
      schema: {
        querystring: {
          additionalProperties: false,
          properties: {
            limit: { maximum: 100, minimum: 1, type: 'integer' },
            status: { enum: deliveryStatuses, type: 'string' },
          },
          type: 'object',
        },
        summary: 'List deliveries',
        tags: ['deliveries'],
      },
    },
    async (request) => {
      const records = await options.store.listDeliveries({
        ...(request.query.limit === undefined
          ? {}
          : { limit: request.query.limit }),
        ...(request.query.status === undefined
          ? {}
          : { status: request.query.status }),
      })
      return { items: records.map(toDeliveryDto) }
    },
  )

  app.get<{ Params: DeliveryParameters }>(
    '/api/deliveries/:id',
    {
      schema: {
        params: {
          additionalProperties: false,
          properties: { id: { minLength: 1, type: 'string' } },
          required: ['id'],
          type: 'object',
        },
        summary: 'Inspect one delivery and its attempt history',
        tags: ['deliveries'],
      },
    },
    async (request, reply) => {
      const details = await options.store.getDelivery(request.params.id)
      if (!details) {
        return await reply.status(404).send({
          detail: `Delivery "${request.params.id}" was not found.`,
          status: 404,
          title: 'Delivery not found',
          type: 'https://durable-webhook-kit.dev/problems/not-found',
        })
      }
      return {
        attempts: details.attempts,
        delivery: toDeliveryDto(details.delivery),
      }
    },
  )

  app.post<{ Body: CreateEventBody }>(
    '/api/events',
    {
      schema: {
        body: {
          additionalProperties: false,
          properties: {
            destinationId: { minLength: 1, type: 'string' },
            eventId: { maxLength: 128, minLength: 1, type: 'string' },
            eventType: { minLength: 1, type: 'string' },
            idempotencyKey: {
              maxLength: 256,
              minLength: 1,
              type: 'string',
            },
            occurredAt: { format: 'date-time', type: 'string' },
            payload: {},
          },
          required: ['destinationId', 'eventType', 'payload'],
          type: 'object',
        },
        summary: 'Enqueue a demo event',
        tags: ['deliveries'],
      },
    },
    async (request, reply) => {
      const destination = await options.destinations.getDestination(
        request.body.destinationId,
      )
      if (!destination) {
        return await reply.status(404).send({
          detail: `Destination "${request.body.destinationId}" is not configured.`,
          status: 404,
          title: 'Destination not found',
          type: 'https://durable-webhook-kit.dev/problems/not-found',
        })
      }
      const now = clock()
      const event = createWebhookEvent({
        id: request.body.eventId ?? `evt_${randomUUID()}`,
        occurredAt: request.body.occurredAt ?? now,
        payload: request.body.payload,
        type: request.body.eventType,
      })
      const serialized = serializeWebhookEvent(event)
      const result = await options.store.enqueue({
        body: serialized.body,
        destinationId: request.body.destinationId,
        event,
        idempotencyKey: request.body.idempotencyKey ?? event.id,
        now,
      })
      eventBus.publish(
        'delivery.enqueued',
        {
          deliveryId: result.delivery.id,
          destinationId: result.delivery.destinationId,
        },
        now,
      )
      return await reply.status(result.created ? 201 : 200).send({
        created: result.created,
        delivery: toDeliveryDto(result.delivery),
      })
    },
  )

  app.post<{ Params: DeliveryParameters }>(
    '/api/deliveries/:id/replay',
    {
      schema: {
        params: {
          additionalProperties: false,
          properties: { id: { minLength: 1, type: 'string' } },
          required: ['id'],
          type: 'object',
        },
        summary: 'Replay a dead delivery',
        tags: ['deliveries'],
      },
    },
    async (request, reply) => {
      const existing = await options.store.getDelivery(request.params.id)
      if (!existing) {
        return await reply.status(404).send({
          detail: `Delivery "${request.params.id}" was not found.`,
          status: 404,
          title: 'Delivery not found',
          type: 'https://durable-webhook-kit.dev/problems/not-found',
        })
      }
      if (existing.delivery.status !== 'dead') {
        return await reply.status(409).send({
          detail: 'Only dead deliveries can be replayed.',
          status: 409,
          title: 'Delivery is not dead',
          type: 'https://durable-webhook-kit.dev/problems/not-dead',
        })
      }
      const now = clock()
      const replayed = await options.store.replayDead({
        deliveryId: request.params.id,
        now,
      })
      if (!replayed) {
        return await reply.status(409).send({
          detail: 'Delivery state changed before replay could be applied.',
          status: 409,
          title: 'Replay conflict',
          type: 'https://durable-webhook-kit.dev/problems/replay-conflict',
        })
      }
      eventBus.publish('delivery.replayed', { deliveryId: replayed.id }, now)
      return { delivery: toDeliveryDto(replayed) }
    },
  )

  app.get('/api/events', async (request, reply) => {
    reply.hijack()
    reply.raw.writeHead(200, {
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'Content-Type': 'text/event-stream',
      'X-Accel-Buffering': 'no',
    })
    reply.raw.write(
      `event: connected\ndata: ${JSON.stringify({ status: 'ready' })}\n\n`,
    )
    const unsubscribe = eventBus.subscribe((event) => {
      reply.raw.write(
        `id: ${event.id}\nevent: update\ndata: ${JSON.stringify(event)}\n\n`,
      )
    })
    const heartbeat = setInterval(() => {
      reply.raw.write(': heartbeat\n\n')
    }, 15_000)
    request.raw.once('close', () => {
      clearInterval(heartbeat)
      unsubscribe()
    })
  })

  app.post<{ Params: ReceiverParameters }>(
    '/receiver/:profile',
    {
      config: { rawBody: true },
      schema: {
        hide: true,
        params: {
          additionalProperties: false,
          properties: { profile: { minLength: 1, type: 'string' } },
          required: ['profile'],
          type: 'object',
        },
      },
    },
    async (request, reply) => {
      const profile = options.destinations.getProfileBySlug(
        request.params.profile,
      )
      if (!profile) {
        return await reply.status(404).send({ error: 'unknown-profile' })
      }
      const rawRequest = request as typeof request & {
        readonly rawBody?: Buffer | string
      }
      const body =
        typeof rawRequest.rawBody === 'string'
          ? rawRequest.rawBody
          : (rawRequest.rawBody?.toString('utf8') ?? '')
      const headers = Object.fromEntries(
        Object.entries(request.headers).map(([name, value]) => [
          name,
          Array.isArray(value) ? value[0] : value,
        ]),
      )
      const verification = verifyWebhookSignature({
        body,
        headers,
        now: clock(),
        secret: profile.secret,
      })
      if (!verification.valid) {
        return await reply.status(401).send({
          error: 'invalid-signature',
          reason: verification.reason,
        })
      }
      const deliveryId = headers['webhook-id']
      const attempt = receiverState.nextAttempt(deliveryId as string)
      switch (profile.behavior) {
        case 'flaky':
          if (attempt <= 2) {
            return await reply
              .status(503)
              .send({ attempt, error: 'temporary-overload' })
          }
          return await reply.status(204).send()
        case 'healthy':
          return await reply.status(204).send()
        case 'rate-limited':
          if (attempt === 1) {
            return await reply
              .header('Retry-After', '2')
              .status(429)
              .send({ attempt, error: 'rate-limited' })
          }
          return await reply.status(204).send()
        case 'rejected':
          return await reply
            .status(422)
            .send({ attempt, error: 'payload-rejected' })
        case 'slow':
          await delay(1_500)
          return await reply.status(204).send()
      }
    },
  )

  if (options.consoleRoot) {
    await app.register(fastifyStatic, {
      root: options.consoleRoot,
      wildcard: false,
    })
    app.setNotFoundHandler(async (request, reply) => {
      if (
        request.method === 'GET' &&
        request.headers.accept?.includes('text/html')
      ) {
        return await reply.sendFile('index.html')
      }
      return await reply.status(404).send({
        status: 404,
        title: 'Route not found',
        type: 'https://durable-webhook-kit.dev/problems/not-found',
      })
    })
  }

  return app
}

function toDeliveryDto(
  delivery: DeliveryRecord,
): Readonly<Record<string, unknown>> {
  return {
    attemptCount: delivery.attemptCount,
    createdAt: delivery.createdAt,
    destinationId: delivery.destinationId,
    event: delivery.event,
    id: delivery.id,
    idempotencyKey: delivery.idempotencyKey,
    lastErrorCode: delivery.lastErrorCode,
    leaseExpiresAt: delivery.leaseExpiresAt,
    nextAttemptAt: delivery.nextAttemptAt,
    status: delivery.status,
    updatedAt: delivery.updatedAt,
  }
}
