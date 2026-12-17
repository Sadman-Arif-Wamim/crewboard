// The simulated agent as an MCP client: calls the tools of the server its client named in
// session/new, through the official library, as a real agent does.
import type { McpServer } from '@agentclientprotocol/sdk';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

export type HttpMcpServer = Extract<McpServer, { type: 'http' }>;

/** How long connecting, and each call, may take. */
const callTimeoutMs = 30_000;

export interface BoardTools {
  /** Calls a tool; false when the server answered that it refused or failed. */
  call(
    tool: string,
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<boolean>;
  close(): Promise<void>;
}

/** The first HTTP server a session names; the simulated agent uses no other. */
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

export async function connectBoardTools(
  server: HttpMcpServer,
  options: {
    readonly name: string;
    readonly version: string;
    readonly meta: Readonly<Record<string, string>>;
    readonly signal: AbortSignal;
  },
): Promise<BoardTools> {
  const { name, version, meta } = options;
  const client = new Client({ name, version }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: {
        headers: Object.fromEntries(server.headers.map((header) => [header.name, header.value])),
      },
    }),
    { signal: options.signal, timeout: callTimeoutMs },
  );
  return {
    call: async (tool, args, signal) => {
      const result = await client.callTool(
        { name: tool, arguments: { ...args }, _meta: { ...meta } },
        { signal, timeout: callTimeoutMs },
      );
      return result.isError !== true;
    },
    close: () => client.close(),
  };
}
