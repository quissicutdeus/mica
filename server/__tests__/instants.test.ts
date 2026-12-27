// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, beforeAll, vi, beforeEach } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

vi.mock('../lib/Database', () => ({
  Database: {
    query: vi.fn(async () => []),
    single: vi.fn(async () => null),
    scalar: vi.fn(async () => null),
    insert: vi.fn(async () => 1),
    update: vi.fn(async () => 0),
    transaction: vi.fn(async () => true)
  }
}));

import { Database } from '../lib/Database';
import { columnList, instantAs, instantColumnsOf, instantMs } from '../lib/instants';
import { auditLogDdl } from '../lib/schemaSql';
import { buildRepository, declaredServices, resolveAppSchema } from '../lib/defineService';
import '../services/index';
import { glimpse } from '../services/Glimpse';
import { exportSql, planFor } from '../services/Privacy';
import { rawInstants, timeColumnsOf, type RawInstant } from './instantSql';

/**
 * MICA-512: a `timestamp` column leaves the database as `UNIX_TIMESTAMP(col) * 1000`, the
 * stored instant, never raw — oxmysql reads a raw one as the session's wall time parsed in the
 * FXServer's zone (`server/lib/instants.ts` has the whole story). The guard scans every
 * top-level `SELECT` under `server/` for a select item that returns one raw.
 */

const ROOT = join(__dirname, '..', '..');
const TABLES = {
  ...timeColumnsOf(readFileSync(join(ROOT, 'mica.sql'), 'utf8')),
  ...timeColumnsOf(auditLogDdl())
};

/**
 * Select items that return a time column raw, or that the scan cannot see into, **on purpose**.
 * Key: `file :: item`, the item as the scan spells it. Each needs its reason; an entry nothing
 * matches any more fails, so the list only shrinks with the code.
 */
const EXCEPTIONS: Record<string, string> = {
  'server/lib/contentBackfill.ts :: ${columns}':
    'id, the seal context (citizenid, device_id, seal_key, scope) and the sealed column: no time.',
  'server/lib/framework/esx.ts :: ${ESX_OWNER_TABLE.column}':
    'The framework owner table (`users`) by its owner column: not our table, and no time read.',
  'server/lib/framework/qb.ts :: ${QB_OWNER_TABLE.column}':
    'The framework owner table (`players`) by its owner column: not our table, and no time read.',
  'server/lib/import/source.ts :: ${list}':
    'Another phone resource’s columns, not a mica.sql table: each named time column whose ' +
    'source type is temporal goes through instantAs, a numeric epoch is read as it is, and the ' +
    'writers bind it back through FROM_UNIXTIME (MICA-519). import.test holds both halves.',
  'server/lib/storageReport.ts :: ${i} AS `t`': 'A table index, a number literal: not a column.',
  'server/lib/sweep/owner.ts :: ${col} AS owner':
    'An owner column (citizenid or identifier), sampled to check the framework: never a time.',
  "server/lib/versions.ts :: ${read.map((column) => `${row}.${q(column)} AS ${q(column)}`).join(', ')}":
    'A versioned write reads id, its content columns and their seal context as stored, because ' +
    'the guard binds each back for a byte-for-byte compare: an instant would never match.',
  'server/lib/moderation.ts :: `citizenid`${group}':
    '`group` is `, <membership key or parent column> AS parent`, an id column, or nothing.',
  'server/lib/moderation.ts :: `${membership.citizenColumn}` AS `citizenid`':
    'A membership’s citizen column, selected as `citizenid`: an owner, never a time.',
  'server/lib/moderation.ts :: `${previewColumn}` AS preview${scope}':
    'The declared preview column (text) and its seal scope (`contextColumns`): no time.',
  "server/lib/sweep/purge.ts :: `${identifier(owned.table, 'an erased table')}`.`id` AS `id`":
    'The table name is interpolated; the column read is `id`.',
  "server/lib/sweep/purge.ts :: `${identifier(table, 'a table naming a player')}`.`id` AS `id`":
    'The table name is interpolated; the column read is `id`.',
  'server/lib/sweep/purge.ts :: `${owned.table}`.`id` AS `id`':
    'The table name is interpolated; the column read is `id`.',
  "server/lib/versions.ts :: ${row}.${q('id')}":
    'The row alias is interpolated; the column is `id`, locked FOR UPDATE and never returned.',
  'server/repositories/GlimpseRepository.ts :: ${this.projection()}':
    '`projection()` is `selectList(publicColumns)`, held to reading created_at as an instant below.',
  'server/services/Glimpse.ts :: ${repo.projection()}':
    '`projection()` is `selectList(publicColumns)`, held to reading created_at as an instant below.',
  'server/repositories/MessageRepository.ts :: (m.updated_at > m.created_at) AS edited':
    'A 0/1, not a time: MariaDB compares two timestamp columns by instant, fall-back hour ' +
    'included (checked on 12.3 with the session in Europe/Berlin).',
  "server/services/Privacy.ts :: ${select.length > 0 ? select.join(', ') : '1 AS `present`'}":
    '`exportSql` reads each time column through `instantAs`, held to it below.'
};

/**
 * Not yet swept: a to-do, not a reason. An entry here is a read that still returns a time raw,
 * and so is still wrong in game. Empty when MICA-512 is done.
 */
const PENDING: Record<string, string> = {};

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((entry) => {
    if (entry === 'node_modules' || entry === '__tests__' || entry.startsWith('.')) return [];
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return walk(full);
    return full.endsWith('.ts') ? [full] : [];
  });

const keyOf = (found: RawInstant) => `${found.file} :: ${found.item}`;

const scan = (text: string) => rawInstants(text, 'probe.ts', TABLES);
const items = (text: string) => scan(text).map((found) => `${found.reason} ${found.item}`);

describe('a declared table’s time columns (MICA-512)', () => {
  it('are exactly its timestamp columns in mica.sql, read by declaration and not by name', () => {
    expect(declaredServices.length, 'no service loaded: the barrel import is gone').toBeGreaterThan(
      10
    );
    const mismatched = declaredServices
      .map((service) => ({
        table: service.table,
        declared: instantColumnsOf(service).sort(),
        schema: [...(TABLES[service.table] ?? [])].sort()
      }))
      .filter(({ declared, schema }) => declared.join() !== schema.join());
    expect(mismatched).toEqual([]);
  });

  it('leaves a same-named column that is not a timestamp alone', () => {
    // `mica_notifications.read_at` is a varchar(32); `mica_blabber_dms.read_at` a timestamp.
    const byTable = (table: string) => declaredServices.find((s) => s.table === table)!;
    expect(instantColumnsOf(byTable('mica_blabber_dms'))).toContain('read_at');
    expect(instantColumnsOf(byTable('mica_notifications'))).not.toContain('read_at');
  });
});

describe('instantMs / instantAs / columnList', () => {
  it('reads the stored instant per column, under the column’s own name', () => {
    expect(instantMs('created_at')).toBe('CAST(UNIX_TIMESTAMP(`created_at`) * 1000 AS SIGNED)');
    expect(instantAs('m.created_at')).toBe(
      'CAST(UNIX_TIMESTAMP(m.`created_at`) * 1000 AS SIGNED) AS `created_at`'
    );
    expect(instantAs('m.created_at', 'sent')).toMatch(/ AS `sent`$/);
  });

  it('projects only the time columns, and quotes the rest unchanged', () => {
    const source = {
      columns: ['id', 'body', 'read_at', 'created_at', 'updated_at'],
      columnRules: { body: { type: 'text' }, read_at: { type: 'string' } }
    };
    expect(columnList(source, ['id', 'body', 'created_at'], 'm')).toBe(
      'm.`id`, m.`body`, CAST(UNIX_TIMESTAMP(m.`created_at`) * 1000 AS SIGNED) AS `created_at`'
    );
    expect(columnList(source, ['id', 'read_at'])).toBe('`id`, `read_at`');
  });

  it('refuses anything but an identifier', () => {
    expect(() => instantMs('created_at`) FROM x; --')).toThrow(/not a column name/);
    expect(() => columnList({ columns: [], columnRules: {} }, ['id', 'a b'])).toThrow(
      /not a column name/
    );
  });
});

describe('the raw-instant scan', () => {
  it('flags a raw time column, and passes the same column read as an instant', () => {
    expect(items("const q = 'SELECT `id`, `created_at` FROM `mica_notes`';")).toEqual([
      'raw `created_at`'
    ]);
    expect(items("const q = 'SELECT m.created_at AS sent FROM mica_messages m';")).toEqual([
      'raw m.created_at AS sent'
    ]);
    expect(items("const q = `SELECT \\`id\\`, ${instantAs('created_at')} FROM t`;")).toEqual([]);
    expect(
      items(
        "const q = 'SELECT CAST(UNIX_TIMESTAMP(`p`.`left_at`) * 1000 AS SIGNED) AS left_at FROM p';"
      )
    ).toEqual([]);
  });

  it('flags a time inside an expression that returns it, not one only tested for NULL', () => {
    expect(items("const q = 'SELECT MAX(`created_at`) AS last FROM mica_notes';")).toEqual([
      'raw MAX(`created_at`) AS last'
    ]);
    expect(items("const q = 'SELECT (`left_at` IS NULL) AS active FROM p';")).toEqual([]);
  });

  it('judges a subquery by what it returns, not by its WHERE', () => {
    expect(
      items(
        "const q = 'SELECT (SELECT COUNT(*) FROM m WHERE m.created_at > p.last_read) AS n FROM p';"
      )
    ).toEqual([]);
    expect(items("const q = 'SELECT (SELECT MAX(m.created_at) FROM m) AS newest FROM p';")).toEqual(
      ['raw (SELECT MAX(m.created_at) FROM m) AS newest']
    );
    expect(
      items("const q = 'SELECT `id` FROM t WHERE `created_at` < NOW() ORDER BY `created_at`';")
    ).toEqual([]);
  });

  it('flags a * whose table has a time column, unless each is re-read as an instant after it', () => {
    expect(items("const q = 'SELECT * FROM `mica_notes` WHERE `id` = ?';")).toEqual(['star *']);
    expect(
      items(
        "const q = `SELECT *, ${instantAs('created_at')}, ${instantAs('updated_at')} FROM \\`mica_notes\\``;"
      )
    ).toEqual([]);
    expect(
      items("const q = `SELECT *, ${instantAs('created_at')} FROM \\`mica_notes\\``;")
    ).toEqual(['star *']);
    expect(
      items('const q = `SELECT n.*, c.id FROM mica_notes n JOIN mica_contacts c ON c.id = n.id`;')
    ).toEqual(['star n.*']);
    expect(
      items(
        "const q = `SELECT n.*, ${instantAs('n.created_at')}, ${instantAs('n.updated_at')} FROM mica_notes n`;"
      )
    ).toEqual([]);
    // A table it cannot name is never assumed to have no time column.
    expect(items('const q = `SELECT * FROM ${table}`;')).toEqual(['star *']);
  });

  it('reads a const select list through, and flags one it cannot see into', () => {
    expect(
      items("const COLS = '`id`, `created_at`'; const q = `SELECT ${COLS} FROM mica_notes`;")
    ).toEqual(['raw `created_at`']);
    expect(
      items("const COLS = '`id`, `title`'; const q = `SELECT ${COLS} FROM mica_notes`;")
    ).toEqual([]);
    expect(
      items('const COLS = columnList(cols); const q = `SELECT ${COLS} FROM mica_notes`;')
    ).toEqual([]);
    expect(items('const q = `SELECT ${cols.join(", ")} FROM mica_notes`;')).toEqual([
      'opaque ${cols.join(", ")}'
    ]);
  });

  it('trusts an interpolation only when it is exactly one helper call', () => {
    // Mentioning a helper is not being one: the other arm is a raw `*`.
    expect(items("const q = `SELECT ${cond ? this.selectList() : '*'} FROM mica_notes`;")).toEqual([
      "opaque ${cond ? this.selectList() : '*'}"
    ]);
    expect(
      items("const COLS = cond ? columnList(s, c) : '*'; const q = `SELECT ${COLS} FROM t`;")
    ).toEqual(['opaque ${COLS}']);
    // The twin: one call, through `this.` or a const, is trusted.
    expect(items('const q = `SELECT ${this.selectList()} FROM mica_notes`;')).toEqual([]);
    expect(
      items('const COLS = columnList(s, c); const q = `SELECT ${COLS} FROM mica_notes`;')
    ).toEqual([]);
  });

  it('flags an interpolated column after an alias, with or without an AS', () => {
    expect(items('const q = `SELECT m.id, m.${col} FROM mica_messages m`;')).toEqual([
      'opaque m.${col}'
    ]);
    expect(items('const q = `SELECT m.id, m.${col} AS x FROM mica_messages m`;')).toEqual([
      'opaque m.${col} AS x'
    ]);
    // The twin: the same column through a helper.
    expect(
      items("const q = `SELECT m.id, ${instantAs('m.created_at')} FROM mica_messages m`;")
    ).toEqual([]);
  });

  it('ignores SQL that does not return rows to the caller', () => {
    expect(items("const q = 'INSERT INTO a (created_at) SELECT created_at FROM b';")).toEqual([]);
    expect(items("const q = 'UPDATE t SET `left_at` = NOW()';")).toEqual([]);
  });
});

describe('every SELECT under server/ (MICA-512)', () => {
  let found: RawInstant[] = [];
  beforeAll(() => {
    found = walk(join(ROOT, 'server')).flatMap((full) =>
      rawInstants(readFileSync(full, 'utf8'), relative(ROOT, full).split('\\').join('/'), TABLES)
    );
  }, 60_000);

  it('returns no time column raw that is not a listed exception', () => {
    const allowed = new Set([...Object.keys(EXCEPTIONS), ...Object.keys(PENDING)]);
    const unlisted = found
      .filter((entry) => !allowed.has(keyOf(entry)))
      .map((entry) => `${entry.reason}: ${entry.file}:${entry.line} ${entry.item}`);
    expect(
      unlisted,
      'read each time column through instantAs/columnList (lib/instants.ts)'
    ).toEqual([]);
  });

  it('lists no exception the code no longer needs', () => {
    const keys = new Set(found.map(keyOf));
    const stale = [...Object.keys(EXCEPTIONS), ...Object.keys(PENDING)].filter(
      (key) => !keys.has(key)
    );
    expect(stale).toEqual([]);
  });

  it('gives every exception a reason', () => {
    for (const [key, reason] of Object.entries({ ...EXCEPTIONS, ...PENDING })) {
      expect(reason.trim().length, key).toBeGreaterThan(20);
    }
  });
});

describe('Repository reads (MICA-512)', () => {
  const repo = buildRepository(
    resolveAppSchema({ id: 'instantprobe', schema: { title: 'string' } } as never)
  ) as unknown as {
    findById: (id: number, citizenid?: string) => Promise<unknown>;
    findAll: (where: object, page?: unknown, projection?: string[]) => Promise<unknown>;
  };
  const lastSql = (fn: ReturnType<typeof vi.fn>) => String(fn.mock.calls.at(-1)?.[0]);

  beforeEach(() => {
    vi.mocked(Database.query).mockClear();
    vi.mocked(Database.single).mockClear();
  });

  it('reads every column and then each time as its instant, which wins by coming later', async () => {
    await repo.findById(1, 'CID');
    expect(lastSql(vi.mocked(Database.single) as never)).toContain(
      'SELECT *, CAST(UNIX_TIMESTAMP(`created_at`) * 1000 AS SIGNED) AS `created_at`, ' +
        'CAST(UNIX_TIMESTAMP(`updated_at`) * 1000 AS SIGNED) AS `updated_at` FROM `mica_instantprobe`'
    );
  });

  it('projects a time column named in a projection, and leaves the rest as they were', async () => {
    await repo.findAll({ citizenid: 'CID' }, undefined, ['id', 'title', 'created_at']);
    expect(lastSql(vi.mocked(Database.query) as never)).toMatch(
      /^SELECT `id`, `title`, CAST\(UNIX_TIMESTAMP\(`created_at`\) \* 1000 AS SIGNED\) AS `created_at` FROM `mica_instantprobe`/
    );
  });
});

describe('the reads the scan cannot see into, held here instead (MICA-512)', () => {
  const instant = (column: string) =>
    `CAST(UNIX_TIMESTAMP(\`${column}\`) * 1000 AS SIGNED) AS \`${column}\``;

  it('GlimpseRepository.projection() reads created_at as an instant', () => {
    const projection = (glimpse.repo as unknown as { projection: (alias?: string) => string })
      .projection;
    expect(projection.call(glimpse.repo)).toContain(instant('created_at'));
    expect(projection.call(glimpse.repo, 'g')).toContain(
      'CAST(UNIX_TIMESTAMP(g.`created_at`) * 1000 AS SIGNED) AS `created_at`'
    );
  });

  it('a privacy export reads a table’s time columns, and a child table’s, as instants', () => {
    const notes = exportSql(planFor({ table: 'mica_notes', column: 'citizenid' })!);
    expect(notes).toContain(instant('created_at'));
    expect(notes).toContain(instant('updated_at'));
    const participants = exportSql(
      planFor({ table: 'mica_messages_participants', column: 'citizenid' })!
    );
    expect(participants).toContain(instant('last_read'));
    expect(participants).toContain(instant('left_at'));
    // A varchar that shares a time's name stays as stored.
    const notifications = exportSql(planFor({ table: 'mica_notifications', column: 'citizenid' })!);
    expect(notifications).toContain('`read_at`');
    expect(notifications).not.toContain(instant('read_at'));
  });
});
