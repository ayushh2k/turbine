export type DiffLineKind = 'add' | 'remove' | 'hunk' | 'meta' | 'context';

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
}

export const MAX_DIFF_LINES = 10_000;
const MAX_LINE_LENGTH = 2_000;

/** Classify the lines of a `git diff`, up to `maxLines`. */
export function parseDiff(
  diff: string,
  maxLines = MAX_DIFF_LINES,
): { lines: DiffLine[]; hiddenLines: number } {
  const texts = diff.split('\n');
  if (texts[texts.length - 1] === '') texts.pop();

  // A header runs from "diff --git" to the first "@@". Only there are "---" and "+++" file names.
  let inHeader = true;
  const lines = texts.slice(0, maxLines).map((text): DiffLine => {
    if (text.startsWith('diff --')) inHeader = true;
    if (text.startsWith('@@')) inHeader = false;
    return {
      kind: classify(text, inHeader),
      text: text.length > MAX_LINE_LENGTH ? `${text.slice(0, MAX_LINE_LENGTH)}…` : text,
    };
  });

  return { lines, hiddenLines: texts.length - lines.length };
}

function classify(text: string, inHeader: boolean): DiffLineKind {
  if (inHeader) {
    return text.startsWith('diff --') || text.startsWith('index') ? 'meta' : 'context';
  }
  if (text.startsWith('@@')) return 'hunk';
  if (text.startsWith('+')) return 'add';
  if (text.startsWith('-')) return 'remove';
  return 'context';
}
