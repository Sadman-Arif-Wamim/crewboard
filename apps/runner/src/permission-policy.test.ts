import type { RolePermissions } from '@crewboard/role-contracts';
import { describe, expect, it } from 'vitest';
import {
  decidePermission,
  type PathRules,
  type PermissionOption,
  type ToolCallKind,
} from './permission-policy.ts';

const inside = '/workspace/src/a.js';
const outside = '/outside/secret.txt';
const git = '/workspace/.git/config';

/** The rules for the three paths above; workspace-files.test.ts has the real ones. */
const rules: PathRules = {
  refusalOf: (path) =>
    Promise.resolve(
      path === inside ? null : path === git ? 'path_not_allowed' : 'outside_workspace',
    ),
};

describe('decidePermission', () => {
  const options: readonly PermissionOption[] = [
    { optionId: 'always', kind: 'allow_always' },
    { optionId: 'once', kind: 'allow_once' },
    { optionId: 'no', kind: 'reject_once' },
  ];

  const builder = { changeFiles: true, runCommands: false, useNetwork: false };
  const planner = { ...builder, changeFiles: false };
  const everything = { changeFiles: true, runCommands: true, useNetwork: true };
  const allowed = { refusal: null, outcome: { outcome: 'selected', optionId: 'once' } };
  const refused = (refusal: string) => ({
    refusal,
    outcome: { outcome: 'selected', optionId: 'no' },
  });
  const decide = (
    kinds: readonly ToolCallKind[],
    paths: readonly string[],
    permissions: RolePermissions = builder,
  ) => decidePermission(rules, { kinds, paths, options }, permissions);

  it.each(['read', 'search', 'edit', 'delete', 'move'] as const)(
    'allows a %s once when every path is inside the workspace',
    async (kind) => {
      expect(await decide([kind], [inside])).toEqual(allowed);
      expect(await decide([kind], [inside, outside])).toEqual(refused('outside_workspace'));
      expect(await decide([kind], [git])).toEqual(refused('path_not_allowed'));
      expect(await decide([kind], [])).toEqual(refused('outside_workspace'));
    },
  );

  it('refuses every change to files for a role that may not make them, but not reading', async () => {
    for (const kind of ['edit', 'delete', 'move'] as const) {
      expect(await decide([kind], [inside], planner)).toEqual(refused('file_changes_not_allowed'));
    }
    expect(await decide(['read'], [inside], planner)).toEqual(allowed);
  });

  it('refuses commands and the network unless the contract allows them', async () => {
    expect(await decide(['execute'], [inside])).toEqual(refused('commands_not_allowed'));
    expect(await decide(['fetch'], [])).toEqual(refused('network_not_allowed'));
    expect(await decide(['execute'], [], everything)).toEqual(allowed);
    expect(await decide(['fetch'], [], everything)).toEqual(allowed);
    expect(await decide(['execute'], [outside], everything)).toEqual(refused('outside_workspace'));
  });

  it('refuses a request that never said what it would do', async () => {
    for (const kinds of [[], ['other'], ['think'], ['switch_mode']] as const) {
      expect(await decide(kinds, [inside], everything)).toEqual(refused('unknown_kind'));
    }
  });

  it('holds a request to every kind it was called, and lets a vague one be made clear', async () => {
    expect(await decide(['execute', 'edit'], [inside])).toEqual(refused('commands_not_allowed'));
    expect(await decide(['other', 'edit'], [inside])).toEqual(allowed);
  });

  it('cancels when it cannot answer as the rule says', async () => {
    const request = { kinds: ['edit'], paths: [inside] } as const;
    const always = [{ optionId: 'always', kind: 'allow_always' }] as const;
    const cancelled = { outcome: 'cancelled' };
    expect(await decidePermission(rules, { ...request, options: always }, builder)).toEqual({
      refusal: 'no_allow_once',
      outcome: cancelled,
    });
    expect(await decidePermission(rules, { ...request, options: always }, planner)).toEqual({
      refusal: 'file_changes_not_allowed',
      outcome: cancelled,
    });
  });
});
