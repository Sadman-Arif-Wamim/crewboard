import { findViolations } from './boundaries/check.ts';
import { readWorkspace } from './boundaries/workspace.ts';

const packages = readWorkspace(process.cwd());
const violations = findViolations(packages);

for (const violation of violations) {
  console.error(`${violation.packageName}: ${violation.message}`);
}
if (violations.length > 0) {
  console.error(`\n${String(violations.length)} boundary violation(s).`);
  process.exitCode = 1;
} else {
  console.log(`Boundaries hold across ${String(packages.length)} workspace package(s).`);
}
