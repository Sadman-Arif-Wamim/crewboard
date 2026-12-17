// The ticket pipeline with a pause added before its first step: the kind of change that breaks runs
// already in flight. The replay test uses it to show that replay catches such a change.
import { sleep } from '@temporalio/workflow';
import {
  ticketPipeline as currentPipeline,
  type TicketPipelineInput,
  type TicketPipelineResult,
} from '../../workflows/ticket-pipeline.ts';

export async function ticketPipeline(input: TicketPipelineInput): Promise<TicketPipelineResult> {
  await sleep('1 second');
  return currentPipeline(input);
}
