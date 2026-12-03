import { describe, expect, it } from 'vitest';
import {
  canTransition,
  isRefundable,
  PAYMENT_STATUSES,
  statusAfterRefund,
} from '../../src/modules/payments/domain/payment.js';
import { canTransitionRefund } from '../../src/modules/payments/domain/refund.js';

describe('payment state machine', () => {
  it.each([
    ['PENDING', 'PROCESSING'],
    ['PENDING', 'FAILED'],
    ['PROCESSING', 'PAID'],
    ['PROCESSING', 'EXPIRED'],
    ['PAID', 'PARTIALLY_REFUNDED'],
    ['PARTIALLY_REFUNDED', 'REFUNDED'],
    ['PAID', 'DISPUTED'],
    ['DISPUTED', 'CHARGED_BACK'],
    ['CHARGED_BACK', 'PAID'],
    ['EXPIRED', 'PAID'],
  ] as const)('allows %s -> %s', (from, to) => {
    expect(canTransition(from, to)).toBe(true);
  });

  it.each([
    ['PAID', 'PROCESSING'],
    ['PAID', 'FAILED'],
    ['FAILED', 'PAID'],
    ['REFUNDED', 'PAID'],
    ['CANCELED', 'PROCESSING'],
    ['PROCESSING', 'REFUNDED'],
  ] as const)('rejects %s -> %s', (from, to) => {
    expect(canTransition(from, to)).toBe(false);
  });

  it('never transitions out of terminal statuses', () => {
    for (const to of PAYMENT_STATUSES) {
      expect(canTransition('FAILED', to)).toBe(false);
      expect(canTransition('REFUNDED', to)).toBe(false);
      expect(canTransition('CANCELED', to)).toBe(false);
    }
  });

  it('computes status after refunds', () => {
    expect(statusAfterRefund(1000, 400)).toBe('PARTIALLY_REFUNDED');
    expect(statusAfterRefund(1000, 1000)).toBe('REFUNDED');
  });

  it('only allows refunds of settled payments', () => {
    expect(isRefundable('PAID')).toBe(true);
    expect(isRefundable('PARTIALLY_REFUNDED')).toBe(true);
    expect(isRefundable('PROCESSING')).toBe(false);
    expect(isRefundable('REFUNDED')).toBe(false);
  });
});

describe('refund state machine', () => {
  it('moves forward only', () => {
    expect(canTransitionRefund('PENDING', 'PROCESSING')).toBe(true);
    expect(canTransitionRefund('PROCESSING', 'SUCCEEDED')).toBe(true);
    expect(canTransitionRefund('SUCCEEDED', 'FAILED')).toBe(false);
    expect(canTransitionRefund('FAILED', 'SUCCEEDED')).toBe(false);
  });
});
