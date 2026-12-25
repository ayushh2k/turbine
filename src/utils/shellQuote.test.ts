import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { hasControlCharacters, shellQuote, shellQuotePath } from './shellQuote';

const SHELLS = ['/bin/sh', '/bin/bash', '/bin/zsh', '/opt/homebrew/bin/fish', '/usr/bin/fish'].filter(existsSync);

const HOSTILE = [
  '$(echo SUB)', '`echo TICK`', '$HOME', 'a b', "it's", "\\'; echo OUT; '", 'end\\', 'two\\\\slashes',
  '"double"', 'a; echo B', 'line1\nline2', 'Fix it!', '*', '-n', '', '[id].tsx', '~/x',
];

describe.skipIf(process.platform === 'win32').each(SHELLS)('shellQuote in %s', (shell) => {
  it.each(HOSTILE)('passes %j through unchanged', (value) => {
    const out = execFileSync(shell, ['-c', `printf '[%s]' ${shellQuote(value)}`], { encoding: 'utf8' });
    expect(out).toBe(`[${value}]`);
  });

  it('expands only the leading ~/ of a path', () => {
    const out = execFileSync(shell, ['-c', `printf '[%s]' ${shellQuotePath('~/my app/$(id).log')}`], { encoding: 'utf8' });
    expect(out).toBe(`[${homedir()}/my app/$(id).log]`);
  });
});

it('leaves ordinary words readable', () => {
  expect(shellQuote('/var/log/app-1.log')).toBe('/var/log/app-1.log');
  expect(shellQuotePath('~/')).toBe('~/');
});

it('spots names that would act on the terminal', () => {
  expect(hasControlCharacters('a\nrm -rf x')).toBe(true);
  expect(hasControlCharacters('a\u001b[201~b')).toBe(true);
  expect(hasControlCharacters('résumé $(id).md')).toBe(false);
});

it('keeps a quote or line break from ending a cmd.exe word', () => {
  expect(shellQuote('say "hi" & calc\nnext', true)).toBe('"say \'hi\' & calc next"');
});

it('does not turn a path into an option', () => {
  expect(shellQuotePath('-n')).toBe('./-n');
});
