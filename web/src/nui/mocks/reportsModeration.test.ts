// @vitest-environment jsdom
// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mocks } from './services/reports';

/**
 * MICA-427: the browser mock sends the moderation push a real takedown and restore send, down
 * the real `appEvent` path, so an e2e can drive an app's subscription with nothing but the
 * report queue. Report 1 is the seeded one, against `mica_messages` row 4.
 */
const pushes = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls
    .map(([message]) => message as { action?: string; data?: Record<string, unknown> })
    .filter((message) => message.action === 'appEvent')
    .map((message) => message.data);

describe('reports mock moderation push (MICA-427)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('pushes hidden on a takedown and restored on reopening it, and nothing for a dismissal', async () => {
    const spy = vi.spyOn(window, 'postMessage').mockImplementation(() => {});

    await mocks['reports:resolve']({ id: 1, action: 'moderate' });
    await mocks['reports:reopen']({ id: 1 });
    await mocks['reports:resolve']({ id: 1, action: 'dismiss' });
    await mocks['reports:reopen']({ id: 1 });

    expect(pushes(spy)).toEqual([
      expect.objectContaining({
        app: 'messages',
        event: 'moderation',
        payload: expect.objectContaining({ service: 'messages', id: 4, action: 'hidden' })
      }),
      expect.objectContaining({
        app: 'messages',
        event: 'moderation',
        payload: expect.objectContaining({ service: 'messages', id: 4, action: 'restored' })
      })
    ]);
  });
});
