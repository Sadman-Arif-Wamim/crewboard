import { describe, expect, it } from 'vitest';
import { parseConfig } from './config.ts';

const databaseUrl = 'postgres://example-user:example-password@db.example.com:5432/crewboard';

/** The variables without a default: the database and where passkeys are used. */
const required = {
  CREWBOARD_DATABASE_URL: databaseUrl,
  CREWBOARD_WEBAUTHN_RP_ID: 'localhost',
  CREWBOARD_ALLOWED_ORIGINS: 'http://localhost:5173',
};

const localWebAuthn = {
  rpId: 'localhost',
  rpName: 'crewboard',
  allowedOrigins: ['http://localhost:5173'],
};

describe('parseConfig', () => {
  it('applies defaults when only the required variables are set', () => {
    expect(parseConfig(required)).toEqual({
      ok: true,
      value: {
        host: '127.0.0.1',
        port: 8080,
        logLevel: 'info',
        shutdownTimeoutMs: 10_000,
        requestTimeoutMs: 10_000,
        databaseStartupTimeoutMs: 30_000,
        databaseUrl,
        webAuthn: localWebAuthn,
      },
    });
  });

  it('reads every variable, converting numbers', () => {
    const config = parseConfig({
      CREWBOARD_HOST: '0.0.0.0',
      CREWBOARD_PORT: '3000',
      CREWBOARD_LOG_LEVEL: 'debug',
      CREWBOARD_SHUTDOWN_TIMEOUT_MS: '2500',
      CREWBOARD_REQUEST_TIMEOUT_MS: '4000',
      CREWBOARD_DATABASE_STARTUP_TIMEOUT_MS: '45000',
      CREWBOARD_DATABASE_URL: 'postgresql://db.example.com/crewboard',
      CREWBOARD_WEBAUTHN_RP_ID: 'crewboard.example.com',
      CREWBOARD_WEBAUTHN_RP_NAME: 'Example crewboard',
      CREWBOARD_ALLOWED_ORIGINS:
        'https://crewboard.example.com, https://app.crewboard.example.com:8443',
      UNRELATED: 'ignored',
    });
    expect(config).toEqual({
      ok: true,
      value: {
        host: '0.0.0.0',
        port: 3000,
        logLevel: 'debug',
        shutdownTimeoutMs: 2500,
        requestTimeoutMs: 4000,
        databaseStartupTimeoutMs: 45_000,
        databaseUrl: 'postgresql://db.example.com/crewboard',
        webAuthn: {
          rpId: 'crewboard.example.com',
          rpName: 'Example crewboard',
          allowedOrigins: [
            'https://crewboard.example.com',
            'https://app.crewboard.example.com:8443',
          ],
        },
      },
    });
  });

  it('rejects missing required variables, naming each one', () => {
    const config = parseConfig({});
    expect(config.ok ? [] : config.error.issues.map((issue) => issue.variable)).toEqual([
      'CREWBOARD_DATABASE_URL',
      'CREWBOARD_WEBAUTHN_RP_ID',
      'CREWBOARD_ALLOWED_ORIGINS',
    ]);
  });

  it('reports every invalid variable at once, by name', () => {
    const config = parseConfig({
      CREWBOARD_PORT: '70000',
      CREWBOARD_LOG_LEVEL: 'loud',
      CREWBOARD_SHUTDOWN_TIMEOUT_MS: '-1',
      CREWBOARD_REQUEST_TIMEOUT_MS: '1.5',
      CREWBOARD_DATABASE_STARTUP_TIMEOUT_MS: '0',
      CREWBOARD_DATABASE_URL: 'https://db.example.com',
      CREWBOARD_WEBAUTHN_RP_ID: 'localhost',
      CREWBOARD_ALLOWED_ORIGINS: 'http://localhost:5173',
    });
    expect(config.ok).toBe(false);
    expect(config.ok ? [] : config.error.issues.map((issue) => issue.variable).sort()).toEqual([
      'CREWBOARD_DATABASE_STARTUP_TIMEOUT_MS',
      'CREWBOARD_DATABASE_URL',
      'CREWBOARD_LOG_LEVEL',
      'CREWBOARD_PORT',
      'CREWBOARD_REQUEST_TIMEOUT_MS',
      'CREWBOARD_SHUTDOWN_TIMEOUT_MS',
    ]);
  });

  it('never includes a variable value in its messages', () => {
    const config = parseConfig({
      ...required,
      CREWBOARD_DATABASE_URL: 'mysql://user:example-password@db',
    });
    expect(config.ok ? '' : config.error.message).not.toContain('example-password');
    expect(config.ok ? '' : config.error.message).toContain('CREWBOARD_DATABASE_URL');
  });

  it('accepts port 0, which lets the operating system pick a free port', () => {
    const config = parseConfig({ ...required, CREWBOARD_PORT: '0' });
    expect(config.ok ? config.value.port : undefined).toBe(0);
  });

  it('rejects a negative port', () => {
    expect(parseConfig({ ...required, CREWBOARD_PORT: '-1' }).ok).toBe(false);
  });

  it('rejects a port that is not a whole number', () => {
    const config = parseConfig({ ...required, CREWBOARD_PORT: '80.5' });
    expect(config.ok).toBe(false);
  });

  describe('where passkeys are used', () => {
    it.each([
      ['a URL', 'https://crewboard.example.com'],
      ['a domain with a port', 'localhost:8080'],
      ['an uppercase domain', 'Crewboard.Example.com'],
      ['an IPv4 address', '127.0.0.1'],
      ['empty', ''],
    ])('refuses a relying-party ID that is %s', (_case, rpId) => {
      const config = parseConfig({ ...required, CREWBOARD_WEBAUTHN_RP_ID: rpId });
      expect(config.ok ? [] : config.error.issues.map((issue) => issue.variable)).toEqual([
        'CREWBOARD_WEBAUTHN_RP_ID',
      ]);
    });

    it.each([
      ['not a URL', 'just-a-name', 'origin 1 is not a URL.'],
      [
        'more than an origin',
        'http://localhost:5173/',
        'origin 1 must be an origin only: scheme, host and port, with no path or trailing slash.',
      ],
      [
        'plain http away from localhost',
        'http://crewboard.localhost',
        'origin 1 must use https, or http on localhost.',
      ],
      [
        'on another domain',
        'https://example.org',
        'origin 1 must be on the CREWBOARD_WEBAUTHN_RP_ID domain or one of its subdomains.',
      ],
      [
        'on a domain that only ends with the same letters',
        'https://notlocalhost',
        'origin 1 must be on the CREWBOARD_WEBAUTHN_RP_ID domain or one of its subdomains.',
      ],
      ['empty in a list', 'http://localhost:5173,', 'origin 2 is not a URL.'],
    ])('refuses an origin that is %s, naming it by position', (_case, origins, message) => {
      const config = parseConfig({ ...required, CREWBOARD_ALLOWED_ORIGINS: origins });
      expect(config.ok ? [] : config.error.issues).toEqual([
        { variable: 'CREWBOARD_ALLOWED_ORIGINS', message },
      ]);
    });

    it('accepts subdomains of the relying-party ID and trims the space between origins', () => {
      const config = parseConfig({
        ...required,
        CREWBOARD_WEBAUTHN_RP_ID: 'example.com',
        CREWBOARD_ALLOWED_ORIGINS: ' https://example.com ,https://board.example.com',
      });
      expect(config.ok ? config.value.webAuthn.allowedOrigins : []).toEqual([
        'https://example.com',
        'https://board.example.com',
      ]);
    });
  });

  describe('the board’s build folder', () => {
    it('reads an absolute path', () => {
      const config = parseConfig({ ...required, CREWBOARD_WEB_ROOT: '/srv/crewboard/web' });
      expect(config.ok ? config.value.webRoot : undefined).toBe('/srv/crewboard/web');
    });

    it('refuses a relative path, which would depend on where the server starts', () => {
      const config = parseConfig({ ...required, CREWBOARD_WEB_ROOT: 'apps/web/dist' });
      expect(config.ok ? [] : config.error.issues).toEqual([
        {
          variable: 'CREWBOARD_WEB_ROOT',
          message: 'Expected an absolute path to the board’s build folder, apps/web/dist.',
        },
      ]);
    });
  });
});
