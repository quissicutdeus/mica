// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Listing } from '@mica/shared/types';

/** What `Facets['marketplace']` reads and writes. MICA-172 — see `./accounts.ts`. */

/** A page of marketplace listings, as returned by the feed/search/mine reads. */
export interface ListingPage {
  rows: Listing[];
  nextCursor: number | null;
}

/** What `postListing` takes to create a new marketplace listing. */
export interface CreateListingInput {
  title: string;
  price: number;
  description: string;
  attachments: { photo_id: number }[];
}

/**
 * What `buy` answers (MICA-521): the contract's own output, `marketplaceContract.buy`,
 * written out so a hover reads as the answer rather than as schema internals.
 * `permissions.test.ts` holds the two equal, so neither can move alone. Not re-exported from
 * a barrel: `buy` is core only, so no add-on ever meets it.
 */
export type BuyListingOutcome =
  | { ok: true }
  | {
      ok: false;
      reason:
        | 'unavailable'
        | 'own_listing'
        | 'free'
        | 'exceeds_limit'
        | 'insufficient_funds'
        | 'seller_offline'
        | 'payment_failed';
    };
