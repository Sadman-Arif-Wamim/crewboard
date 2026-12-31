// The MCP endpoint, called by the official client as an agent would, through `inject()`.
import type { ToolCallLog } from '@crewboard/app';
import { anAgentRun, createRecordingTracer } from '@crewboard/app/testing';
import type { AgentRole } from '@crewboard/domain';
import { OrgId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  agentTokenLifetimeMs,
  anAgentEndpoint,
  errorOf,
  rawCall,
} from '../test-support/agent-endpoint.ts';

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function aSetup({
  role = 'builder',
  ...overrides
}: { readonly log?: ToolCallLog; readonly role?: AgentRole } = {}) {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const random = createSeededRandom(31);
  const ids = createSeededIdGenerator(clock, random);
  const tracer = createRecordingTracer();
  const run = await anAgentRun({ clock, ids, role });
  const endpoint = await anAgentEndpoint({ clock, random, ids, tracer, run, ...overrides });
  closers.push(endpoint.close);
  return { ...endpoint, clock, ids, tracer, run };
}

const reads = [['get_ticket'], ['list_dependencies']] as const;

describe('the MCP endpoint', () => {
  it.each([
    ['2026-07-28', { pin: '2026-07-28' }],
    ['an older revision', 'legacy'],
  ] as const)('offers a client of %s the six tools and answers its calls', async (_name, mode) => {
    const { connect, run, token } = await aSetup();
    const client = await connect(token, mode);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
      'get_project_summary',
      'get_ticket',
      'list_dependencies',
      'post_progress',
      'attach_artifact',
      'request_review',
    ]);
    const answered = await client.callTool({ name: 'get_ticket', arguments: {} });
    expect(answered.structuredContent).toMatchObject({ id: run.ticket.id });
  });

  it.each([
    ['planner', ['get_ticket', 'post_progress', 'attach_artifact', 'request_review']],
    ['builder', ['propose_plan']],
    ['qa', ['propose_plan']],
  ] as const)('refuses and records a %s’s calls of other roles’ tools', async (role, tools) => {
    const { connect, decisions, run, stored } = await aSetup({ role });
    const client = await connect();
    const listed = (await client.listTools()).tools.map((tool) => tool.name);
    for (const name of tools) {
      expect(listed).not.toContain(name);
      const refused = await client.callTool({ name, arguments: { text: 'example', tickets: [] } });
      expect(errorOf(refused)).toBe(
        'ToolNotAllowed: The run’s capability does not allow this tool.',
      );
    }
    expect(decisions()).toEqual(tools.map((tool) => [tool, 'tool_not_allowed']));
    expect(run.tools.events).toMatchObject(
      tools.map((tool) => ({
        event: { type: 'ToolCallDecided', payload: { tool, decision: 'refused' } },
      })),
    );
    expect(stored()).toEqual({ progress: [], artifacts: [], reviews: [] });
  });

  it('answers 401 without a capability token of its own, running nothing', async () => {
    const { post, decisions } = await aSetup();
    for (const authorization of [undefined, 'Bearer not-a-token', 'Basic ZXhhbXBsZQ==']) {
      const refused = await post(rawCall('get_ticket', {}), { authorization });
      expect(refused.statusCode).toBe(401);
      expect(refused.json()).toMatchObject({ code: 'InvalidCapability' });
    }
    expect(decisions()).toEqual([]);
  });

  it('refuses a token for another organization than the path or the header names', async () => {
    const { post, ids, path, decisions } = await aSetup();
    const other = OrgId.generate(ids);
    for (const options of [
      { path: `/v1/orgs/${other}/mcp` },
      { path, headers: { 'crewboard-org-id': other } },
    ]) {
      const refused = await post(rawCall('get_ticket', {}), options);
      expect(refused.statusCode).toBe(400);
      expect(refused.json()).toMatchObject({ code: 'OrganizationMismatch' });
    }
    expect(decisions()).toEqual([]);
  });

  it('answers 429 past 300 messages in a minute, counting each one of a batch', async () => {
    const { post, clock, decisions } = await aSetup();
    const ping = { jsonrpc: '2.0', method: 'notifications/initialized' };
    await post(Array.from({ length: 300 }, () => ping));
    const refused = await post(rawCall('get_ticket', {}));
    expect(refused.statusCode).toBe(429);
    expect(refused.headers['retry-after']).toBe('60');
    expect(refused.json()).toMatchObject({ code: 'TooManyToolCalls' });
    expect(decisions()).toEqual([]);
    clock.advanceMs(60_000);
    expect((await post(rawCall('get_ticket', {}))).statusCode).toBe(200);
  });

  it('answers 405 to a client that asks for a stream, and refuses a browser’s origin', async () => {
    const { server, path, post } = await aSetup();
    const stream = await server.inject({ method: 'GET', url: path });
    expect([stream.statusCode, stream.headers.allow]).toEqual([405, 'POST']);
    const browser = await post(rawCall('get_ticket', {}), {
      headers: { origin: 'https://elsewhere.example' },
    });
    expect(browser.statusCode).toBe(403);
  });
});

describe('the tools that read', () => {
  it('answer the run’s ticket and the tickets it waits for', async () => {
    const { connect, run, decisions } = await aSetup();
    const client = await connect();
    const ticket = await client.callTool({
      name: 'get_ticket',
      arguments: { ticket_id: run.ticket.id },
    });
    expect(ticket.structuredContent).toEqual({
      id: run.ticket.id,
      key: run.ticket.key,
      title: 'Add a greeting',
      description: 'Greet people by name.',
      acceptance_criteria: ['The greeting holds the name.'],
      lane: 'backend',
      status: 'draft',
      waits_for: [run.blocker.id],
    });
    const listed = await client.callTool({ name: 'list_dependencies', arguments: {} });
    expect(listed.structuredContent).toEqual({
      dependencies: [
        {
          ...{ id: run.blocker.id, key: run.blocker.key, title: 'Set up the project' },
          ...{ lane: 'backend', status: 'draft' },
        },
      ],
    });
    expect(decisions()).toEqual([
      ['get_ticket', null],
      ['list_dependencies', null],
    ]);
  });

  it.each(reads)('%s refuses an expired token, and records it', async (name) => {
    const { connect, clock, decisions } = await aSetup();
    const client = await connect();
    clock.advanceMs(agentTokenLifetimeMs);
    expect(errorOf(await client.callTool({ name, arguments: {} }))).toBe(
      'CapabilityExpired: The run’s capability has expired.',
    );
    expect(decisions()).toEqual([[name, 'capability_expired']]);
  });

  it.each(reads)('%s refuses a token for another ticket, and records it', async (name) => {
    const { connect, run, decisions } = await aSetup();
    const client = await connect();
    const refused = await client.callTool({ name, arguments: { ticket_id: run.blocker.id } });
    expect(errorOf(refused)).toBe('WrongTicket: The run’s capability is for another ticket.');
    expect(decisions()).toEqual([[name, 'wrong_ticket']]);
  });

  it('fail when the decision cannot be recorded, without telling the agent why', async () => {
    const { connect, logs } = await aSetup({
      log: { record: () => Promise.reject(new Error('example database fault')) },
    });
    const client = await connect();
    const failed = errorOf(await client.callTool({ name: 'get_ticket', arguments: {} }));
    expect(failed).toMatch(/^ToolCallFailed: /);
    expect(failed).not.toContain('database');
    expect(logs()).toContain('example database fault');
  });
});
