import { createHmac } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  createSignatureHeaders,
  signWebhook,
  verifyWebhookSignature,
  WebhookContractError,
} from '../src/index.js'

const secret = 'a-secure-test-secret-with-at-least-32-bytes'
const body = '{"id":"evt_1","type":"order.created"}'
const timestamp = 1_785_139_200
const webhookId = 'delivery_1'

describe('webhook signatures', () => {
  it('signs the stable ID, timestamp, and exact body with HMAC-SHA256', () => {
    const expected = createHmac('sha256', secret)
      .update(`${webhookId}.${timestamp}.${body}`)
      .digest('hex')

    expect(signWebhook({ body, secret, timestamp, webhookId })).toBe(
      `v1=${expected}`,
    )
  })

  it('creates transport headers and verifies them case-insensitively', () => {
    const headers = createSignatureHeaders({
      body,
      secret,
      timestamp,
      webhookId,
    })

    expect(headers).toMatchObject({
      'Webhook-Id': webhookId,
      'Webhook-Timestamp': String(timestamp),
    })
    expect(headers['Webhook-Signature']).toMatch(/^v1=[a-f0-9]{64}$/)
    expect(
      verifyWebhookSignature({
        body,
        headers,
        now: new Date(timestamp * 1_000),
        secret,
      }),
    ).toEqual({ valid: true })
  })

  it('rejects a modified body', () => {
    expect(
      verifyWebhookSignature({
        body: `${body} `,
        headers: createSignatureHeaders({
          body,
          secret,
          timestamp,
          webhookId,
        }),
        now: new Date(timestamp * 1_000),
        secret,
      }),
    ).toEqual({ reason: 'signature-mismatch', valid: false })
  })

  it('rejects a modified ID', () => {
    expect(
      verifyWebhookSignature({
        body,
        headers: {
          ...createSignatureHeaders({ body, secret, timestamp, webhookId }),
          'Webhook-Id': 'delivery_2',
        },
        now: new Date(timestamp * 1_000),
        secret,
      }),
    ).toEqual({ reason: 'signature-mismatch', valid: false })
  })

  it('rejects missing headers', () => {
    expect(
      verifyWebhookSignature({
        body,
        headers: {},
        now: new Date(timestamp * 1_000),
        secret,
      }),
    ).toEqual({ reason: 'missing-header', valid: false })
  })

  it.each([
    ['not-a-number', 'v1='.padEnd(67, 'a')],
    ['-1', 'v1='.padEnd(67, 'a')],
    [String(timestamp), 'v2='.padEnd(67, 'a')],
    [String(timestamp), 'v1=short'],
  ])('rejects malformed timestamp %j or signature %j', (value, signature) => {
    expect(
      verifyWebhookSignature({
        body,
        headers: {
          'webhook-id': webhookId,
          'webhook-signature': signature,
          'webhook-timestamp': value,
        },
        now: new Date(timestamp * 1_000),
        secret,
      }),
    ).toEqual({ reason: 'invalid-format', valid: false })
  })

  it.each([-301, 301])(
    'rejects timestamps outside the tolerance by %i seconds',
    (offset) => {
      const signedAt = timestamp + offset
      const headers = createSignatureHeaders({
        body,
        secret,
        timestamp: signedAt,
        webhookId,
      })

      expect(
        verifyWebhookSignature({
          body,
          headers,
          now: new Date(timestamp * 1_000),
          secret,
        }),
      ).toEqual({
        reason: 'timestamp-outside-tolerance',
        valid: false,
      })
    },
  )

  it('supports an explicit zero-second tolerance', () => {
    const headers = createSignatureHeaders({
      body,
      secret,
      timestamp,
      webhookId,
    })

    expect(
      verifyWebhookSignature({
        body,
        headers,
        now: new Date((timestamp + 1) * 1_000),
        secret,
        toleranceSeconds: 0,
      }),
    ).toEqual({
      reason: 'timestamp-outside-tolerance',
      valid: false,
    })
  })

  it.each([
    ['short secret', { secret: 'short' }],
    ['empty ID', { webhookId: '' }],
    ['long ID', { webhookId: 'x'.repeat(129) }],
    ['negative timestamp', { timestamp: -1 }],
    ['fractional timestamp', { timestamp: 1.5 }],
  ])('rejects %s', (_, override) => {
    expect(() =>
      signWebhook({
        body,
        secret,
        timestamp,
        webhookId,
        ...override,
      }),
    ).toThrowError(WebhookContractError)
  })

  it('counts secret length in UTF-8 bytes', () => {
    expect(() =>
      signWebhook({
        body,
        secret: '🔐'.repeat(8),
        timestamp,
        webhookId,
      }),
    ).not.toThrow()
  })

  it('rejects invalid verification tolerance', () => {
    expect(() =>
      verifyWebhookSignature({
        body,
        headers: createSignatureHeaders({
          body,
          secret,
          timestamp,
          webhookId,
        }),
        now: new Date(timestamp * 1_000),
        secret,
        toleranceSeconds: Number.NaN,
      }),
    ).toThrow('Signature tolerance must be a non-negative finite number')
  })
})
