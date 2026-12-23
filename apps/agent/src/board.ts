// The board's tools, over MCP from the server that the session names. The agent calls a tool only
// if the board lists it for this run, whose capability decides that (ADR 0030).
import type { McpServer } from '@agentclientprotocol/sdk';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

type HttpMcpServer = Extract<McpServer, { type: 'http' }>;

/** How long connecting, and each call, may take. */
const callTimeoutMs = 30_000;

export interface Board {
  /** Calls a tool; false when the run does not have it, or the board refused. */
  call(
    tool: string,
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<boolean>;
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

/** Connects at the first call, and keeps the connection. */
export function createBoard(
  server: HttpMcpServer,
  info: { readonly name: string; readonly version: string },
  meta: Readonly<Record<string, string>>,
): Board {
  let connected: Promise<{ client: Client; tools: ReadonlySet<string> }> | undefined;

  async function connect(signal: AbortSignal) {
    const client = new Client({ ...info }, { versionNegotiation: { mode: 'auto' } });
    const options = { signal, timeout: callTimeoutMs };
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
  }

  return {
    call: async (tool, args, signal) => {
      connected ??= connect(signal);
      const { client, tools } = await connected;
      if (!tools.has(tool)) {
        return false;
      }
      const result = await client.callTool(
        { name: tool, arguments: { ...args }, _meta: { ...meta } },
        { signal, timeout: callTimeoutMs },
      );
      return result.isError !== true;
    },
    close: async () => {
      const open = await connected?.catch(() => undefined);
      await open?.client.close();
    },
  };
}
