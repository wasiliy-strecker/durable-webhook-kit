export type DeliveryStatus = 'dead' | 'leased' | 'pending' | 'succeeded'

export interface DeliverySummary {
  readonly attemptCount: number
  readonly createdAt: string
  readonly destinationId: string
  readonly event: {
    readonly id: string
    readonly occurredAt: string
    readonly payload: unknown
    readonly type: string
  }
  readonly id: string
  readonly idempotencyKey: string
  readonly lastErrorCode: string | null
  readonly leaseExpiresAt: string | null
  readonly nextAttemptAt: string
  readonly status: DeliveryStatus
  readonly updatedAt: string
}

export interface DeliveryAttempt {
  readonly deliveryId: string
  readonly durationMs: number
  readonly errorCode: string | null
  readonly finishedAt: string
  readonly id: string
  readonly number: number
  readonly outcome: 'dead' | 'retry-scheduled' | 'succeeded'
  readonly responseExcerpt: string | null
  readonly startedAt: string
  readonly statusCode: number | null
  readonly workerId: string
}

export interface DestinationProfile {
  readonly behavior: 'flaky' | 'healthy' | 'rate-limited' | 'rejected' | 'slow'
  readonly description: string
  readonly destinationId: string
  readonly label: string
  readonly timeoutMs: number
}

export interface Dashboard {
  readonly countLimit: number
  readonly counts: Readonly<Record<DeliveryStatus, number>>
  readonly deliveries: readonly DeliverySummary[]
  readonly generatedAt: string
  readonly profiles: readonly DestinationProfile[]
}

export interface DeliveryDetails {
  readonly attempts: readonly DeliveryAttempt[]
  readonly delivery: DeliverySummary
}
