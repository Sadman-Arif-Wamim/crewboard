import { defaultRunnerEngines } from '@crewboard/domain';
import { createSeededRandom } from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import type {
  PairingApi,
  PairingPollAnswer,
  PairingRequestAnswer,
  RequestedPairing,
} from './api.ts';
import { pairRunner } from './pairing.ts';

function aPairing(code: string): RequestedPairing {
  return {
    pairingId: `pairing-${code}`,
    code,
    pollSecret: 'example-poll-secret',
    expiresAt: '2027-01-15T08:10:00.000Z',
    pollIntervalMs: 5_000,
  };
}

/** Pairs against scripted answers; every wait resolves at once, and its length is recorded. */
function aPairingRun(script: {
  readonly requests: (PairingRequestAnswer | Error)[];
  readonly polls?: (PairingPollAnswer | Error)[];
}) {
  const waits: number[] = [];
  const logs: { readonly details: Record<string, unknown>; readonly message: string }[] = [];
  const api: PairingApi = {
    requestPairing: () => {
      const next = script.requests.shift() ?? new Error('No more requests scripted.');
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
    pollPairing: () => {
      const next = script.polls?.shift() ?? new Error('No more polls scripted.');
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
  };
  const controller = new AbortController();
  const ended = pairRunner(
    {
      api,
      random: createSeededRandom(5),
      sleep: (durationMs) => {
        waits.push(durationMs);
        // Stops the run if the script runs out, rather than spin.
        if (waits.length > 20) {
          controller.abort();
          return Promise.reject(new Error('stopped'));
        }
        return Promise.resolve();
      },
      log: {
        info: (details, message) => logs.push({ details, message }),
        warn: (details, message) => logs.push({ details, message }),
      },
    },
    { name: 'runner-1', engines: defaultRunnerEngines },
    controller.signal,
  );
  return { ended, waits, logs, controller };
}

describe('pairRunner', () => {
  it('logs the code, polls at the interval the server gave, and answers the credential', async () => {
    const { ended, waits, logs } = aPairingRun({
      requests: [{ kind: 'requested', pairing: aPairing('KDPW-7QXM') }],
      polls: [
        { kind: 'waiting' },
        { kind: 'paired', runnerId: 'runner-id', credential: 'crewboard_runner_example' },
      ],
    });
    expect(await ended).toEqual({
      kind: 'paired',
      runnerId: 'runner-id',
      credential: 'crewboard_runner_example',
    });
    expect(waits).toEqual([5_000, 5_000]);
    expect(logs).toEqual([
      {
        details: {
          runner_name: 'runner-1',
          pairing_code: 'KDPW-7QXM',
          expires_at: '2027-01-15T08:10:00.000Z',
        },
        message:
          'waiting for approval: on the Agents page, approve this runner by typing its pairing code',
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain('example-poll-secret');
  });

  it('asks again with a new code when a request expires unapproved', async () => {
    const { ended, logs } = aPairingRun({
      requests: [
        { kind: 'requested', pairing: aPairing('AAAA-AAAA') },
        { kind: 'requested', pairing: aPairing('BBBB-BBBB') },
      ],
      polls: [
        { kind: 'gone', code: 'PairingExpired' },
        { kind: 'paired', runnerId: 'runner-id', credential: 'crewboard_runner_example' },
      ],
    });
    expect((await ended).kind).toBe('paired');
    expect(logs.map((line) => line.details['pairing_code'])).toEqual([
      'AAAA-AAAA',
      undefined,
      'BBBB-BBBB',
    ]);
  });

  it('backs off after failures, then carries on', async () => {
    const { ended, waits } = aPairingRun({
      requests: [
        new Error('connection refused'),
        new Error('connection refused'),
        { kind: 'requested', pairing: aPairing('KDPW-7QXM') },
      ],
      polls: [{ kind: 'paired', runnerId: 'runner-id', credential: 'crewboard_runner_example' }],
    });
    expect((await ended).kind).toBe('paired');
    expect(waits[0]).toBeLessThanOrEqual(1_000);
    expect(waits[1]).toBeGreaterThanOrEqual(1_000);
    expect(waits[1]).toBeLessThanOrEqual(2_000);
    expect(waits[2]).toBe(5_000);
  });

  it('ends for an unknown organization or a refused name', async () => {
    expect(await aPairingRun({ requests: [{ kind: 'unknown-organization' }] }).ended).toEqual({
      kind: 'unknown-organization',
    });
    expect(
      await aPairingRun({
        requests: [{ kind: 'refused', status: 422, code: 'InvalidRunnerName' }],
      }).ended,
    ).toEqual({ kind: 'refused', code: 'InvalidRunnerName' });
  });

  it('ends once stopped', async () => {
    const run = aPairingRun({
      requests: [{ kind: 'requested', pairing: aPairing('KDPW-7QXM') }],
      polls: Array.from({ length: 30 }, () => ({ kind: 'waiting' }) as const),
    });
    expect(await run.ended).toEqual({ kind: 'stopped' });
  });
});
