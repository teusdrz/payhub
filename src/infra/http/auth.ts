import type { FastifyRequest } from 'fastify';
import type { MerchantRow } from '../database/schema.js';
import type { MerchantService } from '../../modules/merchants/merchant.service.js';
import { constantTimeEqual } from '../../shared/crypto.js';
import { AppError } from '../../shared/errors.js';

declare module 'fastify' {
  interface FastifyRequest {
    merchant: MerchantRow | null;
    rawBody: Buffer | null;
  }
}

function headerValue(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

export function merchantAuthentication(merchants: MerchantService) {
  return async (request: FastifyRequest): Promise<void> => {
    const apiKey = headerValue(request, 'x-api-key');
    if (!apiKey) throw AppError.unauthorized('X-API-Key header is required');

    const merchant = await merchants.authenticate(apiKey);
    if (!merchant) throw AppError.unauthorized('Invalid API key');

    request.merchant = merchant;
    request.log = request.log.child({ merchantId: merchant.id });
  };
}

export function adminAuthentication(adminToken: string) {
  return async (request: FastifyRequest): Promise<void> => {
    const token = headerValue(request, 'x-admin-token');
    if (!token || !constantTimeEqual(token, adminToken)) {
      throw AppError.unauthorized('Invalid admin token');
    }
  };
}

export function currentMerchant(request: FastifyRequest): MerchantRow {
  if (!request.merchant) throw AppError.unauthorized();
  return request.merchant;
}
