import { describe, expect, it } from 'vitest';
import {
  isRoleWaiting,
  offeredEngines,
  parseEngineList,
  refusalOfProfileEdit,
  typedEngines,
} from './agent-profile.ts';

const limits = { time_minutes: 60, steps: 1_300, output_mib: 64 };
import type { Runner } from './api.ts';

const runner = (engines: string[]): Runner => ({
  id: 'runner-1',
  name: 'laptop',
  status: 'idle',
  current_job: null,
  ...{ engines, downloads_dependencies: null, problem: null },
  last_seen_at: '2026-12-21T10:00:00.000Z',
  paired_at: '2026-12-21T10:00:00.000Z',
  approved_by: 'user-1',
});

describe('what runners offer', () => {
  it('lists each engine once, in order', () => {
    expect(offeredEngines([runner(['sim', 'alt-sim']), runner(['sim'])])).toEqual([
      'alt-sim',
      'sim',
    ]);
  });

  it('says a role waits only when no runner has any of its engines', () => {
    expect(isRoleWaiting(['alt-sim', 'sim'], [runner(['sim'])])).toBe(false);
    expect(isRoleWaiting(['alt-sim'], [runner(['sim'])])).toBe(true);
    expect(isRoleWaiting(['sim'], [])).toBe(true);
  });
});

describe('parseEngineList', () => {
  it('reads names in the order typed, however they are spaced', () => {
    expect(parseEngineList(' alt-sim ,sim, ')).toEqual({ ok: true, engines: ['alt-sim', 'sim'] });
  });

  it.each([
    ['', 'at least one'],
    [' , ', 'at least one'],
    ['a,b,c,d,e,f,g,h,i', 'at most 8'],
    ['sim, Alt Sim', '“Alt Sim” is not'],
    ['/usr/bin/agent', 'is not an engine’s name'],
    ['sim, sim', 'each engine once'],
  ])('refuses %j', (text, message) => {
    expect(parseEngineList(text)).toMatchObject({
      ok: false,
      message: expect.stringContaining(message) as unknown,
    });
  });
});

describe('editing', () => {
  it('shows each role’s engines as they are typed', () => {
    expect(
      typedEngines({
        ...{ revision: 1, planner: ['sim'], builder: ['alt-sim', 'sim'], qa: ['sim'] },
        limits: { planner: limits, builder: limits, qa: limits },
      }),
    ).toEqual({ planner: 'sim', builder: 'alt-sim, sim', qa: 'sim' });
  });

  it('explains a refusal, and an edit made meanwhile', () => {
    const refused = (code: string) => refusalOfProfileEdit({ kind: 'refused', status: 412, code });
    expect(refused('AgentProfileChanged')).toContain('Someone else');
    expect(refused('AdminRequired')).toContain('Only an admin');
    expect(refused('Other')).toContain('try again');
  });
});
