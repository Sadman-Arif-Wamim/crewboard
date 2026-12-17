import { assertNever } from '@crewboard/kernel';
import type { Stage } from './spec.ts';

/** The name that makes an agent stage the one that checks the work instead of building it. */
export const qaStageName = 'qa';

/**
 * What a stage does for its ticket. An agent stage named `qa` checks the work; every other agent
 * stage builds it.
 */
export type StageRole = 'build' | 'qa' | 'human' | 'merge';

/** The stage's role, from its kind and name. */
export function stageRole(stage: Pick<Stage, 'kind' | 'name'>): StageRole {
  switch (stage.kind) {
    case 'agent':
      return stage.name === qaStageName ? 'qa' : 'build';
    case 'human':
    case 'merge':
      return stage.kind;
    default:
      return assertNever(stage.kind);
  }
}
