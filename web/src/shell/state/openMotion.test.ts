// @vitest-environment jsdom
// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const load = () => import('./openMotion');

describe('openMotion', () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => {
    vi.unstubAllEnvs();
    delete window.__MICA_STARTS_SETTLED__;
  });

  it('plays the opening unless the browser suite asked otherwise', async () => {
    expect(await load()).toMatchObject({ STARTS_SETTLED: false, OPEN_FLY_MS: 500 });
  });

  it('skips it when the suite asks', async () => {
    window.__MICA_STARTS_SETTLED__ = true;
    expect(await load()).toMatchObject({ STARTS_SETTLED: true, OPEN_FLY_MS: 0 });
  });

  it('cannot be asked in a production build', async () => {
    vi.stubEnv('DEV', false);
    window.__MICA_STARTS_SETTLED__ = true;
    expect(await load()).toMatchObject({ STARTS_SETTLED: false, OPEN_FLY_MS: 500 });
  });
});
