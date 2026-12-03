import { timingSafeEqual } from 'node:crypto';
import { hmacSha256Hex } from '../../shared/crypto.js';

export type SignatureVerification =
  | { valid: true; timestamp: number }
  | { valid: false; reason: 'MISSING' | 'MALFORMED' | 'MISMATCH' | 'EXPIRED' };

interface ParsedSignature {
  timestamp: number;
  signatures: string[];
}

export function parseSignatureHeader(header: string): ParsedSignature | null {
  let timestamp: number | null = null;
  const signatures: string[] = [];

  for (const element of header.split(',')) {
    const separator = element.indexOf('=');
    if (separator <= 0) continue;
    const key = element.slice(0, separator).trim();
    const value = element.slice(separator + 1).trim();
    if (key === 't' && /^\d{1,13}$/.test(value)) timestamp = Number(value);
    if (key === 'v2' && /^[0-9a-f]{64}$/i.test(value)) signatures.push(value.toLowerCase());
  }

  return timestamp !== null && signatures.length > 0 ? { timestamp, signatures } : null;
}

export function verifyPagsmileSignature(params: {
  rawBody: Buffer;
  header: string | undefined;
  secret: string;
  toleranceSeconds: number;
  now: Date;
}): SignatureVerification {
  if (!params.header) return { valid: false, reason: 'MISSING' };

  const parsed = parseSignatureHeader(params.header);
  if (!parsed) return { valid: false, reason: 'MALFORMED' };

  const expected = Buffer.from(hmacSha256Hex(params.secret, params.rawBody), 'hex');
  const matches = parsed.signatures.some((signature) =>
    timingSafeEqual(Buffer.from(signature, 'hex'), expected),
  );
  if (!matches) return { valid: false, reason: 'MISMATCH' };

  const timestampSeconds =
    parsed.timestamp > 9_999_999_999 ? parsed.timestamp / 1000 : parsed.timestamp;
  const ageSeconds = Math.abs(params.now.getTime() / 1000 - timestampSeconds);
  if (ageSeconds > params.toleranceSeconds) return { valid: false, reason: 'EXPIRED' };

  return { valid: true, timestamp: Math.floor(timestampSeconds) };
}

export function signPagsmilePayload(
  rawBody: Buffer | string,
  secret: string,
  timestamp: number,
): string {
  return `t=${timestamp},v2=${hmacSha256Hex(secret, rawBody)}`;
}
