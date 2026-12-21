// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

// @vitest-environment jsdom
/**
 * MICA-172: which facet set this file's subject resolves against. The in-process set
 * now lives in `web/src/host/`, outside the SDK, and `sdk/index.ts` no longer pulls it in
 * on a test's behalf — a package cannot import its consumer. A test file is its own entry
 * point, so it says which side it stands in for: in-process, standing in for the shell.
 */
import '../../../host/registerFacets';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent, screen, waitFor } from '@testing-library/svelte';

// jsdom has no `Element.animate`, and the Buy confirmation (`ConfirmDialog`) fades in through
// `lib/motion`. The stub is `RecentlyDeleted.test.ts`'s, which resolves `onfinish` the way a
// real animation would.
if (!Element.prototype.animate) {
  Element.prototype.animate = vi.fn(function mockAnimate() {
    let onfinish: (() => void) | null = null;
    queueMicrotask(() => onfinish?.());
    return {
      cancel: () => {},
      finish: () => {},
      startTime: 0,
      currentTime: 0,
      effect: { getComputedTiming: () => ({ duration: 0 }) },
      set onfinish(fn: (() => void) | null) {
        onfinish = fn;
      },
      get onfinish() {
        return onfinish;
      }
    };
  }) as unknown as typeof Element.prototype.animate;
}

const marketplaceMock = vi.hoisted(() => ({ viewListing: vi.fn(), buy: vi.fn() }));
const toastMock = vi.hoisted(() => ({ show: vi.fn() }));
const callMock = vi.hoisted(() => ({ startCall: vi.fn() }));
const messagesMock = vi.hoisted(() => ({ startText: vi.fn() }));

vi.mock('@mica/sdk', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useMarketplace: () => marketplaceMock,
  useCall: () => callMock,
  useMessages: () => messagesMock,
  usePhoneNotification: () => ({ toast: toastMock })
}));

import ListingDetail from './ListingDetail.svelte';
import { currentApp } from '../../../shell/state/navigation';

import { registerMessages, ServiceRefusal } from '@mica/sdk';
import en from '../locales/en.json';
import de from '../locales/de.json';

// MICA-215: `index.svelte` registers the `marketplace` namespace for the running app.
// This test renders one screen on its own, so it stands in for the entry point —
// otherwise every `$t` here resolves to its own key.
registerMessages('marketplace', { en, de });

const listing = {
  id: 1,
  title: 'Dirt Bike',
  price: 4500,
  description: 'Runs great',
  status: 'active',
  attachments: [],
  contactPhone: '555-0100',
  isOwn: false
};

describe('ListingDetail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentApp.set({ id: 'marketplace', props: {} });
  });

  it('renders title, price, description, and never renders the raw phone number', async () => {
    marketplaceMock.viewListing.mockResolvedValue(listing);
    render(ListingDetail, { props: { id: 1 } });
    await waitFor(() => screen.getByText('Dirt Bike'));
    // MICA-415: through `formatCurrency` with Bank's `$`, not the bare number it was.
    expect(screen.getByText('$4,500.00')).toBeTruthy();
    expect(screen.getByText('Runs great')).toBeTruthy();
    expect(screen.queryByText('555-0100')).toBeNull();
  });

  it('Call button starts a call to the resolved contactPhone', async () => {
    marketplaceMock.viewListing.mockResolvedValue(listing);
    render(ListingDetail, { props: { id: 1 } });
    await waitFor(() => screen.getByText('Call'));
    await fireEvent.click(screen.getByText('Call'));
    expect(callMock.startCall).toHaveBeenCalledWith('555-0100');
  });

  it('Text button starts a text to the resolved contactPhone', async () => {
    marketplaceMock.viewListing.mockResolvedValue(listing);
    render(ListingDetail, { props: { id: 1 } });
    await waitFor(() => screen.getByText('Text'));
    await fireEvent.click(screen.getByText('Text'));
    expect(messagesMock.startText).toHaveBeenCalledWith('555-0100');
  });

  it("hides Report when the listing is the viewer's own", async () => {
    marketplaceMock.viewListing.mockResolvedValue({ ...listing, isOwn: true });
    render(ListingDetail, { props: { id: 1 } });
    await waitFor(() => screen.getByText('Dirt Bike'));
    expect(screen.queryByLabelText(/Report/)).toBeNull();
  });

  it('shows Report when the listing is not the viewer’s own', async () => {
    marketplaceMock.viewListing.mockResolvedValue(listing);
    render(ListingDetail, { props: { id: 1 } });
    await waitFor(() => screen.getByLabelText(/Report/));
    expect(screen.getByLabelText(/Report/)).toBeTruthy();
  });

  /**
   * MICA-413: an app is resident, so `onMount` runs once per session and a screen left open
   * shows what was true the first time. One load on mount — the app is already in front —
   * and one more each time it comes back, never two for one visit.
   */
  it('reads the listing once per visit to the foreground', async () => {
    marketplaceMock.viewListing.mockResolvedValue(listing);
    render(ListingDetail, { props: { id: 1 } });
    await waitFor(() => screen.getByText('Dirt Bike'));
    expect(marketplaceMock.viewListing).toHaveBeenCalledTimes(1);

    currentApp.set({ id: 'home', props: {} });
    currentApp.set({ id: 'marketplace', props: {} });
    expect(marketplaceMock.viewListing).toHaveBeenCalledTimes(2);
    expect(marketplaceMock.viewListing).toHaveBeenLastCalledWith(1);
  });

  describe('Buy (MICA-521)', () => {
    const buyButton = () => screen.queryByTestId('marketplace-buy');

    it.each([
      ['their own', { isOwn: true }],
      ['already sold', { status: 'sold' }],
      ['free', { price: 0 }]
    ])('offers no Buy on a listing that is %s', async (_what, patch) => {
      marketplaceMock.viewListing.mockResolvedValue({ ...listing, ...patch });
      render(ListingDetail, { props: { id: 1 } });
      await waitFor(() => screen.getByText('Dirt Bike'));
      expect(buyButton()).toBeNull();
    });

    it('shows the price on the button and asks before paying', async () => {
      marketplaceMock.viewListing.mockResolvedValue(listing);
      render(ListingDetail, { props: { id: 1 } });
      await waitFor(() => expect(buyButton()?.textContent).toContain('$4,500.00'));
      await fireEvent.click(buyButton()!);
      expect(marketplaceMock.buy).not.toHaveBeenCalled();
      expect(screen.getByRole('dialog')).toBeTruthy();
    });

    it('pays the shown price on confirm, then reads Sold and drops the button', async () => {
      marketplaceMock.viewListing.mockResolvedValue(listing);
      marketplaceMock.buy.mockResolvedValue({ ok: true });
      render(ListingDetail, { props: { id: 1 } });
      await waitFor(() => buyButton());
      await fireEvent.click(buyButton()!);
      await fireEvent.click(screen.getByRole('button', { name: 'Pay $4,500.00' }));
      expect(marketplaceMock.buy).toHaveBeenCalledWith(1, 4500);
      await waitFor(() => screen.getByTestId('marketplace-listing-sold'));
      expect(buyButton()).toBeNull();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(toastMock.show).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'success', message: 'You bought Dirt Bike' })
      );
    });

    it('cancel closes the dialog and pays nothing', async () => {
      marketplaceMock.viewListing.mockResolvedValue(listing);
      render(ListingDetail, { props: { id: 1 } });
      await waitFor(() => buyButton());
      await fireEvent.click(buyButton()!);
      await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(marketplaceMock.buy).not.toHaveBeenCalled();
    });

    it.each([
      ['unavailable', 'This listing is no longer available.'],
      ['own_listing', "You can't buy your own listing."],
      ['free', "This listing is free; there's nothing to pay."],
      ['exceeds_limit', "That's more than a single payment can move."],
      ['insufficient_funds', 'Not enough money in your bank account.'],
      ['seller_offline', "The seller isn't around right now. Try again later."],
      ['payment_failed', "The payment didn't go through. Check your bank before trying again."]
    ])('a %s refusal toasts its own line and leaves the listing up', async (reason, line) => {
      marketplaceMock.viewListing.mockResolvedValue(listing);
      marketplaceMock.buy.mockResolvedValue({ ok: false, reason });
      render(ListingDetail, { props: { id: 1 } });
      await waitFor(() => buyButton());
      await fireEvent.click(buyButton()!);
      await fireEvent.click(screen.getByRole('button', { name: 'Pay $4,500.00' }));
      await waitFor(() =>
        expect(toastMock.show).toHaveBeenCalledWith(
          expect.objectContaining({ type: 'error', message: line })
        )
      );
      expect(screen.queryByTestId('marketplace-listing-sold')).toBeNull();
      expect(buyButton()).toBeTruthy();
    });

    // Crosshair's MICA-521 review: a keyed refusal is the server saying no with nothing moved, so
    // "check your bank" would mislead; its own (already translated) line is what to show.
    it('a keyed service refusal shows its own line, not "could not confirm"', async () => {
      marketplaceMock.viewListing.mockResolvedValue(listing);
      marketplaceMock.buy.mockRejectedValue(
        new ServiceRefusal('server.rateLimited', 'Slow down a little.')
      );
      render(ListingDetail, { props: { id: 1 } });
      await waitFor(() => buyButton());
      await fireEvent.click(buyButton()!);
      await fireEvent.click(screen.getByRole('button', { name: 'Pay $4,500.00' }));
      await waitFor(() =>
        expect(toastMock.show).toHaveBeenCalledWith(
          expect.objectContaining({ type: 'error', message: 'Slow down a little.' })
        )
      );
      expect(toastMock.show).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('marketplace-listing-sold')).toBeNull();
    });

    // Crosshair's second MICA-521 note: `server.generic` is any unplanned server throw, one
    // inside the payment included, so money may have moved; it must not read as a clean no.
    it('a server.generic refusal says the buy could not be confirmed', async () => {
      marketplaceMock.viewListing.mockResolvedValue(listing);
      marketplaceMock.buy.mockRejectedValue(
        new ServiceRefusal('server.generic', 'Something went wrong.')
      );
      render(ListingDetail, { props: { id: 1 } });
      await waitFor(() => buyButton());
      await fireEvent.click(buyButton()!);
      await fireEvent.click(screen.getByRole('button', { name: 'Pay $4,500.00' }));
      await waitFor(() =>
        expect(toastMock.show).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'error',
            message: "Couldn't confirm the purchase. Check your bank before trying again."
          })
        )
      );
      expect(toastMock.show).toHaveBeenCalledTimes(1);
    });

    it('a lost reply says the buy could not be confirmed, not a refusal', async () => {
      marketplaceMock.viewListing.mockResolvedValue(listing);
      marketplaceMock.buy.mockRejectedValue(new Error('timeout'));
      render(ListingDetail, { props: { id: 1 } });
      await waitFor(() => buyButton());
      await fireEvent.click(buyButton()!);
      await fireEvent.click(screen.getByRole('button', { name: 'Pay $4,500.00' }));
      await waitFor(() =>
        expect(toastMock.show).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'error',
            message: "Couldn't confirm the purchase. Check your bank before trying again."
          })
        )
      );
    });
  });
});
