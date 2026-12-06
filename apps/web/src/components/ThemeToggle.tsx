import { useState } from 'react';
import { applyTheme, currentTheme, saveTheme } from '../theme-dom.ts';
import { otherTheme, themeToggleLabel } from '../theme.ts';
import './controls.css';
import { MoonIcon, SunIcon } from './icons.tsx';

/** The sun and moon button: shows the moon in the light theme and the sun in the dark one. */
export function ThemeToggle() {
  const [theme, setTheme] = useState(currentTheme);

  function toggle() {
    const next = otherTheme(theme);
    applyTheme(next);
    saveTheme(next);
    setTheme(next);
  }

  return (
    <button
      type="button"
      className="control-icon-button"
      aria-label={themeToggleLabel(theme)}
      onClick={toggle}
    >
      {theme === 'dark' ? <SunIcon /> : <MoonIcon />}
    </button>
  );
}
