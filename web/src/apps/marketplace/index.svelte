<!--
SPDX-FileCopyrightText: 2026 quissicutdeus

SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script lang="ts">
  import {
    Screen,
    registerMessages,
    useAppEvents,
    useAppLevels,
    useDeepLink,
    useLocale,
    useMarketplace,
    MODERATION_APP_EVENT,
    type AppProps
  } from '@mica/sdk';
  import { applyModeration } from './moderation';
  import { applySold, parseSoldEvent, SOLD_APP_EVENT } from './sold';
  import Feed from './components/Feed.svelte';
  import ListingDetail from './components/ListingDetail.svelte';
  import CreateListing from './components/CreateListing.svelte';
  import MyListings from './components/MyListings.svelte';
  import en from './locales/en.json';
  import de from './locales/de.json';

  // MICA-215: Snatchr's own catalog, registered once for every screen under it.
  registerMessages('marketplace', { en, de });
  const { t } = useLocale();

  let { onback, listingId }: AppProps & { listingId?: number } = $props();

  type MarketplaceScreen =
    { name: 'feed' } | { name: 'detail'; id: number } | { name: 'create' } | { name: 'mine' };

  let screen = $state<MarketplaceScreen>({ name: 'feed' });

  /**
   * A listing taken down or restored (MICA-427). `moderation.ts` applies it to the lists; a
   * detail screen whose listing was taken down goes back to the feed, because the listing is no
   * longer there to show.
   */
  const marketplace = useMarketplace();
  useAppEvents('marketplace').on(MODERATION_APP_EVENT, (event) => {
    void applyModeration(event.payload, marketplace, event.replayed)
      .then((decision) => {
        if (
          decision?.action === 'hidden' &&
          screen.name === 'detail' &&
          screen.id === decision.id
        ) {
          screen = { name: 'feed' };
        }
      })
      .catch((error: unknown) => {
        console.warn('micaOS Snatchr: could not apply a moderation update', error);
      });
  });

  /**
   * One of this player's listings was bought (MICA-521): it reads `sold` in My Listings and
   * leaves the feed. No toast here: the push carries the server's `notify`, which the shell
   * raises (and files in the shade) whether or not Snatchr is open, and a second one from the
   * app would tell the seller twice.
   */
  useAppEvents('marketplace').on(SOLD_APP_EVENT, (event) => {
    const sold = parseSoldEvent(event.payload);
    if (sold) applySold(sold, marketplace);
  });

  /**
   * Open the listing a search result named (MICA-286).
   *
   * No wait for the feed: `ListingDetail` reads its own row by id, so a link into a
   * listing that is not in the cached page still lands on the listing rather than on the
   * feed. That is why this returns `true` immediately, unlike the deep links whose target
   * has to exist in a store first.
   */
  useDeepLink('marketplace', () => {
    if (!listingId) return false;
    screen = { name: 'detail', id: listingId };
    return true;
  });

  const app = useAppLevels({
    appId: 'marketplace',
    title: () => $t('marketplace.title'),
    onback: () => onback(),
    levels: [
      {
        open: () => screen.name !== 'feed',
        close: () => (screen = { name: 'feed' })
      }
    ]
  });
</script>

<Screen title={app.title} onback={app.back}>
  {#if screen.name === 'feed'}
    <Feed
      onselect={(id: number) => (screen = { name: 'detail', id })}
      onCreate={() => (screen = { name: 'create' })}
      onMyListings={() => (screen = { name: 'mine' })}
    />
  {:else if screen.name === 'detail'}
    <!-- Keyed by id: a deep link to another listing while one is open changes only the id,
         and `ListingDetail` reads its row on mount and on foreground, so without a remount
         it went on showing the first listing (MICA-413). -->
    {#key screen.id}
      <ListingDetail id={screen.id} />
    {/key}
  {:else if screen.name === 'create'}
    <CreateListing
      onposted={(id: number) => (screen = { name: 'detail', id })}
      oncancel={() => (screen = { name: 'feed' })}
    />
  {:else if screen.name === 'mine'}
    <MyListings />
  {/if}
</Screen>
