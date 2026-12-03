import type { GatewayChargeStatus } from '../../modules/payments/domain/payment-gateway.js';

const STATUS_MAP: Readonly<Record<string, GatewayChargeStatus>> = {
  PROCESSING: 'PROCESSING',
  RISK_CONTROLLING: 'PROCESSING',
  AUTHORIZED: 'PROCESSING',
  SUCCESS: 'PAID',
  CANCEL: 'CANCELED',
  EXPIRED: 'EXPIRED',
  REFUSED: 'FAILED',
  REFUSE_FAILED: 'FAILED',
  DISPUTE: 'DISPUTED',
  CHARGEBACK: 'CHARGED_BACK',
  CHARGEBACK_REVERSED: 'CHARGEBACK_REVERSED',
  REFUND_VERIFYING: 'REFUND_PROCESSING',
  REFUND_PROCESSING: 'REFUND_PROCESSING',
  REFUNDED: 'REFUNDED',
  REFUND_REFUSED: 'REFUND_FAILED',
  REFUND_REVOKE: 'REFUND_FAILED',
};

export function mapPagsmileStatus(raw: string | null | undefined): GatewayChargeStatus {
  if (!raw) return 'UNKNOWN';
  return STATUS_MAP[raw.trim().toUpperCase()] ?? 'UNKNOWN';
}
