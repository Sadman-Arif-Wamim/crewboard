# 6. Licence

- Status: Proposed
- Date: 2026-12-04

## Context

crewboard is open source and should attract users and contributors. It should also be able to become a company later, offering a hosted version and paid features, without having to relicense code that contributors wrote.

## Proposed decision

- The core is licensed under **Apache-2.0**.
- Any future paid features live in a separate `ee/` folder under a commercial licence. Nothing in `ee/` is needed to run the open-source core.
- Contributors sign off their commits under the **Developer Certificate of Origin** (`git commit -s`). No contributor licence agreement is required, because the core never needs relicensing.

## Consequences

- Companies can adopt and modify crewboard with no legal review beyond a standard permissive licence, and Apache-2.0 includes a patent grant.
- A cloud provider could legally offer crewboard as a hosted service. The defence is being the best-run hosted version, plus the features in `ee/`.

## Alternatives considered

- **AGPL-3.0.** It stops others from offering a modified hosted version without sharing their changes, but many companies forbid AGPL software, which slows adoption.
- **Business Source Licence.** Protects a future company strongly, but is not an open-source licence, which undermines the project's main appeal to contributors.

## Open

The project owner decides between Apache-2.0 and AGPL-3.0. When decided, this record's status changes to Accepted and the `LICENSE` file is added.
