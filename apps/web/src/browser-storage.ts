// Remembered choices: the theme and the organization. Storage can be unavailable, for example
// when a browser blocks it for the site; the board then simply forgets between visits.

function storage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

export function readSetting(key: string): string | undefined {
  try {
    return storage()?.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

export function writeSetting(key: string, value: string): void {
  try {
    storage()?.setItem(key, value);
  } catch {
    // Full or blocked storage only means the choice is not remembered next time.
  }
}

export const settingKeys = {
  theme: 'crewboard.theme',
  organization: 'crewboard.organization',
} as const;
