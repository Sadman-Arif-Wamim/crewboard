import type { RoleContract } from '../contract.ts';
import { projectTextV1 } from './project-text.ts';
import { ticketTextV1 } from './ticket-text.ts';

export const builderV1: RoleContract = {
  role: 'builder',
  version: 1,
  instructions: [
    'You are working on one ticket of a software project. The folder you were started in is a',
    'checkout of the project. Make the change the ticket asks for by editing files in that folder.',
    ...ticketTextV1,
  ].join('\n'),
  tools: [
    'get_ticket',
    'list_dependencies',
    'post_progress',
    'attach_artifact',
    'request_review',
    'ask_human',
  ],
  permissions: { changeFiles: true, runCommands: false, useNetwork: false },
  result: 'change',
};

/** Adds the summary of the project (ADR 0055). */
export const builderV2: RoleContract = {
  role: 'builder',
  version: 2,
  instructions: [
    'You are working on one ticket of a software project. The folder you were started in is a',
    'checkout of the project. Make the change the ticket asks for by editing files in that folder.',
    ...projectTextV1,
    ...ticketTextV1,
  ].join('\n'),
  tools: [
    'get_ticket',
    'list_dependencies',
    'post_progress',
    'attach_artifact',
    'request_review',
    'ask_human',
    'get_project_summary',
  ],
  permissions: { changeFiles: true, runCommands: false, useNetwork: false },
  result: 'change',
};
