// An ACP agent that plays any script, well behaved or not, for the conformance suite: it writes raw
// JSON-RPC, so it can send what the official library would refuse to. Run it as
// `node <this file> '<steps as JSON>' '<_meta of its answer to the prompt, as JSON>'`. In its steps, `$CWD` stands for the session's folder. What
// the client answers to each request goes back as an agent message, for the test to read.
import { createInterface } from 'node:readline';

export type AgentStep =
  | { readonly do: 'request'; readonly method: string; readonly params: Record<string, unknown> }
  | { readonly do: 'update'; readonly update: Record<string, unknown> }
  /** Sends a message of `count` numbered pieces, `everyMs` apart. */
  | { readonly do: 'talk'; readonly count: number; readonly everyMs: number }
  /** Says and does nothing more; `deaf` ignores the cancellation too. */
  | { readonly do: 'hang'; readonly deaf: boolean }
  | { readonly do: 'crash'; readonly exitCode: number; readonly stderr: string }
  | { readonly do: 'oversized'; readonly bytes: number }
  | { readonly do: 'fail'; readonly message: string }
  | { readonly do: 'end'; readonly stopReason: string };

interface Message {
  readonly id?: number | string;
  readonly method?: string;
  readonly result?: unknown;
  readonly error?: unknown;
}

const sessionId = 'example-session';

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}

function update(change: Record<string, unknown>): void {
  send({ method: 'session/update', params: { sessionId, update: change } });
}

function say(text: string): void {
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
}

const meta: unknown = JSON.parse(process.argv[3] ?? '{}');
const waiting = new Map<string, (answer: Message) => void>();
let deaf = false;
let cancelled: () => void = () => undefined;

async function play(steps: readonly AgentStep[], promptId: unknown): Promise<void> {
  cancelled = () => {
    send({ id: promptId, result: { stopReason: 'cancelled', _meta: meta } });
  };
  for (const [index, step] of steps.entries()) {
    switch (step.do) {
      case 'request': {
        const id = `request-${String(index)}`;
        const answer = await new Promise<Message>((resolve) => {
          waiting.set(id, resolve);
          send({ id, method: step.method, params: { sessionId, ...step.params } });
        });
        say(JSON.stringify(answer.error ?? answer.result));
        break;
      }
      case 'update':
        update(step.update);
        break;
      case 'talk':
        for (let n = 1; n <= step.count; n += 1) {
          say(String(n));
          await new Promise((resolve) => setTimeout(resolve, step.everyMs));
        }
        break;
      case 'hang':
        deaf = step.deaf;
        await new Promise(() => undefined);
        break;
      case 'crash':
        process.stderr.write(step.stderr);
        process.exitCode = step.exitCode;
        process.stdin.destroy();
        return;
      case 'oversized':
        say('x'.repeat(step.bytes));
        break;
      case 'fail':
        send({ id: promptId, error: { code: -32000, message: step.message } });
        return;
      case 'end':
        send({ id: promptId, result: { stopReason: step.stopReason, _meta: meta } });
        return;
    }
  }
}

const script = (process.argv[2] ?? '[]').replaceAll(
  '$CWD',
  // Inside a JSON string, so a backslash of a Windows path is escaped.
  JSON.stringify(process.cwd()).slice(1, -1),
);
// Safe: the suite builds the script from the same type.
const steps = JSON.parse(script) as readonly AgentStep[];

createInterface({ input: process.stdin }).on('line', (line) => {
  // Safe: the runner's library writes every line.
  const message = JSON.parse(line) as Message;
  switch (message.method) {
    case undefined:
      waiting.get(String(message.id))?.(message);
      break;
    case 'initialize':
      send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      break;
    case 'session/new':
      send({ id: message.id, result: { sessionId } });
      break;
    case 'session/prompt':
      void play(steps, message.id);
      break;
    case 'session/cancel':
      if (!deaf) {
        cancelled();
      }
      break;
    default:
  }
});
