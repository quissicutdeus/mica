import { test as base, expect, type ConsoleMessage, type Page } from '@playwright/test';
import { survivesNetworkChange } from './networkChange';

export type { FrameLocator, Locator, Page } from '@playwright/test';
export { expect };

/**
 * `test` and `expect` for every spec in this suite, in place of `@playwright/test`'s own.
 *
 * The browser mock is the only transport Playwright ever drives, and until MICA-195 a
 * `fetchNui` call the registry did not know was answered with `null` and quietly turned
 * into the caller's `defaultValue` — so a feature with no mock passed every spec while
 * doing nothing, which is the same silent no-op AGENTS.md §8 describes for a missing
 * route, pointing the other way. The transport now lets the registry's throw out, and
 * `fetchNui` reports it the only way it can: a `console.warn` (for a read with a default)
 * or a rejection that ends up uncaught (for a write). Nothing read the console. Two specs
 * attached their own `page.on('console')` for their own reasons and nothing global did.
 *
 * This fixture is the global one. It attaches to `console` and `pageerror` before the
 * test body runs — so before any navigation — collects every message that reads as a
 * NUI failure, and fails the test at teardown with the messages. A spec does nothing to
 * opt in beyond importing from here rather than from `@playwright/test`.
 *
 * What counts as a failure, exactly, because a pattern that matches nothing makes every
 * spec vacuous and one that matches too much makes every spec red:
 *
 * - `[MockRegistry]` anywhere — the registry's own prefix, on the missing-mock report and
 *   on the malformed-generic-request warning.
 * - `fetchNui('<action>') failed` and `fetchNui('<action>') returned an error` — the two
 *   messages `web/src/nui/fetchNui.ts` prints when it falls back to a default. A call
 *   made with `quiet: true` prints neither, and neither does `call` or a store that catches
 *   the rejection; those are covered by the registry's own report instead: it
 *   `console.error`s `[MockRegistry] No handler found …` at the miss itself, so a missing
 *   mock is seen whatever path made the call and whatever the caller did with the failure
 *   (`nui.spec.ts` has a probe for each). A mock that answers `{ error }` is still seen
 *   only on the defaulted, non-quiet path.
 * - An add-on frame's uncaught error or unhandled rejection, which the frame cancels and logs
 *   as an `Uncaught …` console line instead of raising a `pageerror` (MICA-469).
 * - An uncaught page error — in the main document or an add-on frame — whose message
 *   matches either of the two above. A write with no default rejects instead of warning,
 *   and a store that does not catch it lands here; so does an add-on that lets a failed
 *   `useService` call escape, through the host's `add-on '<id>' crashed:` log.
 *
 * **Every other uncaught page error fails the test too**, since MICA-206 and MICA-207.
 * It did not at first: the first integrated run of this fixture failed 100 specs on two
 * errors that were already there and had nothing to do with a mock, and a fixture that
 * fails the whole suite on them is the fixture people would opt out of — so for a while
 * they were recorded as `pageerror` annotations instead. One was this suite's own:
 * every add-on spec threw `Failed to read the 'localStorage' property from 'Window'`,
 * and the thrower was `seedHomeGrid`'s init script running inside the sandboxed frame,
 * not the phone. The other was the Settings pane reading `app.id` off a prop the parent
 * had already nulled. Both fixed, the suite reports zero page errors, and an error that
 * escapes to the page is now what it always should have been: a failed test with the
 * message in it. In game the same throw is swallowed silently.
 *
 * It also makes `page.goto` and `page.reload` re-navigate when Chromium dropped the page's
 * own requests because the host's network changed (MICA-314, `networkChange.ts`), and
 * records each repeat as a `network-changed` annotation. That is not an opt-in: a page whose
 * entry module never loaded fails whatever the spec asserts first, which is the failure of
 * nothing the spec is about.
 *
 * `allowNuiFailures` is the opt-out, for a spec that provokes one on purpose and asserts on
 * it. It is a `test.use` option so the exemption sits in the spec, in the open, scoped to a
 * file or a `describe` block, rather than in a list somewhere else that drifts.
 */
export interface NuiFixtureOptions {
  /**
   * Let a collected NUI failure pass. `false` everywhere unless a spec sets it with
   * `test.use({ allowNuiFailures: true })`, and it should say why beside that line.
   */
  allowNuiFailures: boolean;
  /**
   * Play the phone's fly-in, its slide away and its first boot, as a player sees them. `false` everywhere
   * unless a spec is about one of them and sets `test.use({ playOpening: true })`: they are
   * a second and a quarter a page load, spent before the first click can land
   * (`src/shell/state/openMotion.ts`). It also has `page.goto` return on `load`, without
   * waiting for the shell to be listening.
   */
  playOpening: boolean;
}

/** The console output `fetchNui.ts` and `mocks/registry.ts` produce on a failure. */
const NUI_FAILURE_PATTERNS: readonly RegExp[] = [
  /\[MockRegistry\]/,
  /fetchNui\('[^']*'\) (?:failed|returned an error)/
];

/**
 * An add-on frame's own uncaught error or unhandled rejection, as the frame prints it
 * (`shell/addon/srcdoc.ts`, MICA-469). The frame cancels both so Chromium 103 releases it,
 * which also means Playwright never sees a `pageerror` for them; this console line is the
 * only trace left. The phone's own document never prints it (its uncaught errors arrive as
 * `pageerror` and are not console messages), so a match is an add-on frame's.
 */
const ADDON_UNCAUGHT = /^Uncaught(?: \(in promise\))? /;

const readsAsNuiFailure = (text: string): boolean =>
  NUI_FAILURE_PATTERNS.some((pattern) => pattern.test(text));

/**
 * Make `page.goto` and `page.reload` return once the shell is listening, not once the page has
 * loaded. The shell mounts after the mock registry's chunk arrives (`src/main.ts`), which can
 * be later than `load`: an event dispatched or a key pressed in between is dropped, and the
 * spec fails on whatever it expected next. `appRegistryStore` is assigned at the end of
 * `installDevHarness`, so it being there means the listeners are.
 */
const arrivesListening = (page: Page): void => {
  const goto = page.goto.bind(page);
  const reload = page.reload.bind(page);
  const listening = () => page.waitForFunction(() => 'appRegistryStore' in window);
  page.goto = async (url, init) => {
    const response = await goto(url, init);
    await listening();
    return response;
  };
  page.reload = async (init) => {
    const response = await reload(init);
    await listening();
    return response;
  };
};

export const test = base.extend<NuiFixtureOptions>({
  allowNuiFailures: [false, { option: true }],
  playOpening: [false, { option: true }],

  page: async ({ page, allowNuiFailures, playOpening }, use, testInfo) => {
    if (!playOpening) {
      await page.addInitScript(() => {
        // The phone's own document only: an add-on's frame has no opening to skip.
        if (window === window.top) window.__MICA_STARTS_SETTLED__ = true;
      });
    }
    survivesNetworkChange(page, {
      onRetry: (urls) =>
        testInfo.annotations.push({
          type: 'network-changed',
          description: `navigated again after ERR_NETWORK_CHANGED dropped: ${urls.join(', ')}`
        })
    });
    // A spec that plays the opening is watching it from the first frame, and waits for itself.
    if (!playOpening) arrivesListening(page);

    const failures: string[] = [];
    page.on('console', (message: ConsoleMessage) => {
      const text = message.text();
      if (readsAsNuiFailure(text)) failures.push(`console.${message.type()}: ${text}`);
      else if (message.type() === 'error' && ADDON_UNCAUGHT.test(text)) {
        failures.push(`add-on frame ${text.split('\n')[0]}`);
      }
    });
    page.on('pageerror', (error: Error) => {
      failures.push(`pageerror: ${error.message}`);
    });

    await use(page);

    // A message the page printed in its last few milliseconds may still be in flight
    // when the test body returns. A round trip on the same session lands after it, so
    // the list below is complete for everything the test actually caused. Best effort:
    // a spec that closed its own page has nothing left to flush.
    if (!page.isClosed()) await page.evaluate(() => undefined).catch(() => undefined);

    if (allowNuiFailures || failures.length === 0) return;
    const plural = failures.length === 1 ? 'failure' : 'failures';
    throw new Error(
      `${failures.length} NUI ${plural} or uncaught page ${plural} reached the console ` +
        'during this test, and the suite does not let one pass silently:\n\n' +
        failures.map((failure) => `  - ${failure}`).join('\n') +
        '\n\nA missing browser mock is the usual cause of a NUI failure — the action needs ' +
        'an entry in web/src/nui/mocks/services/<service>.ts (AGENTS.md §8). An uncaught page ' +
        'error is a bug in the phone or in this suite; in game it is thrown and swallowed. A ' +
        'spec that provokes either on purpose says so with test.use({ allowNuiFailures: true }).'
    );
  }
});
