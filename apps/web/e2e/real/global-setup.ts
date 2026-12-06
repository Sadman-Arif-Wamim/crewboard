import { spawn } from 'node:child_process';
import { join } from 'node:path';

// Starts the whole Compose stack, the server and the worker included, before the end-to-end
// tests, then waits until every service is ready. On a stack that is already up, `docker compose
// up` only rebuilds what changed, so CI's own start of the stack is reused. The stack is left
// running afterwards; CI removes it, and locally `docker compose down` does.

const repositoryRoot = join(import.meta.dirname, '..', '..', '..', '..');
const composeFile = 'deploy/compose/compose.yaml';

/** Building both images from scratch is the slow part. */
const startTimeoutMs = 20 * 60_000;
/** wait-healthy.sh gives up after its own 300 seconds; this only guards against a hang. */
const waitTimeoutMs = 6 * 60_000;

/** Runs a command from the repository root, with its output shown, and fails on a nonzero exit. */
function run(command: string, args: readonly string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: repositoryRoot,
      env: { ...process.env, COMPOSE_FILE: composeFile },
      stdio: 'inherit',
      timeout: timeoutMs,
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      const reason = signal === null ? `exit status ${String(code)}` : `signal ${signal}`;
      reject(new Error(`${command} ${args.join(' ')} failed with ${reason}.`));
    });
  });
}

export default async function startStack(): Promise<void> {
  await run('docker', ['compose', 'up', '--detach', '--build'], startTimeoutMs);
  await run('sh', ['deploy/compose/wait-healthy.sh'], waitTimeoutMs);
}
