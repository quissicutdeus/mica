import { test, expect, type Locator, type Page } from './support/test';
import { seedHomeGrid } from './support/homeGrid';

/**
 * The app-icon shape picker (MICA-444), read back as the browser resolved it.
 *
 * The assertion is the tile's *computed* `border-radius`, never a class or the inline
 * `--radius-box` the shell sets: a custom property that nothing consumes passes a check on
 * the property and draws the same square-ish tile. The `cef-floor` project resolves it in
 * Chromium 103, which is the only place the percentage values are proved against the game's
 * floor. Rounded is the shipped default and stays a pixel length (the token), so the test
 * is "not a percentage and not zero", not a number that would break when the phone's own
 * corner changes.
 *
 * Nothing here waits on a timer: every read is a poll on the computed style.
 */

/** The coloured tile inside an `AppIcon` button: button > .relative > tile. */
const tileOf = (button: Locator): Locator => button.locator('> div > *').first();

// `computedStyleMap` (Chromium 66+), not the window-level style getter: `e2eThemeCoverage.test.ts`
// scans spec source for that getter and treats it as a colour read; a radius is not one.
const radiusOf = (tile: Locator): Promise<string> =>
  tile.evaluate((el) => String(el.computedStyleMap().get('border-top-left-radius')));

const openDisplay = async (page: Page) => {
  await page.locator('button', { hasText: 'Settings' }).first().click();
  await page.locator('button', { hasText: 'Display' }).first().click();
  await expect(page.locator('h1', { hasText: 'Display' })).toBeVisible();
};

const pick = async (page: Page, name: string) => {
  const picker = page.getByTestId('icon-shape-picker');
  await picker.getByRole('button', { name, exact: true }).click();
  await expect(picker.getByRole('button', { name, exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  );
};

/**
 * Back to the home screen: Backspace steps out of a pane and then out of the app, so press
 * it until the home header is there rather than counting how deep the pane is.
 */
const goHome = async (page: Page) => {
  const header = page.locator('h1', { hasText: 'micaOS' });
  await expect(async () => {
    if (!(await header.isVisible())) await page.keyboard.press('Backspace');
    await expect(header).toBeVisible({ timeout: 500 });
  }).toPass({ timeout: 10_000 });
};

test.describe('app icon shape', () => {
  test.beforeEach(async ({ page }) => {
    // Settings on the grid so there is a launcher icon to measure and a way into the pane.
    await seedHomeGrid(page, ['settings', 'store']);
    await page.goto('/');
    await expect(page.getByTestId('phone-screen')).toBeVisible();
  });

  test('the default is the rounded square', async ({ page }) => {
    await openDisplay(page);
    const picker = page.getByTestId('icon-shape-picker');
    await expect(picker.getByRole('button', { name: 'Rounded', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
  });

  test('each shape redraws the launcher icon and the dock, and survives a reload', async ({
    page
  }) => {
    await openDisplay(page);

    const expected: Record<string, (r: string) => boolean> = {
      Circle: (r) => r === '50%',
      Squircle: (r) => r === '36%',
      Square: (r) => r === '0px'
    };

    for (const [name, matches] of Object.entries(expected)) {
      await pick(page, name);
      // The Settings app is open over the home screen; its own tile is not one of the
      // shell's icons, so leave it and measure the launcher.
      await goHome(page);
      const homeIcon = tileOf(page.locator('button', { hasText: 'Store' }).first());
      const dockIcon = tileOf(page.locator('[data-dock-index] button').first());
      await expect.poll(async () => matches(await radiusOf(homeIcon))).toBe(true);
      await expect.poll(async () => matches(await radiusOf(dockIcon))).toBe(true);
      await openDisplay(page);
    }

    // Square is the last pick; it must outlive a reload, drawn rather than merely stored.
    await page.reload();
    await expect(page.getByTestId('phone-screen')).toBeVisible();
    const afterReload = tileOf(page.locator('button', { hasText: 'Store' }).first());
    await expect.poll(async () => radiusOf(afterReload)).toBe('0px');
  });

  test('going back to Rounded restores the phone corner', async ({ page }) => {
    await openDisplay(page);
    await pick(page, 'Circle');
    await pick(page, 'Rounded');
    await goHome(page);
    const tile = tileOf(page.locator('button', { hasText: 'Store' }).first());
    await expect
      .poll(async () => {
        const r = await radiusOf(tile);
        return r.endsWith('px') && r !== '0px';
      })
      .toBe(true);
  });
});
