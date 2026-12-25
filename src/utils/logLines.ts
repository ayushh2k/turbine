/** Newest part of one read that gets decoded; the rest would be dropped anyway. */
const MAX_READ_BYTES = 512_000;
const MAX_LINE_CHARS = 64 * 1024;

/** Turns the raw output of one log source into whole lines, wherever the reads cut it. */
export class LogLineReader {
  private decoder = new TextDecoder();
  private partial = '';
  private skipsToNextLine = false;

  /** Returns the lines that `bytes` completes. */
  push(bytes: Uint8Array): string[] {
    let newest = bytes;
    if (bytes.length > MAX_READ_BYTES) {
      newest = bytes.subarray(bytes.length - MAX_READ_BYTES);
      this.decoder = new TextDecoder();
      this.partial = '';
      this.skipsToNextLine = true;
    }

    const lines = (this.partial + this.decoder.decode(newest, { stream: true })).split('\n');
    this.partial = lines.pop() ?? '';
    if (this.skipsToNextLine) {
      if (lines.length === 0) {
        this.partial = '';
        return [];
      }
      lines.shift();
      this.skipsToNextLine = false;
    }
    if (this.partial.length > MAX_LINE_CHARS) lines.push(...this.takePartialLine());
    return lines;
  }

  /** Returns the text after the last line break, if any, and forgets it. */
  takePartialLine(): string[] {
    const line = this.partial;
    this.partial = '';
    return line === '' ? [] : [line];
  }
}

/** Returns the end of `lines` that stays within both limits. */
export function keepNewest<T extends { text: string }>(
  lines: T[],
  maxLines: number,
  maxChars: number,
): T[] {
  let first = lines.length;
  let chars = 0;
  while (first > 0 && lines.length - first < maxLines) {
    chars += lines[first - 1].text.length;
    if (chars > maxChars) break;
    first--;
  }
  return first === 0 ? lines : lines.slice(first);
}
