// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { writable } from 'svelte/store';
import { applyModeration, type ModerationStore } from './moderation';

const store = (active: number | null) => {
  const s = {
    activeConversationId: writable(active),
    loadConversations: vi.fn().mockResolvedValue(undefined),
    loadMessages: vi.fn().mockResolvedValue(undefined)
  };
  return s as typeof s & ModerationStore;
};

const decision = (action: 'hidden' | 'restored', parent: number | null, service = 'messages') => ({
  service,
  id: 40,
  action,
  parent_id: parent
});

describe('messages moderation push (MICA-427)', () => {
  it('reads the inbox and the thread on screen again when the message is in it', async () => {
    for (const action of ['hidden', 'restored'] as const) {
      const s = store(9);
      await applyModeration(decision(action, 9), s);
      expect(s.loadConversations).toHaveBeenCalledTimes(1);
      expect(s.loadMessages).toHaveBeenCalledWith(9);
    }
  });

  it('reads only the inbox when the thread is not on screen', async () => {
    const s = store(9);
    await applyModeration(decision('hidden', 4), s);
    await applyModeration(decision('hidden', null), s);
    expect(s.loadConversations).toHaveBeenCalledTimes(2);
    expect(s.loadMessages).not.toHaveBeenCalled();
  });

  it('ignores another service and a replayed restore', async () => {
    const s = store(9);
    await applyModeration(decision('hidden', 9, 'dms'), s);
    await applyModeration(decision('restored', 9), s, true);
    expect(s.loadConversations).not.toHaveBeenCalled();
  });
});
