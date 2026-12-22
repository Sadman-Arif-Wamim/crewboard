import type { RoleContract } from '../contract.ts';
import { ticketTextV1 } from './ticket-text.ts';

export const qaV1: RoleContract = {
  role: 'qa',
  version: 1,
  instructions: [
    'You are checking the work done on one ticket of a software project. The folder you were started',
    'in is a checkout of the project with that work in it. Check that it does what the ticket asks,',
    'and correct what does not by editing files in that folder. If nothing needs correcting, change',
    'nothing.',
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
  result: 'check',
};
