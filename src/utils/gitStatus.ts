import { invoke } from '@tauri-apps/api/core';

const GIT_STATUSES = ['new', 'modified', 'deleted', 'renamed'] as const;

export type GitStatus = (typeof GIT_STATUSES)[number];

/** Status of each changed file by relative path. Empty when the folder has no git. */
export async function loadGitStatuses(rootPath: string): Promise<Map<string, GitStatus>> {
  const statuses = new Map<string, GitStatus>();
  try {
    const result = await invoke<Record<string, string>>('git_status', { path: rootPath });
    for (const [file, name] of Object.entries(result)) {
      const status = GIT_STATUSES.find((known) => known === name);
      if (status) statuses.set(file, status);
    }
  } catch {
    // git not available or not a git repo
  }
  return statuses;
}
