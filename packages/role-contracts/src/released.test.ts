import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { agentRoles, boardTools } from './contract.ts';
import { contractOf, currentContract, releasedContracts } from './released.ts';

const all = agentRoles.flatMap((role) => [...releasedContracts[role]]);

/**
 * The SHA-256 of each released contract. A mismatch means a released version was edited: undo that
 * and add the next version instead, with a line of its own here.
 */
const pinned = {
  'planner 1': 'a60be19d7c066bd96688c7bd776145ee17bad4812b99b9de94387b23f46226ba',
  'builder 1': 'e15236491ffcc7e63d03b3bc384b5a5dbf06ac5aaee513d9a1153b7c62aa694c',
  'qa 1': '3d46436cb5e1d96dffadb8cedadef15a9b69279909d37e13c4e1306c51f9e0bf',
};

describe('released contracts', () => {
  it('are never edited', () => {
    const hashes = Object.fromEntries(
      all.map((contract) => [
        `${contract.role} ${String(contract.version)}`,
        createHash('sha256').update(JSON.stringify(contract)).digest('hex'),
      ]),
    );
    expect(hashes).toEqual(pinned);
  });

  it.each(agentRoles)('are numbered from 1 under their own role: %s', (role) => {
    releasedContracts[role].forEach((contract, index) => {
      expect(contract).toMatchObject({ role, version: index + 1 });
    });
  });

  it('give only tools the board has, each once', () => {
    for (const { tools } of all) {
      expect(new Set(tools).size).toBe(tools.length);
      expect(boardTools).toEqual(expect.arrayContaining([...tools]));
    }
  });

  it('mark untrusted text with the job’s ID', () => {
    for (const { role, instructions } of all) {
      const tag = role === 'planner' ? 'brief' : 'ticket';
      expect(instructions).toContain(`<${tag}-{{id}}> and </${tag}-{{id}}>`);
    }
  });
});

describe('the current contracts', () => {
  it('let only the planner propose a plan, and give it nothing else', () => {
    expect(currentContract('planner').tools).toEqual(['propose_plan']);
    expect(currentContract('builder').tools).not.toContain('propose_plan');
    expect(currentContract('qa').tools).not.toContain('propose_plan');
  });

  it('let nobody run commands or use the network, and the planner change no files', () => {
    const none = { runCommands: false, useNetwork: false };
    expect(currentContract('planner').permissions).toEqual({ ...none, changeFiles: false });
    expect(currentContract('builder').permissions).toEqual({ ...none, changeFiles: true });
    expect(currentContract('qa').permissions).toEqual({ ...none, changeFiles: true });
  });
});

describe('contractOf', () => {
  it('finds the version a job was claimed with, and the first for one without', () => {
    expect(contractOf('qa', 1)).toBe(releasedContracts.qa[0]);
    expect(contractOf('qa', null)).toBe(releasedContracts.qa[0]);
  });

  it('throws for a version this release does not have', () => {
    expect(() => contractOf('qa', 99)).toThrow('The qa contract has no version 99.');
  });
});
