// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { registerFacet } from '../../../../sdk/host/current';
import {
  feedStore,
  mineStore,
  loadFeed,
  searchListings,
  loadMine,
  viewListing,
  postListing,
  buy,
  markSold,
  removeListing
} from '../../services/marketplace';

/** OS Service Hook for Marketplace. */
export function marketplace() {
  return {
    feedStore,
    mineStore,
    loadFeed,
    searchListings,
    loadMine,
    viewListing,
    postListing,
    /**
     * Core-only (MICA-521): it moves the caller's money, so `FACET_MEMBERS` leaves it out and
     * the shell refuses it from an add-on frame.
     */
    buy,
    markSold,
    removeListing
  };
}

registerFacet('marketplace', marketplace);
