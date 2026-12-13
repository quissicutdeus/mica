// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { STRICT_SQL_MODE, ensureStrictSqlMode } from '../../scripts/lib/mariadb-harness.js';

/**
 * MICA-488: the DB harnesses run every session in MariaDB's default strict mode, because
 * oxmysql sets no `sql_mode` and a real server inherits the server's (strict) default. A lax
 * session hid the prune's ERROR 1292 from every gate. The decision is pure, so it is decided
 * here against a fake connection; the wiring cases hold the two harnesses to asking it.
 */

/** A connection that answers the mode query and records what it was asked to do. */
const fakeConnection = (mode: string) => {
  const queries: string[] = [];
  return {
    queries,
    query: async (sql: string, params?: unknown[]) => {
      queries.push(params ? `${sql} -- ${params.join(',')}` : sql);
      if (sql.startsWith('SELECT @@SESSION.sql_mode')) return [[{ mode }], []];
      return [[], []];
    }
  };
};

describe('STRICT_SQL_MODE', () => {
  it("is MariaDB 11's default, verified against the harness image (11.8.9)", () => {
    expect(STRICT_SQL_MODE).toBe(
      'STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION'
    );
  });
});

describe('ensureStrictSqlMode', () => {
  it('leaves a session that is already strict alone, and says so', async () => {
    const db = fakeConnection(
      'STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION'
    );
    const mode = await ensureStrictSqlMode(db);
    expect(mode).toBe(STRICT_SQL_MODE);
    expect(db.queries).toEqual(['SELECT @@SESSION.sql_mode AS mode']);
  });

  it("treats any STRICT_*_TABLES as strict, so a server's wider mode survives", async () => {
    const db = fakeConnection('STRICT_ALL_TABLES,NO_ENGINE_SUBSTITUTION');
    await ensureStrictSqlMode(db);
    expect(db.queries).toEqual(['SELECT @@SESSION.sql_mode AS mode']);
  });

  it('sets the strict default on an empty session', async () => {
    const db = fakeConnection('');
    const mode = await ensureStrictSqlMode(db, 'the oxmysql session');
    expect(mode).toBe(STRICT_SQL_MODE);
    expect(db.queries).toEqual([
      'SELECT @@SESSION.sql_mode AS mode',
      `SET SESSION sql_mode = ? -- ${STRICT_SQL_MODE}`
    ]);
  });

  it('sets the strict default when no STRICT_*_TABLES flag is present', async () => {
    const db = fakeConnection('NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION');
    await ensureStrictSqlMode(db);
    expect(db.queries).toHaveLength(2);
  });
});

describe('wiring', () => {
  const endpoints = readFileSync('scripts/test-endpoints.js', 'utf8');
  const migrations = readFileSync('scripts/test-migrations.js', 'utf8');

  it('both real-database harnesses put their session under test in strict mode', () => {
    expect(endpoints).toContain('ensureStrictSqlMode(ox');
    expect(migrations).toContain('ensureStrictSqlMode(connection');
  });
});
