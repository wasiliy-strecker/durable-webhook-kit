import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  WebhookContractError,
  assertJsonValue,
  canonicalizeJson,
} from '../src/index.js'

describe('canonicalizeJson', () => {
  it('sorts object keys recursively while preserving array order', () => {
    expect(
      canonicalizeJson({
        z: true,
        nested: { y: 2, a: 'first' },
        array: [3, { b: null, a: false }],
      }),
    ).toBe(
      '{"array":[3,{"a":false,"b":null}],"nested":{"a":"first","y":2},"z":true}',
    )
  })

  it('normalizes negative zero and supports null-prototype objects', () => {
    const value = Object.assign(Object.create(null) as Record<string, number>, {
      zero: -0,
    })

    expect(canonicalizeJson(value)).toBe('{"zero":0}')
  })

  it('allows the same object in separate non-cyclic branches', () => {
    const shared = { value: 1 }

    expect(canonicalizeJson({ first: shared, second: shared })).toBe(
      '{"first":{"value":1},"second":{"value":1}}',
    )
  })

  it('is invariant to insertion order', () => {
    fc.assert(
      fc.property(
        fc.dictionary(
          fc.stringMatching(/^[a-z]{1,8}$/),
          fc.oneof(fc.boolean(), fc.integer(), fc.string(), fc.constant(null)),
        ),
        (record) => {
          const reversed = Object.fromEntries(Object.entries(record).reverse())
          expect(canonicalizeJson(record)).toBe(canonicalizeJson(reversed))
        },
      ),
    )
  })

  it.each([
    ['undefined', undefined],
    ['a bigint', 1n],
    ['a function', () => undefined],
    ['a symbol', Symbol('value')],
    ['NaN', Number.NaN],
    ['infinity', Number.POSITIVE_INFINITY],
    ['a Date', new Date()],
  ])('rejects %s without silently changing the payload', (_, value) => {
    expect(() => canonicalizeJson(value as never)).toThrowError(
      WebhookContractError,
    )
  })

  it('rejects sparse arrays with a precise path', () => {
    const value = new Array<unknown>(2)
    value[1] = 'present'

    expect(() => canonicalizeJson(value as never)).toThrow(
      'Invalid JSON value at $[0]: sparse arrays are not supported.',
    )
  })

  it('rejects cycles', () => {
    const value: Record<string, unknown> = {}
    value.self = value

    expect(() => canonicalizeJson(value as never)).toThrow(
      'Invalid JSON value at $.self: cyclic values are not supported.',
    )
  })

  it('rejects symbol properties', () => {
    const value = { visible: true }
    Object.assign(value, { [Symbol('hidden')]: 'secret' })

    expect(() => canonicalizeJson(value)).toThrow(
      'symbol properties are not supported',
    )
  })

  it('asserts valid values for callers', () => {
    const value: unknown = { accepted: [true, null, 3] }

    expect(() => {
      assertJsonValue(value)
    }).not.toThrow()
  })
})
