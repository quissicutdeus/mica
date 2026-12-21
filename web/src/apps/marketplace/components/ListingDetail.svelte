<!--
SPDX-FileCopyrightText: 2026 quissicutdeus

SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script lang="ts">
  import {
    Button,
    ConfirmDialog,
    formatCurrency,
    isRefusal,
    MediaThumb,
    onAppForeground,
    ReportButton,
    ReportDialog,
    Skeleton,
    useCall,
    useLocale,
    useMarketplace,
    useMessages,
    usePhoneNotification
  } from '@mica/sdk';
  import type { Listing } from '@mica/shared/types';

  // No `onback`: `Screen`'s header back leaves this level (`useAppLevels`), and a second
  // arrow in the body was the same control twice (MICA-418).
  let { id }: { id: number } = $props();

  const { viewListing, buy } = useMarketplace();
  const { startCall } = useCall();
  const { startText } = useMessages();
  const { t } = useLocale();
  const { toast } = usePhoneNotification('marketplace');

  type Refusal = Extract<Awaited<ReturnType<typeof buy>>, { ok: false }>['reason'];

  /** One line per refusal (MICA-521), so a player is told which of the seven it was. */
  const REFUSAL_KEY: Record<Refusal, string> = {
    unavailable: 'marketplace.buyRefusedUnavailable',
    own_listing: 'marketplace.buyRefusedOwnListing',
    free: 'marketplace.buyRefusedFree',
    exceeds_limit: 'marketplace.buyRefusedExceedsLimit',
    insufficient_funds: 'marketplace.buyRefusedInsufficientFunds',
    seller_offline: 'marketplace.buyRefusedSellerOffline',
    payment_failed: 'marketplace.buyRefusedPaymentFailed'
  };

  let listing = $state<(Listing & { contactPhone: string | null; isOwn: boolean }) | null>(null);
  let reporting = $state(false);
  let confirmingBuy = $state(false);
  let buying = $state(false);

  /**
   * Somebody else's listing, still up, with a price to pay. The server refuses each of the
   * others on its own (`own_listing`, `unavailable`, `free`); hiding the button for them is so
   * a player is never offered a choice that can only be refused.
   */
  const canBuy = $derived(
    !!listing && !listing.isOwn && listing.status === 'active' && listing.price > 0
  );

  /**
   * Pays the price this screen showed, never one typed or re-read: the server charges only the
   * `price` it is sent, and refuses one that is no longer the listing's (MICA-521).
   */
  async function confirmBuy(): Promise<void> {
    if (!listing || buying) return;
    const { id: listingId, price, title } = listing;
    buying = true;
    try {
      const outcome = await buy(listingId, price);
      if (outcome.ok) {
        if (listing?.id === listingId) listing = { ...listing, status: 'sold' };
        toast.show({
          type: 'success',
          app: 'marketplace',
          message: $t('marketplace.bought', { title })
        });
      } else {
        toast.show({ type: 'error', app: 'marketplace', message: $t(REFUSAL_KEY[outcome.reason]) });
      }
    } catch (error) {
      // A keyed refusal (rate limited, no phone in hand, …) is the server saying no before
      // anything moved: show its own line, already in the player's language. Not
      // `server.generic`: that is any unplanned throw, one inside the payment included, where
      // money may have moved — so it reads like a reply that never came, "check your bank".
      // The key compared directly: a negated `isRefusal(error, key)` narrows `error` to `never`.
      const refusal = isRefusal(error) && error.key !== 'server.generic' ? error : null;
      toast.show({
        type: 'error',
        app: 'marketplace',
        message: refusal ? refusal.message : $t('marketplace.buyCouldNotConfirm')
      });
    } finally {
      buying = false;
      confirmingBuy = false;
    }
  }

  // Every visit, not once per session — apps stay resident (AGENTS.md §11, MICA-413).
  onAppForeground('marketplace', () => {
    void viewListing(id).then((row) => (listing = row));
  });
</script>

{#if !listing}
  <div class="p-4"><Skeleton count={3} height="h-20" /></div>
{:else}
  <div class="flex flex-col gap-3 p-4">
    {#if listing.attachments && listing.attachments.length > 0}
      <div class="flex gap-2 overflow-x-auto">
        {#each listing.attachments as att (att.id)}
          <MediaThumb item={att.media} class="h-40 w-40 shrink-0 rounded-box" />
        {/each}
      </div>
    {/if}
    <p class="text-on-surface text-title-large">{listing.title}</p>
    <p class="text-on-surface-variant text-body-large">
      ${formatCurrency(listing.price)}
      {#if listing.status === 'sold'}
        · <span data-testid="marketplace-listing-sold">{$t('marketplace.statusSold')}</span>
      {/if}
    </p>
    <p class="text-on-surface text-body-medium">{listing.description}</p>

    <div class="mt-2 flex items-center gap-2">
      {#if canBuy}
        <Button
          data-testid="marketplace-buy"
          disabled={buying}
          onclick={() => (confirmingBuy = true)}
        >
          {$t('marketplace.buy', { price: formatCurrency(listing.price) })}
        </Button>
      {/if}
      {#if listing.contactPhone}
        <Button onclick={() => startCall(listing!.contactPhone!)}>{$t('marketplace.call')}</Button>
        <Button variant="secondary" onclick={() => startText(listing!.contactPhone!)}>
          {$t('marketplace.text')}
        </Button>
      {/if}
      {#if !listing.isOwn}
        <ReportButton subject="listing" size="header" onclick={() => (reporting = true)} />
      {/if}
    </div>
  </div>
{/if}

{#if confirmingBuy && listing}
  <ConfirmDialog
    title={$t('marketplace.buyConfirmTitle', { title: listing.title })}
    message={$t('marketplace.buyConfirmMessage', { price: formatCurrency(listing.price) })}
    confirmText={$t('marketplace.buyConfirm', { price: formatCurrency(listing.price) })}
    cancelText={$t('marketplace.cancel')}
    confirmVariant="primary"
    isLoading={buying}
    onconfirm={() => void confirmBuy()}
    oncancel={() => (confirmingBuy = false)}
  />
{/if}

{#if reporting}
  <ReportDialog
    targetTable="mica_marketplace"
    targetId={id}
    appId="marketplace"
    onclose={() => (reporting = false)}
  />
{/if}
