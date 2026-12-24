type UnsavedCheck = (paneId: string) => boolean;

const checks = new Set<UnsavedCheck>();

/** Lets a viewer report which of its panes would lose edits when closed. Returns the undo. */
export function registerUnsavedCheck(check: UnsavedCheck): () => void {
  checks.add(check);
  return () => void checks.delete(check);
}

export function paneHasUnsavedChanges(paneId: string): boolean {
  return [...checks].some((check) => check(paneId));
}
