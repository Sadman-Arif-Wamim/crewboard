// Bundles the workflows into one file, for the worker's image: `node src/bundle-workflows.ts
// <file>`. Workflow code is replayed for as long as a ticket runs, so an image holds exactly one
// version of it, made when the image is built rather than every time a worker starts (ADR 0033).
import { writeFile } from 'node:fs/promises';
import { bundleWorkflowCode } from '@temporalio/worker';
import { workflowInterceptorModules } from './tracing.ts';
import { workflowsPath } from './workflow-source.ts';

const [target] = process.argv.slice(2);
if (target === undefined) {
  process.stderr.write('Usage: node src/bundle-workflows.ts <file>\n');
  process.exit(1);
}
const { code } = await bundleWorkflowCode({
  workflowsPath,
  workflowInterceptorModules: [...workflowInterceptorModules],
});
await writeFile(target, code);
