// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Fail the DB harnesses on a MariaDB warning (MICA-491).
 *
 * MICA-488 shipped a bug because a statement that should have errored only warned: an ISO
 * string bound to a `timestamp` column. Under a strict `sql_mode` that raises ERROR 1292 on a
 * minimal table but only **Warning 1292** ("Truncated incorrect datetime value") on the real
 * `mica_notifications` shape — and both oxmysql stand-ins ran strict and let the warning pass,
 * so neither gate saw the bug.
 *
 * This reads the diagnostics area after every statement the stand-ins run and fails the run on
 * any warning the statements under test are not allowed to raise.
 *
 * Mechanics, confirmed against a live MariaDB 11:
 *
 * - The diagnostics area is **per-statement**: a later clean statement clears any unread
 *   warning, so nothing carries over between statements. The deliberate `SET SESSION sql_mode
 *   = ''` legacy replay in `runHeldBeforeApply` therefore cannot trip this — that write goes
 *   through `connection.query` directly, never through `exports.oxmysql`, and the server's own
 *   statements in that block run after strict mode is restored.
 * - mysql2 hands a non-SELECT back as a `ResultSetHeader` carrying `warningStatus` — a count
 *   of everything in the area, **Notes included**. Zero means the statement raised nothing at
 *   all, so `SHOW WARNINGS` is skipped; anything else needs reading.
 * - A SELECT's rows carry no header, so the area is always read for them.
 *
 * Lives here rather than inside either stand-in for the reason `log-gate.js` lives outside
 * `test-endpoints.js`: both stand-ins need identical semantics, and anything worth testing has
 * to be importable without being run.
 */

/**
 * The warnings a statement under test is allowed to raise, each with the reason. A warning not
 * on this list fails the run — an allowlist entry is a statement about the run, not a way to
 * quiet a bug (MICA-491).
 *
 * Each entry is here only because a full run raises it, and each is Level `Note` only:
 *
 * - **1050** from `CREATE TABLE IF NOT EXISTS mica_schema_migrations`, the ledger DDL
 *   `server/lib/migrations.ts` and `migrate.ts` run on every apply against a ledger already
 *   there (294 times in one `test:migrations`, none in `test:schema` or `test:endpoints`).
 * - **4038 from `json_valid`**: MariaDB's `JSON_VALID` raises a Note 4038 for any text that is
 *   not JSON, as it answers 0 — the guard doing its job, on 0001's planted `'{not json'`
 *   charinfo row. Matched on the function name too, because the same code at Level `Warning`
 *   is `JSON_EXTRACT` reading invalid text, the unguarded read 0001 used to make, and that one
 *   still fails the run.
 *
 * `warningStatus` counts Notes, so without these every apply would fail. 1051 and 1008
 * (`DROP TABLE|DATABASE IF EXISTS`) never fired through a stand-in — the harnesses run those
 * on their own connection — and 1060/1061/1091 have no statement in `server/` that could raise
 * them, so none is listed. Never a data warning (1062, 1265, 1292, 1366, …).
 */
const WARNING_ALLOWLIST = [
  {
    code: 1050,
    message: /\bmica_schema_migrations\b/,
    reason: 'CREATE TABLE IF NOT EXISTS found the migrations ledger already there (Note).'
  },
  {
    code: 4038,
    message: /\bjson_valid\b/i,
    reason: 'JSON_VALID answered 0 for text that is not JSON, and says so in a Note.'
  }
];

/** Whether a single `SHOW WARNINGS` entry is one the run is allowed to raise. */
export const isAllowlistedWarning = (warning) =>
  warning?.Level === 'Note' &&
  WARNING_ALLOWLIST.some(
    (entry) =>
      entry.code === Number(warning.Code) &&
      (entry.message === undefined || entry.message.test(String(warning.Message ?? '')))
  );

/**
 * The failure a non-allowlisted warning raises: it names every warning and the statement, so a
 * failing run says which code (1292, 1265, …) and on what.
 */
export class MariaDbWarningError extends Error {
  constructor(warnings, sql) {
    const detail = warnings
      .map((warning) => `${warning.Level} ${warning.Code}: ${warning.Message}`)
      .join('; ');
    // The warnings last: the server reads a failure's last line as its reason (`reasonOf` in
    // `server/lib/sqlErrors.ts`), as oxmysql puts the driver's message last, so a console line
    // the server writes on catching this names the code rather than the statement.
    super(
      `MariaDB warned on a statement the harness must not warn on.\nStatement: ${sql}\n${detail}`
    );
    this.name = 'MariaDbWarningError';
    this.warnings = warnings;
    this.sql = sql;
  }
}

/**
 * A result carrying more than one statement's answer: mysql2 hands a `multipleStatements` call
 * back as an array with one entry per statement — a `ResultSetHeader` or a rows array each. The
 * diagnostics area only ever holds the **last** statement's warnings, so a gate reading it after
 * such a call would judge one statement and wave the rest through. oxmysql's pool runs one
 * statement per call, so this shape never reaches a real server either: it is refused outright.
 */
const isMultiStatementResult = (result) =>
  Array.isArray(result) &&
  result.some(
    (entry) =>
      Array.isArray(entry) ||
      (entry !== null &&
        typeof entry === 'object' &&
        'affectedRows' in entry &&
        'warningStatus' in entry)
  );

/** The failure a multi-statement result raises: the gate cannot read all its warnings. */
export class MultiStatementResultError extends Error {
  constructor(sql) {
    super(
      'A statement through the oxmysql stand-in returned several results; SHOW WARNINGS sees only ' +
        `the last, so the warning gate cannot judge it. Run one statement per call.\nStatement: ${sql}`
    );
    this.name = 'MultiStatementResultError';
    this.sql = sql;
  }
}

/**
 * Every failure the gate has raised in this process, whether or not the caller let it through.
 *
 * The server catches some oxmysql failures and degrades rather than failing — a purge's
 * `failures`, a prune that logs and moves on — so a `MariaDbWarningError` thrown inside one of
 * those paths can come back as a logged line or a count, and the run carries on green.
 * `test:endpoints` has `log-gate.js` for that; the record here is the backstop every harness
 * can read at exit, so a swallowed warning still fails the run.
 */
const recorded = [];

/** What the gate has raised so far, oldest first. */
export const recordedWarningFailures = () => [...recorded];

/**
 * Fail if the gate raised anything during the run, swallowed or not. Each harness calls this
 * before it reports a pass.
 */
export const assertNoRecordedWarningFailures = () => {
  if (recorded.length === 0) return;
  throw new Error(
    `the warning gate raised ${recorded.length} failure(s) during the run, some possibly ` +
      `swallowed by the server's own error handling:\n${recorded
        .map((error) => `  - ${error.message}`)
        .join('\n')}`
  );
};

const raise = (error) => {
  recorded.push(error);
  throw error;
};

/**
 * Read the diagnostics area for the statement that just ran and fail on any warning the run is
 * not allowed to raise.
 *
 * `result` is what the driver handed back: a `ResultSetHeader` for a non-SELECT (its
 * `warningStatus` decides whether the area is worth reading) or the rows for a SELECT (no
 * header, so the area is always read). A multi-statement result is refused, since only its last
 * statement's warnings could be read.
 */
export const assertNoWarnings = async (connection, result, sql) => {
  if (isMultiStatementResult(result)) raise(new MultiStatementResultError(sql));
  const header = result && typeof result === 'object' && !Array.isArray(result) ? result : null;
  if (header && header.warningStatus === 0) return;
  const [warnings] = await connection.query('SHOW WARNINGS');
  const listed = Array.isArray(warnings) ? warnings : [];
  const raised = listed.filter((warning) => !isAllowlistedWarning(warning));
  // `SHOW WARNINGS` lists at most `max_error_count` rows (64 by default) while the count covers
  // them all, so a 1292 behind 64 allowlisted Notes would never be listed — one bad `charinfo`
  // among ten players raised 16 Note 4038s. What was not listed was not judged, so it fails.
  // The count is the header's for a write; a SELECT has none, so it is asked for, which a
  // diagnostic statement can do without clearing the area.
  const total =
    typeof header?.warningStatus === 'number' ? header.warningStatus : await countOf(connection);
  if (!Number.isInteger(total) || total < 0) {
    // A count that cannot be read cannot vouch for the rows that were listed: fail closed.
    raised.push({
      Level: 'Warning',
      Code: 'count-unreadable',
      Message: `the warning count could not be read (${String(total)}), so nothing listed can be trusted to be all of it`
    });
  } else if (total > listed.length) {
    raised.push({
      Level: 'Warning',
      Code: 'beyond-listed',
      Message:
        `${total - listed.length} warning(s) beyond the listed ones: MariaDB counted ${total} and ` +
        `SHOW WARNINGS listed ${listed.length} (max_error_count), so the rest went unjudged`
    });
  }
  if (raised.length > 0) raise(new MariaDbWarningError(raised, sql));
};

/** `SHOW COUNT(*) WARNINGS`: every warning the last statement raised, listed or not; NaN if unreadable. */
const countOf = async (connection) => {
  const [rows] = await connection.query('SHOW COUNT(*) WARNINGS');
  const row = Array.isArray(rows) ? rows[0] : null;
  const value = row && typeof row === 'object' ? Object.values(row)[0] : undefined;
  // Unreadable is NaN, never 0: a 0 would read as "nothing beyond the listed rows" and pass.
  return value === undefined || value === null || value === '' ? Number.NaN : Number(value);
};
