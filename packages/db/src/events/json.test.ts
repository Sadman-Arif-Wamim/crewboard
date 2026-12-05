import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { canonicalJson, checkStorableJson, type JsonValue } from './json.ts';

describe('canonicalJson', () => {
  // RFC 8785, section 3.2.2 and appendix B.
  it('matches the RFC 8785 example', () => {
    const input: JsonValue = JSON.parse(
      '{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],' +
        '"string":"\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/",' +
        '"literals":[null,true,false]}',
    ) as JsonValue;
    expect(canonicalJson(input)).toBe(
      '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],' +
        '"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}',
    );
  });

  it('sorts keys by UTF-16 code units, as in the RFC 8785 sorting example', () => {
    const input: JsonValue = {
      '€': 'Euro Sign',
      '\r': 'Carriage Return',
      דּ: 'Hebrew Letter Dalet With Dagesh',
      '1': 'One',
      '😀': 'Emoji: Grinning Face',
      '\u0080': 'Control',
      ö: 'Latin Small Letter O With Diaeresis',
    };
    expect(canonicalJson(input)).toBe(
      '{"\\r":"Carriage Return","1":"One","\u0080":"Control",' +
        '"ö":"Latin Small Letter O With Diaeresis","€":"Euro Sign",' +
        '"😀":"Emoji: Grinning Face","דּ":"Hebrew Letter Dalet With Dagesh"}',
    );
  });

  it.each([
    [0, '0'],
    [-0, '0'],
    [5e-324, '5e-324'],
    [1.7976931348623157e308, '1.7976931348623157e+308'],
    [9007199254740992, '9007199254740992'],
    [9007199254740994, '9007199254740994'],
    [1e21, '1e+21'],
    [999999999999999700000, '999999999999999700000'],
    [0.000001, '0.000001'],
    [1e-7, '1e-7'],
    [295147905179352830000, '295147905179352830000'],
  ])('writes the number %s as %s, as RFC 8785 appendix B requires', (value, expected) => {
    expect(canonicalJson(value)).toBe(expected);
  });

  it('writes nested arrays and objects without whitespace', () => {
    expect(canonicalJson({ b: [1, { d: true, c: null }], a: 'x' })).toBe(
      '{"a":"x","b":[1,{"c":null,"d":true}]}',
    );
  });

  it('gives the same output whatever order the keys were added in', () => {
    fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.jsonValue()), (record) => {
        const reversed = Object.fromEntries(Object.entries(record).reverse());
        expect(canonicalJson(reversed as JsonValue)).toBe(canonicalJson(record as JsonValue));
      }),
    );
  });

  it('is stable across a parse and re-serialize round trip', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        const once = canonicalJson(value as JsonValue);
        expect(canonicalJson(JSON.parse(once) as JsonValue)).toBe(once);
      }),
    );
  });

  it('refuses a value that is not storable JSON', () => {
    expect(() => canonicalJson({ text: 'a\u0000b' })).toThrow('$.text contains U+0000');
  });
});

describe('checkStorableJson', () => {
  it('accepts plain JSON, including paired surrogates', () => {
    const value = { emoji: '😀', list: [1, 'two', null, false, { nested: [] }] };
    expect(checkStorableJson(value)).toEqual({ ok: true, value });
  });

  it.each([
    ['U+0000 in a string', { a: ['x\u0000'] }, '$.a[0]', 'contains U+0000'],
    ['a lone high surrogate', { a: 'x\ud800' }, '$.a', 'lone UTF-16 surrogate'],
    ['a lone low surrogate', { a: '\udc00x' }, '$.a', 'lone UTF-16 surrogate'],
    ['reversed surrogates', { a: '\ude00\ud83d' }, '$.a', 'lone UTF-16 surrogate'],
    ['U+0000 in a key', { 'k\u0000': 1 }, '$', 'has a key that contains U+0000'],
    ['NaN', { n: Number.NaN }, '$.n', 'not a finite number'],
    ['Infinity', [Number.POSITIVE_INFINITY], '$[0]', 'not a finite number'],
    ['undefined', { u: undefined }, '$.u', 'undefined'],
    ['a bigint', { b: 1n }, '$.b', 'bigint'],
    ['a function', { f: () => 1 }, '$.f', 'function'],
    ['a Date', { d: new Date(0) }, '$.d', 'not a JSON value'],
    ['a Map', { m: new Map() }, '$.m', 'not a JSON value'],
  ])('rejects %s with its path', (_label, value, path, reason) => {
    const result = checkStorableJson(value);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.path).toBe(path);
      expect(result.error.reason).toContain(reason);
    }
  });

  it('quotes keys that are not identifiers in the path', () => {
    const result = checkStorableJson({ 'a b': { ok: [NaN] } }, 'payload');
    expect(result).toEqual({
      ok: false,
      error: { path: 'payload["a b"].ok[0]', reason: 'is not a finite number' },
    });
  });

  it('rejects nesting deeper than 64 levels, which also catches cycles', () => {
    let deep: JsonValue = 1;
    for (let level = 0; level < 65; level += 1) {
      deep = [deep];
    }
    expect(checkStorableJson(deep).ok).toBe(false);

    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    const result = checkStorableJson(cyclic);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.reason).toContain('nested more than 64 levels');
    }
  });

  it('accepts exactly 64 levels of nesting', () => {
    let deep: JsonValue = 1;
    for (let level = 0; level < 64; level += 1) {
      deep = [deep];
    }
    expect(checkStorableJson(deep).ok).toBe(true);
  });

  it('accepts objects with a null prototype', () => {
    const value = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1 });
    expect(checkStorableJson(value).ok).toBe(true);
  });
});
