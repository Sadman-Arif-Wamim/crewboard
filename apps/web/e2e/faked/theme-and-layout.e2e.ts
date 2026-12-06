import { aFakeApi } from '../support/fake-api.ts';
import { expect, test } from '../support/test.ts';

test.describe('theme', () => {
  test('switches with the sun and moon button and stays switched', async ({ page }) => {
    await aFakeApi(page, { signedIn: true });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto('/board');

    await page.getByRole('button', { name: 'Switch to dark theme' }).click();
    await expect(page.locator('html')).toHaveClass(/dark/);
    await expect(page.getByRole('button', { name: 'Switch to light theme' })).toBeVisible();

    await page.reload();
    await expect(page.locator('html')).toHaveClass(/dark/);
  });
});

test.describe('narrow screens', () => {
  test.use({ viewport: { width: 600, height: 900 } });

  test('stack the sidebar above the content', async ({ page }) => {
    await aFakeApi(page, { signedIn: true });
    await page.goto('/board');
    const sidebar = await page.getByRole('complementary').boundingBox();
    const main = await page.getByRole('main').boundingBox();
    expect(sidebar).not.toBeNull();
    expect(main).not.toBeNull();
    expect((main?.y ?? 0) >= (sidebar?.y ?? 0) + (sidebar?.height ?? 0) - 1).toBe(true);
  });
});
