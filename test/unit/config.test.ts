import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/config.js';

const base = {
  PUBLIC_BASE_URL: 'https://api.example.com/',
  DATABASE_URL: 'postgres://localhost/db',
  ADMIN_TOKEN: 'a'.repeat(32),
  PAGSMILE_APP_ID: 'app',
  PAGSMILE_SECURITY_KEY: 'key',
};

describe('config', () => {
  it('applies defaults and derives the notification url', () => {
    const config = loadConfig(base);
    expect(config.server.port).toBe(3000);
    expect(config.pagsmile.baseUrl).toBe('https://gateway-test.pagsmile.com');
    expect(config.pagsmile.notifyUrl).toBe('https://api.example.com/v1/webhooks/pagsmile');
    expect(config.pagsmile.webhookSecret).toBe('key');
    expect(config.reconciler.enabled).toBe(true);
  });

  it('treats empty values as unset', () => {
    const config = loadConfig({ ...base, PAGSMILE_WEBHOOK_SECRET: '', PORT: ' ' });
    expect(config.pagsmile.webhookSecret).toBe('key');
    expect(config.server.port).toBe(3000);
  });

  it('parses booleans and numbers', () => {
    const config = loadConfig({
      ...base,
      RECONCILER_ENABLED: 'false',
      TRUST_PROXY: 'true',
      PORT: '8080',
    });
    expect(config.reconciler.enabled).toBe(false);
    expect(config.server.trustProxy).toBe(true);
    expect(config.server.port).toBe(8080);
  });

  it('fails fast with a readable message', () => {
    expect(() => loadConfig({ ...base, ADMIN_TOKEN: 'short', PAGSMILE_APP_ID: undefined })).toThrow(
      /ADMIN_TOKEN[\s\S]*PAGSMILE_APP_ID/,
    );
  });
});
