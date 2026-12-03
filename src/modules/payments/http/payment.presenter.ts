import type { z } from 'zod';
import type { PaymentEventRow, PaymentRow, RefundRow } from '../../../infra/database/schema.js';
import type { paymentEventSchema, paymentSchema, refundSchema } from './payment.schemas.js';

const iso = (date: Date) => date.toISOString();
const isoOrNull = (date: Date | null) => (date ? date.toISOString() : null);

export function presentPayment(row: PaymentRow): z.output<typeof paymentSchema> {
  return {
    id: row.id,
    status: row.status,
    method: row.method,
    amount: row.amount,
    refundedAmount: row.refundedAmount,
    currency: row.currency,
    description: row.description,
    externalReference: row.externalReference,
    metadata: row.metadata,
    customer: {
      name: row.customerName,
      email: row.customerEmail,
      documentType: row.customerDocumentType,
      document: row.customerDocumentMasked,
    },
    pix: row.method === 'PIX' ? { qrCode: row.pixQrCode, qrCodeUrl: row.pixQrCodeUrl } : null,
    boleto:
      row.method === 'BOLETO'
        ? { barcode: row.boletoBarcode, digitableLine: row.boletoDigitableLine }
        : null,
    checkoutUrl: row.checkoutUrl,
    failure:
      row.failureCode !== null
        ? { code: row.failureCode, message: row.failureMessage ?? 'Payment failed' }
        : null,
    gateway: {
      provider: row.gatewayProvider,
      reference: row.gatewayReference,
      transactionId: row.gatewayTransactionId,
      status: row.gatewayStatus,
    },
    paidAt: isoOrNull(row.paidAt),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

export function presentRefund(row: RefundRow): z.output<typeof refundSchema> {
  return {
    id: row.id,
    paymentId: row.paymentId,
    amount: row.amount,
    status: row.status,
    reason: row.reason,
    failure:
      row.failureCode !== null
        ? { code: row.failureCode, message: row.failureMessage ?? 'Refund failed' }
        : null,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    completedAt: isoOrNull(row.completedAt),
  };
}

export function presentPaymentEvent(row: PaymentEventRow): z.output<typeof paymentEventSchema> {
  return {
    id: row.id,
    type: row.type,
    fromStatus: row.fromStatus,
    toStatus: row.toStatus,
    source: row.source,
    data: row.data,
    createdAt: iso(row.createdAt),
  };
}
