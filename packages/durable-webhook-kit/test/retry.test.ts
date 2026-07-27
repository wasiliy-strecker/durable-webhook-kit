import { describe, expect, it, vi } from 'vitest'

import {
  calculateRetryDecision,
  classifyHttpStatus,
  DEFAULT_RETRY_POLICY,
  parseRetryAfter,
  validateRetryPolicy,
  WebhookContractError,
  type RetryPolicy,
} from '../src/index.js'

const now = new Date('2026-07-27T12:00:00.000Z')
const policy: RetryPolicy = {
  baseDelayMs: 1_000,
  maxAttempts: 4,
  maxDelayMs: 10_000,
  maxRetryAfterMs: 20_000,
}

describe('classifyHttpStatus', () => {
  it.each([200, 201, 204, 299])('treats %i as success', (status) => {
    expect(classifyHttpStatus(status)).toEqual({ kind: 'succeeded' })
  })

  it.each([408, 425, 429, 500, 503, 599])(
    'treats %i as transient',
    (status) => {
      expect(classifyHttpStatus(status)).toEqual({
        kind: 'retry',
        reason: 'transient-response',
      })
    },
  )

  it.each([100, 199, 300, 307, 400, 404, 409, 499])(
    'treats %i as permanent',
    (status) => {
      expect(classifyHttpStatus(status)).toEqual({
        kind: 'dead',
        reason: 'permanent-response',
      })
    },
  )

  it.each([99, 600, 200.5, Number.NaN])(
    'rejects invalid status %s',
    (status) => {
      expect(() => classifyHttpStatus(status)).toThrow(RangeError)
    },
  )
})

describe('calculateRetryDecision', () => {
  it('uses full jitter over the exponential attempt window', () => {
    expect(
      calculateRetryDecision({
        attemptNumber: 3,
        now,
        policy,
        random: () => 0.5,
      }),
    ).toEqual({
      delayMs: 2_000,
      kind: 'retry',
      nextAttemptAt: new Date('2026-07-27T12:00:02.000Z'),
    })
  })

  it('caps exponential delay before applying jitter', () => {
    const capped = { ...policy, maxAttempts: 10, maxDelayMs: 2_500 }

    expect(
      calculateRetryDecision({
        attemptNumber: 7,
        now,
        policy: capped,
        random: () => 0.999,
      }),
    ).toMatchObject({ delayMs: 2_498, kind: 'retry' })
  })

  it('honors Retry-After when it exceeds jitter', () => {
    expect(
      calculateRetryDecision({
        attemptNumber: 1,
        now,
        policy,
        random: () => 0,
        retryAfter: '7',
      }),
    ).toEqual({
      delayMs: 7_000,
      kind: 'retry',
      nextAttemptAt: new Date('2026-07-27T12:00:07.000Z'),
    })
  })

  it('stops after the configured attempt without reading randomness', () => {
    const random = vi.fn(() => 0.5)

    expect(
      calculateRetryDecision({
        attemptNumber: 4,
        now,
        policy,
        random,
      }),
    ).toEqual({ kind: 'dead', reason: 'attempts-exhausted' })
    expect(random).not.toHaveBeenCalled()
  })

  it('uses defaults when optional policy and randomness are absent', () => {
    const result = calculateRetryDecision({
      attemptNumber: 1,
      now,
      random: () => 0,
    })

    expect(result).toMatchObject({ delayMs: 0, kind: 'retry' })
    expect(Object.isFrozen(DEFAULT_RETRY_POLICY)).toBe(true)
  })

  it.each([0, 1.5])('rejects attempt number %s', (attemptNumber) => {
    expect(() =>
      calculateRetryDecision({
        attemptNumber,
        now,
        policy,
      }),
    ).toThrowError(WebhookContractError)
  })

  it('rejects an invalid current date', () => {
    expect(() =>
      calculateRetryDecision({
        attemptNumber: 1,
        now: new Date(Number.NaN),
        policy,
      }),
    ).toThrow('valid current date')
  })

  it.each([-0.1, 1, Number.NaN])('rejects random value %s', (value) => {
    expect(() =>
      calculateRetryDecision({
        attemptNumber: 1,
        now,
        policy,
        random: () => value,
      }),
    ).toThrow('Retry random source')
  })
})

describe('Retry-After parsing and policy validation', () => {
  it('parses seconds and caps the result', () => {
    expect(parseRetryAfter(' 3 ', now, 20_000)).toBe(3_000)
    expect(parseRetryAfter('300', now, 20_000)).toBe(20_000)
  })

  it('parses HTTP dates and ignores past or invalid values', () => {
    expect(parseRetryAfter('Mon, 27 Jul 2026 12:00:05 GMT', now, 20_000)).toBe(
      5_000,
    )
    expect(parseRetryAfter('Mon, 27 Jul 2026 11:59:00 GMT', now, 20_000)).toBe(
      0,
    )
    expect(parseRetryAfter('not-a-date', now, 20_000)).toBe(0)
    expect(parseRetryAfter(undefined, now, 20_000)).toBe(0)
  })

  it('rejects an invalid Retry-After cap', () => {
    expect(() => parseRetryAfter('3', now, -1)).toThrow(
      'Maximum Retry-After delay',
    )
  })

  it.each([
    [{ ...policy, maxAttempts: 0 }, 'maxAttempts'],
    [{ ...policy, baseDelayMs: -1 }, 'baseDelayMs'],
    [{ ...policy, maxDelayMs: Number.NaN }, 'maxDelayMs'],
    [{ ...policy, maxRetryAfterMs: -1 }, 'maxRetryAfterMs'],
    [{ ...policy, baseDelayMs: 20_000 }, 'cannot exceed'],
  ])('rejects invalid policy %j', (candidate, message) => {
    expect(() => validateRetryPolicy(candidate)).toThrow(message)
  })
})
