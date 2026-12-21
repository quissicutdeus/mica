// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ListingPage, useMarketplace } from '@mica/sdk';

/** The push a seller gets when somebody buys one of their listings (MICA-521). */
export const SOLD_APP_EVENT = 'sold';

export interface SoldEvent {
  id: number;
  title: string;
  price: number;
}

/** The part of the marketplace facet a sale touches. */
export type SoldStores = Pick<ReturnType<typeof useMarketplace>, 'feedStore' | 'mineStore'>;

/**
 * The payload as the server sent it, or `null` for anything not shaped like a sale. A push is
 * read as untrusted the way every app event is: a malformed one is dropped, never half-applied.
 */
export function parseSoldEvent(raw: unknown): SoldEvent | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { id, title, price } = raw as Record<string, unknown>;
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) return null;
  if (typeof title !== 'string' || typeof price !== 'number' || !Number.isFinite(price)) {
    return null;
  }
  return { id, title, price };
}

const withStatusSold = (page: ListingPage, id: number): ListingPage => ({
  ...page,
  rows: page.rows.map((row) => (row.id === id ? { ...row, status: 'sold' } : row))
});

/**
 * A sale, applied to what Snatchr holds: the listing reads `sold` in My Listings and leaves the
 * public feed, which holds only `active` rows. Edited in place rather than re-read, because the
 * push already says everything that changed.
 */
export function applySold(event: SoldEvent, stores: SoldStores): void {
  stores.mineStore.update((page) => withStatusSold(page, event.id));
  stores.feedStore.update((page) => ({
    ...page,
    rows: page.rows.filter((row) => row.id !== event.id)
  }));
}
