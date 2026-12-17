import { describe, expect, it } from 'vitest';
import { defaultPipeline } from './default-pipeline.ts';
import { stageRole } from './stage-roles.ts';

describe('stageRole', () => {
  it('takes an agent stage named qa as the check, and any other agent stage as a build', () => {
    expect(defaultPipeline.stages.map(stageRole)).toEqual(['build', 'qa', 'human', 'merge']);
  });

  it('goes by the kind first: a human stage named qa is still a person’s', () => {
    const [, qa, review] = defaultPipeline.stages;
    if (qa === undefined || review === undefined) {
      throw new Error('The default pipeline has a qa and a review stage.');
    }
    expect(stageRole({ kind: 'human', name: qa.name })).toBe('human');
    expect(stageRole({ kind: 'agent', name: review.name })).toBe('build');
  });
});
