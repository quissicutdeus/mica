// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Listing } from '@mica/shared/types';
import { mockListings } from '../data';
import { chargeMockBank } from './bank';
import type { MockHandler } from '../registry';

/**
 * The listings this mock's player put up. Kept beside the rows rather than as a `citizenid` on
 * them: no listing on the wire names its seller (MICA-433), and `view`'s `isOwn` is how the
 * server answers "is this mine" without one.
 */
const mine = new Set<number>([1]);

export const mocks: Record<string, MockHandler> = {
  'marketplace:feed': () => ({
    rows: mockListings.filter((l) => l.status === 'active'),
    nextCursor: null
  }),
  'marketplace:search': ({ q = '' }: { q?: string } = {}) => ({
    rows: mockListings.filter(
      (l) =>
        l.status === 'active' &&
        (l.title.toLowerCase().includes(q.toLowerCase()) ||
          l.description.toLowerCase().includes(q.toLowerCase()))
    ),
    nextCursor: null
  }),
  'marketplace:mine': () => ({ rows: mockListings, nextCursor: null }),
  'marketplace:view': ({ id }: { id: number }) => {
    const listing = mockListings.find((l) => l.id === id);
    return listing ? { ...listing, contactPhone: '555-0100', isOwn: mine.has(listing.id) } : null;
  },
  'marketplace:create': ({
    title,
    price,
    description
  }: {
    title: string;
    price: number;
    description: string;
  }) => {
    const id = Math.max(0, ...mockListings.map((l) => l.id)) + 1;
    const now = new Date().toISOString();
    const created: Listing = {
      id,
      title,
      price,
      description,
      status: 'active',
      created_at: now,
      updated_at: now,
      attachments: []
    };
    mockListings.push(created);
    mine.add(id);
    return created;
  },
  /**
   * The server's refusals in its order (MICA-521): a listing that is not `active` or not at the
   * price shown is `unavailable`, then the caller's own, then a free one, then a balance that
   * is short. A buy that goes through takes the price from the mock bank balance and leaves the
   * listing `sold`, so Bank and the feed both move the way they do in game.
   */
  'marketplace:buy': ({ id, price }: { id: number; price: number }) => {
    const listing = mockListings.find((l) => l.id === id);
    if (!listing || listing.status !== 'active' || listing.price !== price) {
      return { ok: false, reason: 'unavailable' };
    }
    if (mine.has(listing.id)) return { ok: false, reason: 'own_listing' };
    if (listing.price === 0) return { ok: false, reason: 'free' };
    if (!chargeMockBank(listing.price, 'Snatchr', listing.title)) {
      return { ok: false, reason: 'insufficient_funds' };
    }
    listing.status = 'sold';
    return { ok: true };
  },
  /** No longer a sale (MICA-521): it ends the listing exactly as `remove` does. */
  'marketplace:markSold': ({ id }: { id: number }) => {
    const listing = mockListings.find((l) => l.id === id);
    if (listing) listing.status = 'removed';
    return !!listing;
  },
  'marketplace:remove': ({ id }: { id: number }) => {
    const listing = mockListings.find((l) => l.id === id);
    if (listing) listing.status = 'removed';
    return !!listing;
  }
};
