// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

// @vitest-environment jsdom
/**
 * MICA-398: `mountAddon` mounts an add-on screen against a stand-in phone. The probe calls
 * its own service from `onAppForeground`, shows a toast through `useAppAction` and a
 * notification through `usePhoneNotification`, the way the template's screen does.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { tick } from 'svelte';
import { defineAddonMock } from '@mica/shared/addonService';
import { mountAddon } from './mountAddon';
import { AppPermissionError } from '../protocol';
import type { MountedAddon } from './mountAddon';
import type { AppPermission } from '../../manifest';
import Probe from './__fixtures__/MountProbe.svelte';
import ProbeContacts from './__fixtures__/MountProbeContacts.svelte';
import UsesContacts from '../__fixtures__/UsesContacts.svelte';
import { probeService } from './__fixtures__/probeService';

const mock = () => {
  const rows: { id: number; text: string }[] = [{ id: 1, text: 'first' }];
  return defineAddonMock(probeService, () => ({
    list: () => rows,
    add: (_citizenid, { text }) => {
      const row = { id: rows.length + 1, text };
      rows.push(row);
      return row;
    }
  }));
};

const manifest = { id: 'probe', permissions: ['notifications'] as AppPermission[] };

let screen: MountedAddon | undefined;
afterEach(() => {
  screen?.unmount();
  screen = undefined;
  vi.restoreAllMocks();
});

const settle = async () => {
  for (let i = 0; i < 5; i++) await tick();
};

const text = (selector: string) => screen?.target.querySelector(selector)?.textContent;

describe('mountAddon', () => {
  it('puts the app in the foreground, so a load in onAppForeground runs against the mock', async () => {
    screen = mountAddon(Probe, { manifest, mock: mock() });
    expect(text('[data-count]')).toBe('loading');
    await vi.waitFor(() => expect(text('[data-count]')).toBe('1 notes'));
  });

  it('records the toast and the notification a tap shows', async () => {
    screen = mountAddon(Probe, { manifest, mock: mock() });
    await vi.waitFor(() => expect(text('[data-count]')).toBe('1 notes'));
    (screen.target.querySelector('[data-add]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(text('[data-count]')).toBe('2 notes'));
    await settle();
    // Exactly what the add-on passed to `sendNotification`.
    expect(screen.calls('usePhoneNotification')).toEqual([
      { member: 'sendNotification', args: [{ title: 'Probe', message: 'added' }] }
    ]);
    // The toast `run(work, { success })` showed was sent for the add-on, so it is not recorded.
    expect(screen.calls('useAppAction')).toEqual([]);
  });

  it('records a direct notify with exactly its arguments', async () => {
    screen = mountAddon(Probe, { manifest, mock: mock() });
    (screen.target.querySelector('[data-notify]') as HTMLButtonElement).click();
    await settle();
    expect(screen.calls('useAppAction')).toEqual([
      { member: 'notify', args: [{ type: 'error', message: 'direct' }] }
    ]);
  });

  it('throws for useAppLevels, which it does not record', () => {
    screen = mountAddon(Probe, { manifest, mock: mock() });
    const levels = 'useAppLevels' as Parameters<MountedAddon['calls']>[0];
    expect(() => screen?.calls(levels)).toThrow(/records only useAppAction, usePhoneNotification/);
  });

  it('throws on a hook name it does not record, so a typo is not "none"', () => {
    screen = mountAddon(Probe, { manifest, mock: mock() });
    const typo = 'usePhoneNotifications' as Parameters<MountedAddon['calls']>[0];
    expect(() => screen?.calls(typo)).toThrow(/records only .*usePhoneNotification/);
  });

  it('refuses a second live mount, and allows one once the first is unmounted', () => {
    screen = mountAddon(Probe, { manifest, mock: mock() });
    expect(() => mountAddon(Probe, { manifest, mock: mock() })).toThrow(/'probe' is still mounted/);
    screen.unmount();
    screen = mountAddon(Probe, { manifest, mock: mock() });
    expect(screen.tools).toBeDefined();
  });

  it('leaves nothing behind when the mount throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const before = document.body.childElementCount;
    expect(() =>
      mountAddon(ProbeContacts, {
        manifest: { id: 'probe', permissions: ['contacts'] },
        mock: mock()
      })
    ).toThrow(/is not answered in a unit test/);
    expect(document.body.childElementCount).toBe(before);
    // The mock went with it: the next mount without one is not answered by it.
    screen = mountAddon(UsesContacts, { manifest: { id: 'probe', permissions: ['contacts'] } });
    const { remoteCall } = await import('./remote');
    await expect(remoteCall('service', ['probe'], 'call', 'list', {})).rejects.toThrow(
      /useService has no mock/
    );
  });

  it('counts onback', async () => {
    screen = mountAddon(Probe, { manifest, mock: mock() });
    (screen.target.querySelector('[data-back]') as HTMLButtonElement).click();
    expect(screen.backs()).toBe(1);
  });

  it('refuses a hook the manifest does not declare, as the frame does', () => {
    expect(() => mountAddon(Probe, { manifest: { id: 'probe' }, mock: mock() })).toThrow(
      AppPermissionError
    );
  });

  it('fails a mount that reads a feature it does not stand in, naming it', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() =>
      mountAddon(ProbeContacts, {
        manifest: { id: 'probe', permissions: ['contacts'] }
      })
    ).toThrow(/'contacts\.contactsStore' is not answered in a unit test/);
  });

  it('re-checks permissions on the wire, as the shell does', async () => {
    // Straight onto the wire, past the frame's own host check, the way a modified bundle
    // would: the stand-in shell answers from the manifest it was given.
    screen = mountAddon(Probe, { manifest, mock: mock() });
    const { remoteCall } = await import('./remote');
    await expect(remoteCall('contacts', [], 'addContact', {})).rejects.toBeInstanceOf(
      AppPermissionError
    );
  });

  it('rejects a service call with no mock, and says to pass one', async () => {
    screen = mountAddon(UsesContacts, { manifest: { id: 'probe', permissions: ['contacts'] } });
    const { remoteCall } = await import('./remote');
    await expect(remoteCall('service', ['probe'], 'call', 'list', {})).rejects.toThrow(
      /useService has no mock .* pass your server half as `mock`/
    );
  });

  it('answers the NUI seam createCrudStore uses from the mock, not only useService', async () => {
    // Since MICA-313 the template's note list reaches its server half this way, and before
    // MICA-398 the mock answered only the `service` facet, so the list went unanswered.
    screen = mountAddon(UsesContacts, {
      manifest: { id: 'probe', permissions: ['contacts'] },
      mock: mock()
    });
    const { fetchNui } = await import('../../nui/transport');
    const { GENERIC_SERVICE_ACTION } = await import('@mica/shared/rpc');
    await expect(
      fetchNui(GENERIC_SERVICE_ACTION, { service: 'probe', action: 'list', data: {} })
    ).resolves.toEqual([{ id: 1, text: 'first' }]);
  });

  it('passes a null answer through the NUI seam, as the frame does, with the default only for a failure', async () => {
    const nulls = defineAddonMock(probeService, () => ({
      list: () => null as never,
      add: () => {
        throw new Error('down');
      }
    }));
    screen = mountAddon(UsesContacts, {
      manifest: { id: 'probe', permissions: ['contacts'] },
      mock: nulls
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { fetchNui } = await import('../../nui/transport');
    const { GENERIC_SERVICE_ACTION } = await import('@mica/shared/rpc');
    await expect(
      fetchNui(
        GENERIC_SERVICE_ACTION,
        { service: 'probe', action: 'list', data: {} },
        {
          defaultValue: []
        }
      )
    ).resolves.toBeNull();
    await expect(
      fetchNui(
        GENERIC_SERVICE_ACTION,
        { service: 'probe', action: 'add', data: { text: 'x' } },
        {
          defaultValue: 'fallback'
        }
      )
    ).resolves.toBe('fallback');
  });

  it('refuses a permission no add-on may hold', () => {
    expect(() => mountAddon(Probe, { manifest: { id: 'probe', permissions: ['bank'] } })).toThrow(
      /no add-on may hold/
    );
  });
});
