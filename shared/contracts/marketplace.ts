// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { defineContract, responseType } from '../contract';
import { s } from '../schema';
import type { Listing } from '../types';

/** Keyset paging, the same three-valued cursor every paged read here takes. */
const page = {
  cursor: s.positiveInt().nullable().optional(),
  limit: s.positiveInt().optional()
};

type Page = { rows: Listing[]; nextCursor: number | null };

/**
 * Every way a `buy` can be refused, closed so the UI has one string to translate for each.
 *
 * - `unavailable`        — no such listing, it is no longer `active` (sold, closed, moderated,
 *                          or another buyer won), or its price is not the one shown.
 * - `own_listing`        — the caller is the seller.
 * - `free`               — the listing's price is 0: nothing to pay, so nothing to buy.
 * - `exceeds_limit`      — the price is above `mica_bank_transfer_max`, the ceiling every
 *                          player-to-player payment has.
 * - `insufficient_funds` — the buyer's bank balance is short.
 * - `seller_offline`     — the seller is not connected; `transfer` cannot credit them.
 * - `payment_failed`     — the framework refused the debit or the credit. Nothing moved, or
 *                          what moved was refunded (or, if the refund failed too, the server
 *                          has logged it for a human).
 *
 * A real schema, not a `responseType`, so the server checks its own reply (MICA-433): a
 * `transfer` outcome carries both citizenids, and none of that may reach the buyer.
 */
const buyResult = s.union([
  s.object({ ok: s.literal(true) }, { unknownKeys: 'strip' }),
  s.object(
    {
      ok: s.literal(false),
      reason: s.enum([
        'unavailable',
        'own_listing',
        'free',
        'exceeds_limit',
        'insufficient_funds',
        'seller_offline',
        'payment_failed'
      ])
    },
    { unknownKeys: 'strip' }
  )
]);

/**
 * Classified listings. Every action is hand-written, `create` included: the generic one is
 * disabled because a listing's attachments are rows in a second table and its status is a
 * transition rather than a field.
 *
 * `price` is an `int(11)` — the same signed 32-bit range `defineService` gives every declared
 * int — and it is declared as one. `requirePrice` refused a fraction and a negative and said
 * nothing about the ceiling, so `Number.MAX_SAFE_INTEGER` reached MySQL, which in non-strict
 * mode clamps and reports success: a listing priced at two billion and something, and the
 * seller told it saved exactly as typed.
 */
export const marketplaceContract = defineContract({
  id: 'marketplace',
  actions: {
    create: {
      input: s.object({
        /** `mica_marketplace.title` is a varchar(100). */
        title: s.string({ min: 1, max: 100 }),
        price: s.int({ min: 0, max: 2147483647 }),
        /** `description` is `text`. */
        description: s.string({ min: 1, max: 65535 }),
        /**
         * Ownership is `resolveOwnedAttachments`' job — a `photo_id` naming a row the caller
         * does not own is dropped there, because "is this mine" is a query rather than a
         * shape. The count cap is `MAX_ATTACHMENTS`, applied before the resolver does the
         * work the cap exists to bound.
         */
        attachments: s.array(s.object({ photo_id: s.positiveInt() }), { max: 4 }).optional()
      }),
      output: responseType<Listing>()
    },

    /** One listing, plus the seller's contact number and whether it is the caller's own. */
    view: {
      input: s.object({ id: s.positiveInt() }),
      output: responseType<Listing & { contactPhone: string | null; isOwn: boolean }>()
    },

    feed: { input: s.object(page), output: responseType<Page>() },

    /**
     * `q` used to fall back to `''` when absent, which is a `LIKE '%%'` over the whole public
     * table on a payload that named nothing. Required now; an empty string is still legal,
     * because clearing a search box is a real thing to do and the paging bounds the answer.
     */
    search: {
      input: s.object({ q: s.string({ max: 64 }), ...page }),
      output: responseType<Page>()
    },

    /** The caller's own listings, every status. Not a public read: full rows. */
    mine: { input: s.object(page), output: responseType<Page>() },

    /**
     * Buy a listing (MICA-521): the only thing that marks one `sold`. The server moves `price`
     * from the caller's bank balance to the seller's through `Payments.transfer`, and records
     * the caller as the buyer, or moves nothing and leaves the listing up.
     *
     * `price` is the price the buyer was shown, and the server buys only at that price. A listing
     * cannot be repriced today, so it never differs; it is here so that a buyer is never charged
     * a number they did not see, whatever a later edit path does.
     */
    buy: {
      input: s.object({ id: s.positiveInt(), price: s.int({ min: 0, max: 2147483647 }) }),
      output: buyResult
    },

    /**
     * **Kept under its old name and no longer a sale (MICA-521).** It ends the seller's own
     * listing exactly as `remove` does: status `removed`, no buyer, and it never counts as a
     * sale anywhere, MICA-148's `onListingSold` included. The name stays because `markSold` is
     * a member of the published `useMarketplace` facet, and renaming it breaks add-ons nobody
     * in this repo can see. The phone's own UI calls `remove`.
     */
    markSold: { input: s.object({ id: s.positiveInt() }), output: responseType<boolean>() },
    remove: { input: s.object({ id: s.positiveInt() }), output: responseType<boolean>() }
  }
});
