// A copy of the example pipeline with its cooldown timer removed: the kind of change that breaks
// runs already in flight. The replay test uses it to show that replay catches such a change.
import { condition, defineSignal, proxyActivities, setHandler } from '@temporalio/workflow';
import type { ExampleActivities } from '../../activities/example-activities.ts';
import type {
  ExamplePipelineInput,
  ExamplePipelineResult,
} from '../../workflows/example-pipeline.ts';
import { gateTimeoutMs } from '../../workflows/example-pipeline.ts';

const approveSignal = defineSignal('approve');
const { runStage } = proxyActivities<ExampleActivities>({ startToCloseTimeout: '10 minutes' });

export async function examplePipeline(input: ExamplePipelineInput): Promise<ExamplePipelineResult> {
  let approved = false;
  setHandler(approveSignal, () => {
    approved = true;
  });
  const report = await runStage({ ticketId: input.ticketId, stage: 'build' });
  const approvedInTime = await condition(() => approved, gateTimeoutMs);
  return approvedInTime ? { kind: 'approved', report } : { kind: 'gate-expired', report };
}
