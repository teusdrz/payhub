import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  hasZodFastifySchemaValidationErrors,
  isResponseSerializationError,
} from 'fastify-type-provider-zod';
import { AppError, type ErrorDetail } from '../../shared/errors.js';
import { buildProblem, PROBLEM_CONTENT_TYPE } from './problem.js';

const FASTIFY_CODES: Record<string, string> = {
  FST_ERR_CTP_INVALID_JSON_BODY: 'MALFORMED_JSON',
  FST_ERR_CTP_EMPTY_JSON_BODY: 'MALFORMED_JSON',
  FST_ERR_CTP_BODY_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  FST_ERR_CTP_INVALID_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',
  FST_ERR_CTP_INVALID_CONTENT_LENGTH: 'INVALID_CONTENT_LENGTH',
};

function sendProblem(
  request: FastifyRequest,
  reply: FastifyReply,
  status: number,
  code: string,
  detail: string,
  errors?: ErrorDetail[],
) {
  return reply
    .status(status)
    .type(PROBLEM_CONTENT_TYPE)
    .send(
      buildProblem({
        status,
        code,
        detail,
        errors,
        instance: request.url.split('?')[0] ?? request.url,
        requestId: request.id,
      }),
    );
}

export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (hasZodFastifySchemaValidationErrors(error)) {
      const details = error.validation.map((issue) => ({
        path: [error.validationContext, ...issue.instancePath.split('/').filter(Boolean)]
          .filter(Boolean)
          .join('.'),
        message: issue.message ?? 'Invalid value',
      }));
      return sendProblem(
        request,
        reply,
        400,
        'VALIDATION_ERROR',
        'Request validation failed',
        details,
      );
    }

    if (error instanceof AppError) {
      if (error.statusCode >= 500) request.log.error({ err: error }, error.message);
      return sendProblem(
        request,
        reply,
        error.statusCode,
        error.code,
        error.message,
        error.details,
      );
    }

    if (isResponseSerializationError(error)) {
      request.log.error(
        { err: error, issues: error.cause.issues },
        'Response serialization failed',
      );
      return sendProblem(request, reply, 500, 'INTERNAL_ERROR', 'An unexpected error occurred');
    }

    const status = error.statusCode ?? 500;
    if (status === 429) {
      return sendProblem(request, reply, 429, 'RATE_LIMITED', 'Too many requests, retry later');
    }
    if (status >= 400 && status < 500) {
      const code = FASTIFY_CODES[error.code] ?? 'BAD_REQUEST';
      return sendProblem(request, reply, status, code, error.message);
    }

    request.log.error({ err: error }, 'Unhandled error');
    return sendProblem(request, reply, 500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  });

  app.setNotFoundHandler((request, reply) =>
    sendProblem(
      request,
      reply,
      404,
      'ROUTE_NOT_FOUND',
      `Route ${request.method} ${request.url} not found`,
    ),
  );
}
