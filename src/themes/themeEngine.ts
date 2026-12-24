import { invoke } from '@tauri-apps/api/core';
import type { ThemeDef } from '../types';
import { builtinThemes } from './builtinThemes';

const themeRegistry = new Map<string, ThemeDef>();
const defaultTheme = builtinThemes[0];

// Register all built-in themes
for (const theme of builtinThemes) {
  themeRegistry.set(theme.id, theme);
}

/**
 * Get all available themes (built-in + custom).
 */
export function getAllThemes(): ThemeDef[] {
  return Array.from(themeRegistry.values());
}

/**
 * Get a theme by ID.
 */
export function getTheme(id: string): ThemeDef | undefined {
  return themeRegistry.get(id);
}

/**
 * Register a custom theme (e.g. loaded from JSON).
 */
export function registerCustomTheme(theme: ThemeDef): void {
  themeRegistry.set(theme.id, theme);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/** Take the known colours from `source`, and the default for any that is missing. */
function fillColors(
  source: Record<string, unknown>,
  defaults: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(defaults).map(([key, fallback]) => {
      const color = source[key];
      return [key, isNonEmptyString(color) ? color : fallback];
    }),
  );
}

function parseTheme(value: unknown): ThemeDef {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value.id) ||
    !isNonEmptyString(value.name) ||
    !isRecord(value.colors)
  ) {
    throw new Error('Invalid theme JSON: missing required fields (id, name, colors)');
  }

  const { terminal, codeViewer, ...colors } = value.colors;
  if (!isRecord(terminal)) {
    throw new Error('Invalid theme JSON: missing the colors.terminal group');
  }
  if (!isRecord(codeViewer)) {
    throw new Error('Invalid theme JSON: missing the colors.codeViewer group');
  }

  const defaults = defaultTheme.colors;
  const color = (key: 'background' | 'foreground' | 'accent' | 'tabBar' | 'paneBorder') => {
    const own = colors[key];
    return isNonEmptyString(own) ? own : defaults[key];
  };
  return {
    id: value.id,
    name: value.name,
    colors: {
      background: color('background'),
      foreground: color('foreground'),
      accent: color('accent'),
      tabBar: color('tabBar'),
      paneBorder: color('paneBorder'),
      terminal: fillColors(terminal, defaults.terminal),
      codeViewer: fillColors(codeViewer, defaults.codeViewer),
    },
  };
}

/**
 * Load a custom theme from a JSON string.
 */
export function loadCustomThemeJson(json: string): ThemeDef {
  const theme = parseTheme(JSON.parse(json));
  registerCustomTheme(theme);
  return theme;
}

export async function loadPersistedThemes(): Promise<void> {
  const themes = await invoke<Array<{ theme_json: string }>>('load_themes');
  for (const theme of themes) {
    try {
      loadCustomThemeJson(theme.theme_json);
    } catch {
      // Ignore malformed saved themes so startup stays resilient.
    }
  }
}

export async function persistCustomTheme(theme: ThemeDef, themeJson?: string): Promise<void> {
  await invoke('save_theme', {
    theme: {
      id: theme.id,
      name: theme.name,
      theme_json: themeJson ?? JSON.stringify(theme),
    },
  });
}

/**
 * Apply a theme by setting CSS custom properties on the document root.
 * Applies the default theme and returns false when the theme does not exist.
 */
export function applyTheme(themeId: string): boolean {
  const theme = themeRegistry.get(themeId);

  const root = document.documentElement;
  const { colors } = theme ?? defaultTheme;

  // Core UI colors
  root.style.setProperty('--color-bg', colors.background);
  root.style.setProperty('--color-fg', colors.foreground);
  root.style.setProperty('--color-accent', colors.accent);
  root.style.setProperty('--tab-bar-bg', colors.tabBar);
  root.style.setProperty('--pane-border', colors.paneBorder);

  // Terminal ANSI colors
  const termColors = colors.terminal;
  root.style.setProperty('--term-black', termColors.black);
  root.style.setProperty('--term-red', termColors.red);
  root.style.setProperty('--term-green', termColors.green);
  root.style.setProperty('--term-yellow', termColors.yellow);
  root.style.setProperty('--term-blue', termColors.blue);
  root.style.setProperty('--term-magenta', termColors.magenta);
  root.style.setProperty('--term-cyan', termColors.cyan);
  root.style.setProperty('--term-white', termColors.white);
  root.style.setProperty('--term-bright-black', termColors.brightBlack);
  root.style.setProperty('--term-bright-red', termColors.brightRed);
  root.style.setProperty('--term-bright-green', termColors.brightGreen);
  root.style.setProperty('--term-bright-yellow', termColors.brightYellow);
  root.style.setProperty('--term-bright-blue', termColors.brightBlue);
  root.style.setProperty('--term-bright-magenta', termColors.brightMagenta);
  root.style.setProperty('--term-bright-cyan', termColors.brightCyan);
  root.style.setProperty('--term-bright-white', termColors.brightWhite);
  root.style.setProperty('--term-foreground', termColors.foreground);
  root.style.setProperty('--term-background', termColors.background);
  root.style.setProperty('--term-cursor', termColors.cursor);

  // Derived UI surface colors
  root.style.setProperty('--pane-bg', colors.background);
  root.style.setProperty('--color-bg-secondary', colors.tabBar);
  root.style.setProperty('--color-bg-alt', `rgba(255, 255, 255, 0.02)`);
  root.style.setProperty('--color-border', `rgba(255, 255, 255, 0.08)`);
  root.style.setProperty('--tab-bar-tab-active-bg', colors.paneBorder);

  // Code viewer colors
  const cvColors = colors.codeViewer;
  root.style.setProperty('--cv-bg', cvColors.background);
  root.style.setProperty('--cv-fg', cvColors.foreground);
  root.style.setProperty('--cv-line-number', cvColors.lineNumber);

  return theme !== undefined;
}

/**
 * Get the xterm.js theme object from a ThemeDef for direct terminal configuration.
 */
export function getXtermTheme(themeId: string) {
  const theme = themeRegistry.get(themeId);
  if (!theme) return undefined;

  const t = theme.colors.terminal;
  return {
    background: t.background,
    foreground: t.foreground,
    cursor: t.cursor,
    black: t.black,
    red: t.red,
    green: t.green,
    yellow: t.yellow,
    blue: t.blue,
    magenta: t.magenta,
    cyan: t.cyan,
    white: t.white,
    brightBlack: t.brightBlack,
    brightRed: t.brightRed,
    brightGreen: t.brightGreen,
    brightYellow: t.brightYellow,
    brightBlue: t.brightBlue,
    brightMagenta: t.brightMagenta,
    brightCyan: t.brightCyan,
    brightWhite: t.brightWhite,
  };
}
