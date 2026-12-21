// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A call the server ends is torn down on this client as completely as one this player hung up
 * (MICA-477), whatever state the phone is in when the server's `ended` arrives.
 *
 * The case that made this worth a suite is confiscation. The server's `SetPhoneEnabled` export
 * ends the call first and pushes `setEnabled` after, so that `ended` lands on a phone still up
 * and enabled and the push puts it down; an item that left the inventory is pushed first, so its
 * `ended` lands on a phone already put down and no longer in hand. Every guard that keeps a
 * confiscated phone from ringing or opening (MICA-467) is one that could also, wrongly, swallow
 * the hang-up. The other party's `ended` lands on an ordinary phone, still up, mid-call.
 *
 * The client's own `SetPhoneEnabled` export is a flag the server never sees, so there the
 * client ends the call itself, with the same `phone:end` its end button sends; the server's
 * `ended` follows as for any hang-up.
 *
 * Loaded whole (`../client`, every native stubbed by `nuiHarness.ts`), so the confiscation goes
 * through the real `mica:client:shell:setEnabled` push, the real `DeviceVisibility` close and the
 * real `DeviceAnimation` prop, not spies of them.
 *
 * **The teardown, step by step, and who owns each:**
 *
 * - **pma-voice's channel is left by the server**, `setPlayerCall(source, 0)` for both parties
 *   (MICA-341), which pma-voice relays to this client itself. The client neither joins nor leaves
 *   a channel, on a hang-up or on `ended`, so what is asserted here is that it makes no channel
 *   call at all, and that a call volume a nearby speaker lowered is put back.
 * - **The ring stops and the call screen closes on the page**, which does both on
 *   `callStatus: idle` (`Shell.svelte` dismisses the ring toast, `services/call.ts` resets the
 *   call and its timer). What the client owes the page is that message, sent whether or not the
 *   phone is enabled, open or held.
 * - **The prop and the animation** are dropped by confiscation's own close, not by `ended`. An
 *   `ended` must not raise the phone again, take focus, or spawn a prop.
 * - **`IsInCall`** answers false from then on.
 *
 * What no stub can show: that pma-voice really drops the channel in the game, that the page
 * really silences the ringtone, and what `DeleteObject` and `StopAnimTask` do to a real ped.
 */
import { netHandlers, nuiHandlers } from './nuiHarness';
import '../client';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceState } from '../lib/DeviceState';
import { closeOpenDevice } from '../lib/DeviceVisibility';
import { publishedClientExport } from '../lib/publicApi';

// `client.ts` starts timers at import (`battery:load`, a second in); installed any later, they
// would be real and could fire mid-case.
vi.hoisted(() => {
  vi.useFakeTimers();
});

const g = globalThis as Record<string, unknown>;

interface Call {
  name: string;
  args: unknown[];
}

let calls: Call[] = [];
const PROP = 4242;

/** Every native and server emit the cases read, recorded in order. */
const RECORDED = [
  'SendNuiMessage',
  'SetNuiFocus',
  'SetNuiFocusKeepInput',
  'TriggerServerEvent',
  'emitNet',
  'CreateObject',
  'DeleteObject',
  'StopAnimTask'
];

const voice = {
  getCallVolume: vi.fn(() => 60),
  setCallVolume: vi.fn(),
  setCallChannel: vi.fn(),
  SetCallChannel: vi.fn(),
  addPlayerToCall: vi.fn(),
  removePlayerFromCall: vi.fn(),
  setPlayerTalkingOverride: vi.fn()
};

beforeAll(() => {
  vi.runOnlyPendingTimers();
  expect(vi.getTimerCount(), 'a timer started at import is still pending').toBe(0);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});

  for (const name of RECORDED) {
    const stub = g[name] as (...args: unknown[]) => unknown;
    g[name] = (...args: unknown[]) => {
      calls.push({ name, args });
      // A zero is no prop at all, so `removeProp` would have nothing to delete.
      return name === 'CreateObject' ? PROP : stub(...args);
    };
  }
  // `Call.ts` reads `globalThis.exports['pma-voice']` at each call, so this replaces the harness's
  // recording proxy only for what runs after import.
  g.exports = { 'pma-voice': voice };
});

beforeEach(() => {
  closeOpenDevice();
  DeviceState.setEnabled('phone', true);
  DeviceState.setEnabled('tablet', true);
  DeviceState.setItemGate('phone', false, false);
  server('mica:client:phone:ended');
  vi.runOnlyPendingTimers();
  for (const fn of Object.values(voice)) fn.mockClear();
  calls = [];
});

const server = (event: string, ...args: unknown[]): void => {
  const handlers = netHandlers.get(event);
  expect(handlers?.length, `nothing handles ${event}`).toBeGreaterThan(0);
  for (const handler of handlers ?? []) handler(...args);
};

const page = (name: string, data: unknown): void => {
  for (const handler of nuiHandlers.get(name) ?? []) void handler(data, () => {});
};

/** A ring that raises the phone, the page drawing it, and the prop loading into the hand. */
const ring = async (): Promise<void> => {
  server('mica:client:phone:incoming', { from: '5550101', callId: 7 });
  page('frameShown', { device: 'phone' });
  await vi.runOnlyPendingTimersAsync();
  expect(DeviceState.isOpen('phone')).toBe(true);
  expect(names()).toContain('CreateObject');
};

const connect = (): void => server('mica:client:phone:accepted', { callId: 7, speaker: true });

const names = (): string[] => calls.map((c) => c.name);

/** What this client asked the phone service for, in order. A close's `shell:setOpen` is not one. */
const serverEmits = (): unknown[][] =>
  calls
    .filter((c) => c.name === 'TriggerServerEvent' || c.name === 'emitNet')
    .map((c) => c.args)
    .filter((args) => String(args[0]).startsWith('mica:server:phone:'));

/** The client `SetPhoneEnabled` export, as a job script on this client calls it. */
const clientSetEnabled = (enabled: boolean, device?: string): unknown =>
  (publishedClientExport('SetPhoneEnabled') as (e: boolean, d?: string) => unknown)(
    enabled,
    device
  );

const nuiMessages = (): { action: string; data: Record<string, unknown> }[] =>
  calls
    .filter((c) => c.name === 'SendNuiMessage')
    .map((c) => JSON.parse(String(c.args[0])) as { action: string; data: Record<string, unknown> });

const inCall = (): unknown =>
  (publishedClientExport('IsInCall') as () => { ok: boolean; value?: unknown })().value;

/** Everything a server-ended call must do on this client, from wherever `calls` was cleared. */
const expectTornDown = (): void => {
  expect(nuiMessages().filter((m) => m.action === 'callStatus')).toEqual([
    { action: 'callStatus', data: { status: 'idle' } }
  ]);
  expect(inCall()).toBe(false);
  // The server left the channel for both parties; the client joins and leaves none.
  for (const method of [
    'setCallChannel',
    'SetCallChannel',
    'addPlayerToCall',
    'removePlayerFromCall'
  ] as const) {
    expect(voice[method], method).not.toHaveBeenCalled();
  }
  // An `ended` never raises the phone, never takes focus, never puts a prop back in the hand.
  expect(nuiMessages().filter((m) => m.action === 'setVisible' && m.data.visible)).toEqual([]);
  expect(calls.filter((c) => c.name === 'SetNuiFocus' && c.args[0] === true)).toEqual([]);
  expect(names()).not.toContain('CreateObject');
  // Nor does it answer the server: the call is already over there.
  expect(names()).not.toContain('TriggerServerEvent');
  expect(names()).not.toContain('emitNet');
};

/** The confiscation put the phone down: prop deleted, idle stopped, frame hidden, focus back. */
const expectPutDown = (): void => {
  expect(DeviceState.isOpen('phone')).toBe(false);
  expect(calls.filter((c) => c.name === 'DeleteObject')).toEqual([
    { name: 'DeleteObject', args: [PROP] }
  ]);
  expect(names()).toContain('StopAnimTask');
  expect(nuiMessages()).toContainEqual({
    action: 'setVisible',
    data: { device: 'phone', visible: false }
  });
  expect(calls).toContainEqual({ name: 'SetNuiFocus', args: [false, false] });
};

describe('the confiscated party (MICA-477)', () => {
  it('tears down a connected call ended just before the confiscation push closes the phone', async () => {
    await ring();
    connect();
    expect(inCall()).toBe(true);

    calls = [];
    server('mica:client:phone:ended');
    expectTornDown();

    calls = [];
    server('mica:client:shell:setEnabled', false);
    expectPutDown();
    expect(DeviceState.isEnabled('phone')).toBe(false);
  });

  it('tears down a call still ringing when the phone was confiscated', async () => {
    await ring();

    calls = [];
    server('mica:client:phone:ended');
    expectTornDown();

    calls = [];
    server('mica:client:shell:setEnabled', false);
    expectPutDown();
  });

  it('hangs up a connected call when the client export confiscates the phone', async () => {
    await ring();
    connect();

    calls = [];
    expect(clientSetEnabled(false)).toMatchObject({ ok: true });
    expectPutDown();
    expect(serverEmits()).toEqual([['mica:server:phone:end']]);
    expect(inCall()).toBe(false);

    // Once: a second confiscation before the server's answer asks for nothing more.
    calls = [];
    expect(clientSetEnabled(false)).toMatchObject({ ok: true });
    expect(serverEmits()).toEqual([]);

    // The server's teardown answers it as it answers any hang-up.
    calls = [];
    server('mica:client:phone:ended');
    expectTornDown();
  });

  it('hangs up nothing when the client export confiscates only the tablet', async () => {
    await ring();
    connect();

    calls = [];
    expect(clientSetEnabled(false, 'tablet')).toMatchObject({ ok: true });
    expect(serverEmits()).toEqual([]);
    expect(inCall()).toBe(true);
    expect(DeviceState.isOpen('phone')).toBe(true);
  });

  it('sends nothing when the client export confiscates a phone with no call', () => {
    calls = [];
    expect(clientSetEnabled(false)).toMatchObject({ ok: true });
    expect(serverEmits()).toEqual([]);
  });

  it('sends nothing when the client export returns the phone mid-call', async () => {
    await ring();
    connect();

    calls = [];
    expect(clientSetEnabled(true)).toMatchObject({ ok: true });
    expect(serverEmits()).toEqual([]);
    expect(inCall()).toBe(true);
  });

  it('tears down a call when the phone item left the inventory', async () => {
    await ring();
    connect();

    calls = [];
    server('mica:client:shell:phoneItem', { gated: true, held: false });
    expectPutDown();

    calls = [];
    server('mica:client:phone:ended');
    expectTornDown();
  });

  it('tears down a call whose phone the player had already put away, then lost', async () => {
    await ring();
    connect();
    closeOpenDevice();

    calls = [];
    server('mica:client:phone:ended');
    expectTornDown();
    expect(DeviceState.isOpen('phone')).toBe(false);

    calls = [];
    server('mica:client:shell:setEnabled', false);
    expect(serverEmits()).toEqual([]);
  });

  it('puts back a call volume a nearby speaker lowered, phone confiscated or not', async () => {
    server('mica:client:phone:speakerListen', { listening: true, volume: 20 });
    expect(voice.setCallVolume).toHaveBeenLastCalledWith(20);

    calls = [];
    server('mica:client:phone:ended');
    expectTornDown();
    expect(voice.setCallVolume).toHaveBeenLastCalledWith(60);
  });
});

describe('the other party (MICA-477)', () => {
  it('tears down a connected call the server ended, leaving the phone up as a hang-up does', async () => {
    await ring();
    connect();

    calls = [];
    server('mica:client:phone:ended');
    expectTornDown();
    // The call ended, not the phone: the player hanging up does not put it away either.
    expect(DeviceState.isOpen('phone')).toBe(true);
    expect(names()).not.toContain('DeleteObject');
  });

  it('tears down a ring the server ended before it was answered', async () => {
    await ring();

    calls = [];
    server('mica:client:phone:ended');
    expectTornDown();
  });
});

describe('parity with a local hang-up', () => {
  it('leaves this client in the state its own hang-up and the ended that follows leave it', async () => {
    await ring();
    connect();

    calls = [];
    page('endCall', {});
    expect(calls.filter((c) => c.name === 'TriggerServerEvent').map((c) => c.args)).toEqual([
      ['mica:server:phone:end']
    ]);
    expect(inCall()).toBe(false);

    // A server-ended call skips the hang-up and gets only the `ended`; it must arrive at the same
    // place, which is what the cases above assert from every phone state.
    calls = [];
    server('mica:client:phone:ended');
    expectTornDown();
  });
});
