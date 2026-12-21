<!--
SPDX-FileCopyrightText: 2026 quissicutdeus

SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script lang="ts">
  import { useLocale, formatNumber } from '@mica/sdk';
  import type { BlabEngagement } from '@mica/shared/types';

  /**
   * Reply / mouth / ear, with counts.
   *
   * Counts come from the batched engagement read rather than columns on the Blab — an
   * `ear_count` would be a second copy of a fact the ears table already holds, and it drifts
   * the first time something removes an ear without decrementing.
   *
   * **Three actions, and report is not one of them** (MICA-97). It used to sit here as a
   * `ReportButton`, which is `size-icon-md` and filled where these three are `size-icon-sm`
   * outlines — so the one action a player almost never wants was the heaviest thing in the row,
   * on every post in the feed. It lives behind `BlabRow`'s overflow menu now, which only the
   * detail view offers: reporting is a thing you decide about a post you have stopped to read.
   */
  let {
    stats,
    onreply,
    onmouth,
    onear
  }: {
    stats?: BlabEngagement;
    onreply?: () => void;
    onmouth?: () => void;
    onear?: () => void;
  } = $props();

  const { t } = useLocale();

  const count = (n?: number) => (n && n > 0 ? formatNumber(n) : '');

  /**
   * The count is drawn inside the button, so it is part of what the button is called
   * (MICA-404): a bare `aria-label="Reply"` replaced it, a screen reader never heard how
   * many replies there were, and a speech user saying the "3" they can see reached
   * nothing (WCAG 2.5.3). No count on screen, none in the name.
   */
  const named = (action: string, n?: number) =>
    count(n) ? $t('blabber.actionCount', { action, count: count(n) }) : action;
</script>

<div class="text-on-surface-variant text-body-small mt-2 flex items-center gap-5">
  <button
    type="button"
    class="hover:text-primary duration-short ease-standard flex items-center gap-1.5 transition-colors"
    aria-label={named($t('blabber.reply'), stats?.replies)}
    onclick={onreply}
  >
    <svg
      class="size-icon-sm"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      stroke-width="1.5"
    >
      <path
        stroke-linecap="round"
        stroke-linejoin="round"
        d="M8 10.5h8M8 14h5m-5 6.5 3-3h5.5a3 3 0 0 0 3-3v-6a3 3 0 0 0-3-3h-9a3 3 0 0 0-3 3v6a3 3 0 0 0 3 3H8v3Z"
      />
    </svg>
    {count(stats?.replies)}
  </button>

  <button
    type="button"
    class="duration-short ease-standard flex items-center gap-1.5 transition-colors hover:text-emerald-400"
    class:text-emerald-400={stats?.mouthedByMe}
    aria-label={named(
      stats?.mouthedByMe ? $t('blabber.mouthed') : $t('blabber.mouth'),
      stats?.mouths
    )}
    aria-pressed={stats?.mouthedByMe ?? false}
    onclick={onmouth}
  >
    <svg
      class="size-icon-sm"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      stroke-width="1.5"
    >
      <path
        stroke-linecap="round"
        stroke-linejoin="round"
        d="M16.5 3.5 20 7l-3.5 3.5M20 7H8a4 4 0 0 0-4 4v1m3.5 8.5L4 17l3.5-3.5M4 17h12a4 4 0 0 0 4-4v-1"
      />
    </svg>
    {count(stats?.mouths)}
  </button>

  <button
    type="button"
    class="hover:text-error duration-short ease-standard flex items-center gap-1.5 transition-colors"
    class:text-error={stats?.earedByMe}
    aria-label={named(stats?.earedByMe ? $t('blabber.unear') : $t('blabber.ear'), stats?.ears)}
    aria-pressed={stats?.earedByMe ?? false}
    onclick={onear}
  >
    <svg
      class="size-icon-sm"
      viewBox="0 0 24 24"
      fill={stats?.earedByMe ? 'currentColor' : 'none'}
      stroke="currentColor"
      stroke-width="1.5"
    >
      <path
        stroke-linecap="round"
        stroke-linejoin="round"
        d="M12 20s-7-4.35-7-9.5A4.5 4.5 0 0 1 12 7.8 4.5 4.5 0 0 1 19 10.5c0 5.15-7 9.5-7 9.5Z"
      />
    </svg>
    {count(stats?.ears)}
  </button>
</div>
