import { test, expect, type Page } from './support/test';
import { seedHomeGrid } from './support/homeGrid';
import { addOnFrame, installAddOn, openInstalledApp } from './support/addon';

/**
 * The number-format choice in Settings > Language (MICA-445), read back from what an app
 * prints. Hodlr's price is `formatCurrency` output inside a sandboxed add-on frame, so this
 * proves the choice crosses the iframe boundary and reaches the SDK formatter, not merely
 * that a button reads as pressed. The mock price is 500, so "$500.00" becomes "500,00 $" (Intl de puts the symbol after; match the digits).
 */
const openLanguage = async (page: Page) => {
  await page.locator('button', { hasText: 'Settings' }).first().click();
  await page.locator('button', { hasText: 'Language' }).first().click();
};

const chooseFormat = async (page: Page, label: string) => {
  await openLanguage(page);
  const button = page.getByTestId('number-format-picker').getByRole('button', {
    name: label,
    exact: true
  });
  await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
};

/** Backspace steps out of a pane and then the app; press until the home header is there. */
const goHome = async (page: Page) => {
  const header = page.locator('h1', { hasText: 'micaOS' });
  await expect(async () => {
    if (!(await header.isVisible())) await page.keyboard.press('Backspace');
    await expect(header).toBeVisible({ timeout: 500 });
  }).toPass({ timeout: 10_000 });
};

test.describe('number format', () => {
  test.beforeEach(async ({ page }) => {
    await seedHomeGrid(page, ['settings', 'store']);
    await page.goto('/');
    await expect(page.getByTestId('phone-screen')).toBeVisible();
  });

  test('an add-on that is already open flips with the choice, both ways, with no reload', async ({
    page
  }) => {
    // Opened first, in the default format, so what follows is the choice reaching a frame that
    // already exists: the case a once-at-creation read gets wrong.
    await installAddOn(page, 'Hodlr');
    await openInstalledApp(page, 'Hodlr');
    const frame = addOnFrame(page, 'hodlr');
    await expect(frame.getByText('$500.00', { exact: true })).toBeVisible();
    // Stamp the frame's own document. If the shell rebuilt the frame instead of pushing the
    // choice into it, the stamp is gone and a new document would read the new format at boot,
    // which proves nothing about the live push; an attribute on the body survives only in the
    // same document.
    await frame.locator('body').evaluate((el) => el.setAttribute('data-stamp', 'live'));

    await goHome(page);
    await chooseFormat(page, '1.234,5');
    await goHome(page);
    await openInstalledApp(page, 'Hodlr');
    await expect(frame.getByText(/500,00/).first()).toBeVisible();
    await expect(frame.getByText(/500\.00/)).toHaveCount(0);
    await expect(frame.locator('body')).toHaveAttribute('data-stamp', 'live');

    await goHome(page);
    await chooseFormat(page, '1,234.5');
    await goHome(page);
    await openInstalledApp(page, 'Hodlr');
    await expect(frame.getByText('$500.00', { exact: true })).toBeVisible();
    await expect(frame.locator('body')).toHaveAttribute('data-stamp', 'live');
  });

  test('the choice survives a reload', async ({ page }) => {
    await chooseFormat(page, '1.234,5');
    await page.reload();
    await expect(page.getByTestId('phone-screen')).toBeVisible();
    await openLanguage(page);
    await expect(
      page.getByTestId('number-format-picker').getByRole('button', { name: '1.234,5' })
    ).toHaveAttribute('aria-pressed', 'true');
  });
});
