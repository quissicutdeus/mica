// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A moderation decision, pushed to the phones that can see the row it is about (MICA-427).
 *
 * A takedown (`moderateTarget`) and a restore (`restoreTarget`) change a row's status and
 * nothing else, so an app with the row open kept showing taken-down content until it next
 * reloaded, and a restored row came back only on the next `onAppForeground`. This is the push
 * that closes that gap. It rides the one app-event channel (`shared/appEvents.ts`) under the
 * event name below, and the envelope's `app` is the app the row belongs to.
 *
 * **Which app, and which service, is the server's answer and never a table name.** The payload
 * names the *service* that declared the row reportable — `messages`, `dms`, `glimpse_comments`
 * — because that is the name an app already calls its own reads by, and one app can own more
 * than one reportable service (posts and their comments; Blabs and DMs). A table name would
 * hand every app a server detail it has no other use for. Nothing here lists apps or services:
 * `shared/` is core and must not name an add-on (`sdk/coreBoundary.test.ts`), so the mapping
 * from a reportable table to its app is declared on each service and read by the server.
 *
 * **A restore carries the id, never the row.** The app refetches through its own read, for
 * three reasons that each settle it alone:
 * - The rows an app renders are per-viewer: a Blab's "eared by me", a listing's `isOwn`, a
 *   Dark Chat message's alias, a sealed message body opened for this reader. One row pushed to
 *   many players is wrong for all but one of them.
 * - A restore puts back the status the takedown replaced (MICA-386), which can be `deleted`
 *   or `sold` rather than `active`. The app's own read already decides whether that status is
 *   shown; a pushed row would have to restate the rule in every app.
 * - The read re-checks visibility for the player asking — a block, a left channel, a phone
 *   that changed hands since the push was addressed. A pushed row checks nothing.
 * So the push says only that something changed, and the authoritative answer is the same read
 * that answered before.
 *
 * At-most-once and best-effort like every push: a phone offline, or a view not open, gets the
 * row's true status from the ordinary fetch.
 */

import { APP_EVENT_NAME_PATTERN } from './appEvents';

/**
 * The app-event name a moderation decision is pushed under, in whichever app owns the row.
 *
 * One name for both actions, and none an app already uses: Dark Chat's `removed` means a member
 * was put out of a channel, and a takedown is not that. `moderated` would read as the hide half
 * only, so the noun names the decision and `action` says which way it went.
 */
export const MODERATION_APP_EVENT = 'moderation';

/** What happened to the row: taken down, or put back to the status the takedown replaced. */
export const MODERATION_ACTIONS = ['hidden', 'restored'] as const;
export type ModerationAction = (typeof MODERATION_ACTIONS)[number];

export interface ModerationEventPayload {
  /**
   * The service that declared the row reportable — `blabber`, `glimpse_comments`, `dms` — so
   * an app owning more than one can tell a post from a comment with the same id.
   */
  service: string;
  /** The row's id in that service. */
  id: number;
  action: ModerationAction;
  /**
   * The id of the group the row is shown in, for a row that is only read through it: a message's
   * conversation, a Dark Chat message's channel, a comment's post. For a DM it is the other
   * account in the thread **as this recipient sees it** — the `peer_account_id` their own `get`
   * would send — so each side of a DM is pushed its own. Null for a row that is read on its own
   * (a Blab, a post, a listing, a profile, a photo).
   *
   * It is how an app finds the view to update without scanning every one it holds, and, for a
   * restore, the page to refetch where the service has no read by id.
   */
  parent_id: number | null;
}

const isPositiveInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;

/**
 * Narrow a moderation push's payload, or return null.
 *
 * `parseAppEventEnvelope` validates the envelope and leaves the payload to the app, as it must;
 * this is that check for this one event. A payload that fails it is dropped, never half-applied:
 * an id that is not an id would remove nothing or the wrong thing.
 */
export function parseModerationEvent(raw: unknown): ModerationEventPayload | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const body = raw as Record<string, unknown>;

  const service = body.service;
  if (typeof service !== 'string' || !APP_EVENT_NAME_PATTERN.test(service)) return null;
  if (!isPositiveInt(body.id)) return null;
  const action = body.action;
  if (!(MODERATION_ACTIONS as readonly unknown[]).includes(action)) return null;
  const parent = body.parent_id ?? null;
  if (parent !== null && !isPositiveInt(parent)) return null;

  return { service, id: body.id, action: action as ModerationAction, parent_id: parent };
}
