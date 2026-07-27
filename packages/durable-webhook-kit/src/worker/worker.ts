import {
  calculateRetryDecision,
  classifyHttpStatus,
  DEFAULT_RETRY_POLICY,
  validateRetryPolicy,
  type RetryPolicy,
} from '../core/retry.js'
import type {
  AttemptCompletion,
  AttemptResultInput,
  ClaimedDelivery,
  CompleteAttemptResult,
  DeliveryStore,
} from '../core/store.js'
import type { DestinationProvider } from './destination.js'
import type { DeliveryTransport, DeliveryTransportResult } from './transport.js'

export interface WebhookDeliveryWorkerOptions {
  readonly batchSize?: number
  readonly clock?: () => Date
  readonly destinations: DestinationProvider
  readonly leaseDurationMs?: number
  readonly observer?: WebhookWorkerObserver
  readonly pollIntervalMs?: number
  readonly random?: () => number
  readonly retryPolicy?: RetryPolicy
  readonly store: DeliveryStore
  readonly transport: DeliveryTransport
  readonly workerId: string
}

export interface WorkerCycleResult {
  readonly claimed: number
  readonly completed: number
  readonly failed: number
  readonly leaseLost: number
}

export type WebhookWorkerEvent =
  | {
      readonly claimed: number
      readonly type: 'cycle.claimed'
      readonly workerId: string
    }
  | {
      readonly attemptNumber: number
      readonly deliveryId: string
      readonly destinationId: string
      readonly outcome: 'dead' | 'retry-scheduled' | 'succeeded'
      readonly type: 'delivery.completed'
    }
  | {
      readonly deliveryId: string
      readonly destinationId: string
      readonly type: 'delivery.lease-lost'
    }
  | {
      readonly deliveryId?: string
      readonly errorCode: 'worker.internal'
      readonly type: 'worker.error'
    }

export type WebhookWorkerObserver = (event: WebhookWorkerEvent) => void

interface ProcessResult {
  readonly kind: 'completed' | 'failed' | 'lease-lost'
}

interface AttemptPlan {
  readonly attempt: AttemptResultInput
  readonly completion: AttemptCompletion
}

const defaultBatchSize = 8
const defaultLeaseDurationMs = 30_000
const defaultPollIntervalMs = 500

export class WebhookDeliveryWorker {
  private readonly batchSize: number
  private readonly clock: () => Date
  private readonly destinations: DestinationProvider
  private readonly leaseDurationMs: number
  private readonly observer: WebhookWorkerObserver | undefined
  private readonly pollIntervalMs: number
  private readonly random: () => number
  private readonly retryPolicy: RetryPolicy
  private readonly store: DeliveryStore
  private readonly transport: DeliveryTransport
  private readonly workerId: string
  private running = false

  constructor(options: WebhookDeliveryWorkerOptions) {
    validateWorkerOptions(options)
    this.batchSize = options.batchSize ?? defaultBatchSize
    this.clock = options.clock ?? (() => new Date())
    this.destinations = options.destinations
    this.leaseDurationMs = options.leaseDurationMs ?? defaultLeaseDurationMs
    this.observer = options.observer
    this.pollIntervalMs = options.pollIntervalMs ?? defaultPollIntervalMs
    this.random = options.random ?? Math.random
    this.retryPolicy = options.retryPolicy ?? DEFAULT_RETRY_POLICY
    this.store = options.store
    this.transport = options.transport
    this.workerId = options.workerId
  }

  async runOnce(signal?: AbortSignal): Promise<WorkerCycleResult> {
    const now = this.readClock()
    const deliveries = await this.store.claimDue({
      leaseDurationMs: this.leaseDurationMs,
      limit: this.batchSize,
      now,
      workerId: this.workerId,
    })
    this.emit({
      claimed: deliveries.length,
      type: 'cycle.claimed',
      workerId: this.workerId,
    })

    const results = await Promise.all(
      deliveries.map(async (delivery) => {
        return await this.processDelivery(delivery, signal)
      }),
    )
    const cycle = {
      claimed: deliveries.length,
      completed: results.filter(({ kind }) => kind === 'completed').length,
      failed: results.filter(({ kind }) => kind === 'failed').length,
      leaseLost: results.filter(({ kind }) => kind === 'lease-lost').length,
    }
    return Object.freeze(cycle)
  }

  async run(signal: AbortSignal): Promise<void> {
    if (this.running) {
      throw new Error(`Webhook worker "${this.workerId}" is already running.`)
    }
    this.running = true
    try {
      while (!signal.aborted) {
        let claimed = 0
        try {
          const result = await this.runOnce(signal)
          claimed = result.claimed
        } catch {
          this.emit({
            errorCode: 'worker.internal',
            type: 'worker.error',
          })
        }
        if (!signal.aborted && claimed === 0) {
          await waitFor(this.pollIntervalMs, signal)
        }
      }
    } finally {
      this.running = false
      await this.store.releaseLeases(this.workerId, this.readClock())
    }
  }

  private async processDelivery(
    delivery: ClaimedDelivery,
    signal: AbortSignal | undefined,
  ): Promise<ProcessResult> {
    try {
      const startedAt = this.readClock()
      let transportResult: DeliveryTransportResult
      try {
        const destination = await this.destinations.getDestination(
          delivery.destinationId,
        )
        if (!destination) {
          return await this.complete(
            delivery,
            createPermanentPlan(
              startedAt,
              this.readClock(),
              'destination.not-found',
            ),
          )
        }
        transportResult = await this.transport.send({
          delivery,
          destination,
          ...(signal ? { signal } : {}),
        })
      } catch {
        transportResult = {
          errorCode: 'transport.unexpected',
          kind: 'failure',
          retryable: true,
        }
      }
      const finishedAt = this.readClock()
      return await this.complete(
        delivery,
        this.createAttemptPlan(
          delivery,
          transportResult,
          startedAt,
          finishedAt,
        ),
      )
    } catch {
      this.emit({
        deliveryId: delivery.id,
        errorCode: 'worker.internal',
        type: 'worker.error',
      })
      return { kind: 'failed' }
    }
  }

  private createAttemptPlan(
    delivery: ClaimedDelivery,
    result: DeliveryTransportResult,
    startedAt: Date,
    finishedAt: Date,
  ): AttemptPlan {
    if (result.kind === 'response') {
      const classification = classifyHttpStatus(result.statusCode)
      if (classification.kind === 'succeeded') {
        return {
          attempt: createAttemptResult(startedAt, finishedAt, result),
          completion: { kind: 'succeeded' },
        }
      }
      const errorCode = `http.${result.statusCode}`
      if (classification.kind === 'dead') {
        return {
          attempt: createAttemptResult(
            startedAt,
            finishedAt,
            result,
            errorCode,
          ),
          completion: { errorCode, kind: 'dead' },
        }
      }
      return this.createRetryPlan(
        delivery,
        startedAt,
        finishedAt,
        result,
        errorCode,
        result.retryAfter,
      )
    }
    if (!result.retryable) {
      return {
        attempt: createAttemptResult(
          startedAt,
          finishedAt,
          result,
          result.errorCode,
        ),
        completion: { errorCode: result.errorCode, kind: 'dead' },
      }
    }
    return this.createRetryPlan(
      delivery,
      startedAt,
      finishedAt,
      result,
      result.errorCode,
    )
  }

  private createRetryPlan(
    delivery: ClaimedDelivery,
    startedAt: Date,
    finishedAt: Date,
    result: DeliveryTransportResult,
    errorCode: string,
    retryAfter?: string,
  ): AttemptPlan {
    const decision = calculateRetryDecision({
      attemptNumber: delivery.attemptCount + 1,
      now: finishedAt,
      policy: this.retryPolicy,
      random: this.random,
      ...(retryAfter === undefined ? {} : { retryAfter }),
    })
    return {
      attempt: createAttemptResult(startedAt, finishedAt, result, errorCode),
      completion:
        decision.kind === 'retry'
          ? {
              errorCode,
              kind: 'retry',
              nextAttemptAt: decision.nextAttemptAt,
            }
          : { errorCode: 'attempts.exhausted', kind: 'dead' },
    }
  }

  private async complete(
    delivery: ClaimedDelivery,
    plan: AttemptPlan,
  ): Promise<ProcessResult> {
    const result = await this.store.completeAttempt({
      ...plan,
      deliveryId: delivery.id,
      workerId: this.workerId,
    })
    if (!result.applied) {
      this.emit({
        deliveryId: delivery.id,
        destinationId: delivery.destinationId,
        type: 'delivery.lease-lost',
      })
      return { kind: 'lease-lost' }
    }
    this.emitCompletion(delivery, result)
    return { kind: 'completed' }
  }

  private emitCompletion(
    delivery: ClaimedDelivery,
    result: Extract<CompleteAttemptResult, { readonly applied: true }>,
  ): void {
    this.emit({
      attemptNumber: result.attempt.number,
      deliveryId: delivery.id,
      destinationId: delivery.destinationId,
      outcome: result.attempt.outcome,
      type: 'delivery.completed',
    })
  }

  private emit(event: WebhookWorkerEvent): void {
    try {
      this.observer?.(Object.freeze(event))
    } catch {
      // Observability hooks must never change delivery state.
    }
  }

  private readClock(): Date {
    const value = this.clock()
    if (!Number.isFinite(value.getTime())) {
      throw new Error('Webhook worker clock returned an invalid date.')
    }
    return value
  }
}

function createAttemptResult(
  startedAt: Date,
  finishedAt: Date,
  result: DeliveryTransportResult,
  errorCode?: string,
): AttemptResultInput {
  return {
    durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
    ...(errorCode === undefined ? {} : { errorCode }),
    finishedAt,
    ...('responseExcerpt' in result
      ? { responseExcerpt: result.responseExcerpt }
      : {}),
    startedAt,
    ...(result.kind === 'response' ? { statusCode: result.statusCode } : {}),
  }
}

function createPermanentPlan(
  startedAt: Date,
  finishedAt: Date,
  errorCode: string,
): AttemptPlan {
  return {
    attempt: {
      durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
      errorCode,
      finishedAt,
      startedAt,
    },
    completion: { errorCode, kind: 'dead' },
  }
}

function validateWorkerOptions(options: WebhookDeliveryWorkerOptions): void {
  const batchSize = options.batchSize ?? defaultBatchSize
  const leaseDurationMs = options.leaseDurationMs ?? defaultLeaseDurationMs
  const pollIntervalMs = options.pollIntervalMs ?? defaultPollIntervalMs
  if (
    options.workerId.length === 0 ||
    options.workerId.length > 128 ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(options.workerId)
  ) {
    throw new RangeError('Worker ID must be 1-128 safe identifier characters.')
  }
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100) {
    throw new RangeError('Worker batch size must be an integer from 1 to 100.')
  }
  if (
    !Number.isInteger(leaseDurationMs) ||
    leaseDurationMs < 1 ||
    leaseDurationMs > 300_000
  ) {
    throw new RangeError(
      'Worker lease duration must be an integer from 1 to 300000 milliseconds.',
    )
  }
  if (
    !Number.isInteger(pollIntervalMs) ||
    pollIntervalMs < 10 ||
    pollIntervalMs > 60_000
  ) {
    throw new RangeError(
      'Worker poll interval must be an integer from 10 to 60000 milliseconds.',
    )
  }
  validateRetryPolicy(options.retryPolicy ?? DEFAULT_RETRY_POLICY)
}

async function waitFor(
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> {
  await new Promise<void>((resolve) => {
    const finish = (): void => {
      clearTimeout(timeout)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timeout = setTimeout(finish, milliseconds)
    if (signal.aborted) {
      finish()
    } else {
      signal.addEventListener('abort', finish, { once: true })
    }
  })
}
