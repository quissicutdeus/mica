// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { dbMock, bridgeMock } = vi.hoisted(() => ({
  dbMock: { query: vi.fn(), insert: vi.fn(), update: vi.fn(), scalar: vi.fn(), single: vi.fn() },
  bridgeMock: {
    getPlayer: vi.fn(),
    getAllPlayers: vi.fn(() => ({})),
    getCitizenId: vi.fn(),
    // The push path resolves a recipient to a live source; undefined is "offline", which
    // is the case these assertions mostly want anyway.
    getSourceByCitizenId: vi.fn((_citizenid: string): number | null | undefined => undefined),
    getPlayerByPhone: vi.fn(() => undefined),
    getPlayerPhone: vi.fn(),
    // The offline half of `PlayerDirectory`. It used to query `players` here directly, so
    // these cases drove it through `dbMock.single`; MICA-150 moved it behind the bridge,
    // because which table an offline player lives in is a framework question and ESX keeps
    // them in `users(identifier)`. Nobody is offline-resolvable unless a case says so.
    findOfflineByCitizenId: vi.fn(async () => null),
    findOfflineByPhone: vi.fn(async () => null),
    registerUsableItem: vi.fn(),
    // `HasPhoneItem` counts through this; `null` is "no inventory can count".
    countItem: vi.fn((): number | null => 0)
  }
}));
vi.mock('../lib/Database', () => ({ Database: dbMock }));
// `detectFramework` is read by `phoneItemName` only while `mica_phone_item` is set.
vi.mock('../lib/FrameworkBridge', () => ({
  FrameworkBridge: bridgeMock,
  detectFramework: () => 'qb'
}));
// The Messages service does the writing; what is under test here is the boundary in front
// of it -- argument checks, the refusals, the rate limit. `sendFromLine.test.ts` has the rest.
const sendFromLine = vi.hoisted(() =>
  vi.fn(async () => ({ conversationId: 1, messageId: 2, delivered: false }))
);
/**
 * Which tablet `services/Devices.ts` has cached as in use, for the MICA-337 cases: `undefined`
 * leaves the real cache answering, which every other case here relies on.
 */
const tabletInUse = vi.hoisted(() => ({ id: undefined as string | null | undefined }));
vi.mock('../services/Devices', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/Devices')>();
  return {
    ...actual,
    activeDeviceIdOf: (src: number, kind: 'phone' | 'tablet') =>
      kind === 'tablet' && tabletInUse.id !== undefined
        ? tabletInUse.id
        : actual.activeDeviceIdOf(src, kind)
  };
});
vi.mock('../services/Messages', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/Messages')>()),
  sendFromLine
}));
// The number sync (MICA-346). A phone here has its number row or none, and no sync writes one.
vi.mock('../services/PhoneNumbers', () => ({ syncNumber: vi.fn(async () => null) }));

import { registerPublicApi } from '../lib/publicApi';
import {
  publishedExport,
  publishedExports,
  MICA_API_VERSION,
  __resetExportRateLimits
} from '../lib/exports';
import { lookupLine, registerNumber, releaseResource } from '../lib/numberRegistry';
import { __resetCalls, endActiveCallFor } from '../services/Phone';
import { callAsResource } from './invokingResource';
import { __resetLockState, isDeviceLocked } from '../lib/LockState';
import { __resetOpenState } from '../lib/PhoneOpenState';
import { __resetDeviceEnabledState, isDeviceConfiscated } from '../lib/DeviceEnabledState';
import { __resetBatteryState, currentCharge } from '../services/Battery';
// Publishes `PostToDarkChat` beside its service (MICA-254); `darkchat.test.ts` drives it.
import '../services/DarkchatMessages';
// Publishes `TriggerHodlrJump` beside the market (MICA-148); `HodlrMarket.test.ts` drives it.
import '../services/HodlrMarket';
import { __setDeviceResolvers } from '../lib/deviceIdentity';
import { __resetDeviceState, NoSuchCharacterError, resolvePhone } from '../services/Devices';
import { PlayerFacingError } from '../lib/errors';
import { installTestPhone, TEST_PHONE_ID, TEST_TABLET_ID } from './phoneStub';

const SRC = 7;
const CID = 'ABC12345';

/**
 * The public surface, pinned.
 *
 * This is `routes.test.ts`'s job one layer out. These names are called from other people's
 * resources, so a rename is a break in somebody else's script that no micaOS test would
 * otherwise notice — and the person who finds out is a server owner reading an error in
 * production.
 *
 * It can run at all because `publish` records every name whether or not `exports` is
 * callable. Under Vitest it is not: the host supplies a non-callable `exports` binding
 * that shadows the global stub, which is the same thing that forced `Mail.ts` to guard its
 * original registration.
 */
beforeEach(() => {
  vi.clearAllMocks();
  bridgeMock.getPlayer.mockReturnValue({ citizenid: CID, source: SRC, setMeta: vi.fn() });
  bridgeMock.getSourceByCitizenId.mockReturnValue(undefined);
  // A connected player has a phone by default; tests of the "no phone" gap override this.
  bridgeMock.getPlayerPhone.mockReturnValue('555-0100');
  // And dials nobody by default; `vi.clearAllMocks` keeps a return value a case set.
  bridgeMock.getPlayerByPhone.mockReturnValue(undefined);
  dbMock.query.mockResolvedValue([]);
  // The phone in their hand carries 555-0100 in its own number row, which is where a call
  // reads its number from on qb (MICA-346). Every other single-row read finds nothing.
  dbMock.single.mockImplementation(async (sql: string) =>
    String(sql).includes('`mica_phone_numbers`') && /WHERE `device_id` = \?/.test(String(sql))
      ? { id: 1, citizenid: CID, number: '555-0100', status: 'active' }
      : null
  );
  __resetExportRateLimits();
  // `CreateCall` cases below register a line and leave a player on a call; a later case
  // must inherit neither. `releaseResource` rather than `__resetRegistry`, which would also
  // unhook the `onLineReleased` handler `Phone.ts` installs at import.
  __resetCalls();
  releaseResource('test-resource');
  // `SetPhoneEnabled(SRC, false)` below would otherwise leave SRC unringable (MICA-474).
  __resetDeviceEnabledState();
  (globalThis as any).emitNet = vi.fn();
  registerPublicApi();
});

describe('the public export surface', () => {
  it('publishes exactly the documented names', () => {
    // Adding one here is a deliberate act. Removing or renaming one breaks a caller.
    expect(publishedExports()).toEqual([
      'AddBatteryCharge',
      'AddContact',
      'AddDeadZone',
      'AddMedia',
      'BuildDeepLink',
      'ClearGlobalSignal',
      'CreateCall',
      'EndLineCall',
      'GetApiVersion',
      'GetBatteryLevel',
      'GetCitizenId',
      'GetCitizenIdFromSource',
      'GetEmergencyNumber',
      'GetPhoneNumber',
      'GetSignal',
      'GetSourceFromNumber',
      'HasPhoneItem',
      'IsInCall',
      'IsPhoneLocked',
      'IsPhoneOpen',
      'LockPhone',
      'OpenApp',
      'PostToDarkChat',
      'PushToApp',
      'RegisterNumber',
      'RegisterService',
      'RemoveDeadZone',
      'SendInvoice',
      'SendMessage',
      'SendNotification',
      'SendSystemEmail',
      'SetBatteryLevel',
      'SetCharging',
      'SetGlobalSignal',
      'SetPhoneEnabled',
      'SetSignal',
      'TriggerHodlrJump',
      'UnlockPhone',
      'UnregisterNumber',
      'UnregisterService'
    ]);
  });

  it('reports a version a caller can branch on', () => {
    const result = publishedExport('GetApiVersion')!();
    expect(result).toEqual({ ok: true, value: MICA_API_VERSION });
  });

  it('never throws across the boundary', () => {
    // An exception propagates into the *caller's* resource and takes down a script that
    // did nothing wrong. Every export is wrapped; this proves the wrapper, by handing one
    // arguments that reach code expecting otherwise.
    for (const name of publishedExports()) {
      if (name === 'SendSystemEmail') continue; // pre-existing signature, returns null
      expect(() => (publishedExport(name) as Function)(undefined, undefined), name).not.toThrow();
    }
  });

  it('answers a bad call with a reason rather than a bare false', () => {
    // A `false` that cannot distinguish "player offline" from "micaOS has not started" is
    // unusable from the calling script.
    const result = publishedExport('SendNotification')!(undefined, undefined) as any;
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('invalid_args');
    expect(typeof result.message).toBe('string');
  });
});

const send = (options: unknown, citizenid: unknown = CID) =>
  publishedExport('SendNotification')!(citizenid, options) as any;

describe('SendMessage', () => {
  const text = (message: unknown, citizenid: unknown = CID) =>
    publishedExport('SendMessage')!(citizenid, message) as Promise<any>;
  const cab = { from: { name: 'Downtown Cab', number: '5550199' }, body: 'Your ride is here.' };

  it('hands a well-formed text to Messages and answers with where it landed', async () => {
    const result = await text(cab);
    expect(result).toEqual({
      ok: true,
      value: { conversationId: 1, messageId: 2, delivered: false }
    });
    expect(sendFromLine).toHaveBeenCalledWith(
      CID,
      { name: 'Downtown Cab', number: '5550199', blockable: true },
      'Your ride is here.',
      undefined
    );
  });

  /**
   * MICA-278. A player who blocked the sending number gets no push, unless the number is a
   * line registered `blockable: false` — by the resource sending now. `Messages` acts on the
   * flag (`sendFromLine.test.ts`); deciding it is this boundary's job.
   */
  describe('blockable (MICA-278)', () => {
    const LINE = '5550199';
    const sentBlockable = () =>
      (sendFromLine.mock.calls.at(-1) as unknown as [string, { blockable?: boolean }])[1].blockable;
    const onCall = () => ({ action: 'reject' }) as const;

    it('passes blockable: false for a line the sending resource registered that way', async () => {
      registerNumber(LINE, { onCall, blockable: false }, 'test-resource');
      // Asked only during the synchronous part of the call, as FiveM does: SendMessage awaits
      // twice before it needs the answer, so it has to have read it first.
      expect((await callAsResource('test-resource', () => text(cab))).ok).toBe(true);
      expect(sentBlockable()).toBe(false);
    });

    it("never borrows another resource's blockable: false", async () => {
      registerNumber(LINE, { onCall, blockable: false }, 'dispatch');
      try {
        expect((await callAsResource('spammer', () => text(cab))).ok).toBe(true);
        expect(sentBlockable()).toBe(true);
      } finally {
        releaseResource('dispatch');
      }
    });

    it('keeps a blockable line, and an unregistered number, blockable', async () => {
      expect((await text(cab)).ok).toBe(true);
      expect(sentBlockable()).toBe(true);
      registerNumber(LINE, { onCall }, 'test-resource');
      expect((await text(cab)).ok).toBe(true);
      expect(sentBlockable()).toBe(true);
    });
  });

  it('requires a citizenid, a sender and a body', async () => {
    expect((await text(cab, '')).reason).toBe('invalid_args');
    expect((await text({ body: 'hi' })).reason).toBe('invalid_args');
    expect((await text({ from: {}, body: 'hi' })).reason).toBe('invalid_args');
    expect((await text({ from: { name: 'Cab' }, body: '   ' })).reason).toBe('invalid_args');
    expect(sendFromLine).not.toHaveBeenCalled();
  });

  it('takes a name alone or a number alone, and refuses a number that is not a string', async () => {
    expect((await text({ from: { name: 'Downtown Cab' }, body: 'hi' })).ok).toBe(true);
    expect((await text({ from: { number: '5550199' }, body: 'hi' })).ok).toBe(true);
    // From Lua this mistake is easy to make and silent to read, the same as RegisterNumber.
    expect((await text({ from: { number: 5550199 }, body: 'hi' })).reason).toBe('invalid_args');
  });

  it('refuses a number a character holds rather than speak in their name', async () => {
    // `readCitizenIdByNumber` answers from `mica_phone_numbers` through `Database.single`.
    dbMock.single.mockResolvedValueOnce({ citizenid: 'SOMEBODY' });
    const result = await text(cab);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('number_in_use');
    expect(sendFromLine).not.toHaveBeenCalled();
  });

  it('refuses a recipient nobody has heard of, online or off', async () => {
    bridgeMock.getSourceByCitizenId.mockReturnValue(null);
    bridgeMock.getPlayer.mockReturnValue(null);
    const result = await text(cab, 'NOBODY');
    expect(result.reason).toBe('unknown_player');
  });

  it('is rate limited per calling resource, invalid calls included', async () => {
    for (let i = 0; i < 120; i += 1) {
      expect((await text(undefined, undefined)).reason).toBe('invalid_args');
    }
    const result = await text(cab);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('rate_limited');
    expect(result.message).toContain('test-resource');
    expect(sendFromLine).not.toHaveBeenCalled();
  });
});

describe('SendNotification', () => {
  it('accepts a real micaOS app id', () => {
    expect(send({ app: 'mail', title: 'Hi', body: 'there' }).ok).toBe(true);
  });

  it('refuses an app micaOS does not have', () => {
    // Nothing validated `app` at any layer before this. An external caller makes it worth
    // closing: an invented id gets its own group in the shade and tells nobody anything.
    const result = send({ app: 'definitely_not_an_app', title: 'Hi', body: '' });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/ext_/);
  });

  it('requires a label for an ext_ id, and refuses one for a real app', () => {
    expect(send({ app: 'ext_towing', title: 'Hi', body: '' }).ok).toBe(false);
    expect(send({ app: 'ext_towing', sourceLabel: 'Tow Co', title: 'Hi', body: '' }).ok).toBe(true);
    // A real app already has a name in its manifest; a second one would let a caller
    // relabel Mail.
    expect(send({ app: 'mail', sourceLabel: 'Not Mail', title: 'Hi', body: '' }).ok).toBe(false);
  });

  it('refuses a deep link that does not parse', () => {
    // Refused rather than dropped: the caller believes tapping goes somewhere, and
    // silently landing on the app's home screen is a failure this codebase already paid
    // for once.
    expect(send({ app: 'mail', title: 'Hi', body: '', deepLink: 'mail/12' }).ok).toBe(false);
    expect(send({ app: 'mail', title: 'Hi', body: '', deepLink: 'mail?mailId=1' }).ok).toBe(true);
  });

  it('requires a citizenid and a title', () => {
    expect(send({ app: 'mail', title: 'Hi', body: '' }, '').ok).toBe(false);
    expect(send({ app: 'mail', title: '   ', body: '' }).ok).toBe(false);
  });

  it('treats an offline recipient as success', () => {
    // The row is written either way and they see it when they next open the phone. Only
    // the toast did not happen, and `delivered` is what says so.
    const result = send({ app: 'mail', title: 'Hi', body: 'there' });
    expect(result.ok).toBe(true);
    expect(result.value).toHaveProperty('delivered');
  });
});

describe('battery exports', () => {
  it('refuses a source with no loaded character, distinguishably', async () => {
    bridgeMock.getPlayer.mockReturnValue(undefined);
    const result = (await publishedExport('SetBatteryLevel')!(SRC, 50)) as any;
    expect(result).toMatchObject({ ok: false, reason: 'unknown_player' });
  });

  it('refuses a source that is not a player id', async () => {
    const result = (await publishedExport('SetBatteryLevel')!('not a source', 50)) as any;
    expect(result).toMatchObject({ ok: false, reason: 'invalid_args' });
  });

  it('clamps rather than rejecting an out-of-range level', async () => {
    // The request is legitimate; only the number is not — the same call the `micacharge`
    // command already makes.
    expect(((await publishedExport('SetBatteryLevel')!(SRC, 500)) as any).value).toBe(100);
    expect(((await publishedExport('SetBatteryLevel')!(SRC, -20)) as any).value).toBe(0);
  });

  it('drains on a negative delta', async () => {
    dbMock.query.mockResolvedValue([{ id: 1, citizenid: CID, level: 40 }]);
    const result = (await publishedExport('AddBatteryCharge')!(SRC, -15)) as any;
    expect(result.value).toBe(25);
  });

  /**
   * MICA-326: a read error answered 100, so a caller read a full battery nobody had read, and
   * `AddBatteryCharge` added its delta to that 100 and wrote the sum over the saved charge.
   */
  describe('when the table cannot be read (MICA-326)', () => {
    let quiet: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
      dbMock.query.mockRejectedValue(new Error('connection lost'));
    });
    afterEach(() => quiet.mockRestore());

    it('GetBatteryLevel answers internal_error rather than a full battery', async () => {
      const result = (await publishedExport('GetBatteryLevel')!(SRC)) as any;
      expect(result).toMatchObject({ ok: false, reason: 'internal_error' });
    });

    it('AddBatteryCharge writes nothing rather than adding to a guessed 100', async () => {
      const result = (await publishedExport('AddBatteryCharge')!(SRC, -15)) as any;
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(result).toMatchObject({ ok: false, reason: 'internal_error' });
      expect(dbMock.update).not.toHaveBeenCalled();
      expect(dbMock.insert).not.toHaveBeenCalled();
    });

    it('still answers the saved charge once the read works', async () => {
      dbMock.query.mockResolvedValue([{ id: 1, citizenid: CID, level: 12 }]);
      expect(await publishedExport('GetBatteryLevel')!(SRC)).toMatchObject({ ok: true, value: 12 });
    });
  });

  it('pushes charging to the client rather than topping the battery up', () => {
    // The drain loop is client-side; repeated top-ups from here would fight it instead of
    // joining it.
    const result = publishedExport('SetCharging')!(SRC, true) as any;
    expect(result.ok).toBe(true);
    expect(globalThis.emitNet).toHaveBeenCalledWith('mica:client:battery:charging', SRC, true);
  });
});

const addMedia = (media: unknown, citizenid: unknown = CID) =>
  publishedExport('AddMedia')!(citizenid, media) as Promise<any>;

describe('AddMedia', () => {
  beforeEach(() => {
    dbMock.insert.mockResolvedValue(77);
  });

  it('accepts a hotlinked gif and returns its row id', async () => {
    // The camera can only ever produce a `photo`, so before this export the six other
    // kinds the table understands had no way to exist at all.
    const result = await addMedia({ kind: 'gif', url: 'https://x.test/a.gif' });
    expect(result).toMatchObject({ ok: true, value: { id: 77 } });
  });

  it('refuses a kind the table does not have', async () => {
    expect((await addMedia({ kind: 'hologram', url: 'https://x.test/a.gif' })).ok).toBe(false);
  });

  it('refuses a row with nothing to show', async () => {
    // Neither bytes nor a url renders as a placeholder forever, which is worse than
    // refusing the call.
    expect((await addMedia({ kind: 'photo' })).ok).toBe(false);
  });

  it('refuses a url or thumbnail that could execute', async () => {
    // `url` is `clientWritable: false`, so this export is the only way a value reaches the
    // column — which makes it the right place to refuse a scheme rather than trusting
    // every future consumer to re-check.
    expect((await addMedia({ kind: 'gif', url: 'javascript:alert(1)' })).ok).toBe(false);
    expect(
      (await addMedia({ kind: 'video', url: 'https://x.test/v.mp4', thumbnail: 'javascript:1' })).ok
    ).toBe(false);
  });

  it('writes under the citizenid it was given', async () => {
    await addMedia({ kind: 'gif', url: 'https://x.test/a.gif' }, 'OTHER99');
    const params = dbMock.insert.mock.calls[0][1] as unknown[];
    expect(params).toContain('OTHER99');
  });

  it('requires a citizenid', async () => {
    expect((await addMedia({ kind: 'gif', url: 'https://x.test/a.gif' }, '')).ok).toBe(false);
  });
});

const addContact = (contact: unknown, citizenid: unknown = CID) =>
  publishedExport('AddContact')!(citizenid, contact) as Promise<any>;

describe('AddContact', () => {
  beforeEach(() => {
    dbMock.insert.mockResolvedValue(42);
  });

  it('accepts a contact and returns its row id', async () => {
    const result = await addContact({ firstname: 'Dispatch', phone: '555-0100' });
    expect(result).toMatchObject({ ok: true, value: { id: 42 } });
  });

  it('requires a firstname and a phone', async () => {
    expect((await addContact({ phone: '555-0100' })).ok).toBe(false);
    expect((await addContact({ firstname: 'Dispatch' })).ok).toBe(false);
  });

  it('writes under the citizenid it was given', async () => {
    await addContact({ firstname: 'Dispatch', phone: '555-0100' }, 'OTHER99');
    const params = dbMock.insert.mock.calls[0][1] as unknown[];
    expect(params).toContain('OTHER99');
  });

  it('requires a citizenid', async () => {
    expect((await addContact({ firstname: 'Dispatch', phone: '555-0100' }, '')).ok).toBe(false);
  });
});

/**
 * MICA-440 review: no phone is created for a character who does not exist, and the two exports
 * that write on a citizenid's behalf say so as `SendMessage` and `SendInvoice` do —
 * `unknown_player` — rather than `internal_error` with a stack in the log for a caller's mistake.
 */
describe('AddMedia and AddContact for a character who does not exist', () => {
  const GONE = 'GONE0001';
  const UNKNOWN = {
    ok: false,
    reason: 'unknown_player',
    message: 'No character with that citizenid.'
  };
  /** The phone resolver as `services/Devices.ts` answers a citizen with `refusal`. */
  const refusing = (refusal: (citizenid: string) => Error) =>
    __setDeviceResolvers({
      forRequest: async () => TEST_PHONE_ID,
      forCitizen: async (citizenid) => {
        throw refusal(citizenid);
      },
      deviceInHand: () => undefined
    });

  let errors: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    installTestPhone();
    errors.mockRestore();
  });

  it('answers unknown_player, writes nothing, and logs nothing', async () => {
    refusing((citizenid) => new NoSuchCharacterError(citizenid, 'phone'));
    const inserts = dbMock.insert.mock.calls.length;

    expect(await addMedia({ kind: 'gif', url: 'https://x.test/a.gif' }, GONE)).toEqual(UNKNOWN);
    expect(await addContact({ firstname: 'Dispatch', phone: '555-0100' }, GONE)).toEqual(UNKNOWN);

    expect(dbMock.insert.mock.calls.length).toBe(inserts);
    expect(errors).not.toHaveBeenCalled();
  });

  it('still answers any other failure as internal_error (the positive twin)', async () => {
    refusing(() => new Error('connection lost'));

    expect((await addMedia({ kind: 'gif', url: 'https://x.test/a.gif' }, GONE)).reason).toBe(
      'internal_error'
    );
    expect((await addContact({ firstname: 'Dispatch', phone: '555-0100' }, GONE)).reason).toBe(
      'internal_error'
    );
    expect(errors).toHaveBeenCalled();
  });
});

describe('phone-directory exports', () => {
  it('GetPhoneNumber resolves a citizenid to a phone', async () => {
    // null, not undefined: `PlayerDirectory.resolve` treats only `null` as "offline" and
    // falls through to the offline lookup this test is exercising.
    bridgeMock.getSourceByCitizenId.mockReturnValue(null);
    bridgeMock.findOfflineByCitizenId.mockResolvedValue({
      citizenid: CID,
      firstname: 'Ada',
      lastname: 'Lovelace',
      phone: '555-0100'
    } as any);
    const result = (await publishedExport('GetPhoneNumber')!(CID)) as any;
    expect(result).toMatchObject({ ok: true, value: '555-0100' });
  });

  it('GetPhoneNumber refuses an unknown citizenid', async () => {
    bridgeMock.getSourceByCitizenId.mockReturnValue(null);
    bridgeMock.findOfflineByCitizenId.mockResolvedValue(null);
    const result = (await publishedExport('GetPhoneNumber')!('nobody')) as any;
    expect(result).toMatchObject({ ok: false, reason: 'unknown_player' });
  });

  it('GetCitizenId resolves a phone to a citizenid', async () => {
    bridgeMock.findOfflineByPhone.mockResolvedValue({
      citizenid: CID,
      firstname: null,
      lastname: null,
      phone: '555-0100'
    } as any);
    const result = (await publishedExport('GetCitizenId')!('555-0100')) as any;
    expect(result).toMatchObject({ ok: true, value: CID });
  });

  it('GetCitizenId refuses an unknown phone', async () => {
    bridgeMock.findOfflineByPhone.mockResolvedValue(null);
    const result = (await publishedExport('GetCitizenId')!('555-9999')) as any;
    expect(result).toMatchObject({ ok: false, reason: 'unknown_player' });
  });
});

describe('GetEmergencyNumber (MICA-64)', () => {
  it('defaults to 911', () => {
    const result = publishedExport('GetEmergencyNumber')!() as any;
    expect(result).toEqual({ ok: true, value: '911' });
  });

  it('reflects an operator-configured convar', () => {
    const previous = (globalThis as any).GetConvar;
    (globalThis as any).GetConvar = (name: string, fallback: string) =>
      name === 'mica_emergency_number' ? '112' : fallback;

    const result = publishedExport('GetEmergencyNumber')!() as any;
    (globalThis as any).GetConvar = previous;

    expect(result).toEqual({ ok: true, value: '112' });
  });
});

describe('phone-state exports', () => {
  it('IsPhoneOpen defaults to closed for a source never heard from', () => {
    const result = publishedExport('IsPhoneOpen')!(SRC) as any;
    expect(result).toMatchObject({ ok: true, value: false });
  });

  it('IsPhoneOpen refuses a source that is not connected', () => {
    bridgeMock.getPlayer.mockReturnValue(undefined);
    const result = publishedExport('IsPhoneOpen')!(SRC) as any;
    expect(result).toMatchObject({ ok: false, reason: 'unknown_player' });
  });

  it('SetPhoneEnabled pushes to the client', () => {
    const result = publishedExport('SetPhoneEnabled')!(SRC, false) as any;
    expect(result.ok).toBe(true);
    expect(globalThis.emitNet).toHaveBeenCalledWith('mica:client:shell:setEnabled', SRC, false);
  });

  it('SetPhoneEnabled keeps what it said on the server, which a call reads (MICA-474)', () => {
    publishedExport('SetPhoneEnabled')!(SRC, false);
    expect(isDeviceConfiscated(SRC, 'phone')).toBe(true);
    // Anything but `true` confiscates, as the push reads it.
    publishedExport('SetPhoneEnabled')!(SRC, true);
    expect(isDeviceConfiscated(SRC, 'phone')).toBe(false);
    publishedExport('SetPhoneEnabled')!(SRC, 'yes');
    expect(isDeviceConfiscated(SRC, 'phone')).toBe(true);

    // A refused call keeps nothing: not connected, or not a device.
    publishedExport('SetPhoneEnabled')!(SRC, true, 'phnoe');
    expect(isDeviceConfiscated(SRC, 'phone')).toBe(true);
    bridgeMock.getPlayer.mockReturnValue(undefined);
    publishedExport('SetPhoneEnabled')!(SRC, true);
    expect(isDeviceConfiscated(SRC, 'phone')).toBe(true);
  });

  it('IsPhoneLocked defaults to unlocked for a source never heard from', () => {
    const result = publishedExport('IsPhoneLocked')!(SRC) as any;
    expect(result).toMatchObject({ ok: true, value: false });
  });

  it('IsPhoneLocked refuses a source that is not connected', () => {
    bridgeMock.getPlayer.mockReturnValue(undefined);
    const result = publishedExport('IsPhoneLocked')!(SRC) as any;
    expect(result).toMatchObject({ ok: false, reason: 'unknown_player' });
  });

  it('LockPhone pushes to the client and IsPhoneLocked then answers true', () => {
    const locked = publishedExport('LockPhone')!(SRC) as any;
    expect(locked.ok).toBe(true);
    expect(globalThis.emitNet).toHaveBeenCalledWith('mica:client:lockscreen:setLocked', SRC, true);

    const status = publishedExport('IsPhoneLocked')!(SRC) as any;
    expect(status).toMatchObject({ ok: true, value: true });
  });

  it('UnlockPhone pushes to the client and IsPhoneLocked then answers false', () => {
    publishedExport('LockPhone')!(SRC);
    const unlocked = publishedExport('UnlockPhone')!(SRC) as any;
    expect(unlocked.ok).toBe(true);
    expect(globalThis.emitNet).toHaveBeenCalledWith('mica:client:lockscreen:setLocked', SRC, false);

    const status = publishedExport('IsPhoneLocked')!(SRC) as any;
    expect(status).toMatchObject({ ok: true, value: false });
  });

  it('LockPhone refuses a source that is not connected', () => {
    bridgeMock.getPlayer.mockReturnValue(undefined);
    const result = publishedExport('LockPhone')!(SRC) as any;
    expect(result).toMatchObject({ ok: false, reason: 'unknown_player' });
  });

  it('OpenApp refuses an app micaOS does not have', () => {
    const result = publishedExport('OpenApp')!(SRC, 'not_an_app', {}) as any;
    expect(result).toMatchObject({ ok: false, reason: 'invalid_args' });
  });

  it('OpenApp pushes to the client for a known app', () => {
    const result = publishedExport('OpenApp')!(SRC, 'mail', { mailId: 1 }) as any;
    expect(result.ok).toBe(true);
    expect(globalThis.emitNet).toHaveBeenCalledWith('mica:client:shell:openApp', SRC, {
      appId: 'mail',
      props: { mailId: 1 }
    });
  });

  it('OpenApp refuses an app the owner disabled, with its own reason (MICA-234)', () => {
    const previous = globalThis.GetConvar;
    (globalThis as any).GetConvar = (name: string, fallback: string) =>
      name === 'mica_disabled_apps' ? 'mail' : fallback;
    try {
      const refused = publishedExport('OpenApp')!(SRC, 'mail', {}) as any;
      expect(refused).toMatchObject({ ok: false, reason: 'app_disabled' });
      expect(globalThis.emitNet).not.toHaveBeenCalled();

      // Another app is unaffected by the list.
      expect((publishedExport('OpenApp')!(SRC, 'contacts', {}) as any).ok).toBe(true);
    } finally {
      globalThis.GetConvar = previous;
    }
  });
});

/**
 * MICA-263: the phone-state exports take an optional trailing device. Absent is the phone,
 * which the block above pins unchanged; a named device is answered for that device alone;
 * anything else is refused, never read as the phone.
 */
describe('the device argument (MICA-263)', () => {
  const BAD = ['watch', 'PHONE', '', 0, true, {}, ['tablet']];
  const EXPORTS = [
    ['IsPhoneOpen', (d: unknown) => [SRC, d]],
    ['SetPhoneEnabled', (d: unknown) => [SRC, false, d]],
    ['LockPhone', (d: unknown) => [SRC, d]],
    ['UnlockPhone', (d: unknown) => [SRC, d]],
    ['IsPhoneLocked', (d: unknown) => [SRC, d]],
    ['OpenApp', (d: unknown) => [SRC, 'mail', {}, d]]
  ] as const;
  const LOCK_EXPORTS = EXPORTS.filter(([name]) => /lock/i.test(name));
  const OTHER_EXPORTS = EXPORTS.filter(([name]) => !/lock/i.test(name));

  let previousConvar: unknown;
  const tablet = { on: false };

  beforeEach(() => {
    __resetLockState();
    __resetOpenState();
    tablet.on = false;
    previousConvar = (globalThis as any).GetConvar;
    (globalThis as any).GetConvar = (name: string, fallback: string) =>
      name === 'mica_tablet' ? (tablet.on ? 'true' : 'false') : fallback;
  });

  afterEach(() => {
    (globalThis as any).GetConvar = previousConvar;
  });

  it.each(EXPORTS)('%s refuses a device that is not one, and pushes nothing', (name, args) => {
    tablet.on = true;
    for (const bad of BAD) {
      const result = publishedExport(name)!(...args(bad)) as any;
      expect(result, `${name}(${JSON.stringify(bad)})`).toMatchObject({
        ok: false,
        reason: 'invalid_args'
      });
    }
    expect(globalThis.emitNet).not.toHaveBeenCalled();
    // Nothing was recorded against the phone on the way to the refusal.
    expect(isDeviceLocked(SRC, 'phone')).toBe(false);
  });

  it.each(EXPORTS)(
    '%s accepts the phone, named or not, whether or not the tablet is on',
    (name, args) => {
      for (const on of [false, true]) {
        tablet.on = on;
        for (const device of ['phone', null, undefined]) {
          expect(
            (publishedExport(name)!(...args(device)) as any).ok,
            `${device}, tablet ${on}`
          ).toBe(true);
        }
      }
    }
  );

  it.each(EXPORTS)('%s refuses the tablet as disabled while mica_tablet is off', (name, args) => {
    const result = publishedExport(name)!(...args('tablet')) as any;
    expect(result).toMatchObject({ ok: false, reason: 'disabled' });
    expect(result.message).toContain('mica_tablet');
    expect(globalThis.emitNet).not.toHaveBeenCalled();
  });

  it.each(OTHER_EXPORTS)('%s answers for the tablet once mica_tablet is on', (name, args) => {
    tablet.on = true;
    expect((publishedExport(name)!(...args('tablet')) as any).ok).toBe(true);
  });

  it.each(LOCK_EXPORTS)(
    '%s answers for the tablet once mica_tablet is on: it has a lock screen since MICA-264',
    (name, args) => {
      tablet.on = true;
      expect((publishedExport(name)!(...args('tablet')) as any).ok).toBe(true);
    }
  );

  it('locks the tablet on its own: the phone lock is untouched, and the push names the tablet', () => {
    tablet.on = true;
    publishedExport('LockPhone')!(SRC, 'tablet');

    expect(publishedExport('IsPhoneLocked')!(SRC, 'tablet')).toMatchObject({
      ok: true,
      value: true
    });
    expect(publishedExport('IsPhoneLocked')!(SRC)).toMatchObject({ ok: true, value: false });
    expect(globalThis.emitNet).toHaveBeenCalledWith(
      'mica:client:lockscreen:setLocked',
      SRC,
      true,
      'tablet'
    );
  });

  it('a tablet unlock leaves the phone lock exactly as it was', () => {
    tablet.on = true;
    publishedExport('LockPhone')!(SRC);
    publishedExport('UnlockPhone')!(SRC, 'tablet');

    expect(publishedExport('IsPhoneLocked')!(SRC)).toMatchObject({ ok: true, value: true });
  });

  it('SetPhoneEnabled sends the phone its bare boolean and the tablet { device, enabled }', () => {
    tablet.on = true;
    publishedExport('SetPhoneEnabled')!(SRC, true, 'phone');
    publishedExport('SetPhoneEnabled')!(SRC, false, 'tablet');

    expect(globalThis.emitNet).toHaveBeenNthCalledWith(
      1,
      'mica:client:shell:setEnabled',
      SRC,
      true
    );
    expect(globalThis.emitNet).toHaveBeenNthCalledWith(2, 'mica:client:shell:setEnabled', SRC, {
      device: 'tablet',
      enabled: false
    });
  });

  it('OpenApp carries a named device, and sends none when the caller names none', () => {
    tablet.on = true;
    publishedExport('OpenApp')!(SRC, 'mail', { mailId: 1 }, 'tablet');
    publishedExport('OpenApp')!(SRC, 'mail', { mailId: 1 });

    expect(globalThis.emitNet).toHaveBeenNthCalledWith(1, 'mica:client:shell:openApp', SRC, {
      appId: 'mail',
      props: { mailId: 1 },
      device: 'tablet'
    });
    expect(globalThis.emitNet).toHaveBeenNthCalledWith(2, 'mica:client:shell:openApp', SRC, {
      appId: 'mail',
      props: { mailId: 1 }
    });
  });

  it('checks the device before the player, so a bad one is refused even offline', () => {
    bridgeMock.getPlayer.mockReturnValue(undefined);
    expect(publishedExport('LockPhone')!(SRC, 'watch')).toMatchObject({ reason: 'invalid_args' });
    expect(publishedExport('IsPhoneOpen')!(SRC, 'tablet')).toMatchObject({ reason: 'disabled' });
  });
});

describe('line exports (MICA-226)', () => {
  it("EndLineCall hangs up a call the calling resource's line answered (MICA-278)", async () => {
    const register = publishedExport('RegisterNumber')! as Function;
    register('5559999', { onCall: () => ({ action: 'accept' }) });
    await publishedExport('CreateCall')!(SRC, '5559999');
    const accepted = (globalThis as any).emitNet.mock.calls.find(
      ([event]: [string]) => event === 'mica:client:phone:accepted'
    );
    const callId = accepted[2].callId as number;

    expect(publishedExport('EndLineCall')!(callId)).toEqual({ ok: true, value: undefined });
    expect((globalThis as any).emitNet).toHaveBeenCalledWith('mica:client:phone:ended', SRC);
  });

  it('EndLineCall refuses a call on a line another resource owns (MICA-278)', async () => {
    registerNumber('5559998', { onCall: () => ({ action: 'accept' }) }, 'dispatch');
    try {
      await publishedExport('CreateCall')!(SRC, '5559998');
      const accepted = (globalThis as any).emitNet.mock.calls.find(
        ([event]: [string]) => event === 'mica:client:phone:accepted'
      );
      const callId = accepted[2].callId as number;

      // Invoked as `test-resource`, which does not own the number.
      expect(publishedExport('EndLineCall')!(callId)).toMatchObject({
        ok: false,
        reason: 'not_owner'
      });
      expect((globalThis as any).emitNet).not.toHaveBeenCalledWith('mica:client:phone:ended', SRC);
    } finally {
      releaseResource('dispatch');
    }
  });

  it('EndLineCall refuses an id no line answered, never throwing', () => {
    const end = publishedExport('EndLineCall')!;
    expect(end(123456)).toMatchObject({ ok: false, reason: 'invalid_args' });
    expect(end('not a call')).toMatchObject({ ok: false, reason: 'invalid_args' });
    expect(end(undefined)).toMatchObject({ ok: false, reason: 'invalid_args' });
  });

  it('RegisterNumber attributes the line to the calling resource', () => {
    const register = publishedExport('RegisterNumber')!;
    const result = register('5551234', { onCall: () => ({ action: 'reject' }) });
    expect(result).toMatchObject({ ok: true });
    expect(lookupLine('5551234')?.owner).toBe('test-resource');
  });

  it('RegisterNumber carries label and job through the same two arguments (MICA-227)', () => {
    // Still two arguments: both ride in the options table, so a Lua caller written against
    // MICA-226 keeps working and one written against this gains the fields.
    const register = publishedExport('RegisterNumber')! as Function;
    const result = register('5551235', {
      onCall: () => ({ action: 'reject' }),
      label: 'LSPD Dispatch',
      job: 'police'
    });
    expect(result).toMatchObject({ ok: true });
    expect(lookupLine('5551235')).toMatchObject({ label: 'LSPD Dispatch', job: 'police' });
  });

  it('RegisterNumber refuses a malformed label or job with a reason', () => {
    const register = publishedExport('RegisterNumber')! as Function;
    const onCall = () => ({ action: 'reject' });
    expect(register('5551236', { onCall, label: 'x'.repeat(41) })).toMatchObject({
      ok: false,
      reason: 'invalid_args'
    });
    expect(register('5551236', { onCall, job: 'Police Dept' })).toMatchObject({
      ok: false,
      reason: 'invalid_args'
    });
    expect(lookupLine('5551236')).toBeUndefined();
  });

  it('CreateCall refuses a source nobody is connected on', async () => {
    bridgeMock.getPlayer.mockReturnValue(undefined);
    const createCall = publishedExport('CreateCall')!;
    await expect(createCall(999, '5551234')).resolves.toMatchObject({
      ok: false,
      reason: 'unknown_player'
    });
  });

  it('CreateCall refuses a connected caller with no phone number, rather than reporting ok', async () => {
    // `placeCall` returns silently for this case — no client event, nothing for the caller
    // to see go wrong. This is the gap the return-value contract exists to close: without
    // it a script would be told a call was placed when placeCall never got past its own
    // second line. On qb a phone with no number row has no number, whatever the framework
    // still answers (MICA-346).
    dbMock.single.mockResolvedValue(null);
    const createCall = publishedExport('CreateCall')!;
    await expect(createCall(SRC, '5551234')).resolves.toMatchObject({
      ok: false,
      reason: 'unknown_player'
    });
  });

  it('CreateCall refuses a caller whose phone SetPhoneEnabled took, as one with no phone (MICA-474)', async () => {
    const onCall = vi.fn(() => ({ action: 'accept' }) as const);
    (publishedExport('RegisterNumber')! as Function)('5559997', { onCall });
    const createCall = publishedExport('CreateCall')!;
    publishedExport('SetPhoneEnabled')!(SRC, false);

    await expect(createCall(SRC, '5559997')).resolves.toMatchObject({
      ok: false,
      reason: 'unknown_player',
      message: 'That player has no phone number.'
    });
    // Refused before anything was dialled: the line was never asked.
    expect(onCall).not.toHaveBeenCalled();

    // The twin: returned, the same call reaches the line.
    publishedExport('SetPhoneEnabled')!(SRC, true);
    await expect(createCall(SRC, '5559997')).resolves.toMatchObject({ ok: true });
    expect(onCall).toHaveBeenCalledTimes(1);
  });

  it('CreateCall reports ok once a line accepted the call', async () => {
    const onCall = vi.fn(() => ({ action: 'accept' }) as const);
    (publishedExport('RegisterNumber')! as Function)('5559999', { onCall });

    const createCall = publishedExport('CreateCall')!;
    const result = await createCall(SRC, '5559999');

    // `ok` alone would also be true for a call that never happened before this fix — the
    // handler call is what proves `placeCall` actually ran the line-call path rather than
    // returning early.
    expect(result).toMatchObject({ ok: true });
    expect(onCall).toHaveBeenCalled();
  });

  it('CreateCall reports ok for a player call that is ringing', async () => {
    bridgeMock.getPlayerByPhone.mockReturnValue({ citizenid: 'TARGET01', source: 8 } as any);

    await expect(publishedExport('CreateCall')!(SRC, '5550200')).resolves.toMatchObject({
      ok: true
    });
    expect((globalThis as any).emitNet).toHaveBeenCalledWith(
      'mica:client:phone:incoming',
      8,
      expect.objectContaining({ from: '555-0100' })
    );
  });

  // MICA-276. Until this, every case below was `ok: true` — "placed" meant dispatched, and a
  // script could not tell a connected call from one that had already failed on the player's
  // own screen.
  it('CreateCall fails a line that rejected the call, as unreachable', async () => {
    const onCall = vi.fn(() => ({ action: 'reject' }) as const);
    (publishedExport('RegisterNumber')! as Function)('5559999', { onCall });

    await expect(publishedExport('CreateCall')!(SRC, '5559999')).resolves.toMatchObject({
      ok: false,
      reason: 'unknown_player'
    });
    expect(onCall).toHaveBeenCalled();
  });

  it('CreateCall fails a number nobody holds, as unreachable', async () => {
    await expect(publishedExport('CreateCall')!(SRC, '5550000')).resolves.toMatchObject({
      ok: false,
      reason: 'unknown_player'
    });
  });

  it('CreateCall fails a blocked caller with the same reason as a number nobody holds (MICA-64)', async () => {
    bridgeMock.getPlayerByPhone.mockReturnValue({ citizenid: 'TARGET01', source: 8 } as any);
    dbMock.scalar.mockResolvedValue(1); // TARGET01 has blocked 555-0100

    const blocked = await publishedExport('CreateCall')!(SRC, '5550200');
    dbMock.scalar.mockResolvedValue(null);
    bridgeMock.getPlayerByPhone.mockReturnValue(undefined);
    const unreachable = await publishedExport('CreateCall')!(SRC, '5550000');

    // Same `ok`, same `reason`, same message: the export must not be the tell the player's
    // own phone is careful not to give.
    expect(blocked).toEqual(unreachable);
    expect(blocked).toMatchObject({ ok: false, reason: 'unknown_player' });
  });

  it('CreateCall fails a caller who is already on a call, as busy', async () => {
    (publishedExport('RegisterNumber')! as Function)('5559999', {
      onCall: () => ({ action: 'accept' })
    });
    const createCall = publishedExport('CreateCall')!;
    await expect(createCall(SRC, '5559999')).resolves.toMatchObject({ ok: true });

    await expect(createCall(SRC, '5559999')).resolves.toMatchObject({
      ok: false,
      reason: 'not_ready'
    });
  });

  it('CreateCall fails a target who is already on a call, as busy', async () => {
    (publishedExport('RegisterNumber')! as Function)('5559999', {
      onCall: () => ({ action: 'accept' })
    });
    const createCall = publishedExport('CreateCall')!;
    await expect(createCall(SRC, '5559999')).resolves.toMatchObject({ ok: true });

    // A second player dials the first, who is on the line call above.
    bridgeMock.getPlayerPhone.mockReturnValue('555-0300');
    bridgeMock.getPlayerByPhone.mockReturnValue({ citizenid: CID, source: SRC } as any);
    await expect(createCall(9, '555-0100')).resolves.toMatchObject({
      ok: false,
      reason: 'not_ready'
    });
  });
});

describe('bridge-compat exports (MICA-232)', () => {
  const withPhoneItem = async (item: string, run: () => unknown): Promise<void> => {
    const original = (globalThis as any).GetConvar;
    (globalThis as any).GetConvar = (name: string, fallback: string) =>
      name === 'mica_phone_item' ? item : original(name, fallback);
    try {
      await run();
    } finally {
      (globalThis as any).GetConvar = original;
    }
  };

  it('IsInCall is false for a connected player on no call', () => {
    expect(publishedExport('IsInCall')!(SRC)).toEqual({ ok: true, value: false });
  });

  it('IsInCall is true for both parties while a placed call is ringing', async () => {
    bridgeMock.getPlayerByPhone.mockReturnValue({ citizenid: 'TARGET01', source: 8 } as any);
    await expect(publishedExport('CreateCall')!(SRC, '5550200')).resolves.toMatchObject({
      ok: true
    });

    expect(publishedExport('IsInCall')!(SRC)).toEqual({ ok: true, value: true });
    expect(publishedExport('IsInCall')!(8)).toEqual({ ok: true, value: true });
  });

  it('IsInCall is false again once the call is released', async () => {
    bridgeMock.getPlayerByPhone.mockReturnValue({ citizenid: 'TARGET01', source: 8 } as any);
    await publishedExport('CreateCall')!(SRC, '5550200');
    endActiveCallFor(SRC);

    expect(publishedExport('IsInCall')!(SRC)).toEqual({ ok: true, value: false });
    expect(publishedExport('IsInCall')!(8)).toEqual({ ok: true, value: false });
  });

  it('IsInCall refuses a source that is not connected', () => {
    bridgeMock.getPlayer.mockReturnValue(null);
    expect(publishedExport('IsInCall')!(SRC)).toMatchObject({
      ok: false,
      reason: 'unknown_player'
    });
  });

  it('HasPhoneItem is true on a server that requires no item, without counting', () => {
    expect(publishedExport('HasPhoneItem')!(SRC)).toEqual({ ok: true, value: true });
    expect(bridgeMock.countItem).not.toHaveBeenCalled();
  });

  it('HasPhoneItem is true for a player holding the configured item', async () => {
    bridgeMock.countItem.mockReturnValue(1);
    await withPhoneItem('phone', () => {
      expect(publishedExport('HasPhoneItem')!(SRC)).toEqual({ ok: true, value: true });
    });
    expect(bridgeMock.countItem).toHaveBeenCalledWith(
      expect.objectContaining({ citizenid: CID }),
      'phone'
    );
  });

  it('HasPhoneItem is false for a player holding none, and pushes nothing', async () => {
    bridgeMock.countItem.mockReturnValue(0);
    await withPhoneItem('phone', () => {
      expect(publishedExport('HasPhoneItem')!(SRC)).toEqual({ ok: true, value: false });
    });
    // A read, not `evaluateDeviceItems`: the client is told nothing.
    expect((globalThis as any).emitNet).not.toHaveBeenCalled();
  });

  it('HasPhoneItem fails open when no inventory can count', async () => {
    bridgeMock.countItem.mockReturnValue(null as any);
    await withPhoneItem('phone', () => {
      expect(publishedExport('HasPhoneItem')!(SRC)).toEqual({ ok: true, value: true });
    });
  });

  it("HasPhoneItem is true for any copy of the item, which opens the holder's own phone", async () => {
    // MICA-438: the item is a key. Whoever bought this copy, it opens the holder's phone.
    const MINE = 'a'.repeat(32);
    __resetDeviceState();
    bridgeMock.countItem.mockReturnValue(1);
    dbMock.query.mockImplementation(async (sql: string, params: unknown[] = []) =>
      String(sql).includes('`mica_devices`') && params[0] === CID && params[1] === 'phone'
        ? [{ id: 2, citizenid: CID, device_id: MINE, kind: 'phone', setup_pending: 0 }]
        : []
    );
    try {
      await withPhoneItem('phone', async () => {
        expect(publishedExport('HasPhoneItem')!(SRC)).toEqual({ ok: true, value: true });
        await expect(resolvePhone(SRC)).resolves.toEqual({
          status: 'active',
          device: { deviceId: MINE }
        });
      });
      expect(dbMock.insert).not.toHaveBeenCalled();
    } finally {
      dbMock.query.mockResolvedValue([]);
      __resetDeviceState();
    }
  });

  it('HasPhoneItem refuses a bad source and one with no character', () => {
    expect(publishedExport('HasPhoneItem')!('7')).toMatchObject({
      ok: false,
      reason: 'invalid_args'
    });
    bridgeMock.getPlayer.mockReturnValue(null);
    expect(publishedExport('HasPhoneItem')!(SRC)).toMatchObject({
      ok: false,
      reason: 'unknown_player'
    });
  });

  it('GetSourceFromNumber answers the source of the connected player on the number', async () => {
    bridgeMock.getPlayerByPhone.mockReturnValue({ citizenid: 'TARGET01', source: 8 } as any);
    await expect(publishedExport('GetSourceFromNumber')!('5550200')).resolves.toEqual({
      ok: true,
      value: 8
    });
    expect(bridgeMock.getPlayerByPhone).toHaveBeenCalledWith('5550200');
  });

  it('GetSourceFromNumber is offline for a number a disconnected character holds', async () => {
    bridgeMock.findOfflineByPhone.mockResolvedValue({
      citizenid: 'TARGET01',
      firstname: null,
      lastname: null,
      phone: '5550200'
    } as any);
    await expect(publishedExport('GetSourceFromNumber')!('5550200')).resolves.toMatchObject({
      ok: false,
      reason: 'offline'
    });
  });

  it("GetSourceFromNumber is offline when only micaOS's own number table knows the holder", async () => {
    dbMock.single.mockResolvedValue({ citizenid: 'TARGET01' });
    await expect(publishedExport('GetSourceFromNumber')!('5550200')).resolves.toMatchObject({
      ok: false,
      reason: 'offline'
    });
  });

  it('GetSourceFromNumber is unknown_player for a number nobody holds', async () => {
    // `vi.clearAllMocks` keeps the offline holder an earlier case set.
    bridgeMock.findOfflineByPhone.mockResolvedValue(null);
    await expect(publishedExport('GetSourceFromNumber')!('5550000')).resolves.toMatchObject({
      ok: false,
      reason: 'unknown_player'
    });
  });

  it('GetSourceFromNumber refuses something that is not a number string', async () => {
    for (const bad of [undefined, 5550200, '', { number: '5550200' }]) {
      await expect(publishedExport('GetSourceFromNumber')!(bad)).resolves.toMatchObject({
        ok: false,
        reason: 'invalid_args'
      });
    }
  });

  it('GetCitizenIdFromSource answers the citizenid loaded on a source', () => {
    expect(publishedExport('GetCitizenIdFromSource')!(SRC)).toEqual({ ok: true, value: CID });
    expect(bridgeMock.getPlayer).toHaveBeenCalledWith(SRC);
  });

  it('GetCitizenIdFromSource refuses a source that is not a positive integer', () => {
    for (const bad of [undefined, 0, -1, 1.5, '7']) {
      expect(publishedExport('GetCitizenIdFromSource')!(bad)).toMatchObject({
        ok: false,
        reason: 'invalid_args'
      });
    }
  });

  it('GetCitizenIdFromSource is unknown_player when no character is loaded', () => {
    bridgeMock.getPlayer.mockReturnValue(null);
    expect(publishedExport('GetCitizenIdFromSource')!(SRC)).toMatchObject({
      ok: false,
      reason: 'unknown_player'
    });
  });
});

/**
 * MICA-337: the battery exports take the same trailing device MICA-263 gave the open and lock
 * exports. Absent is the phone, unchanged; the tablet answers its own charge on its own row; a
 * non-device is refused, the tablet is `disabled` while `mica_tablet` is off, and so is a
 * tablet the player is not holding — never an `ok` for a battery that is not there.
 */
describe('the battery exports take a device (MICA-337)', () => {
  const BAD = ['watch', 'PHONE', '', 0, true, {}, ['tablet']];
  const EXPORTS = [
    ['GetBatteryLevel', (d: unknown) => [SRC, d]],
    ['SetBatteryLevel', (d: unknown) => [SRC, 50, d]],
    ['AddBatteryCharge', (d: unknown) => [SRC, -5, d]],
    ['SetCharging', (d: unknown) => [SRC, true, d]]
  ] as const;

  let previousConvar: unknown;
  const tablet = { on: true };
  /** Which row each device id reads: the phone at 40, the tablet at 70. */
  const rows = (_sql: string, params: unknown[]) =>
    Promise.resolve(
      params[0] === TEST_TABLET_ID
        ? [{ id: 2, citizenid: CID, device_id: TEST_TABLET_ID, level: 70 }]
        : params[0] === TEST_PHONE_ID
          ? [{ id: 1, citizenid: CID, device_id: TEST_PHONE_ID, level: 40 }]
          : []
    );
  const holdNoTablet = () => {
    tabletInUse.id = null;
    __setDeviceResolvers({
      forRequest: async (_src, _citizenid, device = 'phone') => {
        if (device === 'tablet') {
          throw new PlayerFacingError('You are not holding a tablet.', {
            key: 'server.device.notHeld'
          });
        }
        return TEST_PHONE_ID;
      },
      forCitizen: async () => TEST_PHONE_ID,
      deviceInHand: () => undefined
    });
  };

  beforeEach(() => {
    __resetBatteryState();
    installTestPhone();
    tabletInUse.id = TEST_TABLET_ID;
    tablet.on = true;
    previousConvar = (globalThis as any).GetConvar;
    (globalThis as any).GetConvar = (name: string, fallback: string) =>
      name === 'mica_tablet' ? (tablet.on ? 'true' : 'false') : fallback;
    dbMock.query.mockImplementation(rows);
  });

  afterEach(() => {
    (globalThis as any).GetConvar = previousConvar;
    installTestPhone();
    tabletInUse.id = undefined;
  });

  it.each(EXPORTS)(
    '%s refuses a device that is not one, and changes nothing',
    async (name, args) => {
      for (const bad of BAD) {
        const result = (await publishedExport(name)!(...args(bad))) as any;
        expect(result, `${name}(${JSON.stringify(bad)})`).toMatchObject({
          ok: false,
          reason: 'invalid_args'
        });
      }
      expect(globalThis.emitNet).not.toHaveBeenCalled();
      expect(dbMock.query).not.toHaveBeenCalled();
    }
  );

  it.each(EXPORTS)(
    '%s refuses the tablet as disabled while mica_tablet is off',
    async (name, args) => {
      tablet.on = false;
      const result = (await publishedExport(name)!(...args('tablet'))) as any;
      expect(result).toMatchObject({ ok: false, reason: 'disabled' });
      expect(result.message).toContain('mica_tablet');
      expect(globalThis.emitNet).not.toHaveBeenCalled();
      expect(dbMock.query).not.toHaveBeenCalled();
    }
  );

  it.each(EXPORTS)(
    '%s accepts the phone, named or not, with the tablet off',
    async (name, args) => {
      tablet.on = false;
      for (const device of ['phone', null, undefined]) {
        expect(((await publishedExport(name)!(...args(device))) as any).ok, `${device}`).toBe(true);
      }
    }
  );

  it('GetBatteryLevel reads the phone by default and the tablet when named', async () => {
    expect(await publishedExport('GetBatteryLevel')!(SRC)).toMatchObject({ ok: true, value: 40 });
    expect(await publishedExport('GetBatteryLevel')!(SRC, 'tablet')).toMatchObject({
      ok: true,
      value: 70
    });
  });

  it('SetBatteryLevel sets the tablet alone, and pushes it naming the tablet', async () => {
    expect(await publishedExport('SetBatteryLevel')!(SRC, 15, 'tablet')).toMatchObject({
      ok: true,
      value: 15
    });
    expect(currentCharge(SRC, 'tablet')).toBe(15);
    // The phone holds nothing it was not given: the absent default, not 15.
    expect(currentCharge(SRC)).toBe(100);
    expect(globalThis.emitNet).toHaveBeenCalledWith('mica:client:battery:set', SRC, 15, 'tablet');
  });

  it("AddBatteryCharge adds to the tablet's own saved charge", async () => {
    const result = (await publishedExport('AddBatteryCharge')!(SRC, -20, 'tablet')) as any;
    expect(result).toMatchObject({ ok: true, value: 50 });
    expect(currentCharge(SRC, 'tablet')).toBe(50);
  });

  it('SetCharging flags the tablet alone, and pushes it naming the tablet', () => {
    expect((publishedExport('SetCharging')!(SRC, true, 'tablet') as any).ok).toBe(true);
    expect(globalThis.emitNet).toHaveBeenCalledWith(
      'mica:client:battery:charging',
      SRC,
      true,
      'tablet'
    );
    // The phone's push keeps its bare shape.
    publishedExport('SetCharging')!(SRC, true);
    expect(globalThis.emitNet).toHaveBeenLastCalledWith('mica:client:battery:charging', SRC, true);
  });

  it.each(['GetBatteryLevel', 'SetBatteryLevel', 'AddBatteryCharge', 'SetCharging'] as const)(
    '%s answers disabled for a player with no tablet in use, and writes nothing',
    async (name) => {
      holdNoTablet();
      const args = EXPORTS.find(([n]) => n === name)![1]('tablet');
      const result = (await publishedExport(name)!(...args)) as any;
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(result).toMatchObject({ ok: false, reason: 'disabled' });
      expect(currentCharge(SRC, 'tablet')).toBe(100);
      expect(dbMock.insert).not.toHaveBeenCalled();
      expect(dbMock.update).not.toHaveBeenCalled();
      expect(globalThis.emitNet).not.toHaveBeenCalled();
    }
  );

  it('still answers the phone for a player holding no tablet', async () => {
    holdNoTablet();
    expect(await publishedExport('GetBatteryLevel')!(SRC)).toMatchObject({ ok: true, value: 40 });
  });

  it('GetBatteryLevel for an unused tablet mints nothing: no resolve, no read, no write', async () => {
    const forRequest = vi.fn(async () => TEST_TABLET_ID);
    __setDeviceResolvers({
      forRequest,
      forCitizen: async () => TEST_PHONE_ID,
      deviceInHand: () => undefined
    });
    tabletInUse.id = null;

    const result = (await publishedExport('GetBatteryLevel')!(SRC, 'tablet')) as any;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(result).toMatchObject({ ok: false, reason: 'disabled' });
    expect(forRequest).not.toHaveBeenCalled();
    expect(dbMock.query).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });
});
