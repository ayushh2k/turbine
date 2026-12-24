const ZONE = /(Z|[+-]\d{2}:?\d{2})$/i;

/** SQLite's datetime('now') is UTC but says so nowhere, so `new Date` would read it as local time. */
export function parseDbTime(value: string): Date {
  return new Date(ZONE.test(value) ? value : `${value.replace(' ', 'T')}Z`);
}
