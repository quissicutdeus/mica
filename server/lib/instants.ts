// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * How a `timestamp` column leaves the database: as the instant it stores, in epoch
 * milliseconds, read by MariaDB rather than by oxmysql (MICA-512).
 *
 * oxmysql (v2.14.3, `src/utils/typeCast.ts`) answers every `timestamp` as
 * `new Date(field.string()).getTime()`: the column's wall time in the **session's** zone, parsed
 * in the **FXServer process's** zone. When the two differ, every time a player sees is off by
 * the difference; when they agree but observe daylight saving, the fall-back hour's two
 * instants read back as one, and a UTC wall time in the process zone's spring-forward gap
 * moves an hour. Nothing on this side can pin the session: oxmysql's pool hook sets only the
 * isolation level, mysql2 has no init statement, and oxmysql is not ours to edit.
 *
 * `UNIX_TIMESTAMP` of a `timestamp` column is the stored instant with no zone applied, so this
 * is exact whatever either zone is. Multiplied to milliseconds and cast to an integer, it
 * reaches a caller as the same type oxmysql gave before (a number, or null), so nothing
 * downstream of a read changes shape: only the value stops being skewed. Every time column in
 * `mica.sql` is a `timestamp`; a `DATETIME` would not be zone-free this way.
 *
 * Take it per column, before any `COALESCE` or arithmetic: once a column becomes an
 * expression, MariaDB carries it as a wall time in the session zone again.
 */

/** Columns every declared table gets, both `timestamp`. */
const isFrameworkInstant = (column: string): boolean =>
  column === 'created_at' || column === 'updated_at';

/** What `instantColumnsOf` reads: a `ResolvedService`, or a `Repository`'s own two fields. */
export interface InstantSource {
  readonly columns: readonly string[];
  readonly columnRules: Readonly<Record<string, { readonly type: string } | undefined>>;
}

/**
 * A declared table's `timestamp` columns: the framework's two and every column declared
 * `type: 'timestamp'`. By declaration, never by name: `read_at` is a `timestamp` on
 * `mica_blabber_dms` and a `varchar` on `mica_notifications`.
 */
export const instantColumnsOf = (source: InstantSource): string[] =>
  source.columns.filter(
    (column) => isFrameworkInstant(column) || source.columnRules[column]?.type === 'timestamp'
  );

/** `col`, or `alias.col`, of plain identifier characters only — never a payload value. */
const IDENTIFIER = /^(?:[A-Za-z_][A-Za-z0-9_]*\.)?[A-Za-z_][A-Za-z0-9_]*$/;

const quoted = (column: string): string => {
  if (!IDENTIFIER.test(column)) {
    throw new Error(`[instants] '${column}' is not a column name.`);
  }
  // `m.\`created_at\``: an alias as the hand-written SQL beside it spells one.
  const [first, second] = column.split('.');
  return second === undefined ? `\`${first}\`` : `${first}.\`${second}\``;
};

/**
 * SQL reading a `timestamp` column's stored instant as epoch milliseconds, `NULL` for `NULL`.
 * `column` is `name` or `alias.name`.
 */
export const instantMs = (column: string): string =>
  `CAST(UNIX_TIMESTAMP(${quoted(column)}) * 1000 AS SIGNED)`;

/**
 * `instantMs(column)` under the column's own name (or `as`), for a select list. Selected after a
 * `*` that already holds the raw column, it wins: mysql2 fills a row's keys in select order.
 */
export const instantAs = (column: string, as?: string): string =>
  `${instantMs(column)} AS ${quoted(as ?? column.split('.').pop()!)}`;

/**
 * A select list naming `columns` of `source`'s table, each under its own name: a time column
 * (`instantColumnsOf(source)`) through `instantAs`, any other quoted as it is. `alias` qualifies
 * every one (`m` reads `m.created_at`). The replacement for
 * `columns.map((c) => `\`${c}\``).join(', ')`, which returns a time raw.
 */
export const columnList = (
  source: InstantSource,
  columns: readonly string[],
  alias?: string
): string => {
  const instants = instantColumnsOf(source);
  return columns
    .map((column) => {
      const reference = alias ? `${alias}.${column}` : column;
      return instants.includes(column) ? instantAs(reference, column) : quoted(reference);
    })
    .join(', ');
};

/**
 * `*` (or `alias.*`) and then each of `source`'s time columns again, as its instant under its
 * own name: mysql2 fills a row's keys in select order, so the instant is the value the row
 * carries. For a read that wants every column of a declared table.
 */
export const allColumns = (source: InstantSource, alias?: string): string =>
  [
    alias ? `${quoted(alias).replace(/`/g, '')}.*` : '*',
    ...instantColumnsOf(source).map((column) =>
      instantAs(alias ? `${alias}.${column}` : column, column)
    )
  ].join(', ');

/**
 * The write half: a `timestamp` column set to the instant bound as `instantParam(at)`, or to now
 * when that is null. `FROM_UNIXTIME` turns the epoch into the session's wall time and the column
 * turns it back by the same zone, so the stored instant is exact whatever either zone is. A JS
 * `Date` bound instead is formatted by mysql2 in the process's zone and read by MariaDB in the
 * session's: off by their difference (MICA-519).
 */
export const INSTANT_OR_NOW = 'COALESCE(FROM_UNIXTIME(? / 1000), CURRENT_TIMESTAMP)';

/** The bind for `INSTANT_OR_NOW`: epoch milliseconds, or null for now. */
export const instantParam = (at: Date | null): number | null => (at === null ? null : at.getTime());
