// get_ticket and list_dependencies (P1-29), over MCP.
import { listAgentDependencies, readAgentTicket } from '@crewboard/app';
import { TicketId, type Result } from '@crewboard/kernel';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { apiTicketStatus } from '../routes/ticket-body.ts';
import { answerCall, offers, type AgentCaller, type AgentToolDeps } from './tool-call.ts';

/** An ID the kernel's parser accepts, so a tool never sees one that does not parse. */
const ticketIdSchema = z
  .string()
  .refine((value) => TicketId.parse(value).ok, 'must be a lowercase UUIDv7');

const readInput = z.strictObject({
  ticket_id: ticketIdSchema
    .optional()
    .describe('Defaults to the ticket you are working on, the only one you may read.'),
});

const keyField = z.string().describe('What people call the ticket, such as DEMO-12.');

const ticketOutput = z.object({
  id: z.string(),
  key: keyField,
  title: z.string(),
  description: z.string(),
  acceptance_criteria: z
    .array(z.string())
    .describe('What must be true of the finished work. Empty when the ticket names none.'),
  lane: z.string(),
  status: z.string(),
  waits_for: z.array(z.string()).describe('IDs of the tickets it waits for.'),
});

const dependenciesOutput = z.object({
  dependencies: z.array(
    z.object({
      id: z.string(),
      key: keyField,
      title: z.string(),
      lane: z.string(),
      status: z.string(),
    }),
  ),
});

function valueOf<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error('A tool ran with an ID its schema refuses.');
  }
  return result.value;
}

export function registerReadTools(
  server: McpServer,
  deps: AgentToolDeps,
  caller: AgentCaller,
): void {
  const readDeps = {
    clock: deps.clock,
    tracer: deps.tracer,
    jobs: deps.stageJobReader,
    log: deps.log,
    tickets: deps.ticketReader,
    dependencies: deps.dependencyReader,
  };
  const readOf = (input: z.output<typeof readInput>) => ({
    capability: caller.capability,
    traceId: deps.traceId(),
    ticketId: input.ticket_id === undefined ? undefined : valueOf(TicketId.parse(input.ticket_id)),
  });

  // Listed only to a run whose capability carries it.
  if (offers(caller, 'get_ticket')) {
    server.registerTool(
      'get_ticket',
      {
        title: 'Get the ticket',
        description:
          'Reads the ticket you are working on: what it asks for, its acceptance criteria, its lane and status.',
        inputSchema: readInput,
        outputSchema: ticketOutput,
        annotations: { readOnlyHint: true },
      },
      (input, context) =>
        answerCall(
          caller,
          'get_ticket',
          context,
          () => readAgentTicket(readDeps, readOf(input), caller.signal),
          ({ ticket, blockerIds }): z.input<typeof ticketOutput> => ({
            id: ticket.id,
            key: ticket.key,
            title: ticket.title,
            description: ticket.description,
            acceptance_criteria: [...ticket.acceptanceCriteria],
            lane: ticket.lane,
            status: apiTicketStatus[ticket.status],
            waits_for: [...blockerIds],
          }),
        ),
    );
  }

  // Listed only to a run whose capability carries it.
  if (offers(caller, 'list_dependencies')) {
    server.registerTool(
      'list_dependencies',
      {
        title: 'List dependencies',
        description: 'Lists the tickets your ticket waits for, with their titles and status.',
        inputSchema: readInput,
        outputSchema: dependenciesOutput,
        annotations: { readOnlyHint: true },
      },
      (input, context) =>
        answerCall(
          caller,
          'list_dependencies',
          context,
          () => listAgentDependencies(readDeps, readOf(input), caller.signal),
          (dependencies): z.input<typeof dependenciesOutput> => ({
            dependencies: dependencies.map(({ id, key, title, lane, status }) => ({
              id,
              key,
              title,
              lane,
              status: apiTicketStatus[status],
            })),
          }),
        ),
    );
  }
}
