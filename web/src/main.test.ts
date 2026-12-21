// @vitest-environment jsdom
// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * MICA-452: the mock registry is a dynamic import, and `main.ts` holds the shell's mount until
 * it has evaluated in a browser. That wait is what keeps MICA-287 round 5 true —
 * `nui/mocks/services/settings.ts` snapshots `localStorage` as it evaluates, and every write
 * the phone's own boot makes starts at mount — so this pins the order itself: the registry
 * module's body runs, then `mount`. Mounting first, as a plain synchronous `mount` would,
 * fails the first test.
 */
const order = vi.hoisted(() => [] as string[]);

vi.mock('./nui/mocks/registry', () => {
  order.push('registry');
  return { MockRegistry: { has: () => false, handle: async () => null } };
});

vi.mock('svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('svelte')>()),
  mount: vi.fn(() => {
    order.push('mount');
    return {};
  })
}));

vi.mock('./host/registerFacets', () => ({}));
vi.mock('./shell/Shell.svelte', () => ({ default: {} }));
vi.mock('./shell/globalErrors', () => ({ installGlobalErrors: () => {} }));

describe('main.ts boot order (MICA-452)', () => {
  beforeEach(() => {
    order.length = 0;
    vi.resetModules();
  });

  afterEach(() => {
    delete (window as { invokeNative?: unknown }).invokeNative;
  });

  it('evaluates the mock registry before mounting the shell in a browser', async () => {
    const { default: app } = await import('./main');
    await app;
    expect(order).toEqual(['registry', 'mount']);
  });

  it('mounts synchronously in CEF and never loads the mock registry', async () => {
    (window as { invokeNative?: unknown }).invokeNative = () => {};
    await import('./main');
    expect(order).toEqual(['mount']);
    // Nothing left in flight that could load it later.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual(['mount']);
  });
});
