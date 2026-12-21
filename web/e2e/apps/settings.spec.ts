import { test, expect } from '../support/test';
import { seedHomeGrid } from '../support/homeGrid';

test.describe('Settings App E2E', () => {
  test.beforeEach(async ({ page }) => {
    // The real home grid starts empty (MICA-5); every non-dock app this file opens by
    // name from the home screen has to already be placed there.
    await seedHomeGrid(page, ['settings', 'calculator', 'store']);
    await page.goto('/');
    await page.locator('button', { hasText: 'Settings' }).first().click();
    await expect(page.locator('h1', { hasText: 'Settings' })).toBeVisible();
  });

  test('the root is nothing but groups — 24-hour time lives under Display', async ({ page }) => {
    // Nothing is settable from the root itself.
    await expect(page.getByRole('switch')).toHaveCount(0);

    await page.getByRole('button', { name: new RegExp('^Display\\b') }).click();
    await expect(page.locator('h1', { hasText: 'Display' })).toBeVisible();

    // A switch, announced as one: `ToggleSwitch` carries `role="switch"` and its visible
    // label is its accessible name. The hand-inlined version this replaced was an
    // unlabelled `<div>` inside a button called "Toggle 24-hour time".
    const toggleSwitch = page.getByRole('switch', { name: '24-Hour Time' });
    await expect(toggleSwitch).toBeVisible();
    await expect(toggleSwitch).toHaveAttribute('aria-checked', 'false');
    await toggleSwitch.click();
    await expect(toggleSwitch).toHaveAttribute('aria-checked', 'true');
    await toggleSwitch.click();
    await expect(toggleSwitch).toHaveAttribute('aria-checked', 'false');

    // And Backspace steps back up to the hub rather than leaving Settings.
    await page.keyboard.press('Backspace');
    await expect(page.locator('h1', { hasText: 'Settings' })).toBeVisible();
  });

  /**
   * The phone changes language from Settings and stays changed (MICA-61). `Deutsch` and
   * `English` are what `Intl.DisplayNames` calls each language in itself, which is why the
   * rows read that way; `Automatisch` is the Settings catalog's own German, so seeing it is
   * proof the switch reached `$t`. Since MICA-214 the hub row and the pane title are
   * translated too, so after the switch the row reads `Sprache` rather than `Language` —
   * which is the stronger assertion, and the reason this walks back through the German hub.
   */
  test('Language switches the phone and survives a reload', async ({ page }) => {
    await page.getByRole('button', { name: /^Language\b/ }).click();
    // The pane also holds a Number Format picker (MICA-445) with its own "Automatic" option,
    // so the language rows are scoped to the list that holds the Deutsch row.
    const languages = page
      .locator('div.divide-y')
      .filter({ has: page.getByRole('button', { name: 'Deutsch' }) });
    await expect(page.locator('h1', { hasText: 'Language' })).toBeVisible();
    await expect(languages.getByRole('button', { name: /^Automatic\b/ })).toHaveAttribute(
      'aria-pressed',
      'true'
    );

    await page.getByRole('button', { name: 'Deutsch' }).click();
    await expect(languages.getByRole('button', { name: /^Automatisch\b/ })).toBeVisible();

    await page.reload();
    await page.locator('button', { hasText: 'Settings' }).first().click();
    await page.getByRole('button', { name: /^Sprache\b/ }).click();
    await expect(languages.getByRole('button', { name: /^Automatisch\b/ })).toBeVisible();

    await page.getByRole('button', { name: 'English' }).click();
    await expect(languages.getByRole('button', { name: /^Automatic\b/ })).toBeVisible();
  });

  /**
   * A language only the server has (MICA-235). The mock's `shell:locales` lists `fr` with a
   * handful of Settings strings; picking it must change what the pane says, and the rest
   * fall back to English per key.
   */
  test('Language lists a server-provided language and applies its strings', async ({ page }) => {
    await page.getByRole('button', { name: /^Language\b/ }).click();
    await page.getByRole('button', { name: /fran/i }).click();
    await expect(page.getByRole('button', { name: /^Automatique\b/ })).toBeVisible();
    await expect(page.locator('h1', { hasText: 'Langue' })).toBeVisible();
  });

  test('displays About sub-page with phone number, OS name, first boot date, and smart versioning info', async ({
    page
  }) => {
    await page.locator('button', { hasText: 'About' }).first().click();
    await expect(page.locator('h1', { hasText: 'About' })).toBeVisible();

    await expect(page.locator('text=Phone Number')).toBeVisible();
    // `exact`, because `text=` is a case-insensitive *substring* match and this screen also
    // renders the version stamp. On a branch called `worktree-MICA-35` that stamp reads
    // `v1.0.0 (worktree-MICA-35@…)`, which contains "mica" — so the loose form matched
    // two elements and died on strict mode. It fails in CI too, since GITHUB_REF_NAME feeds
    // the same stamp through getGitInfo(); every other `text=` here is a long enough string
    // that the stamp cannot collide with it (MICA-35).
    await expect(
      page
        .getByTestId('phone-screen')
        .getByText('micaOS', { exact: true })
        .filter({ visible: true })
    ).toBeVisible();
    await expect(page.locator('text=867-5309')).toBeVisible();
    await expect(page.locator('text=First Boot')).toBeVisible();
  });

  test('Privacy is a row on About that opens its own page, and Back returns to About', async ({
    page
  }) => {
    // The notice used to be a first-run modal, and then a paragraph inlined at the bottom
    // of About. It is a row now, so what needs proving is the drill-in and the way out:
    // Privacy is the one pane reached from inside another, and Back has its own level so
    // it lands on About rather than dropping two screens to the Settings hub.
    await page.locator('button', { hasText: 'About' }).first().click();
    await expect(page.locator('h1', { hasText: 'About' })).toBeVisible();

    // Not on About itself -- that is the whole point of the row.
    await expect(page.locator('text=can be read by its administrators')).toHaveCount(0);

    await page.locator('button', { hasText: 'Privacy' }).first().click();
    await expect(page.locator('h1', { hasText: 'Privacy' })).toBeVisible();
    await expect(page.locator('text=can be read by its administrators')).toBeVisible();

    await page.keyboard.press('Backspace');
    await expect(page.locator('h1', { hasText: 'About' })).toBeVisible();
    await expect(page.locator('text=OS Version')).toBeVisible();
  });

  test('back from a sub-page returns to the Settings hub, not the home screen', async ({
    page
  }) => {
    await page.getByRole('button', { name: new RegExp('^Shortcuts\\b') }).click();
    await expect(page.locator('h1', { hasText: 'Shortcuts' })).toBeVisible();

    await page.locator("button[aria-label='Go back']").click();
    await expect(page.locator('h1', { hasText: 'Settings' })).toBeVisible();

    // A second back leaves the app entirely.
    await page.locator("button[aria-label='Go back']").click();
    await expect(page.locator('h1', { hasText: 'micaOS' })).toBeVisible();
  });

  test('Backspace steps up one pane before leaving the app', async ({ page }) => {
    await page.getByRole('button', { name: new RegExp('^Shortcuts\\b') }).click();
    await expect(page.locator('h1', { hasText: 'Shortcuts' })).toBeVisible();

    await page.keyboard.press('Backspace');
    await expect(page.locator('h1', { hasText: 'Settings' })).toBeVisible();

    await page.keyboard.press('Backspace');
    await expect(page.locator('h1', { hasText: 'micaOS' })).toBeVisible();

    // And the shell's own handler is back: Backspace still works after Settings unmounts.
    await page.locator('button', { hasText: 'Calculator' }).first().click();
    await expect(page.locator('h1', { hasText: 'Calculator' })).toBeVisible();
    await page.keyboard.press('Backspace');
    await expect(page.locator('h1', { hasText: 'micaOS' })).toBeVisible();
  });

  test('Developer Tools stays hidden until ten taps on OS Version', async ({ page }) => {
    // Same in a browser as in game: the row is not there until it is earned.
    await expect(page.locator('button', { hasText: 'Developer Tools' })).toHaveCount(0);

    await page.locator('button', { hasText: 'About' }).first().click();
    const buildRow = page.locator('button', { hasText: 'OS Version' });
    for (let i = 0; i < 10; i++) await buildRow.click();

    await page.locator("button[aria-label='Go back']").click();
    const devRow = page.locator('button', { hasText: 'Developer Tools' });
    await expect(devRow).toBeVisible();

    await devRow.click();
    await expect(page.locator('h1', { hasText: 'Developer Tools' })).toBeVisible();
    await expect(page.locator('text=Battery Charge')).toBeVisible();
  });

  test('the Developer Tools toggle re-locks the group', async ({ page }) => {
    await page.locator('button', { hasText: 'About' }).first().click();
    const buildRow = page.locator('button', { hasText: 'OS Version' });
    for (let i = 0; i < 10; i++) await buildRow.click();
    await page.locator("button[aria-label='Go back']").click();

    await page.locator('button', { hasText: 'Developer Tools' }).click();
    const toggle = page.getByRole('switch', { name: 'Developer Tools' });
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');

    await toggle.click();
    await expect(page.locator('h1', { hasText: 'Settings' })).toBeVisible();
    await expect(page.locator('button', { hasText: 'Developer Tools' })).toHaveCount(0);
  });

  test('the unlock is not persisted — a fresh session hides it again', async ({ page }) => {
    // Ten taps, two navigations and a full reload — legitimately past the suite's 10s
    // default (playwright.config.ts), not a flake.
    test.setTimeout(20_000);
    await page.locator('button', { hasText: 'About' }).first().click();
    const buildRow = page.locator('button', { hasText: 'OS Version' });
    for (let i = 0; i < 10; i++) await buildRow.click();
    await page.locator("button[aria-label='Go back']").click();
    await expect(page.locator('button', { hasText: 'Developer Tools' })).toBeVisible();

    // It survives leaving and re-entering the app — App.svelte re-keys on the active
    // app, so a component-local flag would have been lost here.
    await page.locator("button[aria-label='Go back']").click();
    await page.locator('button', { hasText: 'Settings' }).first().click();
    await expect(page.locator('button', { hasText: 'Developer Tools' })).toBeVisible();

    // It does not survive a fresh load. A stored flag is what made it show up on a
    // phone nobody had tapped.
    await page.reload();
    await page.locator('button', { hasText: 'Settings' }).first().click();
    await expect(page.locator('button', { hasText: 'Developer Tools' })).toHaveCount(0);
  });

  /**
   * Settings > Apps: what is installed, and the two things you can do to it.
   *
   * Deliberately overlapping with the Store on uninstall and nothing else. Uninstalling runs the
   * registry's own `unregisterApp` — the same call the Store makes — so there is one removal path
   * rather than two that can disagree about what gets cleaned up.
   */
  test.describe('Apps', () => {
    const openApps = async (page: import('@playwright/test').Page) => {
      await page.locator('button', { hasText: 'Storage and uninstall' }).click();
      await expect(page.locator('h1', { hasText: 'Apps' })).toBeVisible();
    };

    test('lists system apps and add-ons, and drills into one', async ({ page }) => {
      await openApps(page);

      // Core apps are in the registry from boot; the group heading is what separates them.
      await expect(page.locator('text=System').first()).toBeVisible();
      await page.locator('button', { hasText: 'Contacts' }).first().click();

      await expect(page.locator('h1', { hasText: 'Contacts' })).toBeVisible();
      await expect(page.locator('text=System apps ship with the device')).toBeVisible();
      // No Uninstall for a core app rather than one that could only fail — `unregisterApp`
      // throws for a core id.
      await expect(page.getByRole('button', { name: 'Uninstall' })).toHaveCount(0);
    });

    test('Back steps out of an app before leaving the pane', async ({ page }) => {
      // The details page is its own `useAppLevels` rung. Without it Back jumped from an app
      // straight to the Settings root, skipping the list it came from.
      await openApps(page);
      await page.locator('button', { hasText: 'Contacts' }).first().click();
      await expect(page.locator('h1', { hasText: 'Contacts' })).toBeVisible();

      await page.keyboard.press('Backspace');
      await expect(page.locator('h1', { hasText: 'Apps' })).toBeVisible();

      await page.keyboard.press('Backspace');
      await expect(page.locator('h1', { hasText: 'Settings' })).toBeVisible();
    });

    test('clears an app’s storage and resets what it was holding', async ({ page }) => {
      /**
       * Sound writes `volumeStep` through `usePersisted`, so it is the app with storage that
       * something visible reads back. Clearing has to reset the live store too: it is read once
       * at construction, in module scope, on a page CEF never unloads — so a sweep alone left
       * the old value on screen and the next write put the key straight back.
       */
      await page.getByRole('button', { name: new RegExp('^Sound\\b') }).click();
      // Choices are 1/2/5/10/20 and the shipped default is 5, so 20 is unambiguously a change.
      await page.getByRole('button', { name: '20%', exact: true }).click();
      await expect(page.getByRole('button', { name: '20%', exact: true })).toHaveAttribute(
        'aria-pressed',
        'true'
      );
      await page.keyboard.press('Backspace');

      await openApps(page);
      // Visible only: the hidden home tile named Settings precedes this pane's row in the DOM.
      await page.locator('button:visible', { hasText: 'Settings' }).first().click();
      await expect(page.locator('text=Storage used')).toBeVisible();

      await page.getByRole('button', { name: 'Clear storage' }).click();
      await page.getByRole('button', { name: 'Clear', exact: true }).click();
      await expect(page.locator('text=Storage cleared')).toBeVisible();

      // Nothing left to clear, so the button says so rather than offering again.
      await expect(page.locator('text=this app has stored nothing yet')).toBeVisible();

      // And the setting is back to its shipped default, not merely absent from storage.
      await page.keyboard.press('Backspace');
      await page.keyboard.press('Backspace');
      await page.getByRole('button', { name: new RegExp('^Sound\\b') }).click();
      await expect(page.getByRole('button', { name: '5%', exact: true })).toHaveAttribute(
        'aria-pressed',
        'true'
      );
    });

    test('uninstalls an add-on through the registry’s own path', async ({ page }) => {
      // Install Blabber first — an add-on starts absent from the launcher, so it is also absent
      // from this list until the Store puts it there.
      await page.keyboard.press('Backspace');
      await page.locator('button', { hasText: 'Store' }).first().click();
      await page
        .locator('[data-testid="app-row"]', { hasText: 'Blabber' })
        .getByRole('button', { name: 'Install', exact: true })
        .click();
      await page.locator("button[aria-label='Return to home screen']").click();

      await page.locator('button', { hasText: 'Settings' }).first().click();
      await openApps(page);
      await expect(page.locator('text=Add-ons').first()).toBeVisible();
      // Role-based, not a text match: the backgrounded Store is still in the DOM with a Blabber
      // row of its own, and `inert` keeps it out of the accessibility tree but not out of the
      // document.
      await page.getByRole('button', { name: /Blabber/ }).click();

      await expect(page.locator('text=Store add-on')).toBeVisible();
      await page.getByRole('button', { name: 'Uninstall' }).click();
      await page
        .locator('div.z-50', { hasText: 'Uninstall Blabber?' })
        .getByRole('button', { name: 'Uninstall', exact: true })
        .click();

      // Back to the list, with the app gone from it and from the launcher.
      await expect(page.locator('h1', { hasText: 'Apps' })).toBeVisible();
      await expect(page.getByRole('button', { name: /Blabber/ })).toHaveCount(0);
      await page.keyboard.press('Backspace');
      await page.keyboard.press('Backspace');
      await expect(page.getByRole('button', { name: /Blabber/ })).toHaveCount(0);
    });
  });
});

test.describe('Settings wallpaper picker (MICA-293)', () => {
  test('a photo on the image host is not offered as a wallpaper', async ({ page }) => {
    await seedHomeGrid(page, ['settings']);
    await page.goto('/');
    await page.locator('button', { hasText: 'Settings' }).first().click();
    await page.getByRole('button', { name: new RegExp('^Display\\b') }).click();

    // The mock's first photo (id 952) is on the image host; the six tiles are the others.
    // The owner's server wallpapers share the label but draw a background, not an <img>.
    const tiles = page
      .getByRole('button', { name: 'Use as wallpaper' })
      .filter({ has: page.locator('img') });
    await expect(tiles.first()).toBeVisible();
    await expect(tiles).toHaveCount(6);
    // The hosted row's thumbnail carries `hosted-marker` (mocks/data.ts); a leaked tile
    // would draw it, and it would take one of the six slots from a local photo.
    const srcs = await tiles
      .locator('img')
      .evaluateAll((els) => els.map((el) => el.getAttribute('src') ?? ''));
    expect(srcs).toHaveLength(6);
    expect(srcs.filter((src) => src.includes('hosted-marker'))).toEqual([]);
  });
});
