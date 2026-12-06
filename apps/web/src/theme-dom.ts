import { readSetting, settingKeys, writeSetting } from './browser-storage.ts';
import { initialTheme, type Theme } from './theme.ts';

/** The theme to start with, read before the first render so the page never flashes. */
export function loadTheme(): Theme {
  return initialTheme(
    readSetting(settingKeys.theme),
    window.matchMedia('(prefers-color-scheme: dark)').matches,
  );
}

export function applyTheme(theme: Theme): void {
  document.documentElement.classList.toggle('dark', theme === 'dark');
}

export function currentTheme(): Theme {
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
}

export function saveTheme(theme: Theme): void {
  writeSetting(settingKeys.theme, theme);
}
