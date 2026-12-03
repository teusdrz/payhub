import { z } from 'zod';
import {
  GatewayError,
  type ChargeSnapshot,
  type CreateChargeInput,
  type PaymentGateway,
  type RefundChargeInput,
  type RefundSnapshot,
} from '../../modules/payments/domain/payment-gateway.js';
import { centsToDecimalString, decimalToCents } from '../../shared/money.js';
import type { PagsmileEnvelope, PagsmileHttpClient } from './pagsmile-http-client.js';
import { mapPagsmileStatus } from './pagsmile-status.js';

const optionalText = z
  .union([z.string(), z.number()])
  .nullish()
  .transform((value) =>
    value === null || value === undefined || value === '' ? null : String(value),
  );

const payResponseSchema = z.looseObject({
  trade_no: optionalText,
  trade_status: optionalText,
  qr_code: optionalText,
  qr_code_url: optionalText,
  pay_url: optionalText,
  web_url: optionalText,
  barcode: optionalText,
  bank_code: optionalText,
});

const queryResponseSchema = z.looseObject({
  trade_no: optionalText,
  trade_status: optionalText,
  order_amount: optionalText,
  refuse_detail: optionalText,
});

const refundResponseSchema = z.looseObject({
  refund_status: optionalText,
});

function parse<T extends z.ZodType>(schema: T, envelope: PagsmileEnvelope): z.output<T> {
  const result = schema.safeParse(envelope);
  if (!result.success) {
    throw new GatewayError(
      'UNCERTAIN',
      'Payment provider returned an unexpected payload',
      envelope.code,
    );
  }
  return result.data;
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

export class PagsmileGateway implements PaymentGateway {
  readonly provider = 'PAGSMILE';

  constructor(
    private readonly client: PagsmileHttpClient,
    private readonly notifyUrl: string,
  ) {}

  async createCharge(input: CreateChargeInput): Promise<ChargeSnapshot> {
    try {
      const envelope = await this.client.post('/trade/pay', this.toPayRequest(input), {
        retryOn: ['UNAVAILABLE', 'UNCERTAIN'],
      });
      const body = parse(payResponseSchema, envelope);
      return {
        transactionId: body.trade_no,
        status: body.trade_status ? mapPagsmileStatus(body.trade_status) : 'PROCESSING',
        rawStatus: body.trade_status,
        amount: input.amount,
        instructions: {
          pixQrCode: body.qr_code,
          pixQrCodeUrl: body.qr_code_url,
          boletoBarcode: body.barcode,
          boletoDigitableLine: body.bank_code,
          checkoutUrl: body.pay_url ?? body.web_url,
        },
      };
    } catch (error) {
      if (error instanceof GatewayError && error.kind === 'DUPLICATE') {
        return this.getCharge(input.reference);
      }
      throw error;
    }
  }

  async getCharge(reference: string): Promise<ChargeSnapshot> {
    const envelope = await this.client.post(
      '/trade/query',
      { out_trade_no: reference },
      { retryOn: ['UNAVAILABLE', 'UNCERTAIN'] },
    );
    const body = parse(queryResponseSchema, envelope);
    return {
      transactionId: body.trade_no,
      status: mapPagsmileStatus(body.trade_status),
      rawStatus: body.trade_status,
      amount: body.order_amount ? decimalToCents(body.order_amount) : null,
      failureReason: body.refuse_detail,
    };
  }

  async refundCharge(input: RefundChargeInput): Promise<RefundSnapshot> {
    const envelope = await this.client.post(
      '/trade/refund',
      {
        ...(input.transactionId
          ? { trade_no: input.transactionId }
          : { out_trade_no: input.paymentReference }),
        out_request_no: input.refundReference,
        refund_currency: input.currency,
        refund_amount: centsToDecimalString(input.amount),
        ...(input.reason ? { refund_reason: input.reason } : {}),
      },
      { retryOn: ['UNAVAILABLE'] },
    );
    const body = parse(refundResponseSchema, envelope);
    const status = mapPagsmileStatus(body.refund_status);
    return {
      status: status === 'REFUNDED' ? 'SUCCEEDED' : 'PROCESSING',
      rawStatus: body.refund_status,
    };
  }

  private toPayRequest(input: CreateChargeInput): Record<string, unknown> {
    const customer = {
      name: input.customer.name,
      identify: { type: input.customer.document.type, number: input.customer.document.number },
      ...(input.customer.email ? { email: input.customer.email } : {}),
      ...(input.customer.phone ? { phone: input.customer.phone } : {}),
    };

    const request: Record<string, unknown> = {
      out_trade_no: input.reference,
      method: input.method === 'PIX' ? 'PIX' : 'Boleto',
      order_amount: centsToDecimalString(input.amount),
      order_currency: input.currency,
      subject: truncate(input.description, 128),
      content: truncate(input.description, 255),
      notify_url: this.notifyUrl,
      buyer_id: input.customer.id,
      customer,
    };

    if (input.method === 'BOLETO') {
      request.region = 'BRA';
      if (input.billingAddress) request.address = { zip_code: input.billingAddress.zipCode };
    }

    return request;
  }
}
