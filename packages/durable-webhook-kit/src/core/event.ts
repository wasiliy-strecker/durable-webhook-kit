import { WebhookContractError } from './errors.js'
import { assertJsonValue, canonicalizeJson, type JsonValue } from './json.js'

export interface WebhookEvent<TPayload extends JsonValue = JsonValue> {
  readonly id: string
  readonly occurredAt: string
  readonly payload: TPayload
  readonly type: string
}

export interface CreateWebhookEventInput<TPayload> {
  readonly id: string
  readonly occurredAt: Date | string
  readonly payload: TPayload
  readonly type: string
}

export interface SerializedWebhookEvent<
  TPayload extends JsonValue = JsonValue,
> {
  readonly body: string
  readonly event: WebhookEvent<TPayload>
}

const eventIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const eventTypePattern = /^[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*$/

export function createWebhookEvent<TPayload>(
  input: CreateWebhookEventInput<TPayload>,
): WebhookEvent<TPayload & JsonValue> {
  if (!eventIdPattern.test(input.id)) {
    throw invalidEvent(
      'id must be 1-128 characters using letters, numbers, ".", "_", ":", or "-"',
    )
  }
  if (
    input.type.length > 128 ||
    input.type.length === 0 ||
    !eventTypePattern.test(input.type)
  ) {
    throw invalidEvent(
      'type must be 1-128 alphanumeric characters separated by ".", "_", or "-"',
    )
  }

  const occurredAt = normalizeTimestamp(input.occurredAt)
  assertJsonValue(input.payload)

  return Object.freeze({
    id: input.id,
    occurredAt,
    payload: input.payload,
    type: input.type,
  })
}

export function serializeWebhookEvent<TPayload extends JsonValue>(
  event: WebhookEvent<TPayload>,
): SerializedWebhookEvent<TPayload> {
  const validated = createWebhookEvent(event)
  return Object.freeze({
    body: canonicalizeJson({
      id: validated.id,
      occurredAt: validated.occurredAt,
      payload: validated.payload,
      type: validated.type,
    }),
    event: validated,
  })
}

function normalizeTimestamp(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(date.getTime())) {
    throw invalidEvent('occurredAt must be a valid date')
  }
  return date.toISOString()
}

function invalidEvent(reason: string): WebhookContractError {
  return new WebhookContractError(
    'invalid-event',
    `Invalid webhook event: ${reason}.`,
  )
}
