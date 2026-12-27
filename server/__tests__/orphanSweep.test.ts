// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * MICA-152: the sweep that replaces the `ON DELETE CASCADE` ESX cannot have. Since MICA-428 it
 * erases rather than deletes: every orphaned row moves to `erased`, and stays.
 *
 * **Every test below is really one test**, asked twenty different ways: does this code
 * erase rows on evidence it does not have? A sweep that reads "I cannot see the owner
 * table" as "everything is an orphan" hides every row on the server and overwrites what each
 * status was, and the log line says it worked. So the assertions are overwhelmingly of the
 * form "and `Database.query` was never called with a write" — an emptiness-shaped assertion,
 * which is worth being
 * suspicious of, so each fail-closed case also asserts the *reason* the sweep reports
 * rather than only that it removed nothing. A guard that stopped running would still
 * return zero; it would not still name itself.
 *
 * **`FrameworkBridge` is deliberately not mocked.** The framework verdict is the input the
 * worst failure mode turns on — "es_extended has not started yet" reading as "this is a qb
 * server" — so the detection itself has to be under test, not a stand-in for it.
 * `__setResourceLookup` is the seam the bridge already exposes for exactly this.
 *
 * What this suite **cannot** prove, said plainly: no statement here reaches a database.
 * `Database` is mocked, so the SQL is asserted as text. Whether `UPDATE … LIMIT` with a
 * correlated `NOT EXISTS` is accepted by MariaDB, whether an empty `users` table really
 * erases nothing, and whether a mismatched identity really aborts, are all questions for
 * `pnpm test:migrations` against a real server — see the note at the end of the file.
 */
const { dbMock, localHandlers, netHandlers } = vi.hoisted(() => {
  // Keyed to a *list*, not a single handler. Several modules register `onResourceStart`, so
  // a map that kept only the last one would silently hand a test whichever file happened to
  // import last — and a test driving the wrong handler passes for the wrong reason.
  const local = new Map<string, Function[]>();
  const net = new Map<string, Function>();

  const previousOn = (globalThis as any).on;
  (globalThis as any).on = (event: string, handler: Function) => {
    local.set(event, [...(local.get(event) ?? []), handler]);
    return typeof previousOn === 'function' ? previousOn(event, handler) : undefined;
  };

  const previousNet = (globalThis as any).onNet;
  (globalThis as any).onNet = (event: string, handler: Function) => {
    net.set(event, handler);
    return typeof previousNet === 'function' ? previousNet(event, handler) : undefined;
  };

  return {
    dbMock: { query: vi.fn(), insert: vi.fn(), update: vi.fn(), scalar: vi.fn(), single: vi.fn() },
    localHandlers: local,
    netHandlers: net
  };
});
vi.mock('../lib/Database', () => ({ Database: dbMock }));

import {
  __setPurgeHookForTests,
  ownedTables,
  orphanScope,
  sweepOrphanedRows,
  purgeOwnedRows,
  OWNER_OVERRIDE_CONVAR,
  type OwnedTable
} from '../lib/orphanSweep';
import { FrameworkBridge, __setResourceLookup, detectFramework } from '../lib/FrameworkBridge';
import { REPORTABLE, registerOwnerDeletionRecorder } from '../lib/moderation';
import { hasStatus } from '../lib/sweep/tables';
import { CHARACTER_EXCEPT } from '../lib/shell';
import { __setSchemaReadyForTests } from '../lib/schemaReady';
import { SELF_SERVICE_EXCEPT } from '../services/Privacy';
// Populates `declaredServices` — the registry is filled as a side effect of each
// `defineService`, so without this the derivation below has nothing to derive from.
import '../services/index';

const CHARACTER_DELETED_EVENT = 'mica:server:shell:characterDeleted';

/**
 * The question MICA-71 first asked of `mica_media`, now asked in every erase the sweep makes:
 * is this row's owner gone? The owner table is aliased `ow` (MICA-300).
 */
const OWNER_GONE = (row: string) =>
  `NOT EXISTS (SELECT 1 FROM players ow WHERE ow.citizenid = ${row}.\`citizenid\`)`;

/** The tables a player can report, so the ones a takedown can hold a row in (MICA-426). */
const REPORTABLE_TABLES = [
  'mica_accounts',
  'mica_blabber',
  'mica_blabber_dms',
  'mica_darkchat_messages',
  'mica_glimpse',
  'mica_glimpse_comments',
  'mica_marketplace',
  'mica_media',
  'mica_messages',
  'mica_spark'
];

const QB = { table: 'players', column: 'citizenid' };
const ESX = { table: 'users', column: 'identifier' };

/** Pretend qbx_core is running. `exposes` only ever reads one key off the resource. */
const asQb = () =>
  __setResourceLookup((name) => (name === 'qbx_core' ? { GetPlayer: () => null } : undefined));

const asEsx = () =>
  __setResourceLookup((name) =>
    name === 'es_extended'
      ? { getSharedObject: () => ({ GetPlayerFromId: () => null }) }
      : undefined
  );

/** No framework has answered yet — the boot-order window, and the dangerous one. */
const asUnknown = () => __setResourceLookup(() => undefined);

/** The erase of one table (MICA-428), and the table it names. */
const ERASE = /^UPDATE `(\w+)` SET `status` = \?.*? WHERE /;

/** A kicked membership the erase spared, marked left (MICA-428 review). */
const KICK = /^UPDATE `(\w+)` SET `left_at` = CURRENT_TIMESTAMP/;

/**
 * Every write the sweep or the purge made: its erases, and any `DELETE` at all, which no path
 * may issue any more — so a delete creeping back is counted here, not missed.
 */
const writes = (): string[] =>
  dbMock.query.mock.calls
    .map((call: any[]) => String(call[0]))
    .filter((sql) => ERASE.test(sql) || /\bDELETE\b/.test(sql));

/** The owned tables an erase reaches: those with a status to move. */
const erasable = (): string[] =>
  ownedTables()
    .map(({ table }) => table)
    .filter(hasStatus);

/**
 * The tables erased with a parent by id (`registerDependentRows`, MICA-429): an account's
 * follows, blocks, reactions and ears, a Spark profile's swipes and matches. Reached only through
 * the parent ids a purge reads back as erased, so a stand-in that answers every read with no rows
 * writes none of them; the tests that need them answer with ids.
 */
const DEPENDENTS = [
  'mica_account_follows',
  'mica_account_blocks',
  'mica_account_reactions',
  'mica_blabber_ears',
  'mica_spark_swipes',
  'mica_spark_matches'
];

/** Every table a whole purge writes when no parent reads back as erased: the owned ones. */
const reached = (): string[] => erasable();

/** The erases of owned tables, without the dependents' (which name no owner column). */
const ownWrites = (): string[] =>
  writes().filter((sql) => !DEPENDENTS.includes(ERASE.exec(sql)?.[1] ?? ''));

/**
 * A server where everything is answerable: characters exist, micaOS has rows, and the
 * sampled identities are found on the other side. Every fail-closed test below breaks
 * exactly one of those and asserts nothing is deleted.
 */
/** The owner column's live collation as `information_schema` answers it (MICA-299). */
const UNICODE_CI = { collation: 'utf8mb4_unicode_ci', charset: 'utf8mb4' };
const UCA1400 = { collation: 'utf8mb4_uca1400_ai_ci', charset: 'utf8mb4' };

const healthyServer = (
  options: { matched?: number; removedPerTable?: number; collation?: unknown } = {}
) => {
  const { matched = 3, removedPerTable = 0, collation = UNICODE_CI } = options;
  dbMock.single.mockImplementation(async (sql: string) => {
    if (sql.includes('AS total')) return { total: 120 };
    if (sql.includes('AS matched')) return { matched };
    if (sql.includes('AS collation')) {
      if (collation instanceof Error) throw collation;
      return collation;
    }
    throw new Error(`unexpected single(): ${sql}`);
  });
  dbMock.query.mockImplementation(async (sql: string) => {
    if (sql.startsWith('SELECT DISTINCT') && sql.includes('AS owner')) {
      return [{ owner: 'CID_A' }, { owner: 'CID_B' }];
    }
    if (sql.startsWith('SELECT')) return [];
    if (ERASE.test(sql)) return { affectedRows: removedPerTable };
    // A kicked membership marked left, its status kept (MICA-428 review).
    if (KICK.test(sql)) return { affectedRows: 0 };
    throw new Error(`unexpected query(): ${sql}`);
  });
  dbMock.scalar.mockResolvedValue(0);
};

beforeEach(() => {
  vi.clearAllMocks();
  asQb();
  // The start-up sweep waits for the first-start schema check (MICA-306); settle it as an
  // existing database, so driving the hook issues none of the check's queries.
  __setSchemaReadyForTests({ kind: 'existing' });
});

afterEach(() => {
  __setResourceLookup();
});

describe('which tables the sweep covers, and how that set is derived', () => {
  /**
   * The gate that makes the derivation trustworthy, and the reason there is no hand-written
   * list to review. A hand-written list goes stale the next time somebody declares a
   * service, and it goes stale *silently* — the new table is simply never swept, which
   * looks exactly like a table with nothing to sweep.
   *
   * `mica.sql` is the committed artifact an operator imports, so holding the swept set
   * against it asserts the thing that actually matters: every table that carries an owner
   * is covered, whether a declaration produced it or a hand-written file did. That is how
   * `mica_audit_logs` — the one table with no `defineService` behind it — is kept honest
   * rather than trusted to a comment.
   */
  it('covers exactly the tables in the committed mica.sql that carry a citizenid', () => {
    const sql = readFileSync(join(__dirname, '..', '..', 'mica.sql'), 'utf8');

    const withOwner = new Set<string>();
    let current: string | null = null;
    for (const line of sql.split('\n')) {
      const created = line.match(/^CREATE TABLE IF NOT EXISTS `([a-z0-9_]+)`/i);
      if (created) current = created[1];
      if (current && /^\s+`citizenid` varchar/.test(line)) withOwner.add(current);
    }

    // An emptiness-shaped assertion that quietly matched nothing would pass forever.
    expect(withOwner.size).toBeGreaterThan(20);
    expect(
      ownedTables()
        .map((t) => t.table)
        .toSorted()
    ).toEqual([...withOwner].toSorted());
  });

  /**
   * MICA-300, from review. The foreign keys onto `players` gave every table an index on
   * `citizenid` whether one was declared or not; `mica_messages_reactions` had no other. Without
   * one, each plan of that table — by a citizenid, or by an owner being gone — is a full scan.
   */
  it('finds an index starting with the owner column on every owned table in mica.sql', () => {
    const sql = readFileSync(join(__dirname, '..', '..', 'mica.sql'), 'utf8');
    const bodies = new Map(
      [...sql.matchAll(/CREATE TABLE IF NOT EXISTS `(\w+)` \(([\s\S]*?)\n\) ENGINE/g)].map((m) => [
        m[1],
        m[2]
      ])
    );
    const unindexed = ownedTables().filter(({ table, column }) => {
      const body = bodies.get(table) ?? '';
      return !new RegExp(`KEY \`\\w+\` \\(\`${column}\``).test(body);
    });
    expect(unindexed).toEqual([]);
  });

  it('reaches the four child tables that carry their own owner key', () => {
    const tables = ownedTables().map((t) => t.table);
    // DDL-only — no repository, no events — so a derivation that walked only
    // `declaredServices[].table` would miss every one of them.
    for (const table of [
      'mica_messages_participants',
      'mica_messages_attachments',
      'mica_marketplace_attachments',
      'mica_blabber_attachments'
    ]) {
      expect(tables, table).toContain(table);
    }
  });

  it('plans no owner sweep of the child tables that hang off micaOS’s own rows', () => {
    const tables = ownedTables().map((t) => t.table);
    // These key on `mica_accounts(id)` / `mica_blabber(id)` / `mica_spark(id)`. They carry no
    // citizenid, so there is nothing here to sweep them by; the ones with a status are erased
    // with their parent instead (`registerDependentRows`, MICA-429).
    for (const table of [
      'mica_account_blocks',
      'mica_account_follows',
      'mica_account_reactions',
      'mica_blabber_ears',
      'mica_blabber_tags',
      'mica_hodlr_price_history',
      'mica_spark_matches',
      'mica_spark_swipes'
    ]) {
      expect(tables, table).not.toContain(table);
    }
  });

  it('names the audit ledger, which no declaration produces', () => {
    expect(ownedTables().map((t) => t.table)).toContain('mica_audit_logs');
  });

  it('keys on the citizenid column itself, never on a citizenid-shaped one', () => {
    // `mica_reports.target_author` is a varchar(50) holding a citizenid with no foreign
    // key, deliberately: evidence has to outlive the character it names. A derivation that
    // matched on shape would sweep reports by their subject.
    expect(ownedTables().every((t) => t.column === 'citizenid')).toBe(true);
  });
});

describe('the owner table comes from the framework, never from probing which table exists', () => {
  it('answers players/citizenid on qb', () => {
    asQb();
    expect(detectFramework()).toBe('qb');
    expect(FrameworkBridge.ownerTable()).toEqual(QB);
  });

  it('answers users/identifier on es_extended', () => {
    asEsx();
    expect(detectFramework()).toBe('esx');
    expect(FrameworkBridge.ownerTable()).toEqual(ESX);
  });

  it('answers nothing at all when no framework has started yet', () => {
    asUnknown();
    expect(detectFramework()).toBe('unknown');
    expect(FrameworkBridge.ownerTable()).toBeNull();
  });

  it('lets a qb core win when both are installed, matching getPlayer', () => {
    __setResourceLookup((name) => {
      if (name === 'qbx_core') return { GetPlayer: () => null };
      if (name === 'es_extended') return { getSharedObject: () => ({}) };
      return undefined;
    });
    expect(FrameworkBridge.ownerTable()).toEqual(QB);
  });
});

describe('fail-closed: nothing is deleted on evidence the sweep does not have', () => {
  /**
   * The one that loses a server's whole database, and the one no other test would catch.
   *
   * FiveM starts resources in `server.cfg` order and `ensure mica` above
   * `ensure es_extended` is legal. If "not started yet" fell back to qb, an ESX box with a
   * leftover non-empty `players` table from an old qb install would pass the population
   * guard, compare ESX identifiers against qb citizenids, find every row unowned, and
   * delete all twenty-two tables at boot.
   */
  it('skips entirely when the framework has not answered yet', async () => {
    asUnknown();
    healthyServer({ removedPerTable: 5 });

    const result = await sweepOrphanedRows();

    expect(result.skipped).toBe('unknown-framework');
    expect(result.erased).toBe(0);
    // Not one statement of any kind: it never even asked how many characters there are,
    // because it does not know which table would answer.
    expect(dbMock.single).not.toHaveBeenCalled();
    expect(dbMock.query).not.toHaveBeenCalled();
  });

  it('skips when the owner table cannot be read at all', async () => {
    dbMock.single.mockRejectedValue(new Error('Table mica.players doesn’t exist'));

    const result = await sweepOrphanedRows();

    expect(result.skipped).toBe('owner-unreadable');
    expect(writes()).toEqual([]);
  });

  it('skips when the owner table is empty', async () => {
    dbMock.single.mockResolvedValue({ total: 0 });

    const result = await sweepOrphanedRows();

    expect(result.skipped).toBe('owner-empty');
    expect(writes()).toEqual([]);
  });

  it('skips when the owner count is not a number at all', async () => {
    // A driver answering something unrecognised is "I do not know", never "there are none".
    dbMock.single.mockResolvedValue({ total: 'plenty' });

    const result = await sweepOrphanedRows();

    expect(result.skipped).toBe('owner-empty');
    expect(writes()).toEqual([]);
  });

  it('skips when the owner row itself comes back missing', async () => {
    dbMock.single.mockResolvedValue(undefined);

    const result = await sweepOrphanedRows();

    expect(result.skipped).toBe('owner-empty');
    expect(writes()).toEqual([]);
  });

  it('skips when it cannot sample micaOS’s own rows', async () => {
    dbMock.single.mockResolvedValue({ total: 120 });
    dbMock.query.mockRejectedValue(new Error('connection lost'));

    const result = await sweepOrphanedRows();

    expect(result.skipped).toBe('owner-unreadable');
    expect(writes()).toEqual([]);
  });

  it('skips when the sample comes back in a shape it does not recognise', async () => {
    // The same absence-of-evidence mistake one level down: "the driver gave me something I
    // do not understand" must not become "this server has no rows".
    dbMock.single.mockResolvedValue({ total: 120 });
    dbMock.query.mockResolvedValue({ affectedRows: 3 });

    const result = await sweepOrphanedRows();

    expect(result.skipped).toBe('owner-unreadable');
    expect(writes()).toEqual([]);
  });

  it('does nothing when micaOS holds no rows to sweep', async () => {
    dbMock.single.mockResolvedValue({ total: 120 });
    dbMock.query.mockResolvedValue([]);

    const result = await sweepOrphanedRows();

    expect(result.skipped).toBe('nothing-owned');
    expect(writes()).toEqual([]);
  });

  /**
   * The belt-and-braces guard, and the only one that catches a reachable, populated,
   * *wrong* owner table — a half-started framework, an ESX box carrying a stale `players`,
   * or an identifier silently truncated into `varchar(50)` on the way in (MICA-158).
   * "Every single row on this server is an orphan" is not a thing that happens.
   */
  it('refuses when not one sampled character exists in the owner table', async () => {
    healthyServer({ matched: 0, removedPerTable: 500 });

    const result = await sweepOrphanedRows();

    expect(result.skipped).toBe('identity-mismatch');
    expect(result.erased).toBe(0);
    expect(writes()).toEqual([]);
  });

  it('refuses when the identity check itself cannot be answered', async () => {
    dbMock.single.mockImplementation(async (sql: string) => {
      if (sql.includes('AS total')) return { total: 120 };
      throw new Error('collation mismatch');
    });
    dbMock.query.mockResolvedValue([{ owner: 'CID_A' }]);

    const result = await sweepOrphanedRows();

    expect(result.skipped).toBe('owner-unreadable');
    expect(writes()).toEqual([]);
  });

  it('proceeds once a single sampled character is found, and only then', async () => {
    healthyServer({ matched: 1, removedPerTable: 2 });

    const result = await sweepOrphanedRows();

    expect(result.skipped).toBeNull();
    expect(writes().length).toBe(reached().length);
  });
});

/**
 * MICA-159. MICA-152 above resolves the owner table from the three-state framework
 * verdict; this convar is a convenience layered on top for the non-standard setup that
 * verdict cannot cover — a fork, a custom identity resource, a framework migration in
 * progress. Every "fails closed" case here is really the same property the rest of this file
 * is about: an unverified value must never be trusted to decide which rows get deleted, so an
 * invalid override skips the sweep outright rather than quietly falling back to the framework
 * verdict — falling back would make a typo in the convar silently sweep the *wrong* table.
 */
describe('the owner-table override convar (MICA-159)', () => {
  const withOverride = (value: string) => {
    (globalThis as any).GetConvar = (name: string, fallback: string) =>
      name === OWNER_OVERRIDE_CONVAR ? value : fallback;
  };

  afterEach(() => {
    (globalThis as any).GetConvar = (_name: string, fallback: string) => fallback;
  });

  it('empty means "use the framework verdict", not "skip the sweep"', async () => {
    withOverride('');
    healthyServer({ matched: 1, removedPerTable: 2 });

    const result = await sweepOrphanedRows();

    expect(result.skipped).toBeNull();
    expect(writes().length).toBe(reached().length);
    // Nothing to verify against information_schema when there is no override at all; the
    // only scalars are the counts of what each erase left (MICA-428).
    for (const [sql] of dbMock.scalar.mock.calls) {
      expect(String(sql)).toMatch(/^SELECT COUNT\(\*\) FROM `\w+` WHERE /);
    }
  });

  it('a valid override replaces the framework verdict as the owner table', async () => {
    withOverride('custom_characters.character_id');
    healthyServer({ matched: 1, removedPerTable: 2 });
    dbMock.scalar.mockImplementation(async (sql: string) => {
      if (sql === 'SELECT DATABASE()') return 'mica_db';
      if (sql.includes('information_schema.COLUMNS')) return 1;
      throw new Error(`unexpected scalar(): ${sql}`);
    });

    const result = await sweepOrphanedRows();

    expect(result.skipped).toBeNull();
    expect(writes().length).toBeGreaterThan(0);
    // Every erase checks existence against the overridden table, not `players`.
    for (const sql of writes()) {
      expect(sql).toContain('FROM custom_characters ow');
      expect(sql).toContain('ow.character_id');
    }
  });

  it('fails closed on a malformed value, never falling through to the framework verdict', async () => {
    withOverride('not-a-table-and-column');
    healthyServer({ removedPerTable: 5 });

    const result = await sweepOrphanedRows();

    expect(result.skipped).toBe('owner-override-invalid');
    expect(writes()).toEqual([]);
    // The shape alone was enough to refuse it — never even asked information_schema.
    expect(dbMock.scalar).not.toHaveBeenCalled();
    // And never consulted the framework verdict either, which is the whole point of
    // failing closed rather than falling back to it.
    expect(dbMock.single).not.toHaveBeenCalled();
  });

  it('fails closed on a table.column that does not exist in this database', async () => {
    withOverride('players.no_such_column');
    healthyServer({ removedPerTable: 5 });
    dbMock.scalar.mockImplementation(async (sql: string) => {
      if (sql === 'SELECT DATABASE()') return 'mica_db';
      if (sql.includes('information_schema.COLUMNS')) return null; // not found
      throw new Error(`unexpected scalar(): ${sql}`);
    });

    const result = await sweepOrphanedRows();

    expect(result.skipped).toBe('owner-override-invalid');
    expect(writes()).toEqual([]);
    expect(dbMock.single).not.toHaveBeenCalled();
  });

  it('fails closed when the override cannot be verified against information_schema at all', async () => {
    withOverride('custom_characters.character_id');
    healthyServer({ removedPerTable: 5 });
    dbMock.scalar.mockRejectedValue(new Error('connection lost'));

    const result = await sweepOrphanedRows();

    expect(result.skipped).toBe('owner-override-invalid');
    expect(writes()).toEqual([]);
  });

  it('sweeps normally once the override convar is cleared again', async () => {
    withOverride('');
    healthyServer({ matched: 1, removedPerTable: 2 });

    const result = await sweepOrphanedRows();

    expect(result.skipped).toBeNull();
    for (const sql of writes()) {
      expect(sql).toContain('FROM players ow');
    }
  });
});

describe('the owner verdict is resolved once, not per table', () => {
  /**
   * Twenty-two independent resolutions are twenty-two chances for one to disagree with the
   * other twenty-one — and the one that disagrees is the one that deletes.
   */
  it('asks how many characters exist exactly once for a whole sweep', async () => {
    healthyServer({ removedPerTable: 1 });

    await sweepOrphanedRows();

    const counts = dbMock.single.mock.calls.filter((call: any[]) =>
      String(call[0]).includes('AS total')
    );
    expect(counts).toHaveLength(1);
    expect(ownedTables().length).toBeGreaterThan(20);
  });

  it('samples identities exactly once, from the first table that has any', async () => {
    healthyServer({ removedPerTable: 1 });

    await sweepOrphanedRows();

    // The media collect (MICA-292) is a `SELECT DISTINCT` too, of URLs rather than owners.
    const samples = dbMock.query.mock.calls.filter(
      (call: any[]) =>
        String(call[0]).startsWith('SELECT DISTINCT') && String(call[0]).includes('AS owner')
    );
    expect(samples).toHaveLength(1);
  });
});

describe('the statement itself', () => {
  const statementFor = async (table: string): Promise<[string, unknown[]]> => {
    healthyServer({
      matched: 1,
      removedPerTable: 1,
      collation: { collation: null, charset: null }
    });
    await sweepOrphanedRows();
    const call = dbMock.query.mock.calls.find((c: any[]) =>
      String(c[0]).startsWith(`UPDATE \`${table}\` `)
    )!;
    return [String(call[0]), call[1]];
  };

  it('asks MICA-71’s question of every row it erases, in the statement itself', async () => {
    const [sql, params] = await statementFor('mica_media');

    expect(sql).toBe(
      'UPDATE `mica_media` SET `status` = ?, `updated_at` = `updated_at` ' +
        `WHERE ${OWNER_GONE('`mica_media`')} AND \`mica_media\`.\`status\` NOT IN ('moderated', ?) ` +
        'LIMIT 500'
    );
    expect(params).toEqual(['erased', 'erased']);
  });

  it('erases a reported row with the rest: it is kept anyway, and hidden (MICA-428)', async () => {
    const [sql] = await statementFor('mica_media');

    expect(sql).not.toContain('mica_reports');
  });

  it('asks the ESX question of the ESX table', () => {
    const { sql } = orphanScope(ESX, null).owns('`mica_notes`', 'citizenid');

    expect(sql).toBe(
      'NOT EXISTS (SELECT 1 FROM users ow WHERE ow.identifier = `mica_notes`.`citizenid`)'
    );
  });

  it('never asks NOT IN of a subquery', async () => {
    // `NOT IN` against a subquery holding a single NULL is unknown for every row and matches
    // nothing at all — a sweep that quietly does nothing reads exactly like one that had
    // nothing to do. The status list is literals, which cannot hold a NULL.
    await statementFor('mica_notes');
    for (const call of dbMock.query.mock.calls) {
      expect(String(call[0])).not.toMatch(/NOT IN \(SELECT/);
    }
  });

  it('refuses to build SQL from anything that is not a plain identifier', () => {
    // Nothing off the wire can reach here today. The guard is at the point of
    // concatenation because that is the line the next person to add a parameter reads.
    expect(() => orphanScope({ table: 'players; DROP TABLE x', column: 'c' }, null)).toThrow(
      /plain identifier/
    );
    expect(() => orphanScope(QB, null).owns('t', '*')).toThrow(/plain identifier/);
    expect(() => orphanScope({ table: 'players', column: 'a b' }, null).owns('t', 'c')).toThrow(
      /plain identifier/
    );
  });
});

/**
 * MICA-299. On ESX with a MariaDB 11.4+ `users` left on the server default collation, every
 * sweep statement was errno 1267 "Illegal mix of collations" against micaOS's pinned
 * `utf8mb4_unicode_ci`, and the sweep did nothing. The comparison now runs in the owner
 * column's live collation, applied to micaOS's side so the owner's key stays usable.
 */
describe('comparing across collations (MICA-299)', () => {
  const COLLATED = (column: string) =>
    `ow.identifier = CONVERT(${column} USING utf8mb4) COLLATE utf8mb4_uca1400_ai_ci`;

  let errors: MockInstance<typeof console.error>;
  let warnings: MockInstance<typeof console.warn>;
  beforeEach(() => {
    asEsx();
    errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    errors.mockRestore();
    warnings.mockRestore();
  });

  it("converts micaOS's side into the owner's collation and leaves the owner column bare", () => {
    const { sql } = orphanScope(ESX, UCA1400).owns('mica_notes', 'citizenid');

    expect(sql).toBe(
      `NOT EXISTS (SELECT 1 FROM users ow WHERE ${COLLATED('mica_notes.`citizenid`')})`
    );
    // Collating `ow.identifier` would be legal and would scan all of `users` per row.
    expect(sql).not.toMatch(/ow\.identifier COLLATE/);
    expect(sql).not.toMatch(/CONVERT\(ow\./);
  });

  it('converts the character set as well, for an owner column that is not utf8mb4', () => {
    const { sql } = orphanScope(ESX, {
      charset: 'utf8mb3',
      collation: 'utf8mb3_general_ci'
    }).owns('mica_notes', 'citizenid');

    expect(sql).toContain(
      'ow.identifier = CONVERT(mica_notes.`citizenid` USING utf8mb3) COLLATE utf8mb3_general_ci'
    );
  });

  it('refuses to interpolate a collation that is not a plain identifier', () => {
    expect(() =>
      orphanScope(ESX, { charset: 'utf8mb4', collation: 'x; DROP TABLE users' }).owns(
        'mica_notes',
        'citizenid'
      )
    ).toThrow(/plain identifier/);
  });

  it('reads the owner column’s collation once, and every statement compares in it', async () => {
    healthyServer({ matched: 1, removedPerTable: 2, collation: UCA1400 });

    const result = await sweepOrphanedRows();

    expect(result.skipped).toBeNull();
    expect(result.failures).toEqual([]);
    const reads = dbMock.single.mock.calls.filter((call: any[]) =>
      String(call[0]).includes('AS collation')
    );
    expect(reads).toHaveLength(1);
    expect(reads[0][1]).toEqual(['users', 'identifier']);
    expect(writes()).toHaveLength(reached().length);
    for (const sql of writes()) expect(sql).toContain('COLLATE utf8mb4_uca1400_ai_ci');
    // The moderated read and the kept count after each erase ask the same question.
    const owned = [
      ...dbMock.query.mock.calls.map((call: any[]) => String(call[0])),
      ...dbMock.scalar.mock.calls.map((call: any[]) => String(call[0]))
    ].filter((sql) => sql.startsWith('SELECT') && sql.includes('FROM users ow'));
    expect(owned.length).toBeGreaterThan(0);
    for (const sql of owned) expect(sql).toMatch(/COLLATE utf8mb4_uca1400_ai_ci\)/);
  });

  it('refuses, loudly and with the reason, when the collation cannot be read', async () => {
    healthyServer({ removedPerTable: 5, collation: new Error('SELECT command denied') });

    const result = await sweepOrphanedRows();

    expect(result.skipped).toBe('owner-unreadable');
    expect(writes()).toEqual([]);
    expect(String(warnings.mock.calls.at(-1)?.[0])).toContain('SELECT command denied');
  });

  it('refuses when information_schema does not know the owner column', async () => {
    healthyServer({ removedPerTable: 5, collation: null });

    const result = await sweepOrphanedRows();

    expect(result.skipped).toBe('owner-unreadable');
    expect(writes()).toEqual([]);
  });

  it('refuses a collation name it could not safely interpolate', async () => {
    healthyServer({ removedPerTable: 5, collation: { collation: 'a b', charset: 'utf8mb4' } });

    const result = await sweepOrphanedRows();

    expect(result.skipped).toBe('owner-unreadable');
    expect(writes()).toEqual([]);
  });

  it('compares bare against an owner column with no collation at all', async () => {
    healthyServer({ removedPerTable: 1, collation: { collation: null, charset: null } });

    const result = await sweepOrphanedRows();

    expect(result.skipped).toBeNull();
    for (const sql of writes()) {
      expect(sql).not.toContain('COLLATE');
      // A dependent's erase names its parent as `dp` (MICA-429).
      expect(sql).toMatch(/ow\.identifier = (`\w+`|dp)\.`citizenid`\)/);
    }
  });
});

/** MICA-299: a statement that errors is a logged failure, whoever called. */
describe('a failing statement is logged where it fails', () => {
  let errors: MockInstance<typeof console.error>;
  beforeEach(() => {
    errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => errors.mockRestore());

  it('logs a table whose sweep errors, not only returns it', async () => {
    healthyServer({ removedPerTable: 0 });
    dbMock.query.mockImplementation(async (sql: string) => {
      if (sql.startsWith('SELECT DISTINCT') && sql.includes('AS owner')) {
        return [{ owner: 'CID_A' }];
      }
      if (sql.includes('`mica_notes`')) throw new Error('Illegal mix of collations');
      return sql.startsWith('SELECT') ? [] : { affectedRows: 0 };
    });

    const result = await sweepOrphanedRows({ label: 'micamedia' });

    expect(result.failures.map((f) => f.table)).toEqual(['mica_notes']);
    const logged = errors.mock.calls.find((call) => String(call[0]).includes('mica_notes'));
    expect(String(logged?.[0])).toContain('[micamedia]');
    // The reason and frames, never the error object (MICA-433).
    expect(typeof logged?.[1]).toBe('string');
  });

  it('logs a table whose purge errors', async () => {
    dbMock.query.mockImplementation(async (sql: string) => {
      if (sql.includes('`mica_notes`')) throw new Error('lock wait timeout');
      return sql.startsWith('SELECT') ? [] : { affectedRows: 0 };
    });

    const result = await purgeOwnedRows('CID_A');

    expect(result.failures.map((f) => f.table)).toEqual(['mica_notes']);
    expect(errors.mock.calls.some((call) => String(call[0]).includes('mica_notes'))).toBe(true);
  });

  it('logs why an owner override could not be verified', async () => {
    (globalThis as any).GetConvar = (name: string, fallback: string) =>
      name === OWNER_OVERRIDE_CONVAR ? 'custom_characters.character_id' : fallback;
    dbMock.scalar.mockRejectedValue(new Error('connection lost'));
    try {
      const result = await sweepOrphanedRows();
      expect(result.skipped).toBe('owner-override-invalid');
      expect(errors.mock.calls.some((call) => typeof call[1] === 'string')).toBe(true);
    } finally {
      (globalThis as any).GetConvar = (_name: string, fallback: string) => fallback;
    }
  });
});

describe('erasing in chunks rather than in one long lock', () => {
  const oneTable: OwnedTable[] = [{ table: 'mica_media', column: 'citizenid' }];

  /** A table with `total` rows to erase, each statement moving at most its `LIMIT`. */
  const rowsToErase = (total: number) => {
    let left = total;
    dbMock.query.mockImplementation(async (sql: string) => {
      if (sql.startsWith('SELECT DISTINCT') && sql.includes('AS owner')) return [{ owner: 'A' }];
      if (sql.startsWith('SELECT')) return [];
      const limit = Number(/LIMIT (\d+)$/.exec(sql)?.[1] ?? 0);
      const moved = Math.min(limit, left);
      left -= moved;
      return { affectedRows: moved };
    });
  };

  it('moves at most five hundred rows per statement, until one moves fewer', async () => {
    healthyServer({ matched: 1 });
    rowsToErase(1200);

    const result = await sweepOrphanedRows({ only: oneTable });

    expect(result.erased).toBe(1200);
    expect(writes()).toHaveLength(3);
    for (const sql of writes()) expect(sql).toMatch(/ LIMIT 500$/);
  });

  it('stops at its cap with rows left, and says so as a failure rather than a keep', async () => {
    healthyServer({ matched: 1 });
    rowsToErase(Number.MAX_SAFE_INTEGER);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await sweepOrphanedRows({ only: oneTable });
    errors.mockRestore();

    expect(writes()).toHaveLength(200);
    expect(result.failures.map((f) => f.table)).toEqual(['mica_media']);
    expect(String(result.failures[0].error)).toMatch(/left for the next run/);
  });
});

describe('one table failing does not stop the others', () => {
  it('records the failure and sweeps the rest', async () => {
    healthyServer({ removedPerTable: 2 });
    const failing = 'mica_notes';
    dbMock.query.mockImplementation(async (sql: string) => {
      if (sql.startsWith('SELECT DISTINCT') && sql.includes('AS owner')) return [{ owner: 'A' }];
      if (sql.includes(`\`${failing}\``)) throw new Error(`Table '${failing}' doesn't exist`);
      if (sql.startsWith('SELECT')) return [];
      return { affectedRows: 2 };
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await sweepOrphanedRows();
    errors.mockRestore();

    expect(result.failures.map((f) => f.table)).toEqual([failing]);
    expect(result.erased).toBe((reached().length - 1) * 2);
  });

  it('never rejects, so resource start cannot be taken down by maintenance', async () => {
    dbMock.single.mockRejectedValue(new Error('nope'));
    dbMock.query.mockRejectedValue(new Error('nope'));

    await expect(sweepOrphanedRows()).resolves.toMatchObject({ erased: 0 });
  });
});

describe('purging one named character', () => {
  const answering = (moved = 1) =>
    dbMock.query.mockImplementation(async (sql: string) =>
      sql.startsWith('SELECT') ? [] : { affectedRows: ERASE.test(sql) ? moved : 0 }
    );

  /**
   * Deliberately *not* guarded on the owner table, and the asymmetry is the point. The
   * sweep infers which rows are unowned and so must prove it can see the owners; this is
   * told which character is gone by a server resource that just deleted it. There is no
   * absence of evidence to misread, and demanding a readable owner table would break the
   * immediate cleanup on exactly the servers that need it — the ones where the character's
   * row is already gone.
   */
  it('erases that citizenid’s rows in every status table, bound as a parameter', async () => {
    answering();

    const { erased } = await purgeOwnedRows('CID_Z');

    expect(erased).toBe(reached().length);
    expect(dbMock.single).not.toHaveBeenCalled();
    for (const sql of ownWrites()) {
      const table = ERASE.exec(sql)![1];
      expect(sql, sql).toContain(`\`${table}\`.\`citizenid\` = ?`);
      // A takedown's row is never moved, and an erased one never moved twice; nor a kick.
      expect(sql, sql).toMatch(
        new RegExp(`\`${table}\`\\.\`status\` NOT IN \\('moderated', \\?(, \\?)?\\)`)
      );
    }
    for (const call of dbMock.query.mock.calls.filter((c: any[]) =>
      ownWrites().includes(String(c[0]))
    )) {
      expect(call[1].slice(0, 3)).toEqual(['erased', 'CID_Z', 'erased']);
    }
    expect(
      writes()
        .map((sql) => ERASE.exec(sql)![1])
        .toSorted()
    ).toEqual(reached().toSorted());
  });

  /**
   * MICA-429: a follow, a block, a reaction, an ear, a swipe and a match hang off an account or
   * a Spark profile by id and carry no citizenid. Erased with their parent, in the same run and
   * after it, either way round. Review: first the parent ids the scope has erased, a bounded page
   * read by the owner's index; then one statement per dependent column against those literal
   * ids, which that column's own index answers — never `col IN (subquery)`, which MariaDB before
   * 11.1 cannot index and which locked whole tables under REPEATABLE READ.
   */
  it('erases the rows hanging off an erased account or profile, by its ids, after it', async () => {
    dbMock.query.mockImplementation(async (sql: string) => {
      // The page of erased parent ids, not the takedown read that shares its start.
      const page = sql.includes('`id` > ?');
      if (page && sql.startsWith('SELECT `mica_accounts`.`id` AS `id` FROM `mica_accounts`')) {
        return [{ id: 70 }, { id: 71 }];
      }
      if (page && sql.startsWith('SELECT `mica_spark`.`id` AS `id` FROM `mica_spark`')) {
        return [{ id: 90 }];
      }
      if (sql.startsWith('SELECT')) return [];
      return { affectedRows: ERASE.test(sql) ? 1 : 0 };
    });
    await purgeOwnedRows('CID_Z');

    const calls = dbMock.query.mock.calls.map((c: any[]) => [String(c[0]), c[1]] as const);
    const page = calls.find(
      ([sql]) => sql.startsWith('SELECT `mica_accounts`.`id`') && sql.includes('`id` > ?')
    )!;
    expect(page[0]).toBe(
      'SELECT `mica_accounts`.`id` AS `id` FROM `mica_accounts` WHERE `mica_accounts`.`citizenid` = ? ' +
        'AND `mica_accounts`.`status` = ? AND `mica_accounts`.`id` > ? ORDER BY `mica_accounts`.`id` LIMIT 500'
    );
    expect(page[1]).toEqual(['CID_Z', 'erased', 0]);

    const updates = calls.filter(([sql]) =>
      DEPENDENTS.some((t) => sql.startsWith(`UPDATE \`${t}\``))
    );
    expect(updates.map(([sql]) => sql)).toContain(
      'UPDATE `mica_account_follows` SET `status` = ? WHERE `follower_account_id` IN (?, ?) ' +
        'AND `status` <> ? LIMIT 500'
    );
    const follows = updates.filter(([sql]) => sql.startsWith('UPDATE `mica_account_follows`'));
    // Both ends of a two-ended row, each by its own index, so a follow of the account goes too.
    expect(follows.map(([sql]) => /WHERE `(\w+)` IN/.exec(sql)![1])).toEqual([
      'follower_account_id',
      'followee_account_id'
    ]);
    for (const [, params] of follows) expect(params).toEqual(['erased', 70, 71, 'erased']);
    for (const [sql] of updates) expect(sql).not.toContain('SELECT');
    const order = calls.map(([sql]) => /^UPDATE `(\w+)`/.exec(sql)?.[1]).filter(Boolean);
    for (const [table, parent] of [
      ['mica_account_follows', 'mica_accounts'],
      ['mica_account_blocks', 'mica_accounts'],
      ['mica_account_reactions', 'mica_accounts'],
      ['mica_blabber_ears', 'mica_accounts'],
      ['mica_spark_swipes', 'mica_spark'],
      ['mica_spark_matches', 'mica_spark']
    ]) {
      expect(order.indexOf(table), table).toBeGreaterThan(order.indexOf(parent));
    }
    const swipes = updates.filter(([sql]) => sql.startsWith('UPDATE `mica_spark_swipes`'));
    expect(swipes.map(([, params]) => params)).toEqual([
      ['erased', 90, 'erased'],
      ['erased', 90, 'erased']
    ]);
    // The positive twin: a row hanging off nothing erased is not named.
    expect(calls.some(([sql]) => sql.startsWith('UPDATE `mica_blabber_tags`'))).toBe(false);
  });

  /** The orphan sweep's catch-all (MICA-429 review): any erased parent still holding live rows. */
  it('sweeps, after the orphans, every erased parent that still has live rows hanging off it', async () => {
    healthyServer({ matched: 1, removedPerTable: 0 });
    const inner = dbMock.query.getMockImplementation()!;
    dbMock.query.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.startsWith('SELECT p.`id` AS `id` FROM `mica_accounts` p')) {
        return sql.includes('FROM `mica_account_follows` d') && params[1] === 0 ? [{ id: 5 }] : [];
      }
      return inner(sql, params);
    });

    await sweepOrphanedRows();

    const calls = dbMock.query.mock.calls.map((c: any[]) => [String(c[0]), c[1]] as const);
    const found = calls.find(([sql]) => sql.includes('FROM `mica_account_follows` d'))!;
    // Driven from the erased parents, on their `status` index, in id order; never from the
    // follows, which would read every live one there is.
    expect(found[0]).toBe(
      'SELECT p.`id` AS `id` FROM `mica_accounts` p WHERE p.`status` = ? AND p.`id` > ? AND ' +
        '(EXISTS (SELECT 1 FROM `mica_account_follows` d WHERE d.`follower_account_id` = p.`id` AND d.`status` <> ?) ' +
        'OR EXISTS (SELECT 1 FROM `mica_account_follows` d WHERE d.`followee_account_id` = p.`id` AND d.`status` <> ?)) ' +
        'ORDER BY p.`id` LIMIT 500'
    );
    expect(found[1]).toEqual(['erased', 0, 'erased', 'erased']);
    expect(
      calls
        .filter(([sql]) => sql.startsWith('UPDATE `mica_account_follows`'))
        .map(([sql, params]) => [/WHERE `(\w+)` IN/.exec(sql)![1], params])
    ).toEqual([
      ['follower_account_id', ['erased', 5, 'erased']],
      ['followee_account_id', ['erased', 5, 'erased']]
    ]);
    // Nothing else hung off an erased account here, so nothing else moved.
    expect(calls.some(([sql]) => sql.startsWith('UPDATE `mica_account_blocks`'))).toBe(false);
  });

  it('runs no catch-all on a sweep narrowed to some tables', async () => {
    healthyServer({ matched: 1, removedPerTable: 0 });
    await sweepOrphanedRows({ only: ownedTables().filter(({ table }) => table === 'mica_notes') });
    expect(
      dbMock.query.mock.calls.some((c: any[]) => String(c[0]).startsWith('SELECT p.`id`'))
    ).toBe(false);
  });

  it('pins updated_at where a table has one, and names none where it has not', async () => {
    answering();
    await purgeOwnedRows('CID_Z');

    const sqlOf = (table: string) =>
      writes().find((sql) => sql.startsWith(`UPDATE \`${table}\` `))!;
    expect(sqlOf('mica_notes')).toContain('SET `status` = ?, `updated_at` = `updated_at` WHERE');
    // A child table with a status and no `updated_at`: pinning it is an unknown column.
    expect(sqlOf('mica_darkchat_members')).not.toContain('updated_at');
  });

  it('leaves a membership it erases, keeping an earlier leave its own time', async () => {
    answering();
    await purgeOwnedRows('CID_Z');

    const sqlOf = (table: string) =>
      writes().find((sql) => sql.startsWith(`UPDATE \`${table}\` `))!;
    // Membership is read as `left_at IS NULL`: erased but not left, the player stays a member.
    expect(sqlOf('mica_messages_participants')).toContain(
      'SET `status` = ?, `updated_at` = `updated_at`, `left_at` = COALESCE(`left_at`, CURRENT_TIMESTAMP) WHERE'
    );
    expect(sqlOf('mica_darkchat_members')).toContain(
      'SET `status` = ?, `left_at` = COALESCE(`left_at`, CURRENT_TIMESTAMP) WHERE'
    );
    // The positive twin: a table nobody is a member of is only erased.
    expect(sqlOf('mica_notes')).not.toContain('left_at');
  });

  /**
   * MICA-428 review (Gregor): the erase wrote `erased` over a kick, so a citizen removed from a
   * Dark Chat channel or a thread lost the `removed` that refuses their rejoin. A kicked
   * membership keeps its status, and is only marked left, by a statement of its own.
   */
  it('keeps a kicked membership removed, and only marks it left', async () => {
    answering();
    await purgeOwnedRows('CID_Z');

    const calls = dbMock.query.mock.calls.map((c: any[]) => [String(c[0]), c[1]] as const);
    for (const table of ['mica_darkchat_members', 'mica_messages_participants']) {
      const [erase, params] = calls.find(([sql]) =>
        sql.startsWith(`UPDATE \`${table}\` SET \`status\``)
      )!;
      expect(erase).toContain(`\`${table}\`.\`status\` NOT IN ('moderated', ?, ?)`);
      expect(params.slice(0, 4)).toEqual(['erased', 'CID_Z', 'erased', 'removed']);
      const [kick, kickParams] = calls.find(
        ([sql]) => KICK.test(sql) && sql.includes(`\`${table}\``)
      )!;
      expect(kick).toContain(
        `WHERE \`${table}\`.\`citizenid\` = ? AND \`${table}\`.\`status\` = ? AND \`${table}\`.\`left_at\` IS NULL`
      );
      expect(kick).not.toContain('SET `status`');
      expect(kickParams).toEqual(['CID_Z', 'removed']);
    }
    // The positive twin: a table nobody is a member of spares no kick.
    const [notes, notesParams] = calls.find(([sql]) => sql.startsWith('UPDATE `mica_notes`'))!;
    expect(notes).toContain("`mica_notes`.`status` NOT IN ('moderated', ?)");
    expect(notesParams).not.toContain('removed');
  });

  it('leaves a status-less table alone: it has nothing to move', async () => {
    answering();
    await purgeOwnedRows('CID_Z');

    const statusLess = ownedTables()
      .map(({ table }) => table)
      .filter((table) => !hasStatus(table));
    expect(statusLess).toContain('mica_audit_logs');
    const touched = dbMock.query.mock.calls.map((c: any[]) => String(c[0]));
    for (const table of statusLess) {
      expect(touched.some((sql) => sql.includes(`\`${table}\``))).toBe(false);
    }
  });

  it('holds a takedown in exactly the tables a player can report', () => {
    expect(Object.keys(REPORTABLE()).toSorted()).toEqual(REPORTABLE_TABLES);
  });

  it('does nothing for an empty or non-string citizenid', async () => {
    expect(await purgeOwnedRows('   ')).toEqual({ erased: 0, kept: 0, failures: [] });
    expect(await purgeOwnedRows(undefined as unknown as string)).toEqual({
      erased: 0,
      kept: 0,
      failures: []
    });
    expect(dbMock.query).not.toHaveBeenCalled();
  });

  it('reports a failing table rather than abandoning the purge', async () => {
    const failing = 'mica_notes';
    dbMock.query.mockImplementation(async (sql: string) => {
      if (sql.startsWith(`UPDATE \`${failing}\` `)) throw new Error('gone');
      if (sql.startsWith('SELECT')) return [];
      return { affectedRows: 1 };
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { erased, failures } = await purgeOwnedRows('CID_Z');
    errors.mockRestore();

    expect(failures.map((f) => f.table)).toEqual([failing]);
    expect(erased).toBe(reached().length - 1);
  });

  it('counts what it left as it was, from the rows it did not move', async () => {
    answering();
    dbMock.scalar.mockImplementation(async (sql: string) =>
      String(sql).startsWith('SELECT COUNT(*) FROM `mica_messages`') ? 3 : 0
    );

    const { kept } = await purgeOwnedRows('CID_Z');

    expect(kept).toBe(3);
    const count = dbMock.scalar.mock.calls.find((c: any[]) =>
      String(c[0]).startsWith('SELECT COUNT(*) FROM `mica_messages`')
    )!;
    expect(String(count[0])).toContain('`mica_messages`.`status` <> ?');
    expect(count[1]).toEqual(['CID_Z', 'erased']);
  });
});

/**
 * MICA-426, and the window MICA-428 closes. A takedown holds its row: the erase leaves a
 * `moderated` row as it is, and every takedown holding one is then told the owner erased it,
 * so a reopen restores `erased` rather than putting a gone player's content back up. The read
 * comes after the write, so a takedown that lands before the erase is found by it, and one that
 * lands after finds the row erased and records that itself.
 */
describe("a takedown's row through an erase (MICA-426, MICA-428)", () => {
  let recorded: [string, number, string][];
  let previous: ReturnType<typeof registerOwnerDeletionRecorder>;
  beforeEach(() => {
    recorded = [];
    previous = registerOwnerDeletionRecorder(async (table, id, status) => {
      recorded.push([table, id, status]);
    });
  });
  afterEach(() => registerOwnerDeletionRecorder(previous));

  const moderatedRead = (sql: string) =>
    sql.includes("`status` = 'moderated'") && sql.startsWith('SELECT ');

  it('records every moderated row as erased, read after the table’s erase', async () => {
    const order: string[] = [];
    dbMock.query.mockImplementation(async (sql: string) => {
      if (ERASE.test(sql)) order.push(`erase ${ERASE.exec(sql)![1]}`);
      if (moderatedRead(sql)) {
        const table = /FROM `(\w+)`/.exec(sql)![1];
        order.push(`read ${table}`);
        return table === 'mica_blabber' ? [{ id: 7 }, { id: 9 }] : [];
      }
      return sql.startsWith('SELECT') ? [] : { affectedRows: 0 };
    });

    const { failures } = await purgeOwnedRows('CID_Z');

    expect(failures).toEqual([]);
    expect(recorded).toEqual([
      ['mica_blabber', 7, 'erased'],
      ['mica_blabber', 9, 'erased']
    ]);
    expect(order.indexOf('erase mica_blabber')).toBeLessThan(order.indexOf('read mica_blabber'));
    // Asked only of a table a takedown can name.
    const read = order.filter((o) => o.startsWith('read ')).map((o) => o.slice(5));
    expect(read.toSorted()).toEqual(
      REPORTABLE_TABLES.filter((t) => erasable().includes(t)).toSorted()
    );
  });

  it('records nothing when no row is moderated — the positive twin', async () => {
    dbMock.query.mockImplementation(async (sql: string) =>
      sql.startsWith('SELECT') ? [] : { affectedRows: 1 }
    );

    await purgeOwnedRows('CID_Z');

    expect(recorded).toEqual([]);
  });

  it('fails the table, said as a failure, when the record cannot move', async () => {
    registerOwnerDeletionRecorder(async () => {
      throw new Error('reports unreachable');
    });
    dbMock.query.mockImplementation(async (sql: string) => {
      if (moderatedRead(sql) && sql.includes('`mica_messages`')) return [{ id: 2 }];
      return sql.startsWith('SELECT') ? [] : { affectedRows: 0 };
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { failures } = await purgeOwnedRows('CID_Z');
    errors.mockRestore();

    expect(failures.map((f) => f.table)).toEqual(['mica_messages']);
  });

  it('runs the test seam once, before the first statement', async () => {
    let seenAt = -1;
    __setPurgeHookForTests(async () => {
      seenAt = dbMock.query.mock.calls.length;
    });
    try {
      dbMock.query.mockImplementation(async (sql: string) =>
        sql.startsWith('SELECT') ? [] : { affectedRows: 0 }
      );
      await purgeOwnedRows('CID_Z');
      expect(seenAt).toBe(0);
    } finally {
      __setPurgeHookForTests();
    }
  });
});

describe('what an erase leaves (MICA-428)', () => {
  const answering = () =>
    dbMock.query.mockImplementation(async (sql: string) =>
      sql.startsWith('SELECT') ? [] : { affectedRows: ERASE.test(sql) ? 1 : 0 }
    );

  it('leaves a whole excepted table untouched, and keeps a partly excepted one in the statement', async () => {
    answering();

    await purgeOwnedRows('CID_Z', {
      except: [
        { table: 'mica_notes' },
        {
          table: 'mica_invoices',
          keep: (row) => ({ sql: `${row}.\`status\` = ?`, params: ['active'] })
        }
      ]
    });

    expect(writes().some((sql) => sql.startsWith('UPDATE `mica_notes`'))).toBe(false);
    const invoices = dbMock.query.mock.calls.find((c: any[]) =>
      String(c[0]).startsWith('UPDATE `mica_invoices`')
    )!;
    expect(String(invoices[0])).toContain('AND NOT (`mica_invoices`.`status` = ?) LIMIT 500');
    expect(invoices[1]).toEqual(['erased', 'CID_Z', 'erased', 'active']);
  });

  it('keeps a thread or channel live while another member is in it', async () => {
    answering();
    await purgeOwnedRows('CID_Z');

    for (const [table, members, column] of [
      ['mica_messages_conversations', 'mica_messages_participants', 'conversation_id'],
      ['mica_darkchat', 'mica_darkchat_members', 'channel_id']
    ]) {
      const call = dbMock.query.mock.calls.find((c: any[]) =>
        String(c[0]).startsWith(`UPDATE \`${table}\``)
      )!;
      expect(String(call[0])).toContain(
        `NOT EXISTS (SELECT 1 FROM \`${members}\` sm WHERE sm.\`${column}\` = \`${table}\`.\`id\` ` +
          "AND sm.`status` = 'active' AND NOT (sm.`citizenid` = ?))"
      );
      expect(call[1]).toEqual(['erased', 'CID_Z', 'erased', 'CID_Z']);
    }
  });

  it('asks the same of the orphan sweep, where another member is one whose owner exists', async () => {
    healthyServer({
      matched: 1,
      removedPerTable: 1,
      collation: { collation: null, charset: null }
    });
    await sweepOrphanedRows();

    const call = dbMock.query.mock.calls.find((c: any[]) =>
      String(c[0]).startsWith('UPDATE `mica_messages_conversations`')
    )!;
    expect(String(call[0])).toContain(
      'AND NOT (NOT EXISTS (SELECT 1 FROM players ow WHERE ow.citizenid = sm.`citizenid`)))'
    );
  });
});

/**
 * MICA-522: the citizenid on a row that is somebody else's. `test-schema.js` proves what these
 * statements do to real rows; this is what they are, and when none is issued.
 */
describe('a player named on another player’s row', () => {
  const CLEARS = /^UPDATE `(\w+)` SET `(\w+)` = NULL/;
  /** Every read of rows to clear, by table; the first page of each answers `first`. */
  const answering = (first: Record<string, number[]> = {}) => {
    dbMock.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const table = /FROM `(\w+)` WHERE .*IS NOT NULL/.exec(sql)?.[1];
      if (table) return params.at(-1) === 0 ? (first[table] ?? []).map((id) => ({ id })) : [];
      return sql.startsWith('SELECT') ? [] : { affectedRows: 0 };
    });
    dbMock.scalar.mockResolvedValue(0);
  };
  const calls = (match: RegExp): [string, unknown[]][] =>
    dbMock.query.mock.calls
      .map((c: any[]): [string, unknown[]] => [String(c[0]), c[1]])
      .filter(([sql]: [string, unknown[]]) => match.test(sql));

  it('is cleared by id, asking again that the row names them, and not as an edit', async () => {
    answering({ mica_marketplace: [7, 9] });
    const { failures } = await purgeOwnedRows('CID_Z');

    expect(failures).toEqual([]);
    expect(calls(CLEARS)).toEqual([
      [
        'UPDATE `mica_marketplace` SET `buyer_citizenid` = NULL, `updated_at` = `updated_at` ' +
          'WHERE `mica_marketplace`.`id` IN (?, ?) AND `mica_marketplace`.`buyer_citizenid` = ? ' +
          'AND `mica_marketplace`.`buyer_citizenid` IS NOT NULL',
        [7, 9, 'CID_Z']
      ]
    ]);
  });

  it('is read for every clear column and no keep one', async () => {
    answering();
    await purgeOwnedRows('CID_Z');
    const read = calls(/IS NOT NULL/).map(([sql]) => /`(\w+)`\.`(\w+)` = \?/.exec(sql)!.slice(1));
    expect(read.toSorted()).toEqual([
      ['mica_invoices', 'payee'],
      ['mica_marketplace', 'buyer_citizenid']
    ]);
  });

  it('goes on to the next page while one comes back full', async () => {
    const full = Array.from({ length: 500 }, (_, i) => i + 1);
    answering({ mica_invoices: full });
    await purgeOwnedRows('CID_Z');
    const pages = calls(/FROM `mica_invoices` WHERE .*IS NOT NULL/);
    expect(pages.map(([, params]) => params.at(-1))).toEqual([0, 500]);
  });

  it('keeps an open invoice that pays them at their own delete, counted as kept', async () => {
    answering({ mica_invoices: [3] });
    dbMock.scalar.mockImplementation(async (sql: string) =>
      sql.includes('`mica_invoices`.`payee` = ?') ? 4 : 0
    );
    const { kept } = await purgeOwnedRows('CID_Z', { except: SELF_SERVICE_EXCEPT });
    expect(kept).toBe(4);
    expect(calls(CLEARS)[0][0]).toContain("AND NOT (`mica_invoices`.`status` = 'active')");
  });

  it('is left by a purge narrowed to another table, and by a wholly excepted one', async () => {
    answering({ mica_invoices: [3], mica_marketplace: [7] });
    await purgeOwnedRows('CID_Z', { only: [{ table: 'mica_media', column: 'citizenid' }] });
    expect(calls(/IS NOT NULL/)).toEqual([]);

    await purgeOwnedRows('CID_Z', {
      except: [{ table: 'mica_invoices' }, { table: 'mica_marketplace' }]
    });
    expect(calls(/IS NOT NULL/)).toEqual([]);
  });

  it('fails the table when it cannot be cleared, once, and still clears the other', async () => {
    answering({ mica_marketplace: [7] });
    const answer = dbMock.query.getMockImplementation()!;
    dbMock.query.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes('`mica_invoices`')) throw new Error('gone');
      return answer(sql, params);
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { failures } = await purgeOwnedRows('CID_Z');
      expect(failures.map(({ table }) => table)).toEqual(['mica_invoices']);
      expect(errors).toHaveBeenCalledTimes(2);
      expect(calls(CLEARS)).toHaveLength(1);
    } finally {
      errors.mockRestore();
    }
  });

  it('asks the orphan sweep’s question of that column, and never of a row naming nobody', async () => {
    healthyServer();
    await sweepOrphanedRows();
    const [[sql]] = calls(/FROM `mica_marketplace` WHERE .*IS NOT NULL/);
    expect(sql).toMatch(/NOT EXISTS \(SELECT 1 FROM players ow WHERE .*buyer_citizenid/);
    expect(sql).toContain('`mica_marketplace`.`buyer_citizenid` IS NOT NULL');
  });
});

describe('the character-deleted hook', () => {
  it('is a local handler, never a net event a modified client could reach', () => {
    // §2.9. `onNet` would hand any player a one-argument erase of anybody else's phone
    // across thirty tables. This is the assertion that catches the slip.
    expect(localHandlers.has(CHARACTER_DELETED_EVENT)).toBe(true);
    expect(netHandlers.has(CHARACTER_DELETED_EVENT)).toBe(false);
  });

  /**
   * What a deleted character keeps live besides the ledger and pending reports: their number,
   * so it is never issued again. Their phone's own rows are erased (MICA-440).
   */
  const NUMBER = 'mica_phone_numbers';
  const PHONE = ['mica_devices', 'mica_battery', 'mica_lockscreen'];
  /** A phone's own state, erased only once its phone is (MICA-440 review). */
  const PHONE_STATE = ['mica_battery', 'mica_lockscreen'];
  const erasedTables = () => reached().filter((table) => table !== NUMBER);
  const PENDING = "`mica_reports`.`status` = 'active' AND `mica_reports`.`resolution` = 'pending'";
  const answering = () =>
    dbMock.query.mockImplementation(async (sql: string) =>
      sql.startsWith('SELECT') ? [] : { affectedRows: ERASE.test(sql) ? 1 : 0 }
    );

  it('erases when told a character is gone, their phone too, and keeps the number', async () => {
    answering();

    localHandlers.get(CHARACTER_DELETED_EVENT)![0]('CID_Z');
    await vi.waitFor(() => expect(writes().length).toBe(erasedTables().length));

    // A player's own delete leaves these too; a deleted character's are erased (MICA-300), and
    // since MICA-440 so is the phone, its lock screen and its battery: a new ESX character
    // under the same identifier must not resolve to it.
    const tables = writes().map((sql) => ERASE.exec(sql)![1]);
    for (const table of ['mica_import_ledger', 'mica_invoices', ...PHONE]) {
      expect(tables, table).toContain(table);
    }
    // The number stays theirs, live, so it is never issued to anybody else.
    expect(tables).not.toContain(NUMBER);
    for (const call of dbMock.query.mock.calls) {
      if (ownWrites().includes(String(call[0]))) expect(call[1][1]).toBe('CID_Z');
    }
  });

  /**
   * MICA-300, the owner's decision: a deleted character's pending reports keep holding what
   * they name until staff resolve them, and their moderation ledger rows are kept for good.
   */
  it('keeps their pending reports and every ledger row, by the same predicate Privacy uses', async () => {
    answering();

    localHandlers.get(CHARACTER_DELETED_EVENT)![0]('CID_Z');
    await vi.waitFor(() => expect(writes().length).toBe(erasedTables().length));

    const statements = dbMock.query.mock.calls.map((c: any[]) => String(c[0]));
    expect(statements.some((sql) => sql.includes('mica_audit_logs'))).toBe(false);
    const reports = writes().find((sql) => sql.startsWith('UPDATE `mica_reports` '))!;
    expect(reports).toContain(`NOT (${PENDING})`);
    expect(CHARACTER_EXCEPT.map(({ table }) => table).toSorted()).toEqual([
      'mica_audit_logs',
      'mica_battery',
      'mica_lockscreen',
      'mica_phone_numbers',
      'mica_reports'
    ]);
    // Taken from Privacy's list, not restated, so the two predicates cannot drift. The phone's
    // battery and lock screen are the hook's own (MICA-440), kept only while their phone lives.
    for (const entry of CHARACTER_EXCEPT) {
      if (PHONE_STATE.includes(entry.table)) expect(entry.keep, entry.table).toBeDefined();
      else expect(SELF_SERVICE_EXCEPT).toContain(entry);
    }
  });

  /**
   * MICA-440 review: a purge that failed on the phone table but erased its battery left a live
   * phone whose battery row sat erased under `device_id_unique`, where no save could create
   * another. So the phone table goes first, and the battery and lock screen are erased only
   * where their phone is no longer live. What the predicate selects is MariaDB's to prove
   * (`scripts/test-schema.js`); this holds the order and the text.
   */
  it('erases the phone before every other table, then its state only where the phone is gone', async () => {
    answering();

    localHandlers.get(CHARACTER_DELETED_EVENT)![0]('CID_Z');
    await vi.waitFor(() => expect(writes().length).toBe(erasedTables().length));

    expect(ERASE.exec(writes()[0])![1]).toBe('mica_devices');
    for (const table of PHONE_STATE) {
      const sql = writes().find((statement) => statement.startsWith(`UPDATE \`${table}\` `))!;
      expect(sql, table).toContain(
        `NOT (EXISTS (SELECT 1 FROM \`mica_devices\` ph WHERE ph.\`device_id\` = \`${table}\`.\`device_id\` ` +
          "AND ph.`status` = 'active'))"
      );
    }
  });

  it('keeps the phone first in the start-up sweep too', async () => {
    healthyServer({ matched: 1, removedPerTable: 1 });

    const handlers = localHandlers.get('onResourceStart') ?? [];
    const sweepStart = handlers.find((fn) => /orphan sweep starting/.test(String(fn)))!;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      sweepStart('mica');
      await vi.waitFor(() =>
        expect(log.mock.calls.some((c) => /orphan sweep finished/.test(String(c[0])))).toBe(true)
      );
    } finally {
      log.mockRestore();
    }

    expect(ERASE.exec(writes()[0])![1]).toBe('mica_devices');
    for (const table of PHONE_STATE) {
      const sql = writes().find((statement) => statement.startsWith(`UPDATE \`${table}\` `))!;
      expect(sql, table).toContain('NOT (EXISTS (SELECT 1 FROM `mica_devices` ph');
    }
    // Only the erase moved. The identity check still samples owners from the first table in
    // the declared order: sampling the phone table first refused a sweep whose only phone rows
    // were a deleted character's, as identity-mismatch.
    const [first] = ownedTables();
    expect(first.table).not.toBe('mica_devices');
    const sampled = dbMock.query.mock.calls
      .map(([sql]: any[]) => String(sql))
      .find((sql: string) => sql.startsWith('SELECT DISTINCT'));
    expect(sampled).toContain(`FROM ${first.table} `);
  });

  it('keeps the same rows in the start-up sweep, so they are not swept as orphans', async () => {
    healthyServer({ matched: 1, removedPerTable: 1 });

    const handlers = localHandlers.get('onResourceStart') ?? [];
    const sweepStart = handlers.find((fn) => /orphan sweep starting/.test(String(fn)))!;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      sweepStart('mica');
      await vi.waitFor(() =>
        expect(log.mock.calls.some((c) => /orphan sweep finished/.test(String(c[0])))).toBe(true)
      );
    } finally {
      log.mockRestore();
    }

    const statements = dbMock.query.mock.calls.map((c: any[]) => String(c[0]));
    expect(statements.some((sql) => sql.includes('mica_audit_logs'))).toBe(false);
    expect(writes().some((sql) => sql.startsWith(`UPDATE \`${NUMBER}\``))).toBe(false);
    // A deleted character's phone is an orphan like the rest of their rows (MICA-440).
    for (const table of PHONE) {
      expect(writes().some((sql) => sql.startsWith(`UPDATE \`${table}\``))).toBe(true);
    }
    const reports = writes().find((sql) => sql.startsWith('UPDATE `mica_reports` '))!;
    expect(reports).toContain(`NOT (${PENDING})`);
    expect(reports).toContain('NOT EXISTS (SELECT 1 FROM players ow');
  });

  it('ignores a payload that does not name a character', async () => {
    localHandlers.get(CHARACTER_DELETED_EVENT)![0]({ citizenid: 'CID_Z' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(dbMock.query).not.toHaveBeenCalled();
  });

  /**
   * oxmysql's `rawQuery` returns without invoking its callback when there is no pool, so a
   * query issued before the connection is up neither resolves nor rejects — it hangs, and
   * `Database` has no timeout. This hook can fire in that window. Safe from erasing anything,
   * but a sweep that logged only its results would be indistinguishable from one that ran and
   * found nothing, which is silence reading as success.
   *
   * So the pairing is what is asserted: a `starting` line before the first query and a
   * `finished` line after, the second unconditional. A hang shows as the first without the
   * second, which is the only evidence an operator gets.
   */
  it('says it started before it asks anything, and says it finished even at zero', async () => {
    const logged: string[] = [];
    // How many queries had been issued when each line was said.
    const queriesAt: number[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...args) => {
      logged.push(args.join(' '));
      queriesAt.push(dbMock.query.mock.calls.length);
    });
    try {
      healthyServer({ removedPerTable: 0 });

      // Picked out by the line it logs rather than by position: several modules register
      // `onResourceStart`, and driving the wrong one would pass for the wrong reason. If
      // this stops matching, the test fails loudly instead of testing nothing.
      const handlers = localHandlers.get('onResourceStart') ?? [];
      const sweepStart = handlers.find((fn) => /orphan sweep starting/.test(String(fn)));
      expect(sweepStart, 'no onResourceStart handler runs the orphan sweep').toBeDefined();
      sweepStart!('mica');
      // Starting is said once the schema check settles (MICA-306), before the first query.
      await vi.waitFor(() =>
        expect(logged.some((line) => /orphan sweep starting over \d+ table\(s\)/.test(line))).toBe(
          true
        )
      );
      const starting = logged.findIndex((line) => /orphan sweep starting/.test(line));
      expect(queriesAt[starting]).toBe(0);
      // Finishing, after a sweep that yields between its statements.
      await vi.waitFor(() =>
        expect(logged.some((line) => /orphan sweep finished: erased 0 row\(s\)/.test(line))).toBe(
          true
        )
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('leaves the older media-only hook registered and media-only', async () => {
    // Renaming it would silently switch off cleanup for every owner already wired to it,
    // and widening it would erase more than the caller asked for. It stays as documented.
    expect(localHandlers.has('mica:server:media:characterDeleted')).toBe(true);
    answering();

    localHandlers.get('mica:server:media:characterDeleted')![0]('CID_Z');
    await vi.waitFor(() => expect(writes()).toHaveLength(1));

    const [sql] = writes();
    expect(sql).toBe(
      'UPDATE `mica_media` SET `status` = ?, `updated_at` = `updated_at` ' +
        "WHERE `mica_media`.`citizenid` = ? AND `mica_media`.`status` NOT IN ('moderated', ?) " +
        'LIMIT 500'
    );
  });
});
