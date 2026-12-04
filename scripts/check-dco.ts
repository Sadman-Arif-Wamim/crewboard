import { execFileSync } from 'node:child_process';
import { findUnsignedCommits, gitLogFormat, parseGitLog } from './dco/check.ts';

const range = process.argv[2];
if (range === undefined || !range.includes('..')) {
  console.error('Usage: pnpm check:dco <base>..<head>');
  process.exit(2);
}

const output = execFileSync('git', ['log', '--no-merges', `--format=${gitLogFormat}`, range], {
  encoding: 'utf8',
  timeout: 30_000,
  maxBuffer: 64 * 1024 * 1024,
});
const commits = parseGitLog(output);
const violations = findUnsignedCommits(commits);

for (const violation of violations) {
  console.error(`${violation.sha.slice(0, 12)} ${violation.subject}: ${violation.message}`);
}
if (violations.length > 0) {
  console.error(
    `\n${String(violations.length)} commit(s) fail the DCO check. Sign them off with` +
      ` git rebase --signoff <base>, then force-push the branch.`,
  );
  process.exitCode = 1;
} else {
  console.log(`All ${String(commits.length)} commit(s) are signed off.`);
}
