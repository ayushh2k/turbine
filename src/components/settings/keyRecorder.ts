import type { Action } from '../../state/keybindingManager';

export type RecordedKeys =
  | { kind: 'ignored' }
  | { kind: 'cancelled' }
  | { kind: 'needsModifier' }
  | { kind: 'conflict'; combo: string; usedBy: Action }
  | { kind: 'recorded'; combo: string };

const MODIFIER_KEYS = ['Control', 'Shift', 'Alt', 'Meta'];
const FUNCTION_KEY = /^F\d{1,2}$/;

/** Work out what a key press means while recording a new shortcut for `action`. */
export function recordKeys(
  e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>,
  action: Action,
  bindings: ReadonlyMap<Action, string>,
): RecordedKeys {
  if (MODIFIER_KEYS.includes(e.key)) return { kind: 'ignored' };

  const hasModifier = e.ctrlKey || e.metaKey || e.altKey;
  if (e.key === 'Escape' && !hasModifier && !e.shiftKey) return { kind: 'cancelled' };
  if (!hasModifier && !FUNCTION_KEY.test(e.key)) return { kind: 'needsModifier' };

  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push('Ctrl');
  if (e.shiftKey) parts.push('Shift');
  if (e.altKey) parts.push('Alt');

  let key = e.key;
  if (key === ' ') key = 'Space';
  if (key.length === 1) key = key.toUpperCase();
  parts.push(key);
  const combo = parts.join('+');

  for (const [other, used] of bindings) {
    if (other !== action && used.toLowerCase() === combo.toLowerCase()) {
      return { kind: 'conflict', combo, usedBy: other };
    }
  }
  return { kind: 'recorded', combo };
}
