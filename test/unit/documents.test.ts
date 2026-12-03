import { describe, expect, it } from 'vitest';
import {
  isValidCnpj,
  isValidCpf,
  maskTaxDocument,
  parseTaxDocument,
} from '../../src/shared/documents.js';

describe('tax documents', () => {
  it.each(['529.982.247-25', '52998224725', '111.444.777-35'])('accepts valid CPF %s', (cpf) => {
    expect(isValidCpf(cpf)).toBe(true);
  });

  it.each(['529.982.247-24', '111.111.111-11', '1234567890', 'abc.def.ghi-jk'])(
    'rejects invalid CPF %s',
    (cpf) => {
      expect(isValidCpf(cpf)).toBe(false);
    },
  );

  it('accepts numeric and alphanumeric CNPJ', () => {
    expect(isValidCnpj('11.222.333/0001-81')).toBe(true);
    expect(isValidCnpj('12.ABC.345/01DE-35')).toBe(true);
  });

  it('rejects invalid CNPJ', () => {
    expect(isValidCnpj('11.222.333/0001-82')).toBe(false);
    expect(isValidCnpj('00.000.000/0000-00')).toBe(false);
  });

  it('detects document type and normalizes punctuation', () => {
    expect(parseTaxDocument('529.982.247-25')).toEqual({ type: 'CPF', number: '52998224725' });
    expect(parseTaxDocument('11.222.333/0001-81')).toEqual({
      type: 'CNPJ',
      number: '11222333000181',
    });
    expect(parseTaxDocument('123')).toBeNull();
  });

  it('masks documents keeping only middle digits', () => {
    expect(maskTaxDocument({ type: 'CPF', number: '52998224725' })).toBe('***.982.247-**');
    expect(maskTaxDocument({ type: 'CNPJ', number: '11222333000181' })).toBe('**.222.333/0001-**');
  });
});
