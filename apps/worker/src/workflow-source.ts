import { fileURLToPath } from 'node:url';
import type { WorkerOptions } from '@temporalio/worker';

/** The workflows' entry point, which `bundle-workflows.ts` bundles for the image. */
export const workflowsPath = fileURLToPath(new URL('./workflows/index.ts', import.meta.url));

/**
 * Where the worker gets its workflows: the bundle the image was built with or, without one, the
 * source, which Temporal bundles while the worker starts.
 */
export function workflowSource(
  bundlePath: string | undefined,
): Pick<WorkerOptions, 'workflowBundle' | 'workflowsPath'> {
  return bundlePath === undefined
    ? { workflowsPath }
    : { workflowBundle: { codePath: bundlePath } };
}
