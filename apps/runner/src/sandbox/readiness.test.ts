// The runner's own check of its sandbox. The probe runs for real, on this machine, which is no
// sandbox: so it does get out, and must say so.
import { createServer, type AddressInfo, type Server } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { allowlistedEnvironment, startProgram, type StartProgram } from '../programs.ts';
import { SandboxOutdated, SandboxUnavailable, type Sandbox } from './client.ts';
import { createReadiness } from './readiness.ts';

const signal = new AbortController().signal;
let server: Server;
let serverUrl: string;
let logged: string[];
let instance: string;
let reachable: boolean;
let probes: number;

const log = {
  info: (_details: object, message: string) => logged.push(message),
  error: (details: Record<string, unknown>) => logged.push(String(details['problem'])),
};

/** A sandbox whose programs print `output` instead of being run. */
function sandboxPrinting(output: string): Sandbox {
  return aSandbox((options) =>
    startProgram({
      ...options,
      command: [process.execPath, '-e', `process.stdout.write(${JSON.stringify(output)})`],
      ...{ cwd: process.cwd(), env: allowlistedEnvironment(process.env) },
    }),
  );
}

function aSandbox(start: StartProgram): Sandbox {
  return {
    greet: () =>
      reachable
        ? Promise.resolve({ instance, runnerAddress: '127.0.0.1' })
        : Promise.reject(new SandboxUnavailable('Example: nothing listens.')),
    start: (options) => {
      probes += 1;
      return start(options);
    },
    find: () => Promise.reject(new Error('Not used here.')),
    emptyWorkspace: () => Promise.reject(new Error('Not used here.')),
  };
}

const shut = JSON.stringify({ address: false, dns: false });

beforeEach(async () => {
  logged = [];
  instance = 'first';
  reachable = true;
  probes = 0;
  server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  serverUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterEach(() => {
  server.close();
});

describe('createReadiness', () => {
  it('refuses a place whose programs reach the server directly', async () => {
    const machine = aSandbox((options) =>
      startProgram({
        ...options,
        command: [process.execPath, ...options.command.slice(1)],
        ...{ cwd: process.cwd(), env: allowlistedEnvironment(process.env) },
      }),
    );
    const readiness = createReadiness({ sandbox: machine, serverUrl, log });
    expect(await readiness.isReady(signal)).toBe(false);
    expect(logged).toEqual(['a program in it can reach the crewboard server without the runner']);
  }, 40_000);

  it('refuses one that can look up names, and one whose check does not answer', async () => {
    for (const [output, problem] of [
      [JSON.stringify({ address: false, dns: true }), 'look up names'],
      ['', 'could not run'],
      ['{}', 'could not run'],
    ] as const) {
      logged = [];
      const readiness = createReadiness({ sandbox: sandboxPrinting(output), serverUrl, log });
      expect(await readiness.isReady(signal)).toBe(false);
      expect(logged[0]).toContain(problem);
    }
  }, 40_000);

  it('checks once for each start of the launcher', async () => {
    const readiness = createReadiness({ sandbox: sandboxPrinting(shut), serverUrl, log });
    expect(await readiness.isReady(signal)).toBe(true);
    expect(await readiness.isReady(signal)).toBe(true);
    expect(probes).toBe(1);
    instance = 'second';
    expect(await readiness.isReady(signal)).toBe(true);
    expect(probes).toBe(2);
    expect(logged).toEqual([]);
  }, 40_000);

  it('has a problem for a person only while the sandbox image is too old', async () => {
    let failure: Error | undefined = new SandboxOutdated('Example: rebuild it.');
    const sandbox: Sandbox = {
      ...sandboxPrinting(shut),
      greet: () =>
        failure === undefined
          ? Promise.resolve({ instance, runnerAddress: '127.0.0.1' })
          : Promise.reject(failure),
    };
    const readiness = createReadiness({ sandbox, serverUrl, log });
    expect(readiness.problem()).toBeNull();
    expect(await readiness.isReady(signal)).toBe(false);
    expect(readiness.problem()).toBe('sandbox_outdated');
    expect(logged).toEqual(['Example: rebuild it.']);
    failure = new SandboxUnavailable('Example: down.');
    expect(await readiness.isReady(signal)).toBe(false);
    expect(readiness.problem()).toBeNull();
    failure = undefined;
    expect(await readiness.isReady(signal)).toBe(true);
    expect(readiness.problem()).toBeNull();
  }, 40_000);

  it('says once that the sandbox is gone, however often it is asked, and once that it is back', async () => {
    const readiness = createReadiness({ sandbox: sandboxPrinting(shut), serverUrl, log });
    reachable = false;
    for (let asked = 0; asked < 3; asked += 1) {
      expect(await readiness.isReady(signal)).toBe(false);
    }
    expect(logged).toEqual(['Example: nothing listens.']);
    reachable = true;
    expect(await readiness.isReady(signal)).toBe(true);
    expect(logged).toEqual(['Example: nothing listens.', 'the sandbox is usable again']);
  }, 40_000);
});
