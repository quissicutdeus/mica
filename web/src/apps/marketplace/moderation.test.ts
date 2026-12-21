// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { get, writable } from 'svelte/store';
import type { ListingPage } from '@mica/sdk';
import { applyModeration, insertById, type ModerationStores } from './moderation';

type Row = ListingPage['rows'][number];

const row = (id: number): Row => ({ id, title: `listing ${id}` }) as unknown as Row;

const stores = (feed: number[], mine: number[] = [], found: Row | null = null) => {
  const s = {
    feedStore: writable<ListingPage>({ rows: feed.map(row), nextCursor: null }),
    mineStore: writable<ListingPage>({ rows: mine.map(row), nextCursor: null }),
    loadMine: vi.fn().mockResolvedValue(undefined),
    viewListing: vi
      .fn()
      .mockResolvedValue(found ? { ...found, contactPhone: '555', isOwn: false } : null)
  };
  return s as typeof s & ModerationStores;
};

const decision = (action: 'hidden' | 'restored', id: number, service = 'marketplace') => ({
  service,
  id,
  action,
  parent_id: null
});
const feedIds = (s: ReturnType<typeof stores>) => get(s.feedStore).rows.map((r) => r.id);

describe('marketplace moderation push (MICA-427)', () => {
  it('drops a taken-down listing from the feed by id, reading nothing', async () => {
    const s = stores([3, 2, 1]);
    expect(await applyModeration(decision('hidden', 2), s)).toMatchObject({ id: 2 });
    expect(feedIds(s)).toEqual([3, 1]);
    expect(s.viewListing).not.toHaveBeenCalled();
    expect(s.loadMine).not.toHaveBeenCalled();
  });

  it('reads a restored listing by id into its place in the feed, without the detail fields', async () => {
    const s = stores([3, 1], [], row(2));
    await applyModeration(decision('restored', 2), s);
    expect(s.viewListing).toHaveBeenCalledWith(2);
    expect(feedIds(s)).toEqual([3, 2, 1]);
    expect(get(s.feedStore).rows[1]).not.toHaveProperty('contactPhone');
  });

  it('drops the listing quietly when the read is refused, as for a restore to sold', async () => {
    const s = stores([3, 2, 1]);
    s.viewListing.mockRejectedValue(new Error('That listing is no longer available.'));
    expect(await applyModeration(decision('restored', 2), s)).toMatchObject({ id: 2 });
    expect(feedIds(s)).toEqual([3, 1]);
  });

  it('puts nothing back when the read answers null, and reads my own list again', async () => {
    const s = stores([3], [2]);
    await applyModeration(decision('restored', 2), s);
    expect(feedIds(s)).toEqual([3]);
    expect(s.loadMine).toHaveBeenCalledTimes(1);
  });

  it('ignores another service, a malformed payload, and a replayed restore', async () => {
    const s = stores([2], [], row(2));
    expect(await applyModeration(decision('hidden', 2, 'blabber'), s)).toBeNull();
    expect(
      await applyModeration({ service: 'marketplace', id: -1, action: 'hidden' }, s)
    ).toBeNull();
    expect(await applyModeration(decision('restored', 2), s, true)).toBeNull();
    expect(feedIds(s)).toEqual([2]);
    expect(s.viewListing).not.toHaveBeenCalled();
  });
});

describe('insertById', () => {
  const page = (ids: number[], more: boolean): ListingPage => ({
    rows: ids.map(row),
    nextCursor: more ? 1 : null
  });
  const ids = (p: ListingPage) => p.rows.map((r) => r.id);

  it('places a row before the first older one, and replaces one with its id', () => {
    expect(ids(insertById(page([9, 5, 2], true), row(6)))).toEqual([9, 6, 5, 2]);
    expect(ids(insertById(page([9, 5, 2], true), row(5)))).toEqual([9, 5, 2]);
  });

  it('appends past the end only when the page is the last one', () => {
    expect(ids(insertById(page([9, 5], false), row(1)))).toEqual([9, 5, 1]);
    expect(ids(insertById(page([9, 5], true), row(1)))).toEqual([9, 5]);
  });
});
