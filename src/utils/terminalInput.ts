// Answers xterm.js sends on its own when a program queries the terminal: device
// attributes, cursor position, mode, colour and focus reports.
const TERMINAL_REPORT =
  /^\x1b(?:\[[?>=]?[\d;:]*(?:\$y|[cnRtu])|\[[IO]|\][\d;]+[^\x07\x1b]*(?:\x07|\x1b\\)|P[^\x1b]*\x1b\\)$/;

/** True for data the terminal produced itself, which only the asking program should get. */
export function isTerminalReport(data: string): boolean {
  return TERMINAL_REPORT.test(data);
}

/**
 * Removes the markers that would let pasted text end the paste early and run as typed.
 * No escape character stays, or the pieces left over could form a new marker.
 */
export function stripPasteMarkers(text: string): string {
  return text.replace(/\x1b(?:\[20[01]~)?/g, '');
}
