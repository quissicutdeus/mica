// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * MICA-427: a takedown and a restore are pushed to the phones that can see the row.
 *
 * Driven through `reports:resolve` and `reports:reopen`, the only two doors to
 * `moderateTarget`/`restoreTarget`, against a `Database` stub that answers by statement. What is
 * held: the push fires for each action once the write has committed, reaches exactly the
 * audience the declaring service implies (everyone online for a public feed, the live members
 * of a group, the owner of a private row, both ends of a DM under their own peer), and a push
 * that throws leaves the admin's answer and the report's resolution as they were.
 */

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
vi.mock('../lib/DiscordWebhook', () => ({ forwardReportFiled: vi.fn(), forwardAudit: vi.fn() }));

const ADMIN_SOURCE = 5;
/** Who is online, by source. The admin is not in it, so every push below is somebody else's. */
const ONLINE: Record<number, string> = { 11: 'CIT_A', 12: 'CIT_B', 13: 'CIT_C' };

const bridge = vi.hoisted(() => ({ onlineThrows: false }));
vi.mock('../lib/FrameworkBridge', () => {
  const online = (): Record<number, string> => ({ 11: 'CIT_A', 12: 'CIT_B', 13: 'CIT_C' });
  return {
    FrameworkBridge: {
      getPlayer: (src: number) =>
        src === 5 ? { citizenid: 'ADMIN1', source: 5, setMeta: () => {} } : null,
      getCitizenId: (src: number) => (src === 5 ? 'ADMIN1' : (online()[src] ?? null)),
      onlineSources: () => {
        if (bridge.onlineThrows) throw new Error('the core is restarting');
        return Object.keys(online()).map(Number);
      },
      getSourcesByCitizenId: (citizenids: readonly string[]) => {
        const out = new Map<string, number>();
        for (const [src, citizenid] of Object.entries(online())) {
          if (citizenids.includes(citizenid)) out.set(citizenid, Number(src));
        }
        return out;
      },
      getSourceByCitizenId: () => null,
      registerUsableItem: () => {}
    }
  };
});

import '../services/Reports';
// Each reportable table is declared by its service, so each has to have loaded.
import '../services/Messages';
import '../services/Media';
import '../services/Accounts';
import '../services/Blabber';
import '../services/DirectMessages';
import '../services/DarkchatMessages';
import '../services/Glimpse';
import '../services/GlimpseComments';
import '../services/Marketplace';
import '../services/Spark';
import { APP_EVENT_NET_EVENT } from '@mica/shared/appEvents';
import { MODERATION_APP_EVENT, parseModerationEvent } from '@mica/shared/moderationEvents';
import { defineService } from '../lib/defineService';

/**
 * A members service whose `localKey` and `foreignKey` are different columns, which no shipped
 * one has: Messages and Dark Chat use one name for both, so a swap of the two would pass every
 * case above. The stub answers each column differently, so here a swap reaches the wrong people.
 */
defineService({
  id: 'mod_items',
  table: 'mica_mod_items',
  reportable: { label: 'Item', previewColumn: 'body' },
  access: {
    read: 'members',
    write: 'members',
    membership: {
      table: 'mica_mod_members',
      foreignKey: 'thread_ref',
      localKey: 'thread_id',
      liveWhileNull: 'left_at'
    }
  },
  schema: { thread_id: 'int', body: 'string' }
});

/** What the stub answers, per test. */
let world: {
  report: Record<string, unknown>;
  /** The target row's status as `moderateTarget` reads it. */
  status: string;
  /** The target row as `moderationAudience` reads it. */
  target: Record<string, unknown> | null;
  members: { citizenid: string }[];
  dm: Record<string, unknown> | null;
  accountApp: string | null;
};

const report = (table: string, resolution = 'pending', prior: string | null = null) => ({
  id: 9,
  resolution,
  target_table: table,
  target_id: 4,
  category: 'spam',
  target_prior_status: prior
});

const route = (sql: string): unknown => {
  if (/FROM `mica_reports`/.test(sql)) return world.report;
  if (/FROM `mica_blabber_dms` d/.test(sql)) return world.dm;
  if (/SELECT `app` FROM `mica_accounts`/.test(sql)) return { app: world.accountApp };
  if (sql.trim().startsWith('SELECT `status` FROM')) return { status: world.status };
  // The throwaway service's row: its group under `thread_id`, and something else entirely
  // under `thread_ref`, so reading the wrong column names the wrong group.
  if (sql.includes('`thread_id` AS `parent`')) return { citizenid: 'CIT_A', parent: 40 };
  if (sql.includes('`thread_ref` AS `parent`')) return { citizenid: 'CIT_A', parent: 99 };
  if (sql.trim().startsWith('SELECT `citizenid`')) return world.target;
  return null;
};

beforeEach(() => {
  vi.clearAllMocks();
  bridge.onlineThrows = false;
  world = {
    report: report('mica_marketplace'),
    status: 'active',
    target: { citizenid: 'CIT_OWNER' },
    members: [],
    dm: null,
    accountApp: null
  };
  dbMock.single.mockImplementation(async (sql: string) => route(sql));
  dbMock.query.mockImplementation(async (sql: string, params: unknown[]) => {
    if (/FROM `mica_mod_members`/.test(sql)) {
      // Members of group 40 by the join table's own column; anybody else by the other one.
      if (/WHERE `thread_ref` = \?/.test(sql) && params[0] === 40) return [{ citizenid: 'CIT_B' }];
      return [{ citizenid: 'CIT_C' }];
    }
    return /FROM `mica_(messages_participants|darkchat_members)`/.test(sql) ? world.members : [];
  });
  dbMock.scalar.mockResolvedValue(0);
  dbMock.update.mockResolvedValue(true);
  dbMock.insert.mockResolvedValue(1);
  (globalThis as any).IsPlayerAceAllowed = () => true;
  (globalThis as any).GetConvar = (_n: string, f: string) => f;
  (globalThis as any).source = ADMIN_SOURCE;
  (globalThis as any).emitNet = vi.fn();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const emitted = () => (globalThis as any).emitNet.mock.calls as unknown[][];

/** Every moderation push so far, as (recipient citizenid, envelope). */
const pushes = () =>
  emitted()
    .filter((call) => call[0] === APP_EVENT_NET_EVENT)
    .map((call) => ({
      to: ONLINE[call[1] as number],
      envelope: call[2] as { app: string; event: string; payload: unknown; persisted: boolean }
    }));

/** The admin's own reply: every `emitNet` that is not a push. */
const reply = () => emitted().find((call) => call[0] !== APP_EVENT_NET_EVENT)?.[3];

const drive = async (action: 'resolve' | 'reopen', data: Record<string, unknown>) => {
  const handler = handlers.get(`mica:server:reports:${action}`);
  if (!handler) throw new Error(`no handler for ${action}`);
  await handler('cb-1', data);
};

/** The push is never awaited by the decision, so give it the turns it needs, then stop. */
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((done) => setTimeout(done, 0));
};

const takedown = async () => {
  await drive('resolve', { id: 9, action: 'moderate' });
  await settle();
};

const reopen = async () => {
  await drive('reopen', { id: 9 });
  await settle();
};

describe('a takedown is pushed to whoever can see the row', () => {
  it('reaches every online player for a public listing, in its app, as a parsed payload', async () => {
    await takedown();

    expect(reply()).toMatchObject({ ok: true, resolution: 'actioned' });
    const sent = pushes();
    expect(sent.map((p) => p.to).sort()).toEqual(['CIT_A', 'CIT_B', 'CIT_C']);
    for (const { envelope } of sent) {
      expect(envelope).toMatchObject({ app: 'marketplace', event: MODERATION_APP_EVENT });
      // Nothing stored, nothing toasted: an app refetches, the shade has nothing to show.
      expect(envelope.persisted).toBe(false);
      expect(parseModerationEvent(envelope.payload)).toEqual({
        service: 'marketplace',
        id: 4,
        action: 'hidden',
        parent_id: null
      });
    }
  });

  it('reaches only the live members of a message thread, under its conversation', async () => {
    world.report = report('mica_messages');
    world.target = { citizenid: 'CIT_A', parent: 77 };
    world.members = [{ citizenid: 'CIT_A' }, { citizenid: 'CIT_B' }];

    await takedown();

    const sent = pushes();
    expect(sent.map((p) => p.to).sort()).toEqual(['CIT_A', 'CIT_B']);
    for (const { envelope } of sent) {
      expect(envelope.app).toBe('messages');
      expect(envelope.payload).toEqual({
        service: 'messages',
        id: 4,
        action: 'hidden',
        parent_id: 77
      });
    }
    // The members are read for that conversation, live ones only.
    const read = dbMock.query.mock.calls.find((call: unknown[]) =>
      /mica_messages_participants/.test(String(call[0]))
    );
    expect(String(read?.[0])).toContain('`left_at` IS NULL');
    expect(read?.[1]).toEqual([77]);
  });

  it('reaches only the owner of a private photo', async () => {
    world.report = report('mica_media');
    world.target = { citizenid: 'CIT_B' };

    await takedown();

    const sent = pushes();
    expect(sent.map((p) => p.to)).toEqual(['CIT_B']);
    expect(sent[0].envelope.app).toBe('media');
    expect(sent[0].envelope.payload).toMatchObject({ service: 'media', parent_id: null });
  });

  it('tells each end of a DM under the peer it sees the thread as', async () => {
    world.report = report('mica_blabber_dms');
    world.dm = {
      from_account: 30,
      to_account: 31,
      from_owner: 'CIT_A',
      to_owner: 'CIT_C',
      app: 'blabber'
    };

    await takedown();

    const byRecipient = Object.fromEntries(pushes().map((p) => [p.to, p.envelope]));
    expect(Object.keys(byRecipient).sort()).toEqual(['CIT_A', 'CIT_C']);
    expect(byRecipient.CIT_A).toMatchObject({ app: 'blabber' });
    expect(byRecipient.CIT_A.payload).toMatchObject({ service: 'dms', parent_id: 31 });
    expect(byRecipient.CIT_C.payload).toMatchObject({ service: 'dms', parent_id: 30 });
  });

  it("names a comment's post, and sends an account's takedown to the account's own app", async () => {
    world.report = report('mica_glimpse_comments');
    world.target = { citizenid: 'CIT_A', parent: 55 };
    await takedown();
    expect(pushes()[0].envelope).toMatchObject({ app: 'glimpse' });
    expect(pushes()[0].envelope.payload).toMatchObject({
      service: 'glimpse_comments',
      parent_id: 55
    });

    (globalThis as any).emitNet = vi.fn();
    world.report = report('mica_accounts');
    world.accountApp = 'glimpse';
    await takedown();
    expect(
      pushes()
        .map((p) => p.to)
        .sort()
    ).toEqual(['CIT_A', 'CIT_B', 'CIT_C']);
    expect(pushes()[0].envelope).toMatchObject({ app: 'glimpse' });
    expect(pushes()[0].envelope.payload).toMatchObject({ service: 'accounts' });
  });

  /**
   * Owner-read, and pushed that way: telling everyone online that profile #N was taken down
   * would reach the players it blocked and players who never opened Spark. An open deck drops
   * it on its next refill.
   */
  it("tells only a dating profile's owner it was taken down", async () => {
    world.report = report('mica_spark');
    world.target = { citizenid: 'CIT_B' };

    await takedown();

    expect(pushes().map((p) => p.to)).toEqual(['CIT_B']);
    expect(pushes()[0].envelope).toMatchObject({ app: 'spark' });
  });

  it('pushes nothing for a row that was already erased', async () => {
    world.status = 'erased';

    await takedown();

    expect(reply()).toMatchObject({ ok: true, resolution: 'actioned' });
    expect(pushes()).toEqual([]);
  });

  /**
   * ESX reissues a deleted citizenid to the next character made, so an erased account's
   * `citizenid` may be a stranger's. The read drops each erased end — the stub returns what the
   * `LEFT JOIN` then answers, a null owner — and the other end is still told.
   */
  it('does not tell an erased end of a DM, and still tells the other', async () => {
    world.report = report('mica_blabber_dms');
    world.dm = {
      from_account: 30,
      to_account: 31,
      from_owner: null,
      to_owner: 'CIT_C',
      app: 'blabber'
    };

    await takedown();

    expect(pushes().map((p) => p.to)).toEqual(['CIT_C']);
    const read = String(
      dbMock.single.mock.calls.find((call: unknown[]) =>
        /FROM `mica_blabber_dms` d/.test(String(call[0]))
      )?.[0]
    ).replace(/\s+/g, ' ');
    expect(read).toContain("f.`id` = d.`from_account` AND f.`status` <> 'erased'");
    expect(read).toContain("t.`id` = d.`to_account` AND t.`status` <> 'erased'");
  });

  it('reads members by the join column and the group by the row column, never swapped', async () => {
    world.report = report('mica_mod_items');

    await takedown();

    expect(pushes().map((p) => p.to)).toEqual(['CIT_B']);
    expect(pushes()[0].envelope.payload).toMatchObject({ service: 'mod_items', parent_id: 40 });
  });

  /**
   * The audience is read off the row as it stands after the takedown, never before: a push
   * built ahead of the write could go out for a write that then refused.
   */
  it('reads the audience only after the status write', async () => {
    await takedown();

    const write = dbMock.update.mock.calls.findIndex((call: unknown[]) =>
      /UPDATE `mica_marketplace`/.test(String(call[0]))
    );
    const read = dbMock.single.mock.calls.findIndex((call: unknown[]) =>
      String(call[0]).trim().startsWith('SELECT `citizenid` FROM `mica_marketplace`')
    );
    expect(write).toBeGreaterThanOrEqual(0);
    expect(read).toBeGreaterThanOrEqual(0);
    expect(dbMock.single.mock.invocationCallOrder[read]).toBeGreaterThan(
      dbMock.update.mock.invocationCallOrder[write]
    );
  });

  it('pushes nothing for a row another report had already taken down', async () => {
    world.status = 'moderated';

    await takedown();

    expect(reply()).toMatchObject({ ok: true, resolution: 'actioned' });
    expect(pushes()).toEqual([]);
  });

  it('pushes nothing for a dismissal', async () => {
    await drive('resolve', { id: 9, action: 'dismiss' });
    await settle();

    expect(pushes()).toEqual([]);
  });
});

describe('a restore is pushed the same way', () => {
  it('reaches every online player for a public listing, as restored', async () => {
    world.report = report('mica_marketplace', 'actioned', 'active');

    await reopen();

    expect(reply()).toMatchObject({ ok: true, resolution: 'pending' });
    const sent = pushes();
    expect(sent.map((p) => p.to).sort()).toEqual(['CIT_A', 'CIT_B', 'CIT_C']);
    expect(sent[0].envelope.payload).toEqual({
      service: 'marketplace',
      id: 4,
      action: 'restored',
      parent_id: null
    });
  });

  it('reaches only the members of a Dark Chat channel, under the channel', async () => {
    world.report = report('mica_darkchat_messages', 'actioned', 'active');
    world.target = { citizenid: 'CIT_A', parent: 12 };
    world.members = [{ citizenid: 'CIT_C' }];

    await reopen();

    expect(pushes().map((p) => p.to)).toEqual(['CIT_C']);
    expect(pushes()[0].envelope).toMatchObject({ app: 'darkchat' });
    expect(pushes()[0].envelope.payload).toMatchObject({
      service: 'darkchat_messages',
      action: 'restored',
      parent_id: 12
    });
  });

  it('tells only the owner when a dating profile comes back', async () => {
    world.report = report('mica_spark', 'actioned', 'active');
    world.target = { citizenid: 'CIT_B' };

    await reopen();

    expect(pushes().map((p) => p.to)).toEqual(['CIT_B']);
    expect(pushes()[0].envelope).toMatchObject({ app: 'spark' });
    expect(pushes()[0].envelope.payload).toMatchObject({ service: 'spark', action: 'restored' });
  });

  it('pushes nothing when the restore moved nothing', async () => {
    world.report = report('mica_marketplace', 'actioned', 'active');
    // The claim succeeds, the status move matches no row.
    dbMock.update.mockImplementation(async (sql: string) => /mica_reports/.test(sql));

    await reopen();

    expect(reply()).toMatchObject({ error: expect.any(String) });
    expect(pushes()).toEqual([]);
  });

  it('pushes nothing for a row put back as erased', async () => {
    world.report = report('mica_marketplace', 'actioned', 'erased');

    await reopen();

    expect(reply()).toMatchObject({ ok: true, resolution: 'pending' });
    expect(pushes()).toEqual([]);
  });
});

describe('pushes about one row arrive in the order the decisions were made', () => {
  /**
   * A takedown reopened a moment later. The takedown's audience read is held until the reopen
   * has finished, as a slow read would be: without serialising per row, `restored` goes out
   * first and `hidden` lands last, leaving every open view showing a restored row as gone.
   */
  it('delivers hidden before restored when the hide is slow', async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((done) => {
      release = done;
    });
    let first = true;
    dbMock.single.mockImplementation(async (sql: string) => {
      if (first && sql.trim().startsWith('SELECT `citizenid` FROM `mica_marketplace`')) {
        first = false;
        await held;
      }
      return route(sql);
    });

    await drive('resolve', { id: 9, action: 'moderate' });
    world.report = report('mica_marketplace', 'actioned', 'active');
    await drive('reopen', { id: 9 });
    await settle();
    release();
    await settle();

    const toA = pushes()
      .filter((p) => p.to === 'CIT_A')
      .map((p) => (p.envelope.payload as { action: string }).action);
    expect(toA).toEqual(['hidden', 'restored']);
  });
});

describe('a declaration that names a group column it does not have is refused', () => {
  it('throws at declaration rather than at the first push', () => {
    expect(() =>
      defineService({
        id: 'mod_bad_parent',
        table: 'mica_mod_bad_parent',
        reportable: { label: 'Bad', previewColumn: 'body', parentColumn: 'post_id' },
        schema: { body: 'string' }
      })
    ).toThrow(/parentColumn 'post_id' is not a column/);
  });
});

describe('a push that fails never fails the decision', () => {
  const releases = () =>
    dbMock.update.mock.calls.filter(
      (call: unknown[]) =>
        /mica_reports/.test(String(call[0])) && (call[1] as unknown[])?.[0] === 'pending'
    );

  it('leaves a takedown actioned when the push throws', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    bridge.onlineThrows = true;

    await takedown();

    expect(reply()).toMatchObject({ ok: true, resolution: 'actioned' });
    // The claim was not released over content that is down.
    expect(releases()).toEqual([]);
    expect(pushes()).toEqual([]);
    expect(logged.mock.calls.flat().join(' ')).toMatch(/mica_marketplace #4 was hidden/);
  });

  it('leaves a restore reopened when delivering the push throws', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    world.report = report('mica_marketplace', 'actioned', 'active');
    (globalThis as any).emitNet = vi.fn((event: string) => {
      if (event === APP_EVENT_NET_EVENT) throw new Error('the client is gone');
    });

    await reopen();

    expect(reply()).toMatchObject({ ok: true, resolution: 'pending' });
    // Not put back to actioned: the content is restored and the report says so.
    const reverted = dbMock.update.mock.calls.filter(
      (call: unknown[]) =>
        /mica_reports/.test(String(call[0])) && (call[1] as unknown[])?.[0] === 'actioned'
    );
    expect(reverted).toEqual([]);
    expect(logged.mock.calls.flat().join(' ')).toMatch(/mica_marketplace #4 was restored/);
  });
});
