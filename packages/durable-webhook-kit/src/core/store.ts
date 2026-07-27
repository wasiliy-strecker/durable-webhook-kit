import type { JsonValue } from './json.js'
import type { WebhookEvent } from './event.js'

export type DeliveryStatus = 'dead' | 'leased' | 'pending' | 'succeeded'
export type AttemptOutcome = 'dead' | 'retry-scheduled' | 'succeeded'

export interface EnqueueDeliveryInput<TPayload extends JsonValue = JsonValue> {
  readonly body: string
  readonly destinationId: string
  readonly event: WebhookEvent<TPayload>
  readonly idempotencyKey: string
  readonly now: Date
}

export interface DeliveryRecord<TPayload extends JsonValue = JsonValue> {
  readonly attemptCount: number
  readonly body: string
  readonly createdAt: Date
  readonly destinationId: string
  readonly event: WebhookEvent<TPayload>
  readonly id: string
  readonly idempotencyKey: string
  readonly lastErrorCode: string | null
  readonly leaseExpiresAt: Date | null
  readonly leaseOwner: string | null
  readonly nextAttemptAt: Date
  readonly status: DeliveryStatus
  readonly updatedAt: Date
}

export interface ClaimedDelivery extends DeliveryRecord {
  readonly leaseExpiresAt: Date
  readonly leaseOwner: string
  readonly status: 'leased'
}

export interface EnqueueDeliveryResult {
  readonly created: boolean
  readonly delivery: DeliveryRecord
}

export interface ClaimDueDeliveriesInput {
  readonly leaseDurationMs: number
  readonly limit: number
  readonly now: Date
  readonly workerId: string
}

export interface AttemptResultInput {
  readonly durationMs: number
  readonly errorCode?: string
  readonly finishedAt: Date
  readonly responseExcerpt?: string
  readonly startedAt: Date
  readonly statusCode?: number
}

export type AttemptCompletion =
  | { readonly kind: 'dead'; readonly errorCode: string }
  | {
      readonly kind: 'retry'
      readonly errorCode: string
      readonly nextAttemptAt: Date
    }
  | { readonly kind: 'succeeded' }

export interface CompleteAttemptInput {
  readonly attempt: AttemptResultInput
  readonly completion: AttemptCompletion
  readonly deliveryId: string
  readonly workerId: string
}

export type CompleteAttemptResult =
  | { readonly applied: false; readonly reason: 'lease-lost' }
  | {
      readonly applied: true
      readonly attempt: DeliveryAttempt
      readonly delivery: DeliveryRecord
    }

export interface DeliveryAttempt {
  readonly deliveryId: string
  readonly durationMs: number
  readonly errorCode: string | null
  readonly finishedAt: Date
  readonly id: string
  readonly number: number
  readonly outcome: AttemptOutcome
  readonly responseExcerpt: string | null
  readonly startedAt: Date
  readonly statusCode: number | null
  readonly workerId: string
}

export interface DeliveryDetails {
  readonly attempts: readonly DeliveryAttempt[]
  readonly delivery: DeliveryRecord
}

export interface ListDeliveriesQuery {
  readonly limit?: number
  readonly status?: DeliveryStatus
}

export interface ReplayDeadDeliveryInput {
  readonly deliveryId: string
  readonly now: Date
}

export interface DeliveryStore {
  claimDue(input: ClaimDueDeliveriesInput): Promise<readonly ClaimedDelivery[]>
  completeAttempt(input: CompleteAttemptInput): Promise<CompleteAttemptResult>
  enqueue(input: EnqueueDeliveryInput): Promise<EnqueueDeliveryResult>
  getDelivery(id: string): Promise<DeliveryDetails | undefined>
  listDeliveries(
    query?: ListDeliveriesQuery,
  ): Promise<readonly DeliveryRecord[]>
  releaseLeases(workerId: string, now: Date): Promise<number>
  replayDead(
    input: ReplayDeadDeliveryInput,
  ): Promise<DeliveryRecord | undefined>
}
