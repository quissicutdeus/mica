import { test, expect, type Page } from './support/test';

/**
 * MICA-452: the browser NUI mocks are their own chunk, fetched only on the browser path.
 *
 * `transport.ts`'s `loadMockRegistry()` is a dynamic `import('./mocks/registry')`, and
 * `main.ts` awaits it before mounting only when `hostRuntime()` is `'browser'`. In CEF the
 * shell mounts synchronously and the chunk must never be requested: it is the whole mock
 * glob, and a static import would put it back into the startup chunk CEF has to parse.
 *
 * Both halves assert on requests *observed*, never on timing. The CEF half is only worth
 * anything because the browser half proves the pattern matches the chunk when it is loaded —
 * a regex that matches nothing would make "no request" pass for any build.
 *
 * What this cannot tell you: this is a modern Chromium over the mock transport, with a
 * stubbed `invokeNative`. It says nothing about Chromium 103 or the real NUI round trip.
 */

/** Vite names the dynamic chunk after its entry module: `assets/registry-<hash>.js`. */
const REGISTRY_CHUNK = /\/registry-[\w-]+\.js(?:\?|$)/;

/** Every URL the page requests, from before the first navigation. */
const recordRequests = (page: Page): string[] => {
  const urls: string[] = [];
  page.on('request', (request) => urls.push(request.url()));
  return urls;
};

test.describe('browser mock registry chunk (MICA-452)', () => {
  test('browser: the registry chunk is requested, and the shell mounts and answers a mocked call', async ({
    page
  }) => {
    const urls = recordRequests(page);
    await page.goto('/');

    // The shell mounted — and mounting waits for the chunk, so the chunk came first.
    await expect(page.getByTestId('phone-screen')).toBeVisible();
    expect(urls.filter((url) => REGISTRY_CHUNK.test(url))).toHaveLength(1);

    // A mocked call was answered through it: `recordMockCall` only runs after `send`
    // resolved against the loaded registry.
    await expect.poll(() => page.evaluate(() => window.mockCalls?.length ?? 0)).toBeGreaterThan(0);
  });

  test('CEF: the shell mounts and talks to NUI, and the registry chunk is never requested', async ({
    page
  }) => {
    // What `hostRuntime()` reads (`sdk/lib/isBrowser.ts`): `window.invokeNative`.
    await page.addInitScript(() => {
      const w = window as unknown as Record<string, unknown>;
      w.invokeNative = () => undefined;
      w.GetParentResourceName = () => 'mica-e2e';
    });

    const nuiCalls: string[] = [];
    await page.route('https://mica-e2e/**', async (route) => {
      nuiCalls.push(route.request().url());
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*' },
        body: 'null'
      });
    });

    const urls = recordRequests(page);
    await page.goto('/');

    // Proof the CEF path ran and the shell mounted: it went to the NUI origin, not to a mock.
    await expect.poll(() => nuiCalls.length).toBeGreaterThan(0);
    // (No DOM assertion: in CEF the shell renders nothing until the client sends its open
    // message. A NUI request from the mounted shell is the evidence it mounted.)

    // The app's own entry did load (so the list below is not simply empty)…
    expect(urls.some((url) => /\/assets\/[^/]+\.js/.test(url))).toBe(true);
    // …and the mock chunk did not.
    expect(urls.filter((url) => REGISTRY_CHUNK.test(url))).toEqual([]);
    // No mocked call was answered either.
    expect(await page.evaluate(() => window.mockCalls?.length ?? 0)).toBe(0);
  });
});
