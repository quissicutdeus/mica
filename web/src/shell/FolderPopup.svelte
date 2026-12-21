<!--
SPDX-FileCopyrightText: 2026 quissicutdeus

SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script lang="ts">
  import { t } from './messages';
  import { badgeAllowed } from './state/notificationPolicy';
  import { fade, focusTrap } from '@mica/sdk';
  import { get } from 'svelte/store';
  import { registerHandler } from './state/keybinds';
  import { attachLongPressDrag } from '../lib/phone/longPressDrag';
  import AppIcon from '../../../sdk/ui/AppIcon.svelte';
  import { flattenTile } from '../../../sdk/manifest';
  import { appRegistryStore } from './state/registry';
  import { appVisible } from './state/appVisibility';
  import { homeGridItems, openFolderId, renameFolder, type HomeGridFolder } from './state/homeGrid';
  import { descriptor } from './state/device';
  import { iconRadius } from './state/iconShape';
  import {
    iconDragState,
    resolveDropAtPoint,
    resolveIconDrop,
    startIconDrag,
    moveIconDrag
  } from './state/iconDrag';

  type Props = { openApp: (id: string) => void };

  let { openApp }: Props = $props();

  let folder = $derived(
    $homeGridItems.find(
      (item): item is HomeGridFolder => item.kind === 'folder' && item.folderId === $openFolderId
    ) ?? null
  );

  /**
   * `$appVisible`, not `get(isAdmin)` as this used to read. A one-shot `get()` inside a
   * `$derived` is not tracked, so the list never re-ran when the answer it depends on
   * changed — invisible while the only such answer arrived at boot, and wrong the moment a
   * second one (`requires`) landed after first paint by construction.
   */
  let visibleApps = $derived(
    (folder?.appIds ?? [])
      .map((id) => appRegistryStore.getManifest(id))
      .filter((m): m is NonNullable<typeof m> => $appVisible(m))
  );

  function close(): void {
    openFolderId.set(null);
  }

  let dialogRef = $state<HTMLElement | null>(null);

  /** Announce the folder on open, and start Tab inside it — see `sdk/ui/ConfirmDialog`. */
  $effect(() => {
    if ($openFolderId) dialogRef?.focus({ preventScroll: true });
  });

  let unregisterBack: (() => void) | null = null;
  $effect(() => {
    if ($openFolderId) {
      if (!unregisterBack) unregisterBack = registerHandler('back', close);
    } else if (unregisterBack) {
      unregisterBack();
      unregisterBack = null;
    }
  });

  function attachIcon(node: HTMLElement, appId: string) {
    const detach = attachLongPressDrag(node, {
      onLongPress: (e) => {
        if (!folder) return;
        const manifest = appRegistryStore.getManifest(appId) ?? null;
        const folderId = folder.folderId;
        close();
        startIconDrag(appId, { kind: 'folder', folderId }, e.clientX, e.clientY, manifest);
      },
      onDragMove: (x, y) => moveIconDrag(x, y),
      onDragEnd: (x, y) => {
        resolveIconDrop(get(iconDragState), resolveDropAtPoint(x, y));
      },
      onDragCancel: () => {}
    });
    return { destroy: detach };
  }

  /**
   * MICA-456: the scrim is a plain `rgba` while it fades and blurred only once it rests.
   * A `backdrop-filter` under an animating `opacity` is re-blurred on every frame of the fade;
   * at rest the blur is the same as it always was, so a settled screenshot does not change.
   * Blurred by default, so a scrim that mounts with no intro (no transition plays on a first
   * render) is never left without it.
   */
  let scrimFading = $state(false);
</script>

{#if folder}
  <div
    transition:fade={{ duration: 150 }}
    class="bg-scrim absolute inset-0 z-56 flex items-center justify-center p-8 {scrimFading
      ? ''
      : 'backdrop-blur-sm'}"
    onintrostart={() => (scrimFading = true)}
    onintroend={() => (scrimFading = false)}
    onoutrostart={() => (scrimFading = true)}
    onoutroend={() => (scrimFading = false)}
    onclick={(e) => {
      // Only a click on the scrim itself closes. This used to be `onclick={close}` here
      // and a `stopPropagation` handler on the card, which cost the card a
      // `role="presentation"` it now needs for `role="dialog"` instead.
      if (e.target === e.currentTarget) close();
    }}
    role="presentation"
  >
    <!-- Modal, like the drawer and the shade: the home screen's icons are still behind it
         and still in the tab order. See `lib/focusTrap.ts`. -->
    <div
      bind:this={dialogRef}
      use:focusTrap
      role="dialog"
      aria-modal="true"
      aria-label={folder.name || $t('shell.folder')}
      tabindex="-1"
      class="bg-surface-container shadow-elevation-5 w-full rounded-box p-5 outline-none"
    >
      <!-- No `outline-none` here, unlike the container above (MICA-109). This is the
           only control in the popup and the only thing Tab can reach inside the trap
           MICA-66 put round it, so it is the one place a ring is not optional. It also
           has room for one: `p-5` on the card clears the 2px offset. -->
      <input
        type="text"
        placeholder={$t('shell.folderUnnamed')}
        value={folder.name}
        onblur={(e) => folder && renameFolder(folder.folderId, e.currentTarget.value)}
        class="text-on-surface placeholder:text-on-surface-variant text-title-medium mb-4 w-full bg-transparent text-center"
      />

      <div
        class="grid gap-y-5"
        style="grid-template-columns: repeat({$descriptor.launcher.drawerColumns}, 1fr);"
      >
        {#each visibleApps as app (app.id)}
          <div use:attachIcon={app.id} style:--radius-box={$iconRadius}>
            <AppIcon
              name={app.name}
              badgeSuppressed={!$badgeAllowed(app.id)}
              color={flattenTile(app.tile)}
              icon={app.icon}
              badgeStore={app.badgeStore}
              onclick={() => {
                close();
                openApp(app.id);
              }}
            />
          </div>
        {/each}
      </div>
    </div>
  </div>
{/if}
