import { test as base, expect, type Page } from '@playwright/test';

export interface CspViolations {
  readonly list: string[];
}

/**
 * Every test watches for Content-Security-Policy violations and fails if the page reports
 * one. Chrome logs each violation to the console; the init script also reports the
 * securitypolicyviolation event, which carries the directive and the blocked resource.
 */
export const test = base.extend<{ cspViolations: CspViolations }>({
  cspViolations: [
    async ({ page }, use) => {
      const violations: CspViolations = { list: [] };
      page.on('console', (message) => {
        if (/Content Security Policy/i.test(message.text())) {
          violations.list.push(message.text());
        }
      });
      await page.addInitScript(() => {
        document.addEventListener('securitypolicyviolation', (event) => {
          console.error(
            `Content Security Policy violation: ${event.effectiveDirective} blocked ${event.blockedURI || 'inline content'}`,
          );
        });
      });
      await use(violations);
      expect(violations.list, 'Content-Security-Policy violations').toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };

/** Fails unless the focused element shows a focus outline. */
export async function expectVisibleFocus(page: Page): Promise<void> {
  const outline = await page.evaluate(() => {
    const focused = document.activeElement;
    if (focused === null || focused === document.body) {
      return undefined;
    }
    const style = getComputedStyle(focused);
    return { style: style.outlineStyle, width: Number.parseFloat(style.outlineWidth) };
  });
  expect(outline, 'something has keyboard focus').toBeDefined();
  expect(outline?.style, 'the focus outline is drawn').not.toBe('none');
  expect(outline?.width, 'the focus outline has a width').toBeGreaterThan(0);
}

/**
 * Presses Tab (or Shift+Tab, with `backwards`) until the focused element has the given
 * accessible name, checking at every stop that focus is visible. Fails if the element cannot
 * be reached within 25 presses.
 */
export async function tabTo(
  page: Page,
  accessibleName: string | RegExp,
  { backwards = false }: { readonly backwards?: boolean } = {},
): Promise<void> {
  for (let press = 0; press < 25; press += 1) {
    await page.keyboard.press(backwards ? 'Shift+Tab' : 'Tab');
    await expectVisibleFocus(page);
    const name = await page.evaluate(() => {
      const focused = document.activeElement;
      return focused?.getAttribute('aria-label') ?? focused?.textContent.trim() ?? '';
    });
    if (typeof accessibleName === 'string' ? name === accessibleName : accessibleName.test(name)) {
      return;
    }
  }
  throw new Error(`Could not reach "${String(accessibleName)}" with the Tab key.`);
}

/**
 * The sidebar's organization switcher, by its accessible name: the visible organization name,
 * then visually hidden words. Chrome may put a space before hidden text it lays out apart.
 */
export function organizationSwitcher(page: Page, organizationName: string) {
  const escaped = organizationName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return page.getByRole('link', { name: new RegExp(`^${escaped} ?, switch organization$`) });
}
