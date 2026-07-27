import { createHmac, timingSafeEqual } from 'node:crypto'

import { WebhookContractError } from './errors.js'

export const WEBHOOK_ID_HEADER = 'webhook-id'
export const WEBHOOK_SIGNATURE_HEADER = 'webhook-signature'
export const WEBHOOK_TIMESTAMP_HEADER = 'webhook-timestamp'

export interface SignWebhookInput {
  readonly body: string
  readonly secret: string
  readonly timestamp: number
  readonly webhookId: string
}

export type CreateSignatureHeadersInput = SignWebhookInput

export interface VerifyWebhookSignatureInput {
  readonly body: string
  readonly headers: Readonly<Record<string, string | undefined>>
  readonly now?: Date
  readonly secret: string
  readonly toleranceSeconds?: number
}

export type SignatureVerificationFailureReason =
  | 'invalid-format'
  | 'missing-header'
  | 'signature-mismatch'
  | 'timestamp-outside-tolerance'

export type SignatureVerificationResult =
  | { readonly valid: true }
  | {
      readonly reason: SignatureVerificationFailureReason
      readonly valid: false
    }

const minimumSecretBytes = 32
const signaturePattern = /^v1=([a-f0-9]{64})$/

export function signWebhook(input: SignWebhookInput): string {
  validateSigningInput(input)
  return `v1=${createDigest(input)}`
}

export function createSignatureHeaders(
  input: CreateSignatureHeadersInput,
): Readonly<Record<string, string>> {
  return Object.freeze({
    'Webhook-Id': input.webhookId,
    'Webhook-Signature': signWebhook(input),
    'Webhook-Timestamp': String(input.timestamp),
  })
}

export function verifyWebhookSignature(
  input: VerifyWebhookSignatureInput,
): SignatureVerificationResult {
  validateSecret(input.secret)
  const webhookId = readHeader(input.headers, WEBHOOK_ID_HEADER)
  const timestampValue = readHeader(input.headers, WEBHOOK_TIMESTAMP_HEADER)
  const signatureValue = readHeader(input.headers, WEBHOOK_SIGNATURE_HEADER)

  if (!webhookId || !timestampValue || !signatureValue) {
    return failure('missing-header')
  }

  const timestamp = Number(timestampValue)
  const match = signaturePattern.exec(signatureValue)
  if (!Number.isSafeInteger(timestamp) || timestamp < 0 || !match) {
    return failure('invalid-format')
  }

  const toleranceSeconds = input.toleranceSeconds ?? 300
  if (!Number.isFinite(toleranceSeconds) || toleranceSeconds < 0) {
    throw new WebhookContractError(
      'invalid-signature-input',
      'Signature tolerance must be a non-negative finite number.',
    )
  }
  const nowSeconds = Math.floor((input.now ?? new Date()).getTime() / 1_000)
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return failure('timestamp-outside-tolerance')
  }

  const expected = Buffer.from(
    createDigest({
      body: input.body,
      secret: input.secret,
      timestamp,
      webhookId,
    }),
    'hex',
  )
  const received = Buffer.from(match[1] as string, 'hex')
  return timingSafeEqual(expected, received)
    ? Object.freeze({ valid: true })
    : failure('signature-mismatch')
}

function createDigest(input: SignWebhookInput): string {
  return createHmac('sha256', input.secret)
    .update(`${input.webhookId}.${input.timestamp}.${input.body}`, 'utf8')
    .digest('hex')
}

function validateSigningInput(input: SignWebhookInput): void {
  validateSecret(input.secret)
  if (input.webhookId.length === 0 || input.webhookId.length > 128) {
    throw new WebhookContractError(
      'invalid-signature-input',
      'Webhook ID must contain 1-128 characters.',
    )
  }
  if (!Number.isSafeInteger(input.timestamp) || input.timestamp < 0) {
    throw new WebhookContractError(
      'invalid-signature-input',
      'Webhook timestamp must be a non-negative integer.',
    )
  }
}

function validateSecret(secret: string): void {
  if (Buffer.byteLength(secret, 'utf8') < minimumSecretBytes) {
    throw new WebhookContractError(
      'invalid-secret',
      `Webhook signing secrets must contain at least ${minimumSecretBytes} UTF-8 bytes.`,
    )
  }
}

function readHeader(
  headers: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  for (const [headerName, value] of Object.entries(headers)) {
    if (headerName.toLowerCase() === name) {
      return value
    }
  }
  return undefined
}

function failure(
  reason: SignatureVerificationFailureReason,
): SignatureVerificationResult {
  return Object.freeze({ reason, valid: false })
}
