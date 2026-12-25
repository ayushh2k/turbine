interface NumberInputRules {
  min: number;
  max: number;
  /** Used when the text is not a number or is below `min`. */
  fallback: number;
}

/** Read a whole number typed by the user, capped at `max`. */
export function readNumberInput(text: string, { min, max, fallback }: NumberInputRules): number {
  const parsed = parseInt(text, 10);
  return Number.isNaN(parsed) || parsed < min ? fallback : Math.min(parsed, max);
}
