import { describe, expect, it } from 'vitest';
import { fingerprint, stableStringify } from '../../src/shared/crypto.js';
import { decodeCursor, encodeCursor } from '../../src/shared/cursor.js';
import { AppError } from '../../src/shared/errors.js';
import { centsToDecimalString, decimalToCents } from '../../src/shared/money.js';

describe('money', () => {
  it.each([
    [0, '0.00'],
    [5, '0.05'],
    [4990, '49.90'],
    [5_000_000, '50000.00'],
  ])('formats %i cents as %s', (cents, expected) => {
    expect(centsToDecimalString(cents)).toBe(expected);
  });

  it('rejects non-integer or negative amounts', () => {
    expect(() => centsToDecimalString(1.5)).toThrow(RangeError);
    expect(() => centsToDecimalString(-1)).toThrow(RangeError);
  });

  it.each([
    ['49.90', 4990],
    ['49.9', 4990],
    ['20', 2000],
    [12.01, 1201],
    ['0.1', 10],
  ])('parses %s into %i cents', (value, expected) => {
    expect(decimalToCents(value)).toBe(expected);
  });

  it.each(['abc', '-1', '1.234', ''])('returns null for invalid decimal %s', (value) => {
    expect(decimalToCents(value)).toBeNull();
  });
});

describe('stable fingerprint', () => {
  it('ignores key order and undefined values', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: [1, { z: 1, y: 2 }] }, u: undefined })).toBe(
      '{"a":{"c":[1,{"y":2,"z":1}],"d":2},"b":1}',
    );
    expect(fingerprint({ a: 1, b: 2 })).toBe(fingerprint({ b: 2, a: 1 }));
    expect(fingerprint({ a: 1 })).not.toBe(fingerprint({ a: 2 }));
  });
});

describe('cursor', () => {
  it('round-trips', () => {
    const cursor = {
      createdAt: new Date('2026-12-03T18:00:00.123Z'),
      id: '0193a7c2-5d1e-7c3a-9b1f-2e4d6f8a0b1c',
    };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
  });

  it.each([
    'not-base64!',
    Buffer.from('["x","y"]').toString('base64url'),
    Buffer.from('{}').toString('base64url'),
  ])('rejects tampered cursor %s', (value) => {
    expect(() => decodeCursor(value)).toThrow(AppError);
  });
});
