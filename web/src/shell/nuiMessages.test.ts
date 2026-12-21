// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

// @vitest-environment jsdom
/**
 * MICA-176: which facet set this file's subject resolves against. A hook no longer
 * carries its facet — `src/main.ts` picks the in-process set for the shell and `bootAddOn`
 * picks the iframe twins for an add-on — so a test file, having neither entry point, says
 * which side it is standing in for. In-process, because a unit test stands in for the shell.
 */
import '../host/registerFacets';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { get } from 'svelte/store';

vi.mock('../nui/fetchNui', () => ({ fetchNui: vi.fn(async () => ({})) }));

/**
 * MICA-287 round 3: only for the `rehydrateSettings`/`rehydrateShell` tests below, which
 * need to control what a settings hydrate answers with more precisely than the generic
 * `fetchNui` stub above (which resolves `{}` for every call, an answer the sweep would
 * choke on trying to iterate as rows).
 */
const settingsServiceMock = vi.hoisted(() => ({
  fetchSettings: vi.fn().mockResolvedValue([]),
  saveSetting: vi.fn(),
  removeSetting: vi.fn(),
  clearAppSettings: vi.fn()
}));
vi.mock('../services/settings', () => settingsServiceMock);

import { createNuiMessageRouter } from './nuiMessages';
import { toast } from './state/toast';
import { time } from './state/time';
import { charge, chargeOf, chargingOf } from './state/charge';
import { signalLevel } from './state/signal';
import { contacts } from '../services/contacts';
import { appRegistryStore } from './state/registry';
import { audibleBroadcasts, nearbyBroadcasts, resetNearbyMusicForTest } from './state/nearbyMusic';
import { usePersisted } from '../../../sdk/host/usePersisted';
import { fetchNui } from '../nui/fetchNui';
import { bankBalance, transactions, transactionsLoaded } from '../services/account';
import { invoices, invoicesLoaded } from '../services/bank';
import { jobs, jobsLoaded } from '../services/jobs';
import { notificationsLoaded, shadeNotifications, unreadCounts } from '../services/notifications';
import { registerNuiTransport } from '../../../sdk/nui/transport';
import {
  DEFAULT_WALLPAPER,
  resetWallpaper,
  setWallpaperImage,
  trustWallpaperOwner,
  wallpaperStore
} from './state/wallpaper';
import { autoLockPolicy, evaluateLockOnOpen, isLocked, trustLockPolicy } from './state/lockScreen';
import { hasPasscode, passcodeAnswerFor } from '../services/passcode';
import { flushPendingWrites } from '../host/settingsSync';
import { storage } from '../host/facets/storage';

/**
 * These twelve branches previously lived inside `App.svelte` and had no unit tests at
 * all — a handful of e2e specs touched three of them. The contact-share path in
 * particular does real validation, and a share arriving with no name or number would
 * otherwise be written as a blank contact.
 */

const message = (action: string, data?: unknown) => ({ data: { action, data } }) as MessageEvent;

let opened: { app: string; props?: Record<string, unknown> }[] = [];
const route = createNuiMessageRouter({
  openFromNotification: (app, props) => opened.push({ app, props })
});

/** The most recent toast, whatever kind. */
const lastToast = () => get(toast)[0];

beforeEach(() => {
  opened = [];
  toast.clear();
  vi.restoreAllMocks();
  settingsServiceMock.fetchSettings.mockResolvedValue([]);
});

describe('routing', () => {
  it('reports whether it consumed the message', () => {
    // The shell relies on this to know what is left for it to handle.
    expect(route(message('setTime', { hours: 1, minutes: 2 }))).toBe(true);
    expect(route(message('setVisible', true))).toBe(false);
    expect(route(message('callStatus', { status: 'idle' }))).toBe(false);
  });

  it('survives a malformed message', () => {
    expect(() => route({ data: undefined } as MessageEvent)).not.toThrow();
    expect(route({ data: {} } as MessageEvent)).toBe(false);
    expect(route(message('somethingElse'))).toBe(false);
  });
});

describe('hardware state', () => {
  it('sets the clock', () => {
    route(message('setTime', { hours: 9, minutes: 30 }));
    expect(get(time)).toEqual({ hours: 9, minutes: 30 });
  });

  it('ignores a non-numeric charge or signal', () => {
    charge.set(50);
    signalLevel.set(3);

    route(message('setCharge', 'nonsense'));
    route(message('setSignal', null));

    expect(get(charge)).toBe(50);
    expect(get(signalLevel)).toBe(3);
  });

  it('accepts numeric ones', () => {
    route(message('setCharge', 12));
    route(message('setSignal', 1));
    expect(get(charge)).toBe(12);
    expect(get(signalLevel)).toBe(1);
  });
});

/** MICA-337: the client names the device a charge belongs to. */
describe('battery per device', () => {
  beforeEach(() => {
    chargeOf.phone.set(100);
    chargeOf.tablet.set(100);
    chargingOf.phone.set(false);
    chargingOf.tablet.set(false);
  });

  it("lands a named device's level on that device alone", () => {
    route(message('setCharge', { device: 'tablet', level: 7 }));
    expect(get(chargeOf.tablet)).toBe(7);
    expect(get(chargeOf.phone)).toBe(100);

    route(message('setCharge', { device: 'phone', level: 33 }));
    expect(get(chargeOf.phone)).toBe(33);
    expect(get(chargeOf.tablet)).toBe(7);
  });

  it('reads a bare number, or an object with no device, as the phone', () => {
    route(message('setCharge', 41));
    expect(get(chargeOf.phone)).toBe(41);
    route(message('setCharge', { level: 22 }));
    expect(get(chargeOf.phone)).toBe(22);
    expect(get(chargeOf.tablet)).toBe(100);
  });

  it('drops an unknown device or a bad level rather than painting the phone', () => {
    route(message('setCharge', { device: 'watch', level: 3 }));
    route(message('setCharge', { device: 'tablet', level: 'low' }));
    route(message('setCharge', [5]));
    expect(get(chargeOf.phone)).toBe(100);
    expect(get(chargeOf.tablet)).toBe(100);
  });

  it('keeps the charging flag per device', () => {
    expect(route(message('setCharging', { device: 'tablet', charging: true }))).toBe(true);
    expect(get(chargingOf.tablet)).toBe(true);
    expect(get(chargingOf.phone)).toBe(false);

    route(message('setCharging', { charging: true }));
    expect(get(chargingOf.phone)).toBe(true);
    route(message('setCharging', { device: 'watch', charging: false }));
    route(message('setCharging', { device: 'tablet', charging: 'yes' }));
    expect(get(chargingOf.tablet)).toBe(true);
  });
});

describe('notify', () => {
  it('shows a server-originated toast', () => {
    route(message('notify', { type: 'error', title: 'Denied', message: 'No permission' }));
    expect(lastToast()).toMatchObject({ type: 'error', message: 'No permission' });
  });

  it('defaults the type', () => {
    route(message('notify', { message: 'Plain' }));
    expect(lastToast()).toMatchObject({ type: 'info' });
  });

  it('ignores an empty or missing message', () => {
    route(message('notify', { message: '' }));
    route(message('notify', {}));
    route(message('notify', { message: 42 }));
    expect(get(toast)).toHaveLength(0);
  });
});

describe('appEvent toasts', () => {
  /** A pushed event for Blabber, which is a bundled add-on declaring `notifications`. */
  const blabberEvent = () =>
    message('appEvent', {
      app: 'blabber',
      event: 'mention',
      payload: {},
      at: Date.now(),
      notify: { message: '@ada mentioned you' }
    });

  it('raises no toast for a bundled add-on that has never been installed', () => {
    // The manifest resolves — `getManifest` falls back to the bundled add-ons so a deep
    // link can render one — and it declares `notifications`. Neither fact means the player
    // has the app, and a phone without Blabber must not show Blabber's toasts.
    expect(appRegistryStore.isInstalled('blabber')).toBe(false);
    expect(appRegistryStore.getManifest('blabber')?.permissions).toContain('notifications');

    route(blabberEvent());

    expect(get(toast)).toHaveLength(0);
  });

  it('raises the toast once the same app is installed', () => {
    const manifest = appRegistryStore.getManifest('blabber')!;
    appRegistryStore.registerAddOn(manifest, 'export default {}');
    try {
      expect(appRegistryStore.isInstalled('blabber')).toBe(true);

      route(blabberEvent());

      expect(lastToast()).toMatchObject({ app: 'blabber', message: '@ada mentioned you' });
    } finally {
      appRegistryStore.unregisterApp('blabber');
    }
  });
});

describe('notification click-through', () => {
  it('opens Mail on the message that arrived', () => {
    route(message('receiveMail', { id: 7, sender: 'a@b.c', subject: 'Hi' }));
    lastToast()?.onClick?.();
    expect(opened).toEqual([{ app: 'mail', props: { mailId: 7 } }]);
  });

  it('opens the conversation a message belongs to', () => {
    route(message('receiveMessage', { conversation_id: 3, phone: '555', message: 'yo' }));
    lastToast()?.onClick?.();
    expect(opened).toEqual([{ app: 'messages', props: { conversationId: 3, phone: '555' } }]);
  });

  it('falls back to senderPhone when phone is absent', () => {
    route(message('receiveMessage', { conversation_id: 4, senderPhone: '999' }));
    lastToast()?.onClick?.();
    expect(opened[0].props).toMatchObject({ phone: '999' });
  });
});

/**
 * MICA-339. A player's text no longer carries the sender's character name, which told a
 * burner's correspondent who held it on every message. The toast names the sender from the
 * reader's own contacts for the number, else shows a line's label, else the number.
 */
describe('who an incoming text is from', () => {
  const withContacts = (list: unknown[]) =>
    vi.spyOn(contacts, 'subscribe').mockImplementation((run: (value: never) => void) => {
      run(list as never);
      return () => {};
    });

  it("names the sender from the reader's own contact for the number", () => {
    const spy = withContacts([
      { id: 1, firstname: 'Lamar', lastname: 'Davis', phone: '555-0188', favorite: false }
    ]);
    try {
      route(message('receiveMessage', { conversation_id: 3, phone: '555-0188', message: 'yo' }));
      expect(lastToast()).toMatchObject({ sender: 'Lamar Davis' });
    } finally {
      spy.mockRestore();
    }
  });

  it('shows the number when the reader has no contact for it', () => {
    const spy = withContacts([]);
    try {
      route(message('receiveMessage', { conversation_id: 3, phone: '555-0188', message: 'yo' }));
      expect(lastToast()).toMatchObject({ sender: '555-0188' });
    } finally {
      spy.mockRestore();
    }
  });

  it("still shows a line's label, which is the only name a line has", () => {
    const spy = withContacts([]);
    try {
      route(
        message('receiveMessage', {
          conversation_id: 3,
          phone: '555-0420',
          senderName: 'Downtown Cab',
          message: 'Outside'
        })
      );
      expect(lastToast()).toMatchObject({ sender: 'Downtown Cab' });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('installApp', () => {
  const catalogEntry = {
    id: 'remote_weather',
    name: 'Weather',
    version: '1.0.0',
    description: 'Live weather.',
    bundleUrl: 'https://example.com/app.js',
    sha256: 'a'.repeat(64),
    color: 'bg-blue-500',
    permissions: []
  };

  it('rejects a data: URL before it ever reaches installFromCatalog', () => {
    const installFromCatalog = vi.spyOn(appRegistryStore, 'installFromCatalog');

    route(message('installApp', { ...catalogEntry, bundleUrl: 'data:text/javascript,alert(1)' }));

    expect(installFromCatalog).not.toHaveBeenCalled();
    expect(lastToast()).toMatchObject({
      type: 'error',
      message: expect.stringContaining('data:')
    });
  });

  it('routes a valid catalog entry to installFromCatalog', () => {
    const installFromCatalog = vi
      .spyOn(appRegistryStore, 'installFromCatalog')
      .mockRejectedValue(new Error('not trusted'));

    route(message('installApp', catalogEntry));

    expect(installFromCatalog).toHaveBeenCalledWith(catalogEntry);
  });

  it('records the declared permissions as the grant, since the operator is the one consenting (MICA-201)', async () => {
    const { grantedPermissions, resetGrantsForTest } = await import('./state/addOnGrants');
    resetGrantsForTest();
    vi.spyOn(appRegistryStore, 'installFromCatalog').mockResolvedValue({
      manifest: { id: 'remote_weather', name: 'Weather', permissions: ['storage'] }
    } as never);

    route(message('installApp', { ...catalogEntry, permissions: ['storage'] }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(grantedPermissions('remote_weather')).toEqual(['storage']);
  });

  it('rejects the old { url } shape — it has no catalog entry to build a manifest from', () => {
    const installFromCatalog = vi.spyOn(appRegistryStore, 'installFromCatalog');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    route(message('installApp', { url: 'https://example.com/app.js' }));

    expect(installFromCatalog).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('[micaOS] installApp: payload is not a CatalogEntry', {
      url: 'https://example.com/app.js'
    });
    expect(lastToast()).toMatchObject({
      type: 'error',
      message: expect.stringContaining('invalid catalog entry')
    });
  });

  it('rejects any other malformed payload the same way, rather than failing silently', () => {
    const installFromCatalog = vi.spyOn(appRegistryStore, 'installFromCatalog');
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    route(message('installApp', null));
    route(message('installApp', 'not an object'));
    route(message('installApp', {}));

    expect(installFromCatalog).not.toHaveBeenCalled();
  });
});

describe('contact share', () => {
  const accept = async () => {
    const current = lastToast();
    const actions = current?.actions ?? [];
    await actions.find((a: { label: string }) => a.label === 'Accept')?.onClick();
    // Mirrors ToastHost.svelte's handleActionClick: the acted-upon toast is dismissed
    // once its action resolves, which is what lets any toast it raised (e.g. an error)
    // take the now-empty visible slot instead of sitting queued behind it.
    if (current) toast.dismiss(current.id);
  };

  it('adds a valid contact', async () => {
    const add = vi.spyOn(contacts, 'add').mockResolvedValue(undefined as never);
    route(message('shareContact', { firstname: 'Franklin', lastname: 'C', phone: '555-0177' }));
    await accept();

    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ firstname: 'Franklin', phone: '555-0177' })
    );
  });

  it('refuses a share with no name or number, rather than writing a blank contact', async () => {
    const add = vi.spyOn(contacts, 'add').mockResolvedValue(undefined as never);

    route(message('shareContact', { lastname: 'Clinton' }));
    await accept();
    expect(add).not.toHaveBeenCalled();
    expect(lastToast()).toMatchObject({ type: 'error' });

    route(message('shareContact', { firstname: '   ', phone: '  ' }));
    await accept();
    expect(add).not.toHaveBeenCalled();
  });

  it('trims whitespace off the fields it keeps', async () => {
    const add = vi.spyOn(contacts, 'add').mockResolvedValue(undefined as never);
    route(message('shareContact', { firstname: '  Frank  ', phone: ' 555 ', lastname: ' C ' }));
    await accept();

    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ firstname: 'Frank', phone: '555', lastname: 'C' })
    );
  });

  it('surfaces a failure instead of claiming success', async () => {
    vi.spyOn(contacts, 'add').mockRejectedValue(new Error('duplicate'));
    route(message('shareContact', { firstname: 'A', phone: '1' }));
    await accept();

    expect(lastToast()).toMatchObject({ type: 'error', message: 'duplicate' });
  });

  it('answers to both names the client has used', () => {
    expect(route(message('shareContact', { firstname: 'A', phone: '1' }))).toBe(true);
    expect(route(message('receiveContactShare', { firstname: 'A', phone: '1' }))).toBe(true);
  });

  /**
   * MICA-343: the share carries no sender — MICA-155's citizenid, name and number went to
   * every player in range. `firstname`/`lastname`/`phone` on the card stay the sender's own
   * free choice (`contacts.share` forwards any saved card), so the toast must still not
   * present the card's name as who sent it, and must not show anything a payload smuggles in
   * under `sender`.
   */
  describe('names nobody as the sender', () => {
    it('says the card came from someone nearby, never from the person the card names', () => {
      route(message('shareContact', { firstname: 'John', lastname: 'Doe', phone: '555-0199' }));

      const shown = lastToast();
      expect(shown?.title).toBe('Contact shared by someone nearby');
      expect(shown?.title).not.toContain('John');
      // The card itself is still shown, as what is being offered.
      expect(shown?.message).toBe('John Doe (555-0199)');
    });

    it('shows nothing a payload still carries under sender', () => {
      route(
        message('shareContact', {
          firstname: 'Franklin',
          phone: '555-0177',
          sender: { citizenid: 'XYZ789', name: 'Trevor Philips', phone: '555-0000' }
        })
      );

      const shown = lastToast();
      const rendered = JSON.stringify({ title: shown?.title, message: shown?.message });
      expect(rendered).not.toContain('XYZ789');
      expect(rendered).not.toContain('Trevor');
      expect(rendered).not.toContain('555-0000');
      expect(shown?.message).toBe('Franklin (555-0177)');
    });
  });
});

/**
 * The two nearby-music routes. MICA-111 phase 2.
 *
 * The transport half of the feature the ticket says must not be missing, and the one
 * place both halves of it meet: a roster from the server and a volume map from the game
 * client, arriving as separate messages at different rates. A missing route here is a
 * feature that is silently dead in game while every other suite passes (AGENTS.md §8),
 * which is exactly what this file exists to catch.
 */
describe('nearby music', () => {
  const VIDEO = 'dQw4w9WgXcQ';
  const broadcast = (token: string, source = 41) => ({
    source,
    token,
    label: null,
    videoId: VIDEO,
    playlistId: null,
    startedAt: Date.now(),
    paused: false
  });

  beforeEach(() => resetNearbyMusicForTest());

  it('routes a roster and the volumes that make it audible', () => {
    expect(route(message('musicBroadcasts', { broadcasts: [broadcast('a')] }))).toBe(true);
    expect(get(nearbyBroadcasts).map((b) => b.token)).toEqual(['a']);

    // Nothing plays on the roster alone: a volume the game client has not sent is not
    // permission to play at full. The volume map is keyed by `source`, which is the only
    // handle the game client can measure a distance to.
    expect(get(audibleBroadcasts)).toEqual([]);
    expect(route(message('musicBroadcastVolumes', { volumes: { 41: 0.6 } }))).toBe(true);
    expect(get(audibleBroadcasts).map((b) => b.token)).toEqual(['a']);
  });

  it('treats an empty roster as the end of a broadcast rather than a malformed message', () => {
    route(message('musicBroadcasts', { broadcasts: [broadcast('a')] }));
    route(message('musicBroadcastVolumes', { volumes: { 41: 0.6 } }));

    route(message('musicBroadcasts', { broadcasts: [] }));
    expect(get(nearbyBroadcasts)).toEqual([]);
    expect(get(audibleBroadcasts)).toEqual([]);
  });

  it('leaves state alone when the payload is not a roster at all', () => {
    route(message('musicBroadcasts', { broadcasts: [broadcast('a')] }));
    route(message('musicBroadcasts', { nope: true }));
    route(message('musicBroadcasts', 'a string'));
    expect(get(nearbyBroadcasts).map((b) => b.token)).toEqual(['a']);
  });

  it('raises no toast and opens nothing — audio is the answer, not an interruption', () => {
    route(message('musicBroadcasts', { broadcasts: [broadcast('a')] }));
    expect(get(toast)).toHaveLength(0);
    expect(opened).toHaveLength(0);
  });

  it('does not let a volume map poison the lookup it is used for', () => {
    route(message('musicBroadcasts', { broadcasts: [broadcast('a')] }));
    route(
      message('musicBroadcastVolumes', {
        volumes: JSON.parse('{"__proto__": {"polluted": 1}, "41": 0.5}')
      })
    );
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(get(audibleBroadcasts).map((b) => b.token)).toEqual(['a']);
  });
});

/**
 * MICA-287 round 3: `rehydrateSettings` and `rehydrateShell` are the two real
 * character-load signals — the only routes that may reach the sweeping
 * `hydrateSettingsOnCharacterLoad`, as opposed to the sdk seam's page-load-only
 * `hydrateSettings()`. `rehydrateShell` needs it too: a phone switch
 * (`server/lib/deviceItem.ts`) sends only this route, never `rehydrateSettings`, and
 * settings are stored per phone id.
 */
describe('rehydrateSettings and rehydrateShell sweep settings (MICA-287 round 3)', () => {
  it('rehydrateSettings clears a setting the new answer omits, and the live store re-reads', async () => {
    const store = usePersisted<string>('settings', 'probeGreeting', 'default');

    // Seeded through the route itself, not a manual `storage.setItem` — that queues a
    // debounced write, and a key with one still pending is deliberately protected from
    // the sweep (round 3, finding 3), which would make this seed step exercise that guard
    // instead of setting up the "previous character had a value" state this test needs.
    settingsServiceMock.fetchSettings.mockResolvedValueOnce([
      { app: 'settings', setting_key: 'probeGreeting', setting_value: '"previous character"' }
    ]);
    expect(route(message('rehydrateSettings'))).toBe(true);
    await vi.waitFor(() => {
      expect(get(store)).toBe('previous character');
    });

    // The new character's answer is a genuinely successful, empty one — not a failure.
    settingsServiceMock.fetchSettings.mockResolvedValueOnce([]);
    expect(route(message('rehydrateSettings'))).toBe(true);

    await vi.waitFor(() => {
      expect(get(store)).toBe('default');
    });
  });

  it('rehydrateShell also sweeps, for the phone-switch case that never sends rehydrateSettings', async () => {
    const store = usePersisted<string>('settings', 'probeGreeting2', 'default');

    settingsServiceMock.fetchSettings.mockResolvedValueOnce([
      { app: 'settings', setting_key: 'probeGreeting2', setting_value: '"the other phone"' }
    ]);
    expect(route(message('rehydrateShell'))).toBe(true);
    await vi.waitFor(() => {
      expect(get(store)).toBe('the other phone');
    });

    settingsServiceMock.fetchSettings.mockResolvedValueOnce([]);
    expect(route(message('rehydrateShell'))).toBe(true);

    await vi.waitFor(() => {
      expect(get(store)).toBe('default');
    });
  });
});

/**
 * A failed read keeps its last value, so a dropped request does not say "$0" — and on a
 * character switch that would be the previous character's. `rehydrateShell` empties those
 * caches first, so a re-read refused for the new character shows nothing of the old one.
 */
describe('rehydrateShell forgets the previous character', () => {
  it("shows nothing of the old character when the new one's re-reads are refused", async () => {
    bankBalance.set(91_000);
    transactions.set([{ amount: 500, time: 1 }] as never);
    transactionsLoaded.set(true);
    invoices.set([{ id: 1 }] as never);
    invoicesLoaded.set(true);
    jobs.set([{ name: 'police' }] as never);
    jobsLoaded.set(true);
    shadeNotifications.set([{ id: 7 }] as never);
    notificationsLoaded.set(true);
    unreadCounts.set({ blabber: 4 });

    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(fetchNui).mockRejectedValue(new Error('Player not authenticated'));
    try {
      expect(route(message('rehydrateShell'))).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(get(bankBalance)).toBe(0);
      expect(get(transactions)).toEqual([]);
      expect(get(transactionsLoaded)).toBe(false);
      expect(get(invoices)).toEqual([]);
      expect(get(invoicesLoaded)).toBe(false);
      expect(get(jobs)).toEqual([]);
      expect(get(jobsLoaded)).toBe(false);
      expect(get(shadeNotifications)).toEqual([]);
      expect(get(notificationsLoaded)).toBe(false);
      expect(get(unreadCounts)).toEqual({});
      // And the passcode is asked again for the new character (MICA-385).
      expect(vi.mocked(fetchNui)).toHaveBeenCalledWith(
        'svc',
        expect.objectContaining({ service: 'lockscreen', action: 'status' })
      );
    } finally {
      vi.mocked(fetchNui).mockImplementation(async () => ({}));
    }
  });

  /**
   * MICA-384: a CRUD store is built in the SDK, not in `services/`, so `forgetCharacterData`
   * reached none of them by name — contacts, notes, mail kept the previous character's rows,
   * and a refused re-read left them on screen as the new one's. `forgetCharacterStores` is
   * what reaches them. Contacts stands in for every one: it goes through the SDK transport,
   * which is why that is the seam stubbed here rather than `fetchNui`.
   */
  it("empties a CRUD store, so a refused re-read shows none of the old character's rows", async () => {
    registerNuiTransport(
      async <T>() => [{ id: 1, firstname: 'Old', phone: '555-0100' }] as unknown as T
    );
    await contacts.load();
    expect(get(contacts)).toHaveLength(1);
    expect(get(contacts.loaded)).toBe(true);

    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    registerNuiTransport(async (_event, _data, options) => {
      if (options?.defaultValue !== undefined) return options.defaultValue;
      throw new Error('Player not authenticated');
    });
    vi.mocked(fetchNui).mockRejectedValue(new Error('Player not authenticated'));
    try {
      expect(route(message('rehydrateShell'))).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(get(contacts)).toEqual([]);
      expect(get(contacts.loaded)).toBe(false);
    } finally {
      vi.mocked(fetchNui).mockImplementation(async () => ({}));
      registerNuiTransport((...args) => fetchNui(...args));
    }
  });
});

/**
 * MICA-433: a character load sends both routes, and each runs its own sweep. The photo is held
 * back from the start of the load until a sweep applies — and *any* sweep that applies for the
 * load in progress vouches for it, or a failure of the one in `rehydrateShell` alone would hide
 * the photo all session while the settings it guards had in fact arrived.
 */
describe('the wallpaper photo across both character-load routes', () => {
  const photo = "url('data:image/png;base64,QUJD')";

  /** What the server answers for the character who set the photo. */
  const ownersRows = () => {
    const owner = storage('settings').getItem<string>('wallpaperOwner');
    expect(owner, 'setting a photo stored its owner').not.toBeNull();
    return [
      { app: 'settings', setting_key: 'wallpaperOwner', setting_value: JSON.stringify(owner) }
    ];
  };

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    settingsServiceMock.fetchSettings.mockClear();
    trustWallpaperOwner();
    setWallpaperImage(photo);
    // Out of the debounce, so each sweep below is free to apply or clear the key.
    flushPendingWrites();
  });

  afterEach(async () => {
    await settle();
    trustWallpaperOwner();
    resetWallpaper();
    flushPendingWrites();
  });

  it("shows it when rehydrateShell's sweep fails but rehydrateSettings' applies", async () => {
    const rows = ownersRows();
    // `rehydrateShell` arrives first (`lib/shell.ts`'s subscriber is registered first) and asks
    // first; its sweep fails. `rehydrateSettings`' own sweep then lands the owner's row.
    settingsServiceMock.fetchSettings
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(rows);

    expect(route(message('rehydrateShell'))).toBe(true);
    expect(get(wallpaperStore), 'held back while the load is in progress').toEqual(
      DEFAULT_WALLPAPER
    );
    expect(route(message('rehydrateSettings'))).toBe(true);

    await vi.waitFor(() => {
      expect(settingsServiceMock.fetchSettings).toHaveBeenCalledTimes(2);
      expect(get(wallpaperStore)).toEqual({ type: 'image', image: photo });
    });
  });

  it('does not let a bare sweep that an identity change overtook vouch for it', async () => {
    const rowsOfA = ownersRows();
    let finishSweepA: (answer: unknown) => void = () => {};
    settingsServiceMock.fetchSettings
      .mockImplementationOnce(() => new Promise((resolve) => (finishSweepA = resolve)))
      .mockRejectedValueOnce(new Error('timeout'));

    // A's settings sweep is out when B loads, and B's own sweep fails.
    route(message('rehydrateSettings'));
    route(message('rehydrateShell'));
    await vi.waitFor(() => {
      expect(settingsServiceMock.fetchSettings).toHaveBeenCalledTimes(2);
    });
    await settle();

    // A's lands last and applies — A's owner row, for A.
    finishSweepA(rowsOfA);
    await settle();
    await settle();

    expect(get(wallpaperStore)).toEqual(DEFAULT_WALLPAPER);
  });
});

/**
 * MICA-434: the saved lock policy rides the same two sweeps as the photo above. Distrusted at the
 * start of the load, it reads the strict `'onClose'` until a sweep applies — and the bare
 * `rehydrateSettings` sweep counts, or a failure of `rehydrateShell`'s alone would keep the
 * strict policy all session while this character's own setting had in fact arrived.
 */
describe('the saved lock policy across both character-load routes', () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  /** This character skips the lock, and the server says so. */
  const rows = [{ app: 'settings', setting_key: 'auto_lock_policy', setting_value: '"never"' }];

  /** Judge the lock as an open would, for a phone known to have a passcode. */
  const lockedOnOpen = () => {
    hasPasscode.set(true);
    passcodeAnswerFor.set('phone');
    evaluateLockOnOpen();
    return get(isLocked);
  };

  beforeEach(() => {
    settingsServiceMock.fetchSettings.mockClear();
    trustLockPolicy();
    autoLockPolicy.set('never');
    flushPendingWrites();
  });

  afterEach(async () => {
    await settle();
    trustLockPolicy();
    autoLockPolicy.set('onClose');
    flushPendingWrites();
    hasPasscode.set(false);
    passcodeAnswerFor.set(null);
    isLocked.set(false);
  });

  it("trusts it when rehydrateShell's sweep fails but rehydrateSettings' applies", async () => {
    settingsServiceMock.fetchSettings
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(rows);

    expect(route(message('rehydrateShell'))).toBe(true);
    expect(route(message('rehydrateSettings'))).toBe(true);
    await vi.waitFor(() => {
      expect(settingsServiceMock.fetchSettings).toHaveBeenCalledTimes(2);
    });
    await settle();
    await settle();

    expect(get(autoLockPolicy)).toBe('never');
    expect(lockedOnOpen(), "this character's own 'never', not the strict default").toBe(false);
  });

  it('keeps the strict policy when both sweeps fail', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    settingsServiceMock.fetchSettings
      .mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValueOnce(new Error('timeout'));

    route(message('rehydrateShell'));
    route(message('rehydrateSettings'));
    await vi.waitFor(() => {
      expect(settingsServiceMock.fetchSettings).toHaveBeenCalledTimes(2);
    });
    await settle();
    await settle();

    expect(lockedOnOpen(), "the previous character's 'never' does not carry over").toBe(true);
  });

  it('does not let a bare sweep that an identity change overtook vouch for it', async () => {
    let finishSweepA: (answer: unknown) => void = () => {};
    settingsServiceMock.fetchSettings
      .mockImplementationOnce(() => new Promise((resolve) => (finishSweepA = resolve)))
      .mockRejectedValueOnce(new Error('timeout'));

    // A's settings sweep is out when B loads, and B's own sweep fails.
    route(message('rehydrateSettings'));
    route(message('rehydrateShell'));
    await vi.waitFor(() => {
      expect(settingsServiceMock.fetchSettings).toHaveBeenCalledTimes(2);
    });
    await settle();

    // A's lands last and applies — A's 'never', for A.
    finishSweepA(rows);
    await settle();
    await settle();

    expect(lockedOnOpen()).toBe(true);
  });
});
