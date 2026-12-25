import { generateKeyPairSync, KeyObject } from 'node:crypto';
import { resolve } from 'node:path';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { newCapabilityKey } from './capability-key-cli.ts';
import { parseConfig, traceUrlOf } from './config.ts';

const databaseUrl = 'postgres://example-user:example-password@db.example.com:5432/crewboard';

const reposDir = resolve('example-repos');

/** Made anew on every run: no key is ever committed, not even a fake one. */
const capabilityKey = newCapabilityKey();

/**
 * The variables without a default: the database, the key capability tokens are signed with, where
 * passkeys are used, and repositories.
 */
const required = {
  CREWBOARD_CAPABILITY_PRIVATE_KEY: capabilityKey,
  CREWBOARD_DATABASE_URL: databaseUrl,
  CREWBOARD_REPOS_DIR: reposDir,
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
        databasePoolSize: 10,
        trustedProxies: [],
        webAuthn: localWebAuthn,
        feed: {
          heartbeatIntervalMs: 15_000,
          maxBufferedBytes: 262_144,
          drainTimeoutMs: 10_000,
          maxConcurrentReads: 4,
        },
        leaseDurationMs: 30_000,
        capabilities: { privateKey: expect.any(KeyObject) as unknown, lifetimeMs: 7_200_000 },
        maxArtifactBytes: 262_144,
        repositories: {
          reposDir,
          bundles: { maxConcurrentBuilds: 2, buildTimeoutMs: 60_000 },
          maxBranchBytes: 67_108_864,
          maxImportBytes: 536_870_912,
          importHosts: [],
          diffs: { maxBytes: 524_288, timeoutMs: 10_000 },
        },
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
      CREWBOARD_REPOS_DIR: reposDir,
      CREWBOARD_WEBAUTHN_RP_ID: 'crewboard.example.com',
      CREWBOARD_WEBAUTHN_RP_NAME: 'Example crewboard',
      CREWBOARD_ALLOWED_ORIGINS:
        'https://crewboard.example.com, https://app.crewboard.example.com:8443',
      CREWBOARD_FEED_HEARTBEAT_INTERVAL_MS: '20000',
      CREWBOARD_FEED_MAX_BUFFERED_BYTES: '65536',
      CREWBOARD_FEED_DRAIN_TIMEOUT_MS: '5000',
      CREWBOARD_FEED_MAX_CONCURRENT_READS: '2',
      CREWBOARD_LEASE_DURATION_MS: '45000',
      CREWBOARD_CAPABILITY_PRIVATE_KEY: capabilityKey,
      CREWBOARD_CAPABILITY_LIFETIME_MS: '900000',
      CREWBOARD_ARTIFACT_MAX_BYTES: '65536',
      CREWBOARD_BUNDLE_MAX_CONCURRENT_BUILDS: '4',
      CREWBOARD_BUNDLE_BUILD_TIMEOUT_MS: '90000',
      CREWBOARD_RUN_BRANCH_MAX_BYTES: '2097152',
      CREWBOARD_IMPORT_MAX_BYTES: '1048576',
      CREWBOARD_IMPORT_ALLOWED_HOSTS: 'git.example.com, Code.Example.org',
      CREWBOARD_DIFF_MAX_BYTES: '65536',
      CREWBOARD_DIFF_TIMEOUT_MS: '5000',
      CREWBOARD_TRUSTED_PROXIES: '10.0.0.0/8, 192.0.2.7',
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
        databasePoolSize: 10,
        trustedProxies: ['10.0.0.0/8', '192.0.2.7'],
        webAuthn: {
          rpId: 'crewboard.example.com',
          rpName: 'Example crewboard',
          allowedOrigins: [
            'https://crewboard.example.com',
            'https://app.crewboard.example.com:8443',
          ],
        },
        feed: {
          heartbeatIntervalMs: 20_000,
          maxBufferedBytes: 65_536,
          drainTimeoutMs: 5_000,
          maxConcurrentReads: 2,
        },
        leaseDurationMs: 45_000,
        capabilities: { privateKey: expect.any(KeyObject) as unknown, lifetimeMs: 900_000 },
        maxArtifactBytes: 65_536,
        repositories: {
          reposDir,
          bundles: { maxConcurrentBuilds: 4, buildTimeoutMs: 90_000 },
          maxBranchBytes: 2_097_152,
          maxImportBytes: 1_048_576,
          importHosts: ['git.example.com', 'code.example.org'],
          diffs: { maxBytes: 65_536, timeoutMs: 5_000 },
        },
      },
    });
  });

  it('refuses a trusted proxy that is neither an address nor a range', () => {
    const config = parseConfig({ ...required, CREWBOARD_TRUSTED_PROXIES: 'proxy.example.com' });
    expect(config.ok ? [] : config.error.issues.map((issue) => issue.variable)).toEqual([
      'CREWBOARD_TRUSTED_PROXIES',
    ]);
  });

  it('rejects missing required variables, naming each one', () => {
    const config = parseConfig({});
    expect(config.ok ? [] : config.error.issues.map((issue) => issue.variable)).toEqual([
      'CREWBOARD_DATABASE_URL',
      'CREWBOARD_WEBAUTHN_RP_ID',
      'CREWBOARD_ALLOWED_ORIGINS',
      'CREWBOARD_CAPABILITY_PRIVATE_KEY',
      'CREWBOARD_REPOS_DIR',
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
      CREWBOARD_CAPABILITY_PRIVATE_KEY: capabilityKey,
      CREWBOARD_REPOS_DIR: reposDir,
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

  it('keeps the lease duration between 1 second and 1 hour', () => {
    const issuesFor = (value: string) => {
      const config = parseConfig({ ...required, CREWBOARD_LEASE_DURATION_MS: value });
      return config.ok ? [] : config.error.issues.map((issue) => issue.variable);
    };
    expect(issuesFor('1000')).toEqual([]);
    expect(issuesFor('3600000')).toEqual([]);
    expect(issuesFor('999')).toEqual(['CREWBOARD_LEASE_DURATION_MS']);
    expect(issuesFor('3600001')).toEqual(['CREWBOARD_LEASE_DURATION_MS']);
  });

  describe('the key capability tokens are signed with', () => {
    const der = (key: KeyObject) => key.export({ type: 'pkcs8', format: 'der' }).toString('base64');

    it('is read as the key it is, and never shown when the configuration is printed', () => {
      const config = parseConfig(required);
      expect(config.ok ? der(config.value.capabilities.privateKey) : '').toBe(capabilityKey);
      expect(inspect(config, { depth: 10 })).not.toContain(capabilityKey);
      expect(JSON.stringify(config)).not.toContain(capabilityKey);
    });

    it.each([
      ['missing', undefined],
      ['empty', ''],
      ['the placeholder of .env.example', 'replace-with-a-generated-key'],
      ['cut short', capabilityKey.slice(0, 40)],
      ['of another type', der(generateKeyPairSync('x25519').privateKey)],
    ])('is refused when it is %s, without repeating it', (_case, value) => {
      const config = parseConfig({ ...required, CREWBOARD_CAPABILITY_PRIVATE_KEY: value });
      expect(config.ok ? [] : config.error.issues).toEqual([
        {
          variable: 'CREWBOARD_CAPABILITY_PRIVATE_KEY',
          message:
            'Expected an Ed25519 private key; make one with `node apps/server/src/capability-key-cli.ts`.',
        },
      ]);
    });

    it('signs tokens that last from a minute to a day', () => {
      const isValid = (value: string) =>
        parseConfig({ ...required, CREWBOARD_CAPABILITY_LIFETIME_MS: value }).ok;
      expect(['59999', '60000', '86400000', '86400001'].map(isValid)).toEqual([
        false,
        true,
        true,
        false,
      ]);
    });
  });

  it('requires an absolute repositories folder', () => {
    const issuesFor = (environment: Record<string, string | undefined>) => {
      const config = parseConfig({ ...required, ...environment });
      return config.ok ? [] : config.error.issues.map((issue) => issue.variable);
    };
    expect(issuesFor({ CREWBOARD_REPOS_DIR: undefined })).toEqual(['CREWBOARD_REPOS_DIR']);
    expect(issuesFor({ CREWBOARD_REPOS_DIR: 'relative/repos' })).toEqual(['CREWBOARD_REPOS_DIR']);
  });

  it('keeps bundle builds to at least one at once, each given at least a second', () => {
    const issuesFor = (environment: Record<string, string>) => {
      const config = parseConfig({ ...required, ...environment });
      return config.ok ? [] : config.error.issues.map((issue) => issue.variable);
    };
    expect(issuesFor({ CREWBOARD_BUNDLE_MAX_CONCURRENT_BUILDS: '0' })).toEqual([
      'CREWBOARD_BUNDLE_MAX_CONCURRENT_BUILDS',
    ]);
    expect(issuesFor({ CREWBOARD_BUNDLE_BUILD_TIMEOUT_MS: '999' })).toEqual([
      'CREWBOARD_BUNDLE_BUILD_TIMEOUT_MS',
    ]);
    expect(issuesFor({ CREWBOARD_BUNDLE_MAX_CONCURRENT_BUILDS: '1' })).toEqual([]);
    // More than a runner could fetch once the project has grown a little.
    expect(issuesFor({ CREWBOARD_IMPORT_MAX_BYTES: '1073741824' })).toEqual([
      'CREWBOARD_IMPORT_MAX_BYTES',
    ]);
    for (const hosts of ['*', 'https://git.example.com', '127.0.0.1']) {
      expect(issuesFor({ CREWBOARD_IMPORT_ALLOWED_HOSTS: hosts })).toEqual([
        'CREWBOARD_IMPORT_ALLOWED_HOSTS',
      ]);
    }
    expect(issuesFor({ CREWBOARD_RUN_BRANCH_MAX_BYTES: '1048575' })).toEqual([
      'CREWBOARD_RUN_BRANCH_MAX_BYTES',
    ]);
  });

  it('keeps a review diff between 16 KiB and 4 MiB, given 1 to 120 seconds', () => {
    const issuesFor = (environment: Record<string, string>) => {
      const config = parseConfig({ ...required, ...environment });
      return config.ok ? [] : config.error.issues.map((issue) => issue.variable);
    };
    expect(issuesFor({ CREWBOARD_DIFF_MAX_BYTES: '16383' })).toEqual(['CREWBOARD_DIFF_MAX_BYTES']);
    expect(issuesFor({ CREWBOARD_DIFF_MAX_BYTES: '4194305' })).toEqual([
      'CREWBOARD_DIFF_MAX_BYTES',
    ]);
    expect(issuesFor({ CREWBOARD_DIFF_MAX_BYTES: '4194304' })).toEqual([]);
    expect(issuesFor({ CREWBOARD_DIFF_TIMEOUT_MS: '999' })).toEqual(['CREWBOARD_DIFF_TIMEOUT_MS']);
    expect(issuesFor({ CREWBOARD_DIFF_TIMEOUT_MS: '120001' })).toEqual([
      'CREWBOARD_DIFF_TIMEOUT_MS',
    ]);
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

  describe('live feed limits', () => {
    const feedIssues = (environment: Record<string, string>) => {
      const config = parseConfig({ ...required, ...environment });
      return config.ok ? [] : config.error.issues;
    };

    it.each([
      ['a heartbeat under a second', 'CREWBOARD_FEED_HEARTBEAT_INTERVAL_MS', '999'],
      ['a heartbeat over a minute', 'CREWBOARD_FEED_HEARTBEAT_INTERVAL_MS', '60001'],
      ['a byte cap below the write high-water mark', 'CREWBOARD_FEED_MAX_BUFFERED_BYTES', '16383'],
      ['a drain timeout of 0', 'CREWBOARD_FEED_DRAIN_TIMEOUT_MS', '0'],
      ['no concurrent reads', 'CREWBOARD_FEED_MAX_CONCURRENT_READS', '0'],
    ])('refuses %s', (_case, variable, value) => {
      expect(feedIssues({ [variable]: value }).map((issue) => issue.variable)).toEqual([variable]);
    });

    it('accepts concurrent reads that leave one pool connection for requests', () => {
      const config = parseConfig({ ...required, CREWBOARD_FEED_MAX_CONCURRENT_READS: '9' });
      expect(config.ok ? config.value.feed.maxConcurrentReads : undefined).toBe(9);
    });

    it('refuses concurrent reads that would take the whole pool, naming its size', () => {
      expect(feedIssues({ CREWBOARD_FEED_MAX_CONCURRENT_READS: '10' })).toEqual([
        {
          variable: 'CREWBOARD_FEED_MAX_CONCURRENT_READS',
          message:
            "Expected at most 9, leaving at least one of the server's 10 database connections for requests.",
        },
      ]);
    });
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

  describe('where a run’s trace opens', () => {
    it('reads a template with one place for the trace ID, and none when unset', () => {
      const template = 'http://localhost:16686/trace/{trace_id}';
      const config = parseConfig({ ...required, CREWBOARD_TRACE_URL_TEMPLATE: template });
      expect(config.ok ? config.value.traceUrlTemplate : undefined).toBe(template);
      const unset = parseConfig(required);
      expect(unset.ok && !('traceUrlTemplate' in unset.value)).toBe(true);
    });

    it.each([
      [
        'no place for the trace ID',
        'http://localhost:16686/trace/',
        'Expected exactly one {trace_id} where the trace ID goes.',
      ],
      [
        'two places',
        'https://traces.example.com/{trace_id}/{trace_id}',
        'Expected exactly one {trace_id} where the trace ID goes.',
      ],
      ['a value that is not a URL', 'jaeger {trace_id}', 'Expected a URL.'],
      ['another scheme', 'javascript:alert(1)//{trace_id}', 'Expected an http or https URL.'],
    ])('refuses %s, without repeating it', (_name, template, message) => {
      const config = parseConfig({ ...required, CREWBOARD_TRACE_URL_TEMPLATE: template });
      expect(config.ok ? [] : config.error.issues).toEqual([
        { variable: 'CREWBOARD_TRACE_URL_TEMPLATE', message },
      ]);
    });

    it('fills in a job’s trace, and links to none without a template or a trace', () => {
      const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
      expect(traceUrlOf('https://traces.example.com/t/{trace_id}?x=1', traceId)).toBe(
        `https://traces.example.com/t/${traceId}?x=1`,
      );
      expect(traceUrlOf(undefined, traceId)).toBeNull();
      expect(traceUrlOf('https://traces.example.com/{trace_id}', null)).toBeNull();
    });
  });
});
