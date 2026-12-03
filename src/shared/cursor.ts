import { AppError } from './errors.js';

export interface Cursor {
  createdAt: Date;
  id: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function encodeCursor(cursor: Cursor): string {
  const payload = JSON.stringify([cursor.createdAt.toISOString(), cursor.id]);
  return Buffer.from(payload).toString('base64url');
}

function parseCursor(value: string): Cursor | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) return null;
  const [createdAt, id] = parsed as [unknown, unknown];
  if (typeof createdAt !== 'string' || typeof id !== 'string' || !UUID_PATTERN.test(id)) {
    return null;
  }
  const date = new Date(createdAt);
  return Number.isNaN(date.getTime()) ? null : { createdAt: date, id };
}

export function decodeCursor(value: string): Cursor {
  const cursor = parseCursor(value);
  if (!cursor) throw AppError.badRequest('INVALID_CURSOR', 'The pagination cursor is invalid');
  return cursor;
}
