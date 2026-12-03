export const PAYMENT_METHODS = ['PIX', 'BOLETO'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const PAYMENT_STATUSES = [
  'PENDING',
  'PROCESSING',
  'PAID',
  'FAILED',
  'CANCELED',
  'EXPIRED',
  'PARTIALLY_REFUNDED',
  'REFUNDED',
  'DISPUTED',
  'CHARGED_BACK',
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

const TRANSITIONS: Record<PaymentStatus, readonly PaymentStatus[]> = {
  PENDING: ['PROCESSING', 'PAID', 'FAILED', 'CANCELED', 'EXPIRED'],
  PROCESSING: ['PAID', 'FAILED', 'CANCELED', 'EXPIRED'],
  PAID: ['PARTIALLY_REFUNDED', 'REFUNDED', 'DISPUTED', 'CHARGED_BACK'],
  PARTIALLY_REFUNDED: ['PARTIALLY_REFUNDED', 'REFUNDED', 'DISPUTED', 'CHARGED_BACK'],
  DISPUTED: ['PAID', 'CHARGED_BACK'],
  CHARGED_BACK: ['PAID'],
  EXPIRED: ['PAID'],
  FAILED: [],
  CANCELED: [],
  REFUNDED: [],
};

export function canTransition(from: PaymentStatus, to: PaymentStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export const AWAITING_PAYMENT_STATUSES: readonly PaymentStatus[] = ['PENDING', 'PROCESSING'];
export const REFUNDABLE_STATUSES: readonly PaymentStatus[] = ['PAID', 'PARTIALLY_REFUNDED'];

export function isAwaitingPayment(status: PaymentStatus): boolean {
  return AWAITING_PAYMENT_STATUSES.includes(status);
}

export function isRefundable(status: PaymentStatus): boolean {
  return REFUNDABLE_STATUSES.includes(status);
}

export function statusAfterRefund(amount: number, refundedAmount: number): PaymentStatus {
  return refundedAmount >= amount ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
}

export const PAYMENT_LIMITS = {
  PIX: { min: 10, max: 5_000_000 },
  BOLETO: { min: 2_000, max: 5_000_000 },
} as const satisfies Record<PaymentMethod, { min: number; max: number }>;
