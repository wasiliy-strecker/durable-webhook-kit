export type PostgresDeliveryStoreErrorCode =
  'event-conflict' | 'idempotency-conflict' | 'invalid-input'

export class PostgresDeliveryStoreError extends Error {
  constructor(
    readonly code: PostgresDeliveryStoreErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'PostgresDeliveryStoreError'
  }
}
