import { test, expect, type Locator, type Page } from './support/test';
import { openAppDrawer } from './support/homeGrid';

/**
 * MICA-456: a scrim's blur is dropped while it fades and must be back once it settles.
 *
 * A `backdrop-filter` under an animating `opacity` is re-blurred every frame, so the shell's
 * scrims (`AppDrawer`, `ControlCenter`, `NotificationShade`, `FolderPopup`) now carry
 * `backdrop-blur-sm` only while no fade is running, driven by `onintrostart`/`onintroend`/
 * `onoutrostart`/`onoutroend`. The failure this pins is silent: if the "settled" state is
 * never reached, every scrim stays a flat `rgba` — nothing throws and the phone just loses
 * its blur. A settled screenshot would catch it only if somebody looked.
 *
 * Each test opens the surface, waits for its own fade to finish, and asserts the scrim carries
 * `backdrop-blur-sm` again (`hasBlurClass` says why a class and not a computed value). It then
 * closes the surface and asserts the scrim is gone. The waits are on real conditions, never a
 * fixed sleep.
 *
 * What this cannot tell you: that the blur looks right, or costs less, in CEF 103. It reads
 * the class list in a modern Chromium only.
 */

/** The scrim of whichever shell surface is open: a `role="presentation"` `bg-scrim` div. */
const scrims = (page: Page): Locator =>
  page.getByTestId('phone-screen').locator('.bg-scrim[role="presentation"]');

/** What `.backdrop-blur-sm` is. */
const BLUR_CLASS = 'backdrop-blur-sm';

/**
 * The scrim is blurred *by class*, not by computed style, on purpose. The built stylesheet
 * ships `.backdrop-blur-sm` as `-webkit-backdrop-filter: blur(4px)` only, with no unprefixed
 * `backdrop-filter` (checked in `dist/web/assets`), and modern Chromium reports both
 * the element's computed `backdrop-filter` and `-webkit-backdrop-filter` as empty/`none` for it
 * whether or not the class is applied. So a computed-style assertion could never pass, and
 * the class is the thing MICA-456 toggles. Whether the blur then paints is not asserted
 * here.
 */
const hasBlurClass = (scrim: Locator) =>
  scrim.evaluate((el, cls) => el.classList.contains(cls), BLUR_CLASS);

/** Blur is at rest: back, and no animation left on the scrim. */
const expectSettledBlur = async (scrim: Locator) => {
  await expect(scrim).toHaveCount(1);
  await expect.poll(() => hasBlurClass(scrim), { timeout: 5000 }).toBe(true);
  await expect
    .poll(() => scrim.evaluate((el) => el.getAnimations().length), { timeout: 5000 })
    .toBe(0);
  // Still blurred once nothing is animating — it did not merely pass through the state.
  expect(await hasBlurClass(scrim)).toBe(true);
};

const closedAgain = async (page: Page) => {
  await expect(scrims(page)).toHaveCount(0);
};

test.describe('scrim blur returns once a sheet settles (MICA-456)', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('h1', { hasText: 'micaOS' })).toBeVisible();
  });

  test('notification shade', async ({ page }) => {
    await page.getByRole('button', { name: 'Open notification shade' }).click();
    await expect(page.getByRole('dialog', { name: 'Notification Shade' })).toBeVisible();
    await expectSettledBlur(scrims(page));

    await page.getByRole('button', { name: 'Close notification shade' }).first().click();
    await closedAgain(page);
  });

  test('app drawer', async ({ page }) => {
    await openAppDrawer(page);
    await expectSettledBlur(scrims(page));

    await page.getByTestId('drawer-top-handle').click();
    await closedAgain(page);
  });

  test('control center', async ({ page }) => {
    // The same pull `control-center.spec.ts` makes, from the right of the status bar, once
    // the frame's entrance fly-in has finished: a drag started mid-flight reads a stale box.
    const frame = page.getByTestId('phone-frame');
    await expect
      .poll(async () => frame.evaluate((el) => el.getAnimations().length), { timeout: 5000 })
      .toBe(0);
    const bar = await page.getByRole('button', { name: 'Open notification shade' }).boundingBox();
    if (!bar) throw new Error('status bar not on screen');
    const x = bar.x + bar.width * 0.85;
    const y = bar.y + bar.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + 700, { steps: 8 });
    await page.mouse.up();
    await expect(page.getByRole('dialog', { name: 'Control Center' })).toBeVisible();
    await expectSettledBlur(scrims(page));

    await page.getByRole('button', { name: 'Close Control Center' }).click();
    await closedAgain(page);
  });
});

test('a home-grid folder popup', async ({ page }) => {
  // A folder seeded before boot, the way `seedHomeGrid` seeds apps: the key is read once,
  // at module scope.
  await page.addInitScript(() => {
    if (window !== window.top) return;
    window.localStorage.setItem(
      'mica:settings:homeGridItems',
      JSON.stringify([
        {
          position: 0,
          kind: 'folder',
          folderId: 'f1',
          name: '',
          appIds: ['calculator', 'contacts']
        }
      ])
    );
  });
  await page.goto('/');
  await expect(page.locator('h1', { hasText: 'micaOS' })).toBeVisible();

  await page.locator('[data-position="0"]').getByRole('button', { name: 'Folder' }).click();
  await expect(page.getByRole('dialog', { name: 'Folder' })).toBeVisible();
  await expectSettledBlur(scrims(page));

  // The scrim itself closes it, in its left padding, clear of the card and of the status bar's pull handle.
  await scrims(page).click({ position: { x: 4, y: 300 } });
  await closedAgain(page);
});
