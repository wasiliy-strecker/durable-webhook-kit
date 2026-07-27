import { describe, expect, it } from 'vitest'

import {
  createWebhookEvent,
  serializeWebhookEvent,
  WebhookContractError,
} from '../src/index.js'

describe('webhook events', () => {
  it('normalizes timestamps and freezes the validated envelope', () => {
    const event = createWebhookEvent({
      id: 'evt_order-42:created',
      occurredAt: new Date('2026-07-27T08:30:15.123Z'),
      payload: { amount: 42, currency: 'EUR' },
      type: 'order.created',
    })

    expect(event).toEqual({
      id: 'evt_order-42:created',
      occurredAt: '2026-07-27T08:30:15.123Z',
      payload: { amount: 42, currency: 'EUR' },
      type: 'order.created',
    })
    expect(Object.isFrozen(event)).toBe(true)
  })

  it('serializes a stable canonical body', () => {
    const serialized = serializeWebhookEvent(
      createWebhookEvent({
        id: 'evt_1',
        occurredAt: '2026-07-27T08:30:15Z',
        payload: { z: 2, a: 1 },
        type: 'invoice.paid',
      }),
    )

    expect(serialized.body).toBe(
      '{"id":"evt_1","occurredAt":"2026-07-27T08:30:15.000Z","payload":{"a":1,"z":2},"type":"invoice.paid"}',
    )
    expect(serialized.event.id).toBe('evt_1')
    expect(Object.isFrozen(serialized)).toBe(true)
  })

  it.each([
    ['', 'event ID'],
    ['-starts-with-symbol', 'event ID'],
    ['a'.repeat(129), 'event ID'],
  ])('rejects invalid ID %j', (id) => {
    expect(() =>
      createWebhookEvent({
        id,
        occurredAt: new Date(),
        payload: null,
        type: 'test.event',
      }),
    ).toThrowError(WebhookContractError)
  })

  it.each(['', '.leading', 'contains space', 'a'.repeat(129)])(
    'rejects invalid type %j',
    (type) => {
      expect(() =>
        createWebhookEvent({
          id: 'evt_1',
          occurredAt: new Date(),
          payload: null,
          type,
        }),
      ).toThrow('Invalid webhook event: type must')
    },
  )

  it('rejects invalid dates', () => {
    expect(() =>
      createWebhookEvent({
        id: 'evt_1',
        occurredAt: 'not-a-date',
        payload: null,
        type: 'test.event',
      }),
    ).toThrow('occurredAt must be a valid date')
  })

  it('rejects non-JSON payloads before delivery', () => {
    expect(() =>
      createWebhookEvent({
        id: 'evt_1',
        occurredAt: new Date(),
        payload: { amount: Number.NaN },
        type: 'test.event',
      }),
    ).toThrow('Invalid JSON value at $.amount')
  })
})
