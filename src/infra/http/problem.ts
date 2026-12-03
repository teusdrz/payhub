import { STATUS_CODES } from 'node:http';
import { z } from 'zod';
import type { ErrorDetail } from '../../shared/errors.js';

export const PROBLEM_CONTENT_TYPE = 'application/problem+json; charset=utf-8';

export const problemSchema = z
  .object({
    type: z.string(),
    title: z.string(),
    status: z.int(),
    code: z.string(),
    detail: z.string(),
    instance: z.string(),
    requestId: z.string(),
    errors: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
  })
  .meta({
    id: 'Problem',
    description: 'Error payload following RFC 9457 (Problem Details for HTTP APIs)',
    example: {
      type: 'about:blank',
      title: 'Bad Request',
      status: 400,
      code: 'VALIDATION_ERROR',
      detail: 'Request validation failed',
      instance: '/v1/payments',
      requestId: '2f1d7c1e-8a5b-4bf0-9a59-3f0c2c9f6a10',
      errors: [{ path: 'body.customer.document', message: 'Must be a valid CPF or CNPJ' }],
    },
  });

export type Problem = z.infer<typeof problemSchema>;

export function buildProblem(params: {
  status: number;
  code: string;
  detail: string;
  instance: string;
  requestId: string;
  errors?: ErrorDetail[] | undefined;
}): Problem {
  return {
    type: 'about:blank',
    title: STATUS_CODES[params.status] ?? 'Error',
    status: params.status,
    code: params.code,
    detail: params.detail,
    instance: params.instance,
    requestId: params.requestId,
    ...(params.errors?.length ? { errors: params.errors } : {}),
  };
}

const DESCRIPTIONS: Record<number, string> = {
  400: 'Invalid request (validation error, malformed JSON or invalid cursor)',
  401: 'Missing or invalid credentials',
  404: 'Resource not found',
  409: 'Request conflicts with the current resource state',
  413: 'Payload too large',
  415: 'Unsupported media type',
  422: 'Request is well-formed but violates a business rule',
  429: 'Rate limit exceeded',
  500: 'Unexpected server error',
  502: 'Payment provider returned an error',
  503: 'Dependency unavailable',
};

export function problemResponses<const T extends readonly number[]>(...statuses: T) {
  return Object.fromEntries(
    statuses.map((status) => [
      status,
      {
        description: DESCRIPTIONS[status] ?? STATUS_CODES[status] ?? 'Error',
        content: { 'application/problem+json': { schema: problemSchema } },
      },
    ]),
  ) as {
    [K in T[number]]: {
      description: string;
      content: { 'application/problem+json': { schema: typeof problemSchema } };
    };
  };
}
