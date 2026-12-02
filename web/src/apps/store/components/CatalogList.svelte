<!--
SPDX-FileCopyrightText: 2026 quissicutdeus

SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script lang="ts">
  import { AppIconTile, type AppManifest, flattenTile, useLocale } from '@mica/sdk';

  const { t } = useLocale();

  /**
   * The Store's catalog tab — every add-on on offer, installed or not.
   *
   * Split out of `index.svelte` at six hundred lines, where the catalog list, the
   * installed list and the detail page were three unrelated screens sharing a file.
   */
  let {
    apps,
    isInstalled,
    onselect,
    oninstall,
    onuninstall,
    unavailable = () => null
  }: {
    apps: AppManifest[];
    isInstalled: (id: string) => boolean;
    onselect: (app: AppManifest) => void;
    oninstall: (app: AppManifest) => void;
    onuninstall: (app: AppManifest) => void;
    /** Why this server cannot install the app, or `null` (MICA-169). Shown, never hidden. */
    unavailable?: (app: AppManifest) => string | null;
  } = $props();
</script>

<!-- Catalog Overview Section -->
<div class="space-y-3">
  <h2 class="text-on-surface-variant text-body-small tracking-wider uppercase">
    {$t('store.featured')}
  </h2>
  <div class="grid w-full gap-3">
    {#each apps as app (app.id)}
      {@const installed = isInstalled(app.id)}
      {@const reason = installed ? null : unavailable(app)}
      <div
        data-testid="app-row"
        class="bg-surface-container border-outline-variant hover:bg-surface duration-short ease-standard flex w-full min-w-0 items-center justify-between gap-3 rounded-box border p-3 transition"
      >
        <button
          onclick={() => onselect(app)}
          class="flex min-w-0 flex-1 items-center gap-3 text-left"
        >
          <AppIconTile name={app.name} icon={app.icon} color={flattenTile(app.tile)} size="md" />
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-2">
              <span class="text-on-surface text-body-medium truncate">{app.name}</span>
              <span
                class="bg-surface-container-high text-on-surface text-label-small shrink-0 rounded-chip px-1.5 py-0.5 font-mono"
              >
                v{app.version || '1.0'}
              </span>
            </div>
            <p class="text-on-surface-variant text-body-small line-clamp-1">
              {app.description}
            </p>
            {#if reason}
              <p
                data-testid="app-unavailable"
                class="text-on-surface-variant text-label-small whitespace-pre-wrap"
              >
                {reason}
              </p>
            {/if}
          </div>
        </button>

        {#if installed}
          <!-- Uninstall, not Open: this column is the install control for every
                 other row, so an "Open" here reads as a different kind of action.
                 Tapping the row itself still opens the details view. -->
          <button
            onclick={() => onuninstall(app)}
            class="bg-error text-on-error hover:bg-error text-body-small duration-short ease-standard shrink-0 rounded-box px-3 py-1.5 transition active:scale-95"
          >
            {$t('store.uninstall')}
          </button>
        {:else if reason}
          <button
            disabled
            class="disabled:bg-disabled-container disabled:text-disabled-content text-body-small shrink-0 disabled:cursor-not-allowed rounded-box px-3 py-1.5"
          >
            {$t('store.install')}
          </button>
        {:else}
          <button
            onclick={() => oninstall(app)}
            class="bg-secondary text-on-secondary hover:bg-secondary text-body-small duration-short ease-standard shrink-0 rounded-box px-3 py-1.5 transition active:scale-95"
          >
            {$t('store.install')}
          </button>
        {/if}
      </div>
    {/each}
  </div>
</div>
