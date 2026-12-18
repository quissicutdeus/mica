// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import {
  assertNoRecordedWarningFailures,
  assertNoWarnings,
  isAllowlistedWarning,
  MariaDbWarningError,
  MultiStatementResultError,
  recordedWarningFailures,
  type MariaDbWarning
} from '../../scripts/lib/warning-gate.js';

/**
 * MICA-491: MICA-488 shipped because a strict MariaDB raised only Warning 1292 on the real
 * `mica_notifications` shape, and the oxmysql stand-ins let the warning through. The gate's
 * decision is pure over what a connection answers, so it is decided here against a fake one; the
 * wiring cases hold each stand-in to consulting it, because a correct gate proves nothing if the
 * harness stops asking.
 */
/**
 * A connection whose last statement raised `warnings`, of which `SHOW WARNINGS` lists at most
 * `maxErrorCount` (MariaDB's `max_error_count`) while `SHOW COUNT(*) WARNINGS` counts them all.
 */
const fakeConnection = (warnings: MariaDbWarning[], maxErrorCount = 64) => {
  const sent: string[] = [];
  return {
    sent,
    query: async (sql: string): Promise<[unknown, unknown?]> => {
      sent.push(sql);
      if (sql === 'SHOW COUNT(*) WARNINGS') {
        return [[{ '@@session.warning_count': warnings.length }], []];
      }
      return [warnings.slice(0, maxErrorCount), []];
    }
  };
};

const LEDGER_NOTE: MariaDbWarning = {
  Level: 'Note',
  Code: 1050,
  Message: "Table 'mica_schema_migrations' already exists"
};

const header = (warningStatus: number) => ({
  fieldCount: 0,
  affectedRows: 1,
  insertId: 0,
  info: '',
  serverStatus: 2,
  warningStatus,
  changedRows: 0
});

const TRUNCATED_DATETIME: MariaDbWarning = {
  Level: 'Warning',
  Code: 1292,
  Message: "Truncated incorrect datetime value: '2026-12-17T00:00:00.000Z'"
};

describe('assertNoWarnings', () => {
  it('skips SHOW WARNINGS when the header says the statement raised nothing', async () => {
    const connection = fakeConnection([TRUNCATED_DATETIME]);
    await expect(assertNoWarnings(connection, header(0), 'UPDATE t SET a = 1')).resolves.toBe(
      undefined
    );
    expect(connection.sent).toEqual([]);
  });

  it('throws MariaDbWarningError naming the code and the statement on a 1292', async () => {
    const connection = fakeConnection([TRUNCATED_DATETIME]);
    const sql = 'UPDATE mica_notifications SET status = ? WHERE created_at < ?';
    const failure = await assertNoWarnings(connection, header(1), sql).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(MariaDbWarningError);
    expect((failure as Error).message).toContain('Warning 1292');
    expect((failure as Error).message).toContain(sql);
    expect((failure as MariaDbWarningError).warnings).toEqual([TRUNCATED_DATETIME]);
    expect(connection.sent).toEqual(['SHOW WARNINGS']);
  });

  it('passes an allowlisted Note', async () => {
    const connection = fakeConnection([
      { Level: 'Note', Code: 1050, Message: "Table 'mica_schema_migrations' already exists" }
    ]);
    await expect(
      assertNoWarnings(connection, header(1), 'CREATE TABLE IF NOT EXISTS mica_schema_migrations')
    ).resolves.toBe(undefined);
    expect(connection.sent).toEqual(['SHOW WARNINGS']);
  });

  it('still throws on an allowlisted code raised at Level Warning', async () => {
    const connection = fakeConnection([{ Level: 'Warning', Code: 1050, Message: 'not a Note' }]);
    await expect(assertNoWarnings(connection, header(1), 'CREATE TABLE t')).rejects.toBeInstanceOf(
      MariaDbWarningError
    );
  });

  it('fails on the one real warning among allowlisted Notes, and names only it', async () => {
    const connection = fakeConnection([LEDGER_NOTE, TRUNCATED_DATETIME]);
    const failure = await assertNoWarnings(connection, header(2), 'DROP').catch((e: unknown) => e);
    expect((failure as MariaDbWarningError).warnings).toEqual([TRUNCATED_DATETIME]);
  });

  it('always reads the area for a SELECT, whose rows carry no header', async () => {
    const clean = fakeConnection([]);
    await expect(assertNoWarnings(clean, [], 'SELECT 1')).resolves.toBe(undefined);
    await expect(assertNoWarnings(clean, [{ id: 1 }], 'SELECT id FROM t')).resolves.toBe(undefined);
    expect(clean.sent).toEqual([
      'SHOW WARNINGS',
      'SHOW COUNT(*) WARNINGS',
      'SHOW WARNINGS',
      'SHOW COUNT(*) WARNINGS'
    ]);

    const warned = fakeConnection([TRUNCATED_DATETIME]);
    await expect(
      assertNoWarnings(warned, [{ id: 1 }], 'SELECT id FROM t WHERE d = ?')
    ).rejects.toBeInstanceOf(MariaDbWarningError);
  });

  it('fails on warnings beyond the listed ones, which max_error_count hid from SHOW WARNINGS', async () => {
    // Crosshair's case: allowlisted Notes fill the listed rows and a 1292 sits behind them.
    const raisedBehind = [LEDGER_NOTE, LEDGER_NOTE, TRUNCATED_DATETIME];
    const write = await assertNoWarnings(
      fakeConnection(raisedBehind, 2),
      header(3),
      'UPDATE t SET d = ?'
    ).catch((e: unknown) => e);
    expect(write).toBeInstanceOf(MariaDbWarningError);
    expect((write as Error).message).toContain('1 warning(s) beyond the listed ones');

    // A SELECT carries no count, so the gate asks for it.
    const read = await assertNoWarnings(
      fakeConnection(raisedBehind, 2),
      [{ id: 1 }],
      'SELECT id FROM t WHERE d = ?'
    ).catch((e: unknown) => e);
    expect(read).toBeInstanceOf(MariaDbWarningError);
    expect((read as Error).message).toContain('beyond the listed ones');

    // Every row listed and allowlisted: nothing beyond, nothing raised.
    await expect(
      assertNoWarnings(fakeConnection([LEDGER_NOTE, LEDGER_NOTE], 2), header(2), 'CREATE')
    ).resolves.toBe(undefined);
  });

  it('fails closed when the warning count cannot be read', async () => {
    for (const answer of [[], [{}], [{ '@@session.warning_count': null }], [{ n: 'lots' }], 'x']) {
      const connection = {
        query: async (sql: string): Promise<[unknown, unknown?]> =>
          sql === 'SHOW COUNT(*) WARNINGS' ? [answer, []] : [[], []]
      };
      const failure = await assertNoWarnings(connection, [{ id: 1 }], 'SELECT 1').catch(
        (e: unknown) => e
      );
      expect(failure, JSON.stringify(answer)).toBeInstanceOf(MariaDbWarningError);
      expect((failure as Error).message).toContain('the warning count could not be read');
    }
  });

  it('refuses a multi-statement result, whose earlier warnings it cannot read', async () => {
    const connection = fakeConnection([]);
    await expect(
      assertNoWarnings(connection, [header(1), header(0)], 'UPDATE a SET x = 1; UPDATE b SET y = 2')
    ).rejects.toBeInstanceOf(MultiStatementResultError);
    await expect(
      assertNoWarnings(connection, [[{ id: 1 }], header(0)], 'SELECT 1; UPDATE b SET y = 2')
    ).rejects.toBeInstanceOf(MultiStatementResultError);
    expect(connection.sent).toEqual([]);
  });
});

describe('the record of raised failures', () => {
  it('keeps every failure the gate raised, even one the caller swallowed', async () => {
    const before = recordedWarningFailures().length;
    await assertNoWarnings(fakeConnection([TRUNCATED_DATETIME]), header(1), 'UPDATE t').catch(
      () => {}
    );
    const after = recordedWarningFailures();
    expect(after).toHaveLength(before + 1);
    expect(after.at(-1)).toBeInstanceOf(MariaDbWarningError);
    expect(() => assertNoRecordedWarningFailures()).toThrow(/Warning 1292/);
  });
});

describe('isAllowlistedWarning', () => {
  const JSON_VALID_NOTE =
    "Syntax error in JSON text in argument 1 to function 'json_valid' at position 2";
  const JSON_EXTRACT_TEXT =
    "Syntax error in JSON text in argument 1 to function 'json_extract' at position 2";

  it('admits Note 4038 from json_valid, the guard answering 0 for text that is not JSON', () => {
    expect(isAllowlistedWarning({ Level: 'Note', Code: 4038, Message: JSON_VALID_NOTE })).toBe(
      true
    );
  });

  it('never admits 4038 at Level Warning, nor a 4038 Note from any other function', () => {
    expect(isAllowlistedWarning({ Level: 'Warning', Code: 4038, Message: JSON_VALID_NOTE })).toBe(
      false
    );
    expect(isAllowlistedWarning({ Level: 'Warning', Code: 4038, Message: JSON_EXTRACT_TEXT })).toBe(
      false
    );
    expect(isAllowlistedWarning({ Level: 'Note', Code: 4038, Message: JSON_EXTRACT_TEXT })).toBe(
      false
    );
  });

  it('a Warning 4038 from json_extract fails the gate', async () => {
    const connection = fakeConnection([
      { Level: 'Warning', Code: 4038, Message: JSON_EXTRACT_TEXT }
    ]);
    await expect(
      assertNoWarnings(connection, [], 'SELECT JSON_EXTRACT(c, ?)')
    ).rejects.toBeInstanceOf(MariaDbWarningError);
  });

  it('admits Note 1050 for the migrations ledger only, the one table that raised it', () => {
    expect(isAllowlistedWarning(LEDGER_NOTE)).toBe(true);
    expect(isAllowlistedWarning({ ...LEDGER_NOTE, Code: '1050' })).toBe(true);
    expect(
      isAllowlistedWarning({
        Level: 'Note',
        Code: 1050,
        Message: "Table 'mica_notes' already exists"
      })
    ).toBe(false);
  });

  it('never admits a data warning, nor a Note a run never raised, at any level', () => {
    for (const Code of [1062, 1265, 1292, 1366, 1264, 1048, 1051, 1008, 1060, 1061, 1091]) {
      for (const Level of ['Note', 'Warning', 'Error']) {
        expect(isAllowlistedWarning({ Level, Code, Message: '' })).toBe(false);
      }
    }
    expect(isAllowlistedWarning(null)).toBe(false);
  });
});

describe('wiring', () => {
  const calls = (file: string) =>
    readFileSync(file, 'utf8').match(/await assertNoWarnings\(connection, /g)?.length ?? 0;

  it('every oxmysql stand-in runs every statement through the gate', () => {
    // The shim: one per statement, one per transaction entry.
    expect(calls('scripts/lib/oxmysql-shim.js')).toBe(2);
    // test-migrations: query, insert, update, scalar, single.
    expect(calls('scripts/test-migrations.js')).toBe(5);
    // test-schema: the five `*_async`, each transaction entry, and the bootstrap's `run`.
    expect(calls('scripts/test-schema.js')).toBe(7);
  });

  it('a harness fails at exit on a warning the server swallowed', () => {
    for (const file of [
      'scripts/test-schema.js',
      'scripts/test-migrations.js',
      'scripts/test-endpoints.js'
    ]) {
      expect(readFileSync(file, 'utf8')).toContain('assertNoRecordedWarningFailures();');
    }
  });

  it('every stand-in runs one call at a time, so SHOW WARNINGS reads its own statement', () => {
    const migrations = readFileSync('scripts/test-migrations.js', 'utf8');
    for (const name of ['query', 'insert', 'update', 'scalar', 'single']) {
      expect(migrations).toMatch(
        new RegExp(`${name}_async: \\(sql, params = \\[\\]\\) =>\\s+serial\\(`)
      );
    }
    const schema = readFileSync('scripts/test-schema.js', 'utf8');
    expect(schema).toContain(
      'const run = (sql, params = []) => serial(() => runOne(sql, params));'
    );
    expect(schema.match(/_async: \(sql, params = \[\]\) =>\s+serial\(/g)).toHaveLength(5);
    expect(
      readFileSync('scripts/lib/oxmysql-shim.js', 'utf8').match(/serial\(async \(\) => \{/g)
    ).toHaveLength(2);
  });

  it('a transaction rethrows a gate failure rather than answering false', () => {
    for (const file of ['scripts/lib/oxmysql-shim.js', 'scripts/test-schema.js']) {
      expect(readFileSync(file, 'utf8')).toContain(
        'error instanceof MariaDbWarningError || error instanceof MultiStatementResultError'
      );
    }
  });
});
