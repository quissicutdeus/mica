// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { dbMock, handlers } = vi.hoisted(() => {
  const captured = new Map<string, Function>();
  const previous = (globalThis as any).onNet;
  (globalThis as any).onNet = (event: string, handler: Function) => {
    captured.set(event, handler);
    return typeof previous === 'function' ? previous(event, handler) : undefined;
  };
  return {
    dbMock: { query: vi.fn(), insert: vi.fn(), update: vi.fn(), scalar: vi.fn(), single: vi.fn() },
    handlers: captured
  };
});
vi.mock('../lib/Database', () => ({ Database: dbMock }));

const bridge = vi.hoisted(() => ({
  current: 'CIT_A',
  framework: 'qb',
  phone: '555-0100',
  /** Who each source is, for the cases that drive two players at once (MICA-521). */
  bySource: new Map<number, string>(),
  /** The caller's bank balance, and who is not connected (MICA-521's pre-claim checks). */
  balance: 1_000_000 as number,
  offline: new Set<string>()
}));
vi.mock('../lib/FrameworkBridge', () => ({
  detectFramework: () => bridge.framework,
  FrameworkBridge: {
    getPlayer: (src: number) => ({
      citizenid: bridge.bySource.get(src) ?? bridge.current,
      source: src,
      phone: bridge.phone,
      setMeta: () => {},
      getMoney: () => bridge.balance
    }),
    getSourceByCitizenId: (citizenid: string) => (bridge.offline.has(citizenid) ? null : 7),
    getCitizenId: () => bridge.current,
    // The framework's number for the character: their main phone. MICA-343's tests prove a
    // listing never hands this out unless it is the number of the phone that posted.
    getPlayerPhone: () => bridge.phone,
    registerUsableItem: () => {}
  }
}));

/**
 * The number sync (`services/PhoneNumbers.ts`), awaited for a phone with no number row
 * (MICA-346). Writes nothing unless a case says it does.
 */
const numberSync = vi.hoisted(() => ({
  run: vi.fn(async (_src: number): Promise<unknown> => null)
}));
vi.mock('../services/PhoneNumbers', () => ({
  syncNumber: (src: number) => numberSync.run(src)
}));

const playerDirectoryMock = vi.hoisted(() => ({
  resolve: vi.fn().mockResolvedValue({ citizenid: 'CIT_A', displayName: null, phone: '555-0100' })
}));
vi.mock('../lib/PlayerDirectory', () => playerDirectoryMock);

/** The money (MICA-521): faked, with the real ceiling, so a case decides what `transfer` says. */
const payments = vi.hoisted(() => ({ transfer: vi.fn() }));
vi.mock('../lib/Payments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/Payments')>()),
  transfer: payments.transfer
}));

/** The seller's push (MICA-521). */
const pushes = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('../lib/appEvents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/appEvents')>()),
  appEventChannel: (appId: string) => ({
    appId,
    push: (...args: unknown[]) => pushes.push(appId, ...args),
    pushMany: () => ({ delivered: [], offline: [] })
  })
}));

import { marketplace, onListingSold, buyRefusalFor } from '../services/Marketplace';
import { __resetRateLimits } from '../lib/rateLimit';
import type { MarketplaceRepository } from '../repositories/MarketplaceRepository';
import { installTestPhone, NOT_HELD_REPLY, refusePhone, TEST_PHONE_ID } from './phoneStub';

// Referencing `.repo` (not just importing the binding) keeps this side-effecting import
// alive under esbuild's tree-shaking — an unreferenced named import can otherwise be
// elided, which drops the `registerEvent` calls this whole file depends on. Same reason
// `blabber.test.ts` does this.
const repo = marketplace.repo as MarketplaceRepository;
void repo;

const call = async (action: string, data: unknown, citizenid = 'CIT_A') => {
  const handler = handlers.get(`mica:server:marketplace:${action}`);
  if (!handler) throw new Error(`no handler for ${action}`);
  bridge.current = citizenid;
  (globalThis as any).source = 5;
  (globalThis as any).emitNet = vi.fn();
  await handler('cb-1', data);
  return (globalThis.emitNet as any).mock.calls[0]?.[3];
};

describe('Marketplace service', () => {
  beforeEach(() => {
    __resetRateLimits();
    bridge.bySource.clear();
    bridge.balance = 1_000_000;
    bridge.offline.clear();
    payments.transfer.mockReset();
    pushes.push.mockReset();
    (globalThis as any).GetConvar = (_name: string, fallback: string) => fallback;
    numberSync.run.mockReset().mockImplementation(async () => null);
    dbMock.query.mockReset();
    dbMock.insert.mockReset();
    dbMock.update.mockReset();
    dbMock.single.mockReset();
    dbMock.scalar.mockReset();
  });

  describe('create', () => {
    it('refuses a listing from a player holding no phone, before anything is written (MICA-339)', async () => {
      refusePhone();
      try {
        expect(await call('create', { title: 'Bike', price: 10, description: 'x' })).toEqual(
          NOT_HELD_REPLY
        );
        expect(dbMock.insert).not.toHaveBeenCalled();
      } finally {
        installTestPhone();
      }
      // The positive twin: the same listing with a phone in hand is written.
      dbMock.insert.mockResolvedValue(1);
      dbMock.query.mockResolvedValue([]);
      expect(
        (await call('create', { title: 'Bike', price: 10, description: 'x' })).error
      ).toBeUndefined();
      expect(dbMock.insert).toHaveBeenCalled();
    });

    it('rejects a missing title, price, or description', async () => {
      expect((await call('create', { price: 100, description: 'x' })).error).toBeTruthy();
      expect((await call('create', { title: 'x', description: 'x' })).error).toBeTruthy();
      expect((await call('create', { title: 'x', price: 100 })).error).toBeTruthy();
    });

    it('rejects a negative price', async () => {
      const reply = await call('create', { title: 'Bike', price: -1, description: 'nice bike' });
      expect(reply.error).toMatch(/price/);
    });

    it('refuses a price no buyer could pay, over mica_bank_transfer_max, and posts one at it (MICA-521)', async () => {
      (globalThis as any).GetConvar = (name: string, fallback: string) =>
        name === 'mica_bank_transfer_max' ? '1000' : fallback;
      const over = await call('create', { title: 'Bike', price: 1001, description: 'x' });
      expect(over.error).toBe("A listing can't be priced above $1000.");
      expect(dbMock.insert).not.toHaveBeenCalled();

      dbMock.insert.mockResolvedValue(1);
      dbMock.query.mockResolvedValue([]);
      expect(
        (await call('create', { title: 'Bike', price: 1000, description: 'x' })).error
      ).toBeUndefined();
      expect(dbMock.insert).toHaveBeenCalled();
    });

    it('holds a new listing to the 50 000 default when the convar is unset', async () => {
      expect((await call('create', { title: 'Bike', price: 50_001, description: 'x' })).error).toBe(
        "A listing can't be priced above $50000."
      );
      expect(dbMock.insert).not.toHaveBeenCalled();
    });

    it('drops attachments the caller does not own', async () => {
      // resolveOwnedAttachments calls media.repo.findById(id, citizenid) -> Database.single,
      // once per attachment in payload order. ids 1-5 are "owned", 999 is not.
      dbMock.single.mockImplementation(async (_sql: string, params: unknown[]) => {
        const id = params[0];
        // `status` because only an active photo may be attached (MICA-339).
        return typeof id === 'number' && id <= 5 ? { id, status: 'active' } : null;
      });
      dbMock.insert.mockResolvedValue(1);
      dbMock.query.mockResolvedValue([]);

      const reply = await call('create', {
        title: 'Couch',
        price: 200,
        description: 'barely used',
        attachments: [{ photo_id: 1 }, { photo_id: 2 }, { photo_id: 999 }] // 999 is not owned
      });

      expect(reply.error).toBeUndefined();
      // 1 insert for the listing row + 2 for the owned attachments.
      expect(dbMock.insert).toHaveBeenCalledTimes(3);
    });

    /**
     * This used to assert the opposite, and the change is deliberate (MICA-154).
     *
     * `create` capped by calling `resolveOwnedAttachments` and then `.slice(0, 4)`, so a
     * five-element array was silently reduced to four — after five ownership queries had
     * already run. The cap bounded what was stored, not the work that produced it, which is
     * the whole defect: an array is only expensive before it is capped.
     *
     * Moving the check inside the resolver means it now runs on the length, before any
     * query. Refusing rather than truncating follows from that: no legitimate client can
     * exceed the cap — all three composers stop the picker at it — so an over-long array is
     * a broken or modified client, and quietly keeping the first four would hide the former.
     */
    it('refuses an over-cap array outright, without querying for any of it', async () => {
      dbMock.single.mockResolvedValue({ id: 1 });
      dbMock.insert.mockResolvedValue(1);
      dbMock.query.mockResolvedValue([]);

      const reply = await call('create', {
        title: 'Couch',
        price: 200,
        description: 'barely used',
        attachments: [
          { photo_id: 1 },
          { photo_id: 2 },
          { photo_id: 3 },
          { photo_id: 4 },
          { photo_id: 5 }
        ]
      });

      expect(reply.error).toMatch(/attachments/);
      // Not one ownership lookup, and not the listing row either.
      expect(dbMock.single).not.toHaveBeenCalled();
      expect(dbMock.insert).not.toHaveBeenCalled();
    });

    it('inserts owned attachment rows into the child table, scoped to the caller', async () => {
      dbMock.single.mockResolvedValue({ id: 1, status: 'active' });
      dbMock.insert.mockResolvedValueOnce(42); // the listing row
      dbMock.insert.mockResolvedValueOnce(1); // the attachment row

      await call('create', {
        title: 'Radio',
        price: 50,
        description: 'works fine',
        attachments: [{ photo_id: 1 }]
      });

      const attachmentInsert = dbMock.insert.mock.calls.find(([sql]) =>
        String(sql).includes('mica_marketplace_attachments')
      );
      expect(attachmentInsert?.[1]).toEqual([42, 'CIT_A', 1]);
    });
  });

  /**
   * MICA-343. A listing carries the number of the phone that posted it. `view` used to resolve
   * the seller's *active* number at read time, so a listing posted from a burner later showed
   * whatever the seller was on now — their main phone, linking the burner to them.
   */
  describe('the number a listing hands out (MICA-343)', () => {
    /** The phone in hand is a burner whose own number row says 555-0199. */
    const onBurner = (): void => {
      dbMock.single.mockImplementation(async (sql: string, params: unknown[]) =>
        String(sql).includes('mica_phone_numbers') && params[0] === TEST_PHONE_ID
          ? { id: 9, citizenid: 'CIT_A', number: '555-0199', status: 'active' }
          : null
      );
    };

    it('records the number of the phone that posted, not the character number', async () => {
      onBurner();
      dbMock.insert.mockResolvedValue(42);
      dbMock.query.mockResolvedValue([]);

      await call('create', { title: 'Bike', price: 10, description: 'x' });

      const [sql, params] = dbMock.insert.mock.calls[0];
      expect(String(sql)).toContain('`seller_phone`');
      expect(params).toContain('555-0199');
      expect(params).not.toContain('555-0100');
    });

    /** The value bound for `seller_phone`, the last column of the listing insert. */
    const recorded = (): unknown => {
      const [sql, params] = dbMock.insert.mock.calls[0];
      expect(String(sql)).toContain('`seller_phone`) VALUES');
      return (params as unknown[])[(params as unknown[]).length - 1];
    };

    it('records no number for a burner whose number row the sync has not written', async () => {
      // qb, a phone in hand with no row of its own and no legacy row: the citizen's other
      // phone holds their number. The framework still answers that main number, and so does
      // the sync this joins, which is still settling the main phone. A listing stores the
      // number for good, so it records nothing instead.
      numberSync.run.mockImplementation(async () => '555-0100');
      dbMock.single.mockResolvedValue(null);
      dbMock.insert.mockResolvedValue(42);
      dbMock.query.mockResolvedValue([]);

      const reply = await call('create', { title: 'Bike', price: 10, description: 'x' });

      expect(reply.error).toBeUndefined();
      expect(numberSync.run).toHaveBeenCalledWith(5);
      expect(recorded()).toBeNull();
      expect(dbMock.insert.mock.calls[0][1]).not.toContain('555-0100');
    });

    it("records the burner's own number once the sync writes its row (MICA-346)", async () => {
      // The twin: the same burner, and the sync it awaits writes the burner's row.
      let synced = false;
      numberSync.run.mockImplementation(async () => {
        synced = true;
        return '555-0199';
      });
      dbMock.single.mockImplementation(async (sql: string, params: unknown[]) =>
        synced && String(sql).includes('`device_id` = ?') && params[0] === TEST_PHONE_ID
          ? { id: 9, citizenid: 'CIT_A', number: '555-0199', status: 'active' }
          : null
      );
      dbMock.insert.mockResolvedValue(42);
      dbMock.query.mockResolvedValue([]);

      await call('create', { title: 'Bike', price: 10, description: 'x' });

      expect(recorded()).toBe('555-0199');
    });

    it('records the legacy number of a phone that cannot carry an id of its own', async () => {
      // qb or standalone with no phone item: the phone in hand is the identity phone, and its
      // number is the citizen's legacy row (`device_id IS NULL`).
      dbMock.single.mockImplementation(async (sql: string) =>
        String(sql).includes('`device_id` IS NULL')
          ? { id: 3, citizenid: 'CIT_A', number: '555-0133', status: 'active' }
          : null
      );
      dbMock.insert.mockResolvedValue(42);
      dbMock.query.mockResolvedValue([]);

      await call('create', { title: 'Bike', price: 10, description: 'x' });

      expect(recorded()).toBe('555-0133');
    });

    /**
     * `seller_phone` is a varchar(16), and ESX's number is whatever a community resource wrote.
     * A longer one made a strict MariaDB refuse the insert — that player could never post — and
     * a lax one truncate it to a different number. It records nothing instead; the 16-character
     * twin proves the bound is the column's, not something tighter.
     */
    it('records no number one the column cannot hold, and keeps one that exactly fits', async () => {
      bridge.framework = 'esx';
      try {
        dbMock.single.mockResolvedValue(null);
        dbMock.insert.mockResolvedValue(42);
        dbMock.query.mockResolvedValue([]);

        bridge.phone = '+1 (555) 123-4567'; // 17
        const refused = await call('create', { title: 'Bike', price: 10, description: 'x' });
        expect(refused.error).toBeUndefined();
        expect(recorded()).toBeNull();

        dbMock.insert.mockClear();
        bridge.phone = '+1 555 123-45678'; // 16
        await call('create', { title: 'Bike', price: 10, description: 'x' });
        expect(recorded()).toBe('+1 555 123-45678');
      } finally {
        bridge.framework = 'qb';
        bridge.phone = '555-0100';
      }
    });

    it('records the framework number on ESX, where the number is the character', async () => {
      bridge.framework = 'esx';
      try {
        dbMock.single.mockResolvedValue(null);
        dbMock.insert.mockResolvedValue(42);
        dbMock.query.mockResolvedValue([]);

        await call('create', { title: 'Bike', price: 10, description: 'x' });

        expect(recorded()).toBe('555-0100');
      } finally {
        bridge.framework = 'qb';
      }
    });

    it('hands out the recorded number, never the seller number today', async () => {
      dbMock.single
        .mockResolvedValueOnce({ id: 1, title: 'Bike', price: 10 })
        .mockResolvedValueOnce({ citizenid: 'CIT_A', seller_phone: '555-0199' });
      dbMock.query.mockResolvedValue([]);
      playerDirectoryMock.resolve.mockClear();

      const reply = await call('view', { id: 1 }, 'CIT_B');

      expect(reply.contactPhone).toBe('555-0199');
      expect(JSON.stringify(reply)).not.toContain('555-0100');
      expect(playerDirectoryMock.resolve).not.toHaveBeenCalled();
    });

    it('hands out no number for a listing posted before the number was recorded', async () => {
      dbMock.single
        .mockResolvedValueOnce({ id: 1, title: 'Bike', price: 10 })
        .mockResolvedValueOnce({ citizenid: 'CIT_A', seller_phone: null });
      dbMock.query.mockResolvedValue([]);

      const reply = await call('view', { id: 1 }, 'CIT_B');

      expect(reply.error).toBeUndefined();
      expect(reply.title).toBe('Bike');
      expect(reply.contactPhone).toBeNull();
    });

    it('never projects the recorded number into the feed or a search', async () => {
      dbMock.query.mockResolvedValue([]);
      await call('feed', {});
      await call('search', { q: 'bike' });

      const selects = dbMock.query.mock.calls
        .map(([sql]) => String(sql))
        .filter((sql) => sql.includes('FROM `mica_marketplace`'));
      expect(selects).toHaveLength(2);
      for (const sql of selects) {
        expect(sql).toContain('`title`');
        expect(sql).not.toContain('seller_phone');
      }
    });
  });

  describe('view', () => {
    it('returns isOwn true when the caller owns the listing', async () => {
      dbMock.single
        .mockResolvedValueOnce({ id: 1, title: 'Bike', price: 10 }) // public row
        .mockResolvedValueOnce({ citizenid: 'CIT_A' }); // owner lookup
      dbMock.query.mockResolvedValue([]);

      const reply = await call('view', { id: 1 }, 'CIT_A');
      expect(reply.error).toBeUndefined();
      expect(reply.isOwn).toBe(true);
    });

    it('returns isOwn false when the caller does not own the listing', async () => {
      dbMock.single
        .mockResolvedValueOnce({ id: 1, title: 'Bike', price: 10 })
        .mockResolvedValueOnce({ citizenid: 'CIT_B' });
      dbMock.query.mockResolvedValue([]);

      const reply = await call('view', { id: 1 }, 'CIT_A');
      expect(reply.isOwn).toBe(false);
    });

    it('never returns citizenid on the public row', async () => {
      dbMock.single
        .mockResolvedValueOnce({ id: 1, title: 'Bike', price: 10 })
        .mockResolvedValueOnce({ citizenid: 'CIT_A' });
      dbMock.query.mockResolvedValue([]);

      const reply = await call('view', { id: 1 }, 'CIT_A');
      expect(reply.citizenid).toBeUndefined();
    });
  });

  describe('feed / search', () => {
    it('feed excludes sold/removed/moderated listings and never selects citizenid', async () => {
      dbMock.query.mockResolvedValue([]);
      await call('feed', {});
      const [sql] = dbMock.query.mock.calls[0];
      expect(String(sql)).toContain("status` = 'active'");
      expect(String(sql)).not.toMatch(/citizenid/i);
    });

    it('search matches title or description via LIKE', async () => {
      dbMock.query.mockResolvedValue([]);
      await call('search', { q: 'bike' });
      const [sql, params] = dbMock.query.mock.calls[0];
      expect(String(sql)).toMatch(/title.*LIKE.*OR.*description.*LIKE/is);
      expect(params).toEqual(expect.arrayContaining(['%bike%', '%bike%']));
    });
  });

  describe('mine', () => {
    it('returns every status for the caller, not just active', async () => {
      dbMock.query.mockResolvedValue([]);
      await call('mine', {}, 'CIT_A');
      const [sql, params] = dbMock.query.mock.calls[0];
      expect(String(sql)).not.toContain("status` = 'active'");
      expect(params).toContain('CIT_A');
    });

    it("names its columns, and never the buyer's citizenid (MICA-521)", async () => {
      dbMock.query.mockResolvedValue([]);
      await call('mine', {}, 'CIT_A');
      const [sql] = dbMock.query.mock.calls[0];
      expect(String(sql)).not.toContain('buyer_citizenid');
      expect(String(sql)).not.toMatch(/SELECT \*/);
      // The positive twin: the columns a seller does read are still named.
      for (const column of ['`title`', '`price`', '`status`', '`seller_phone`']) {
        expect(String(sql)).toContain(column);
      }
    });
  });

  describe('feed / search never project the buyer (MICA-521)', () => {
    it('leaves buyer_citizenid out of both public reads', async () => {
      dbMock.query.mockResolvedValue([]);
      await call('feed', {});
      await call('search', { q: 'bike' });
      const selects = dbMock.query.mock.calls.map(([sql]) => String(sql));
      expect(selects).toHaveLength(2);
      for (const sql of selects) {
        expect(sql).toContain('`price`');
        expect(sql).not.toContain('buyer_citizenid');
      }
    });
  });

  describe('markSold / remove', () => {
    it('markSold refuses a listing the caller does not own', async () => {
      dbMock.single.mockResolvedValue({ id: 1, citizenid: 'CIT_B', status: 'active' });
      const reply = await call('markSold', { id: 1 }, 'CIT_A');
      expect(reply.error).toMatch(/not yours/);
      expect(dbMock.update).not.toHaveBeenCalled();
    });

    it('markSold refuses a listing that is not active', async () => {
      dbMock.single.mockResolvedValue({ id: 1, citizenid: 'CIT_A', status: 'sold' });
      const reply = await call('markSold', { id: 1 }, 'CIT_A');
      expect(reply.error).toMatch(/active listing/);
      expect(dbMock.update).not.toHaveBeenCalled();
    });

    it('markSold closes an owned active listing as removed, never sold (MICA-521)', async () => {
      dbMock.single.mockResolvedValue({ id: 1, citizenid: 'CIT_A', status: 'active' });
      dbMock.update.mockResolvedValue(true);
      const reply = await call('markSold', { id: 1 }, 'CIT_A');
      expect(reply.error).toBeUndefined();
      const [sql, params] = dbMock.update.mock.calls[0];
      // The transition is a parameter now; what the statement carries literally is the
      // predicate that makes it a claim rather than a blind write (MICA-132).
      expect(String(sql)).toContain("`status` = 'active'");
      expect(String(sql)).toContain('`citizenid` = ?');
      expect(String(sql)).not.toContain('sold');
      expect(String(sql)).not.toContain('buyer_citizenid');
      expect(params).toEqual(['removed', 1, 'CIT_A']);
      expect(payments.transfer).not.toHaveBeenCalled();
      expect(pushes.push).not.toHaveBeenCalled();
    });

    it('refuses to report success when the listing moved out of active first', async () => {
      // The guard read still says active — this is the interleaving where a concurrent
      // `remove` won between that read and this write, so the UPDATE matches no row.
      dbMock.single.mockResolvedValue({ id: 1, citizenid: 'CIT_A', status: 'active' });
      dbMock.update.mockResolvedValue(false);

      const reply = await call('markSold', { id: 1 }, 'CIT_A');

      expect(reply.error).toMatch(/active listing/);
    });

    /**
     * Two handlers driven against one stub, resolved out of order — the interleaving the
     * check-then-write shape actually loses to, rather than the happy path.
     *
     * `call` cannot express this: it swaps the global `emitNet` per invocation, so a second
     * overlapping call clobbers the first one's reply. Replies are keyed on the callback id
     * here instead.
     */
    const bothAtOnce = async (
      specs: { action: string; cbId: string }[],
      citizenid = 'CIT_A'
    ): Promise<Record<string, string | undefined>[]> => {
      const replies = new Map<string, any>();
      bridge.current = citizenid;
      (globalThis as any).source = 5;
      (globalThis as any).emitNet = vi.fn((...args: any[]) => {
        replies.set(String(args[2]), args[3]);
      });

      await Promise.all(
        specs.map((spec) => {
          const handler = handlers.get(`mica:server:marketplace:${spec.action}`);
          if (!handler) throw new Error(`no handler for ${spec.action}`);
          return handler(spec.cbId, { id: 1 });
        })
      );

      return specs.map((spec) => replies.get(spec.cbId) ?? {});
    };

    it('lets only one of two concurrent transitions win on the same listing', async () => {
      // Both handlers read `active` before either writes — the check-then-write shape, and
      // the guard read alone cannot tell them apart. Only the first UPDATE finds a row
      // still on `active`; the loser must be refused rather than told it succeeded.
      dbMock.single.mockResolvedValue({ id: 1, citizenid: 'CIT_A', status: 'active' });

      const gate: (() => void)[] = [];
      let firstWrite = true;
      dbMock.update.mockImplementation(async () => {
        const won = firstWrite;
        firstWrite = false;
        // Hold the winner open until the loser has also read and reached its own write,
        // so the two writes genuinely overlap rather than running back to back.
        await new Promise<void>((resolve) => gate.push(resolve));
        return won;
      });

      const running = bothAtOnce([
        { action: 'markSold', cbId: 'cb-sold' },
        { action: 'remove', cbId: 'cb-removed' }
      ]);

      // Release in the opposite order to the one they arrived in.
      await vi.waitFor(() => expect(gate).toHaveLength(2));
      gate.pop()!();
      gate.pop()!();

      const outcomes = await running;
      expect(outcomes.filter((reply) => reply.error === undefined)).toHaveLength(1);
      expect(outcomes.filter((reply) => /active listing/.test(reply.error ?? ''))).toHaveLength(1);
    });

    it('remove refuses a listing the caller does not own', async () => {
      dbMock.single.mockResolvedValue({ id: 1, citizenid: 'CIT_B', status: 'active' });
      const reply = await call('remove', { id: 1 }, 'CIT_A');
      expect(reply.error).toMatch(/not yours/);
      expect(dbMock.update).not.toHaveBeenCalled();
    });

    it('remove transitions an owned active listing to removed', async () => {
      dbMock.single.mockResolvedValue({ id: 1, citizenid: 'CIT_A', status: 'active' });
      dbMock.update.mockResolvedValue(true);
      const reply = await call('remove', { id: 1 }, 'CIT_A');
      expect(reply.error).toBeUndefined();
      const [sql, params] = dbMock.update.mock.calls[0];
      expect(String(sql)).toContain("`status` = 'active'");
      expect(params).toEqual(['removed', 1, 'CIT_A']);
    });
  });

  describe('buy (MICA-521)', () => {
    const SELLER = 'CIT_SELLER';
    const BUYER = 'CIT_BUYER';
    const listing = (over: Record<string, unknown> = {}) => ({
      citizenid: SELLER,
      title: 'Dirt Bike',
      price: 900,
      status: 'active',
      ...over
    });
    const claims = () =>
      dbMock.update.mock.calls.filter(([sql]) => String(sql).includes("SET `status` = 'sold'"));
    const reopens = () =>
      dbMock.update.mock.calls.filter(([sql]) => String(sql).includes("SET `status` = 'active'"));
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    beforeEach(() => {
      dbMock.single.mockResolvedValue(listing());
      dbMock.update.mockResolvedValue(true);
      payments.transfer.mockResolvedValue({ ok: true, from: BUYER, to: SELLER, amount: 900 });
    });

    it('claims at the shown price, pays the seller from the buyer’s bank, and answers ok alone', async () => {
      const reply = await call('buy', { id: 1, price: 900 }, BUYER);
      expect(reply).toEqual({ ok: true });

      const [[sql, params]] = claims();
      expect(String(sql)).toContain("`status` = 'active'");
      expect(String(sql)).toContain('`price` = ?');
      expect(String(sql)).toContain('`citizenid` <> ?');
      expect(String(sql)).toContain('`buyer_citizenid` = ?');
      expect(params).toEqual([BUYER, 1, 900, BUYER]);

      expect(payments.transfer).toHaveBeenCalledTimes(1);
      expect(payments.transfer.mock.calls[0][0]).toMatchObject({
        from: BUYER,
        to: SELLER,
        amount: 900,
        account: 'bank'
      });
      expect(reopens()).toHaveLength(0);
    });

    it('claims before the money moves, and moves it only after the claim lands', async () => {
      const order: string[] = [];
      dbMock.update.mockImplementation(async (sql: string) => {
        order.push(sql.includes("'sold'") ? 'claim' : 'other');
        return true;
      });
      payments.transfer.mockImplementation(async () => {
        order.push('transfer');
        return { ok: true, from: BUYER, to: SELLER, amount: 900 };
      });
      await call('buy', { id: 1, price: 900 }, BUYER);
      expect(order).toEqual(['claim', 'transfer']);
    });

    it("never hands either citizenid back, whatever transfer's outcome carries", async () => {
      const ok = await call('buy', { id: 1, price: 900 }, BUYER);
      expect(JSON.stringify(ok)).not.toMatch(/CIT_/);
      payments.transfer.mockResolvedValue({ ok: false, reason: 'insufficient_funds' });
      const refused = await call('buy', { id: 1, price: 900 }, BUYER);
      expect(refused).toEqual({ ok: false, reason: 'insufficient_funds' });
      expect(JSON.stringify(refused)).not.toMatch(/CIT_/);
    });

    it('tells the seller, with the listing and no buyer, and only on a paid buy', async () => {
      await call('buy', { id: 1, price: 900 }, BUYER);
      expect(pushes.push).toHaveBeenCalledTimes(1);
      const [appId, to, event, payload] = pushes.push.mock.calls[0];
      expect([appId, to, event]).toEqual(['marketplace', SELLER, 'sold']);
      expect(payload).toEqual({ id: 1, title: 'Dirt Bike', price: 900 });
      expect(JSON.stringify(pushes.push.mock.calls[0])).not.toContain(BUYER);

      pushes.push.mockReset();
      payments.transfer.mockResolvedValue({ ok: false, reason: 'recipient_offline' });
      await call('buy', { id: 1, price: 900 }, BUYER);
      expect(pushes.push).not.toHaveBeenCalled();
    });

    it('still answers ok when the push throws: the money already moved', async () => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        pushes.push.mockImplementation(() => {
          throw new Error('push exploded');
        });
        expect(await call('buy', { id: 1, price: 900 }, BUYER)).toEqual({ ok: true });
        expect(logged).toHaveBeenCalled();
      } finally {
        logged.mockRestore();
      }
    });

    describe('refusals before anything is claimed', () => {
      const refusedUnclaimed = async (
        data: { id: number; price: number },
        reason: string,
        citizenid = BUYER
      ) => {
        expect(await call('buy', data, citizenid)).toEqual({ ok: false, reason });
        expect(claims()).toHaveLength(0);
        expect(payments.transfer).not.toHaveBeenCalled();
        expect(pushes.push).not.toHaveBeenCalled();
      };

      it('unavailable: no such listing', async () => {
        dbMock.single.mockResolvedValue(null);
        await refusedUnclaimed({ id: 1, price: 900 }, 'unavailable');
      });

      it('unavailable: sold, removed or moderated already', async () => {
        for (const status of ['sold', 'removed', 'moderated']) {
          dbMock.single.mockResolvedValue(listing({ status }));
          await refusedUnclaimed({ id: 1, price: 900 }, 'unavailable');
        }
      });

      it('unavailable: a price that is not the one the listing carries', async () => {
        await refusedUnclaimed({ id: 1, price: 899 }, 'unavailable');
      });

      it('own_listing: the seller cannot buy their own', async () => {
        await refusedUnclaimed({ id: 1, price: 900 }, 'own_listing', SELLER);
      });

      it('free: a price of 0 has nothing to pay', async () => {
        dbMock.single.mockResolvedValue(listing({ price: 0 }));
        await refusedUnclaimed({ id: 1, price: 0 }, 'free');
      });

      it('seller_offline: asked before the claim, so the row is untouched', async () => {
        bridge.offline.add(SELLER);
        await refusedUnclaimed({ id: 1, price: 900 }, 'seller_offline');
        expect(dbMock.update).not.toHaveBeenCalled();
      });

      it('insufficient_funds: asked before the claim, so the row is untouched', async () => {
        bridge.balance = 899;
        await refusedUnclaimed({ id: 1, price: 900 }, 'insufficient_funds');
        expect(dbMock.update).not.toHaveBeenCalled();
        // The positive twin: exactly enough claims and pays.
        bridge.balance = 900;
        expect(await call('buy', { id: 1, price: 900 }, BUYER)).toEqual({ ok: true });
      });

      it('insufficient_funds: a balance nobody can state (standalone) claims nothing', async () => {
        bridge.balance = -Infinity;
        await refusedUnclaimed({ id: 1, price: 900 }, 'insufficient_funds');
        bridge.balance = Number.NaN;
        await refusedUnclaimed({ id: 1, price: 900 }, 'insufficient_funds');
        expect(dbMock.update).not.toHaveBeenCalled();
      });

      it('exceeds_limit: above mica_bank_transfer_max, before any read', async () => {
        (globalThis as any).GetConvar = (name: string, fallback: string) =>
          name === 'mica_bank_transfer_max' ? '500' : fallback;
        await refusedUnclaimed({ id: 1, price: 900 }, 'exceeds_limit');
        expect(dbMock.single).not.toHaveBeenCalled();
      });

      it('refuses a buyer holding no phone, before anything is read or claimed', async () => {
        refusePhone();
        try {
          expect(await call('buy', { id: 1, price: 900 }, BUYER)).toEqual(NOT_HELD_REPLY);
          expect(claims()).toHaveLength(0);
          expect(payments.transfer).not.toHaveBeenCalled();
        } finally {
          installTestPhone();
        }
      });

      it('unavailable: the claim found no row, so nothing is paid', async () => {
        dbMock.update.mockResolvedValue(false);
        expect(await call('buy', { id: 1, price: 900 }, BUYER)).toEqual({
          ok: false,
          reason: 'unavailable'
        });
        expect(claims()).toHaveLength(1);
        expect(payments.transfer).not.toHaveBeenCalled();
        expect(reopens()).toHaveLength(0);
      });
    });

    // The checks above passed and `transfer` still refused: the balance or the seller changed
    // between the ask and the debit, or the framework said no. The claim is handed back.
    describe('a payment that does not land reopens the claim', () => {
      for (const [paymentReason, reason] of [
        ['insufficient_funds', 'insufficient_funds'],
        ['recipient_offline', 'seller_offline'],
        ['debit_failed', 'payment_failed'],
        ['credit_failed', 'payment_failed']
      ] as const) {
        it(`${paymentReason} answers ${reason} and hands the listing back`, async () => {
          payments.transfer.mockResolvedValue({ ok: false, reason: paymentReason });
          expect(await call('buy', { id: 1, price: 900 }, BUYER)).toEqual({ ok: false, reason });
          const [[sql, params]] = reopens();
          expect(String(sql)).toContain('`buyer_citizenid` = NULL');
          expect(String(sql)).toContain("`status` = 'sold'");
          // Or no buyer: this claim's own, when the buyer was erased since (MICA-522).
          expect(String(sql)).toContain('(`buyer_citizenid` = ? OR `buyer_citizenid` IS NULL)');
          expect(params).toEqual([1, BUYER]);
          expect(pushes.push).not.toHaveBeenCalled();
        });
      }

      it('stranded keeps the claim: sold under the buyer, payment_failed, and a line naming the listing', async () => {
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
          payments.transfer.mockResolvedValue({ ok: false, reason: 'stranded' });
          expect(await call('buy', { id: 1, price: 900 }, BUYER)).toEqual({
            ok: false,
            reason: 'payment_failed'
          });
          expect(claims()).toHaveLength(1);
          expect(reopens()).toHaveLength(0);
          expect(pushes.push).not.toHaveBeenCalled();
          expect(logged).toHaveBeenCalledTimes(1);
          const line = String(logged.mock.calls[0][0]);
          expect(line).toContain('listing 1');
          expect(line).toContain('stranded');
          // Named by who()'s token, never the citizenid (MICA-433).
          expect(line).not.toContain(BUYER);
        } finally {
          logged.mockRestore();
        }
      });

      it('still refuses, and logs, when the reopen itself fails', async () => {
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
          payments.transfer.mockResolvedValue({ ok: false, reason: 'debit_failed' });
          dbMock.update.mockImplementation(async (sql: string) => {
            if (sql.includes("SET `status` = 'active'")) throw new Error('db gone');
            return true;
          });
          expect(await call('buy', { id: 1, price: 900 }, BUYER)).toEqual({
            ok: false,
            reason: 'payment_failed'
          });
          expect(logged).toHaveBeenCalledTimes(1);
        } finally {
          logged.mockRestore();
        }
      });
    });

    it('maps every transfer refusal to one the contract names', () => {
      expect(buyRefusalFor('insufficient_funds')).toBe('insufficient_funds');
      expect(buyRefusalFor('recipient_offline')).toBe('seller_offline');
      for (const other of [
        'invalid_amount',
        'same_player',
        'payer_offline',
        'debit_failed',
        'credit_failed',
        'stranded',
        'society_unavailable'
      ] as const) {
        expect(buyRefusalFor(other)).toBe('payment_failed');
      }
    });

    /**
     * Two players at once against one stub: each source is its own character, and the first
     * claim to resolve is the only one that finds a row still `active`.
     */
    const atOnce = async (
      specs: { action: string; cbId: string; src: number; citizenid: string; data: unknown }[]
    ): Promise<Map<string, any>> => {
      const replies = new Map<string, any>();
      (globalThis as any).emitNet = vi.fn((...args: any[]) => {
        replies.set(String(args[2]), args[3]);
      });
      const running = specs.map((spec) => {
        bridge.bySource.set(spec.src, spec.citizenid);
        const handler = handlers.get(`mica:server:marketplace:${spec.action}`);
        if (!handler) throw new Error(`no handler for ${spec.action}`);
        (globalThis as any).source = spec.src;
        return handler(spec.cbId, spec.data);
      });
      await Promise.all(running);
      return replies;
    };

    /** The first status write to arrive wins; both are held until both have arrived. */
    const firstWriteWins = () => {
      const gate: (() => void)[] = [];
      let first = true;
      dbMock.update.mockImplementation(async () => {
        const won = first;
        first = false;
        await new Promise<void>((resolve) => gate.push(resolve));
        return won;
      });
      return gate;
    };

    it('of two buyers on one listing, one pays and the other is refused before paying', async () => {
      const gate = firstWriteWins();
      const running = atOnce([
        { action: 'buy', cbId: 'cb-1', src: 11, citizenid: 'CIT_B1', data: { id: 1, price: 900 } },
        { action: 'buy', cbId: 'cb-2', src: 12, citizenid: 'CIT_B2', data: { id: 1, price: 900 } }
      ]);
      await vi.waitFor(() => expect(gate).toHaveLength(2));
      gate.pop()!();
      gate.pop()!();
      const replies = await running;

      expect([...replies.values()].filter((r) => r.ok === true)).toHaveLength(1);
      expect([...replies.values()].filter((r) => r.reason === 'unavailable')).toHaveLength(1);
      expect(payments.transfer).toHaveBeenCalledTimes(1);
      expect(pushes.push).toHaveBeenCalledTimes(1);
      // The one who paid is the one whose claim landed: the first to arrive.
      expect(payments.transfer.mock.calls[0][0].from).toBe('CIT_B1');
    });

    it('a buy against the seller closing it: one wins, and money moves only if the buy did', async () => {
      // Which UPDATE lands first is MariaDB's decision, not dispatch order, so each case names
      // the winner by its statement and holds both writes until both have arrived.
      for (const winner of ['claim', 'close'] as const) {
        payments.transfer.mockClear();
        dbMock.update.mockReset();
        const gate: (() => void)[] = [];
        dbMock.update.mockImplementation(async (sql: string) => {
          const isClaim = sql.includes("SET `status` = 'sold'");
          await new Promise<void>((resolve) => gate.push(resolve));
          return isClaim === (winner === 'claim');
        });
        const running = atOnce([
          { action: 'buy', cbId: 'cb-buy', src: 21, citizenid: BUYER, data: { id: 1, price: 900 } },
          { action: 'markSold', cbId: 'cb-close', src: 22, citizenid: SELLER, data: { id: 1 } }
        ]);
        await vi.waitFor(() => expect(gate).toHaveLength(2));
        gate.pop()!();
        gate.pop()!();
        const replies = await running;

        const bought = replies.get('cb-buy');
        const closed = replies.get('cb-close');
        if (winner === 'claim') {
          expect(bought).toEqual({ ok: true });
          expect(closed.error).toMatch(/active listing/);
          expect(payments.transfer).toHaveBeenCalledTimes(1);
        } else {
          expect(closed.error).toBeUndefined();
          expect(bought).toEqual({ ok: false, reason: 'unavailable' });
          expect(payments.transfer).not.toHaveBeenCalled();
        }
      }
    });

    /**
     * MICA-148: a sale is announced to whatever registered (Hodlr's coin, from its own file), by
     * a read naming this call's own paid sale, and never at the sale's expense. Since MICA-521 only
     * a `buy` that paid is one.
     */
    describe('a sale listener', () => {
      const listener = { wants: true, sold: [] as number[], throws: false };
      onListingSold({
        minListedSeconds: 1800,
        wants: () => listener.wants,
        sold: (price) => {
          if (listener.throws) throw new Error('listener exploded');
          listener.sold.push(price);
        }
      });
      const saleReads = () =>
        dbMock.scalar.mock.calls.filter(([sql]) => String(sql).includes('FROM `mica_marketplace`'));

      beforeEach(() => {
        listener.wants = true;
        listener.sold = [];
        listener.throws = false;
      });

      it('reads back this call’s own paid sale, by seller and buyer, aged by its stored instant', async () => {
        dbMock.scalar.mockResolvedValue(75_000);
        expect(await call('buy', { id: 1, price: 900 }, BUYER)).toEqual({ ok: true });
        await settle();
        expect(listener.sold).toEqual([75_000]);
        const [[sql, params]] = saleReads();
        expect(String(sql)).toContain('`id` = ?');
        expect(String(sql)).toContain('`citizenid` = ?');
        expect(String(sql)).toContain("`status` = 'sold'");
        expect(String(sql)).toContain('`buyer_citizenid` IS NOT NULL');
        expect(String(sql)).toContain('`buyer_citizenid` = ?');
        expect(String(sql)).toContain('UNIX_TIMESTAMP(`created_at`) <= UNIX_TIMESTAMP() - ?');
        expect(params).toEqual([1, SELLER, BUYER, 1800]);
      });

      it('hands over nothing when the read finds no sale old enough', async () => {
        dbMock.scalar.mockResolvedValue(null);
        await call('buy', { id: 1, price: 900 }, BUYER);
        await settle();
        expect(saleReads()).toHaveLength(1);
        expect(listener.sold).toEqual([]);
      });

      it('is never told of a close, under either name, nor of a buy that did not pay', async () => {
        dbMock.single.mockResolvedValue({ id: 1, citizenid: 'CIT_A', status: 'active' });
        await call('markSold', { id: 1 }, 'CIT_A');
        await call('remove', { id: 1 }, 'CIT_A');
        dbMock.single.mockResolvedValue(listing());
        payments.transfer.mockResolvedValue({ ok: false, reason: 'insufficient_funds' });
        await call('buy', { id: 1, price: 900 }, BUYER);
        dbMock.update.mockResolvedValue(false);
        await call('buy', { id: 1, price: 900 }, BUYER);
        await settle();
        expect(saleReads()).toHaveLength(0);
        expect(listener.sold).toEqual([]);

        // The positive twin: the same listener, a buy that paid.
        dbMock.update.mockResolvedValue(true);
        payments.transfer.mockResolvedValue({ ok: true, from: BUYER, to: SELLER, amount: 900 });
        dbMock.scalar.mockResolvedValue(900);
        await call('buy', { id: 1, price: 900 }, BUYER);
        await settle();
        expect(listener.sold).toEqual([900]);
      });

      it('costs no read when the listener cannot act', async () => {
        listener.wants = false;
        await call('buy', { id: 1, price: 900 }, BUYER);
        await settle();
        expect(saleReads()).toHaveLength(0);
      });

      it('still reports the sale when a listener or its read fails', async () => {
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
          listener.throws = true;
          dbMock.scalar.mockResolvedValue(75_000);
          expect(await call('buy', { id: 1, price: 900 }, BUYER)).toEqual({ ok: true });
          listener.throws = false;
          dbMock.scalar.mockRejectedValue(new Error('read failed'));
          expect(await call('buy', { id: 1, price: 900 }, BUYER)).toEqual({ ok: true });
          await settle();
          expect(logged).toHaveBeenCalledTimes(2);
        } finally {
          logged.mockRestore();
        }
      });
    });
  });
});
