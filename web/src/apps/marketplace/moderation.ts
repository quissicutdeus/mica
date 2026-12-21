// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { get } from 'svelte/store';
import {
  parseModerationEvent,
  type ListingPage,
  type ModerationEventPayload,
  type useMarketplace
} from '@mica/sdk';

/** The part of the marketplace facet a moderation decision touches. */
export type ModerationStores = Pick<
  ReturnType<typeof useMarketplace>,
  'feedStore' | 'mineStore' | 'loadMine' | 'viewListing'
>;

type FeedRow = ListingPage['rows'][number];

/**
 * `row` at its place in a newest-first page, the order the feed is read in: in place of a row
 * with its id, before the first older one, or at the end only when the page is the last one.
 * A row older than everything held while the server has more belongs to a page not yet read,
 * which brings it. `createPagedStore`'s `insert` keeps the same three rules; this page is a plain
 * writable, so it is done by hand.
 */
export const insertById = (page: ListingPage, row: FeedRow): ListingPage => {
  if (page.rows.some((held) => held.id === row.id)) {
    return { ...page, rows: page.rows.map((held) => (held.id === row.id ? row : held)) };
  }
  const at = page.rows.findIndex((held) => held.id < row.id);
  if (at === -1) return page.nextCursor === null ? { ...page, rows: [...page.rows, row] } : page;
  return { ...page, rows: [...page.rows.slice(0, at), row, ...page.rows.slice(at)] };
};

const withoutId = (page: ListingPage, id: number): ListingPage => ({
  ...page,
  rows: page.rows.filter((row) => row.id !== id)
});

/**
 * A moderation decision about a listing (MICA-427), applied to what Snatchr holds.
 *
 * The public feed drops a listing that was taken down, by id. On a restore, the listing is read
 * back through `viewListing` and put at its place by id (`insertById`). That read answers only
 * an `active` listing and refuses the rest, so a restore to `sold` or `deleted` comes back empty
 * or refused. The listing is then dropped quietly: it is not an error to show the player.
 * `contactPhone` and `isOwn` are the detail read's, not a feed row's, so they are left off.
 *
 * My own listings hold every status, so a decision about one of them reads that list again
 * rather than editing it. Returns the decision it applied, so the caller can leave a detail
 * screen whose listing went. A replayed restore is skipped, because `onAppForeground` already
 * reloads for it.
 */
export async function applyModeration(
  raw: unknown,
  stores: ModerationStores,
  replayed = false
): Promise<ModerationEventPayload | null> {
  const event = parseModerationEvent(raw);
  if (!event || event.service !== 'marketplace') return null;
  if (replayed && event.action === 'restored') return null;

  const { feedStore, mineStore, loadMine, viewListing } = stores;
  const mine = get(mineStore).rows.some((row) => row.id === event.id);

  const found = event.action === 'restored' ? await viewListing(event.id).catch(() => null) : null;
  if (found) {
    const { contactPhone: _phone, isOwn: _own, ...listing } = found;
    feedStore.update((page) => insertById(page, listing));
  } else {
    feedStore.update((page) => withoutId(page, event.id));
  }

  if (mine) await loadMine();
  return event;
}
