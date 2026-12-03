import { pino, type Logger, type LoggerOptions } from 'pino';

export type { Logger };

const REDACTED_PATHS = [
  'req.headers.authorization',
  'req.headers["x-api-key"]',
  'req.headers["x-admin-token"]',
  'req.headers["pagsmile-signature"]',
  'req.headers.cookie',
];

export function createLogger(options: { level: string; pretty?: boolean }): Logger {
  const config: LoggerOptions = {
    level: options.level,
    base: { service: 'payhub-api' },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACTED_PATHS, censor: '[REDACTED]' },
    formatters: { level: (label) => ({ level: label }) },
  };

  if (options.pretty) {
    config.transport = { target: 'pino-pretty', options: { translateTime: 'SYS:standard' } };
  }

  return pino(config);
}
