// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { dbMock, handlers, globalHandlers, commands } = vi.hoisted(() => {
  const captured = new Map<string, Function>();
  const capturedGlobal = new Map<string, Function>();
  const capturedCommands = new Map<string, Function>();
  const previousOnNet = (globalThis as any).onNet;
  (globalThis as any).onNet = (event: string, handler: Function) => {
    captured.set(event, handler);
    return typeof previousOnNet === 'function' ? previousOnNet(event, handler) : undefined;
  };
  const previousOn = (globalThis as any).on;
  (globalThis as any).on = (event: string, handler: Function) => {
    capturedGlobal.set(event, handler);
    return typeof previousOn === 'function' ? previousOn(event, handler) : undefined;
  };
  (globalThis as any).RegisterCommand = (name: string, handler: Function) => {
    capturedCommands.set(name, handler);
  };
  return {
    dbMock: { query: vi.fn(), insert: vi.fn(), update: vi.fn(), scalar: vi.fn(), single: vi.fn() },
    handlers: captured,
    globalHandlers: capturedGlobal,
    commands: capturedCommands
  };
});
vi.mock('../lib/Database', () => ({ Database: dbMock }));

/**
 * Bytes a case queues come out of `randomBytes` first (MICA-339), so a suite can force two
 * call ids to collide; with nothing queued it is the real generator.
 */
const randomQueue = vi.hoisted(() => ({ bytes: [] as Uint8Array[] }));
vi.mock('node:crypto', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:crypto')>();
  return {
    ...real,
    randomBytes: (size: number) => randomQueue.bytes.shift() ?? real.randomBytes(size)
  };
});

const adminState = vi.hoisted(() => ({ isAdmin: true }));
vi.mock('../services/Admin', () => ({
  isAdmin: (src: number) => (src === 0 ? true : adminState.isAdmin)
}));

/**
 * `framework` is ESX unless a case says otherwise. There the framework's number is the number
 * of whatever phone the character holds (MICA-346), so `phones` is each player's own number,
 * which is what every case written before MICA-346 assumed. The cases about a phone's own number
 * row run as qb or standalone.
 */
const bridge = vi.hoisted(() => ({
  framework: 'esx' as 'qb' | 'esx' | 'standalone',
  players: new Map<number, string>([
    [1, 'CID_CALLER'],
    [2, 'CID_TARGET'],
    [3, 'CID_THIRD']
  ]),
  phones: new Map<number, string>([
    [1, '555-0001'],
    [2, '555-0002'],
    [3, '555-0003']
  ]),
  /** Numbers the bridge's holder cache names first, as `rememberNumber` fills it on qb. */
  held: new Map<string, number>()
}));
vi.mock('../lib/FrameworkBridge', () => ({
  detectFramework: () => bridge.framework,
  FrameworkBridge: {
    getPlayer: (src: number) =>
      bridge.players.has(src)
        ? { citizenid: bridge.players.get(src), source: src, phone: bridge.phones.get(src) }
        : null,
    getCitizenId: (src: number) => bridge.players.get(src) ?? null,
    getPlayerPhone: (src: number) => bridge.phones.get(src) ?? null,
    // The shell's unload listener forgets the source here too (MICA-382).
    logOutSource: () => {},
    // Speakerphone's bystander scan (MICA-246).
    getAllPlayers: () =>
      Object.fromEntries(
        [...bridge.players].map(([src, citizenid]) => [src, { PlayerData: { citizenid } }])
      ),
    onlineSources: () => [...bridge.players.keys()],
    getPlayerByPhone: (phone: string) => {
      const holder = bridge.held.get(phone);
      if (holder !== undefined) return { source: holder, citizenid: bridge.players.get(holder) };
      for (const [src, p] of bridge.phones) {
        if (p === phone) return { source: src, citizenid: bridge.players.get(src) };
      }
      return null;
    }
  }
}));

/**
 * The number sync (`services/PhoneNumbers.ts`), which `numberOfPhone` awaits for a phone with no
 * row yet. Nothing by default; a case that needs the sync to write a row says so.
 */
const numberSync = vi.hoisted(() => ({
  run: vi.fn(async (_src: number): Promise<unknown> => null)
}));
vi.mock('../services/PhoneNumbers', () => ({
  syncNumber: (src: number) => numberSync.run(src)
}));

import '../services/Phone';
import {
  __callById,
  __resetCalls,
  injectIncomingCall,
  endActiveCallFor,
  endLineCall,
  isInCall,
  placeCall
} from '../services/Phone';
import { __resetRateLimits, allow } from '../lib/rateLimit';
import { registerNumber, releaseResource, type CallVerdict } from '../lib/numberRegistry';
import { __setVoiceBackend } from '../lib/speakerphone';
import { __setDeviceResolvers } from '../lib/deviceIdentity';
import { PlayerFacingError } from '../lib/errors';
import { __resetDeviceEnabledState, recordDeviceEnabled } from '../lib/DeviceEnabledState';
import { installTestPhone, refusePhone, TEST_PHONE_ID } from './phoneStub';
import { __phoneStateSubscribers } from '../lib/deviceItem';

const START = 'mica:server:phone:start';
const ANSWER = 'mica:server:phone:answer';
const END = 'mica:server:phone:end';

beforeEach(() => {
  vi.clearAllMocks();
  __resetRateLimits();
  __resetCalls();
  // What `SetPhoneEnabled` last confiscated (MICA-474): nothing, unless a case says so.
  __resetDeviceEnabledState();
  adminState.isAdmin = true;
  bridge.framework = 'esx';
  numberSync.run.mockImplementation(async () => null);
  dbMock.insert.mockResolvedValue(1);
  dbMock.query.mockResolvedValue([]);
  // `Blocklist.ts`'s `isBlocked` (MICA-64), asked once per call: `null` means nobody is
  // blocked, so every pre-existing test in this file connects exactly as it always did.
  dbMock.scalar.mockResolvedValue(null);
  (globalThis as any).emitNet = vi.fn();
});

const runCommand = async (name: string, src: number, args: string[] = []) => {
  (globalThis as any).source = src;
  const handler = commands.get(name);
  if (!handler) throw new Error(`no command registered for ${name}`);
  handler(src, args);
  await new Promise((resolve) => setTimeout(resolve, 0));
};

const fire = async (event: string, src: number, ...args: unknown[]) => {
  (globalThis as any).source = src;
  const handler = handlers.get(event);
  if (!handler) throw new Error(`no handler for ${event}`);
  handler(...args);
  await new Promise((resolve) => setTimeout(resolve, 0));
};

const createCalls = (): [string, unknown[]][] =>
  dbMock.insert.mock.calls.map((args: unknown[]) => args as [string, unknown[]]);

const emitCalls = () => (globalThis as any).emitNet.mock.calls as [string, number, ...unknown[]][];

const drop = async (src: number) => {
  (globalThis as any).source = src;
  const handler = globalHandlers.get('playerDropped');
  if (!handler) throw new Error('no handler for playerDropped');
  handler();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('Phone call log writes', () => {
  it('logs outgoing (answered) and incoming on a normal answered-then-ended call', async () => {
    await fire(START, 1, '555-0002');
    await fire(ANSWER, 2);
    await fire(END, 2);

    const inserts = createCalls();
    expect(inserts).toHaveLength(2);

    const [callerSql, callerParams] = inserts[0];
    expect(callerSql).toMatch(/mica_phone_call_log/);
    expect(callerParams).toEqual(expect.arrayContaining(['CID_CALLER', 'outgoing', '555-0002']));

    const [, targetParams] = inserts[1];
    expect(targetParams).toEqual(expect.arrayContaining(['CID_TARGET', 'incoming', '555-0001']));
  });

  it('logs outgoing + missed when the target never answers', async () => {
    await fire(START, 1, '555-0002');
    await fire(END, 1); // caller hangs up before pickup

    const inserts = createCalls();
    expect(inserts).toHaveLength(2);
    expect(inserts[0][1]).toEqual(expect.arrayContaining(['CID_CALLER', 'outgoing', 0]));
    expect(inserts[1][1]).toEqual(expect.arrayContaining(['CID_TARGET', 'missed', 0]));
  });

  it('logs outgoing + missed when the target declines (same event as end)', async () => {
    await fire(START, 1, '555-0002');
    await fire(END, 2); // target declines — client sends the same `end` event

    const inserts = createCalls();
    expect(inserts[1][1]).toEqual(expect.arrayContaining(['CID_TARGET', 'missed', 0]));
  });

  it('logs a dropped connection mid-call the same as a normal end', async () => {
    await fire(START, 1, '555-0002');
    await fire(ANSWER, 2);
    await drop(1);

    const inserts = createCalls();
    expect(inserts).toHaveLength(2);
    expect(inserts[0][1]).toEqual(
      expect.arrayContaining(['CID_CALLER', 'outgoing', expect.any(Number)])
    );
    expect(inserts[1][1]).toEqual(
      expect.arrayContaining(['CID_TARGET', 'incoming', expect.any(Number)])
    );
  });
});

describe('playerDropped teardown', () => {
  it('notifies the survivor and cleans up both sides when the caller drops before answer', async () => {
    await fire(START, 1, '555-0002');
    await drop(1);

    // The dropped source is told too (MICA-232): harmless to a gone client, and it keeps
    // teardown one rule — both real parties, always.
    const ended = emitCalls().filter(([event]) => event === 'mica:client:phone:ended');
    expect(ended).toEqual([
      ['mica:client:phone:ended', 1],
      ['mica:client:phone:ended', 2]
    ]);

    const inserts = createCalls();
    expect(inserts[0][1]).toEqual(expect.arrayContaining(['CID_CALLER', 'outgoing', 0]));
    expect(inserts[1][1]).toEqual(expect.arrayContaining(['CID_TARGET', 'missed', 0]));

    // Both maps are fully cleared — the survivor can immediately place a new call.
    (globalThis as any).emitNet.mockClear();
    await fire(START, 2, '555-0003');
    expect(emitCalls().filter(([event]) => event === 'mica:client:phone:incoming')).toHaveLength(1);
  });

  it('notifies the caller and logs missed when the target drops before answering', async () => {
    await fire(START, 1, '555-0002');
    await drop(2);

    const ended = emitCalls().filter(([event]) => event === 'mica:client:phone:ended');
    expect(ended).toEqual([
      ['mica:client:phone:ended', 1],
      ['mica:client:phone:ended', 2]
    ]);

    const inserts = createCalls();
    expect(inserts[1][1]).toEqual(expect.arrayContaining(['CID_TARGET', 'missed', 0]));
  });

  it('does nothing for a source with no active call', async () => {
    await drop(3);

    expect(emitCalls()).toHaveLength(0);
    expect(createCalls()).toHaveLength(0);
  });
});

// `notifyPlayer` fires its own `mica:client:shell:notify` before the handler's own
// `phone:failed`, so every refusal below is asserted by filtering for the one event that
// tells the client to reset, not by the full call list.
const failedTo = (src: number) =>
  emitCalls().filter(([event, dest]) => event === 'mica:client:phone:failed' && dest === src);

describe('start: refusals', () => {
  it('refuses a self-call as Busy and tells the client to reset', async () => {
    await fire(START, 1, '555-0001');

    expect(failedTo(1)).toHaveLength(1);
    expect(createCalls()).toHaveLength(0);
  });

  it('refuses an unknown number as unavailable and tells the client to reset', async () => {
    await fire(START, 1, '555-9999');

    expect(failedTo(1)).toHaveLength(1);
  });

  it('still logs an unreachable number as an outgoing call of zero duration', async () => {
    await fire(START, 1, '555-9999');

    // MICA-95: nothing else writes this row — no `ActiveCall` is created on this path,
    // so `logCallEnd` never runs for it and Recents used to be unchanged after dialling
    // a number nobody was on.
    const inserts = createCalls();
    expect(inserts).toHaveLength(1);
    const [sql, params] = inserts[0];
    expect(sql).toMatch(/mica_phone_call_log/);
    expect(params).toEqual(expect.arrayContaining(['CID_CALLER', 'outgoing', '555-9999', 0]));
  });

  it('logs nothing for a self-call or a busy line — neither call was ever placed', async () => {
    await fire(START, 1, '555-0001');
    expect(createCalls()).toHaveLength(0);

    await fire(START, 1, '555-0002'); // caller now on a call
    (dbMock.insert as any).mockClear();
    await fire(START, 1, '555-0003');
    expect(createCalls()).toHaveLength(0);
  });

  it('refuses when the caller is already on a call', async () => {
    await fire(START, 1, '555-0002');
    (globalThis as any).emitNet.mockClear();

    await fire(START, 1, '555-0003');

    expect(failedTo(1)).toHaveLength(1);
    // The original call is untouched — no second insert, no incoming to 3.
    expect(emitCalls().filter(([event]) => event === 'mica:client:phone:incoming')).toHaveLength(0);
  });

  it('refuses when the target is already on a call', async () => {
    await fire(START, 1, '555-0002');
    (globalThis as any).emitNet.mockClear();

    await fire(START, 3, '555-0002');

    expect(failedTo(3)).toHaveLength(1);
  });

  it('silently drops a malformed number before ever reaching the framework', async () => {
    await fire(START, 1, { not: 'a string' });

    // Distinct from the unknown-number case above: no failed event either, because
    // `phoneNumberFrom` rejects it before the handler tries to resolve anything.
    expect(emitCalls()).toHaveLength(0);
  });
});

/**
 * MICA-64. A blocked call must fail in a way that does not confirm the block — the
 * ticket's own reading — so every assertion here is phrased against "does this look
 * exactly like an unreachable number", not just "does it fail".
 */
describe('start: blocking (MICA-64)', () => {
  it('refuses a call the target has blocked, indistinguishably from an unreachable number', async () => {
    dbMock.scalar.mockResolvedValue(1); // CID_TARGET has blocked 555-0001

    await fire(START, 1, '555-0002');

    expect(failedTo(1)).toHaveLength(1);
    // No `incoming` ever reached the target — the call never rang at all.
    expect(emitCalls().filter(([event]) => event === 'mica:client:phone:incoming')).toHaveLength(0);
  });

  it('logs the same call-log row a genuinely unreachable number would', async () => {
    // Same shape as `still logs an unreachable number as an outgoing call of zero
    // duration` above — a caller comparing their own Recents must not be able to tell a
    // block from a wrong number.
    dbMock.scalar.mockResolvedValue(1);

    await fire(START, 1, '555-0002');

    const inserts = createCalls();
    expect(inserts).toHaveLength(1);
    const [sql, params] = inserts[0];
    expect(sql).toMatch(/mica_phone_call_log/);
    expect(params).toEqual(expect.arrayContaining(['CID_CALLER', 'outgoing', '555-0002', 0]));
  });

  it('asks the blocklist about the target being called, keyed on the caller own number', async () => {
    dbMock.scalar.mockResolvedValue(null);

    await fire(START, 1, '555-0002');

    expect(dbMock.scalar).toHaveBeenCalledWith(expect.any(String), ['CID_TARGET', '555-0001']);
  });

  it('connects normally when nobody has blocked the caller', async () => {
    dbMock.scalar.mockResolvedValue(null);

    await fire(START, 1, '555-0002');

    expect(emitCalls().filter(([event]) => event === 'mica:client:phone:incoming')).toHaveLength(1);
  });
});

describe('start: the emergency number always connects (MICA-64)', () => {
  const EMERGENCY_SRC = 9;

  beforeEach(() => {
    bridge.players.set(EMERGENCY_SRC, 'CID_DISPATCH');
    bridge.phones.set(EMERGENCY_SRC, '911');
  });

  afterEach(() => {
    bridge.players.delete(EMERGENCY_SRC);
    bridge.phones.delete(EMERGENCY_SRC);
  });

  it('connects even though the target has blocked the caller', async () => {
    dbMock.scalar.mockResolvedValue(1); // would refuse any other number

    await fire(START, 1, '911');

    expect(emitCalls().filter(([event]) => event === 'mica:client:phone:incoming')).toHaveLength(1);
    expect(failedTo(1)).toHaveLength(0);
  });

  it('never asks the blocklist at all for the emergency number', async () => {
    dbMock.scalar.mockResolvedValue(1);

    await fire(START, 1, '911');

    expect(dbMock.scalar).not.toHaveBeenCalled();
  });

  it('honours an operator-configured emergency number rather than only 911', async () => {
    const previous = (globalThis as any).GetConvar;
    (globalThis as any).GetConvar = (name: string, fallback: string) =>
      name === 'mica_emergency_number' ? '112' : fallback;
    bridge.phones.set(EMERGENCY_SRC, '112');
    dbMock.scalar.mockResolvedValue(1);

    await fire(START, 1, '112');

    (globalThis as any).GetConvar = previous;
    expect(emitCalls().filter(([event]) => event === 'mica:client:phone:incoming')).toHaveLength(1);
  });

  it('still checks the blocklist for 911 once the convar points somewhere else', async () => {
    const previous = (globalThis as any).GetConvar;
    (globalThis as any).GetConvar = (name: string, fallback: string) =>
      name === 'mica_emergency_number' ? '112' : fallback;
    dbMock.scalar.mockResolvedValue(1); // blocked

    await fire(START, 1, '911');

    (globalThis as any).GetConvar = previous;
    // 911 is an ordinary number again once it is not the configured emergency line, so
    // the block that was ignored above now applies.
    expect(failedTo(1)).toHaveLength(1);
  });
});

describe('answer / end guards', () => {
  it('answering with no active call does nothing', async () => {
    await fire(ANSWER, 3);

    expect(emitCalls()).toHaveLength(0);
  });

  it('a source that is not the call target answering does nothing', async () => {
    await fire(START, 1, '555-0002');
    (globalThis as any).emitNet.mockClear();

    // The caller "answers" their own outgoing call — not the target.
    await fire(ANSWER, 1);

    expect(emitCalls()).toHaveLength(0);
  });

  it('ending with no active call does nothing', async () => {
    await fire(END, 3);

    expect(emitCalls()).toHaveLength(0);
    expect(createCalls()).toHaveLength(0);
  });
});

describe('rate limiting and payload guards on the raw onNet handlers', () => {
  it('start does nothing once the caller has exhausted the window', async () => {
    for (let i = 0; i < 61; i++) allow(1, 'phone', 'start');

    await fire(START, 1, '555-0002');

    expect(emitCalls()).toHaveLength(0);
    expect(createCalls()).toHaveLength(0);
  });

  it('answer does nothing once the caller has exhausted the window', async () => {
    await fire(START, 1, '555-0002');
    for (let i = 0; i < 61; i++) allow(2, 'phone', 'answer');
    (globalThis as any).emitNet.mockClear();

    await fire(ANSWER, 2);

    expect(emitCalls()).toHaveLength(0);
  });

  it('end does nothing once the caller has exhausted the window', async () => {
    await fire(START, 1, '555-0002');
    for (let i = 0; i < 61; i++) allow(1, 'phone', 'end');
    (globalThis as any).emitNet.mockClear();

    await fire(END, 1);

    expect(emitCalls()).toHaveLength(0);
    expect(createCalls()).toHaveLength(0);
  });
});

describe('injectIncomingCall / endActiveCallFor — micacall support', () => {
  it('rings the target with the given caller phone', async () => {
    const callId = injectIncomingCall(2, '555-9999');

    expect(callId).not.toBeNull();
    expect(emitCalls()).toEqual([['mica:client:phone:incoming', 2, { from: '555-9999', callId }]]);
  });

  it('refuses to inject onto a target already on a call', async () => {
    await fire(START, 1, '555-0002'); // 2 is now busy
    (globalThis as any).emitNet.mockClear();

    const callId = injectIncomingCall(2, '555-9999');

    expect(callId).toBe('busy');
    expect(emitCalls()).toHaveLength(0);
  });

  it('the target can answer an injected call through the real answer handler', async () => {
    const callId = injectIncomingCall(2, '555-9999');
    (globalThis as any).emitNet.mockClear();

    await fire(ANSWER, 2);

    // Only the real party. `emitNet(event, -1)` is a broadcast in FiveM, so an `accepted`
    // addressed to the fake caller used to put every connected client into the voice call
    // (MICA-277). Exact equality, not `arrayContaining`: the whole point is what is absent.
    // `speaker: false` because this suite runs with no pma-voice (MICA-246).
    expect(emitCalls()).toEqual([['mica:client:phone:accepted', 2, { callId, speaker: false }]]);
  });

  /**
   * MICA-277. `micacall`'s caller is `-1`, and in FiveM `emitNet(event, -1)` reaches
   * **every** client. When the target ended an injected call themselves, `endActiveCall`
   * notified "the other side" — the console — and `client/services/Call.ts` acts on
   * `phone:ended` unconditionally, so one admin test call knocked the whole server out of
   * their calls. Nothing in the suite distinguished "emitted to one player" from "emitted
   * to everyone" before this: every assertion filtered for the event it wanted.
   */
  it('never emits to a source nobody is connected on, however the injected call ends', async () => {
    injectIncomingCall(2, '555-9999');
    await fire(ANSWER, 2);
    (globalThis as any).emitNet.mockClear();

    // The target hangs up through the real handler; the other side is the console's sentinel.
    await fire(END, 2);

    const toNobody = emitCalls().filter(([, src]) => !Number.isInteger(src) || src <= 0);
    expect(toNobody).toEqual([]);
    // The target is told, as whoever ends a call always is (MICA-232) — and only the target.
    expect(endedCalls()).toEqual([['mica:client:phone:ended', 2]]);
  });

  it('notifies only the real party and logs on their side alone', async () => {
    injectIncomingCall(2, '555-9999');
    (globalThis as any).emitNet.mockClear();

    const ended = endActiveCallFor(2);

    expect(ended).toBe(true);
    expect(emitCalls()).toEqual([['mica:client:phone:ended', 2]]);

    // The log row is written after the phone it belongs to is resolved (MICA-282), so let
    // that settle before reading the inserts.
    await new Promise((resolve) => setTimeout(resolve, 0));
    // No caller-side row — there is no real citizenid behind the synthetic source.
    const inserts = createCalls();
    expect(inserts).toHaveLength(1);
    expect(inserts[0][1]).toEqual(expect.arrayContaining(['CID_TARGET', 'missed', 0]));
  });

  it('is a no-op for a target with no active call', () => {
    expect(endActiveCallFor(3)).toBe(false);
  });
});

// `respondCall` notifies the caller of the outcome via `shell:notify`, same as
// `notifyPlayer` elsewhere in this file — every assertion below filters for the one
// event that matters rather than the full emit list.
const incomingCalls = () => emitCalls().filter(([event]) => event === 'mica:client:phone:incoming');
const endedCalls = () => emitCalls().filter(([event]) => event === 'mica:client:phone:ended');

describe('micacall command', () => {
  it('refuses a non-admin', async () => {
    adminState.isAdmin = false;

    await runCommand('micacall', 1);

    expect(incomingCalls()).toHaveLength(0);
  });

  it('refuses the console — there is no player source to ring', async () => {
    await runCommand('micacall', 0);

    expect(emitCalls()).toHaveLength(0);
  });

  it('rings the caller with a default number when no argument is given', async () => {
    await runCommand('micacall', 1);

    const incoming = emitCalls().find(([event]) => event === 'mica:client:phone:incoming');
    expect(incoming?.[2]).toEqual(expect.objectContaining({ from: '5550100' }));
  });

  it('rings from a seeded character by first name', async () => {
    await runCommand('micacall', 1, ['Marla']);

    const incoming = emitCalls().find(([event]) => event === 'mica:client:phone:incoming');
    expect(incoming?.[2]).toEqual(expect.objectContaining({ from: '5550101' }));
  });

  it('rings from an arbitrary literal number', async () => {
    await runCommand('micacall', 1, ['5559999']);

    const incoming = emitCalls().find(([event]) => event === 'mica:client:phone:incoming');
    expect(incoming?.[2]).toEqual(expect.objectContaining({ from: '5559999' }));
  });

  it('refuses to ring someone already on a call', async () => {
    await runCommand('micacall', 1);
    (globalThis as any).emitNet.mockClear();

    await runCommand('micacall', 1);

    expect(incomingCalls()).toHaveLength(0);
  });

  it("end tears down the caller's own active call", async () => {
    await runCommand('micacall', 1);
    (globalThis as any).emitNet.mockClear();

    await runCommand('micacall', 1, ['end']);

    expect(endedCalls()).toEqual([['mica:client:phone:ended', 1]]);
  });

  it('end on a caller with no active call does not throw or emit', async () => {
    await runCommand('micacall', 1, ['end']);

    expect(endedCalls()).toHaveLength(0);
  });
});

/**
 * MICA-226. A number no character holds now falls back to `numberRegistry` before it is
 * declared unreachable. The registry itself is exercised in `numberRegistry.test.ts`; what
 * is under test here is only the wiring — which of the two lookups wins, whether the
 * blocklist is still consulted, and that a line call tears down like any other.
 */
describe('start: registered lines (MICA-226)', () => {
  const LINE = '5559999';
  const LINE_HOLDER_SRC = 4;

  // `releaseResource`, not `__resetRegistry()`: the latter also resets `onLineReleased` to
  // a noop, silently unhooking the handler `Phone.ts` installs at import — after which the
  // release test below fails for a reason that looks nothing like its cause.
  afterEach(() => {
    releaseResource('taxi');
    bridge.players.delete(LINE_HOLDER_SRC);
    bridge.phones.delete(LINE_HOLDER_SRC);
  });

  it('rings the line handler when no character holds the number', async () => {
    const onCall = vi.fn(() => ({ action: 'accept' }) as const);
    registerNumber(LINE, { onCall }, 'taxi');

    await fire(START, 1, LINE);

    expect(onCall).toHaveBeenCalledWith(expect.objectContaining({ from: '555-0001', source: 1 }));
    expect(emitCalls()).toEqual(
      expect.arrayContaining([
        // A line's far end has no voice, so its call is never offered a speaker (MICA-246).
        ['mica:client:phone:accepted', 1, { callId: expect.any(Number), speaker: false }]
      ])
    );
  });

  it('lets a character who holds the number win over the line that registered it', async () => {
    const onCall = vi.fn(() => ({ action: 'accept' }) as const);
    registerNumber(LINE, { onCall }, 'taxi');
    // The framework can hand this number to a character after registration, so the
    // per-call ordering rather than the registration check is what has to hold.
    bridge.players.set(LINE_HOLDER_SRC, 'CID_LINE');
    bridge.phones.set(LINE_HOLDER_SRC, LINE);

    await fire(START, 1, LINE);

    expect(onCall).not.toHaveBeenCalled();
    expect(emitCalls()).toEqual(
      expect.arrayContaining([
        [
          'mica:client:phone:incoming',
          LINE_HOLDER_SRC,
          { from: '555-0001', callId: expect.any(Number) }
        ]
      ])
    );
  });

  it('gives two callers of one line a call each rather than refusing the second', async () => {
    registerNumber(LINE, { onCall: () => ({ action: 'accept' }) as const }, 'taxi');

    await placeCall(1, LINE);
    await placeCall(3, LINE);

    const accepted = emitCalls().filter(([event]) => event === 'mica:client:phone:accepted');
    expect(accepted.map(([, dest]) => dest)).toEqual([1, 3]);
    const ids = accepted.map(([, , payload]) => (payload as { callId: number }).callId);
    expect(new Set(ids).size).toBe(2);
    expect(failedTo(3)).toHaveLength(0);
  });

  it('fails a rejecting line exactly like an unreachable number', async () => {
    registerNumber(LINE, { onCall: () => ({ action: 'reject' }) as const }, 'taxi');

    await fire(START, 1, LINE);

    // Same three things `still logs an unreachable number` asserts: the reset event, one
    // zero-duration outgoing row, and nothing else.
    expect(failedTo(1)).toHaveLength(1);
    const inserts = createCalls();
    expect(inserts).toHaveLength(1);
    expect(inserts[0][1]).toEqual(expect.arrayContaining(['CID_CALLER', 'outgoing', LINE, 0]));
  });

  it('forwards to the real player path when the handler names a source', async () => {
    registerNumber(LINE, { onCall: () => ({ action: 'forward', source: 2 }) as const }, 'taxi');

    await fire(START, 1, LINE);

    // Re-dialled by 2's own number, so this is an ordinary player-to-player call from here
    // on — the target's client rings, rather than the caller being told the call connected.
    expect(emitCalls()).toEqual(
      expect.arrayContaining([
        ['mica:client:phone:incoming', 2, { from: '555-0001', callId: expect.any(Number) }]
      ])
    );
  });

  it('fails a forward to a source nobody is connected on', async () => {
    registerNumber(LINE, { onCall: () => ({ action: 'forward', source: 99 }) as const }, 'taxi');

    await fire(START, 1, LINE);

    expect(failedTo(1)).toHaveLength(1);
    expect(emitCalls().filter(([event]) => event === 'mica:client:phone:accepted')).toHaveLength(0);
  });

  it('fails a forward to a connected player who has no phone number', async () => {
    // Not the same case as the one above, and the one a `getPlayer` check alone misses: this
    // source *is* connected, so the player lookup passes, and `getPlayerPhone` still answers
    // null — `FrameworkPlayer.phone` is nullable and core ESX has nowhere to keep a number.
    // The re-dial then has nothing to dial, and `placeCall` refuses a bad number silently, so
    // without checking what it returned the caller would be told nothing at all.
    bridge.players.set(LINE_HOLDER_SRC, 'CID_LINE');
    registerNumber(
      LINE,
      { onCall: () => ({ action: 'forward', source: LINE_HOLDER_SRC }) as const },
      'taxi'
    );

    await fire(START, 1, LINE);

    // The same observable result an unreachable number produces: the reset event, and one
    // zero-duration outgoing row so the caller's own Recents shows the attempt.
    expect(failedTo(1)).toHaveLength(1);
    expect(emitCalls().filter(([event]) => event === 'mica:client:phone:accepted')).toHaveLength(0);
    const inserts = createCalls();
    expect(inserts).toHaveLength(1);
    expect(inserts[0][1]).toEqual(expect.arrayContaining(['CID_CALLER', 'outgoing', LINE, 0]));
  });

  it('still pays for the blocklist lookup on a line, so the timing is flat', async () => {
    const onCall = vi.fn(() => ({ action: 'accept' }) as const);
    registerNumber(LINE, { onCall }, 'taxi');

    await fire(START, 1, LINE);

    // Asserted on the citizenid deliberately: the question is whether the *target* blocked
    // the caller, and a line blocks nobody, so this asks about `''`. The query is the MICA-64
    // timing channel being held shut, not a block.
    expect(dbMock.scalar).toHaveBeenCalledWith(expect.any(String), ['', '555-0001']);
    expect(onCall).toHaveBeenCalled();
    expect(failedTo(1)).toHaveLength(0);
  });

  it.each([true, false])(
    'rings a line (blockable: %s) whatever the blocklist answers (MICA-278)',
    async (blockable) => {
      // `blockable` is about the line's texts reaching a player who blocked it; a call *to*
      // a line is the caller's own choice and nothing on a blocklist refuses it.
      dbMock.scalar.mockResolvedValue(1);
      const onCall = vi.fn(() => ({ action: 'accept' }) as const);
      registerNumber(LINE, { onCall, blockable }, 'taxi');

      await fire(START, 1, LINE);

      expect(dbMock.scalar).toHaveBeenCalledTimes(1);
      expect(onCall).toHaveBeenCalled();
      expect(failedTo(1)).toHaveLength(0);
    }
  );

  it('leaves a player-to-player call on the same number alone when the line is released', async () => {
    registerNumber(LINE, { onCall: () => ({ action: 'accept' }) as const }, 'taxi');
    // The framework can hand a registered number to a real character at any time, and then
    // the dialled number on an ordinary call matches the released line's.
    bridge.players.set(LINE_HOLDER_SRC, 'CID_LINE');
    bridge.phones.set(LINE_HOLDER_SRC, LINE);
    await fire(START, 1, LINE);
    (globalThis as any).emitNet.mockClear();

    releaseResource('taxi');

    expect(endedCalls()).toHaveLength(0);
  });

  it('ends a live call on a line whose owning resource goes away', async () => {
    registerNumber(LINE, { onCall: () => ({ action: 'accept' }) as const }, 'taxi');
    await fire(START, 1, LINE);
    (globalThis as any).emitNet.mockClear();

    releaseResource('taxi');

    // Without this the caller's phone stays on a call whose far end is a dead function ref.
    expect(endedCalls()).toEqual(expect.arrayContaining([['mica:client:phone:ended', 1]]));
  });

  /**
   * `askLine` waits on a handler owned by another resource, so the caller is mid-setup for
   * as long as that resource decides to take. Both cases below drive that window directly by
   * holding the verdict open, which is the only way to reach the state at all.
   */
  const pendingLine = () => {
    let answer!: (verdict: CallVerdict) => void;
    const onCall = vi.fn(() => new Promise<CallVerdict>((resolve) => (answer = resolve)));
    registerNumber(LINE, { onCall }, 'taxi');
    return { onCall, answer: (verdict: CallVerdict) => answer(verdict) };
  };

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('refuses a second call placed while the line handler is still thinking', async () => {
    const line = pendingLine();
    const first = placeCall(1, LINE);
    await settle();

    await fire(START, 1, '555-0002');

    // Refused as busy on the strength of the reservation alone — no `ActiveCall` exists yet.
    expect(failedTo(1)).toHaveLength(1);
    expect(emitCalls().filter(([event]) => event === 'mica:client:phone:incoming')).toHaveLength(0);

    line.answer({ action: 'accept' });
    await first;

    // And the first call is still the one that connects, rather than having been overwritten.
    expect(emitCalls().filter(([event]) => event === 'mica:client:phone:accepted')).toHaveLength(1);
  });

  it('does not connect a caller who hung up while the line handler was thinking', async () => {
    const line = pendingLine();
    const pending = placeCall(1, LINE);
    await settle();

    await fire(END, 1);
    line.answer({ action: 'accept' });
    await pending;

    expect(emitCalls().filter(([event]) => event === 'mica:client:phone:accepted')).toHaveLength(0);

    // The reservation was released rather than stranded, so the caller can dial again.
    await fire(START, 1, '555-0002');
    expect(emitCalls().filter(([event]) => event === 'mica:client:phone:incoming')).toHaveLength(1);
  });

  it('does not connect a caller whose line was released while the handler was thinking', async () => {
    const line = pendingLine();
    const pending = placeCall(1, LINE);
    await settle();

    // The owning resource stops mid-handler. `onLineReleased`'s sweep cannot help here — no
    // `ActiveCall` exists yet — so accepting after it would strand the caller on a call whose
    // far end is already gone, with only their own hangup to end it.
    releaseResource('taxi');
    line.answer({ action: 'accept' });
    await pending;

    expect(emitCalls().filter(([event]) => event === 'mica:client:phone:accepted')).toHaveLength(0);
    expect(failedTo(1)).toHaveLength(1);

    // And the reservation went back, rather than leaving the caller permanently busy.
    await fire(START, 1, '555-0002');
    expect(emitCalls().filter(([event]) => event === 'mica:client:phone:incoming')).toHaveLength(1);
  });
});

/**
 * MICA-276. `placeCall`'s answer names what happened to the call, so `CreateCall` can refuse
 * what the player's own phone already refused. Every refusal the caller was toasted about
 * has a word; the two silent early returns keep theirs.
 */
describe('placeCall: what it reports', () => {
  const LINE = '5559999';
  afterEach(() => releaseResource('taxi'));

  it('reports placed for a call that rings a player', async () => {
    await expect(placeCall(1, '555-0002')).resolves.toBe('placed');
  });

  it('reports placed for a call a line accepted', async () => {
    registerNumber(LINE, { onCall: () => ({ action: 'accept' }) as const }, 'taxi');
    await expect(placeCall(1, LINE)).resolves.toBe('placed');
  });

  it('reports unreachable for a number nobody holds', async () => {
    await expect(placeCall(1, '555-0000')).resolves.toBe('unreachable');
  });

  it('reports unreachable for a line that rejected, with no word of its own', async () => {
    registerNumber(LINE, { onCall: () => ({ action: 'reject' }) as const }, 'taxi');
    await expect(placeCall(1, LINE)).resolves.toBe('unreachable');
  });

  it('reports a blocked caller as unreachable, after the same blocklist lookup (MICA-64)', async () => {
    dbMock.scalar.mockResolvedValue(1);
    await expect(placeCall(1, '555-0002')).resolves.toBe('unreachable');

    // The return value must not be a new tell: an unreachable number pays for the same
    // query, so neither the word nor the wait separates the two.
    dbMock.scalar.mockClear();
    dbMock.scalar.mockResolvedValue(null);
    await expect(placeCall(1, '555-0000')).resolves.toBe('unreachable');
    expect(dbMock.scalar).toHaveBeenCalledTimes(1);
  });

  it('reports busy for a self-call', async () => {
    await expect(placeCall(1, '555-0001')).resolves.toBe('busy');
  });

  it('reports busy for a target already on a call', async () => {
    await fire(START, 1, '555-0002');
    await expect(placeCall(3, '555-0002')).resolves.toBe('busy');
  });

  it('reports busy for a caller already on a call, on the line path too', async () => {
    registerNumber(LINE, { onCall: () => ({ action: 'accept' }) as const }, 'taxi');
    await fire(START, 1, '555-0002');
    await expect(placeCall(1, LINE)).resolves.toBe('busy');
  });

  it('reports unreachable for a forward to a source nobody is connected on', async () => {
    registerNumber(LINE, { onCall: () => ({ action: 'forward', source: 99 }) as const }, 'taxi');
    await expect(placeCall(1, LINE)).resolves.toBe('unreachable');
  });

  it("passes a forwarded call's own answer through", async () => {
    registerNumber(LINE, { onCall: () => ({ action: 'forward', source: 2 }) as const }, 'taxi');
    await expect(placeCall(1, LINE)).resolves.toBe('placed');
  });

  it('keeps the silent early returns', async () => {
    await expect(placeCall(1, 42)).resolves.toBe('invalid_target');
    await expect(placeCall(99, '555-0002')).resolves.toBe('caller_has_no_phone');
  });
});

// micaOS does not register 911 as a line of its own — see the docblock above
// `currentEmergencyNumber` in `Phone.ts` for why. These cover the ruling that came out of
// that decision: the exemption lives entirely in `placeCall`'s direct comparison, so it holds
// whether nobody is on the number, a script line is (MICA-226's original ask), or a real
// dispatcher is (the case the ruling turned on).
describe('start: the emergency number is exempt without needing a line (MICA-226)', () => {
  const EMERGENCY_SRC = 9;

  afterEach(() => {
    releaseResource('taxi');
    bridge.players.delete(EMERGENCY_SRC);
    bridge.phones.delete(EMERGENCY_SRC);
  });

  it('never asks the blocklist about the emergency number, even when nobody holds it', async () => {
    dbMock.scalar.mockResolvedValue(1); // would refuse any other number

    await fire(START, 1, '911');

    expect(dbMock.scalar).not.toHaveBeenCalled();
  });

  it('still asks the blocklist about an ordinary registered line', async () => {
    // Only the emergency number skips the query. A line pays for it like any other number
    // (the timing half of MICA-64) — it is never refused by it (MICA-278).
    registerNumber('5559999', { onCall: () => ({ action: 'accept' }) as const }, 'taxi');

    await fire(START, 1, '5559999');

    expect(dbMock.scalar).toHaveBeenCalledTimes(1);
  });

  it('still exempts the emergency number when a real dispatcher holds it', async () => {
    bridge.players.set(EMERGENCY_SRC, 'CID_DISPATCH');
    bridge.phones.set(EMERGENCY_SRC, '911');
    dbMock.scalar.mockResolvedValue(1);

    await fire(START, 1, '911');

    expect(dbMock.scalar).not.toHaveBeenCalled();
  });

  it('exempts a line on the emergency number forwarding to a dispatcher who blocked the caller (MICA-474)', async () => {
    dbMock.scalar.mockResolvedValue(1); // 2 has blocked the caller
    registerNumber('911', { onCall: () => ({ action: 'forward', source: 2 }) as const }, 'taxi');

    await expect(placeCall(1, '911')).resolves.toBe('placed');

    expect(incomingCalls().map(([, dest]) => dest)).toEqual([2]);
    expect(dbMock.scalar).not.toHaveBeenCalled();

    // The twin: the same forward from an ordinary line is refused by 2's block.
    await fire(END, 1);
    (globalThis as any).emitNet.mockClear();
    registerNumber(
      '5559999',
      { onCall: () => ({ action: 'forward', source: 2 }) as const },
      'taxi'
    );

    await expect(placeCall(1, '5559999')).resolves.toBe('unreachable');
    expect(incomingCalls()).toEqual([]);
  });
});

/**
 * MICA-232. `endActiveCall` used to skip whichever side ended the call, on the theory that it
 * already knew. It does not always: a dying battery sends `phone:end` from
 * `client/services/Battery.ts` with the call UI and the voice channel still up, and an answer
 * racing a hang-up can leave the ender's client believing it connected. Both real parties are
 * told now, every time; the client's `ended` handler is idempotent.
 */
describe('the side that ends a call is told it ended', () => {
  it('on a hang-up through phone:end, by the caller', async () => {
    await fire(START, 1, '555-0002');
    await fire(ANSWER, 2);
    (globalThis as any).emitNet.mockClear();

    await fire(END, 1);

    expect(endedCalls()).toEqual([
      ['mica:client:phone:ended', 1],
      ['mica:client:phone:ended', 2]
    ]);
  });

  it('on a battery-drain end, which reaches the server as phone:end from a live call', async () => {
    // The client's drain path has no event of its own; it is `phone:end` from the target
    // whose phone just died, mid-call, before its own UI has torn anything down.
    await fire(START, 1, '555-0002');
    await fire(ANSWER, 2);
    (globalThis as any).emitNet.mockClear();

    await fire(END, 2);

    expect(endedCalls()).toContainEqual(['mica:client:phone:ended', 2]);
    expect(endedCalls()).toContainEqual(['mica:client:phone:ended', 1]);
  });

  it('when the ender hangs up while a call is still ringing (the answer race)', async () => {
    await fire(START, 1, '555-0002');
    (globalThis as any).emitNet.mockClear();

    await fire(END, 1);
    // The target's answer lands after the call is gone and connects nothing.
    await fire(ANSWER, 2);

    expect(endedCalls()).toEqual([
      ['mica:client:phone:ended', 1],
      ['mica:client:phone:ended', 2]
    ]);
    expect(emitCalls().filter(([event]) => event === 'mica:client:phone:accepted')).toEqual([]);
  });

  it('on playerDropped, where the dropped source is emitted to as well', async () => {
    await fire(START, 1, '555-0002');
    await fire(ANSWER, 2);
    (globalThis as any).emitNet.mockClear();

    await drop(2);

    expect(endedCalls()).toEqual([
      ['mica:client:phone:ended', 1],
      ['mica:client:phone:ended', 2]
    ]);
  });
});

/**
 * MICA-278. A line that accepted a call can hang it up, and only the resource that owns the
 * line can. Keyed by the `callId` the handler was given.
 */
describe('endLineCall: a line hangs up', () => {
  const LINE = '5559999';
  afterEach(() => {
    releaseResource('taxi');
    releaseResource('mechanic');
  });

  const acceptedCallId = (src: number): number => {
    const accepted = emitCalls().find(
      ([event, dest]) => event === 'mica:client:phone:accepted' && dest === src
    );
    if (!accepted) throw new Error(`no accepted call for ${src}`);
    return (accepted[2] as { callId: number }).callId;
  };

  it('ends the call for its owner, tells the caller, and logs it as answered', async () => {
    const onCall = vi.fn(() => ({ action: 'accept' }) as const);
    registerNumber(LINE, { onCall }, 'taxi');
    await placeCall(1, LINE);
    const callId = acceptedCallId(1);
    expect(onCall).toHaveBeenCalledWith(expect.objectContaining({ callId }));

    expect(endLineCall(callId, 'taxi')).toBe('ended');

    expect(endedCalls()).toEqual([['mica:client:phone:ended', 1]]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The caller's outgoing row; the line has no citizenid and gets none.
    const inserts = createCalls();
    expect(inserts).toHaveLength(1);
    expect(inserts[0][1]).toEqual(expect.arrayContaining(['CID_CALLER', 'outgoing', LINE]));

    // The caller is free again, and the id is spent.
    await fire(START, 1, '555-0002');
    expect(emitCalls().filter(([event]) => event === 'mica:client:phone:incoming')).toHaveLength(1);
    expect(endLineCall(callId, 'taxi')).toBe('no_such_call');
  });

  it('refuses a resource that does not own the line, and leaves the call up', async () => {
    registerNumber(LINE, { onCall: () => ({ action: 'accept' }) as const }, 'taxi');
    registerNumber('5558888', { onCall: () => ({ action: 'accept' }) as const }, 'mechanic');
    await placeCall(1, LINE);
    const callId = acceptedCallId(1);

    expect(endLineCall(callId, 'mechanic')).toBe('not_owner');

    expect(endedCalls()).toHaveLength(0);
    // Still on the call: a second dial from the same caller is refused as busy.
    await expect(placeCall(1, '555-0002')).resolves.toBe('busy');
  });

  it('refuses a player-to-player call, whoever asks', async () => {
    await placeCall(1, '555-0002');
    const callId = (
      emitCalls().find(([event]) => event === 'mica:client:phone:incoming')![2] as {
        callId: number;
      }
    ).callId;

    expect(endLineCall(callId, 'taxi')).toBe('no_such_call');
    expect(endedCalls()).toHaveLength(0);
  });

  it('refuses a call the line forwarded — that is a call between two players', async () => {
    registerNumber(LINE, { onCall: () => ({ action: 'forward', source: 2 }) as const }, 'taxi');
    await placeCall(1, LINE);
    const incoming = emitCalls().find(([event]) => event === 'mica:client:phone:incoming')!;
    const callId = (incoming[2] as { callId: number }).callId;

    expect(endLineCall(callId, 'taxi')).toBe('no_such_call');
    expect(endedCalls()).toHaveLength(0);
  });

  it('refuses an id that is not an integer or names no call', () => {
    expect(endLineCall('123456', 'taxi')).toBe('no_such_call');
    expect(endLineCall(1.5, 'taxi')).toBe('no_such_call');
    expect(endLineCall(123456, 'taxi')).toBe('no_such_call');
  });
});

/**
 * MICA-246. The wiring between the call state machine and `../lib/speakerphone.ts`: who may
 * switch a speaker on, what the phones are told, and that ending the call lets go of every
 * bystander. The scan itself — range, cap, exclusions — is `speakerphone.test.ts`.
 */
describe('speakerphone', () => {
  const SPEAKER = 'mica:server:phone:speaker';
  const channels = new Map<number, number>();
  const coords: Record<string, [number, number, number]> = {};
  let ready = true;
  const setCall = vi.fn((src: number, channel: number) => {
    if (channel === 0) channels.delete(src);
    else channels.set(src, channel);
  });

  beforeEach(() => {
    channels.clear();
    setCall.mockClear();
    ready = true;
    __setVoiceBackend({
      ready: () => ready,
      setCall,
      channelOf: (src) => channels.get(src) ?? 0,
      clearChannel: (src) => channels.delete(src)
    });
    for (const key of Object.keys(coords)) delete coords[key];
    coords['1'] = [0, 0, 0];
    coords['2'] = [500, 0, 0];
    coords['3'] = [1, 1, 0];
    (globalThis as any).GetPlayerPed = (src: string) => (coords[src] ? `ped-${src}` : 0);
    (globalThis as any).DoesEntityExist = (ped: string) => Boolean(coords[String(ped).slice(4)]);
    (globalThis as any).GetEntityCoords = (ped: string) => coords[String(ped).slice(4)];
  });

  afterEach(() => {
    __setVoiceBackend();
    delete (globalThis as any).GetPlayerPed;
    delete (globalThis as any).DoesEntityExist;
    delete (globalThis as any).GetEntityCoords;
  });

  const speaker = async (src: number, enabled: unknown) => {
    (globalThis as any).source = src;
    const handler = handlers.get(SPEAKER);
    if (!handler) throw new Error(`no handler for ${SPEAKER}`);
    await handler(7, { enabled });
    return emitCalls()
      .filter(([event, dest]) => event === 'mica:client:phone:speaker' && dest === src)
      .at(-1)?.[3];
  };

  const connect = async () => {
    await fire(START, 1, '555-0002');
    await fire(ANSWER, 2);
    const accepted = emitCalls().find(([event]) => event === 'mica:client:phone:accepted')!;
    return accepted[2] as { callId: number; speaker: boolean };
  };

  const listenPushes = (src: number) =>
    emitCalls()
      .filter(([event, dest]) => event === 'mica:client:phone:speakerListen' && dest === src)
      .map(([, , payload]) => payload);

  it('offers the speaker to both parties when the voice setup can carry one', async () => {
    await connect();
    const accepted = emitCalls().filter(([event]) => event === 'mica:client:phone:accepted');
    expect(accepted.map(([, dest, payload]) => [dest, (payload as any).speaker])).toEqual([
      [1, true],
      [2, true]
    ]);
  });

  it('hides it when the voice setup cannot -- and refuses the request anyway', async () => {
    ready = false;
    const { speaker: offered } = await connect();

    expect(offered).toBe(false);
    expect(await speaker(1, true)).toEqual({ ok: false, enabled: false });
    expect(setCall).not.toHaveBeenCalled();
  });

  it('puts a bystander in the call channel, and tells them only how loud', async () => {
    const { callId } = await connect();

    expect(await speaker(1, true)).toEqual({ ok: true, enabled: true });
    expect(setCall).toHaveBeenCalledWith(3, callId);
    expect(listenPushes(3)).toEqual([{ listening: true, volume: 30 }]);
  });

  it('refuses a ringing call -- nothing is connected to hear', async () => {
    await fire(START, 1, '555-0002');

    expect(await speaker(1, true)).toEqual({ ok: false, enabled: false });
    expect(setCall).not.toHaveBeenCalled();
  });

  it('refuses a player who is not a party to any call', async () => {
    await connect();
    // The parties' own placement goes through this backend too (MICA-341); what is asserted
    // is that the speaker request moved nobody.
    setCall.mockClear();

    expect(await speaker(3, true)).toEqual({ ok: false, enabled: false });
    expect(setCall).not.toHaveBeenCalled();
  });

  it('refuses a payload that is not a boolean, before any of it runs', async () => {
    await connect();
    setCall.mockClear();
    const reply = await speaker(1, 'yes');

    expect(reply).toEqual(expect.objectContaining({ error: expect.any(String) }));
    expect(setCall).not.toHaveBeenCalled();
  });

  /**
   * MICA-336: a multichar switch keeps the source and fires no `playerDropped`, so the call
   * the previous character was on stayed live in the next one's pma-voice channel. Driven
   * through `lib/shell.ts`'s real local player-loaded listener, with the bridge already
   * answering the new character, as qbx's login does.
   */
  describe('another character loading on the source (MICA-336)', () => {
    /** A load of `citizenid` on `src`, over whoever the shell last dispatched there. */
    const loadCharacter = async (src: number, citizenid: string) => {
      bridge.players.set(src, citizenid);
      const handler = globalHandlers.get('QBCore:Server:PlayerLoaded');
      if (!handler) throw new Error('no handler for QBCore:Server:PlayerLoaded');
      handler({ PlayerData: { source: src } });
      await new Promise((resolve) => setTimeout(resolve, 0));
    };

    let error: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      // Other subscribers reach a bridge this suite does not stub, and the registry logs that.
      error = vi.spyOn(console, 'error').mockImplementation(() => {});
      // Each character on the source as the shell saw it load, so a later load can be told a
      // switch from the same one announced again. Then nothing this did is left to assert on.
      const handler = globalHandlers.get('QBCore:Server:PlayerLoaded')!;
      for (const src of [1, 2, 3]) handler({ PlayerData: { source: src } });
      (globalThis as any).emitNet.mockClear();
      dbMock.insert.mockClear();
    });
    afterEach(() => {
      bridge.players.set(1, 'CID_CALLER');
      bridge.players.set(2, 'CID_TARGET');
      bridge.players.set(3, 'CID_THIRD');
      error.mockRestore();
    });

    const forgetterErrors = () =>
      error.mock.calls.filter(([line]: unknown[]) => String(line).includes('forgetter'));

    it('ends the call, out of the channel, filing the row under who was on it', async () => {
      const { callId } = await connect();
      expect(channels.get(2)).toBe(callId);

      await loadCharacter(2, 'CID_NEW');

      expect(forgetterErrors()).toEqual([]);
      expect(isInCall(1)).toBe(false);
      expect(isInCall(2)).toBe(false);
      expect(channels.has(1)).toBe(false);
      expect(channels.has(2)).toBe(false);
      const ended = emitCalls().filter(([event]) => event === 'mica:client:phone:ended');
      expect(ended.map(([, dest]) => dest).sort()).toEqual([1, 2]);

      // Both rows, and the switching side's under the character who took the call — never
      // the one who has just loaded.
      const rows = createCalls().map(([, params]) => params);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toEqual(expect.arrayContaining(['CID_CALLER', 'outgoing', '555-0002']));
      expect(rows[1]).toEqual(expect.arrayContaining(['CID_TARGET', 'incoming', '555-0001']));
      expect(rows.flat()).not.toContain('CID_NEW');

      // And the new character is not "Busy": their first dial rings.
      (globalThis as any).emitNet.mockClear();
      await fire(START, 2, '555-0003');
      expect(emitCalls().filter(([event]) => event === 'mica:client:phone:incoming')).toHaveLength(
        1
      );
    });

    it('takes a bystander out of a speaker, and leaves the call itself alone', async () => {
      const { callId } = await connect();
      await speaker(1, true);
      expect(channels.get(3)).toBe(callId);

      await loadCharacter(3, 'CID_OTHER');

      expect(forgetterErrors()).toEqual([]);
      expect(channels.has(3)).toBe(false);
      expect(listenPushes(3).at(-1)).toEqual({ listening: false });
      // The positive twin: the parties are still on, in their channel.
      expect(isInCall(1)).toBe(true);
      expect(isInCall(2)).toBe(true);
      expect(channels.get(1)).toBe(callId);
    });

    it('files a ringing call as missed for the character it rang', async () => {
      await fire(START, 1, '555-0002');

      await loadCharacter(2, 'CID_NEW');

      expect(isInCall(1)).toBe(false);
      const rows = createCalls().map(([, params]) => params);
      expect(rows[1]).toEqual(expect.arrayContaining(['CID_TARGET', 'missed', 0]));
      expect(rows.flat()).not.toContain('CID_NEW');
    });

    /**
     * MICA-383: qbx's `CreatePlayer` seats the new character in `QBX.Players`, then awaits a
     * client callback (`qbx_core/server/player.lua:1055`, `:1058`), and only then announces the
     * load (`:1064`). Inside that await the framework already names the new character, so a call
     * they take there is theirs: the announcement must not end it, nor file it under the
     * character before them. The rung case is the one no client can choose — somebody else dialled.
     */
    const announce = async (src: number) => {
      globalHandlers.get('QBCore:Server:PlayerLoaded')!({ PlayerData: { source: src } });
      await new Promise((resolve) => setTimeout(resolve, 0));
    };

    it('leaves a call the new character placed before the load was announced', async () => {
      bridge.players.set(2, 'CID_NEW');
      await fire(START, 2, '555-0003');
      expect(isInCall(2)).toBe(true);

      await announce(2);

      expect(forgetterErrors()).toEqual([]);
      expect(isInCall(2)).toBe(true);
      expect(isInCall(3)).toBe(true);
      expect(emitCalls().filter(([event]) => event === 'mica:client:phone:ended')).toEqual([]);
      expect(createCalls()).toEqual([]);
    });

    it('leaves the new character ringing when they were rung before the announcement', async () => {
      bridge.players.set(2, 'CID_NEW');
      await fire(START, 1, '555-0002');
      expect(isInCall(2)).toBe(true);

      await announce(2);

      expect(isInCall(1)).toBe(true);
      expect(isInCall(2)).toBe(true);
      expect(emitCalls().filter(([event]) => event === 'mica:client:phone:ended')).toEqual([]);
      expect(createCalls()).toEqual([]);

      // And it is theirs when it ends: the missed row is the new character's.
      await fire(END, 1);
      const rows = createCalls().map(([, params]) => params);
      expect(rows[1]).toEqual(expect.arrayContaining(['CID_NEW', 'missed', 0]));
      expect(rows.flat()).not.toContain('CID_TARGET');
    });

    /**
     * qbx and qb-core name the player as the unload is announced too; and qbx still names them
     * through `Logout`'s `Wait(200)` (`qbx_core/server/player.lua:747`, `:752`). A call taken
     * there is the previous character's, and the next load still ends it under their name.
     */
    it('still ends a call taken after the logout was announced, under who took it', async () => {
      globalHandlers.get('QBCore:Server:OnPlayerUnload')!(2);
      await fire(START, 2, '555-0003');
      expect(isInCall(2)).toBe(true);

      await loadCharacter(2, 'CID_NEW');

      expect(isInCall(2)).toBe(false);
      expect(isInCall(3)).toBe(false);
      const rows = createCalls().map(([, params]) => params);
      expect(rows[0]).toEqual(expect.arrayContaining(['CID_TARGET', 'outgoing', '555-0003']));
      expect(rows[1]).toEqual(expect.arrayContaining(['CID_THIRD', 'missed', 0]));
      expect(rows.flat()).not.toContain('CID_NEW');
    });

    /**
     * qbx announces a load again only when the player confirms a spawn, and the character is
     * loaded and callable on that screen the whole time. The second announcement is the same
     * character, and must not end a call they answered there.
     */
    it('leaves a call alone when the same character is announced again', async () => {
      const { callId } = await connect();
      await speaker(1, true);
      (globalThis as any).emitNet.mockClear();

      await loadCharacter(2, 'CID_TARGET');

      expect(isInCall(1)).toBe(true);
      expect(isInCall(2)).toBe(true);
      expect(channels.get(2)).toBe(callId);
      expect(channels.get(3)).toBe(callId);
      expect(emitCalls().filter(([event]) => event === 'mica:client:phone:ended')).toEqual([]);
      expect(createCalls()).toEqual([]);
    });

    it('does nothing to a source with no call', async () => {
      await loadCharacter(3, 'CID_OTHER');

      expect(forgetterErrors()).toEqual([]);
      expect(emitCalls().filter(([event]) => event === 'mica:client:phone:ended')).toEqual([]);
      expect(createCalls()).toEqual([]);
    });
  });

  /**
   * MICA-382: a framework that announces a logout ends the call then, rather than leaving its
   * party in the voice channel on character select until they pick again — and the pick that
   * follows ends nothing a second time. Driven through `lib/shell.ts`'s real unload listener.
   */
  describe('a character logging out of the source (MICA-382)', () => {
    /** The call-log rows are written after an await, so the tick is let run. */
    const logOut = async (src: number) => {
      const handler = globalHandlers.get('QBCore:Server:OnPlayerUnload');
      if (!handler) throw new Error('no handler for QBCore:Server:OnPlayerUnload');
      handler(src);
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const loadCharacter = async (src: number, citizenid: string) => {
      bridge.players.set(src, citizenid);
      globalHandlers.get('QBCore:Server:PlayerLoaded')!({ PlayerData: { source: src } });
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const ends = () => emitCalls().filter(([event]) => event === 'mica:client:phone:ended');

    let error: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const handler = globalHandlers.get('QBCore:Server:PlayerLoaded')!;
      for (const src of [1, 2, 3]) handler({ PlayerData: { source: src } });
      (globalThis as any).emitNet.mockClear();
      dbMock.insert.mockClear();
    });
    afterEach(() => {
      bridge.players.set(1, 'CID_CALLER');
      bridge.players.set(2, 'CID_TARGET');
      bridge.players.set(3, 'CID_THIRD');
      error.mockRestore();
    });

    const forgetterErrors = () =>
      error.mock.calls.filter(([line]: unknown[]) => String(line).includes('forgetter'));

    it('ends the call for both parties, filing the row under who was on it', async () => {
      const { callId } = await connect();
      expect(channels.get(2)).toBe(callId);

      await logOut(2);

      expect(forgetterErrors()).toEqual([]);
      expect(isInCall(1)).toBe(false);
      expect(isInCall(2)).toBe(false);
      expect(channels.has(1)).toBe(false);
      expect(channels.has(2)).toBe(false);
      expect(
        ends()
          .map(([, dest]) => dest)
          .sort()
      ).toEqual([1, 2]);

      const rows = createCalls().map(([, params]) => params);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toEqual(expect.arrayContaining(['CID_CALLER', 'outgoing', '555-0002']));
      expect(rows[1]).toEqual(expect.arrayContaining(['CID_TARGET', 'incoming', '555-0001']));
    });

    it('ends it once: the next character loading on the source ends nothing again', async () => {
      await connect();
      await logOut(2);
      // qbx clears the player after its `Wait(200)`; the next pick seats somebody else.
      bridge.players.delete(2);
      const endedAtLogout = ends().length;
      const rowsAtLogout = createCalls().length;

      await loadCharacter(2, 'CID_NEW');

      expect(ends()).toHaveLength(endedAtLogout);
      expect(createCalls()).toHaveLength(rowsAtLogout);
      expect(createCalls().flatMap(([, params]) => params)).not.toContain('CID_NEW');
      expect(forgetterErrors()).toEqual([]);
    });

    it('ends it once when the unload is announced twice', async () => {
      await connect();
      await logOut(2);
      await logOut(2);

      expect(ends()).toHaveLength(2);
      expect(createCalls()).toHaveLength(2);
    });

    it('takes a bystander out of a speaker when the bystander logs out', async () => {
      const { callId } = await connect();
      await speaker(1, true);
      expect(channels.get(3)).toBe(callId);

      await logOut(3);

      expect(channels.has(3)).toBe(false);
      expect(listenPushes(3).at(-1)).toEqual({ listening: false });
      // The positive twin: the parties are still on, in their channel.
      expect(isInCall(1)).toBe(true);
      expect(isInCall(2)).toBe(true);
      expect(channels.get(1)).toBe(callId);
    });

    it('leaves the other parties alone when somebody not on the call logs out', async () => {
      const { callId } = await connect();

      await logOut(3);

      expect(isInCall(1)).toBe(true);
      expect(isInCall(2)).toBe(true);
      expect(channels.get(2)).toBe(callId);
      expect(ends()).toEqual([]);
      expect(createCalls()).toEqual([]);
    });
  });

  describe('a listener rejoining through pma-voice (MICA-341)', () => {
    const forgeJoin = async (src: number, channel: number) => {
      // pma-voice's own handler has already run: the state bag says where it put them.
      channels.set(src, channel);
      (globalThis as any).source = src;
      const handler = handlers.get('pma-voice:setPlayerCall');
      if (!handler) throw new Error('no pma-voice:setPlayerCall handler');
      handler(channel);
      await new Promise((resolve) => setTimeout(resolve, 0));
    };

    /** Call A, 1 and 2, on speaker with 3 listening; call B, 5 alone, on speaker too. */
    const twoSpeakers = async () => {
      const { callId: a } = await connect();
      await speaker(1, true);
      expect(channels.get(3)).toBe(a);

      injectIncomingCall(5, '5550100');
      await fire(ANSWER, 5);
      const b = (
        emitCalls().find(
          ([event, dest]) => event === 'mica:client:phone:accepted' && dest === 5
        )![2] as { callId: number }
      ).callId;
      expect(await speaker(5, true)).toEqual({ ok: true, enabled: true });
      setCall.mockClear();
      return { a, b };
    };

    beforeEach(() => {
      bridge.players.set(5, 'CID_FIVE');
      bridge.phones.set(5, '555-0005');
      coords['5'] = [1000, 0, 0];
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
      bridge.players.delete(5);
      bridge.phones.delete(5);
      vi.restoreAllMocks();
    });

    it('lets them back into the call whose speaker they are hearing', async () => {
      const { a } = await twoSpeakers();

      await forgeJoin(3, a);

      expect(setCall).not.toHaveBeenCalled();
      expect(channels.get(3)).toBe(a);
    });

    it('refuses another call that also has a speaker on, and puts them back in theirs', async () => {
      const { a, b } = await twoSpeakers();

      await forgeJoin(3, b);

      expect(setCall.mock.calls).toEqual([[3, a]]);
      expect(channels.get(3)).toBe(a);
    });
  });

  it('lets every bystander go when the call ends, whoever ends it', async () => {
    const { callId } = await connect();
    await speaker(1, true);
    expect(channels.get(3)).toBe(callId);

    await fire(END, 2);

    expect(setCall).toHaveBeenLastCalledWith(3, 0);
    expect(channels.has(3)).toBe(false);
    expect(listenPushes(3).at(-1)).toEqual({ listening: false });
  });

  it('lets them go when the speaker is switched off', async () => {
    await connect();
    await speaker(1, true);

    expect(await speaker(1, false)).toEqual({ ok: true, enabled: false });
    expect(channels.has(3)).toBe(false);
    expect(listenPushes(3).at(-1)).toEqual({ listening: false });
  });

  it('lets them go when the speaker holder drops', async () => {
    await connect();
    await speaker(1, true);

    await drop(1);

    expect(channels.has(3)).toBe(false);
  });

  it('never offers a speaker on a call a line answered', async () => {
    registerNumber('555-7777', { onCall: () => ({ action: 'accept' }) as const }, 'taxi');
    await fire(START, 1, '555-7777');

    const accepted = emitCalls().find(([event]) => event === 'mica:client:phone:accepted')!;
    expect((accepted[2] as { speaker: boolean }).speaker).toBe(false);
    expect(await speaker(1, true)).toEqual({ ok: false, enabled: false });
    releaseResource('taxi');
  });
});

/**
 * MICA-307. A line that answers `ring` rings several players at once and the first to answer
 * takes the call. What is under test is the call state: who is rung, who is let go and told,
 * who writes a call-log row, and that the answered call is an ordinary player-to-player one.
 */
describe('group ring (MICA-307)', () => {
  const LINE = '911';
  const OWNER = 'dispatch';
  const INCOMING = 'mica:client:phone:incoming';
  const ENDED = 'mica:client:phone:ended';
  const ACCEPTED = 'mica:client:phone:accepted';

  beforeEach(() => {
    bridge.players.set(5, 'CID_FIVE');
    bridge.phones.set(5, '555-0005');
    bridge.players.set(6, 'CID_SIX');
    bridge.phones.set(6, '555-0006');
    // Connected, but the framework has no number for them: an ordinary ESX shape.
    bridge.players.set(7, 'CID_NOPHONE');
  });

  afterEach(() => {
    releaseResource(OWNER);
    for (const src of [5, 6, 7]) {
      bridge.players.delete(src);
      bridge.phones.delete(src);
    }
  });

  const ringLine = (sources: unknown) =>
    registerNumber(
      LINE,
      { label: 'Emergency', onCall: () => ({ action: 'ring', sources }) as CallVerdict },
      OWNER
    );

  const sent = (event: string) =>
    emitCalls()
      .filter(([name]) => name === event)
      .map(([, dest]) => dest);

  const incomingPayloads = () =>
    emitCalls()
      .filter(([name]) => name === INCOMING)
      .map(([, dest, payload]) => [dest, payload]);

  it('rings every candidate with the line it came in on, and tells the caller nothing yet', async () => {
    ringLine([5, 6]);
    expect(await placeCall(1, LINE)).toBe('placed');

    const callId = (incomingPayloads()[0][1] as { callId: number }).callId;
    expect(incomingPayloads()).toEqual([
      [5, { from: '555-0001', callId, line: { number: LINE, label: 'Emergency' } }],
      [6, { from: '555-0001', callId, line: { number: LINE, label: 'Emergency' } }]
    ]);
    expect(sent(ACCEPTED)).toEqual([]);
    // Every candidate holds the call while it rings, so the busy checks hold for them.
    expect([isInCall(1), isInCall(5), isInCall(6)]).toEqual([true, true, true]);
  });

  // MICA-477: a candidate whose phone is taken while it rings leaves alone, as declining does.
  it('lets a ringing candidate whose phone is confiscated leave alone, as their decline does', async () => {
    ringLine([5, 6]);
    await placeCall(1, LINE);
    (globalThis as any).emitNet.mockClear();

    recordDeviceEnabled(5, 'phone', false);

    expect(sent(ENDED)).toEqual([5]);
    expect([isInCall(1), isInCall(5), isInCall(6)]).toEqual([true, false, true]);
    expect(createCalls()).toEqual([]);
  });

  it("ends a ringing group call for everyone when the caller's phone is confiscated", async () => {
    ringLine([5, 6]);
    await placeCall(1, LINE);
    (globalThis as any).emitNet.mockClear();

    recordDeviceEnabled(1, 'phone', false);

    expect(sent(ENDED).sort()).toEqual([1, 5, 6]);
    expect([isInCall(1), isInCall(5), isInCall(6)]).toEqual([false, false, false]);
  });

  it('labels the line with its number when it has no label', async () => {
    registerNumber(LINE, { onCall: () => ({ action: 'ring', sources: [5] }) }, OWNER);
    await placeCall(1, LINE);
    expect(incomingPayloads()[0][1]).toMatchObject({ line: { number: LINE, label: LINE } });
  });

  it('gives the call to the first to answer, ends it for the rest, and logs no row for them', async () => {
    ringLine([5, 6]);
    await placeCall(1, LINE);

    await fire(ANSWER, 6);

    expect(sent(ACCEPTED)).toEqual([1, 6]);
    expect(sent(ENDED)).toEqual([5]);
    expect([isInCall(1), isInCall(5), isInCall(6)]).toEqual([true, false, true]);

    // A late answer from the loser finds nothing: they were let go.
    await fire(ANSWER, 5);
    expect(sent(ACCEPTED)).toEqual([1, 6]);

    await fire(END, 1);
    const rows = createCalls().map(([, params]) => params);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(expect.arrayContaining(['CID_CALLER', 'outgoing', LINE]));
    expect(rows[1]).toEqual(expect.arrayContaining(['CID_SIX', 'incoming', '555-0001']));
    expect(rows.some((params) => params.includes('CID_FIVE'))).toBe(false);
  });

  it("writes the winner's row on the phone that rang, found by their own number", async () => {
    // `readPhoneIdByNumber` answers only for the winner's own number. Looked up by the line's
    // number instead, the row would fall back to `phoneForCitizen` and land on TEST_PHONE_ID.
    dbMock.single.mockImplementation(async (_sql: string, params: unknown[]) =>
      params[0] === '555-0006' ? { device_id: 'PHONE_OF_SIX' } : null
    );
    try {
      ringLine([5, 6]);
      await placeCall(1, LINE);
      await fire(ANSWER, 6);
      await fire(END, 6);

      const incoming = createCalls()
        .map(([, params]) => params)
        .find((params) => params.includes('CID_SIX'));
      expect(incoming).toEqual(expect.arrayContaining(['CID_SIX', 'PHONE_OF_SIX', 'incoming']));
    } finally {
      dbMock.single.mockReset();
    }
  });

  it('answers under a fresh call id, so a loser holds an id that names nothing', async () => {
    ringLine([5, 6]);
    await placeCall(1, LINE);
    const rungId = (incomingPayloads()[0][1] as { callId: number }).callId;

    await fire(ANSWER, 6);

    const accepted = emitCalls().filter(([event]) => event === ACCEPTED);
    const ids = accepted.map(([, , payload]) => (payload as { callId: number }).callId);
    expect(new Set(ids).size).toBe(1);
    const [answeredId] = ids;
    expect(answeredId).not.toBe(rungId);

    // The old id names nothing; the call lives on under the new one.
    expect(__callById(rungId)).toBeUndefined();
    expect(__callById(answeredId)).toMatchObject({ caller: 1, target: 6 });

    // And ending works under the new id, from either side, with the rows a call writes.
    await fire(END, 6);
    expect(__callById(answeredId)).toBeUndefined();
    expect(sent(ENDED)).toEqual([5, 1, 6]);
    expect([isInCall(1), isInCall(6)]).toEqual([false, false]);
    const rows = createCalls().map(([, params]) => params);
    expect(rows).toEqual([
      expect.arrayContaining(['CID_CALLER', 'outgoing', LINE]),
      expect.arrayContaining(['CID_SIX', 'incoming', '555-0001'])
    ]);
  });

  it('applies max after the busy filter, so busy staff with low ids do not hide free ones', async () => {
    const staff = Array.from({ length: 12 }, (_, i) => 10 + i);
    for (const src of staff) {
      bridge.players.set(src, `CID_${src}`);
      bridge.phones.set(src, `555-00${src}`);
    }
    try {
      for (const src of staff.slice(0, 10)) injectIncomingCall(src, '5550100');
      (globalThis as any).emitNet.mockClear();
      registerNumber(
        LINE,
        { onCall: () => ({ action: 'ring', sources: staff, max: 10 }) as CallVerdict },
        OWNER
      );

      expect(await placeCall(1, LINE)).toBe('placed');

      expect(incomingPayloads().map(([dest]) => dest)).toEqual([20, 21]);
    } finally {
      for (const src of staff) {
        endActiveCallFor(src);
        bridge.players.delete(src);
        bridge.phones.delete(src);
      }
    }
  });

  it('rings at most max of those left, in the order given', async () => {
    registerNumber(
      LINE,
      { onCall: () => ({ action: 'ring', sources: [6, 5, 3], max: 2 }) as CallVerdict },
      OWNER
    );
    await placeCall(1, LINE);
    expect(incomingPayloads().map(([dest]) => dest)).toEqual([6, 5]);
    expect(isInCall(3)).toBe(false);
  });

  it('never rings more than RING_MAX, whatever max says', async () => {
    const many = Array.from({ length: 40 }, (_, i) => 100 + i);
    for (const src of many) {
      bridge.players.set(src, `CID_${src}`);
      bridge.phones.set(src, `555-1${src}`);
    }
    try {
      registerNumber(
        LINE,
        { onCall: () => ({ action: 'ring', sources: many, max: 200 }) as CallVerdict },
        OWNER
      );
      await placeCall(1, LINE);
      expect(incomingPayloads()).toHaveLength(32);
    } finally {
      for (const src of many) {
        bridge.players.delete(src);
        bridge.phones.delete(src);
      }
    }
  });

  it('lets a second answer arriving after the first change nothing', async () => {
    ringLine([5, 6]);
    await placeCall(1, LINE);
    await fire(ANSWER, 5);
    await fire(ANSWER, 6);
    expect(sent(ACCEPTED)).toEqual([1, 5]);
  });

  it('ends it for every candidate when the caller hangs up mid-ring', async () => {
    ringLine([5, 6]);
    await placeCall(1, LINE);

    await fire(END, 1);

    expect(sent(ENDED).sort()).toEqual([1, 5, 6]);
    expect([isInCall(1), isInCall(5), isInCall(6)]).toEqual([false, false, false]);
    const rows = createCalls().map(([, params]) => params);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(expect.arrayContaining(['CID_CALLER', 'outgoing', LINE, 0]));
  });

  it('ends it for every candidate when the caller drops mid-ring', async () => {
    ringLine([5, 6]);
    await placeCall(1, LINE);

    await drop(1);

    expect(sent(ENDED).sort()).toEqual([1, 5, 6]);
    expect([isInCall(5), isInCall(6)]).toEqual([false, false]);
  });

  it('releases one candidate per decline, and the last decline ends the call', async () => {
    ringLine([5, 6]);
    await placeCall(1, LINE);

    await fire(END, 5);
    expect(sent(ENDED)).toEqual([5]);
    expect([isInCall(1), isInCall(5), isInCall(6)]).toEqual([true, false, true]);
    expect(createCalls()).toHaveLength(0);

    await fire(END, 6);
    expect(sent(ENDED)).toEqual([5, 6, 1]);
    expect(isInCall(1)).toBe(false);
    const rows = createCalls().map(([, params]) => params);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(expect.arrayContaining(['CID_CALLER', 'outgoing', LINE, 0]));
  });

  it('releases a candidate who drops, and keeps ringing the rest', async () => {
    ringLine([5, 6]);
    await placeCall(1, LINE);

    await drop(5);

    expect(sent(ENDED)).toEqual([5]);
    expect([isInCall(1), isInCall(5), isInCall(6)]).toEqual([true, false, true]);

    await fire(ANSWER, 6);
    expect(sent(ACCEPTED)).toEqual([1, 6]);
  });

  it('skips a candidate already on a call, the caller, and anyone with no number', async () => {
    await fire(START, 3, '555-0006'); // 6 is now busy, ringing from 3
    (globalThis as any).emitNet.mockClear();
    ringLine([1, 5, 6, 7, 99]);

    await placeCall(1, LINE);

    expect(incomingPayloads().map(([dest]) => dest)).toEqual([5]);
  });

  it('skips a candidate who holds no phone, whatever number the framework has (MICA-339)', async () => {
    __setDeviceResolvers({
      forRequest: async () => TEST_PHONE_ID,
      forCitizen: async () => TEST_PHONE_ID,
      deviceInHand: (player) => {
        if (player.citizenid === 'CID_FIVE') {
          throw new PlayerFacingError('You are not holding a phone.');
        }
      }
    });
    try {
      ringLine([5, 6]);
      await placeCall(1, LINE);
      expect(incomingPayloads().map(([dest]) => dest)).toEqual([6]);
    } finally {
      installTestPhone();
    }
  });

  it('skips a candidate whose phone SetPhoneEnabled took, and rings them once returned (MICA-474)', async () => {
    recordDeviceEnabled(5, 'phone', false);
    // The tablet's says nothing about the phone.
    recordDeviceEnabled(6, 'tablet', false);
    ringLine([5, 6]);

    await placeCall(1, LINE);
    expect(incomingPayloads().map(([dest]) => dest)).toEqual([6]);
    expect(isInCall(5)).toBe(false);

    await fire(END, 1);
    (globalThis as any).emitNet.mockClear();
    recordDeviceEnabled(5, 'phone', true);

    await placeCall(1, LINE);
    expect(incomingPayloads().map(([dest]) => dest)).toEqual([5, 6]);
  });

  it('fails as unreachable, as for nobody free, when every candidate is confiscated (MICA-474)', async () => {
    const outcome = async () => {
      const result = await placeCall(1, LINE);
      await new Promise((resolve) => setTimeout(resolve, 0));
      // A copy: the mock's own list keeps growing as later cases emit.
      return { result, sent: [...emitCalls()], rows: createCalls() };
    };
    ringLine([5, 6]);
    await fire(START, 3, '555-0005');
    await fire(START, 2, '555-0006');
    (globalThis as any).emitNet.mockClear();
    dbMock.insert.mockClear();
    const allBusy = await outcome();

    await fire(END, 3);
    await fire(END, 2);
    (globalThis as any).emitNet.mockClear();
    dbMock.insert.mockClear();
    recordDeviceEnabled(5, 'phone', false);
    recordDeviceEnabled(6, 'phone', false);
    const allConfiscated = await outcome();

    expect(allBusy.result).toBe('unreachable');
    expect(allBusy.sent.map(([event, dest]) => [event, dest])).toEqual([
      ['mica:client:shell:notify', 1],
      ['mica:client:phone:failed', 1]
    ]);
    expect(allConfiscated).toEqual(allBusy);
  });

  it('fails as unreachable, in MICA-64 shape, when nobody is left to ring', async () => {
    await fire(START, 3, '555-0005'); // 5 busy
    (globalThis as any).emitNet.mockClear();
    ringLine([1, 5, 7]);

    expect(await placeCall(1, LINE)).toBe('unreachable');
    // `logCall` is fire-and-forget; let its insert land.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(failedTo(1)).toHaveLength(1);
    expect(isInCall(1)).toBe(false);
    const rows = createCalls().map(([, params]) => params);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(expect.arrayContaining(['CID_CALLER', 'outgoing', LINE, 0]));
  });

  it('fails a malformed ring list as unreachable, like any other bad verdict', async () => {
    ringLine([5, 'six']);
    expect(await placeCall(1, LINE)).toBe('unreachable');
    expect(incomingPayloads()).toEqual([]);
  });

  it('skips a candidate who started a call of their own while the handler was thinking', async () => {
    let answer!: (verdict: CallVerdict) => void;
    registerNumber(
      LINE,
      { onCall: () => new Promise<CallVerdict>((resolve) => (answer = resolve)) },
      OWNER
    );
    const pending = placeCall(1, LINE);
    await new Promise((resolve) => setTimeout(resolve, 0));

    await fire(START, 5, '555-0003'); // 5 rings 3 inside the window
    answer({ action: 'ring', sources: [5, 6] });
    await pending;

    expect(incomingPayloads().map(([dest]) => dest)).toEqual([3, 6]);
    // 5's own call is untouched by the group: still ringing 3.
    expect(isInCall(5)).toBe(true);
    await fire(END, 6);
    expect(isInCall(5)).toBe(true);
  });

  it('does not ring anyone for a caller who hung up while the handler was thinking', async () => {
    let answer!: (verdict: CallVerdict) => void;
    registerNumber(
      LINE,
      { onCall: () => new Promise<CallVerdict>((resolve) => (answer = resolve)) },
      OWNER
    );
    const pending = placeCall(1, LINE);
    await new Promise((resolve) => setTimeout(resolve, 0));

    await fire(END, 1);
    answer({ action: 'ring', sources: [5, 6] });
    await pending;

    expect(incomingPayloads()).toEqual([]);
    expect([isInCall(5), isInCall(6)]).toEqual([false, false]);
  });

  it('ends a group call still ringing when its line is released', async () => {
    ringLine([5, 6]);
    await placeCall(1, LINE);

    releaseResource(OWNER);

    expect(sent(ENDED).sort()).toEqual([1, 5, 6]);
    expect([isInCall(1), isInCall(5), isInCall(6)]).toEqual([false, false, false]);
  });

  it('leaves an answered group call up when its line is released', async () => {
    ringLine([5, 6]);
    await placeCall(1, LINE);
    await fire(ANSWER, 5);
    (globalThis as any).emitNet.mockClear();

    releaseResource(OWNER);

    expect(sent(ENDED)).toEqual([]);
    expect([isInCall(1), isInCall(5)]).toEqual([true, true]);
  });

  it('makes the answered call an ordinary one: speaker offered, not endLineCall-able', async () => {
    __setVoiceBackend({
      ready: () => true,
      setCall: vi.fn(),
      channelOf: () => 0,
      clearChannel: () => {}
    });
    try {
      ringLine([5, 6]);
      await placeCall(1, LINE);
      await fire(ANSWER, 5);

      const accepted = emitCalls().filter(([event]) => event === ACCEPTED);
      expect(accepted.map(([, dest, payload]) => [dest, (payload as any).speaker])).toEqual([
        [1, true],
        [5, true]
      ]);
      const { callId } = accepted[0][2] as { callId: number };
      expect(endLineCall(callId, OWNER)).toBe('no_such_call');
      expect(isInCall(5)).toBe(true);
    } finally {
      __setVoiceBackend();
    }
  });

  it('refuses endLineCall for a group call that is still ringing', async () => {
    ringLine([5, 6]);
    await placeCall(1, LINE);
    const { callId } = incomingPayloads()[0][1] as { callId: number };
    expect(endLineCall(callId, OWNER)).toBe('no_such_call');
  });
});

/**
 * MICA-339 F17: a call needs a phone in hand, and shows that phone's own number — never the
 * framework's `charinfo.phone`, which a robbed player keeps naming the number the thief's
 * phone now carries.
 */
describe('a call needs a phone, and shows its own number (MICA-339)', () => {
  const NOT_HELD = () => new PlayerFacingError('You are not holding a phone.');
  /** The number row on the caller's phone, as `readRowByPhoneId` reads it. */
  const numberOnPhone = (deviceId: string, number: string) =>
    dbMock.single.mockImplementation(async (sql: string, params: unknown[]) =>
      /WHERE `device_id` = \?/.test(sql) && params[0] === deviceId
        ? { id: 1, citizenid: 'CID_CALLER', number, status: 'active' }
        : null
    );

  afterEach(() => {
    dbMock.single.mockReset();
    installTestPhone();
  });

  it('refuses a caller holding no phone, whatever their framework number says', async () => {
    __setDeviceResolvers({
      forRequest: async (src) => {
        if (src === 1) throw NOT_HELD();
        return TEST_PHONE_ID;
      },
      forCitizen: async () => TEST_PHONE_ID,
      deviceInHand: () => undefined
    });

    await expect(placeCall(1, '555-0002')).resolves.toBe('caller_has_no_phone');
    await fire(START, 1, '555-0002');

    expect(incomingCalls()).toEqual([]);
    expect(isInCall(2)).toBe(false);
  });

  it('places the call for a caller who holds one', async () => {
    await expect(placeCall(1, '555-0002')).resolves.toBe('placed');
    expect(incomingCalls()).toHaveLength(1);
  });

  it("shows the number on the phone in hand, not the framework's stale one", async () => {
    // qb: the bridge still answers 555-0001; the phone the caller holds carries 555-0042.
    bridge.framework = 'qb';
    numberOnPhone(TEST_PHONE_ID, '555-0042');

    await fire(START, 1, '555-0002');

    expect(incomingCalls().map(([, , payload]) => (payload as { from: string }).from)).toEqual([
      '555-0042'
    ]);
  });

  it("shows the framework's number on ESX, where the number is the character's", async () => {
    await fire(START, 1, '555-0002');

    expect(incomingCalls().map(([, , payload]) => (payload as { from: string }).from)).toEqual([
      '555-0001'
    ]);
    // ESX keeps no number rows, so there is nothing to read or sync.
    expect(dbMock.single).not.toHaveBeenCalled();
    expect(numberSync.run).not.toHaveBeenCalled();
  });

  it('ignores an answer from a target who no longer holds a phone', async () => {
    let targetHolds = true;
    __setDeviceResolvers({
      forRequest: async () => TEST_PHONE_ID,
      forCitizen: async () => TEST_PHONE_ID,
      deviceInHand: (player) => {
        if (player.citizenid === 'CID_TARGET' && !targetHolds) throw NOT_HELD();
      }
    });
    await fire(START, 1, '555-0002');
    targetHolds = false;

    await fire(ANSWER, 2);
    expect(emitCalls().some(([event]) => event === 'mica:client:phone:accepted')).toBe(false);

    targetHolds = true;
    await fire(ANSWER, 2);
    expect(emitCalls().filter(([event]) => event === 'mica:client:phone:accepted')).toHaveLength(2);
  });
});

/**
 * MICA-474: the server decides whether a call may ring a phone, at every place one rings. A
 * target with no phone in hand, or whose phone `SetPhoneEnabled` confiscated, was rung anyway;
 * the client would not raise it (MICA-467), and the caller heard it ring until they gave up. Now
 * it fails as an unreachable number does (MICA-64), and each refusal below is held equal to a
 * block, whole, so "has no phone" cannot show as another message, another row, or other work.
 */
describe('a ring needs a phone the target may use (MICA-474)', () => {
  const NOT_HELD = () => new PlayerFacingError('You are not holding a phone.');
  /** Everyone holds a phone but the citizen named. */
  const holdsNone = (citizenid: string) => () =>
    __setDeviceResolvers({
      forRequest: async () => TEST_PHONE_ID,
      forCitizen: async () => TEST_PHONE_ID,
      deviceInHand: (player) => {
        if (player.citizenid === citizenid) throw NOT_HELD();
      }
    });

  afterEach(() => {
    installTestPhone();
  });

  /**
   * One dial from 1, from a clean slate once `setup` has run: what `placeCall` answered,
   * everything sent, every row written, and how often the blocklist was asked — the one await
   * on the way, so the same count is the same work.
   */
  const dial = async (number: string, setup: () => unknown = () => {}) => {
    __resetCalls();
    __resetDeviceEnabledState();
    installTestPhone();
    dbMock.scalar.mockResolvedValue(null);
    await setup();
    (globalThis as any).emitNet.mockClear();
    dbMock.insert.mockClear();
    dbMock.scalar.mockClear();
    const result = await placeCall(1, number, true);
    // `logCall` is fire-and-forget; let its insert land.
    await new Promise((resolve) => setTimeout(resolve, 0));
    return {
      result,
      // A copy: the mock's own list keeps growing as later dials emit.
      sent: [...emitCalls()],
      rows: createCalls(),
      asked: dbMock.scalar.mock.calls.length
    };
  };
  const blocked = () => dial('555-0002', () => dbMock.scalar.mockResolvedValue(1));

  it('rings a target who holds their phone: the positive twin of every case below', async () => {
    const held = await dial('555-0002');

    expect(held.result).toBe('placed');
    expect(held.sent).toEqual([
      ['mica:client:phone:incoming', 2, { from: '555-0001', callId: expect.any(Number) }]
    ]);
  });

  it('fails a target holding no phone exactly as a block, and as a number nobody holds', async () => {
    const block = await blocked();
    const nowhere = await dial('555-0009');
    const noPhone = await dial('555-0002', holdsNone('CID_TARGET'));

    // The block is the MICA-64 shape, so the equality below is not two empty lists.
    expect(block.result).toBe('unreachable');
    expect(block.sent).toEqual([
      [
        'mica:client:shell:notify',
        1,
        { type: 'error', message: 'Number unavailable', key: 'server.phone.numberUnavailable' }
      ],
      ['mica:client:phone:failed', 1]
    ]);
    expect(block.rows).toHaveLength(1);
    expect(block.rows[0][1]).toEqual(
      expect.arrayContaining(['CID_CALLER', 'outgoing', '555-0002', 0])
    );
    expect(block.asked).toBe(1);

    expect(noPhone).toEqual(block);
    // A number nobody holds differs only in the number its row records.
    expect({ ...noPhone, rows: undefined }).toEqual({ ...nowhere, rows: undefined });
    expect(nowhere.rows).toHaveLength(1);
  });

  it('fails a target whose phone SetPhoneEnabled took exactly as a block, until it is returned', async () => {
    const block = await blocked();

    const confiscated = await dial('555-0002', () => recordDeviceEnabled(2, 'phone', false));
    expect(isInCall(2)).toBe(false);
    const returned = await dial('555-0002', () => {
      recordDeviceEnabled(2, 'phone', false);
      recordDeviceEnabled(2, 'phone', true);
    });
    const tabletOnly = await dial('555-0002', () => recordDeviceEnabled(2, 'tablet', false));

    expect(confiscated).toEqual(block);
    expect(returned.result).toBe('placed');
    expect(tabletOnly.result).toBe('placed');
  });

  it('says unreachable, not "Line busy", for a target with no phone who is on a call', async () => {
    const block = await blocked();
    const busyNoPhone = await dial('555-0002', async () => {
      await placeCall(3, '555-0002');
      expect(isInCall(2)).toBe(true);
      holdsNone('CID_TARGET')();
    });
    // Since MICA-477 the confiscation also ends the call it was on; its rows land first.
    const busyConfiscated = await dial('555-0002', async () => {
      await placeCall(3, '555-0002');
      recordDeviceEnabled(2, 'phone', false);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(busyNoPhone).toEqual(block);
    expect(busyConfiscated).toEqual(block);
  });

  /**
   * A line's forward has three refusals the caller must not tell apart (MICA-64): the forward
   * target holds no phone, blocked the caller, or had it confiscated. Before MICA-474 the first
   * failed early on the line's number and the other two in the re-dial on the target's own, so
   * the caller's Recents told them apart and named the number behind the line.
   */
  describe("a line's forward", () => {
    const FORWARDING = '5558888';

    beforeEach(() => {
      registerNumber(
        FORWARDING,
        { onCall: () => ({ action: 'forward', source: 2 }) as CallVerdict },
        'forwarder'
      );
    });

    afterEach(() => {
      releaseResource('forwarder');
    });

    /** Nothing the caller is sent or has written carries the forward target's own number. */
    const neverNames2 = (outcome: { sent: unknown[]; rows: unknown[] }) =>
      expect(JSON.stringify([outcome.sent, outcome.rows])).not.toContain('555-0002');

    it('fails a target with no phone, a block and a confiscation as one, on the line number', async () => {
      // The re-dial asks the blocklist about 2, so this is the target having blocked the caller.
      const blockedBy2 = await dial(FORWARDING, () => dbMock.scalar.mockResolvedValue(1));
      const confiscated = await dial(FORWARDING, () => recordDeviceEnabled(2, 'phone', false));
      // As production refuses it: the resolver, asked for 2's number, finds no phone in hand.
      const noPhone = await dial(FORWARDING, () =>
        __setDeviceResolvers({
          forRequest: async (src) => {
            if (src === 2) throw NOT_HELD();
            return TEST_PHONE_ID;
          },
          forCitizen: async () => TEST_PHONE_ID,
          deviceInHand: () => undefined
        })
      );

      expect(blockedBy2.result).toBe('unreachable');
      expect(blockedBy2.sent).toEqual([
        [
          'mica:client:shell:notify',
          1,
          { type: 'error', message: 'Number unavailable', key: 'server.phone.numberUnavailable' }
        ],
        ['mica:client:phone:failed', 1]
      ]);
      expect(blockedBy2.rows.map(([, params]) => params)).toEqual([
        expect.arrayContaining(['CID_CALLER', 'outgoing', FORWARDING, 0])
      ]);
      // The line's dial and the re-dial each ask once, whichever refused.
      expect(blockedBy2.asked).toBe(2);
      neverNames2(blockedBy2);

      expect(confiscated).toEqual(blockedBy2);
      expect(noPhone).toEqual(blockedBy2);
    });

    it('fails a busy target, or the caller themselves, as the other forward failures do', async () => {
      const blockedBy2 = await dial(FORWARDING, () => dbMock.scalar.mockResolvedValue(1));
      const busy = await dial(FORWARDING, async () => {
        await placeCall(3, '555-0002');
        expect(isInCall(2)).toBe(true);
      });

      // Not "Line busy", which would tell any caller the staff behind the line are on duty.
      expect(busy).toEqual(blockedBy2);

      // A line forwarding its caller to themselves: not "Busy" either.
      const SELF = '5558889';
      registerNumber(
        SELF,
        { onCall: () => ({ action: 'forward', source: 1 }) as CallVerdict },
        'forwarder'
      );
      const self = await dial(SELF);
      expect({ ...self, rows: undefined }).toEqual({ ...blockedBy2, rows: undefined });
      expect(self.rows.map(([, params]) => params)).toEqual([
        expect.arrayContaining(['CID_CALLER', 'outgoing', SELF, 0])
      ]);
    });

    it("rings the target, and logs the line for the caller, never the target's number", async () => {
      const forwarded = await dial(FORWARDING);
      expect(forwarded.result).toBe('placed');
      expect(forwarded.sent).toEqual([
        ['mica:client:phone:incoming', 2, { from: '555-0001', callId: expect.any(Number) }]
      ]);

      (globalThis as any).emitNet.mockClear();
      await fire(END, 1);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const rows = createCalls().map(([, params]) => params);

      expect(rows).toHaveLength(2);
      expect(rows).toEqual(
        expect.arrayContaining([
          expect.arrayContaining(['CID_CALLER', 'outgoing', FORWARDING, 0]),
          expect.arrayContaining(['CID_TARGET', 'missed', '555-0001', 0])
        ])
      );
      const callerSide = rows.filter((params) => params.includes('CID_CALLER'));
      neverNames2({ sent: emitCalls().filter(([, dest]) => dest === 1), rows: callerSide });
    });
  });

  it('refuses a confiscated caller exactly as one holding no phone, and dials nobody', async () => {
    // As production refuses it: the resolver finds no phone in 1's hand.
    const noPhone = await dial('555-0002', () =>
      __setDeviceResolvers({
        forRequest: async (src) => {
          if (src === 1) {
            throw new PlayerFacingError('You are not holding a phone.', {
              key: 'server.phone.notHeld'
            });
          }
          return TEST_PHONE_ID;
        },
        forCitizen: async () => TEST_PHONE_ID,
        deviceInHand: () => undefined
      })
    );
    const confiscated = await dial('555-0002', () => recordDeviceEnabled(1, 'phone', false));
    expect(isInCall(2)).toBe(false);
    const returned = await dial('555-0002', () => {
      recordDeviceEnabled(1, 'phone', false);
      recordDeviceEnabled(1, 'phone', true);
    });

    expect(noPhone.result).toBe('caller_has_no_phone');
    expect(noPhone.sent).toEqual([
      [
        'mica:client:shell:notify',
        1,
        { type: 'error', message: 'You are not holding a phone.', key: 'server.phone.notHeld' }
      ],
      ['mica:client:phone:failed', 1]
    ]);
    expect(noPhone.rows).toEqual([]);
    expect(confiscated).toEqual(noPhone);
    expect(returned.result).toBe('placed');
  });

  // Since MICA-477 the confiscation ends the ring itself, so a returned phone has nothing left
  // to pick up. The answer gate stays as the second line; the positive twin is the plain answer.
  it('ignores an answer from a target whose phone was taken while it rang', async () => {
    await fire(START, 1, '555-0002');
    recordDeviceEnabled(2, 'phone', false);

    await fire(ANSWER, 2);
    expect(emitCalls().some(([event]) => event === 'mica:client:phone:accepted')).toBe(false);

    recordDeviceEnabled(2, 'phone', true);
    await fire(ANSWER, 2);
    expect(emitCalls().some(([event]) => event === 'mica:client:phone:accepted')).toBe(false);

    await fire(START, 1, '555-0002');
    await fire(ANSWER, 2);
    expect(emitCalls().filter(([event]) => event === 'mica:client:phone:accepted')).toHaveLength(2);
  });

  it('injects no call onto a target with no phone, or a confiscated one, and sends nothing', async () => {
    holdsNone('CID_TARGET')();
    expect(injectIncomingCall(2, '555-9999')).toBe('unreachable');
    installTestPhone();
    recordDeviceEnabled(2, 'phone', false);
    expect(injectIncomingCall(2, '555-9999')).toBe('unreachable');

    // Nothing at all, and above all nothing to the console's -1, which is every client.
    expect(emitCalls()).toEqual([]);
    expect(isInCall(2)).toBe(false);

    recordDeviceEnabled(2, 'phone', true);
    expect(injectIncomingCall(2, '555-9999')).toEqual(expect.any(Number));
    expect(incomingCalls().map(([, dest]) => dest)).toEqual([2]);
  });

  it('micacall tells an admin with no phone why nothing rang, and rings nobody', async () => {
    recordDeviceEnabled(1, 'phone', false);

    await runCommand('micacall', 1);

    expect(incomingCalls()).toEqual([]);
    expect(emitCalls()).toEqual([
      [
        'mica:client:shell:notify',
        1,
        expect.objectContaining({
          type: 'error',
          title: 'micacall',
          message: 'Your phone cannot ring: none in hand, or it is confiscated.'
        })
      ]
    ]);
  });
});

/**
 * MICA-346. On qb and standalone the framework's number is the number of the phone the last
 * sync settled. For a player who has just picked up a burner with no number row, that is their
 * main phone, and a call from the burner showed it. A call now carries the number of the phone
 * it is made from, or is not placed.
 */
describe('a phone with no number row never calls as the main phone (MICA-346)', () => {
  const BURNER_ID = 'b'.repeat(32);
  const TARGET_PHONE_ID = 'c'.repeat(32);
  const LINE = '5559999';
  /** Number rows by phone id, and legacy rows by citizenid, as the two reads find them. */
  const rows = new Map<string, string>();
  const legacy = new Map<string, string>();
  const from = () => incomingCalls().map(([, , payload]) => (payload as { from: string }).from);

  beforeEach(() => {
    rows.clear();
    legacy.clear();
    bridge.framework = 'qb';
    // The caller holds a burner; the target holds a phone of their own.
    __setDeviceResolvers({
      forRequest: async (src) => (src === 1 ? BURNER_ID : TARGET_PHONE_ID),
      forCitizen: async () => TEST_PHONE_ID,
      deviceInHand: () => undefined
    });
    dbMock.single.mockImplementation(async (sql: string, params: unknown[]) => {
      const key = String(params[0]);
      if (/`device_id` IS NULL/.test(sql)) {
        const number = legacy.get(key);
        return number ? { id: 2, citizenid: key, number, status: 'active' } : null;
      }
      if (/WHERE `device_id` = \?/.test(sql)) {
        const number = rows.get(key);
        return number ? { id: 1, citizenid: 'CID_CALLER', number, status: 'active' } : null;
      }
      return null;
    });
  });

  afterEach(() => {
    dbMock.single.mockReset();
    bridge.held.clear();
    installTestPhone();
    releaseResource('taxi');
  });

  it.each(['qb', 'standalone'] as const)(
    '%s: places no call from a burner the sync has not numbered, and resets the dialler',
    async (framework) => {
      bridge.framework = framework;
      // The sync this joins is the one still settling the main phone: it answers the main
      // number and writes no row for the burner.
      numberSync.run.mockImplementation(async () => '555-0001');

      await fire(START, 1, '555-0002');

      expect(numberSync.run).toHaveBeenCalledWith(1);
      expect(incomingCalls()).toEqual([]);
      expect(isInCall(2)).toBe(false);
      expect(failedTo(1)).toHaveLength(1);
      // Told why, in the player's language: the toast carries its catalog key.
      expect(emitCalls()).toContainEqual([
        'mica:client:shell:notify',
        1,
        expect.objectContaining({ type: 'error', key: 'server.phone.noNumber' })
      ]);
      expect(JSON.stringify(emitCalls())).not.toContain('555-0001');
      expect(createCalls()).toEqual([]);
    }
  );

  it.each(['qb', 'standalone'] as const)(
    "%s: calls from the burner's own number once the sync writes its row",
    async (framework) => {
      bridge.framework = framework;
      numberSync.run.mockImplementation(async () => {
        rows.set(BURNER_ID, '555-0777');
        return '555-0777';
      });

      await fire(START, 1, '555-0002');

      expect(from()).toEqual(['555-0777']);
      expect(failedTo(1)).toEqual([]);
    }
  );

  it('calls from a numbered burner without waiting on the sync', async () => {
    rows.set(BURNER_ID, '555-0777');

    await fire(START, 1, '555-0002');

    expect(from()).toEqual(['555-0777']);
    expect(numberSync.run).not.toHaveBeenCalled();
  });

  it("calls from an identity phone's legacy number", async () => {
    // Standalone with no phone item: the phone in hand is the identity phone, and its number
    // is the citizen's legacy row. Read after the sync, so a sync still attaching that row to
    // a different phone has finished first.
    bridge.framework = 'standalone';
    legacy.set('CID_CALLER', '555-0133');

    await fire(START, 1, '555-0002');

    expect(from()).toEqual(['555-0133']);
    expect(numberSync.run).toHaveBeenCalledWith(1);
  });

  it('places no call when the sync rejects and the phone still has no number', async () => {
    numberSync.run.mockRejectedValue(new Error('could not read which device'));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(placeCall(1, '555-0002')).resolves.toBe('caller_has_no_phone');
      expect(incomingCalls()).toEqual([]);
      expect(logged).toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });

  /** Every toast a source was sent, as the client receives it. */
  const toastsTo = (src: number) =>
    emitCalls()
      .filter(([event, dest]) => event === 'mica:client:shell:notify' && dest === src)
      .map(([, , payload]) => payload as { key?: string; message: string });

  it('tells a caller holding no phone that, not that a phone has no number', async () => {
    __setDeviceResolvers({
      forRequest: async (src) => {
        if (src === 1) {
          throw new PlayerFacingError('You are not holding a phone.', {
            key: 'server.phone.notHeld'
          });
        }
        return TARGET_PHONE_ID;
      },
      forCitizen: async () => TEST_PHONE_ID,
      deviceInHand: () => undefined
    });

    await fire(START, 1, '555-0002');

    expect(toastsTo(1)).toEqual([
      expect.objectContaining({
        key: 'server.phone.notHeld',
        message: 'You are not holding a phone.'
      })
    ]);
    expect(failedTo(1)).toHaveLength(1);
    expect(incomingCalls()).toEqual([]);
    expect(numberSync.run).not.toHaveBeenCalled();
  });

  it.each([
    ['numbers the burner', true],
    ['leaves the burner without a number', false]
  ])(
    'places no call, and only resets the dialler, when the caller switched out during a sync that %s (MICA-336)',
    async (_, numbers) => {
      // The next character loads on source 1 while the sync runs.
      numberSync.run.mockImplementation(async () => {
        if (numbers) rows.set(BURNER_ID, '555-0777');
        bridge.players.set(1, 'CID_NEXT');
        return '555-0777';
      });
      try {
        await fire(START, 1, '555-0002');

        expect(incomingCalls()).toEqual([]);
        expect(isInCall(2)).toBe(false);
        // The next character's phone is still on the dialling screen; nothing else resets it.
        expect(failedTo(1)).toHaveLength(1);
        expect(toastsTo(1)).toEqual([]);
        expect(createCalls()).toEqual([]);
      } finally {
        bridge.players.set(1, 'CID_CALLER');
      }
    }
  );

  it.each([
    ['dialled from the phone, resets the dialler', true],
    ['placed by a script, tells nobody', false]
  ])(
    'places no call when the caller switched out during the blocklist read: %s (MICA-336)',
    async (_, dialled) => {
      rows.set(BURNER_ID, '555-0777');
      dbMock.scalar.mockImplementation(async () => {
        bridge.players.set(1, 'CID_NEXT');
        return null;
      });
      try {
        if (dialled) await fire(START, 1, '555-0002');
        else await expect(placeCall(1, '555-0002')).resolves.toBe('caller_has_no_phone');

        expect(incomingCalls()).toEqual([]);
        expect(isInCall(1)).toBe(false);
        expect(failedTo(1)).toHaveLength(dialled ? 1 : 0);
        expect(toastsTo(1)).toEqual([]);
        expect(createCalls()).toEqual([]);
      } finally {
        bridge.players.set(1, 'CID_CALLER');
        dbMock.scalar.mockReset().mockResolvedValue(null);
      }
    }
  );

  it('only resets the dialler, and logs nothing, when the caller switched out during a forward (MICA-336)', async () => {
    rows.set(BURNER_ID, '555-0777');
    rows.set(TARGET_PHONE_ID, '555-0888');
    bridge.held.set('555-0888', 2);
    registerNumber(LINE, { onCall: () => ({ action: 'forward', source: 2 }) as const }, 'taxi');
    // The dial to the line asks the blocklist first; the re-dial asks it again, and the next
    // character loads on source 1 while it does.
    dbMock.scalar.mockResolvedValueOnce(null).mockImplementationOnce(async () => {
      bridge.players.set(1, 'CID_NEXT');
      return null;
    });
    try {
      await fire(START, 1, LINE);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(incomingCalls()).toEqual([]);
      expect(failedTo(1)).toHaveLength(1);
      expect(toastsTo(1)).toEqual([]);
      expect(createCalls()).toEqual([]);
    } finally {
      bridge.players.set(1, 'CID_CALLER');
    }
  });

  /**
   * The switch arriving through `lib/shell.ts`'s real player-loaded listener, while a forward
   * reads its target's number. The switch releases the caller's reservation, and the forward
   * stands down when it finds the reservation gone. Only the release can reset the dialler.
   */
  it('resets the dialler when a switch releases a forward still reading its target (MICA-336)', async () => {
    const loaded = globalHandlers.get('QBCore:Server:PlayerLoaded');
    if (!loaded) throw new Error('no handler for QBCore:Server:PlayerLoaded');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    rows.set(BURNER_ID, '555-0777');
    registerNumber(LINE, { onCall: () => ({ action: 'forward', source: 2 }) as const }, 'taxi');
    // The shell has seen the caller load, so the next load on source 1 is a switch.
    loaded({ PlayerData: { source: 1 } });
    // The forward's target has no row yet, so their number waits on a sync, and the next
    // character loads on source 1 meanwhile.
    numberSync.run.mockImplementation(async (src: number) => {
      if (src === 2) {
        bridge.players.set(1, 'CID_NEXT');
        loaded({ PlayerData: { source: 1 } });
      }
      return null;
    });
    (globalThis as any).emitNet.mockClear();
    try {
      await fire(START, 1, LINE);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(incomingCalls()).toEqual([]);
      expect(isInCall(1)).toBe(false);
      expect(failedTo(1)).toHaveLength(1);
      expect(toastsTo(1)).toEqual([]);
      expect(createCalls()).toEqual([]);
    } finally {
      bridge.players.set(1, 'CID_CALLER');
      loaded({ PlayerData: { source: 1 } });
      error.mockRestore();
    }
  });

  it("forwards to the target's burner number, logs the line for the caller, and refuses one with no number", async () => {
    rows.set(BURNER_ID, '555-0777');
    registerNumber(LINE, { onCall: () => ({ action: 'forward', source: 2 }) as const }, 'taxi');

    // The target's phone has no row: refused like an unreachable number, never rung on 555-0002.
    await fire(START, 1, LINE);
    expect(incomingCalls()).toEqual([]);
    expect(failedTo(1)).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(JSON.stringify(createCalls())).not.toContain('555-0002');

    // The twin: their phone has a number, so it rings there. The caller's row records the line
    // they dialled, never the number behind it (MICA-474); the target's is filed on the phone
    // that rang, found by its number, rather than on whatever phone the citizen falls back to.
    rows.set(TARGET_PHONE_ID, '555-0888');
    bridge.held.set('555-0888', 2);
    const byDevice = dbMock.single.getMockImplementation()!;
    dbMock.single.mockImplementation(async (sql: string, params: unknown[]) => {
      if (/WHERE `number` = \?/.test(sql)) {
        const device = [...rows].find(([, number]) => number === params[0])?.[0];
        return device ? { device_id: device } : null;
      }
      return byDevice(sql, params);
    });
    (globalThis as any).emitNet.mockClear();
    dbMock.insert.mockClear();

    await fire(START, 1, LINE);
    expect(incomingCalls().map(([, dest]) => dest)).toEqual([2]);
    expect(from()).toEqual(['555-0777']);
    await fire(END, 1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const written = createCalls().map(([, params]) => params);
    expect(written).toHaveLength(2);
    expect(written).toEqual(
      expect.arrayContaining([
        expect.arrayContaining(['CID_CALLER', BURNER_ID, 'outgoing', LINE]),
        expect.arrayContaining(['CID_TARGET', TARGET_PHONE_ID, 'missed', '555-0777'])
      ])
    );
    expect(JSON.stringify(written.filter((params) => params.includes('CID_CALLER')))).not.toContain(
      '555-0888'
    );
    expect(JSON.stringify(emitCalls().filter(([, dest]) => dest === 1))).not.toContain('555-0888');
  });

  it('forwards nobody for a caller who hung up while the target was being synced', async () => {
    rows.set(BURNER_ID, '555-0777');
    bridge.held.set('555-0888', 2);
    let settle!: () => void;
    numberSync.run.mockImplementation(
      (src: number) =>
        new Promise<unknown>((resolve) => {
          if (src !== 2) return resolve(null);
          settle = () => {
            rows.set(TARGET_PHONE_ID, '555-0888');
            resolve('555-0888');
          };
        })
    );
    registerNumber(LINE, { onCall: () => ({ action: 'forward', source: 2 }) as const }, 'taxi');

    const pending = placeCall(1, LINE);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await fire(END, 1);
    settle();

    await expect(pending).resolves.toBe('placed');
    expect(incomingCalls()).toEqual([]);
    expect([isInCall(1), isInCall(2)]).toEqual([false, false]);
  });
});

/**
 * MICA-339 F8: a call id is the call's pma-voice channel, which any client can join, so it
 * comes from `node:crypto` over 31 bits rather than `Math.random` over 900,000 values, and no
 * two live calls ever share one.
 */
describe('call ids are not guessable and never shared (MICA-339)', () => {
  const callIds = () =>
    incomingCalls().map(([, , payload]) => (payload as { callId: number }).callId);

  afterEach(() => {
    randomQueue.bytes = [];
    vi.restoreAllMocks();
  });

  it('never asks Math.random, and stays a positive int32', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);

    await fire(START, 1, '555-0002');
    injectIncomingCall(3, '5550100');

    const ids = callIds();
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) {
      expect(Number.isInteger(id)).toBe(true);
      expect(id).toBeGreaterThan(0);
      expect(id).toBeLessThanOrEqual(2 ** 31 - 1);
    }
    expect(random).not.toHaveBeenCalled();
  });

  it('draws again rather than reuse an id a live call holds', async () => {
    const same = Uint8Array.of(0x12, 0x34, 0x56, 0x78);
    randomQueue.bytes = [same, same, Uint8Array.of(0, 0, 0, 0), Uint8Array.of(0, 0, 0, 9)];

    await fire(START, 1, '555-0002');
    injectIncomingCall(3, '5550100');

    // The second draw collided and the third was 0, pma-voice's "no call": both refused.
    expect(callIds()).toEqual([0x12345678, 9]);
    expect(__callById(0x12345678)?.caller).toBe(1);
    expect(__callById(9)?.target).toBe(3);
  });
});

/**
 * MICA-341: the call id is the call's pma-voice channel, and pma-voice's own
 * `pma-voice:setPlayerCall` net event adds any client to any channel with no check. So the
 * server puts both parties in and takes them out on every end path, and undoes a join into a
 * live call's channel that it did not make.
 */
describe('pma-voice channels are placed by the server (MICA-341)', () => {
  const JOIN = 'pma-voice:setPlayerCall';
  const channels = new Map<number, number>();
  let ready = true;
  const setCall = vi.fn((src: number, channel: number) => {
    if (channel === 0) channels.delete(src);
    else channels.set(src, channel);
  });

  beforeEach(() => {
    channels.clear();
    setCall.mockClear();
    ready = true;
    __setVoiceBackend({
      ready: () => ready,
      setCall,
      channelOf: (src) => channels.get(src) ?? 0,
      clearChannel: (src) => channels.delete(src)
    });
  });

  afterEach(() => {
    __setVoiceBackend();
    releaseResource('taxi');
    releaseResource('dispatch');
    vi.restoreAllMocks();
  });

  const acceptedId = (src: number): number => {
    const found = emitCalls().find(
      ([event, dest]) => event === 'mica:client:phone:accepted' && dest === src
    );
    if (!found) throw new Error(`no accepted for ${src}`);
    return (found[2] as { callId: number }).callId;
  };

  const connect = async (): Promise<number> => {
    await fire(START, 1, '555-0002');
    await fire(ANSWER, 2);
    return acceptedId(1);
  };

  /** Who the server has taken out of a channel since `setCall` was last cleared. */
  const leftBy = () => setCall.mock.calls.filter(([, ch]) => ch === 0).map(([src]) => src);

  describe('placing', () => {
    it('puts both parties in the call channel on answer, before either phone is told', async () => {
      await fire(START, 1, '555-0002');
      expect(setCall).not.toHaveBeenCalled();

      await fire(ANSWER, 2);
      const callId = acceptedId(1);

      expect(setCall.mock.calls).toEqual([
        [1, callId],
        [2, callId]
      ]);
      expect([channels.get(1), channels.get(2)]).toEqual([callId, callId]);
      // Placed, then told: both setCall calls land before the first `accepted` emit.
      const firstAccepted = (globalThis as any).emitNet.mock.invocationCallOrder[
        emitCalls().findIndex(([event]) => event === 'mica:client:phone:accepted')
      ];
      expect(Math.max(...setCall.mock.invocationCallOrder)).toBeLessThan(firstAccepted);
    });

    it('places nobody while a call only rings', async () => {
      await fire(START, 1, '555-0002');
      expect(channels.size).toBe(0);
    });

    it('places the target alone on the console test call, never source -1', async () => {
      injectIncomingCall(2, '5550100');
      await fire(ANSWER, 2);
      expect(setCall.mock.calls).toEqual([[2, acceptedId(2)]]);
    });

    it('places a line caller in the channel alone, as the client used to join it', async () => {
      registerNumber('5559999', { onCall: () => ({ action: 'accept' }) as const }, 'taxi');
      await placeCall(1, '5559999');
      expect(setCall.mock.calls).toEqual([[1, acceptedId(1)]]);
    });

    it('places the group call winner and the caller under the fresh id, never a loser', async () => {
      registerNumber(
        '5558888',
        { onCall: () => ({ action: 'ring', sources: [2, 3] }) as CallVerdict },
        'dispatch'
      );
      await placeCall(1, '5558888');
      await fire(ANSWER, 3);

      const callId = acceptedId(3);
      expect([channels.get(1), channels.get(3), channels.get(2)]).toEqual([
        callId,
        callId,
        undefined
      ]);
      expect(leftBy()).toEqual([2]);
    });

    it('still connects the call when pma-voice is not running', async () => {
      ready = false;
      await connect();
      expect(setCall).not.toHaveBeenCalled();
      expect(isInCall(1) && isInCall(2)).toBe(true);
    });
  });

  describe('removing, on every end path', () => {
    it.each([
      ['a hang-up by the caller', 1],
      ['a hang-up by the target, or a battery drain, both phone:end from 2', 2]
    ])('%s takes both parties out', async (_, ender) => {
      await connect();
      setCall.mockClear();

      await fire(END, ender);

      expect(leftBy().toSorted()).toEqual([1, 2]);
      expect(channels.size).toBe(0);
    });

    it('a decline takes both out of whatever they were in', async () => {
      await fire(START, 1, '555-0002');
      await fire(END, 2);
      expect(leftBy().toSorted()).toEqual([1, 2]);
    });

    it('a drop takes the survivor out, and leaves the departed to pma-voice', async () => {
      await connect();
      setCall.mockClear();

      await drop(2);

      expect(leftBy()).toEqual([1]);
      expect(channels.has(1)).toBe(false);
    });

    it('a forced end through endActiveCallFor takes both out', async () => {
      await connect();
      setCall.mockClear();

      endActiveCallFor(1);

      expect(leftBy().toSorted()).toEqual([1, 2]);
    });

    it('a line hanging up takes its caller out', async () => {
      registerNumber('5559999', { onCall: () => ({ action: 'accept' }) as const }, 'taxi');
      await placeCall(1, '5559999');
      setCall.mockClear();

      expect(endLineCall(acceptedId(1), 'taxi')).toBe('ended');
      expect(leftBy()).toEqual([1]);
    });

    it('resource stop takes every connected party out, and nobody else', async () => {
      await connect();
      injectIncomingCall(3, '5550100');
      setCall.mockClear();

      const stop = globalHandlers.get('onResourceStop');
      if (!stop) throw new Error('no onResourceStop handler');
      stop('some-other-resource');
      expect(setCall).not.toHaveBeenCalled();

      stop('mica');
      expect(leftBy().toSorted()).toEqual([1, 2]);
    });

    it('clears the state bag pma-voice rejoins from when it cannot be asked', async () => {
      const callId = await connect();
      ready = false;
      channels.set(1, callId);
      channels.set(2, callId);

      await fire(END, 1);

      expect(channels.size).toBe(0);
    });
  });

  describe('a join through pma-voice that the server did not make', () => {
    /** Drives the listener with pma-voice's handler running before or after it. */
    const join = async (src: number, channel: number, pmaVoiceFirst: boolean) => {
      (globalThis as any).source = src;
      const handler = handlers.get(JOIN);
      if (!handler) throw new Error(`no handler for ${JOIN}`);
      if (pmaVoiceFirst) channels.set(src, channel);
      handler(channel);
      if (!pmaVoiceFirst) channels.set(src, channel);
      await new Promise((resolve) => setTimeout(resolve, 0));
    };

    beforeEach(() => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    it.each([
      ['pma-voice ran first', true],
      ['pma-voice runs after micaOS', false]
    ])('takes an outsider back out of a live call (%s)', async (_, first) => {
      const callId = await connect();
      setCall.mockClear();

      await join(3, callId, first);

      expect(channels.has(3)).toBe(false);
      expect(setCall).toHaveBeenCalledWith(3, 0);
      // The parties stay where they are.
      expect([channels.get(1), channels.get(2)]).toEqual([callId, callId]);
    });

    it('lets a party rejoin its own call -- pma-voice restarting rejoins from the state bag', async () => {
      const callId = await connect();
      setCall.mockClear();

      await join(1, callId, true);

      expect(setCall).not.toHaveBeenCalled();
      expect(channels.get(1)).toBe(callId);
    });

    it('puts a party who hops into another call back in their own', async () => {
      const first = await connect();
      injectIncomingCall(3, '5550100');
      await fire(ANSWER, 3);
      const second = acceptedId(3);
      setCall.mockClear();

      await join(1, second, true);

      expect(setCall.mock.calls).toEqual([[1, first]]);
      expect(channels.get(1)).toBe(first);
    });

    it('refuses the ringing target, who was told the id before answering', async () => {
      await fire(START, 1, '555-0002');
      const { callId } = incomingCalls()[0][2] as { callId: number };

      await join(2, callId, true);

      expect(channels.has(2)).toBe(false);
    });

    it("leaves a channel alone that is no live call of micaOS's", async () => {
      await connect();
      setCall.mockClear();

      await join(3, 77, true);

      expect(setCall).not.toHaveBeenCalled();
      expect(channels.get(3)).toBe(77);
    });

    it("leaves an ended call's channel alone -- the id names nothing now", async () => {
      const callId = await connect();
      await fire(END, 1);
      setCall.mockClear();

      await join(3, callId, true);

      expect(setCall).not.toHaveBeenCalled();
    });
  });
});

/**
 * MICA-477: a phone taken while a call is going ends the call, through the hang-up's own
 * teardown. Since MICA-474 a confiscated phone was not rung, but a call already ringing or
 * connected was left up, and the player went on talking on a phone they no longer held. Each
 * case is held to what `phone:end` from that side does: both parties told `ended`, both taken
 * out of the voice channel, and a row for each side.
 */
describe('a phone taken mid-call ends the call (MICA-477)', () => {
  const setCall = vi.fn();
  const channels = new Map<number, number>();

  beforeEach(() => {
    channels.clear();
    setCall.mockReset();
    setCall.mockImplementation((src: number, channel: number) => {
      if (channel === 0) channels.delete(src);
      else channels.set(src, channel);
    });
    __setVoiceBackend({
      ready: () => true,
      setCall,
      channelOf: (src) => channels.get(src) ?? 0,
      clearChannel: (src) => channels.delete(src)
    });
  });

  afterEach(() => {
    __setVoiceBackend();
    installTestPhone();
  });

  /** The phone-state hook, as `lib/deviceItem.ts` runs it on the client's inventory relay. */
  const phoneStateChanged = (src: number) => {
    const subscriber = __phoneStateSubscribers().find(({ name }) => name === 'phone-call');
    expect(subscriber, 'Phone.ts subscribes to phone-state changes').toBeDefined();
    subscriber!.run(src);
  };
  const confiscate = (src: number) => recordDeviceEnabled(src, 'phone', false);
  const takeItem = (src: number) => {
    refusePhone();
    phoneStateChanged(src);
  };
  const connected = async () => {
    await fire(START, 1, '555-0002');
    await fire(ANSWER, 2);
    (globalThis as any).emitNet.mockClear();
    dbMock.insert.mockClear();
    setCall.mockClear();
  };
  const ringing = async () => {
    await fire(START, 1, '555-0002');
    (globalThis as any).emitNet.mockClear();
    dbMock.insert.mockClear();
    setCall.mockClear();
  };

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  /** Copied: `mock.calls` is a live array the next case's setup would go on writing into. */
  const snapshot = () => ({
    ended: endedCalls().map((call) => [...call]),
    rows: createCalls().map(([, params]) => [params[0], params[2]]),
    voice: setCall.mock.calls.map((call) => [...call])
  });

  /** What the same side's hang-up does, on a fresh call of the same kind. */
  const hangUpOutcome = async (setup: () => Promise<void>, side: number) => {
    await setup();
    await fire(END, side);
    const outcome = snapshot();
    __resetCalls();
    return outcome;
  };
  const outcomeOf = async (setup: () => Promise<void>, take: () => void | Promise<void>) => {
    await setup();
    await take();
    await settle();
    return snapshot();
  };

  for (const [what, setup, kinds] of [
    ['connected', connected, ['outgoing', 'incoming']],
    ['ringing', ringing, ['outgoing', 'missed']]
  ] as const) {
    for (const [side, label] of [
      [1, 'caller'],
      [2, 'target']
    ] as const) {
      it(`ends a ${what} call when the ${label}'s phone is confiscated, as their hang-up does`, async () => {
        const hangUp = await hangUpOutcome(setup, side);
        const taken = await outcomeOf(setup, () => confiscate(side));

        expect(taken.ended).toEqual([
          ['mica:client:phone:ended', 1],
          ['mica:client:phone:ended', 2]
        ]);
        expect(taken.rows).toEqual([
          ['CID_CALLER', kinds[0]],
          ['CID_TARGET', kinds[1]]
        ]);
        expect(taken).toEqual(hangUp);
        expect([isInCall(1), isInCall(2)]).toEqual([false, false]);
      });

      it(`ends a ${what} call when the phone item leaves the ${label}'s inventory`, async () => {
        const hangUp = await hangUpOutcome(setup, side);
        const taken = await outcomeOf(setup, () => takeItem(side));

        expect(taken).toEqual(hangUp);
        expect([isInCall(1), isInCall(2)]).toEqual([false, false]);
      });
    }
  }

  it('takes both parties of a connected call out of the voice channel', async () => {
    await connected();
    expect(channels.size).toBe(2);
    confiscate(2);
    expect(setCall.mock.calls).toEqual([
      [1, 0],
      [2, 0]
    ]);
    expect(channels.size).toBe(0);
  });

  it('writes the duration a connected call ran', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await fire(START, 1, '555-0002');
      await fire(ANSWER, 2);
      dbMock.insert.mockClear();
      vi.setSystemTime(Date.now() + 42_000);
      confiscate(1);
      await settle();
      expect(createCalls().map(([, params]) => params.includes(42))).toEqual([true, true]);
    } finally {
      vi.useRealTimers();
    }
  });

  // Review: a dial holds no key while it asks whether the target blocked the caller, so a
  // confiscation inside that await has no call to end. The dial must notice it afterwards.
  it('refuses a dial whose phone is confiscated while it asks about a block', async () => {
    dbMock.scalar.mockImplementationOnce(async () => {
      confiscate(1);
      return null;
    });
    await fire(START, 1, '555-0002');

    const sent = emitCalls().map(([event, dest]) => [event, dest]);
    expect(sent).not.toContainEqual(['mica:client:phone:incoming', 2]);
    expect(sent).toContainEqual(['mica:client:phone:failed', 1]);
    expect([isInCall(1), isInCall(2)]).toEqual([false, false]);
    await fire(ANSWER, 2);
    expect(sent.some(([event]) => event === 'mica:client:phone:accepted')).toBe(false);
    expect(emitCalls().some(([event]) => event === 'mica:client:phone:accepted')).toBe(false);
  });

  it('places the same dial when nothing is taken during the block check (the twin)', async () => {
    dbMock.scalar.mockImplementationOnce(async () => null);
    await fire(START, 1, '555-0002');
    expect(emitCalls().map(([event, dest]) => [event, dest])).toContainEqual([
      'mica:client:phone:incoming',
      2
    ]);
  });

  // The twins: each of these must leave the call exactly as it was.
  it('leaves the call up when the phone is still in hand after an inventory change', async () => {
    await connected();
    phoneStateChanged(2);
    phoneStateChanged(1);
    expect(endedCalls()).toEqual([]);
    expect([isInCall(1), isInCall(2)]).toEqual([true, true]);
  });

  it('leaves the call up when only the tablet is confiscated, or the phone is returned', async () => {
    await connected();
    recordDeviceEnabled(2, 'tablet', false);
    recordDeviceEnabled(2, 'phone', true);
    expect(endedCalls()).toEqual([]);
    expect([isInCall(1), isInCall(2)]).toEqual([true, true]);
  });

  it("leaves somebody else's call up", async () => {
    await connected();
    confiscate(3);
    takeItem(3);
    expect(endedCalls()).toEqual([]);
    expect([isInCall(1), isInCall(2)]).toEqual([true, true]);
  });

  it('leaves the call up, and says so, when the inventory count throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await connected();
    // After the call is up: placing and answering fail closed on a count that throws.
    __setDeviceResolvers({
      forRequest: async () => TEST_PHONE_ID,
      forCitizen: async () => TEST_PHONE_ID,
      deviceInHand: () => {
        throw new Error('inventory export missing');
      }
    });
    phoneStateChanged(2);
    expect(endedCalls()).toEqual([]);
    expect(isInCall(2)).toBe(true);
    expect(String(vi.mocked(console.error).mock.calls.at(-1)?.[0])).toContain('left up');
  });
});
