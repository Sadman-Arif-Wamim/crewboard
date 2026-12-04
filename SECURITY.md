# Security policy

crewboard runs AI agents against people's code, so we take security reports seriously and are grateful for them.

## Supported versions

crewboard has not had a release yet. Only the `main` branch receives security fixes. This section will list supported releases once there are any.

## Report a vulnerability

**Do not open a public issue, discussion or pull request for a vulnerability.**

Report it privately through GitHub:

1. Go to the repository's **Security** tab.
2. Click **Report a vulnerability**, or open [the advisory form](../../security/advisories/new) directly.
3. Fill in the form and submit it. Only you and the maintainers can see it.

Please include:

- what the vulnerability is and what an attacker could do with it;
- the commit or version you tested;
- steps to reproduce it, or a proof of concept;
- any logs or output, with secrets and personal data removed.

## What happens next

- We acknowledge your report **within 7 days**.
- We send you an assessment **within 30 days**: whether we confirm the problem, how severe it is, and our plan to fix it.
- We keep you informed while we work on a fix, and agree with you on a date to disclose it.
- We publish a GitHub security advisory when the fix is released, and credit you unless you would rather stay anonymous.

Please give us the chance to fix the problem before you disclose it anywhere else.

## Scope

In scope is the code in this repository, including problems such as:

- an agent or runner exceeding the authority of its capability token (ADR 0011), or widening an attenuated token;
- a runner or agent reaching Postgres or Temporal directly instead of only through the API;
- the server accepting a write with a stale fencing token (ADR 0008);
- one organization reading or changing another's data;
- an event log edit that the hash chain fails to detect (ADR 0009);
- secrets or personal data leaking into logs, traces or events;
- untrusted input such as ticket text, repository files or agent output reaching a shell, SQL or a prompt that carries authority.

Out of scope:

- vulnerabilities in third-party agents, models or services, which should go to their maintainers;
- prompt injection that stays within the authority the affected run was legitimately given;
- reports from automated scanners without a demonstrated impact.
