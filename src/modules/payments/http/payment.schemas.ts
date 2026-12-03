import { z } from 'zod';
import { parseTaxDocument } from '../../../shared/documents.js';
import {
  PAYMENT_LIMITS,
  PAYMENT_METHODS,
  PAYMENT_STATUSES,
  type PaymentStatus,
} from '../domain/payment.js';
import { REFUND_STATUSES } from '../domain/refund.js';

const isoDateTime = z.iso.datetime({ offset: true });

export const idempotencyHeadersSchema = z.looseObject({
  'idempotency-key': z
    .string()
    .min(8)
    .max(128)
    .regex(/^[A-Za-z0-9._:-]+$/, 'Only letters, digits and . _ : - are allowed')
    .meta({
      description:
        'Unique key per operation. Retrying with the same key and payload returns the original result; reusing it with another payload returns 422.',
      example: 'order-1001-attempt-1',
    }),
});

export const paymentParamsSchema = z.object({
  paymentId: z.uuid().meta({ example: '0193a7c2-5d1e-7c3a-9b1f-2e4d6f8a0b1c' }),
});

const documentSchema = z
  .string()
  .min(11)
  .max(18)
  .transform((value, ctx) => {
    const document = parseTaxDocument(value);
    if (!document) {
      ctx.addIssue({ code: 'custom', message: 'Must be a valid CPF or CNPJ' });
      return z.NEVER;
    }
    return document;
  })
  .meta({ description: 'CPF or CNPJ, punctuation optional', example: '529.982.247-25' });

const customerFields = {
  name: z.string().trim().min(3).max(120).meta({ example: 'Maria Silva' }),
  email: z.email().max(120).meta({ example: 'maria@example.com' }),
  phone: z
    .string()
    .regex(/^\+?\d{10,14}$/, 'Phone must contain 10 to 14 digits')
    .meta({ example: '11987654321' }),
  externalId: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .meta({ description: 'Customer identifier in your system', example: 'customer-42' }),
  document: documentSchema,
};

const metadataSchema = z
  .record(z.string().regex(/^[A-Za-z0-9_.-]{1,40}$/), z.string().max(500))
  .refine((value) => Object.keys(value).length <= 20, 'metadata accepts at most 20 keys')
  .meta({ description: 'Up to 20 string key/value pairs', example: { orderId: '1001' } });

const commonPaymentFields = {
  description: z.string().trim().min(3).max(128).meta({ example: 'Pedido #1001 - Curso online' }),
  externalReference: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .meta({ description: 'Your own order identifier, filterable', example: 'order-1001' }),
  metadata: metadataSchema,
};

const amountSchema = (limits: { min: number; max: number }) =>
  z
    .int()
    .min(limits.min)
    .max(limits.max)
    .meta({ description: `Amount in cents (min ${limits.min}, max ${limits.max})`, example: 4990 });

const pixPaymentSchema = z
  .strictObject({
    method: z.literal('PIX'),
    amount: amountSchema(PAYMENT_LIMITS.PIX),
    description: commonPaymentFields.description,
    externalReference: commonPaymentFields.externalReference.optional(),
    metadata: commonPaymentFields.metadata.optional(),
    customer: z.strictObject({
      name: customerFields.name,
      email: customerFields.email.optional(),
      phone: customerFields.phone.optional(),
      externalId: customerFields.externalId.optional(),
      document: customerFields.document,
    }),
  })
  .meta({
    id: 'CreatePixPayment',
    example: {
      method: 'PIX',
      amount: 4990,
      description: 'Pedido #1001 - Curso online',
      externalReference: 'order-1001',
      metadata: { orderId: '1001' },
      customer: { name: 'Maria Silva', email: 'maria@example.com', document: '529.982.247-25' },
    },
  });

const boletoPaymentSchema = z
  .strictObject({
    method: z.literal('BOLETO'),
    amount: amountSchema(PAYMENT_LIMITS.BOLETO),
    description: commonPaymentFields.description,
    externalReference: commonPaymentFields.externalReference.optional(),
    metadata: commonPaymentFields.metadata.optional(),
    customer: z.strictObject({
      name: customerFields.name,
      email: customerFields.email,
      phone: customerFields.phone.optional(),
      externalId: customerFields.externalId.optional(),
      document: customerFields.document,
    }),
    billingAddress: z.strictObject({
      zipCode: z
        .string()
        .regex(/^\d{5}-?\d{3}$/, 'zipCode must be a valid CEP')
        .transform((value) => value.replace('-', ''))
        .meta({ example: '01310-100' }),
    }),
  })
  .meta({
    id: 'CreateBoletoPayment',
    example: {
      method: 'BOLETO',
      amount: 15000,
      description: 'Assinatura anual',
      externalReference: 'order-1002',
      customer: { name: 'Maria Silva', email: 'maria@example.com', document: '52998224725' },
      billingAddress: { zipCode: '01310-100' },
    },
  });

export const createPaymentBodySchema = z.discriminatedUnion('method', [
  pixPaymentSchema,
  boletoPaymentSchema,
]);

export const listPaymentsQuerySchema = z.object({
  status: z
    .string()
    .max(200)
    .optional()
    .transform((value, ctx) => {
      if (!value) return undefined;
      const statuses = value.split(',').map((item) => item.trim().toUpperCase());
      const invalid = statuses.filter((item) => !PAYMENT_STATUSES.includes(item as PaymentStatus));
      if (invalid.length > 0) {
        ctx.addIssue({ code: 'custom', message: `Unknown status: ${invalid.join(', ')}` });
        return z.NEVER;
      }
      return statuses as PaymentStatus[];
    })
    .meta({ description: 'Comma-separated list of statuses', example: 'PAID,REFUNDED' }),
  method: z.enum(PAYMENT_METHODS).optional(),
  externalReference: z.string().max(64).optional(),
  createdFrom: isoDateTime
    .transform((value) => new Date(value))
    .optional()
    .meta({ example: '2026-12-01T00:00:00Z' }),
  createdTo: isoDateTime
    .transform((value) => new Date(value))
    .optional()
    .meta({ example: '2026-12-31T23:59:59Z' }),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().max(200).optional().meta({ description: 'Value of pagination.nextCursor' }),
});

export const paymentSchema = z
  .object({
    id: z.uuid(),
    status: z.enum(PAYMENT_STATUSES),
    method: z.enum(PAYMENT_METHODS),
    amount: z.int(),
    refundedAmount: z.int(),
    currency: z.string(),
    description: z.string(),
    externalReference: z.string().nullable(),
    metadata: z.record(z.string(), z.string()),
    customer: z.object({
      name: z.string(),
      email: z.string().nullable(),
      documentType: z.enum(['CPF', 'CNPJ']),
      document: z.string().meta({ description: 'Masked document' }),
    }),
    pix: z.object({ qrCode: z.string().nullable(), qrCodeUrl: z.string().nullable() }).nullable(),
    boleto: z
      .object({ barcode: z.string().nullable(), digitableLine: z.string().nullable() })
      .nullable(),
    checkoutUrl: z.string().nullable(),
    failure: z.object({ code: z.string(), message: z.string() }).nullable(),
    gateway: z.object({
      provider: z.string(),
      reference: z.string(),
      transactionId: z.string().nullable(),
      status: z.string().nullable(),
    }),
    paidAt: isoDateTime.nullable(),
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
  })
  .meta({
    id: 'Payment',
    example: {
      id: '0193a7c2-5d1e-7c3a-9b1f-2e4d6f8a0b1c',
      status: 'PROCESSING',
      method: 'PIX',
      amount: 4990,
      refundedAmount: 0,
      currency: 'BRL',
      description: 'Pedido #1001 - Curso online',
      externalReference: 'order-1001',
      metadata: { orderId: '1001' },
      customer: {
        name: 'Maria Silva',
        email: 'maria@example.com',
        documentType: 'CPF',
        document: '***.982.247-**',
      },
      pix: {
        qrCode: '00020101021226850014br.gov.bcb.pix...6304ABCD',
        qrCodeUrl: 'https://gateway-test.pagsmile.com/qrcode/abc.png',
      },
      boleto: null,
      checkoutUrl: 'https://checkout-test.pagsmile.com/pay/abc',
      failure: null,
      gateway: {
        provider: 'PAGSMILE',
        reference: '0193a7c25d1e7c3a9b1f2e4d6f8a0b1c',
        transactionId: '2026120312345678901',
        status: 'PROCESSING',
      },
      paidAt: null,
      createdAt: '2026-12-03T18:00:00.000Z',
      updatedAt: '2026-12-03T18:00:01.000Z',
    },
  });

export const paymentPageSchema = z
  .object({
    data: z.array(paymentSchema),
    pagination: z.object({
      limit: z.int(),
      hasMore: z.boolean(),
      nextCursor: z.string().nullable(),
    }),
  })
  .meta({ id: 'PaymentPage' });

export const paymentEventSchema = z
  .object({
    id: z.uuid(),
    type: z.string().meta({ example: 'payment.status_changed' }),
    fromStatus: z.enum(PAYMENT_STATUSES).nullable(),
    toStatus: z.enum(PAYMENT_STATUSES).nullable(),
    source: z.enum(['API', 'WEBHOOK', 'RECONCILER']),
    data: z.record(z.string(), z.unknown()),
    createdAt: isoDateTime,
  })
  .meta({ id: 'PaymentEvent' });

export const paymentEventListSchema = z.object({ data: z.array(paymentEventSchema) });

export const createRefundBodySchema = z
  .strictObject({
    amount: z.int().min(1).max(PAYMENT_LIMITS.PIX.max).optional().meta({
      description: 'Amount in cents. Omit to refund the remaining balance',
      example: 1000,
    }),
    reason: z.string().trim().min(3).max(255).optional().meta({ example: 'Customer request' }),
  })
  .meta({ id: 'CreateRefund' });

export const refundSchema = z
  .object({
    id: z.uuid(),
    paymentId: z.uuid(),
    amount: z.int(),
    status: z.enum(REFUND_STATUSES),
    reason: z.string().nullable(),
    failure: z.object({ code: z.string(), message: z.string() }).nullable(),
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
    completedAt: isoDateTime.nullable(),
  })
  .meta({
    id: 'Refund',
    example: {
      id: '0193a7d0-1111-7c3a-9b1f-2e4d6f8a0b1c',
      paymentId: '0193a7c2-5d1e-7c3a-9b1f-2e4d6f8a0b1c',
      amount: 1000,
      status: 'PROCESSING',
      reason: 'Customer request',
      failure: null,
      createdAt: '2026-12-03T19:00:00.000Z',
      updatedAt: '2026-12-03T19:00:01.000Z',
      completedAt: null,
    },
  });

export const refundListSchema = z.object({ data: z.array(refundSchema) });
