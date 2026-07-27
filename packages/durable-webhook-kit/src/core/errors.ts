export type WebhookContractErrorCode =
  | 'invalid-event'
  | 'invalid-json'
  | 'invalid-retry-policy'
  | 'invalid-secret'
  | 'invalid-signature-input'

export class WebhookContractError extends Error {
  constructor(
    readonly code: WebhookContractErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'WebhookContractError'
  }
}
