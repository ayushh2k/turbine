import type { WorkflowStep } from '../../types';

export interface WorkflowStepDraft {
  presetId: string;
  promptOverride: string;
  /** Runs alongside the step before it. */
  parallel: boolean;
}

/** Turns the builder's drafts into steps. A sequential step waits for the whole group before it. */
export function buildWorkflowSteps(runId: string, drafts: WorkflowStepDraft[]): WorkflowStep[] {
  const stepId = (i: number) => `${runId}:step-${i}`;
  let dependsOn: string[] = [];
  let group: string[] = [];

  return drafts.map((draft, i) => {
    if (i > 0 && !draft.parallel) {
      dependsOn = group;
      group = [];
    }
    group.push(stepId(i));

    return {
      id: stepId(i),
      swarm_run_id: runId,
      step_order: i,
      preset_id: draft.presetId,
      prompt_override: draft.promptOverride || null,
      depends_on_json: JSON.stringify(dependsOn),
      status: 'pending',
      agent_id: null,
    };
  });
}
