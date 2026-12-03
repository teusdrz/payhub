export type DocumentType = 'CPF' | 'CNPJ';

export interface TaxDocument {
  type: DocumentType;
  number: string;
}

export function normalizeDocument(value: string): string {
  return value.toUpperCase().replace(/[\s./-]/g, '');
}

function hasRepeatedCharacters(value: string): boolean {
  return /^(.)\1+$/.test(value);
}

function checkDigit(values: number[], weights: number[]): number {
  const sum = weights.reduce((acc, weight, index) => acc + weight * (values[index] ?? 0), 0);
  const remainder = sum % 11;
  return remainder < 2 ? 0 : 11 - remainder;
}

export function isValidCpf(value: string): boolean {
  const cpf = normalizeDocument(value);
  if (!/^\d{11}$/.test(cpf) || hasRepeatedCharacters(cpf)) return false;
  const digits = [...cpf].map(Number);
  const first = checkDigit(digits, [10, 9, 8, 7, 6, 5, 4, 3, 2]);
  const second = checkDigit(digits, [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
  return first === digits[9] && second === digits[10];
}

export function isValidCnpj(value: string): boolean {
  const cnpj = normalizeDocument(value);
  if (!/^[0-9A-Z]{12}\d{2}$/.test(cnpj) || hasRepeatedCharacters(cnpj)) return false;
  const values = [...cnpj].map((char) => char.charCodeAt(0) - 48);
  const first = checkDigit(values, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  const second = checkDigit(values, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  return first === values[12] && second === values[13];
}

export function parseTaxDocument(value: string): TaxDocument | null {
  const number = normalizeDocument(value);
  if (isValidCpf(number)) return { type: 'CPF', number };
  if (isValidCnpj(number)) return { type: 'CNPJ', number };
  return null;
}

export function maskTaxDocument({ type, number }: TaxDocument): string {
  if (type === 'CPF') return `***.${number.slice(3, 6)}.${number.slice(6, 9)}-**`;
  return `**.${number.slice(2, 5)}.${number.slice(5, 8)}/${number.slice(8, 12)}-**`;
}
