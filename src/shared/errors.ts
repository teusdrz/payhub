export interface ErrorDetail {
  path: string;
  message: string;
}

export class AppError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: ErrorDetail[],
  ) {
    super(message);
    this.name = 'AppError';
  }

  static badRequest(code: string, message: string, details?: ErrorDetail[]): AppError {
    return new AppError(400, code, message, details);
  }

  static unauthorized(message = 'Missing or invalid credentials', code = 'UNAUTHORIZED'): AppError {
    return new AppError(401, code, message);
  }

  static notFound(resource: string): AppError {
    return new AppError(404, 'RESOURCE_NOT_FOUND', `${resource} not found`);
  }

  static conflict(code: string, message: string): AppError {
    return new AppError(409, code, message);
  }

  static unprocessable(code: string, message: string, details?: ErrorDetail[]): AppError {
    return new AppError(422, code, message, details);
  }

  static badGateway(code: string, message: string): AppError {
    return new AppError(502, code, message);
  }

  static serviceUnavailable(code: string, message: string): AppError {
    return new AppError(503, code, message);
  }
}
