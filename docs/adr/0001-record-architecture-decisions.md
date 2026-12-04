# 1. Record architecture decisions

- Status: Accepted
- Date: 2026-12-04

## Context

crewboard will make decisions that shape it for years: languages, storage, how agents connect, how work flows. Contributors who join later, and reviewers reading a pull request, need to know not only what was chosen but why, and what was rejected.

## Decision

We record every significant architecture decision as a short Markdown file in `docs/adr/`, numbered in order. Each record has the same sections as this one: context, decision, consequences and alternatives considered.

A record is written in the same pull request that makes the decision. A decision that is later replaced is marked `Superseded by` with a link to the new record. Records are never deleted.

## Consequences

- A reviewer can check a change against the decisions it touches.
- Reversing a decision is a visible, deliberate act rather than drift.
- Writing a record takes a few minutes per decision. Small, local choices that are easy to undo do not need one.

## Alternatives considered

- **Decisions in pull request descriptions only.** They are hard to find later and are not tied to the code that depends on them.
- **A single design document.** It goes stale, and it hides when and why each decision changed.
