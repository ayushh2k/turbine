import { describe, expect, it } from 'vitest';
import { buildWorkflowSteps } from './workflowSteps';

const S = false;
const P = true;

function drafts(...parallel: boolean[]) {
  return parallel.map((isParallel) => ({ presetId: 'preset', promptOverride: '', parallel: isParallel }));
}

/** Per step, the positions of the steps it waits for. */
function waitsFor(...parallel: boolean[]): number[][] {
  const steps = buildWorkflowSteps('run', drafts(...parallel));
  return steps.map((step) => {
    const ids: string[] = JSON.parse(step.depends_on_json);
    return ids.map((id) => steps.findIndex((other) => other.id === id)).sort();
  });
}

describe('buildWorkflowSteps', () => {
  it('gives the steps of two runs different ids', () => {
    const ids = ['run-a', 'run-b'].flatMap((run) =>
      buildWorkflowSteps(run, drafts(S, S, S)).map((step) => step.id),
    );
    expect(new Set(ids).size).toBe(6);
  });

  it('chains sequential steps', () => {
    expect(waitsFor(S, S, S)).toEqual([[], [0], [1]]);
  });

  it('starts a parallel step together with the step before it', () => {
    expect(waitsFor(S, S, P)).toEqual([[], [0], [0]]);
    expect(waitsFor(S, S, P, P)).toEqual([[], [0], [0], [0]]);
  });

  it('makes a sequential step wait for the whole group before it', () => {
    expect(waitsFor(S, S, P, S)).toEqual([[], [0], [0], [1, 2]]);
    expect(waitsFor(S, P, S, P)).toEqual([[], [], [0, 1], [0, 1]]);
  });

  it('starts a first step marked parallel right away', () => {
    expect(waitsFor(P, S)).toEqual([[], [0]]);
  });
});
