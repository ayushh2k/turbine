const SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;

const IS_WINDOWS = typeof navigator !== 'undefined' && navigator.userAgent.includes('Windows');

/**
 * Quotes a value as one shell word for sh, bash, zsh and fish.
 * Quotes and backslashes go outside the quotes, because fish treats `\` as an escape inside them.
 */
export function shellQuote(value: string, windows = IS_WINDOWS): string {
  if (SAFE.test(value)) return value;
  // cmd.exe cannot hold a double quote or a line break inside quotes.
  if (windows) return `"${value.replace(/"/g, "'").replace(/[\r\n]+/g, ' ')}"`;
  return `'${value.replace(/['\\]/g, (char) => `'\\${char}'`)}'`;
}

/** Quotes a path, lets the shell expand a leading `~/` and keeps a leading `-` from being an option. */
export function shellQuotePath(path: string): string {
  if (path.startsWith('-')) return shellQuotePath(`./${path}`);
  return path.startsWith('~/') ? `~/${path.length > 2 ? shellQuote(path.slice(2)) : ''}` : shellQuote(path);
}

/** Whether a name holds control characters, which a terminal acts on even inside quotes. */
export function hasControlCharacters(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u001f\u007f-\u009f]/.test(value);
}
