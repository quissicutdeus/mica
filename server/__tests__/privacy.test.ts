// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * MICA-168: a player's export and delete of everything micaOS holds for their character.
 *
 * `Database` is mocked, so every statement is asserted as text; whether MariaDB accepts the
 * export's `SELECT … LENGTH(col) AS col_bytes … LIMIT ?` is `pnpm test:schema`'s question.
 * The whole service barrel is loaded, so `ownedTables()` is the real set and every owned
 * table's export plan is held to the rules below — not a sample of them.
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

vi.mock('../lib/orphanSweep', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/orphanSweep')>();
  return { ...actual, purgeOwnedRows: vi.fn(actual.purgeOwnedRows) };
});

import '../services';
import { FrameworkBridge } from '../lib/FrameworkBridge';
import { __resetRateLimits } from '../lib/rateLimit';
import { AUDIT_LOG_TABLE } from '../lib/AuditLogger';
import { plaintextBytesSql } from '../lib/contentCipher';
import { ownedTables, purgeOwnedRows } from '../lib/orphanSweep';
import { hasStatus } from '../lib/sweep/tables';
import { moderateTarget, restoreTarget } from '../lib/moderation';
import {
  EXPORT_EXCLUDED,
  SELF_SERVICE_EXCEPT,
  __resetPrivacyLimits,
  __setPrivacyClock,
  DELETE_INTERVAL_MS,
  EXPORT_BURST,
  EXPORT_LIMIT_CHARS,
  ROW_CAP,
  exportCategories,
  exportSql,
  planFor
} from '../services/Privacy';

const player = { current: 'CIT_A' };

/** Owned tables the export reads: all of them but the moderation ledger. */
const exported = () => ownedTables().filter(({ table }) => !EXPORT_EXCLUDED.has(table));
/** Tables a self-service delete never touches at all. */
const WHOLE_KEPT = [
  'mica_audit_logs',
  'mica_import_ledger',
  'mica_devices',
  'mica_phone_numbers',
  'mica_battery',
  'mica_lockscreen'
];

const call = async (action: string, data: unknown, citizenid = 'CIT_A') => {
  const handler = handlers.get(`mica:server:privacy:${action}`);
  if (!handler) throw new Error(`no handler for ${action}`);
  player.current = citizenid;
  (globalThis as any).source = 5;
  (globalThis as any).emitNet = vi.fn();
  await handler('cb-1', data);
  return (globalThis.emitNet as any).mock.calls[0]?.[3];
};

let clock = 1_000_000;

/**
 * Tables a self-service delete erases (MICA-428): every owned table with a status to move, but
 * the ones it keeps whole. A status-less one (an attachment row) has nothing to move.
 */
const erasable = () =>
  ownedTables()
    .map(({ table }) => table)
    .filter((table) => hasStatus(table) && !WHOLE_KEPT.includes(table));

/**
 * Every table the self-service erase writes here. The rows hanging off an account or a profile by
 * id (`registerDependentRows`, MICA-429) are reached through the parent ids the purge reads back
 * as erased; this stand-in answers that read with none, so they write nothing here. Their erase
 * is `orphanSweep.test`'s, and test:endpoints' through the real handlers.
 */
const reached = () => erasable();

/** The erase of one table, as `purgePlanned` writes it, and the table it names. */
const ERASE = /^UPDATE `(\w+)` SET `status` = \?.*? WHERE/;
const erases = () =>
  dbMock.query.mock.calls.filter((c: any[]) => ERASE.test(String(c[0]).replace(/\s+/g, ' ')));
const eraseOf = (table: string) =>
  erases().find((c: any[]) => ERASE.exec(String(c[0]))?.[1] === table);

/**
 * A database for the self-service erase: each status table moves one row the first time it is
 * asked and none after, which ends its loop; every read finds nothing, and `keptRows` is how
 * many of a table's rows the count afterwards finds left as they were.
 */
let erasedOnce = new Set<string>();
let keptRows: Record<string, number> = {};
const answer = (sql: string): unknown => {
  if (sql.startsWith('SELECT')) return [];
  const table = ERASE.exec(sql.replace(/\s+/g, ' '))?.[1] ?? sql;
  if (erasedOnce.has(table)) return { affectedRows: 0 };
  erasedOnce.add(table);
  return { affectedRows: 1 };
};
const keptCount = async (sql: string): Promise<number> =>
  keptRows[/^SELECT COUNT\(\*\) FROM `(\w+)`/.exec(String(sql))?.[1] ?? ''] ?? 0;
const auditInserts = () =>
  dbMock.insert.mock.calls.filter((c: any[]) => String(c[0]).includes(AUDIT_LOG_TABLE));
const selects = () =>
  dbMock.query.mock.calls.filter((c: any[]) => String(c[0]).startsWith('SELECT `'));

beforeEach(() => {
  vi.clearAllMocks();
  __resetRateLimits();
  __resetPrivacyLimits();
  clock = 1_000_000;
  erasedOnce = new Set();
  keptRows = {};
  dbMock.scalar.mockImplementation(keptCount);
  __setPrivacyClock(() => clock);
  vi.spyOn(FrameworkBridge, 'getPlayer').mockImplementation(
    () => ({ citizenid: player.current, source: 5, setMeta: () => {} }) as any
  );
  dbMock.query.mockImplementation(async (sql: string) => answer(String(sql)));
  dbMock.insert.mockResolvedValue(1);
});

afterEach(() => {
  __setPrivacyClock();
  vi.restoreAllMocks();
});

describe('what an export selects (MICA-168)', () => {
  const plans = () => exported().map((owned) => ({ owned, plan: planFor(owned) }));
  const planOf = (table: string) => plans().find(({ owned }) => owned.table === table)!.plan!;

  it('leaves out what an erase hid, from every table with a status (MICA-428)', () => {
    // The player's own delete erases their rows and keeps them for staff; the player's export
    // must not hand them back. A table with no status has nothing an erase moved.
    for (const { owned, plan } of plans()) {
      const sql = exportSql(plan!);
      const hasStatus = plan!.hidesErased;
      expect(sql.includes(" AND `status` <> 'erased'"), owned.table).toBe(hasStatus);
    }
    expect(planOf('mica_notes').hidesErased).toBe(true);
    // A reaction has a status since MICA-429; an attachment row still has none.
    expect(planOf('mica_messages_reactions').hidesErased).toBe(true);
    expect(planOf('mica_messages_attachments').hidesErased).toBe(false);
  });

  it('keeps an expired row in the export: it is still stored, and still the player own', () => {
    // A retention window hid it from the app; nobody asked for it to be gone. Only an erase is
    // left out, so the export names no other status (MICA-428 review).
    for (const table of ['mica_messages', 'mica_media', 'mica_blabber_dms', 'mica_notifications']) {
      const sql = exportSql(planOf(table));
      expect(sql, table).toContain(" AND `status` <> 'erased'");
      expect(sql, table).not.toMatch(/'expired'|'deleted'|'moderated'/);
    }
  });

  it('has a plan for every exported table, so no category silently goes missing', () => {
    expect(exported().length).toBeGreaterThan(20);
    for (const { owned, plan } of plans()) expect(plan, owned.table).not.toBeNull();
  });

  it('selects no credential-looking column from any table', () => {
    const credential = /(^|_)(hash|salt|token|secret|password|passcode|pin)(_|$)/;
    for (const { owned, plan } of plans()) {
      for (const column of [...plan!.plain, ...plan!.sized]) {
        expect(credential.test(column), `${owned.table}.${column}`).toBe(false);
      }
    }
    expect(planOf('mica_lockscreen').withheld).toEqual(['passcode_hash', 'passcode_salt']);
  });

  it('exports media bytes as sizes and keeps a hosted url', () => {
    const media = planOf('mica_media');
    expect(media.sized.toSorted()).toEqual(['data', 'thumbnail']);
    expect(media.plain).toContain('url');
    expect(media.plain).not.toContain('data');
    expect(planOf('mica_contacts').sized).toEqual(['avatar']);

    const sql = exportSql(media);
    // Sealed since MICA-431, so measured as the plaintext they hold, not their stored length.
    expect(sql).toContain(`${plaintextBytesSql('`data`')} AS \`data_bytes\``);
    expect(sql).toContain(`${plaintextBytesSql('`thumbnail`')} AS \`thumbnail_bytes\``);
    expect(sql).not.toMatch(/(^|[ ,])`data`,/);
    // A column not sealed is measured as before: the same plan, on a table that seals nothing.
    expect(exportSql({ ...planOf('mica_contacts'), table: 'no_sealed_columns' })).toContain(
      'LENGTH(`avatar`) AS `avatar_bytes`'
    );
    // The avatar is sealed since MICA-432, so it is measured as the plaintext it holds too.
    expect(exportSql(planOf('mica_contacts'))).toContain(
      `${plaintextBytesSql('`avatar`')} AS \`avatar_bytes\``
    );
  });

  it("withholds another player's identity and the other side of a thread", () => {
    expect(planOf('mica_reports').withheld).toContain('target_author');
    expect(planOf('mica_invoices').withheld).toContain('payee');
    expect(planOf('mica_marketplace').withheld).toContain('buyer_citizenid');
    expect(planOf('mica_messages_conversations').withheld).toEqual(
      expect.arrayContaining(['participant_a', 'participant_b', 'pair_key'])
    );
  });

  it('never selects the owner column, and binds the owner as a value', () => {
    for (const { owned, plan } of plans()) {
      expect(plan!.plain, owned.table).not.toContain(owned.column);
      expect(exportSql(plan!)).toMatch(new RegExp(`WHERE \`${owned.column}\` = \\? .*LIMIT \\?$`));
    }
  });
});

/**
 * Every exported table's column lists, pinned. The name rules in `planFor` (credential names,
 * byte types, `citizenId` columns) still run, belt and braces; this is what makes a new
 * column's exposure a decision rather than a default. When it fails, read the new column and
 * either add it here or withhold it in `Privacy.ts`.
 */
const EXPORTED_COLUMNS: Record<string, { plain: string[]; sized: string[]; withheld: string[] }> = {
  mica_notifications: {
    plain: [
      'id',
      'status',
      'created_at',
      'updated_at',
      'device_id',
      'app',
      'kind',
      'title',
      'body',
      'avatar',
      'deep_link',
      'read_at',
      'cleared_at'
    ],
    sized: [],
    withheld: []
  },
  mica_accounts: {
    plain: [
      'id',
      'status',
      'created_at',
      'updated_at',
      'app',
      'handle',
      'display_name',
      'avatar',
      'bio'
    ],
    sized: [],
    withheld: []
  },
  mica_battery: {
    plain: ['id', 'status', 'created_at', 'updated_at', 'device_id', 'level'],
    sized: [],
    withheld: []
  },
  mica_settings: {
    plain: [
      'id',
      'status',
      'created_at',
      'updated_at',
      'device_id',
      'app',
      'setting_key',
      'setting_value'
    ],
    sized: [],
    withheld: ['live_device']
  },
  mica_media: {
    plain: [
      'id',
      'status',
      'created_at',
      'updated_at',
      'device_id',
      'kind',
      'url',
      'mime_type',
      'width',
      'height',
      'duration_ms',
      'byte_size',
      'alt_text'
    ],
    sized: ['data', 'thumbnail'],
    // MICA-358: the quota's record of what the row costs — the server's, not the player's.
    withheld: ['stored_bytes']
  },
  mica_blabber: {
    plain: [
      'id',
      'status',
      'created_at',
      'updated_at',
      'account_id',
      'body',
      'reply_to',
      'mouth_of',
      'root_id'
    ],
    sized: [],
    // MICA-330: `mouth_of` again while live, NULL otherwise — the unique key's, not the player's.
    withheld: ['mouth_key']
  },
  mica_blabber_attachments: { plain: ['id', 'blab_id', 'media_id'], sized: [], withheld: [] },
  mica_blabber_dms: {
    plain: [
      'id',
      'status',
      'created_at',
      'updated_at',
      'from_account',
      'to_account',
      'body',
      'read_at'
    ],
    sized: [],
    withheld: []
  },
  mica_darkchat: {
    plain: ['id', 'status', 'created_at', 'updated_at', 'name'],
    sized: [],
    // MICA-254: a key to a room other people speak in. MICA-432: the channel's seal key and the
    // code's blind index, the server's own.
    withheld: ['seal_key', 'code', 'code_index']
  },
  mica_darkchat_members: {
    plain: ['id', 'channel_id', 'alias', 'status', 'left_at', 'created_at'],
    sized: [],
    // MICA-432: the alias's and the handle's blind indexes beside them.
    withheld: ['alias_index', 'handle', 'handle_index', 'alias_key', 'live_citizen']
  },
  mica_darkchat_messages: {
    plain: [
      'id',
      'status',
      'created_at',
      'updated_at',
      'channel_id',
      'author_member_id',
      'bot_alias',
      'body'
    ],
    sized: [],
    withheld: []
  },
  mica_glimpse: {
    plain: ['id', 'status', 'created_at', 'updated_at', 'account_id', 'caption'],
    sized: [],
    withheld: []
  },
  mica_glimpse_attachments: { plain: ['id', 'post_id', 'media_id'], sized: [], withheld: [] },
  // MICA-255. `live_citizen` is the citizenid again while the profile is not deleted.
  mica_spark: {
    plain: ['id', 'status', 'created_at', 'updated_at', 'account_id', 'age', 'bio', 'looking_for'],
    sized: [],
    withheld: ['live_citizen']
  },
  mica_spark_photos: {
    plain: ['id', 'profile_id', 'media_id', 'position', 'status'],
    sized: [],
    withheld: []
  },
  // MICA-82. Every plain column is the player's own record of a round they staked: the game,
  // what they staked and were paid, the cash-out multiplier, and `result` (their roulette bets
  // and the number, or a Crash round's start time). `crash_point` is the hidden outcome while a
  // round is in play, so it is player data only once settled: Casino's export filter keeps
  // `active` rows out entirely. `active_crash` is the citizenid again while a round is live.
  mica_casino_rounds: {
    plain: [
      'id',
      'status',
      'created_at',
      'updated_at',
      'game',
      'stake',
      'payout',
      'multiplier',
      'crash_point',
      'result'
    ],
    sized: [],
    withheld: ['active_crash']
  },
  mica_glimpse_comments: {
    plain: ['id', 'status', 'created_at', 'updated_at', 'account_id', 'post_id', 'body'],
    sized: [],
    withheld: []
  },
  mica_blocklist: {
    plain: ['id', 'status', 'created_at', 'updated_at', 'device_id', 'number'],
    sized: [],
    withheld: ['live_device']
  },
  mica_devices: {
    plain: ['id', 'status', 'created_at', 'updated_at', 'device_id', 'kind', 'claimed'],
    sized: [],
    // MICA-335: the server's own record of whether the device's set-up finished.
    withheld: ['setup_pending']
  },
  mica_contacts: {
    plain: [
      'id',
      'status',
      'created_at',
      'updated_at',
      'device_id',
      'firstname',
      'lastname',
      'phone',
      'email',
      'ringtone',
      'favorite',
      // MICA-335: which owner default the row was seeded as. The player's, and harmless.
      'default_number'
    ],
    sized: ['avatar'],
    // MICA-335: the number's key while live, NULL otherwise — the unique key's, not the player's.
    // MICA-432: the number's blind index, the server's to match on.
    withheld: ['phone_index', 'phone_key']
  },
  mica_messages_conversations: {
    plain: ['id', 'status', 'created_at', 'updated_at', 'is_group', 'name', 'absent_number'],
    sized: [],
    // MICA-432: the thread's seal key, the server's own.
    withheld: ['seal_key', 'participant_a', 'participant_b', 'pair_key']
  },
  mica_messages_participants: {
    plain: [
      'id',
      'conversation_id',
      'device_id',
      'role',
      'status',
      'last_read',
      'created_at',
      'left_at',
      'archived_at',
      'updated_at'
    ],
    sized: [],
    withheld: ['live_device']
  },
  mica_highscores: {
    plain: ['id', 'status', 'created_at', 'updated_at', 'app', 'score'],
    sized: [],
    withheld: ['live_citizen']
  },
  mica_hodlr: {
    plain: ['id', 'status', 'created_at', 'updated_at', 'quantity'],
    sized: [],
    withheld: ['live_citizen']
  },
  mica_import_ledger: {
    plain: [
      'id',
      'status',
      'created_at',
      'updated_at',
      'source',
      'source_table',
      'source_key',
      'target_table',
      'target_id'
    ],
    sized: [],
    withheld: []
  },
  mica_invoices: {
    plain: [
      'id',
      'status',
      'created_at',
      'updated_at',
      'from_label',
      'amount',
      'memo',
      'society',
      'resource',
      'expires_at',
      'paid_at'
    ],
    sized: [],
    withheld: ['payee']
  },
  mica_lockscreen: {
    plain: ['id', 'status', 'created_at', 'updated_at', 'device_id'],
    sized: [],
    withheld: ['passcode_hash', 'passcode_salt']
  },
  mica_mail: {
    plain: [
      'id',
      'status',
      'created_at',
      'updated_at',
      'sender',
      'sender_address',
      'subject',
      'content',
      'read'
    ],
    sized: [],
    withheld: []
  },
  mica_marketplace: {
    plain: [
      'id',
      'status',
      'created_at',
      'updated_at',
      'title',
      'price',
      'description',
      'seller_phone'
    ],
    sized: [],
    // MICA-521: the buyer is another player, on the seller's row.
    withheld: ['buyer_citizenid']
  },
  mica_marketplace_attachments: {
    plain: ['id', 'listing_id', 'media_id'],
    sized: [],
    withheld: []
  },
  mica_messages: {
    plain: [
      'id',
      'status',
      'created_at',
      'updated_at',
      'conversation_id',
      'message',
      'reply_to_id',
      'external_sender'
    ],
    sized: [],
    withheld: []
  },
  mica_messages_attachments: { plain: ['id', 'message_id', 'photo_id'], sized: [], withheld: [] },
  mica_messages_reactions: {
    plain: ['id', 'message_id', 'emoji', 'status', 'created_at'],
    sized: [],
    withheld: ['live_message']
  },
  mica_notes: {
    plain: ['id', 'status', 'created_at', 'updated_at', 'device_id', 'title', 'content'],
    sized: [],
    withheld: []
  },
  mica_phone_call_log: {
    plain: ['id', 'status', 'created_at', 'updated_at', 'device_id', 'kind', 'number', 'duration'],
    sized: [],
    withheld: []
  },
  mica_phone_numbers: {
    plain: ['id', 'status', 'created_at', 'updated_at', 'number', 'device_id'],
    sized: [],
    withheld: []
  },
  mica_places: {
    plain: [
      'id',
      'status',
      'created_at',
      'updated_at',
      'device_id',
      'name',
      'street_label',
      // MICA-432: where the place is, one sealed value, opened for the player like the name.
      'position'
    ],
    sized: [],
    withheld: []
  },
  mica_reports: {
    plain: [
      'id',
      'status',
      'created_at',
      'updated_at',
      'target_table',
      'target_id',
      'category',
      'note',
      'resolution',
      'reporter_label'
    ],
    sized: [],
    withheld: ['target_preview', 'target_author', 'target_prior_status']
  }
};

describe('the exported columns are a decision (MICA-168)', () => {
  it('matches the pinned list for every exported table, and no table is unpinned', () => {
    const actual: Record<string, unknown> = {};
    for (const owned of exported()) {
      const plan = planFor(owned)!;
      actual[owned.table] = { plain: plan.plain, sized: plan.sized, withheld: plan.withheld };
    }
    expect(actual).toEqual(EXPORTED_COLUMNS);
  });

  it("withholds a report's preview of the reported content", () => {
    expect(EXPORTED_COLUMNS.mica_reports.withheld).toContain('target_preview');
  });
});

describe('privacy:export', () => {
  it('reads every owned table for the session citizenid only', async () => {
    const reply = await call('export', undefined);

    expect(reply.error).toBeUndefined();
    expect(selects()).toHaveLength(exported().length);
    // The moderation ledger is a record about the player, not theirs to take away.
    expect(selects().some((c: any[]) => String(c[0]).includes(AUDIT_LOG_TABLE))).toBe(false);
    expect(reply.categories.map((c: any) => c.category)).not.toContain('audit_logs');
    for (const c of selects()) {
      // Dark Chat's messages carry their window between the two (MICA-254).
      const windowed = String(c[0]).includes('`mica_darkchat_messages`');
      expect(c[1]).toEqual(windowed ? ['CIT_A', 24, ROW_CAP + 1] : ['CIT_A', ROW_CAP + 1]);
    }
    expect(reply.categories.map((c: any) => c.category)).toContain('notes');
    // The id is all the server sends; the web labels it (`privacyLabels.test.ts`).
    expect(Object.keys(reply.categories[0]).toSorted()).toEqual([
      'category',
      'rows',
      'truncated',
      'withheld'
    ]);
    expect(reply.categories.map((c: any) => c.category)).toEqual(exportCategories());
    expect(reply.truncated).toBe(false);
  });

  it('refuses a payload that names a citizenid, and reads nothing', async () => {
    const reply = await call('export', { citizenid: 'CIT_VICTIM' });

    expect(reply).toMatchObject({ error: expect.any(String) });
    expect(dbMock.query).not.toHaveBeenCalled();
  });

  it('marks a category cut at the row cap', async () => {
    const many = Array.from({ length: ROW_CAP + 1 }, (_, i) => ({ id: i + 1, title: 't' }));
    dbMock.query.mockImplementation(async (sql: string) =>
      sql.includes('FROM `mica_notes`') ? many : []
    );

    const reply = await call('export', undefined);
    const notes = reply.categories.find((c: any) => c.category === 'notes');

    expect(notes.rows).toHaveLength(ROW_CAP);
    expect(notes.truncated).toBe('rows');
    expect(reply.truncated).toBe(true);
  });

  it('marks the category that crosses the size budget and every one after it', async () => {
    const big = 'x'.repeat(200_000);
    const rows = Array.from({ length: 8 }, (_, i) => ({ id: i + 1, content: big }));
    const tables = ownedTables().map(({ table }) => table);
    const first = tables[0];
    dbMock.query.mockImplementation(async (sql: string) =>
      sql.includes(`FROM \`${first}\``) ? rows : []
    );

    const reply = await call('export', undefined);
    const spent = JSON.stringify(reply.categories.flatMap((c: any) => c.rows)).length;

    expect(reply.categories[0].truncated).toBe('size');
    expect(reply.categories[0].rows.length).toBeLessThan(8);
    expect(spent).toBeLessThanOrEqual(EXPORT_LIMIT_CHARS + 1000);
    for (const c of reply.categories.slice(1)) expect(c.truncated).toBe('size');
    // Past the budget nothing more is read.
    expect(selects()).toHaveLength(1);
    expect(reply.limitChars).toBe(EXPORT_LIMIT_CHARS);
  });

  it('refuses the whole export when one table cannot be read', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    dbMock.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM `mica_notes`')) throw new Error('gone');
      return [];
    });

    const reply = await call('export', undefined);
    errors.mockRestore();

    expect(reply).toMatchObject({ key: 'server.privacy.exportFailed' });
    expect(reply.categories).toBeUndefined();
    expect(auditInserts()).toHaveLength(0);
  });

  it('allows three exports per rolling minute per citizenid', async () => {
    for (let i = 0; i < EXPORT_BURST; i++) {
      expect((await call('export', undefined)).error, `export ${i + 1}`).toBeUndefined();
      clock += 10_000;
    }

    // The fourth inside the minute waits for the oldest to leave the window: 60s - 30s.
    expect(await call('export', undefined)).toMatchObject({
      key: 'server.privacy.exportTooSoon',
      params: { seconds: 30 }
    });
    // Another character is not held by the first one's window.
    expect((await call('export', undefined, 'CIT_B')).error).toBeUndefined();

    // Rolling, not fixed: once the first leaves, exactly one more fits.
    clock += 30_000;
    expect((await call('export', undefined)).error).toBeUndefined();
    expect(await call('export', undefined)).toMatchObject({
      key: 'server.privacy.exportTooSoon',
      params: { seconds: 10 }
    });
  });

  it('audit-logs the export with counts and no content', async () => {
    dbMock.query.mockImplementation(async (sql: string) =>
      sql.includes('FROM `mica_notes`') ? [{ id: 1, title: 'SECRET TITLE' }] : []
    );

    await call('export', undefined);

    const [entry] = auditInserts();
    expect(entry[1].slice(0, 4)).toEqual(['CIT_A', 'viewed', 'privacy', 'export']);
    expect(entry[1][6]).toContain('"rows":1');
    expect(entry[1][6]).not.toContain('SECRET');
  });
});

describe('privacy:delete', () => {
  it('refuses without the exact confirmation word, and deletes nothing', async () => {
    for (const confirm of ['', 'delete', 'DELETE ', 'yes']) {
      const reply = await call('delete', { confirm });
      expect(reply, confirm).toMatchObject({
        key: 'server.privacy.confirmRequired',
        params: { word: 'DELETE' }
      });
    }
    expect(await call('delete', {})).toMatchObject({ error: expect.any(String) });
    expect(purgeOwnedRows).not.toHaveBeenCalled();
    expect(dbMock.query).not.toHaveBeenCalled();

    // A wrong word does not spend the hour.
    expect((await call('delete', { confirm: 'DELETE' })).error).toBeUndefined();
  });

  it('refuses a payload that names a citizenid before anything is purged', async () => {
    // The contract's object is strict, so an injected `citizenid` never reaches the handler:
    // the request is refused whole rather than run for somebody.
    const reply = await call('delete', { confirm: 'DELETE', citizenid: 'CIT_VICTIM' });

    expect(reply).toMatchObject({ error: expect.stringContaining('citizenid') });
    expect(purgeOwnedRows).not.toHaveBeenCalled();
    expect(dbMock.query).not.toHaveBeenCalled();
  });

  it('erases through purgeOwnedRows for whichever character the session is', async () => {
    await call('delete', { confirm: 'DELETE' }, 'CIT_B');

    expect(purgeOwnedRows).toHaveBeenCalledTimes(1);
    expect(purgeOwnedRows).toHaveBeenCalledWith('CIT_B', { except: SELF_SERVICE_EXCEPT });
    // One status change per table, bound to the session's citizenid, and no delete anywhere.
    expect(
      erases()
        .map((c: any[]) => ERASE.exec(String(c[0]))![1])
        .toSorted()
    ).toEqual(reached().toSorted());
    for (const c of erases()) expect(c[1].slice(0, 2)).toEqual(['erased', 'CIT_B']);
    expect(dbMock.query.mock.calls.some((c: any[]) => /\bDELETE\b/.test(String(c[0])))).toBe(false);
  });

  it('erases a reported row with the rest, and answers what it left as it was', async () => {
    // MICA-428: nothing is deleted, so a row under an open report is kept anyway; it is hidden
    // from the player and everyone else like the rest. What stays as it was is counted.
    keptRows.mica_messages = 2;

    const reply = await call('delete', { confirm: 'DELETE' });

    expect(reply).toEqual({ complete: true, removed: reached().length, kept: 2, failed: [] });
    const erase = eraseOf('mica_messages')!;
    expect(String(erase[0])).not.toContain('`mica_reports`');
  });

  /**
   * MICA-426, the owner's decision: a row a takedown holds (`moderated`) is evidence, and the
   * player's own delete leaves it where it is. Its takedowns are then told the player erased it,
   * so a reopen puts back `erased` rather than live. Read after the erase (MICA-428), so a
   * takedown that landed before the write is found too.
   */
  it("leaves a moderated row in the player's own delete, and records it as erased", async () => {
    dbMock.query.mockImplementation(async (raw: string) => {
      const sql = String(raw);
      if (sql.includes('FROM `mica_messages` WHERE') && sql.includes("`status` = 'moderated'")) {
        return [{ id: 2 }];
      }
      return answer(sql);
    });

    const reply = await call('delete', { confirm: 'DELETE' });

    expect(reply).toMatchObject({ complete: true, failed: [] });
    expect(String(eraseOf('mica_messages')![0])).toContain(
      "`mica_messages`.`status` NOT IN ('moderated', ?)"
    );
    const calls = dbMock.query.mock.calls.map((c: any[]) => String(c[0]));
    const erasedAt = calls.findIndex((sql) => sql.startsWith('UPDATE `mica_messages`'));
    const readAt = calls.findIndex(
      (sql) => sql.includes('FROM `mica_messages` WHERE') && sql.includes("= 'moderated'")
    );
    expect(erasedAt).toBeLessThan(readAt);
    const records = dbMock.update.mock.calls.filter((c: any[]) =>
      String(c[0]).startsWith('UPDATE `mica_reports` SET `target_prior_status` = ?')
    );
    expect(records.map((c: any[]) => c[1])).toEqual([['erased', 'mica_messages', 2]]);
  });

  /**
   * A row under a pending report when its player deletes everything is erased with the rest,
   * kept and hidden. A takedown afterwards records `erased`, and the reopen puts back what the
   * player left: nothing showing.
   */
  it('a pending report, the delete, a takedown and a reopen: the row comes back erased', async () => {
    const status = new Map([
      [1, 'active'],
      [2, 'active']
    ]);
    dbMock.query.mockImplementation(async (raw: string, params: unknown[] = []) => {
      const sql = String(raw);
      if (sql.startsWith('UPDATE `mica_messages` SET `status` = ?')) {
        let moved = 0;
        for (const [id, st] of status) {
          if (!['moderated', 'erased'].includes(st)) {
            status.set(id, String(params[0]));
            moved += 1;
          }
        }
        return { affectedRows: moved };
      }
      return answer(sql);
    });
    dbMock.single.mockImplementation(async (sql: string, params: unknown[]) =>
      String(sql).startsWith('SELECT `status` FROM `mica_messages`') &&
      status.has(Number(params[0]))
        ? { status: status.get(Number(params[0])) }
        : null
    );
    dbMock.update.mockImplementation(async (sql: string, params: unknown[]) => {
      if (
        !String(sql).startsWith(
          'UPDATE `mica_messages` SET `status` = ?, `updated_at` = `updated_at`'
        )
      ) {
        return true;
      }
      const [to, id, from] = params as [string, number, string];
      if (status.get(id) !== from) return false;
      status.set(id, to);
      return true;
    });
    try {
      expect(await call('delete', { confirm: 'DELETE' })).toMatchObject({ complete: true });
      expect([...status]).toEqual([
        [1, 'erased'],
        [2, 'erased']
      ]);

      // The report is actioned: the takedown records what it replaced.
      const recorded = await moderateTarget('mica_messages', 2, 'ADMIN1', 'report #1: spam');
      expect([recorded, status.get(2)]).toEqual(['erased', 'moderated']);

      // Reopened: the restore puts back the recorded status, which hides it still.
      expect(
        await restoreTarget('mica_messages', 2, recorded!, 'ADMIN1', 'report #1 reopened')
      ).toBe(true);
      expect(status.get(2)).toBe('erased');
    } finally {
      dbMock.single.mockReset();
      dbMock.update.mockReset();
    }
  });

  it('reports a partial delete as partial', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    dbMock.query.mockImplementation(async (sql: string) => {
      if (sql.startsWith('UPDATE `mica_notes` ')) throw new Error('lock wait timeout');
      return answer(sql);
    });

    const reply = await call('delete', { confirm: 'DELETE' });
    errors.mockRestore();

    expect(reply.complete).toBe(false);
    expect(reply.failed).toEqual(['notes']);
    expect(reply.removed).toBe(reached().length - 1);
  });

  it('allows one delete an hour per citizenid', async () => {
    expect((await call('delete', { confirm: 'DELETE' })).error).toBeUndefined();

    expect(await call('delete', { confirm: 'DELETE' })).toMatchObject({
      key: 'server.privacy.deleteTooSoon',
      params: { minutes: 60 }
    });
    expect(purgeOwnedRows).toHaveBeenCalledTimes(1);

    clock += DELETE_INTERVAL_MS - 1;
    expect(await call('delete', { confirm: 'DELETE' })).toMatchObject({
      key: 'server.privacy.deleteTooSoon'
    });
    clock += 1;
    expect((await call('delete', { confirm: 'DELETE' })).error).toBeUndefined();
    expect(purgeOwnedRows).toHaveBeenCalledTimes(2);
  });

  it('audit-logs the delete after the purge, with counts and whether anything was held', async () => {
    const order: string[] = [];
    dbMock.query.mockImplementation(async (sql: string) => {
      if (ERASE.test(sql)) order.push('erase');
      return answer(sql);
    });
    dbMock.insert.mockImplementation(async () => {
      order.push('audit');
      return 1;
    });
    keptRows.mica_media = 1;

    await call('delete', { confirm: 'DELETE' });

    expect(order.at(-1)).toBe('audit');
    expect(order.filter((o) => o === 'audit')).toHaveLength(1);
    const [entry] = auditInserts();
    expect(entry[1].slice(0, 4)).toEqual(['CIT_A', 'deleted', 'privacy', 'delete']);
    expect(order[0]).toBe('erase');
    expect(JSON.parse(entry[1][6])).toEqual({
      complete: true,
      removed: reached().length,
      kept: 1,
      failed: [],
      held: true
    });
  });
});

describe('what a self-service delete keeps (MICA-168)', () => {
  const run = async () => {
    dbMock.query.mockImplementation(async (sql: string) => answer(sql));
    await call('delete', { confirm: 'DELETE' });
    return dbMock.query.mock.calls.map((c: any[]) => String(c[0]));
  };

  it('names only tables that exist, so a rename cannot quietly drop a keep', () => {
    const owned = ownedTables().map(({ table }) => table);
    for (const { table } of SELF_SERVICE_EXCEPT) expect(owned, table).toContain(table);
    expect(SELF_SERVICE_EXCEPT.map(({ table }) => table).toSorted()).toEqual([
      'mica_audit_logs',
      'mica_battery',
      'mica_devices',
      'mica_import_ledger',
      'mica_invoices',
      'mica_lockscreen',
      'mica_phone_numbers',
      'mica_reports'
    ]);
  });

  it('never touches the ledgers or the device tables', async () => {
    const statements = await run();
    for (const table of WHOLE_KEPT) {
      expect(
        statements.some((sql) => sql.includes(`\`${table}\``) && !sql.startsWith('SELECT')),
        table
      ).toBe(false);
    }
  });

  it('keeps a pending report and an open invoice live, and erases the rest of each', async () => {
    await run();
    const pending =
      "`mica_reports`.`status` = 'active' AND `mica_reports`.`resolution` = 'pending'";
    const open = "`mica_invoices`.`status` = 'active'";
    expect(String(eraseOf('mica_reports')![0])).toContain(`NOT (${pending})`);
    expect(String(eraseOf('mica_invoices')![0])).toContain(`NOT (${open})`);
  });
});

describe('a shared row stays while others are in it (MICA-428)', () => {
  /**
   * The player's erase must not hide a thread or a channel they started from everyone else in
   * it: their own membership and messages are erased, the container stays while another
   * citizen's membership is live. Asked in the statement itself, so a member who leaves later
   * lets the next orphan sweep erase it.
   */
  it.each([
    ['mica_messages_conversations', 'mica_messages_participants', 'conversation_id'],
    ['mica_darkchat', 'mica_darkchat_members', 'channel_id']
  ])('%s is kept while another member of it is active', async (table, members, column) => {
    dbMock.query.mockImplementation(async (sql: string) => answer(sql));
    await call('delete', { confirm: 'DELETE' });

    const [sql, params] = eraseOf(table)!;
    expect(String(sql)).toContain(
      `NOT EXISTS (SELECT 1 FROM \`${members}\` sm WHERE sm.\`${column}\` = \`${table}\`.\`id\` ` +
        "AND sm.`status` = 'active' AND NOT (sm.`citizenid` = ?))"
    );
    expect(params.filter((p: unknown) => p === 'CIT_A')).toHaveLength(2);
  });

  it('guards no table it does not share — the positive twin', async () => {
    dbMock.query.mockImplementation(async (sql: string) => answer(sql));
    await call('delete', { confirm: 'DELETE' });

    expect(String(eraseOf('mica_notes')![0])).not.toContain(' sm WHERE ');
  });
});

describe('what a failed request costs (MICA-168)', () => {
  it('does not spend the hour on a partial delete, so the failed part can be retried', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    dbMock.query.mockImplementation(async (sql: string) => {
      if (sql.startsWith('UPDATE `mica_notes` ')) throw new Error('lock wait timeout');
      return answer(sql);
    });
    expect((await call('delete', { confirm: 'DELETE' })).complete).toBe(false);

    dbMock.query.mockImplementation(async (sql: string) => answer(sql));
    const retry = await call('delete', { confirm: 'DELETE' });
    errors.mockRestore();

    expect(retry.error).toBeUndefined();
    expect(retry.complete).toBe(true);
    // A complete one does spend it.
    expect(await call('delete', { confirm: 'DELETE' })).toMatchObject({
      key: 'server.privacy.deleteTooSoon'
    });
  });

  it('does not spend the hour on a purge that threw', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(purgeOwnedRows).mockRejectedValueOnce(new Error('pool gone'));
    expect(await call('delete', { confirm: 'DELETE' })).toMatchObject({
      key: 'server.privacy.deleteFailed'
    });
    errors.mockRestore();
    expect((await call('delete', { confirm: 'DELETE' })).error).toBeUndefined();
  });

  it('does not spend the minute on an export that failed', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    dbMock.query.mockRejectedValueOnce(new Error('gone'));
    expect(await call('export', undefined)).toMatchObject({ key: 'server.privacy.exportFailed' });
    errors.mockRestore();
    expect((await call('export', undefined)).error).toBeUndefined();
  });

  it('answers a second request while the first is running as busy, and runs one purge', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.mocked(purgeOwnedRows).mockImplementationOnce(async () => {
      await gate;
      return { erased: 0, kept: 0, failures: [] };
    });
    const handler = handlers.get('mica:server:privacy:delete')!;
    const replies: any[] = [];
    (globalThis as any).emitNet = vi.fn((_e: string, _s: number, _cb: string, r: any) =>
      replies.push(r)
    );
    player.current = 'CIT_A';
    const first = handler('cb-1', { confirm: 'DELETE' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await handler('cb-2', { confirm: 'DELETE' });
    release();
    await first;

    expect(replies[0]).toMatchObject({ key: 'server.privacy.busy' });
    expect(replies[1]).toMatchObject({ complete: true });
    expect(purgeOwnedRows).toHaveBeenCalledTimes(1);
  });
});
