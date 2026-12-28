// The board's tools, over MCP from the server that the session names. The agent calls a tool only
// if the board lists it for this run, whose capability decides that (ADR 0030).
import type { McpServer } from '@agentclientprotocol/sdk';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

type HttpMcpServer = Extract<McpServer, { type: 'http' }>;

/** How long connecting, and each call, may take. */
const callTimeoutMs = 30_000;

export type ToolAnswer =
  /** `content` is the tool's structured answer, if it gives one. */
  | { readonly kind: 'done'; readonly content: unknown }
  /** The board's own words, which start with a code, such as `InvalidPlan: …`. */
  | { readonly kind: 'refused'; readonly text: string }
  /** The board does not list the tool for this run. */
  | { readonly kind: 'missing' };

export interface Board {
  /** Whether the board lists the tool for this run. */
  offers(tool: string, signal: AbortSignal): Promise<boolean>;
  call(
    tool: string,
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<ToolAnswer>;
  close(): Promise<void>;
}

/** The first HTTP server a session names: the runner names one, the board. */
export function httpServerOf(servers: readonly McpServer[]): HttpMcpServer | undefined {
  return servers.find(
    (server): server is HttpMcpServer => 'type' in server && server.type === 'http',
  );
}

/** The W3C trace context of a session's `_meta`, which every call carries on. */
export function traceMetaOf(
  meta: Readonly<Record<string, unknown>> | null | undefined,
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    ['traceparent', 'tracestate'].flatMap((name) => {
      const value = meta?.[name];
      return typeof value === 'string' ? [[name, value]] : [];
    }),
  );
}

/** Connects when it is first needed, and keeps the connection. After a failure the next call tries again. */
export function createBoard(
  server: HttpMcpServer,
  info: { readonly name: string; readonly version: string },
  meta: Readonly<Record<string, string>>,
): Board {
  let connected: Promise<{ client: Client; tools: ReadonlySet<string> }> | undefined;

  async function connect(signal: AbortSignal) {
    const client = new Client({ ...info }, { versionNegotiation: { mode: 'auto' } });
    const options = { signal, timeout: callTimeoutMs };
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(server.url), {
          requestInit: {
            headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
          },
        }),
        options,
      );
      const { tools } = await client.listTools({ _meta: { ...meta } }, options);
      return { client, tools: new Set(tools.map(({ name }) => name)) };
    } catch (error) {
      connected = undefined;
      await client.close().catch(() => undefined);
      throw error;
    }
  }

  const connection = (signal: AbortSignal) => (connected ??= connect(signal));

  return {
    offers: async (tool, signal) => (await connection(signal)).tools.has(tool),
    call: async (tool, args, signal) => {
      const { client, tools } = await connection(signal);
      if (!tools.has(tool)) {
        return { kind: 'missing' };
      }
      const result = await client.callTool(
        { name: tool, arguments: { ...args }, _meta: { ...meta } },
        { signal, timeout: callTimeoutMs },
      );
      if (result.isError !== true) {
        return { kind: 'done', content: result.structuredContent };
      }
      const text = result.content
        .flatMap((block) => (block.type === 'text' ? [block.text] : []))
        .join('\n');
      return { kind: 'refused', text };
    },
    close: async () => {
      const open = await connected?.catch(() => undefined);
      await open?.client.close();
    },
  };
}
