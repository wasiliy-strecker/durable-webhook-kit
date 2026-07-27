import { WebhookContractError } from './errors.js'

export interface RetryPolicy {
  readonly baseDelayMs: number
  readonly maxAttempts: number
  readonly maxDelayMs: number
  readonly maxRetryAfterMs: number
}

export interface RetryDecisionInput {
  readonly attemptNumber: number
  readonly now: Date
  readonly policy?: RetryPolicy
  readonly random?: () => number
  readonly retryAfter?: string
}

export type RetryDecision =
  | {
      readonly kind: 'dead'
      readonly reason: 'attempts-exhausted'
    }
  | {
      readonly delayMs: number
      readonly kind: 'retry'
      readonly nextAttemptAt: Date
    }

export type HttpDeliveryClassification =
  | { readonly kind: 'dead'; readonly reason: 'permanent-response' }
  | { readonly kind: 'retry'; readonly reason: 'transient-response' }
  | { readonly kind: 'succeeded' }

export const DEFAULT_RETRY_POLICY: RetryPolicy = Object.freeze({
  baseDelayMs: 1_000,
  maxAttempts: 8,
  maxDelayMs: 600_000,
  maxRetryAfterMs: 600_000,
})

export function classifyHttpStatus(
  statusCode: number,
): HttpDeliveryClassification {
  if (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 599) {
    throw new RangeError('HTTP status code must be an integer from 100 to 599.')
  }
  if (statusCode >= 200 && statusCode <= 299) {
    return Object.freeze({ kind: 'succeeded' })
  }
  if (
    statusCode === 408 ||
    statusCode === 425 ||
    statusCode === 429 ||
    statusCode >= 500
  ) {
    return Object.freeze({ kind: 'retry', reason: 'transient-response' })
  }
  return Object.freeze({ kind: 'dead', reason: 'permanent-response' })
}

export function calculateRetryDecision(
  input: RetryDecisionInput,
): RetryDecision {
  const policy = input.policy ?? DEFAULT_RETRY_POLICY
  validateRetryPolicy(policy)
  if (!Number.isInteger(input.attemptNumber) || input.attemptNumber < 1) {
    throw new WebhookContractError(
      'invalid-retry-policy',
      'Attempt number must be an integer of at least 1.',
    )
  }
  if (!Number.isFinite(input.now.getTime())) {
    throw new WebhookContractError(
      'invalid-retry-policy',
      'Retry calculation requires a valid current date.',
    )
  }
  if (input.attemptNumber >= policy.maxAttempts) {
    return Object.freeze({
      kind: 'dead',
      reason: 'attempts-exhausted',
    })
  }

  const randomValue = (input.random ?? Math.random)()
  if (!Number.isFinite(randomValue) || randomValue < 0 || randomValue >= 1) {
    throw new WebhookContractError(
      'invalid-retry-policy',
      'Retry random source must return a number from 0 inclusive to 1 exclusive.',
    )
  }

  const exponentialCap = Math.min(
    policy.maxDelayMs,
    policy.baseDelayMs * 2 ** (input.attemptNumber - 1),
  )
  const jitterDelay = Math.floor(randomValue * (exponentialCap + 1))
  const retryAfterDelay = parseRetryAfter(
    input.retryAfter,
    input.now,
    policy.maxRetryAfterMs,
  )
  const delayMs = Math.max(jitterDelay, retryAfterDelay)

  return Object.freeze({
    delayMs,
    kind: 'retry',
    nextAttemptAt: new Date(input.now.getTime() + delayMs),
  })
}

export function parseRetryAfter(
  value: string | undefined,
  now: Date,
  maximumMs: number,
): number {
  if (!value) {
    return 0
  }
  if (!Number.isFinite(maximumMs) || maximumMs < 0) {
    throw new WebhookContractError(
      'invalid-retry-policy',
      'Maximum Retry-After delay must be a non-negative finite number.',
    )
  }

  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) {
    return Math.min(Number(trimmed) * 1_000, maximumMs)
  }
  const dateMs = Date.parse(trimmed)
  if (!Number.isFinite(dateMs)) {
    return 0
  }
  return Math.min(Math.max(0, dateMs - now.getTime()), maximumMs)
}

export function validateRetryPolicy(policy: RetryPolicy): void {
  if (!Number.isInteger(policy.maxAttempts) || policy.maxAttempts < 1) {
    throw invalidPolicy('maxAttempts must be an integer of at least 1')
  }
  for (const [name, value] of [
    ['baseDelayMs', policy.baseDelayMs],
    ['maxDelayMs', policy.maxDelayMs],
    ['maxRetryAfterMs', policy.maxRetryAfterMs],
  ] as const) {
    if (!Number.isFinite(value) || value < 0) {
      throw invalidPolicy(`${name} must be a non-negative finite number`)
    }
  }
  if (policy.baseDelayMs > policy.maxDelayMs) {
    throw invalidPolicy('baseDelayMs cannot exceed maxDelayMs')
  }
}

function invalidPolicy(reason: string): WebhookContractError {
  return new WebhookContractError(
    'invalid-retry-policy',
    `Invalid retry policy: ${reason}.`,
  )
}
