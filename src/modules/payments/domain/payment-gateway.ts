import type { TaxDocument } from '../../../shared/documents.js';
import type { PaymentMethod } from './payment.js';

export type GatewayChargeStatus =
  | 'PROCESSING'
  | 'PAID'
  | 'FAILED'
  | 'CANCELED'
  | 'EXPIRED'
  | 'DISPUTED'
  | 'CHARGED_BACK'
  | 'CHARGEBACK_REVERSED'
  | 'REFUND_PROCESSING'
  | 'REFUNDED'
  | 'REFUND_FAILED'
  | 'UNKNOWN';

export interface ChargeInstructions {
  pixQrCode?: string | null;
  pixQrCodeUrl?: string | null;
  boletoBarcode?: string | null;
  boletoDigitableLine?: string | null;
  checkoutUrl?: string | null;
}

export interface CreateChargeInput {
  reference: string;
  method: PaymentMethod;
  amount: number;
  currency: 'BRL';
  description: string;
  customer: {
    id: string;
    name: string;
    email?: string | null;
    phone?: string | null;
    document: TaxDocument;
  };
  billingAddress?: { zipCode: string };
}

export interface ChargeSnapshot {
  transactionId: string | null;
  status: GatewayChargeStatus;
  rawStatus: string | null;
  amount?: number | null;
  failureReason?: string | null;
  instructions?: ChargeInstructions;
}

export interface RefundChargeInput {
  paymentReference: string;
  transactionId: string | null;
  refundReference: string;
  amount: number;
  currency: 'BRL';
  reason?: string | null;
}

export interface RefundSnapshot {
  status: 'PROCESSING' | 'SUCCEEDED';
  rawStatus: string | null;
}

export interface PaymentGateway {
  readonly provider: string;
  createCharge(input: CreateChargeInput): Promise<ChargeSnapshot>;
  getCharge(reference: string): Promise<ChargeSnapshot>;
  refundCharge(input: RefundChargeInput): Promise<RefundSnapshot>;
}

export type GatewayErrorKind =
  'REJECTED' | 'DUPLICATE' | 'NOT_FOUND' | 'CONFIGURATION' | 'UNAVAILABLE' | 'UNCERTAIN';

export class GatewayError extends Error {
  constructor(
    readonly kind: GatewayErrorKind,
    message: string,
    readonly providerCode: string | null = null,
    readonly providerSubCode: string | null = null,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'GatewayError';
  }

  get failureCode(): string {
    if (this.kind === 'CONFIGURATION') return 'GATEWAY_CONFIGURATION_ERROR';
    if (this.kind === 'UNAVAILABLE') return 'GATEWAY_UNAVAILABLE';
    return (
      [this.providerCode, this.providerSubCode].filter(Boolean).join(':') || 'GATEWAY_REJECTED'
    );
  }

  get publicMessage(): string {
    if (this.kind === 'CONFIGURATION')
      return 'Payment provider rejected the merchant configuration';
    if (this.kind === 'UNAVAILABLE') return 'Payment provider is temporarily unavailable';
    return this.message;
  }
}
