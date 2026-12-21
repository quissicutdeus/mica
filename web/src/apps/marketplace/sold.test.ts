// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import { get, writable } from 'svelte/store';
import type { ListingPage } from '@mica/sdk';
import { applySold, parseSoldEvent } from './sold';

const row = (id: number, status = 'active') =>
  ({ id, title: `#${id}`, price: 10, status }) as ListingPage['rows'][number];

describe('the sold push (MICA-521)', () => {
  it('parses the shape the server sends', () => {
    expect(parseSoldEvent({ id: 4, title: 'Dirt Bike', price: 4500 })).toEqual({
      id: 4,
      title: 'Dirt Bike',
      price: 4500
    });
  });

  it.each([
    null,
    'sold',
    { id: '4', title: 'x', price: 1 },
    { id: 0, title: 'x', price: 1 },
    { id: 1.5, title: 'x', price: 1 },
    { id: 4, price: 1 },
    { id: 4, title: 'x', price: Number.NaN }
  ])('drops a malformed payload: %j', (raw) => {
    expect(parseSoldEvent(raw)).toBeNull();
  });

  it('marks the listing sold in My Listings and drops it from the feed, touching no other', () => {
    const mineStore = writable<ListingPage>({ rows: [row(1), row(2)], nextCursor: null });
    const feedStore = writable<ListingPage>({ rows: [row(1), row(3)], nextCursor: 9 });
    applySold({ id: 1, title: '#1', price: 10 }, { mineStore, feedStore });
    expect(get(mineStore).rows.map((r) => r.status)).toEqual(['sold', 'active']);
    expect(get(feedStore)).toEqual({ rows: [row(3)], nextCursor: 9 });
  });
});
