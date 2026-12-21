// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { Database, type TransactionQuery } from '../Database';
import * as PlayerDirectory from '../PlayerDirectory';
import { readCitizenIdByNumber, readPhoneIdByNumber } from '../phoneNumbers';
import { phoneForCitizen } from '../deviceIdentity';
import { cutText } from './cutText';
import { loadedKeyIds } from '../contentCipher';
import {
  LEDGER_TABLE,
  bodyKeyedTables,
  isBodyKeyed,
  keyForms,
  keyedKid,
  orphanedKeyIds,
  rekeyEntry
} from './ledgerKeys';
import { SKIP, type ImportSource } from './report';
import { NO_REASON, reasonOf, traceOf } from '../sqlErrors';

/**
 * What every source importer shares (MICA-233): the ledger, identity, and the writers.
 *
 * **Every identifier in this directory is a literal.** Source table names come from a fixed
 * list per importer and micaOS's own tables are spelled out; nothing a source row contains is
 * ever interpolated into SQL, only bound as a value (§2.9). The rows being read are the
 * previous phone's, which is to say another resource's — this is the one sanctioned exception
 * to "never read another resource's tables", and it runs once, from the console.
 */

export { LEDGER_TABLE } from './ledgerKeys';

/**
 * Rows per write transaction. Each row is three or four statements, so a chunk is a few hundred
 * statements — far inside `Database`'s 60-second timeout even on a slow disk, and a hundred
 * times fewer round trips than one transaction per row.
 */
const CHUNK = 100;

const LEDGER_INSERT = `INSERT INTO \`${LEDGER_TABLE}\`
  (\`citizenid\`, \`source\`, \`source_table\`, \`source_key\`, \`target_table\`, \`target_id\`)`;

/** What becomes of a queued row: its new id, or null and the reason it was not written. */
type Settle = (id: number | null, reason?: string) => void;

interface Pending {
  sourceTable: string;
  key: string;
  targetTable: string;
  citizenid: string;
  statements: TransactionQuery[];
  settle: Settle;
}

const slot = (sourceTable: string, key: string): string => `${sourceTable}\u0000${key}`;

/**
 * Which source rows have become which micaOS rows, and the queue that writes them.
 *
 * Loaded per source table once, then kept in memory — so the second apply finds everything and
 * writes nothing, and a dry run that meets the same key twice (qb-phone stores every message on
 * both participants' rows) counts it once. A key seen in the database is `already imported`;
 * one first seen during this run is a duplicate inside the source.
 *
 * **A new row and its ledger row always commit together.** `write` queues the row; `flush`
 * sends up to `CHUNK` of them in one `Database.transaction`, each as its own `INSERT`, then
 * `SET @mica_import_id = LAST_INSERT_ID()`, then anything that must land with it (a new
 * thread's participants, which name `@mica_import_id`), then the ledger `INSERT` taking its
 * `target_id` from the same variable. The transaction is a batch and returns no ids, so they
 * are read back from the ledger afterwards. `LAST_INSERT_ID()` and the variable are per
 * connection, and oxmysql runs a transaction on one connection.
 *
 * Either a row and its ledger row both exist or neither does, so nothing is ever left that a
 * re-run would write twice. A failed chunk is retried row by row, so one bad row costs only
 * itself; a timed-out chunk is not retried, because `Database` cannot cancel the statement and
 * it may still commit — it is reported, and the ledger's unique key is what stops a re-run and
 * a late commit from both landing.
 */
export class Ledger {
  private readonly loaded = new Map<string, Map<string, number>>();
  /** Each loaded entry's own row id, by stored key: what a re-key compares and sets by. */
  private readonly entryIds = new Map<string, Map<string, number>>();
  /** Entries met in an older form this run (MICA-340), so each is re-keyed or counted once. */
  private readonly adopted = new Set<string>();
  private readonly rekeys = new Map<string, number>();
  private readonly thisRun = new Set<string>();
  private readonly pending = new Set<string>();
  private queue: Pending[] = [];
  /** Stand-ins for ids a dry run would have created, so a lookup still succeeds. */
  private placeholder = -1;

  constructor(
    readonly source: ImportSource,
    readonly apply: boolean
  ) {}

  private async table(sourceTable: string): Promise<Map<string, number>> {
    let rows = this.loaded.get(sourceTable);
    if (rows) return rows;
    rows = new Map();
    const ids = new Map<string, number>();
    const found = await Database.query<{ source_key: string; target_id: number; id: number }[]>(
      `SELECT \`source_key\`, \`target_id\`, \`id\` FROM \`${LEDGER_TABLE}\`
       WHERE \`source\` = ? AND \`source_table\` = ?`,
      [this.source, sourceTable]
    );
    for (const row of found ?? []) {
      rows.set(String(row.source_key), Number(row.target_id));
      ids.set(String(row.source_key), Number(row.id));
    }
    this.loaded.set(sourceTable, rows);
    this.entryIds.set(sourceTable, ids);
    return rows;
  }

  /**
   * Why an `--apply` must not start, or null (MICA-340): entries of a body-keyed table stored
   * under a key the keyring no longer holds. Nothing can match them, so this run would write
   * their messages a second time. A dry run carries the same text as a warning.
   */
  async refusal(): Promise<string | null> {
    const found: string[] = [];
    const kids = new Set<string>();
    for (const sourceTable of bodyKeyedTables(this.source)) {
      for (const [kid, count] of orphanedKeyIds((await this.table(sourceTable)).keys())) {
        found.push(`${count} in ${sourceTable} under '${kid}'`);
        kids.add(kid);
      }
    }
    if (found.length === 0) return null;
    const named = [...kids].toSorted().join("', '");
    const why =
      `import ledger entries are keyed with a content key that is not loaded (${found.join('; ')}). ` +
      'This run could not recognise those messages and would import them a second time.';
    return loadedKeyIds().length === 0
      ? `no usable content key is loaded, and ${why} Fix mica_content_key_file (the boot log's ` +
          `'content encryption' line says what is wrong) so it holds '${named}', restart, and run ` +
          'micaimport again.'
      : `the key file does not hold '${named}', and ${why} Put that key back in the key file ` +
          '(mica_content_key_file), restart, and run micaimport again.';
  }

  /** How many entries of a source table this run re-keyed (or would, on a dry run). */
  rekeyedIn(sourceTable: string): number {
    return this.rekeys.get(sourceTable) ?? 0;
  }

  private mark(sourceTable: string, key: string, id: number): number {
    this.loaded.get(sourceTable)?.set(key, id);
    this.thisRun.add(slot(sourceTable, key));
    return id;
  }

  /**
   * The stored form an entry for `rawKey` is written as, and every form it may already be
   * stored in (MICA-340, `keyForms`). `store` is also the key's identity in this run's sets.
   */
  private keys(sourceTable: string, rawKey: string): { store: string; forms: string[] } {
    return keyForms(this.source, sourceTable, rawKey);
  }

  /**
   * The form an entry for this key already has in the ledger, if any — after bringing it to
   * `store` when it was found in another one.
   */
  private async found(
    sourceTable: string,
    store: string,
    forms: readonly string[]
  ): Promise<string | null> {
    const rows = await this.table(sourceTable);
    const form = forms.find((candidate) => rows.has(candidate)) ?? null;
    return form === null ? null : await this.adopt(sourceTable, form, store);
  }

  /**
   * Re-key an entry met in an older form — raw, SHA-1, or keyed under an older key — to the
   * active key's form (MICA-340). Only this run can: it holds the raw key, which the ledger
   * keeps only as a digest that cannot be undone. On a dry run it is counted, not written.
   *
   * A compare-and-set by the entry's id (`rekeyEntry`), so the raw key is never a parameter. A
   * miss leaves the entry as it was, still matching in its old form; nothing here fails a row.
   */
  private async adopt(sourceTable: string, form: string, store: string): Promise<string> {
    if (form === store || keyedKid(store) === null) return form;
    const once = slot(sourceTable, form);
    if (this.adopted.has(once)) return form;
    this.adopted.add(once);
    const count = (): void => {
      this.rekeys.set(sourceTable, this.rekeyedIn(sourceTable) + 1);
    };
    if (!this.apply) {
      count();
      return form;
    }
    const rows = this.loaded.get(sourceTable);
    const ids = this.entryIds.get(sourceTable);
    const id = ids?.get(form);
    const target = rows?.get(form);
    if (!rows || !ids || id === undefined || target === undefined) return form;
    const outcome = await rekeyEntry(id, form, store);
    if (outcome !== 'rekeyed') {
      if (outcome !== 'raced') {
        console.error(
          `[micaimport] could not re-key import ledger entry ${id} (${outcome}); ` +
            'it still matches in its old form.'
        );
      }
      return form;
    }
    rows.delete(form);
    rows.set(store, target);
    ids.delete(form);
    ids.set(store, id);
    count();
    return store;
  }

  /** The micaOS id a source key became, or null. Writes a queued key first, if it is queued. */
  async lookup(sourceTable: string, rawKey: string): Promise<number | null> {
    const { store, forms } = this.keys(sourceTable, rawKey);
    if (this.pending.has(slot(sourceTable, store))) await this.flush();
    const form = await this.found(sourceTable, store, forms);
    return form === null ? null : ((await this.table(sourceTable)).get(form) ?? null);
  }

  /** Null when the key is new; otherwise the skip reason that fits. */
  async seen(sourceTable: string, rawKey: string): Promise<string | null> {
    const { store, forms } = this.keys(sourceTable, rawKey);
    if (this.pending.has(slot(sourceTable, store))) return SKIP.duplicateInSource;
    const form = await this.found(sourceTable, store, forms);
    if (form === null) return null;
    return this.thisRun.has(slot(sourceTable, form))
      ? SKIP.duplicateInSource
      : SKIP.alreadyImported;
  }

  /**
   * Queue a new micaOS row and its ledger row. `build` returns the target's `INSERT` first, then
   * anything that lands with it; it runs on apply only (it resolves phones, which may create
   * one). `settle` is told the outcome — at once on a dry run, with a placeholder id, and when
   * the chunk commits on an apply.
   */
  async write(
    sourceTable: string,
    rawKey: string,
    targetTable: string,
    citizenid: string,
    build: () => Promise<TransactionQuery[]>,
    settle: Settle
  ): Promise<void> {
    const key = this.keys(sourceTable, rawKey).store;
    await this.table(sourceTable);
    if (!this.apply) {
      settle(this.mark(sourceTable, key, this.placeholder--));
      return;
    }
    this.queue.push({
      sourceTable,
      key,
      targetTable,
      citizenid,
      statements: await build(),
      settle
    });
    this.pending.add(slot(sourceTable, key));
    if (this.queue.length >= CHUNK) await this.flush();
  }

  /** Write everything queued. Every importer calls this before it reports a table. */
  async flush(): Promise<void> {
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0, CHUNK);
      const outcome = await this.run(batch);
      if (outcome === 'ok') {
        await this.settleAll(batch);
      } else if (outcome === 'timeout' || batch.length === 1) {
        const reason = outcome === 'timeout' ? SKIP.writeTimedOut : SKIP.writeFailed;
        for (const row of batch) this.fail(row, reason);
      } else {
        for (const row of batch) {
          const alone = await this.run([row]);
          if (alone === 'ok') await this.settleAll([row]);
          else this.fail(row, alone === 'timeout' ? SKIP.writeTimedOut : SKIP.writeFailed);
        }
      }
    }
  }

  private async run(batch: readonly Pending[]): Promise<'ok' | 'failed' | 'timeout'> {
    const statements: TransactionQuery[] = [];
    for (const row of batch) {
      const [insert, ...rest] = row.statements;
      statements.push(insert, { query: 'SET @mica_import_id = LAST_INSERT_ID()' }, ...rest, {
        query: `${LEDGER_INSERT} VALUES (?, ?, ?, ?, ?, @mica_import_id)`,
        params: [row.citizenid, this.source, row.sourceTable, row.key, row.targetTable]
      });
    }
    try {
      return (await Database.transaction(statements)) ? 'ok' : 'failed';
    } catch (error) {
      const message = reasonOf(error, NO_REASON);
      console.error(`[micaimport] a write of ${batch.length} row(s) failed: ${message}`);
      return /did not answer within/.test(message) ? 'timeout' : 'failed';
    }
  }

  private fail(row: Pending, reason: string): void {
    this.pending.delete(slot(row.sourceTable, row.key));
    row.settle(null, reason);
  }

  /** Read the committed ids back from the ledger, one query per source table in the chunk. */
  private async settleAll(batch: readonly Pending[]): Promise<void> {
    const byTable = new Map<string, Pending[]>();
    for (const row of batch) {
      const list = byTable.get(row.sourceTable) ?? [];
      list.push(row);
      byTable.set(row.sourceTable, list);
    }
    for (const [sourceTable, rows] of byTable) {
      const found = await Database.query<{ source_key: string; target_id: number }[]>(
        `SELECT \`source_key\`, \`target_id\` FROM \`${LEDGER_TABLE}\`
         WHERE \`source\` = ? AND \`source_table\` = ?
           AND \`source_key\` IN (${rows.map(() => '?').join(', ')})`,
        [this.source, sourceTable, ...rows.map((r) => r.key)]
      );
      const ids = new Map((found ?? []).map((r) => [String(r.source_key), Number(r.target_id)]));
      for (const row of rows) {
        this.pending.delete(slot(sourceTable, row.key));
        const id = ids.get(row.key);
        if (id) row.settle(this.mark(sourceTable, row.key, id));
        else row.settle(null, SKIP.writeFailed);
      }
    }
  }

  /**
   * Record that a source row became an **existing** micaOS row — a thread the two phones
   * already share, an account the character already holds. One statement, so nothing to pair.
   *
   * Never aborts the run: a duplicate key means the same source row is already linked (another
   * run got there, or this key repeats in the source), and its id is used; anything else is
   * logged and answers null for the caller to count. On a dry run nothing is written and the id
   * is a placeholder.
   */
  async record(
    sourceTable: string,
    rawKey: string,
    targetTable: string,
    targetId: number | null,
    citizenid: string
  ): Promise<number | null> {
    const key = this.keys(sourceTable, rawKey).store;
    await this.table(sourceTable);
    if (!this.apply || targetId === null) return this.mark(sourceTable, key, this.placeholder--);
    try {
      await Database.insert(`${LEDGER_INSERT} VALUES (?, ?, ?, ?, ?, ?)`, [
        citizenid,
        this.source,
        sourceTable,
        key,
        targetTable,
        targetId
      ]);
      return this.mark(sourceTable, key, targetId);
    } catch (error) {
      const existing = await Database.scalar<number | null>(
        `SELECT \`target_id\` FROM \`${LEDGER_TABLE}\`
         WHERE \`source\` = ? AND \`source_table\` = ? AND \`source_key\` = ? LIMIT 1`,
        [this.source, sourceTable, key]
      ).catch(() => null);
      if (existing) return this.mark(sourceTable, key, Number(existing));
      // A body-keyed table's raw key is the body: name the entry by its stored form instead.
      const named = isBodyKeyed(this.source, sourceTable) ? key : rawKey;
      console.error(
        `[micaimport] could not record ${sourceTable} ${named} in the ledger:`,
        traceOf(error)
      );
      return null;
    }
  }
}

/** Whether a table exists in the database oxmysql is connected to. */
export const tablePresent = async (table: string): Promise<boolean> => {
  const found = await Database.scalar<number | null>(
    `SELECT 1 FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? LIMIT 1`,
    [table]
  );
  return Boolean(found);
};

/** Which phone a row lands on, or that the number it came from is now someone else's. */
export type PhoneAnswer = { kind: 'ok'; deviceId: string | null } | { kind: 'reassigned' };

/**
 * Who a source row belongs to, and which of their phones it lands on.
 *
 * **The source's own ownership is the truth for its rows.** An identifier column (qb-phone's
 * `citizenid`, NPWD's `identifier`) is resolved through `PlayerDirectory` and nothing else: if
 * it names nobody, the row has no owner — it is not re-guessed from a phone number. Where the
 * source keys rows by number (lb-phone), its own number → identifier map (`sourceOwners`)
 * answers first, because those numbers are lb-phone's and may since have been handed to
 * somebody else in micaOS or the framework. Only a number the source itself cannot place falls
 * back to `PlayerDirectory` and then `mica_phone_numbers`.
 */
export class Resolver {
  private readonly byCitizen = new Map<string, Promise<string | null>>();
  private readonly byNumber = new Map<string, Promise<string | null>>();
  private readonly phones = new Map<string, Promise<PhoneAnswer>>();

  constructor(
    private readonly sourceOwners: (number: string) => Promise<string[]> = async () => []
  ) {}

  citizen(identifier: unknown): Promise<string | null> {
    const id = typeof identifier === 'string' ? identifier.trim() : '';
    if (!id) return Promise.resolve(null);
    let pending = this.byCitizen.get(id);
    if (!pending) {
      pending = PlayerDirectory.resolve(id).then((entry) => entry?.citizenid ?? null);
      this.byCitizen.set(id, pending);
    }
    return pending;
  }

  number(raw: unknown): Promise<string | null> {
    const number = typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';
    if (!number) return Promise.resolve(null);
    let pending = this.byNumber.get(number);
    if (!pending) {
      pending = this.resolveNumber(number);
      this.byNumber.set(number, pending);
    }
    return pending;
  }

  private async resolveNumber(number: string): Promise<string | null> {
    for (const identifier of await this.sourceOwners(number)) {
      const citizenid = await this.citizen(identifier);
      if (citizenid) return citizenid;
    }
    const entry = await PlayerDirectory.resolveByPhone(number);
    if (entry) return entry.citizenid;
    const holder = await readCitizenIdByNumber(number);
    return holder ? await this.citizen(holder) : null;
  }

  /** A row's owner: its identifier when the source has one, else its number. */
  async owner(ref: { citizenid?: string | null; number?: string | null }): Promise<string | null> {
    if (ref.citizenid) return await this.citizen(ref.citizenid);
    return ref.number ? await this.number(ref.number) : null;
  }

  /**
   * The phone a row lands on (MICA-282), always derived from the resolved citizen.
   *
   * When the row came with a number and micaOS has a phone on that number, that phone is used
   * only if it is the citizen's; anyone else's, and the answer is `reassigned` and the row is
   * skipped rather than written onto somebody else's phone. Otherwise it is the citizen's own
   * phone — `phoneForCitizen`, their one phone (MICA-438), on apply only, since it creates the
   * phone for a citizen who has none and a dry run must not write (`deviceId` is null then).
   */
  phone(
    citizenid: string,
    number: string | null | undefined,
    apply: boolean
  ): Promise<PhoneAnswer> {
    const key = `${citizenid}\u0000${number ?? ''}\u0000${apply ? 1 : 0}`;
    let pending = this.phones.get(key);
    if (!pending) {
      pending = (async (): Promise<PhoneAnswer> => {
        if (number) {
          const onNumber = await readPhoneIdByNumber(number);
          if (onNumber) {
            const holder = await readCitizenIdByNumber(number);
            if (holder && holder !== citizenid) return { kind: 'reassigned' };
            return { kind: 'ok', deviceId: onNumber };
          }
        }
        return { kind: 'ok', deviceId: apply ? await phoneForCitizen(citizenid) : null };
      })();
      this.phones.set(key, pending);
    }
    return pending;
  }
}

/**
 * A source timestamp as a Date, or null to let the column default to now. A string of nine or
 * more digits is an epoch, the way a number is (a qb-phone history day's `date` can be one):
 * `new Date('1792888200000')` is invalid, and a shorter run of digits such as `'2026'` still
 * parses as the date it reads as.
 */
export const toDate = (value: unknown): Date | null => {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === 'string' && /^\s*\d{9,}\s*$/.test(value)) return toDate(Number(value));
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Seconds or milliseconds: nothing written after 2001 is below 1e12 in milliseconds. Past
    // what a Date holds (8.64e15 ms) it is an Invalid Date: null, as an unparseable string is,
    // never a NaN bound into `FROM_UNIXTIME`.
    const at = new Date(value < 1e12 ? value * 1000 : value);
    return Number.isNaN(at.getTime()) ? null : at;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
};

/**
 * A time the source wrote as a wall clock with no zone (qb-phone's `DD-MM-YYYY` and `HH:MM`
 * message stamps), kept as one: `YYYY-MM-DD HH:MM:SS`, bound as a string, so MariaDB reads it in
 * the session's zone. That is where it landed before MICA-519, when mysql2 formatted the `Date`
 * built from it in the process's zone: which zone a qb fork stamped in is unknowable, so the
 * landing is kept rather than moved by the gap between the two.
 */
export interface WallTime {
  wall: string;
}

const two = (n: number): string => String(n).padStart(2, '0');

/** `date`'s fields in the process's zone, as mysql2 formatted a bound `Date`. */
export const wallTimeOf = (date: Date): WallTime => ({
  wall:
    `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ` +
    `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`
});

export const text = (value: unknown): string =>
  typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';

/** Split a single display string into a contact's first and last name. */
export const splitName = (display: string): { firstname: string; lastname: string | null } => {
  const trimmed = display.trim();
  const space = trimmed.indexOf(' ');
  if (space < 0) return { firstname: cutText(trimmed, 50), lastname: null };
  return {
    firstname: cutText(trimmed.slice(0, space), 50),
    lastname: cutText(trimmed.slice(space + 1).trim(), 50) || null
  };
};

export interface ImportContext {
  source: ImportSource;
  apply: boolean;
  ledger: Ledger;
  resolver: Resolver;
}
