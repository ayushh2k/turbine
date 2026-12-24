import type { CommandBlock } from '../types';

/**
 * OSC 133 markers that shells print around each command:
 *   A: prompt start, B: command input start, C: output start, D;{exitCode}: finished
 */
const MARKER = /\x1b\]133;([A-D])(?:;([^\x07\x1b]*))?(?:\x07|\x1b\\)/g;
const UNFINISHED_MARKER = /\x1b(?:\][^\x07\x1b]*\x1b?)?$/;
const MAX_MARKER_CHARS = 256;
const MAX_COMMAND_CHARS = 4096;

interface OpenBlock {
  startLine: number;
  command: string;
  capturing: boolean;
}

function cleanCommand(raw: string): string {
  return raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .trim();
}

/** Finds commands in terminal output as it streams, without keeping the output. */
export class CommandBlockParser {
  private line = 0;
  private carry = '';
  private open: OpenBlock | null = null;

  /** Consumes the next piece of output and returns the commands that finished in it. */
  push(text: string): CommandBlock[] {
    const data = this.carry + text;
    const finished: CommandBlock[] = [];
    let position = 0;
    for (const match of data.matchAll(MARKER)) {
      this.consume(data.slice(position, match.index));
      position = match.index + match[0].length;
      const block = this.mark(match[1], match[2]);
      if (block) finished.push(block);
    }

    // The output may end inside a marker that the next piece completes.
    const cut = UNFINISHED_MARKER.exec(data.slice(position).slice(-MAX_MARKER_CHARS));
    const end = data.length - (cut?.[0].length ?? 0);
    this.consume(data.slice(position, end));
    this.carry = data.slice(end);
    return finished;
  }

  private consume(text: string): void {
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) this.line++;
    if (this.open?.capturing && this.open.command.length < MAX_COMMAND_CHARS) {
      this.open.command = (this.open.command + text).slice(0, MAX_COMMAND_CHARS);
    }
  }

  private mark(type: string, param: string | undefined): CommandBlock | null {
    if (type === 'A') {
      this.open = { startLine: this.line, command: '', capturing: false };
      return null;
    }
    if (!this.open) return null;
    if (type !== 'D') {
      this.open.capturing = type === 'B';
      return null;
    }
    const exitCode = Number.parseInt(param ?? '', 10);
    const block: CommandBlock = {
      id: crypto.randomUUID(),
      command: cleanCommand(this.open.command),
      startLine: this.open.startLine,
      endLine: this.line,
      exitCode: Number.isNaN(exitCode) ? null : exitCode,
      collapsed: false,
    };
    this.open = null;
    return block;
  }
}
