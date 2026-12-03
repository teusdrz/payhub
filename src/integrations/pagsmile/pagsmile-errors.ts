import { GatewayError } from '../../modules/payments/domain/payment-gateway.js';

export interface PagsmileErrorBody {
  code: string;
  msg?: string | undefined;
  sub_code?: string | undefined;
  sub_msg?: string | undefined;
}

const SUCCESS_CODE = '10000';

const CONFIGURATION_SUB_CODES = new Set([
  'missing-signature-config',
  'merchant-status-abnormal',
  'app-status-abnormal',
  'app-not-match',
  'invalid-signature',
]);

const TRANSIENT_SUB_CODES = new Set(['bank-side-busy']);

const NOT_FOUND_PATTERN = /not[\s_-]?(exist|found)|no[\s_-]?such/i;

export function isPagsmileSuccess(code: string): boolean {
  return code === SUCCESS_CODE;
}

export function classifyPagsmileError(body: PagsmileErrorBody): GatewayError {
  const code = body.code;
  const subCode = body.sub_code?.trim() || null;
  const message = body.sub_msg?.trim() || body.msg?.trim() || 'Payment provider returned an error';
  const create = (kind: GatewayError['kind']) => new GatewayError(kind, message, code, subCode);

  if (code === '20000') return create('UNAVAILABLE');
  if (code === '30000' || code === '40005') return create('CONFIGURATION');

  if (subCode === 'duplicate-out_trade_no') return create('DUPLICATE');
  if (subCode && CONFIGURATION_SUB_CODES.has(subCode)) return create('CONFIGURATION');
  if (subCode && TRANSIENT_SUB_CODES.has(subCode)) return create('UNAVAILABLE');
  if (NOT_FOUND_PATTERN.test(`${subCode ?? ''} ${message}`)) return create('NOT_FOUND');

  return create('REJECTED');
}
