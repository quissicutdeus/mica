// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { dbMock } = vi.hoisted(() => ({
  dbMock: { query: vi.fn(), insert: vi.fn(), update: vi.fn(), scalar: vi.fn(), single: vi.fn() }
}));
vi.mock('../lib/Database', () => ({ Database: dbMock }));

import { migration } from '../migrations/0001_phone_numbers_follow_the_phone';

/**
 * MICA-284's migration, as text.
 *
 * Everything here is an assertion about which statements run and in what order, against a
 * mocked `Database`. It is blind to everything MariaDB decides — whether the `ALTER` parses,
 * whether `INSERT IGNORE ... SELECT` seeds the rows really present, whether the dropped key
 * was the one holding the wedge. `pnpm test:migrations` runs this same module against a real
 * server on both framework shapes, and is the half that proves it; this half is what keeps
 * the ordering and the guards from regressing between runs of that.
 */

/**
 * What `information_schema` answers for each probe, keyed on the identifier asked about. A table
 * is there unless named `false` (MICA-389).
 */
const live = (present: Record<string, boolean>) => {
  dbMock.scalar.mockImplementation(async (sql: string, params: unknown[]) => {
    if (/information_schema\.TABLES/.test(sql)) {
      return present[String(params[0])] === false ? 0 : 1;
    }
    if (/COLLATION_NAME/.test(sql)) return 'utf8mb4_unicode_ci';
    if (/information_schema\.COLUMNS/.test(sql)) {
      const [table, column] = params as string[];
      return present[`${table}.${column}`] ? 1 : 0;
    }
    if (/information_schema\.STATISTICS/.test(sql)) {
      const [table, index] = params as string[];
      return present[`${table}#${index}`] ? 1 : 0;
    }
    // Row counts, for the seed's report.
    return 0;
  });
};

const ran = () => dbMock.query.mock.calls.map((call) => String(call[0]).replace(/\s+/g, ' '));

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  dbMock.query.mockResolvedValue([]);
});

describe('0001_phone_numbers_follow_the_phone', () => {
  it('is named for its file, so the ledger and the barrel agree', () => {
    expect(migration.id).toBe('0001_phone_numbers_follow_the_phone');
  });

  /**
   * MICA-389: an empty ledger beside a missing table, which a first-start create that stopped
   * part-way leaves. An `ALTER` there stopped `micaschema apply` before its create pass.
   */
  it('does nothing at all where the table does not exist, seed included', async () => {
    live({ mica_phone_numbers: false, 'players.charinfo': true });

    await expect(migration.up()).resolves.toBeUndefined();

    expect(ran()).toEqual([]);
    expect(dbMock.scalar).toHaveBeenCalledTimes(1);
    expect(String(dbMock.scalar.mock.calls[0][0])).toMatch(/information_schema\.TABLES/);
    expect(dbMock.scalar.mock.calls[0][1]).toEqual(['mica_phone_numbers']);
  });

  it('adds the column and its key, seeds from charinfo, and drops citizenid_unique last', async () => {
    live({
      'mica_phone_numbers#citizenid_unique': true,
      'players.charinfo': true
    });

    await migration.up();

    const statements = ran();
    expect(statements).toHaveLength(4);
    expect(statements[0]).toContain('ADD COLUMN `phone_id` varchar(32) DEFAULT NULL');
    expect(statements[1]).toContain('ADD UNIQUE KEY `phone_id_unique` (`phone_id`)');
    expect(statements[2]).toMatch(
      /^INSERT IGNORE INTO `mica_phone_numbers` \(`citizenid`, `number`\)/
    );
    expect(statements[3]).toContain('DROP KEY `citizenid_unique`');
  });

  it("seeds only a valid, non-empty phone that fits the column, out of qb's charinfo JSON", () => {
    live({ 'players.charinfo': true });

    return migration.up().then(() => {
      const seed = ran().find((sql) => sql.startsWith('INSERT IGNORE'))!;
      // The guard sits inside the extract too: a merged derived table can evaluate the select
      // list before the WHERE, and the WHERE alone let MariaDB raise warning 4038 (MICA-491).
      expect(seed).toMatch(
        /JSON_UNQUOTE\(\s*JSON_EXTRACT\(IF\(JSON_VALID\(`charinfo`\), `charinfo`, NULL\), '\$\.phone'\)\s*\)/
      );
      expect(seed).toContain('WHERE JSON_VALID(`charinfo`)');
      expect(seed).toContain("`phone` <> ''");
      expect(seed).toContain("`phone` <> 'null'");
      expect(seed).toContain('CHAR_LENGTH(`phone`) <= 16');
      expect(seed).toContain('FROM `players`');
      // A character who already has a row keeps it, so a retry after the drop adds nothing.
      expect(seed).toMatch(
        /NOT EXISTS \(\s*SELECT 1 FROM `mica_phone_numbers` n WHERE n\.`citizenid` = c\.`citizenid`/
      );
    });
  });

  it('takes out every row number_unique would refuse, so the seed raises no 1062 (MICA-491)', () => {
    live({ 'players.charinfo': true });

    return migration.up().then(() => {
      const seed = ran().find((sql) => sql.startsWith('INSERT IGNORE'))!;
      // A number an existing row holds seeds nobody, compared in the column's collation.
      expect(seed).toContain(
        'NOT EXISTS (SELECT 1 FROM `mica_phone_numbers` n WHERE n.`number` = e.`phone`)'
      );
      // Of the characters sharing a number, the lowest citizenid: who IGNORE kept, in
      // players' primary-key order. Compared in the number column's own collation, read off
      // it, so numbers differing only in case are one number, as number_unique says.
      expect(dbMock.scalar).toHaveBeenCalledWith(
        expect.stringMatching(/SELECT COLLATION_NAME FROM information_schema\.COLUMNS/),
        ['mica_phone_numbers']
      );
      // No window function and no WITH: 0001 still runs on MySQL 5.7.
      expect(seed).not.toMatch(/\bOVER\s*\(|\bWITH\b|\bLATERAL\b/);
      expect(seed).toContain('SELECT MIN(e.`citizenid`) AS `citizenid` FROM (');
      expect(seed).toContain(
        'GROUP BY CONVERT(e.`phone` USING utf8mb4) COLLATE utf8mb4_unicode_ci ) g ' +
          'JOIN `players` p ON p.`citizenid` = g.`citizenid`'
      );
      // charinfo is derived once, and read back once by primary key: a correlated
      // re-derivation per row is O(players²) and would add a third.
      expect(seed.split('FROM `players`')).toHaveLength(2);
      expect(seed.split('JOIN `players`')).toHaveLength(2);
    });
  });

  it('compares the pair as JSON_UNQUOTE returns when the collation is not a plain name', () => {
    live({ 'players.charinfo': true });
    const answer = dbMock.scalar.getMockImplementation()!;
    dbMock.scalar.mockImplementation(async (sql: string, params: unknown[]) =>
      /COLLATION_NAME/.test(sql) ? 'utf8mb4_bin; DROP TABLE x' : answer(sql, params)
    );

    return migration.up().then(() => {
      const seed = ran().find((sql) => sql.startsWith('INSERT IGNORE'))!;
      expect(seed).not.toContain('DROP TABLE');
      expect(seed).not.toContain('COLLATE');
      expect(seed).toContain('GROUP BY e.`phone` ) g');
    });
  });

  it('seeds while citizenid_unique still stands, so a character never gets two rows', async () => {
    live({ 'mica_phone_numbers#citizenid_unique': true, 'players.charinfo': true });

    await migration.up();

    const statements = ran();
    expect(statements.findIndex((s) => s.startsWith('INSERT IGNORE'))).toBeLessThan(
      statements.findIndex((s) => s.includes('DROP KEY'))
    );
  });

  it('seeds nothing where there is no qb players table, and says which framework that is', async () => {
    // ESX keeps the number on the character; standalone's rows already exist. Neither has a
    // `players.charinfo` to read, and nothing here guesses at `users` or a community table.
    live({ 'mica_phone_numbers#citizenid_unique': true });

    await migration.up();

    expect(ran().some((sql) => sql.startsWith('INSERT'))).toBe(false);
    expect(ran().some((sql) => sql.includes('`users`'))).toBe(false);
    const said = vi.mocked(console.log).mock.calls.map((c) => String(c[0]));
    expect(said.some((line) => line.includes('es_extended'))).toBe(true);
  });

  it('is safe to run twice: every DDL step asks information_schema first', async () => {
    live({
      'mica_phone_numbers.phone_id': true,
      'mica_phone_numbers#phone_id_unique': true
      // citizenid_unique already gone, no players table
    });

    await migration.up();

    expect(ran()).toEqual([]);
  });

  it('reports how many numbers it seeded and how many it had to skip', async () => {
    live({ 'players.charinfo': true });
    // Counts, in the order the migration asks: rows before, eligible characters, rows after.
    dbMock.scalar
      .mockResolvedValueOnce(1) // the table (MICA-389)
      .mockResolvedValueOnce(0) // device_id column (MICA-344)
      .mockResolvedValueOnce(0) // phone_id column
      .mockResolvedValueOnce(0) // phone_id_unique
      .mockResolvedValueOnce(1) // players.charinfo
      .mockResolvedValueOnce('utf8mb4_unicode_ci') // number's collation
      .mockResolvedValueOnce(2) // rows before
      .mockResolvedValueOnce(5) // eligible
      .mockResolvedValueOnce(6) // rows after: four seeded, one skipped
      .mockResolvedValueOnce(0); // citizenid_unique

    await migration.up();

    const said = vi
      .mocked(console.log)
      .mock.calls.map((c) => String(c[0]))
      .join('\n');
    expect(said).toContain('seeded 4 legacy numbers');
    expect(said).toContain('1 skipped');
    expect(said).toContain('fresh number');
  });

  it('describes itself in terms an owner can act on', () => {
    expect(migration.description).toContain('mica_phone_numbers');
    expect(migration.description).toContain('phone_id');
    expect(migration.description).toContain('citizenid_unique');
  });
});
