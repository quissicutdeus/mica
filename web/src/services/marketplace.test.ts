// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { get } from 'svelte/store';

const serviceMock = vi.hoisted(() => ({ call: vi.fn() }));
/**
 * MICA-172: the specifier below is a **bare string** and TypeScript never checks it, so a
 * mock whose target has moved silently stops applying and every assertion here starts
 * passing against the real module. That is not hypothetical — the identical shape broke
 * `settingsSync.test.ts` during this ticket's first move commit, and was only noticed
 * because assertions happened to fail nearby. The `import type` below is inert at runtime
 * and exists solely so the compiler fails if this path ever stops resolving.
 */
import type * as UseServiceModule from '../../../sdk/host/useService';
void (null as unknown as typeof UseServiceModule);
vi.mock('../../../sdk/host/useService', () => ({ useService: () => serviceMock }));
const callMock = vi.hoisted(() => vi.fn());
vi.mock('../nui/call', () => ({ call: callMock }));

import {
  cachedListings,
  searchCachedListings,
  feedStore,
  mineStore,
  loadFeed,
  loadMine,
  postListing,
  markSold,
  removeListing,
  buy
} from './marketplace';
import { marketplaceContract } from '@mica/shared/contracts/marketplace';

describe('marketplace client store', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    feedStore.set({ rows: [], nextCursor: null });
    mineStore.set({ rows: [], nextCursor: null });
  });

  it('loadFeed populates feedStore from the feed action', async () => {
    serviceMock.call.mockResolvedValue({ rows: [{ id: 1 }], nextCursor: null });
    await loadFeed();
    expect(serviceMock.call).toHaveBeenCalledWith('feed', {}, { rows: [], nextCursor: null });
    expect(get(feedStore).rows).toEqual([{ id: 1 }]);
  });

  it('loadMine populates mineStore from the mine action', async () => {
    serviceMock.call.mockResolvedValue({ rows: [{ id: 2 }], nextCursor: null });
    await loadMine();
    expect(serviceMock.call).toHaveBeenCalledWith('mine', {}, { rows: [], nextCursor: null });
    expect(get(mineStore).rows).toEqual([{ id: 2 }]);
  });

  it('postListing calls create with the form fields and prepends the result to mineStore and feedStore', async () => {
    serviceMock.call.mockResolvedValue({
      id: 3,
      title: 'New',
      price: 10,
      description: 'd',
      status: 'active'
    });
    await postListing({ title: 'New', price: 10, description: 'd', attachments: [] });
    expect(serviceMock.call).toHaveBeenCalledWith('create', {
      title: 'New',
      price: 10,
      description: 'd',
      attachments: []
    });
    expect(get(mineStore).rows[0].id).toBe(3);
    expect(get(feedStore).rows[0].id).toBe(3);
  });

  // MICA-521: the typed call, with the price the buyer was shown, never one re-read.
  it('buy sends the id and the shown price through the contract and drops a bought row', async () => {
    feedStore.set({ rows: [{ id: 2, status: 'active' } as any], nextCursor: null });
    callMock.mockResolvedValue({ ok: true });
    await expect(buy(2, 150)).resolves.toEqual({ ok: true });
    expect(callMock).toHaveBeenCalledWith(marketplaceContract, 'buy', { id: 2, price: 150 });
    expect(get(feedStore).rows).toEqual([]);
  });

  it('buy leaves the feed alone and hands back the reason when refused', async () => {
    feedStore.set({ rows: [{ id: 2, status: 'active' } as any], nextCursor: null });
    callMock.mockResolvedValue({ ok: false, reason: 'insufficient_funds' });
    await expect(buy(2, 150)).resolves.toEqual({ ok: false, reason: 'insufficient_funds' });
    expect(get(feedStore).rows).toHaveLength(1);
  });

  // A lost reply is not one of the contract's refusals; inventing one would be a lie.
  it('buy throws, rather than naming a reason, when the reply never comes', async () => {
    callMock.mockRejectedValue(new Error('timeout'));
    await expect(buy(2, 150)).rejects.toThrow('timeout');
  });

  // MICA-521: `markSold` is no longer a sale; the server ends the listing as `remove` does.
  it('markSold reads the row as removed, not sold, on success', async () => {
    mineStore.set({ rows: [{ id: 1, status: 'active' } as any], nextCursor: null });
    serviceMock.call.mockResolvedValue(true);
    await markSold(1);
    expect(get(mineStore).rows[0].status).toBe('removed');
  });

  it('markSold leaves the row alone when the server refuses', async () => {
    mineStore.set({ rows: [{ id: 1, status: 'active' } as any], nextCursor: null });
    serviceMock.call.mockResolvedValue(false);
    await markSold(1);
    expect(get(mineStore).rows[0].status).toBe('active');
  });

  it('removeListing updates the row status in mineStore optimistically on success', async () => {
    mineStore.set({ rows: [{ id: 1, status: 'active' } as any], nextCursor: null });
    serviceMock.call.mockResolvedValue(true);
    await removeListing(1);
    expect(get(mineStore).rows[0].status).toBe('removed');
  });

  it('searches the feed and own listings once each, active rows only (MICA-248)', () => {
    const row = (id: number, title: string, status: 'active' | 'sold' = 'active') => ({
      id,
      title,
      description: 'desc',
      price: 1,
      status
    });
    feedStore.set({
      rows: [row(1, 'Dirt Bike'), row(2, 'Burner Phone')] as never,
      nextCursor: null
    });
    // Own listings overlap the feed on id 1 and add a sold row that the feed never shows.
    mineStore.set({
      rows: [row(1, 'Dirt Bike'), row(3, 'Old Bike', 'sold')] as never,
      nextCursor: null
    });

    expect(get(cachedListings).map((l) => l.id)).toEqual([1, 2]);
    expect(searchCachedListings('bike').map((l) => l.id)).toEqual([1]);
    expect(searchCachedListings('DESC').map((l) => l.id)).toEqual([1, 2]);
    expect(searchCachedListings('')).toEqual([]);
  });
});
