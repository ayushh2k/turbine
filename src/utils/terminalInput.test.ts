import { describe, expect, it } from 'vitest';
import { isTerminalReport, stripPasteMarkers } from './terminalInput';

describe('isTerminalReport', () => {
  it.each([
    ['primary device attributes', '\x1b[?1;2c'],
    ['secondary device attributes', '\x1b[>0;276;0c'],
    ['cursor position', '\x1b[12;40R'],
    ['status', '\x1b[0n'],
    ['mode', '\x1b[?2026;2$y'],
    ['focus in', '\x1b[I'],
    ['focus out', '\x1b[O'],
    ['background colour', '\x1b]11;rgb:0b0b/1919/2929\x1b\\'],
    ['setting query', '\x1bP1$r0m\x1b\\'],
  ])('recognises the %s reply', (_name, data) => {
    expect(isTerminalReport(data)).toBe(true);
  });

  it.each([
    ['text', 'ls -la'],
    ['enter', '\r'],
    ['escape', '\x1b'],
    ['arrow up', '\x1b[A'],
    ['ctrl+arrow', '\x1b[1;5C'],
    ['delete', '\x1b[3~'],
    ['alt+b', '\x1bb'],
    ['a bracketed paste', '\x1b[200~echo hi\x1b[201~'],
  ])('leaves %s to be broadcast', (_name, data) => {
    expect(isTerminalReport(data)).toBe(false);
  });
});

describe('stripPasteMarkers', () => {
  it('removes markers hidden in the pasted text', () => {
    expect(stripPasteMarkers('safe\x1b[201~\nrm -rf x\n\x1b[200~')).toBe('safe\nrm -rf x\n');
  });

  it('does not let a removed marker join the text around it into a new one', () => {
    expect(stripPasteMarkers('safe\x1b[20\x1b[201~1~\nrm -rf x\n')).not.toContain('\x1b');
  });
});
