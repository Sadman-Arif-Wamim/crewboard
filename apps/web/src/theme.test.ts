import { describe, expect, it } from 'vitest';
import { initialTheme, otherTheme, parseTheme, themeToggleLabel } from './theme.ts';

describe('theme', () => {
  it('follows the system setting when nothing is stored', () => {
    expect(initialTheme(undefined, true)).toBe('dark');
    expect(initialTheme(undefined, false)).toBe('light');
  });

  it('prefers the stored choice over the system setting', () => {
    expect(initialTheme('light', true)).toBe('light');
    expect(initialTheme('dark', false)).toBe('dark');
  });

  it('ignores a stored value that is not a theme', () => {
    expect(parseTheme('sepia')).toBeUndefined();
    expect(initialTheme('sepia', true)).toBe('dark');
  });

  it('names the toggle after the theme it switches to', () => {
    expect(otherTheme('light')).toBe('dark');
    expect(themeToggleLabel('light')).toBe('Switch to dark theme');
    expect(themeToggleLabel('dark')).toBe('Switch to light theme');
  });
});
