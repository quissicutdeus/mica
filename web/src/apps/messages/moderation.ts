// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { get } from 'svelte/store';
import { parseModerationEvent, type useMessages } from '@mica/sdk';

/** The part of the conversations store a moderation decision touches. */
export type ModerationStore = Pick<
  ReturnType<typeof useMessages>['conversationsStore'],
  'activeConversationId' | 'loadConversations' | 'loadMessages'
>;

/**
 * A moderation decision about a message (MICA-427), applied by reading again rather than by
 * editing what is held.
 *
 * Both directions work the same way. `messages` has no read by id, and the store has no
 * by-id drop that an app can reach, but its two reads already do the right thing:
 * - `loadConversations` refreshes the inbox, whose preview may quote the message, and gives
 *   back every held thread except the one on screen. A stale copy of the conversation is not
 *   kept for later.
 * - `loadMessages` reads the newest page of the thread on screen, if the message is in it.
 *   That takes a taken-down message out and puts a restored one back at its place by id. It
 *   also drops older pages loaded above it, and scrolling up brings those back.
 *
 * A replayed restore is skipped, because `onAppForeground` already reloads for it. A replayed
 * takedown still applies, because both reads are idempotent.
 */
export async function applyModeration(
  raw: unknown,
  store: ModerationStore,
  replayed = false
): Promise<void> {
  const event = parseModerationEvent(raw);
  if (!event || event.service !== 'messages') return;
  if (replayed && event.action === 'restored') return;

  const active = get(store.activeConversationId);
  await Promise.all([
    store.loadConversations(),
    event.parent_id !== null && event.parent_id === active
      ? store.loadMessages(event.parent_id)
      : Promise.resolve()
  ]);
}
