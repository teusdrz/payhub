interface PostgresError {
  code?: string;
  constraint?: string;
  cause?: unknown;
}

function findPostgresError(error: unknown, depth = 0): PostgresError | null {
  if (!error || typeof error !== 'object' || depth > 3) return null;
  const candidate = error as PostgresError;
  if (typeof candidate.code === 'string' && /^[0-9A-Z]{5}$/.test(candidate.code)) return candidate;
  return findPostgresError(candidate.cause, depth + 1);
}

export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  const pgError = findPostgresError(error);
  if (pgError?.code !== '23505') return false;
  return constraint === undefined || pgError.constraint === constraint;
}
