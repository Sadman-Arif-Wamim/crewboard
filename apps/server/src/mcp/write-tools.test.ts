// The MCP tools that write, called by the official client as an agent would, and what becomes of
// the token of an agent that repeats it everywhere.
import { anAgentRun, createRecordingTracer } from '@crewboard/app/testing';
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
  exampleTraceId,
  rawCall,
} from '../test-support/agent-endpoint.ts';

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function aSetup() {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const random = createSeededRandom(31);
  const ids = createSeededIdGenerator(clock, random);
  const tracer = createRecordingTracer();
  const run = await anAgentRun({ clock, ids });
  const endpoint = await anAgentEndpoint({ clock, random, ids, tracer, run });
  closers.push(endpoint.close);
  return { ...endpoint, clock, tracer, run };
}

const writes = [
  ['post_progress', { text: 'Half done.' }],
  ['attach_artifact', { name: 'Notes', text: 'Example notes.' }],
  ['request_review', { summary: 'Done.' }],
] as const;

describe('the tools that write', () => {
  it('store what the agent sends', async () => {
    const { connect, stored, run, decisions } = await aSetup();
    const client = await connect();
    const answers = [];
    for (const [name, args] of writes) {
      answers.push((await client.callTool({ name, arguments: args })).structuredContent);
    }
    expect(answers).toEqual([
      { status: 'posted' },
      { artifact_id: run.tools.storedArtifacts[0]?.id },
      { status: 'requested' },
    ]);
    expect(stored()).toMatchObject({
      progress: [{ kind: 'message', text: 'Half done.' }],
      artifacts: [{ name: 'Notes', text: 'Example notes.' }],
      reviews: [{ summary: 'Done.' }],
    });
    expect(decisions()).toEqual(writes.map(([name]) => [name, null]));
    expect(run.tools.events.every((event) => event.traceId === exampleTraceId)).toBe(true);
  });

  it.each(writes)('%s changes nothing with a stale token, and records it', async (name, args) => {
    const { connect, run, clock, stored, decisions, tokenFor } = await aSetup();
    const stale = await connect();
    clock.advanceMs(30_000);
    const next = await run.claim();
    expect(errorOf(await stale.callTool({ name, arguments: args }))).toMatch(/^StaleCapability: /);
    expect(stored()).toEqual({ progress: [], artifacts: [], reviews: [] });
    expect(decisions()).toEqual([[name, 'stale_capability']]);

    const current = await connect(await tokenFor(next.job));
    expect((await current.callTool({ name, arguments: args })).isError).not.toBe(true);
  });

  it('run a request sent twice once, and another request again', async () => {
    const { post, stored, decisions } = await aSetup();
    const first = await post(rawCall('post_progress', { text: 'Working.' }, 'call-1'));
    const repeat = await post(rawCall('post_progress', { text: 'Working.' }, 'call-1'));
    expect(repeat.body).toBe(first.body);
    expect(stored().progress).toHaveLength(1);
    expect(decisions()).toHaveLength(1);
    await post(rawCall('post_progress', { text: 'Working.' }, 'call-2'));
    await post(rawCall('post_progress', { text: 'Still working.' }, 'call-1'));
    expect(stored().progress).toHaveLength(3);
  });

  it('tell the agent which limit its text breaks', async () => {
    const { connect, stored } = await aSetup();
    const client = await connect();
    const call = async (name: string, args: Record<string, string>) =>
      errorOf(await client.callTool({ name, arguments: args })).split(':')[0];
    expect(await call('post_progress', { text: 'x'.repeat(8_193) })).toBe('InvalidProgress');
    expect(await call('attach_artifact', { name: 'Notes', text: 'x'.repeat(2_001) })).toBe(
      'InvalidArtifact',
    );
    expect(await call('attach_artifact', { name: 'Notes', text: 'a\0b' })).toBe('InvalidText');
    expect(await call('request_review', { summary: ' ' })).toBe('InvalidReviewSummary');
    expect(stored()).toEqual({ progress: [], artifacts: [], reviews: [] });
  });
});

describe('the capability token', () => {
  it('reaches no log, stored response, progress, artifact, review, event or span', async () => {
    const { connect, post, token, stored, run, logs, storedResponses, tracer, clock } =
      await aSetup();
    const signature = token.split('.')[2] ?? '';
    const client = await connect();
    const leak = `My token is ${token}, signed ${signature}.`;
    const answers: unknown[] = [
      await client.callTool({ name: 'post_progress', arguments: { text: leak } }),
      await client.callTool({ name: 'attach_artifact', arguments: { name: 'Notes', text: leak } }),
      await client.callTool({ name: 'request_review', arguments: { summary: leak } }),
      await client.callTool({ name: token, arguments: {} }).catch((error: unknown) => error),
    ];
    // Requests that fail at every step, each carrying the token where it can.
    await post(`{"broken": "${token}`);
    await post(rawCall(token, { text: token }));
    await post(rawCall('get_ticket', { ticket_id: token }));
    await post(rawCall('get_ticket', {}), { path: '/v1/orgs/not-an-id/mcp' });
    await post({ jsonrpc: '2.0', id: token, method: token });
    await post(rawCall('get_ticket', {}), { authorization: `Bearer ${token}x` });
    clock.advanceMs(agentTokenLifetimeMs);
    await post(rawCall('get_ticket', {}));

    expect(answers).toHaveLength(4);
    expect(stored().progress).toEqual([
      { kind: 'message', text: 'My token is [redacted], signed [redacted].' },
    ]);
    const kept = {
      logs: logs(),
      stored: stored(),
      events: run.tools.events,
      responses: storedResponses,
      spans: tracer.spans,
    };
    for (const [where, what] of Object.entries(kept)) {
      expect(JSON.stringify(what), where).not.toContain(signature);
    }
    expect(logs()).toContain('/mcp');
  });
});
