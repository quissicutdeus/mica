<!--
SPDX-FileCopyrightText: 2025 quissicutdeus

SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from './messages';
  import { hydrateSettings } from '../../../sdk/host/seam/settingsHydration';
  import { migrateAppDrawerHintForExistingSaves } from './state/onboarding';
  import { appRegistryStore } from './state/registry';
  import { loadRemoteAppConfig } from './state/remoteAppConfig';
  import {
    controlCenterDragPhase,
    isControlCenterOpen,
    markControlCenterRegistryReady
  } from './state/controlCenter';
  import { closeDrawer, drawerDragPhase, isDrawerOpen, searchQuery } from './state/appDrawer';
  import { openFolderId } from './state/homeGrid';
  import { refreshCapabilities } from '../services/capabilities';
  import { ensureAdmin } from '../services/admin';
  import { createNuiMessageRouter } from './nuiMessages';
  import { installDevHarness, seedBrowserPhone } from './devHarness';
  import { hostRuntime, isBrowser } from '@mica/sdk';
  import { isCatalogEntry } from '../../../sdk/catalog';
  import {
    currentApp,
    runningApps,
    mountedApps,
    mountResidentApps,
    openApp,
    closeApp,
    goHome,
    closePhone
  } from './state/navigation';
  import { dispatchKey, isTypingTarget, registerHandler } from './state/keybinds';
  import { findAction } from '@mica/shared/keybinds';
  import { ALL_DEVICES, DEVICES, isDeviceId, type DeviceId } from '@mica/shared/devices';
  import { parseSetVisible } from '@mica/shared/nui';
  import { lockDevTools } from './state/devtools';
  import {
    frameMargin,
    observeViewport,
    phoneBox,
    phoneScale,
    viewportSize
  } from './state/display';
  import { activeDevice, descriptor, frame, setActiveDevice } from './state/device';
  import { acknowledgeFrameShown } from './state/frameShown';
  import { get } from 'svelte/store';
  import { callStore } from '../services/call';
  import type { CallStatus } from '../../../sdk/vocabulary/call';
  import { contacts } from '../services/contacts';
  import { isPreviewingPhoto } from '../services/camera';
  import PhoneFrame from './PhoneFrame.svelte';
  import TabletFrame from './TabletFrame.svelte';
  import PreviewHeader from './PreviewHeader.svelte';
  import Home from './Launcher.svelte';
  import Dock from './Dock.svelte';
  import AppDrawer from './AppDrawer.svelte';
  import Search from './Search.svelte';
  import { fetchNui } from '../nui/fetchNui';
  import { toast } from './state/toast';
  import { callBreaksThrough } from './state/notificationPolicy';
  import { bootstrapStores } from './state/bootstrap';
  import ToastContainer from './ToastHost.svelte';
  import ErrorBoundary from './ErrorBoundary.svelte';
  import NotNetworkScreen from './NotNetworkScreen.svelte';
  import HostProvider from '../../../sdk/HostProvider.svelte';
  import { hostForApp } from '../../../sdk/host/inProcess/createInProcessHost';
  import { hostFor } from '../../../sdk/host/current';
  import type { Host } from '../../../sdk/host/protocol';
  import type { AppManifest } from '../../../sdk/manifest';
  import { installSystemHost } from '../../../sdk/host/inProcess/system';
  import { clampedSignalLevel } from './state/signal';
  import { audio } from './state/audio';
  import { openDevice } from './state/phoneOpen';
  import { isLightMode } from './state/theme';
  import { observeReducedMotion } from './state/motion';
  import { observePower } from './state/power';
  import AddOnFrame from './addon/AddOnFrame.svelte';
  import MusicPlayer from './MusicPlayer.svelte';
  import NearbyMusicPlayer from './NearbyMusicPlayer.svelte';
  import ClosedPhoneNotification from './ClosedPhoneNotification.svelte';
  import { isTrustedNuiSource } from './nuiGuard';
  import { installMusicBroadcast } from '../services/music';
  import { evaluateLockOnOpen, noteLockScreenClosed } from './state/lockScreen';
  import { refreshPasscodeStatus } from '../services/passcode';
  import { installDeviceIdentity } from './state/deviceIdentity';

  installSystemHost();

  // A phone and a tablet are two identities (MICA-264), so every `setActiveDevice` below —
  // the client's `setVisible`, a notification tap, the browser's keys and `?device=` — is a
  // full rehydrate against the new one, passcode first. Installed here, once, for the life of
  // the page, like the music broadcast; `state/deviceIdentity.ts` has the order and why.
  installDeviceIdentity();

  // Tell the server what this phone is playing out loud, so the people standing next to it
  // hear it (MICA-111 phase 2). Installed here rather than imported for its side effect:
  // `services/music.ts` exports nothing else, and an import that looks unused is what a
  // tidy-up deletes. It watches shell state and is never called again.
  installMusicBroadcast();

  /**
   * The phone starts closed everywhere, including a dev browser, and is opened by
   * something — the client's `setVisible`, or the harness below.
   *
   * This used to be `$state(isBrowser())`, which read as harmless: in game
   * `window.invokeNative` exists, so `isBrowser()` is false and the phone starts
   * closed. But it is evaluated once, at module-init, and it is only true that CEF has
   * injected `invokeNative` *by then* if the bundle happens to evaluate after the
   * injection. Lose that race and the phone starts `visible` in game — which is
   * MICA-86, by a route that has nothing to do with the animation itself.
   *
   * `PhoneFrame`'s `transition:fly` is a **local** transition, and a local transition
   * does not play on initial render (`main.ts` mounts with no `intro` option, and even
   * `intro: true` does not change this for a local one). So a phone that starts open
   * has its frame created at initial render, silently, with no fly-in. `setVisible: true`
   * on the player's first open then finds `visible` already true, creates no block, and
   * so runs no transition — the phone appears instantly instead of sliding up. Seeding
   * `false` puts the frame's creation back on the actual open, where the intro plays.
   *
   * The browser has no client to send `setVisible`, so it opens itself in `onMount`
   * below — deliberately after initial render, so the dev browser exercises the same
   * block-creation path the game does rather than a second, untested one.
   */
  let visible = $state(false);

  /**
   * The page behind the phone, in a dev browser only — never in CEF.
   *
   * In game this stays fully transparent (§5/§6): the phone overlays the game world, and
   * any background here would paint over it. In a browser there is no game world behind
   * it, just the tab's default white, which `isBrowser()` is exactly the right guard to
   * distinguish. Follows the player's own light/dark choice (`isLightMode`) rather than
   * `prefers-color-scheme` — matching the phone rather than the OS is more useful here,
   * since the point is comparing the two.
   *
   * Neutral grays, not the phone's own surface tokens: the bezel is a fixed near-black
   * (`border-gray-950`) regardless of theme, so the canvas has to stay lighter than that
   * in both modes or the frame disappears into it.
   */
  $effect(() => {
    if (!isBrowser()) return;
    document.documentElement.dataset.previewTheme = $isLightMode ? 'light' : 'dark';
  });

  $effect(() => {
    if (visible) audio.warm();
  });

  /**
   * `toast.ts` cannot see this component's own `visible` rune — it is not a module — so
   * this is the one line that keeps `state/phoneOpen.ts`'s mirror honest. MICA-141's
   * closed-phone peek is the one thing today that needs to know open/closed from outside
   * `Shell.svelte` at all. Which device is up rides along (MICA-259).
   */
  $effect(() => {
    openDevice.set(visible ? $activeDevice : null);
  });

  /**
   * MICA-356: the surfaces that list what background apps registered — the drawer and its
   * search, and the Control Center's tiles — mount every resident app the moment one starts
   * to open, rather than waiting out the intro (`mountResidentApps` in `state/navigation.ts`).
   * A drag counts: a half-pulled sheet is already showing its contents.
   *
   * Declared after the `openDevice` effect above on purpose. Effects run in the order they
   * were created, so on an open that one has started the frame's bookkeeping before this one
   * asks it to mount — which is what makes a drawer left open across a close mount the lot
   * at once on the reopen, instead of being a no-op against a frame that was not up yet.
   */
  const residentAppsShown = $derived(
    $isDrawerOpen ||
      $drawerDragPhase !== 'idle' ||
      $searchQuery !== '' ||
      $isControlCenterOpen ||
      $controlCenterDragPhase !== 'idle'
  );
  $effect(() => {
    if (visible && residentAppsShown) mountResidentApps();
  });

  /**
   * MICA-363: the home layer stays mounted under the app on screen, so leaving it closes
   * what it had open.
   *
   * The drawer and a folder each claim `back` while open, unscoped — `state/appDrawer.ts`
   * and `FolderPopup.svelte`. Under a foreground app that claim is still topmost, so Back
   * would close a sheet nobody can see instead of leaving the app. (It did before as well:
   * neither registration was ever tied to the component being mounted.) Closing both is
   * also what takes their two `backdrop-blur` scrims off the hidden layer — see the note
   * on it below.
   *
   * Only on leaving home. A phone closed with the drawer up keeps it up for the reopen,
   * which the MICA-356 effect above depends on.
   */
  const onHome = $derived($currentApp.id === 'home');
  $effect(() => {
    if (onHome) return;
    if (get(isDrawerOpen) || get(drawerDragPhase) !== 'idle') closeDrawer();
    if (get(openFolderId) !== null) openFolderId.set(null);
  });

  /**
   * Which frame the window centres and which it tucks into a corner.
   *
   * The phone sits bottom-right, where a handset held up in front of the player would
   * be, and only the camera — which needs the world behind it — moves to the centre. A
   * tablet is the MDT laid on the dash: centred, like every tablet resource a player has
   * used, and there is no corner a 1280px frame could plausibly tuck into.
   */
  const centred = $derived($currentApp.id === 'camera' || $descriptor.id === 'tablet');

  /**
   * MICA-60: whether the lock screen greets the next open, decided fresh every time
   * `visible` actually changes rather than at each of the several places that flip it
   * (the dev-browser keybind, the real `setVisible` message, the notification-tap path)
   * — one effect that cannot be forgotten at a fourth call site later.
   */
  $effect(() => {
    if (visible) {
      evaluateLockOnOpen();
    } else {
      noteLockScreenClosed();
    }
  });

  /**
   * Everything that is not shell state is routed away.
   *
   * Only two cases stay: frame visibility, and the call status that owns the ring
   * toast's id. Both act on state that lives in this component, so passing them out
   * would be more coupling rather than less.
   */
  const routeNuiMessage = createNuiMessageRouter({
    openFromNotification: (appName, props, device) => {
      // A push that names a device is obeyed; one that does not lands on whatever is
      // already up, or the phone if nothing is (MICA-259). Once an app can say which
      // devices it supports (MICA-260) the absent case resolves against that instead.
      if (device) setActiveDevice(device);
      visible = true;
      openApp(appName, props);
    }
  });

  const handleMessage = (event: MessageEvent) => {
    // Real CEF's `SendNUIMessage` arrives with a null/undefined `source`, and the dev
    // harness posts its fixtures from `window` itself; anything else — an add-on
    // frame's `contentWindow`, in particular — is refused here. A sandboxed add-on's
    // only legitimate door into the shell is `IframeHostServer`, not this listener.
    if (!isTrustedNuiSource(event)) return;

    const { action, data } = (event.data ?? {}) as { action?: string; data?: unknown };

    if (action === 'setVisible') {
      // `{ device, visible }`, or the bare boolean the client has always sent, which
      // means the phone (`shared/nui.ts`). A close addressed to a device that is not the
      // one on screen is nothing to act on: the client only ever has one open, so the
      // frame it wants down is already down.
      const parsed = parseSetVisible(data);
      if (!parsed) return;
      if (!parsed.visible && visible && parsed.device !== $activeDevice) return;
      if (parsed.visible) setActiveDevice(parsed.device);
      visible = parsed.visible;
      // The client holds focus on this open until the frame is on the page and said so
      // (MICA-475). Answered from the frame the render attached, never from `visible`.
      if (parsed.visible) {
        void acknowledgeFrameShown(parsed.device, (device) =>
          frameBox?.querySelector(`[data-device-frame="${device}"]`)
        );
      }
      if (visible) audio.warm();
      if (!visible && isFreelook) isFreelook = false;
      // Developer Tools are earned per session, so closing the phone puts them back
      // behind the ten taps.
      if (!visible) lockDevTools();
      return;
    }

    if (action === 'callStatus') {
      const call = data as {
        status: CallStatus;
        number: string;
        name?: string;
        speakerAvailable?: boolean;
        /** The job line this ring came in through (MICA-307), absent on an ordinary call. */
        line?: { number?: unknown; label?: unknown };
      };
      if (call.status === 'incoming') {
        // The client has no address book to check — that lives in the web layer's own
        // contacts store — so it sends 'Unknown' and this is the one place that can
        // still resolve a name from the caller's number before the toast renders.
        const known = get(contacts).find((c) => c.phone === call.number);
        const displayName = known ? `${known.firstname} ${known.lastname || ''}`.trim() : call.name;
        const line =
          typeof call.line?.number === 'string' && typeof call.line.label === 'string'
            ? { number: call.line.number, label: call.line.label }
            : undefined;
        callStore.setIncoming(call.number, displayName, line);
        // Called exactly once per ring, and it records as well as reports — a second call
        // for the same ring would read back the timestamp this one wrote and count itself
        // as the repeat (`state/notificationPolicy.ts`).
        const breakThrough = callBreaksThrough(call.number);
        incomingToastId = toast.showCall({
          // A ring through a job line says so on the banner too, which is where most
          // players meet it (MICA-307). The store keeps the plain name for the call screen.
          name: line
            ? $t('shell.callViaLine', { name: displayName ?? call.number, label: line.label })
            : displayName,
          number: call.number,
          breakThrough,
          onAccept: () => {
            visible = true;
            openApp('phone');
            // Answer it, rather than merely opening the app on top of a still-ringing
            // call. `registerHandler('answerCall')` below has always done this; the
            // toast's own Accept button did not, so picking up from the ring left the
            // status on 'incoming', started no duration timer, and never sent
            // `answerCall` to the server — which then logged the call as *missed* with a
            // zero duration, since `answeredAt` was never set (`server/services/Phone.ts`).
            callStore.answerCall();
            // `ToastHost` dismisses a toast once its action resolves, and a plain dismiss
            // deliberately leaves the row it created in the shade. That is right for a
            // call nobody picked up and wrong for this one: archiving clears the
            // notification too, so an answered call stops sitting in the drawer as though
            // it still needed attention.
            if (incomingToastId) {
              void toast.archive(incomingToastId);
              incomingToastId = null;
            }
          },
          onDecline: declineCall,
          // Nothing else ends an unanswered call, so letting the toast simply vanish
          // left the phone open and focused with status stuck on 'incoming'. Treat the
          // timeout as a decline, which also tells the server to tear the call down.
          onExpire: declineCall
        });
      } else {
        // The server has moved the call on; a still-visible ring toast is stale.
        if (incomingToastId) {
          toast.dismiss(incomingToastId);
          incomingToastId = null;
        }
        callStore.setStatus(call.status, call.speakerAvailable === true);
      }
      return;
    }

    routeNuiMessage(event);
  };

  let isFreelook = false;
  /**
   * The box the device's frame is rendered into. `acknowledgeFrameShown` looks inside it for
   * the frame's `data-device-frame` root, the marker `DragGhost` already measures from
   * (MICA-475).
   */
  let frameBox = $state<HTMLDivElement | null>(null);
  let incomingToastId: string | null = null;

  const declineCall = () => {
    const { number } = $callStore;
    callStore.setStatus('idle');
    fetchNui('rejectCall', { number }).catch(() => {});
  };

  // Shell-level actions. Apps claim their own through `useKeybinds().onKeybind`, so this
  // file stays unaware of which apps exist or what keys they want.
  //
  // Calls are handled here rather than in the Phone app because an incoming call
  // force-opens the phone to whatever app was last on screen, and the call toast is
  // shell-level — the Phone app is usually not mounted when the ring arrives.
  registerHandler('answerCall', () => {
    if (incomingToastId) {
      toast.dismiss(incomingToastId);
      incomingToastId = null;
    }
    visible = true;
    openApp('phone');
    callStore.answerCall();
  });

  registerHandler('endCall', () => {
    if (incomingToastId) {
      toast.dismiss(incomingToastId);
      incomingToastId = null;
    }
    if ($callStore.status === 'incoming') {
      declineCall();
    } else {
      callStore.endCall();
    }
  });

  // The shell's fallback, underneath anything a mounted app claims. An app that has
  // its own levels handles those first and only lets this run at its top.
  registerHandler('back', () => {
    if ($currentApp.id !== 'home') {
      goHome();
    } else {
      closePhone();
    }
  });

  /**
   * Lower whichever device is up.
   *
   * One function rather than the same two lines at each call site: the NUI handler, the
   * keybind, and now both frames' power buttons all mean exactly this, and the tablet
   * grew a power button (MICA-261) by being handed this rather than a third copy.
   */
  const closeFrame = () => {
    if (isBrowser()) visible = false;
    closePhone();
  };

  // Always lowers the phone, from anywhere. Deliberately not "back at the top level":
  // there is no state in which this does something else.
  registerHandler('closePhone', closeFrame);

  const setFreelook = (state: boolean) => {
    if (isFreelook === state) return;
    isFreelook = state;
    fetchNui('toggleFreelook', { state });
  };

  registerHandler('freelook', () => {
    if (!visible) return;
    setFreelook(!isFreelook);
  });

  /**
   * Settings are fetched here, at page load, and deliberately not in `bootstrapStores`.
   *
   * `bootstrapStores` runs from an effect gated on `visible` — when the phone is *opened*.
   * Hydrating there means the phone paints with the shipped theme and flips to the
   * player's a beat later, in front of them. The CEF page loads at resource start with the
   * phone closed, so asking here gives the fetch the whole time before first open.
   *
   * Not awaited: the stores already hold the cached values, so the phone is usable either
   * way and re-reads itself when the answer lands.
   */
  onMount(() => {
    void hydrateSettings().then(() => migrateAppDrawerHintForExistingSaves());
  });

  /**
   * Whether a passcode exists at all, asked for here for the same reason settings are
   * above: `evaluateLockOnOpen` (MICA-60) reads it synchronously the moment `visible`
   * turns true, and the browser's own first open can follow mount within one tick — so
   * this has to already be in flight, not started by that same effect.
   */
  onMount(() => {
    void refreshPasscodeStatus();
  });

  /**
   * The operator's remote add-on convars, asked for here for the same reason settings are
   * (MICA-126).
   *
   * Earlier than `bootstrapStores` on purpose, and it has to be: the answer decides which
   * hosts may ship code into this phone, and `registry.ts` cannot re-verify a saved remote
   * install until it has one. Waiting for the phone to be *opened* would mean an add-on the
   * player installed last session was missing from the launcher they are looking at.
   *
   * Not awaited, like the hydrate above — a phone with no configured catalog is the normal
   * case and is fully usable, so nothing here is worth blocking first paint on.
   */
  onMount(() => {
    // MICA-247: the control center's pruning must not treat a remote add-on as
    // uninstalled before this settles — see `controlCenterRegistryReady`'s own doc.
    void loadRemoteAppConfig().finally(markControlCenterRegistryReady);
  });

  /**
   * What this server can actually do, asked for here for exactly the reason above.
   *
   * `bootstrapStores` asks too, and has to — a character switch re-runs it and the answer
   * can differ. But it is gated on the phone being *opened*, and this answer decides
   * whether Bank and Hodlr have icons at all: `services/capabilities.ts` starts denied in
   * game on purpose, so waiting for first open would mean painting the launcher without
   * them and adding them a beat later, in front of the player. Asking at mount gives the
   * request the whole time between resource start and first open. If it succeeds, the first
   * open does not ask again; if it fails — at resource start it reaches `ServiceEndpoint`'s
   * auth before a character has loaded — the first open's `ensureCapabilities` is the retry.
   */
  onMount(() => {
    void refreshCapabilities();
  });

  /**
   * The dev browser's stand-in for `openPhone` on the client.
   *
   * In game the phone is opened by `setVisible`; a browser has no client to send one, so
   * without this the page would load to the reopen button and every e2e spec would
   * have to click it first. Opening here rather than seeding `visible = true` above is the
   * point of the exercise: `onMount` runs after initial render, so the frame is created by
   * a state change and its `transition:fly` actually plays — the same path the game takes.
   *
   * `mount()` is synchronous and `onMount` callbacks run inside it, so this lands before
   * the browser's first paint; the button above is never visibly on screen.
   *
   * `?device=tablet` picks the device first (MICA-259). Here, in the browser-only boot,
   * and deliberately not in the DEV-only harness: the demo container serves a production
   * build, and MICA-252 wants that demo to boot the tablet by query parameter. In game
   * the page URL carries no query and `setVisible` decides. Reading `window.location` is
   * fine — the ban (§6) is on *navigating* it, which reloads the CEF instance.
   */
  onMount(() => {
    if (!isBrowser()) return;
    const requested = new URLSearchParams(window.location.search).get('device');
    if (isDeviceId(requested)) setActiveDevice(requested);
    visible = true;
  });

  /**
   * The dev add-on loader (MICA-311): `?addonDev=<loopback base>`, and only in a build that
   * allows it. Both halves of the condition are replaced at build time, so a game build has
   * the literal `false` here and emits no chunk for the import at all —
   * `scripts/check-no-dev-addon.js` reads the build output to prove it. The module refuses
   * any runtime but a browser tab as well. `devAddOnModule` stays null without the
   * parameter's module having loaded, and every use of it below is behind that null.
   *
   * The loader is handed the shell's pieces here rather than importing them: a value
   * import from the dynamic chunk into this graph split the shared modules into their own
   * chunk, which evaluated before `host/registerFacets` and killed every DEV page load
   * (`devAddOn.ts`'s `DevAddOnDeps` has the detail).
   */
  let devAddOnModule = $state<typeof import('./addon/devAddOn') | null>(null);
  onMount(() => {
    if (import.meta.env.DEV || import.meta.env.VITE_MICA_ADDON_DEV === '1') {
      void import('./addon/devAddOn').then((module) => {
        devAddOnModule = module;
        void module.startDevAddOn({
          registerDevAddOn: appRegistryStore.registerDevAddOn,
          unregisterDevAddOn: appRegistryStore.unregisterDevAddOn,
          isCatalogEntry,
          hostRuntime,
          openApp,
          closeApp,
          showError: (message) =>
            toast.show({
              app: 'system',
              source: 'feedback',
              type: 'error',
              title: get(t)('shell.devAddOnFailed'),
              message,
              duration: 0,
              persist: false
            })
        });
      });
    }
  });

  /**
   * The keydown body, shared by the real `window` listener and `handleFrameKey` below.
   *
   * `typing` is passed through explicitly rather than re-derived from `event.target`:
   * a key forwarded from an add-on's iframe carries a synthetic event whose target is
   * never a real focused field in *this* document, so the frame's own `onTyping` report
   * is the only thing that can answer that question for it.
   */
  function routeKey(event: KeyboardEvent, typing: boolean) {
    // Held keys must not repeat-fire an action; the old Alt branch special-cased this
    // and nothing else did.
    if (event.repeat) return;

    /**
     * Browser only: honor each device's open binding here.
     *
     * Those actions are `scope: 'game'`, so in game they are `RegisterKeyMapping`s the
     * client owns and the web never sees them. There is no FiveM in a browser, so
     * nothing was listening at all and a collapsed phone could only be reopened with
     * the mouse.
     *
     * Checked before `dispatchKey` because a collapsed phone has no meaningful
     * phone-scope action, and after the typing guard so it cannot fire out from under
     * a focused field.
     *
     * Reads the default straight off `KEYBIND_ACTIONS` rather than the `bindings`
     * store: `bindings` only resolves phone-scope actions (see keybinds.ts), and
     * `openPhone` is game-scope — its rebind path is FiveM's own Key Bindings menu,
     * never this store, so there is no override to look up here.
     *
     * Every device's key, not `openPhone` alone (MICA-259): `F2` raises the tablet in
     * a browser exactly as `m` raises the phone. The key of the device already on screen
     * puts it down; the other device's key swaps to it, which is one close and one open
     * in the same tick — the client enforces the same one-frame rule in game.
     */
    if (isBrowser() && !typing) {
      const pressed = event.key.toLowerCase();
      const device = ALL_DEVICES.find(
        (id) => findAction(DEVICES[id].keybind.id)?.defaultKey.toLowerCase() === pressed
      );
      if (device) {
        event.preventDefault();
        if (visible && device === $activeDevice) {
          closeFrame();
        } else {
          setActiveDevice(device);
          visible = true;
        }
        return;
      }
    }

    dispatchKey(
      event,
      {
        currentApp: $currentApp.id,
        callStatus: $callStore.status
      },
      typing
    );
  }

  /**
   * Tell the client when a text field has focus.
   *
   * The client cannot see DOM focus, and `RegisterKeyMapping` bindings would otherwise
   * still fire while typing — reachable today via freelook, which enables
   * `SetNuiFocusKeepInput`. Typing `MM` into a message would insert two characters and
   * toggle the phone twice.
   *
   * Hoisted out of the `onMount` below so the template can also reach it, for an
   * add-on's own `onTyping` report (`AddOnFrame`'s frame has no real DOM focus event
   * of its own to drive `handleFocusIn`/`handleFocusOut`).
   */
  /**
   * Each resident app's `Host`, remembered per app id (MICA-375).
   *
   * The template asked `hostForApp` afresh every time the `{#each}` below re-ran its items —
   * every switch, every nudge — and for a core app that compares `ALL_PERMISSIONS` against
   * itself with an `every`/`includes`, quadratic in the permission table, to arrive at the
   * host it already had. Asked again only when the answer could differ: a different manifest
   * object (a reinstall, a reloaded dev add-on, which may declare other permissions), or a
   * host registry no longer holding the one remembered here (something else re-registered
   * the id — an add-on widget's frame asks `hostForApp` too).
   */
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- a cache the template writes while rendering; reactive, it would make each read subscribe to its own write
  const appHosts = new Map<string, { manifest: AppManifest | undefined; host: Host }>();
  const hostOf = (appId: string, manifest: AppManifest | undefined): Host => {
    const remembered = appHosts.get(appId);
    if (remembered && remembered.manifest === manifest && hostFor(appId) === remembered.host) {
      return remembered.host;
    }
    const host = hostForApp(appId, manifest);
    appHosts.set(appId, { manifest, host });
    return host;
  };

  const reportTyping = (typing: boolean) => fetchNui('setTyping', { typing }).catch(() => {});

  /**
   * Keys forwarded from an add-on's sandboxed iframe, over the host protocol rather
   * than a real DOM event — the frame has no access to this document's `window` to
   * dispatch one directly. Rebuilt as a `KeyboardEvent` so `routeKey` can stay the one
   * place that knows how a keypress becomes an action, for both origins.
   */
  function handleFrameKey(k: {
    key: string;
    code: string;
    ctrlKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
    metaKey: boolean;
    typing: boolean;
  }) {
    // `cancelable: true` so `routeKey`'s `event.preventDefault()` (a claimed press) is
    // a real, checkable no-op rather than silently doing nothing on an event that can
    // never be canceled — nothing here reads it back, but a caller that later does
    // (or a test asserting `defaultPrevented`) should see the same contract the real
    // `window` keydown gives it.
    const event = new KeyboardEvent('keydown', {
      key: k.key,
      code: k.code,
      ctrlKey: k.ctrlKey,
      shiftKey: k.shiftKey,
      altKey: k.altKey,
      metaKey: k.metaKey,
      cancelable: true
    });
    routeKey(event, k.typing);
  }

  onMount(() => {
    const handleKeydown = (event: KeyboardEvent) => routeKey(event, isTypingTarget(event.target));

    const handleFocusIn = (e: FocusEvent) => {
      if (isTypingTarget(e.target)) reportTyping(true);
    };
    const handleFocusOut = (e: FocusEvent) => {
      if (isTypingTarget(e.target)) reportTyping(false);
    };

    window.addEventListener('message', handleMessage);
    window.addEventListener('keydown', handleKeydown);
    window.addEventListener('focusin', handleFocusIn);
    window.addEventListener('focusout', handleFocusOut);

    // Unconditional, rather than only on the effect above that fires when the phone is
    // first opened (MICA-141): a notification arriving before the player has ever opened
    // the phone this session used to reach an `AudioContext` nobody had resumed yet, so
    // CEF's autoplay restriction could leave the very first arrival silent even though
    // every policy check said it should chime.
    audio.warm();

    // Sized from a measured viewport rather than `100vh` — see `state/display.ts` for why
    // that unit is wrong in a mobile browser and why `dvh` is not available to us.
    const stopObservingViewport = observeViewport();
    // Publishes `data-reduced-motion` on the document, which `app.css` and `lib/motion.ts`
    // both read. Not guarded by `isBrowser()`: the whole point is that it applies in game,
    // where the player's own setting is the only reliable answer (`state/motion.ts`).
    const stopObservingMotion = observeReducedMotion();
    // Boot and power-off screens (MICA-236): decides when; `BootScreen`, inside each frame's
    // screen, draws it.
    const stopObservingPower = observePower();

    seedBrowserPhone(new Date(), get(activeDevice));
    installDevHarness();

    return () => {
      window.removeEventListener('message', handleMessage);
      window.removeEventListener('keydown', handleKeydown);
      window.removeEventListener('focusin', handleFocusIn);
      window.removeEventListener('focusout', handleFocusOut);
      stopObservingViewport();
      stopObservingMotion();
      stopObservingPower();
    };
  });

  $effect(() => {
    if (visible) {
      bootstrapStores();
      // Every open, not only the first: `bootstrapStores` returns early once it has run, so a
      // failed admin ask at resource start would otherwise hide Administration until a
      // character switch. A no-op once the server has answered (MICA-384).
      void ensureAdmin();
    }
  });

  /**
   * Never leave focus inside an app that has just been backgrounded.
   *
   * Leaving an app by pressing Back means the app's own back button is still focused
   * when the shell makes its container `inert`, which strands the caret in a subtree
   * that is both `display:none` and unreachable. Blurring puts it back on the document,
   * so the next Tab starts from the top of whatever is now on screen.
   *
   * Scoped to focus that actually ended up inert, rather than blurring on every
   * navigation — opening an app from the launcher should not steal focus from anything.
   */
  $effect(() => {
    void $currentApp.id;
    const focused = document.activeElement as HTMLElement | null;
    if (focused?.closest('[inert]')) focused.blur();
  });

  // Track if we are currently in the camera app and notify the client
  let wasInCameraApp = false;
  $effect(() => {
    const isCameraApp = $currentApp.id === 'camera' && visible;
    if (isCameraApp === wasInCameraApp) return;
    wasInCameraApp = isCameraApp;
    fetchNui('onCameraApp', { state: isCameraApp });

    /**
     * Aim mode: freelook on for as long as the camera app is open.
     *
     * A camera you cannot point is not much of a camera, and framing a shot previously
     * meant holding the freelook key the whole time. Freelook already solves the only
     * hard part — `SetNuiFocus(true, false)` drops the cursor so the mouse turns the
     * view instead of moving a pointer, which is the one way to have both.
     *
     * The trade is that the on-screen controls are unclickable while aiming, so the
     * shutter and back run off their keybinds and the freelook key toggles the cursor
     * back for the mode tabs and the gallery.
     *
     * Set here rather than in the camera module because `isFreelook` is shell state:
     * leaving it stale would make the player's first freelook press a no-op.
     */
    setFreelook(isCameraApp);
  });
</script>

<!-- Outside `{#if visible}`, and that is the whole point of it being here.

     Everything in that block — the frame, `ToastContainer`, every resident app — is
     destroyed when the player lowers the phone. Music is expected to keep playing when the
     phone is down (MICA-111), so the element producing it cannot live anywhere the close
     tears down. It renders nothing at all until something is loaded, and is invisible when
     it is; `MusicPlayer.svelte` carries the reasoning, including why it is a bare
     cross-origin iframe rather than YouTube's own script. -->
<MusicPlayer />

<!-- Other people's, and it has to be out here for a stronger reason than your own does:
     you asked for your track, and nobody asked for theirs. A broadcast audible only while
     the phone was open would be a boombox you had to hold up to hear.
     `NearbyMusicPlayer.svelte` renders one player per audible broadcaster and nothing when
     nobody nearby is playing. -->
<NearbyMusicPlayer />

<!-- The closed-phone peek (MICA-141): the one thing besides the two players above still
     rendered once `visible` tears `PhoneFrame` — and `ToastHost` with it — down. Reads
     `toast.ts`'s own `closedPhoneToast` store, so there is nothing here for `Shell.svelte`
     to feed it beyond the `isPhoneOpen` mirror above. -->
<ClosedPhoneNotification />

{#if !visible && isBrowser()}
  <button
    onclick={() => (visible = true)}
    class="shadow-elevation-5 duration-short ease-standard text-body-small fixed right-4 bottom-4 z-[9999] flex cursor-pointer items-center gap-2 rounded-box border border-gray-700 bg-gray-900/90 px-4 py-2 text-white backdrop-blur-md transition-transform-opacity hover:bg-gray-800"
  >
    <span class="relative flex h-2 w-2">
      <span
        class="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75"
      ></span>
      <span class="relative inline-flex h-2 w-2 rounded-full bg-emerald-500"></span>
    </span>
    {$t('shell.openDevice', { brand: $descriptor.brand })}
  </button>
{/if}

{#if visible}
  <!-- The window, and the phone's place in it.

       Width and height are measured pixels, not `w-screen h-screen`: `100vh` in a mobile
       browser is the viewport with the URL bar retracted, so a phone anchored to the
       bottom of it hangs below the fold, and `dvh` — the unit that fixes that — needs
       Chromium 108 against a CEF baseline of 103 (AGENTS.md §6). The padding is the same
       number `fitScale` subtracted, so what fits is what is drawn. -->
  <main
    class="flex overflow-hidden"
    style="width: {$viewportSize.width}px; height: {$viewportSize.height}px; padding: {$frameMargin}px;"
    class:items-center={centred}
    class:justify-center={centred}
    class:items-end={!centred}
    class:justify-end={!centred}
    class:bg-transparent={true}
  >
    <!-- Two elements, because a transform is invisible to layout: the outer box is the
         size the device actually occupies so the flex anchoring is right, and the inner
         one stays at the design size and is scaled from its top-left corner into it.

         One frame at a time, by descriptor (MICA-259). Not a prop on one component:
         CEF is Chromium 103, so the tablet is a second set of fixed constants and its own
         scale, and a frame that reflowed to fit would be the responsive phone §5 forbids.
         Everything inside the frame — the toasts, the launcher, every resident app — is
         the one `screen` snippet below, rendered into whichever body is up. -->
    <div
      class="relative shrink-0"
      style="width: {$phoneBox.width}px; height: {$phoneBox.height}px;"
    >
      <div
        bind:this={frameBox}
        class="absolute top-0 left-0 origin-top-left"
        style="width: {$frame.width}px; height: {$frame.height}px; transform: scale({$phoneScale});"
      >
        {#if $descriptor.id === 'tablet'}
          <TabletFrame onClose={closeFrame} children={screen} />
        {:else}
          <PhoneFrame
            transparent={$currentApp.id === 'camera' && !$isPreviewingPhoto}
            onClose={closeFrame}
            children={screen}
          />
        {/if}
        <!-- No boot screen here: each frame draws its own, inside its screen, so it rides the
             fly-in. Beside the frame it could not, and had to wait the fly-in out with the
             phone showing (`BootScreen.svelte`). -->
      </div>
    </div>
  </main>
{/if}

<!-- The preview's own chrome, outside the device and browser-only — never in CEF, where
     anything drawn outside the frame lands on the player's game. After `<main>` on
     purpose as well as behind `isBrowser()`: several specs reach for the first button
     matching a name, and the device's own controls should keep winning that. -->
{#if isBrowser()}
  <PreviewHeader
    onopen={(device: DeviceId) => {
      setActiveDevice(device);
      visible = true;
    }}
  />
{/if}

{#snippet screen()}
  <ToastContainer />
  <!-- Every resident app has a slot; only the active one is visible. On an open only the
               current app is mounted at first, and the rest once the frame's intro is over
               (MICA-356).

               An open rebuilds this whole snippet — the frame is destroyed on every close —
               so mounting every resident app here built up to five app trees, and booted
               every add-on's sandbox, on the frames where the fly-in plays. They still all
               mount, just after it, or at once if the drawer, its search or the Control
               Center opens first: what an app registers from inside its component is only
               there while it is mounted. `mountedApps` in `state/navigation.ts` has the
               bookkeeping, and why the current app mounts on `isActive` as well as on that
               set. The slot itself is always rendered: it holds the app's place in the DOM
               order (a moved iframe reloads — see `openApp`), and it is the `inert` box the
               residency e2e counts.

               Keyed by name so Svelte reuses the instance instead of tearing it down —
               that reuse *is* the state preservation.

               Inactive apps are `display:none`, not `visibility:hidden`. Visibility was the
               first choice, to keep them laid out and their scroll offset guaranteed — but
               in game the outgoing app stayed partly on screen over the home screen. These
               apps are full of `backdrop-blur`, `transform` and `hover:scale`, each of which
               promotes an element to its own compositor layer, and a hidden *ancestor* does
               not reliably force those layers to repaint on CEF's Chromium 103. Removing the
               box leaves nothing to retain.

               Scroll survives it: `display:none` preserves scrollTop in Chromium, which the
               residency e2e asserts rather than assumes.

               `inert` is what keeps them out of the tab order and the accessibility tree.
               Their DOM is still present and matchable — that is inherent to residency, and
               why tests here use role-based locators.

               `inert` and nothing else. It carried `aria-hidden` too, which is what `inert`
               already implies, and the pair is invalid the instant focus is inside: pressing
               Back leaves focus on the app's own back button, and Chrome refuses to hide a
               subtree containing the focused element. The console said so on every trip
               home. -->
  <div class="relative h-full w-full">
    <!-- The home layer stays mounted for the whole open and is hidden under an app
         (MICA-363). It was `{#if}`-ed on the current app, so every trip home rebuilt the
         grid and every widget, and an add-on widget re-booted its sandbox — and
         `widgetPause.ts`'s storage round trip — each time. It is still rebuilt once per
         open, with the rest of this snippet.

         Not `display:none`: a widget's iframe would collapse to 0x0, as the add-on note
         below describes. Hidden the way an add-on slot is, plus `opacity-0`, which is the
         answer to the compositor objection in the note above — a hidden in-process app's
         `backdrop-blur`/`transform` layers staying on screen over home. For this layer:

         - Its only blur layers are the drawer's and an open folder's scrims, and neither
           is rendered while it is hidden: leaving home closes both (the `onHome` effect).
           What can still be promoted is an `AppIcon`'s scale transition, mid-flight when
           a tap opens an app.
         - `visibility` takes effect when a layer repaints, the step CEF 103 was seen to
           skip. `opacity` is applied by the compositor to every layer beneath it, with
           no repaint at all, so a layer that kept stale pixels still draws at zero.
         - `opacity` also makes this box a stacking context, so while hidden the Dock's
           `z-20` and the sheets' `z-55` sit inside it, beneath the app slots that follow
           it in tree order, rather than above them. Anything retained is under the
           foreground app. Only while hidden: on home those z-indices still interleave
           with the shade and the status bar as they always have. The exception is the
           camera in `transparent` mode, which paints nothing over this layer: there only
           the `opacity` above stands between a retained layer and the screen.

         `inert` keeps it out of the tab order, focus and the accessibility tree, so its
         `region`, `toolbar` and `dialog` are not announced, or counted by axe, behind the
         app — Chromium 102, under the 103 floor. `inert` and nothing else, for the reason
         the note above gives. `pointer-events-none` as the add-on slot carries it: it is
         inherited, so a descendant that sets its own `visibility` still takes no tap.
         Keybinds: Home claims none of its own but the drawer's and a folder's `back`,
         both unscoped and both closed on leaving home; the shell's `back` reads
         `currentApp`.

         Not `absolute inset-0`: that is the resident-app slot's shape, which specs and
         `Shell.test.ts` select by. -->
    <div
      class="h-full w-full"
      class:invisible={!onHome}
      class:opacity-0={!onHome}
      class:pointer-events-none={!onHome}
      inert={!onHome}
      data-testid="home-layer"
    >
      <Home {openApp} />
      <Dock {openApp} />
      <Search />
      <AppDrawer {openApp} />
    </div>

    {#each $runningApps as instance (instance.id)}
      {@const AppComponent = appRegistryStore.getComponent(instance.id, $activeDevice)}
      {@const isActive = $currentApp.id === instance.id}
      {@const isMounted = isActive || $mountedApps.has(instance.id)}
      {@const manifest = appRegistryStore.getManifest(instance.id)}
      {@const isNetworkBlocked = (manifest?.requiresNetwork ?? false) && $clampedSignalLevel === 0}
      {@const isAddOn = !!manifest && !manifest.core && !AppComponent}
      <!-- Backgrounded in-process apps get `display:none`; add-on frames must not.
                   An iframe with no box has a 0x0 viewport, and the sandbox document is a
                   `height:100%` chain (`srcdoc.ts`) — so `display:none` collapses the whole
                   add-on to nothing, and CEF's Chromium 103 does not reliably lay it back
                   out when the box returns. The add-on came back blank, still running and
                   still talking to the host, just measured at zero.

                   `visibility:hidden` keeps the box, so the frame keeps its size and never
                   has to be re-laid-out at all. The compositor objection in the note above
                   is about `backdrop-blur`/`transform` layers inside an in-process app
                   leaking over the home screen; an add-on is one replaced element, and a
                   hidden iframe paints nothing. `pointer-events-none` because a hidden box
                   is still a hit-testing target where `display:none` was not. -->
      <div
        class="absolute inset-0"
        class:hidden={!isActive && !isAddOn}
        class:invisible={!isActive && isAddOn}
        class:pointer-events-none={!isActive && isAddOn}
        inert={!isActive}
      >
        {#if !isMounted}
          <!-- Resident, but this frame's intro is still playing: nothing to build yet. -->
        {:else if manifest && !manifest.core && !AppComponent}
          <!-- A shipped or Store-installed add-on: source text, a frame, a wall.
                       A `core:false` app that *has* a component is a DEV-only runtime
                       registration (see `registry.ts` and `error_boundary.spec.ts`) and
                       stays on the in-process path below. -->
          <!-- `DevStrip` exists only once the dev add-on loader has been imported, and draws
                       nothing for any app but the dev add-on (MICA-311). In the shell's own
                       document, above the frame rather than over it, so the add-on can
                       neither cover nor restyle it. -->
          {@const DevStrip = devAddOnModule?.DevAddOnStrip}
          <div class="flex h-full w-full flex-col">
            {#if DevStrip}
              <DevStrip appId={instance.id} t={$t} />
            {/if}
            <div class="min-h-0 w-full flex-1" inert={isNetworkBlocked}>
              <AddOnFrame
                appId={instance.id}
                {manifest}
                host={hostOf(instance.id, manifest)}
                props={instance.props}
                active={isActive}
                onKey={handleFrameKey}
                onTyping={(t: boolean) => reportTyping(t)}
              />
            </div>
          </div>
          {#if isNetworkBlocked}
            <div class="absolute inset-0 z-30">
              <NotNetworkScreen title={manifest?.name ?? instance.id} onback={goHome} />
            </div>
          {/if}
        {:else if AppComponent}
          <ErrorBoundary appName={manifest?.name ?? instance.id}>
            <HostProvider host={hostOf(instance.id, manifest)}>
              <div class="h-full w-full" inert={isNetworkBlocked}>
                <AppComponent onback={goHome} {...instance.props} />
              </div>
            </HostProvider>
          </ErrorBoundary>
          {#if isNetworkBlocked}
            <div class="absolute inset-0 z-30">
              <NotNetworkScreen title={manifest?.name ?? instance.id} onback={goHome} />
            </div>
          {/if}
        {:else}
          <!-- The app's chunk is still arriving. Components load on demand now, so
                       there is a moment between opening an app and having its code — and
                       without something here the phone would be blank, with `<Home>` also
                       hidden because the current app is not home. That is the exact
                       failure the `openApp` guard exists to prevent, arriving by a
                       different door. -->
          <div class="bg-surface flex h-full w-full items-center justify-center">
            <div
              class="border-outline-variant border-t-primary h-8 w-8 animate-spin rounded-full border-2"
            ></div>
          </div>
        {/if}
      </div>
    {/each}
  </div>
{/snippet}
