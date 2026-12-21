// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

/**
 * `micaimport` (MICA-233) against an in-memory stand-in for the database.
 *
 * The stand-in answers the importer's own statements by shape — the source tables it is
 * seeded with, the ledger, and the micaOS tables written to — so these cases can assert what a
 * dry run would write, what an apply did write, and that a second apply writes nothing. No SQL
 * is executed: whether the statements are valid MariaDB is the schema harness's question
 * (`scripts/test-schema.js`), not this suite's.
 */

type Row = Record<string, any>;

const db = vi.hoisted(() => ({
  source: new Map<string, Row[]>(),
  /**
   * A source column's `DATA_TYPE`, by `table.column`, as `information_schema.COLUMNS` answers
   * it. A column not here reads as untyped: raw, as before MICA-519.
   */
  sourceTypes: new Map<string, string>(),
  ledger: [] as Row[],
  contacts: [] as Row[],
  media: [] as Row[],
  conversations: [] as Row[],
  participants: [] as Row[],
  messages: [] as Row[],
  accounts: [] as Row[],
  blabs: [] as Row[],
  inserts: 0,
  nextId: 1000,
  /** The connection's `LAST_INSERT_ID()` and `@mica_import_id`, as oxmysql would keep them. */
  lastId: 0,
  importId: 0,
  /** A case sets this to make one statement fail inside a transaction. */
  failWhen: null as null | ((sql: string, params: any[]) => boolean),
  /** Throws a transaction as the timeout in `Database` does, for the next N calls. */
  timeouts: 0,
  /** Runs once after the next ledger insert, which lets a case fake a concurrent writer. */
  afterLedgerInsert: null as null | (() => void),
  /** Every ledger re-key's parameters, as sent (MICA-340). */
  ledgerUpdates: [] as any[][],
  pageReads: 0
}));

/** Key order as MariaDB compares row constructors: element by element, numbers as numbers. */
const compareTuples = vi.hoisted(() => (a: unknown[], b: unknown[]): number => {
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (x === null || x === undefined) return -1;
    if (y === null || y === undefined) return 1;
    if (typeof x === 'number' && typeof y === 'number') return x < y ? -1 : 1;
    return String(x) < String(y) ? -1 : 1;
  }
  return 0;
});

const flat = (sql: string): string => sql.replace(/\s+/g, ' ').trim();

const dbMock = vi.hoisted(() => {
  const answer = (rawSql: string, rawParams: any[]): { rows?: any; scalar?: any; id?: number } => {
    const sql = rawSql.replace(/\s+/g, ' ').trim();
    const result = answerInner(sql, rawParams);
    if (result.id) db.lastId = result.id;
    return result;
  };

  const answerInner = (
    sql: string,
    rawParams: any[]
  ): { rows?: any; scalar?: any; id?: number } => {
    let params = rawParams;
    if (sql === 'SET @mica_import_id = LAST_INSERT_ID()') {
      db.importId = db.lastId;
      return {};
    }
    if (sql.includes('@mica_import_id')) {
      params = sql.includes('VALUES (@mica_import_id')
        ? [db.importId, ...rawParams]
        : [...rawParams, db.importId];
    }

    // `micacrypt`'s ledger walk (MICA-340): whether the ledger exists, then a page of it.
    if (sql.startsWith('SELECT COUNT(*) AS `n` FROM information_schema.TABLES')) {
      return { rows: [{ n: params[0] === 'mica_import_ledger' ? 1 : 0 }] };
    }
    if (sql.startsWith('SELECT `id`, `source_key` FROM `mica_import_ledger` WHERE `id` > ?')) {
      const [after, source, sourceTable, limit] = params;
      return {
        rows: db.ledger
          .filter((r) => r.id > after && r.source === source && r.source_table === sourceTable)
          .toSorted((x, y) => x.id - y.id)
          .slice(0, limit)
      };
    }
    // A compare-and-set on the stored key's SHA-256, as MariaDB's `SHA2(source_key, 256)`.
    if (sql.startsWith('UPDATE `mica_import_ledger` SET `source_key` = ?')) {
      const [next, id, was] = params;
      db.ledgerUpdates.push(params);
      const row = db.ledger.find(
        (r) => r.id === id && createHash('sha256').update(r.source_key).digest('hex') === was
      );
      if (!row) return { scalar: false };
      if (
        db.ledger.some(
          (r) =>
            r !== row &&
            r.source === row.source &&
            r.source_table === row.source_table &&
            r.source_key === next
        )
      ) {
        throw new Error("Duplicate entry for key 'source_row_unique'");
      }
      row.source_key = next;
      return { scalar: true };
    }

    if (sql.includes('information_schema.TABLES')) {
      return { scalar: db.source.has(params[0]) ? 1 : null };
    }
    if (sql.includes('FROM information_schema.COLUMNS')) {
      // `COLUMN_NAME IN (…)` matches as MariaDB's catalog does, case-blind, and answers the
      // column's own spelling.
      const [table, ...columns] = params;
      const asked = new Set(columns.map((c: string) => c.toLowerCase()));
      return {
        rows: [...db.sourceTypes].flatMap(([key, type]) => {
          const [t, name] = key.split('.');
          return t === table && asked.has(name.toLowerCase()) ? [{ name, type }] : [];
        })
      };
    }

    // The ledger.
    if (
      sql.startsWith('SELECT `source_key`, `target_id` FROM `mica_import_ledger`') ||
      sql.startsWith('SELECT `source_key`, `target_id`, `id` FROM `mica_import_ledger`')
    ) {
      return {
        rows: db.ledger.filter((r) => r.source === params[0] && r.source_table === params[1])
      };
    }
    if (sql.startsWith('SELECT `target_id` FROM `mica_import_ledger`')) {
      return {
        scalar:
          db.ledger.find(
            (r) =>
              r.source === params[0] && r.source_table === params[1] && r.source_key === params[2]
          )?.target_id ?? null
      };
    }
    if (sql.startsWith('INSERT INTO `mica_import_ledger`')) {
      const [citizenid, source, source_table, source_key, target_table, target_id] = params;
      if (
        db.ledger.some(
          (r) =>
            r.source === source && r.source_table === source_table && r.source_key === source_key
        )
      ) {
        throw new Error("Duplicate entry for key 'source_row_unique'");
      }
      db.ledger.push({
        id: db.nextId++,
        citizenid,
        source,
        source_table,
        source_key,
        target_table,
        target_id
      });
      if (db.afterLedgerInsert) {
        const hook = db.afterLedgerInsert;
        db.afterLedgerInsert = null;
        hook();
      }
      return { id: db.nextId++ };
    }

    // lb-phone's number → identifier lookups.
    const byNumber = /^SELECT `(\w+)` FROM `([a-z_]+)` WHERE `phone_number` = \?$/.exec(sql);
    if (byNumber && db.source.has(byNumber[2])) {
      return { rows: db.source.get(byNumber[2])!.filter((r) => r.phone_number === params[0]) };
    }

    // A source column read as its instant (MICA-519) comes back as epoch ms, the way
    // `UNIX_TIMESTAMP(col) * 1000` does; a fixture gives it as the wall time it would show.
    const instantCols = [
      ...sql.matchAll(/CAST\(UNIX_TIMESTAMP\(`(\w+)`\) \* 1000 AS SIGNED\)/g)
    ].map((m) => m[1]);
    const asRead = (rows: Row[]): Row[] =>
      instantCols.length === 0
        ? rows
        : rows.map((r) => {
            const out = { ...r };
            for (const c of instantCols) {
              out[c] = r[c] === null || r[c] === undefined ? null : new Date(r[c]).getTime();
            }
            return out;
          });

    // Key lookups for the chronological read: `WHERE \`id\` IN (…)`, answered in any order.
    const byIds = /^SELECT (.+?) FROM `([a-z_]+)` WHERE `(\w+)` IN \(/.exec(sql);
    if (byIds && db.source.has(byIds[2])) {
      const wanted = new Set(params.map(String));
      return {
        rows: asRead(
          db.source
            .get(byIds[2])!
            .filter((r) => wanted.has(String(r[byIds[3]])))
            .reverse()
        )
      };
    }

    // Paged source reads: keyset on the named key, or offset for a table with none.
    const paged =
      /^SELECT (.+?) FROM `([a-z_]+)`(?: WHERE (.+?) > (.+?))?(?: ORDER BY (.+?))? LIMIT (\d+)(?: OFFSET (\d+))?$/.exec(
        sql
      );
    if (paged && db.source.has(paged[2])) {
      db.pageReads++;
      const keys = paged[5] ? paged[5].split(', ').map((k) => k.replace(/`/g, '')) : null;
      let rows = [...db.source.get(paged[2])!];
      if (keys) {
        rows.sort((a, b) =>
          compareTuples(
            keys.map((k) => a[k]),
            keys.map((k) => b[k])
          )
        );
        if (paged[3])
          rows = rows.filter(
            (r) =>
              compareTuples(
                keys.map((k) => r[k]),
                params
              ) > 0
          );
      }
      const offset = Number(paged[7] ?? 0);
      return { rows: asRead(rows.slice(offset, offset + Number(paged[6]))) };
    }

    // Contacts. Numbers compare as `utf8mb4_unicode_ci` compares them, near enough: case
    // folded, trailing spaces ignored. `device_phone_unique` (MICA-335) refuses a second live
    // row with one number on one device, whoever it names.
    const liveContact = (c: Row) => (c.status ?? 'active') === 'active';
    // The number's blind index (MICA-432): what the importer writes beside a number with no key,
    // and what a fixture row written before it stands for.
    const indexOfContact = (c: Row) =>
      c.phone_index ?? `plain:${String(c.phone).toLowerCase().trimEnd()}`;
    if (sql.startsWith('SELECT 1 FROM `mica_contacts` WHERE `device_id` = ?')) {
      const [device, ...candidates] = params;
      return {
        scalar: db.contacts.some(
          (c) => liveContact(c) && c.device_id === device && candidates.includes(indexOfContact(c))
        )
          ? 1
          : null
      };
    }
    if (sql.startsWith('SELECT `citizenid`, `device_id`, `phone` FROM `mica_contacts`')) {
      return {
        rows: db.contacts.filter((c) => liveContact(c) && c.citizenid === params[0])
      };
    }
    if (sql.startsWith('INSERT INTO `mica_contacts`')) {
      const [citizenid, device_id, firstname, lastname, phone, phone_index, favorite] = params;
      if (
        device_id !== null &&
        db.contacts.some(
          (c) => liveContact(c) && c.device_id === device_id && indexOfContact(c) === phone_index
        )
      ) {
        throw new Error(
          `Duplicate entry '${device_id}-${phone}' for key 'mica_contacts.device_phone_unique'`
        );
      }
      const id = db.nextId++;
      db.contacts.push({
        id,
        citizenid,
        device_id,
        firstname,
        lastname,
        phone,
        phone_index,
        favorite
      });
      return { id };
    }

    // Media.
    if (sql.startsWith('SELECT 1 FROM `mica_media`')) {
      return {
        scalar: db.media.some((m) => m.citizenid === params[0] && m.url === params[1]) ? 1 : null
      };
    }
    // The library's size, as two sums since MICA-358: recorded sizes, then measured ones.
    if (sql.startsWith('SELECT (SELECT COALESCE(SUM(`stored_bytes`)')) {
      return {
        // The owner is the last value: any hosted-URL patterns come before it (MICA-293).
        scalar: db.media
          .filter((m) => m.citizenid === params.at(-1))
          .reduce((sum, m) => sum + (m.data?.length ?? 0), 0)
      };
    }
    if (sql.startsWith('INSERT INTO `mica_media`')) {
      const [citizenid, device_id, kind, data, url, stored_bytes, created_at] = params;
      const id = db.nextId++;
      db.media.push({ id, citizenid, device_id, kind, data, url, stored_bytes, created_at });
      return { id };
    }

    // Conversations.
    if (sql.startsWith('SELECT c.`id` FROM `mica_messages_conversations`')) {
      const [a, b] = params;
      const live = (id: number, phone: string) =>
        db.participants.some((p) => p.conversation_id === id && p.device_id === phone);
      const found = db.conversations.find((c) => !c.is_group && live(c.id, a) && live(c.id, b));
      return { rows: found ? [{ id: found.id }] : [] };
    }
    if (sql.startsWith('INSERT INTO `mica_messages_conversations`')) {
      const [citizenid, is_group, name, _sealKey, participant_a, participant_b] = params;
      const id = db.nextId++;
      db.conversations.push({ id, citizenid, is_group, name, participant_a, participant_b });
      return { id };
    }
    if (sql.startsWith('INSERT INTO `mica_messages_participants`')) {
      const [conversation_id, citizenid, device_id, role] = params;
      if (
        db.participants.some(
          (p) => p.conversation_id === conversation_id && p.device_id === device_id
        )
      ) {
        throw new Error("Duplicate entry for key 'conversation_live_device'");
      }
      const id = db.nextId++;
      db.participants.push({ id, conversation_id, citizenid, device_id, role });
      return { id };
    }
    if (sql.startsWith('INSERT INTO `mica_messages`')) {
      // Each time is bound twice since MICA-519: an instant in ms, or a wall-time string.
      const [conversation_id, citizenid, message, createdMs, createdWall, updatedMs, updatedWall] =
        params;
      const created_at = createdMs ?? createdWall;
      const updated_at = updatedMs ?? updatedWall;
      const id = db.nextId++;
      db.messages.push({ id, conversation_id, citizenid, message, created_at, updated_at });
      return { id };
    }

    // Blabber accounts and posts.
    if (sql.startsWith('SELECT `id` FROM `mica_accounts` WHERE `app` = ? AND `handle` = ?')) {
      const found = db.accounts.find(
        (a) => a.app === params[0] && a.handle === params[1] && a.citizenid === params[2]
      );
      return { rows: found ? { id: found.id } : null };
    }
    if (sql.startsWith('SELECT 1 FROM `mica_accounts` WHERE `app` = ? AND `handle` = ?')) {
      return {
        scalar: db.accounts.some((a) => a.app === params[0] && a.handle === params[1]) ? 1 : null
      };
    }
    if (sql.startsWith('SELECT 1 FROM `mica_blabber`')) {
      return {
        scalar: db.blabs.some((b) => b.account_id === params[0] && b.mouth_of === params[1])
          ? 1
          : null
      };
    }
    const counted = /^SELECT COUNT\(\*\) FROM `([a-z_]+)`$/.exec(sql);
    if (counted && db.source.has(counted[1])) {
      return { scalar: db.source.get(counted[1])!.length };
    }
    if (sql.startsWith('SELECT COUNT(*) FROM `mica_accounts`')) {
      return {
        scalar: db.accounts.filter((a) => a.citizenid === params[0] && a.app === params[1]).length
      };
    }
    if (sql.startsWith('SELECT `id` FROM `mica_accounts` WHERE `citizenid` = ?')) {
      const found = db.accounts.find((a) => a.citizenid === params[0] && a.app === params[1]);
      return { rows: found ? { id: found.id } : null };
    }
    if (sql.startsWith('INSERT INTO `mica_accounts`')) {
      const [citizenid, app, handle, display_name] = params;
      if (db.accounts.some((a) => a.app === app && a.handle === handle)) {
        throw new Error("Duplicate entry for key 'app_handle'");
      }
      const id = db.nextId++;
      db.accounts.push({ id, citizenid, app, handle, display_name });
      return { id };
    }
    if (sql.startsWith('SELECT `citizenid` FROM `mica_accounts`')) {
      return { scalar: db.accounts.find((a) => a.id === params[0])?.citizenid ?? null };
    }
    if (sql.startsWith('SELECT `root_id` FROM `mica_blabber`')) {
      return { scalar: db.blabs.find((b) => b.id === params[0])?.root_id ?? null };
    }
    if (sql.startsWith('INSERT INTO `mica_blabber`')) {
      const [citizenid, account_id, body, reply_to, root_id, mouth_of, created_at, updated_at] =
        params;
      if (
        mouth_of !== null &&
        db.blabs.some((b) => b.account_id === account_id && b.mouth_of === mouth_of)
      ) {
        throw new Error('Duplicate entry for mouth');
      }
      const id = db.nextId++;
      db.blabs.push({
        id,
        citizenid,
        account_id,
        body,
        reply_to,
        root_id,
        mouth_of,
        created_at,
        updated_at
      });
      return { id };
    }

    // MICA-165: the content cipher records that this database holds ciphertext.
    if (sql.startsWith('INSERT INTO `mica_schema_migrations`')) return {};

    throw new Error(`import.test: no stand-in answer for: ${sql}`);
  };

  return {
    query: vi.fn(async (sql: string, params: any[] = []) => answer(sql, params).rows ?? []),
    single: vi.fn(async (sql: string, params: any[] = []) => answer(sql, params).rows ?? null),
    scalar: vi.fn(async (sql: string, params: any[] = []) => answer(sql, params).scalar ?? null),
    insert: vi.fn(async (sql: string, params: any[] = []) => {
      db.inserts++;
      return answer(sql, params).id ?? 0;
    }),
    update: vi.fn(async (sql: string, params: any[] = []) =>
      sql.includes('`mica_import_ledger`') ? answer(sql, params).scalar === true : true
    ),
    /**
     * oxmysql's `transaction_async` as `Database.transaction` sees it: every statement or none,
     * and `false` rather than a throw when one fails.
     */
    transaction: vi.fn(async (queries: { query: string; params?: any[] }[]) => {
      if (db.timeouts > 0) {
        db.timeouts--;
        throw new Error('[Database] transaction did not answer within 60000ms; abandoning it.');
      }
      const tables = [
        'ledger',
        'contacts',
        'media',
        'conversations',
        'participants',
        'messages',
        'accounts',
        'blabs'
      ] as const;
      const snapshot = tables.map((t) => [...(db as any)[t]]);
      try {
        for (const { query, params = [] } of queries) {
          const sql = query.replace(/\s+/g, ' ').trim();
          if (db.failWhen?.(sql, params)) throw new Error('forced failure');
          if (sql.startsWith('INSERT')) db.inserts++;
          answer(query, params);
        }
        return true;
      } catch {
        tables.forEach((t, i) => {
          (db as any)[t].length = 0;
          (db as any)[t].push(...snapshot[i]);
        });
        return false;
      }
    })
  };
});
vi.mock('../lib/Database', () => ({ Database: dbMock }));

/** Two characters, with the numbers micaOS knows them by. Nobody else exists. */
const directory = vi.hoisted(() => ({
  citizens: new Set(['CIT_A', 'CIT_B']),
  numbers: new Map<string, string>()
}));
vi.mock('../lib/PlayerDirectory', () => ({
  resolve: vi.fn(async (cid: string) =>
    directory.citizens.has(cid) ? { citizenid: cid, displayName: null, phone: null } : null
  ),
  resolveByPhone: vi.fn(async (phone: string) => {
    const cid = directory.numbers.get(phone);
    return cid ? { citizenid: cid, displayName: null, phone } : null;
  })
}));
/** micaOS's own number table: number → the phone it is on and who holds that phone. */
const micaNumbers = vi.hoisted(() => new Map<string, { deviceId: string; holder: string }>());
vi.mock('../lib/phoneNumbers', () => ({
  readCitizenIdByNumber: vi.fn(async (n: string) => micaNumbers.get(n)?.holder ?? null),
  readPhoneIdByNumber: vi.fn(async (n: string) => micaNumbers.get(n)?.deviceId ?? null)
}));
const phoneForCitizen = vi.hoisted(() => vi.fn(async (cid: string) => `phone-${cid}`));
vi.mock('../lib/deviceIdentity', () => ({ phoneForCitizen }));

import { formatReport, runImport, type ImportReport } from '../lib/import';
import { MESSAGE_BODY_MAX } from '@mica/shared/contracts/messages';
import {
  contentContext,
  encryptedColumn,
  blindIndexOf,
  openContent,
  registerBlindIndex,
  registerEncryptedColumn,
  resetContentCipherForTests,
  sealedKeyId,
  unregisterEncryptedColumnForTests
} from '../lib/contentCipher';
import { __resetLbPrefix } from '../lib/import/lbPhone';
import { formatLedgerKeys, keyForms, rekeyEntry, walkLedgerKeys } from '../lib/import/ledgerKeys';
import { duplicateEntry, oxmysqlRejection } from './oxmysqlRejection';
import { SKIP, threadTableUnusable } from '../lib/import/report';
import { __resetImportTargets, postsTarget, registerImportTarget } from '../lib/import/targets';
import { runImportCommand } from '../services/Import';
import { NOMINAL_HOSTED_BYTES } from '../lib/media/quota';
import { contactNumberKey } from '../lib/contactNumbers';
import { toDate } from '../lib/import/context';
// Blabber registers itself as where imported posts go; core never names it.
import '../services/Blabber';

/**
 * The contact number's seal and blind index, as `services/Contacts.ts` declares them (MICA-432).
 * That service reaches `Devices`, which this suite's resolvers stand in for, so the two entries
 * are registered here instead; the importer refuses to write a contact without them.
 */
if (!blindIndexOf('mica_contacts', 'phone')) {
  registerEncryptedColumn({
    table: 'mica_contacts',
    column: 'phone',
    scope: [],
    hasUpdatedAt: true,
    binding: 'device'
  });
  registerBlindIndex({
    table: 'mica_contacts',
    column: 'phone',
    index: 'phone_index',
    scope: ['device_id'],
    normalize: contactNumberKey
  });
}

const blabberTarget = postsTarget();

const table = (report: ImportReport, name: string) => {
  const found = report.tables.find((t) => t.table === name);
  if (!found) throw new Error(`no report line for ${name}`);
  return found;
};

const skipped = (report: ImportReport, name: string): Record<string, number> =>
  Object.fromEntries(table(report, name).skipped.map((s) => [s.reason, s.count]));

const qbHistory = (lines: [string, string, string, string][]): string => {
  const days = new Map<string, Row[]>();
  for (const [date, time, sender, message] of lines) {
    const list = days.get(date) ?? [];
    list.push({ message, time, sender, type: 'message', data: [] });
    days.set(date, list);
  }
  return JSON.stringify([...days.entries()].map(([date, messages]) => ({ date, messages })));
};

const AB_THREAD = qbHistory([
  ['24-9-2026', '21:04', 'CIT_A', 'You up?'],
  ['24-9-2026', '21:05', 'CIT_B', "Yeah, what's up"],
  ['25-9-2026', '09:12', 'CIT_A', 'Meet at Legion']
]);

/** Denal's qb-phone fixture, as rows (`scripts/fixtures/import/qb-phone.sql`). */
const seedQb = (): void => {
  db.source.set('player_contacts', [
    { id: 1, citizenid: 'CIT_A', name: 'Bob Test', number: '555-0002' },
    { id: 2, citizenid: 'CIT_A', name: 'Bob Test', number: '555-0002' },
    { id: 3, citizenid: 'CIT_A', name: 'Downtown Cab', number: '555-0199' },
    { id: 4, citizenid: 'CIT_B', name: 'Alice Test', number: '555-0001' },
    { id: 5, citizenid: 'GHOST_CID', name: 'Nobody', number: '555-0003' }
  ]);
  db.source.set('phone_messages', [
    { id: 1, citizenid: 'CIT_A', number: '555-0002', messages: AB_THREAD },
    { id: 2, citizenid: 'CIT_B', number: '555-0001', messages: AB_THREAD },
    {
      id: 3,
      citizenid: 'CIT_A',
      number: '555-0199',
      messages: qbHistory([['25-9-2026', '10:30', 'CIT_A', 'Pickup at Pillbox please']])
    },
    {
      id: 4,
      citizenid: 'GHOST_CID',
      number: '555-0001',
      messages: qbHistory([['25-9-2026', '11:00', 'GHOST_CID', 'hello?']])
    }
  ]);
  db.source.set('phone_gallery', [
    {
      citizenid: 'CIT_A',
      image: 'https://cdn.example.com/qb/sunset.png',
      date: '2026-09-20 18:00:00'
    },
    {
      citizenid: 'CIT_A',
      image: 'https://cdn.example.com/qb/sunset.png',
      date: '2026-09-20 18:00:00'
    },
    {
      citizenid: 'CIT_B',
      image: 'https://cdn.example.com/qb/garage.jpg',
      date: '2026-09-21 12:30:00'
    },
    {
      citizenid: 'GHOST_CID',
      image: 'https://cdn.example.com/qb/ghost.png',
      date: '2026-09-22 08:00:00'
    }
  ]);
  db.source.set('phone_tweets', [
    {
      id: 1,
      citizenid: 'CIT_A',
      firstName: 'Alice',
      lastName: 'Test',
      message: 'First day in Los Santos',
      date: '2026-09-20 10:00:00'
    },
    {
      id: 2,
      citizenid: 'CIT_B',
      firstName: 'Bob',
      lastName: 'Test',
      message: 'Anyone selling a Sultan?',
      date: '2026-09-21 11:00:00'
    },
    {
      id: 3,
      citizenid: 'GHOST_CID',
      firstName: 'No',
      lastName: 'Body',
      message: 'boo',
      date: '2026-09-22 12:00:00'
    }
  ]);
};

beforeEach(() => {
  vi.clearAllMocks();
  db.source.clear();
  db.sourceTypes.clear();
  for (const list of [
    db.ledger,
    db.contacts,
    db.media,
    db.conversations,
    db.participants,
    db.messages,
    db.accounts,
    db.blabs
  ]) {
    list.length = 0;
  }
  db.inserts = 0;
  db.failWhen = null;
  db.timeouts = 0;
  db.afterLedgerInsert = null;
  db.pageReads = 0;
  db.ledgerUpdates.length = 0;
  micaNumbers.clear();
  directory.citizens = new Set(['CIT_A', 'CIT_B']);
  (globalThis as any).GetConvar = (_name: string, fallback: string) => fallback;
  directory.numbers = new Map([
    ['555-0001', 'CIT_A'],
    ['555-0002', 'CIT_B']
  ]);
  __resetLbPrefix();
  (globalThis as any).GetConvarInt = (_name: string, fallback: number) => fallback;
  (globalThis as any).emitNet = vi.fn();
});

describe('micaimport qb-phone', () => {
  it('a dry run counts every row once, with a reason for each it would not write, and writes nothing', async () => {
    seedQb();
    const report = await runImport('qb-phone', { apply: false });

    expect(report).toMatchObject({ source: 'qb-phone', apply: false });
    expect(db.inserts).toBe(0);
    expect(phoneForCitizen).not.toHaveBeenCalled();

    expect(table(report, 'player_contacts')).toMatchObject({ present: true, read: 5, written: 3 });
    expect(skipped(report, 'player_contacts')).toEqual({
      [SKIP.duplicateInSource]: 1,
      [SKIP.unresolvedOwner]: 1
    });

    // Eight messages across four rows: the A↔B thread twice (each side's copy), one to a
    // number no character holds, one from a citizenid that names nobody.
    expect(table(report, 'phone_messages')).toMatchObject({ read: 8, written: 3 });
    expect(skipped(report, 'phone_messages')).toEqual({
      [SKIP.duplicateInSource]: 3,
      [SKIP.thinThread]: 2
    });

    expect(table(report, 'phone_gallery')).toMatchObject({ read: 4, written: 2 });
    expect(skipped(report, 'phone_gallery')).toEqual({
      [SKIP.duplicateInSource]: 1,
      [SKIP.unresolvedOwner]: 1
    });

    expect(table(report, 'phone_tweets')).toMatchObject({ read: 3, written: 2 });
    // The ghost's tweet: its author's owner is nobody, and the reason says so.
    expect(skipped(report, 'phone_tweets')).toEqual({ [SKIP.unresolvedOwner]: 1 });
  });

  it('an apply writes what the dry run said, onto the owners and their phones', async () => {
    seedQb();
    const dry = await runImport('qb-phone', { apply: false });
    const applied = await runImport('qb-phone', { apply: true });

    for (const line of dry.tables) {
      expect(table(applied, line.table).written, line.table).toBe(line.written);
    }

    expect(
      db.contacts.map((c) => [c.citizenid, c.device_id, c.firstname, c.lastname, c.phone])
    ).toEqual([
      ['CIT_A', 'phone-CIT_A', 'Bob', 'Test', '555-0002'],
      ['CIT_A', 'phone-CIT_A', 'Downtown', 'Cab', '555-0199'],
      ['CIT_B', 'phone-CIT_B', 'Alice', 'Test', '555-0001']
    ]);

    // One 1:1 thread between the two phones, both members, three messages in order.
    expect(db.conversations).toHaveLength(1);
    expect(db.conversations[0]).toMatchObject({
      is_group: 0,
      participant_a: 'phone-CIT_A',
      participant_b: 'phone-CIT_B'
    });
    expect(db.participants.map((p) => [p.citizenid, p.device_id])).toEqual([
      ['CIT_A', 'phone-CIT_A'],
      ['CIT_B', 'phone-CIT_B']
    ]);
    expect(db.messages.map((m) => [m.citizenid, m.message])).toEqual([
      ['CIT_A', 'You up?'],
      ['CIT_B', "Yeah, what's up"],
      ['CIT_A', 'Meet at Legion']
    ]);
    // qb-phone's own day and time, not the moment of the import: bound as the wall time it is,
    // which MariaDB reads in the session's zone, where it landed before MICA-519.
    expect(db.messages.map((m) => m.created_at)).toEqual([
      '2026-09-24 21:04:00',
      '2026-09-24 21:05:00',
      '2026-09-25 09:12:00'
    ]);

    expect(db.media.map((m) => [m.citizenid, m.kind, m.url, m.data])).toEqual([
      ['CIT_A', 'photo', 'https://cdn.example.com/qb/sunset.png', null],
      ['CIT_B', 'photo', 'https://cdn.example.com/qb/garage.jpg', null]
    ]);

    expect(db.accounts.map((a) => [a.citizenid, a.handle])).toEqual([
      ['CIT_A', 'alice_test'],
      ['CIT_B', 'bob_test']
    ]);
    expect(db.blabs.map((b) => [b.citizenid, b.body])).toEqual([
      ['CIT_A', 'First day in Los Santos'],
      ['CIT_B', 'Anyone selling a Sultan?']
    ]);

    // Every written row is in the ledger, against the character it was written for.
    expect(db.ledger.every((r) => r.source === 'qb-phone' && r.target_id > 0)).toBe(true);
  });

  it('keeps a DD-MM-YYYY stamp a wall time, and reads a numeric day as its epoch (MICA-519)', async () => {
    seedQb();
    const epochMs = 1792888200000;
    db.source.set('phone_messages', [
      {
        id: 1,
        citizenid: 'CIT_A',
        number: '555-0002',
        messages: JSON.stringify([
          { date: '24-9-2026', messages: [{ message: 'walled', time: '21:04', sender: 'CIT_A' }] },
          { date: String(epochMs), messages: [{ message: 'epoch', time: '', sender: 'CIT_B' }] },
          { date: epochMs, messages: [{ message: 'number', time: '', sender: 'CIT_A' }] }
        ])
      }
    ]);
    await runImport('qb-phone', { apply: true });

    const insert = dbMock.transaction.mock.calls
      .flatMap(([queries]) => queries)
      .find((q) => flat(q.query).startsWith('INSERT INTO `mica_messages`'));
    expect(flat(insert!.query)).toContain(
      'COALESCE(FROM_UNIXTIME(? / 1000), ?, CURRENT_TIMESTAMP), ' +
        'COALESCE(FROM_UNIXTIME(? / 1000), ?, CURRENT_TIMESTAMP)'
    );
    expect(insert!.params!.slice(3)).toEqual([
      null,
      '2026-09-24 21:04:00',
      null,
      '2026-09-24 21:04:00'
    ]);

    expect(db.messages.map((m) => [m.message, m.created_at])).toEqual([
      ['walled', '2026-09-24 21:04:00'],
      ['epoch', epochMs],
      ['number', epochMs]
    ]);
  });

  it('stamps a message or post updated when it was written, so none reads as edited', async () => {
    seedQb();
    await runImport('qb-phone', { apply: true });
    expect(db.messages).toHaveLength(3);
    for (const m of db.messages) expect(m.updated_at).toBe(m.created_at);
    expect(db.blabs).toHaveLength(2);
    for (const b of db.blabs) expect(b.updated_at).toBe(b.created_at);
  });

  it('splits a display name without cutting either half through an emoji', async () => {
    seedQb();
    db.source.set('player_contacts', [
      {
        id: 1,
        citizenid: 'CIT_A',
        name: `${'x'.repeat(49)}😀 ${'y'.repeat(49)}😀`,
        number: '555-0002'
      },
      { id: 2, citizenid: 'CIT_A', name: '😀'.repeat(30), number: '555-0199' }
    ]);

    await runImport('qb-phone', { apply: true });

    expect(db.contacts.map((c) => [c.firstname, c.lastname])).toEqual([
      ['x'.repeat(49), 'y'.repeat(49)],
      ['😀'.repeat(25), null]
    ]);
  });

  it('a second apply writes nothing and says every row was already imported', async () => {
    seedQb();
    await runImport('qb-phone', { apply: true });
    const before = db.inserts;

    const again = await runImport('qb-phone', { apply: true });

    expect(db.inserts).toBe(before);
    for (const line of again.tables) expect(line.written, line.table).toBe(0);
    expect(skipped(again, 'player_contacts')[SKIP.alreadyImported]).toBe(3);
    expect(skipped(again, 'phone_messages')[SKIP.alreadyImported]).toBe(6);
    expect(skipped(again, 'phone_tweets')[SKIP.alreadyImported]).toBe(2);
  });

  it('a dry run after an apply also reports zero to write', async () => {
    seedQb();
    await runImport('qb-phone', { apply: true });
    const dry = await runImport('qb-phone', { apply: false });
    for (const line of dry.tables) expect(line.written, line.table).toBe(0);
  });

  it('does not duplicate a contact the player already has on micaOS', async () => {
    seedQb();
    db.contacts.push({ id: 1, citizenid: 'CIT_A', phone: '555-0199' });
    const report = await runImport('qb-phone', { apply: false });
    expect(skipped(report, 'player_contacts')[SKIP.alreadyInContacts]).toBe(1);
    expect(table(report, 'player_contacts').written).toBe(2);
  });

  /**
   * MICA-335: `device_phone_unique` is per device and compares under the column's collation.
   * What it would refuse has to be skipped as a duplicate before the write, or it is written,
   * refused, and reported as a failed write. The deleted twin is the positive case: the same
   * row, not live, holds no key, and the contact is written.
   */
  it.each([
    ['live, skips it as already there', 'active', 2, { [SKIP.alreadyInContacts]: 1 }],
    ['deleted, writes it', 'deleted', 3, {}]
  ])(
    'with the number on the phone under its previous holder, %s',
    async (_label, status, written, skips) => {
      seedQb();
      db.contacts.push({
        id: 1,
        citizenid: 'CIT_PREVIOUS',
        device_id: 'phone-CIT_A',
        phone: '555-0199',
        status
      });
      const report = await runImport('qb-phone', { apply: true });
      expect(table(report, 'player_contacts').written).toBe(written);
      expect(skipped(report, 'player_contacts')).toEqual({
        [SKIP.duplicateInSource]: 1,
        [SKIP.unresolvedOwner]: 1,
        ...skips
      });
    }
  );

  it('counts two source rows that differ only in case as one number, not a failed write', async () => {
    seedQb();
    db.source
      .get('player_contacts')!
      .push(
        { id: 6, citizenid: 'CIT_A', name: 'Taxi', number: '555-TAXI' },
        { id: 7, citizenid: 'CIT_A', name: 'Taxi again', number: '555-taxi' }
      );
    const report = await runImport('qb-phone', { apply: true });
    expect(table(report, 'player_contacts').written).toBe(4);
    expect(skipped(report, 'player_contacts')).toEqual({
      [SKIP.duplicateInSource]: 2,
      [SKIP.unresolvedOwner]: 1
    });
    expect(db.contacts.filter((c) => /taxi/i.test(c.phone)).map((c) => c.phone)).toEqual([
      '555-TAXI'
    ]);
  });

  it('skips a messages column it cannot read, with a reason, and carries on', async () => {
    seedQb();
    db.source
      .get('phone_messages')!
      .push({ id: 9, citizenid: 'CIT_A', number: '555-0002', messages: 'not json' });
    const report = await runImport('qb-phone', { apply: false });
    expect(skipped(report, 'phone_messages')[SKIP.unparseable]).toBe(1);
    expect(table(report, 'phone_messages').written).toBe(3);
  });
});

describe('missing and unreadable source tables', () => {
  it('reports every table as absent rather than failing when none exist', async () => {
    const report = await runImport('npwd', { apply: true });
    expect(report.tables.length).toBeGreaterThan(0);
    for (const line of report.tables) {
      expect(line).toMatchObject({ present: false, read: 0, written: 0, skipped: [] });
    }
    expect(db.inserts).toBe(0);
  });

  it('reports a table it cannot read under that table and imports the rest', async () => {
    seedQb();
    const original = dbMock.query.getMockImplementation()!;
    dbMock.query.mockImplementation(async (sql: string, params: any[] = []) => {
      if (flat(sql).includes('FROM `phone_gallery`')) throw new Error("Unknown column 'date'");
      return original(sql, params);
    });

    const report = await runImport('qb-phone', { apply: false });

    expect(table(report, 'phone_gallery')).toMatchObject({ present: true, read: 0, written: 0 });
    expect(table(report, 'phone_gallery').skipped[0].reason).toMatch(
      /could not read: Unknown column/
    );
    expect(table(report, 'phone_tweets').written).toBe(2);
  });
});

describe('media quota', () => {
  it('reports an inline image over the owner’s quota rather than writing it', async () => {
    (globalThis as any).GetConvarInt = (name: string, fallback: number) =>
      name === 'mica_media_quota_mb' ? 1 : fallback;
    const big = `data:image/png;base64,${'A'.repeat(700 * 1024)}`;
    db.source.set('npwd_phone_gallery', [
      { id: 1, identifier: 'CIT_A', image: big },
      { id: 2, identifier: 'CIT_A', image: `${big}B` },
      { id: 3, identifier: 'CIT_A', image: 'https://cdn.example.com/x.png' }
    ]);

    const report = await runImport('npwd', { apply: true });

    expect(table(report, 'npwd_phone_gallery')).toMatchObject({ read: 3, written: 2 });
    expect(skipped(report, 'npwd_phone_gallery')).toEqual({ [SKIP.overQuota]: 1 });
    expect(db.media.map((m) => (m.data ? 'inline' : m.url))).toEqual([
      'inline',
      'https://cdn.example.com/x.png'
    ]);
  });

  it('charges a link on the image host what a hosted photo costs, not nothing', async () => {
    // MICA-293: a hotlink elsewhere is still free, but one on the owner's image host is a file
    // on their storage. 1MiB holds three at the nominal 320KiB; the fourth is refused.
    (globalThis as any).GetConvarInt = (name: string, fallback: number) =>
      name === 'mica_media_quota_mb' ? 1 : fallback;
    (globalThis as any).GetConvar = (name: string, fallback: string) =>
      name === 'mica_media_image_host' ? 'img.example.test' : fallback;
    db.source.set('npwd_phone_gallery', [
      ...[1, 2, 3, 4].map((id) => ({
        id,
        identifier: 'CIT_A',
        image: `https://img.example.test/p/${id}.webp`
      })),
      { id: 5, identifier: 'CIT_A', image: 'https://cdn.example.com/x.png' }
    ]);

    const report = await runImport('npwd', { apply: true });

    expect(table(report, 'npwd_phone_gallery')).toMatchObject({ read: 5, written: 4 });
    expect(skipped(report, 'npwd_phone_gallery')).toEqual({ [SKIP.overQuota]: 1 });
    expect(db.media.map((m) => m.url)).toEqual([
      'https://img.example.test/p/1.webp',
      'https://img.example.test/p/2.webp',
      'https://img.example.test/p/3.webp',
      'https://cdn.example.com/x.png'
    ]);
  });

  it('refuses a link that is not http(s) or an inline image', async () => {
    db.source.set('npwd_phone_gallery', [
      { id: 1, identifier: 'CIT_A', image: 'javascript:alert(1)' },
      { id: 2, identifier: 'CIT_A', image: 'nui://mica/img.png' }
    ]);
    const report = await runImport('npwd', { apply: true });
    expect(skipped(report, 'npwd_phone_gallery')).toEqual({ [SKIP.unsafeUrl]: 2 });
    expect(db.media).toHaveLength(0);
  });

  it('records what each row costs, with the quota off too (MICA-358)', async () => {
    // No ceiling, so nothing is refused; a row still records its cost, so a quota switched on
    // later sums it instead of measuring every imported photo.
    (globalThis as any).GetConvarInt = (name: string, fallback: number) =>
      name === 'mica_media_quota_mb' ? 0 : fallback;
    (globalThis as any).GetConvar = (name: string, fallback: string) =>
      name === 'mica_media_image_host' ? 'img.example.test' : fallback;
    const inline = `data:image/png;base64,${'A'.repeat(1000)}`;
    db.source.set('npwd_phone_gallery', [
      { id: 1, identifier: 'CIT_A', image: inline },
      { id: 2, identifier: 'CIT_A', image: 'https://img.example.test/p/1.webp' },
      { id: 3, identifier: 'CIT_A', image: 'https://cdn.example.com/x.png' }
    ]);

    await runImport('npwd', { apply: true });

    expect(db.media.map((m) => m.stored_bytes)).toEqual([inline.length, NOMINAL_HOSTED_BYTES, 0]);
  });
});

describe('micaimport lb-phone', () => {
  const seedLb = (): void => {
    db.source.set('phone_phones', [
      { id: 'CIT_A', phone_number: '555-0001' },
      { id: 'CIT_B', phone_number: '555-0002' }
    ]);
    db.source.set('phone_phone_contacts', [
      {
        contact_phone_number: '555-0002',
        firstname: 'Bob',
        lastname: 'Test',
        favourite: 1,
        phone_number: '555-0001'
      },
      {
        contact_phone_number: '555-0003',
        firstname: 'No',
        lastname: 'Body',
        favourite: 0,
        phone_number: '555-0404'
      }
    ]);
    db.source.set('phone_message_channels', [
      { channel_id: 'lbchan-1', is_group: 0, name: null },
      { channel_id: 'lbchan-2', is_group: 0, name: null }
    ]);
    db.source.set('phone_message_members', [
      { channel_id: 'lbchan-1', phone_number: '555-0001' },
      { channel_id: 'lbchan-1', phone_number: '555-0002' },
      { channel_id: 'lbchan-2', phone_number: '555-0404' },
      { channel_id: 'lbchan-2', phone_number: '555-0001' }
    ]);
    db.source.set('phone_message_messages', [
      {
        id: 'lbmsg-1',
        channel_id: 'lbchan-1',
        sender: '555-0001',
        content: 'You up?',
        timestamp: '2026-09-24 21:04:00'
      },
      {
        id: 'lbmsg-2',
        channel_id: 'lbchan-1',
        sender: '555-0002',
        content: '',
        timestamp: '2026-09-24 21:05:00'
      },
      {
        id: 'lbmsg-4',
        channel_id: 'lbchan-2',
        sender: '555-0404',
        content: 'hello?',
        timestamp: '2026-09-25 11:00:00'
      }
    ]);
    db.source.set('phone_photos', [
      {
        phone_number: '555-0001',
        link: 'https://cdn.example.com/lb/drift.mp4',
        is_video: 1,
        timestamp: '2026-09-21 18:00:00'
      }
    ]);
    db.source.set('phone_twitter_accounts', [
      {
        username: 'alice_ls',
        display_name: 'Alice',
        phone_number: '555-0001',
        bio: null,
        profile_image: null
      },
      {
        username: 'ghost',
        display_name: 'Ghost',
        phone_number: '555-0404',
        bio: null,
        profile_image: null
      }
    ]);
    db.source.set('phone_twitter_tweets', [
      {
        id: 'lbtw-2',
        username: 'alice_ls',
        content: 'replying to myself',
        reply_to: 'lbtw-1',
        timestamp: '2026-09-20 11:00:00'
      },
      {
        id: 'lbtw-1',
        username: 'alice_ls',
        content: 'First day in Los Santos',
        reply_to: null,
        timestamp: '2026-09-20 10:00:00'
      },
      {
        id: 'lbtw-3',
        username: 'ghost',
        content: 'boo',
        reply_to: null,
        timestamp: '2026-09-22 12:00:00'
      }
    ]);
  };

  it('resolves owners by number through lb-phone’s own phones table when micaOS has not seen it', async () => {
    seedLb();
    // micaOS knows neither number: every owner comes from `phone_phones.id`.
    directory.numbers = new Map();

    const report = await runImport('lb-phone', { apply: true });

    expect(table(report, 'phone_phone_contacts')).toMatchObject({ read: 2, written: 1 });
    expect(db.contacts[0]).toMatchObject({ citizenid: 'CIT_A', phone: '555-0002', favorite: 1 });
    expect(table(report, 'phone_message_channels')).toMatchObject({ read: 2, written: 1 });
    expect(skipped(report, 'phone_message_channels')).toEqual({ [SKIP.thinThread]: 1 });
    expect(table(report, 'phone_message_messages')).toMatchObject({ read: 3, written: 1 });
    expect(skipped(report, 'phone_message_messages')).toEqual({
      [SKIP.noText]: 1,
      [SKIP.thinThread]: 1
    });
    expect(db.media[0]).toMatchObject({ citizenid: 'CIT_A', kind: 'video' });
  });

  it('reads a temporal source time as its instant and a numeric one as it is, and writes both by epoch (MICA-519)', async () => {
    seedLb();
    db.sourceTypes.set('phone_message_messages.timestamp', 'timestamp');
    db.sourceTypes.set('phone_twitter_tweets.timestamp', 'datetime');
    db.sourceTypes.set('phone_photos.timestamp', 'int');
    // A numeric epoch in seconds, as a source that stores `os.time()` holds it.
    db.source.get('phone_photos')![0].timestamp = 1758477600;

    await runImport('lb-phone', { apply: true });

    const reads = dbMock.query.mock.calls.map(([sql]) => flat(sql as string));
    const instant = (column: string) => `CAST(UNIX_TIMESTAMP(\`${column}\`) * 1000 AS SIGNED)`;
    const readOf = (table: string) => reads.filter((q) => q.includes(`FROM \`${table}\``));
    for (const table of ['phone_message_messages', 'phone_twitter_tweets']) {
      expect(readOf(table).length, table).toBeGreaterThan(0);
      for (const q of readOf(table)) expect(q, table).toContain(instant('timestamp'));
    }
    expect(readOf('phone_photos').length).toBeGreaterThan(0);
    for (const q of readOf('phone_photos')) expect(q).not.toContain('UNIX_TIMESTAMP');

    // Every time is bound as epoch milliseconds, never a `Date` mysql2 would format by zone.
    expect(db.messages[0].created_at).toBe(new Date('2026-09-24 21:04:00').getTime());
    expect(db.messages[0].updated_at).toBe(db.messages[0].created_at);
    expect(db.media[0].created_at).toBe(1758477600 * 1000);
    const root = db.blabs.find((b) => b.body === 'First day in Los Santos');
    expect(root?.created_at).toBe(new Date('2026-09-20 10:00:00').getTime());

    const writes = dbMock.transaction.mock.calls
      .flatMap(([queries]) => queries)
      .map((q) => flat(q.query))
      .filter((q) => /^INSERT INTO `mica_(messages|media|blabber)`/.test(q));
    expect(writes.length).toBeGreaterThanOrEqual(3);
    for (const q of writes) {
      // A message may also take a wall time, bound after its instant (qb-phone's stamps).
      expect(q).toMatch(/COALESCE\(FROM_UNIXTIME\(\? \/ 1000\), (\?, )?CURRENT_TIMESTAMP\)/);
      expect(q).not.toMatch(/COALESCE\(\?, CURRENT_TIMESTAMP\)/);
    }
  });

  it('never cuts a contact or thread name through an emoji', async () => {
    seedLb();
    // Each name's emoji straddles the 50-unit column bound; a plain slice keeps its first half.
    const [bob] = db.source.get('phone_phone_contacts')!;
    bob.firstname = 'f'.repeat(49) + '😀';
    bob.lastname = 'l'.repeat(49) + '😀';
    db.source.get('phone_message_channels')![0].is_group = 1;
    db.source.get('phone_message_channels')![0].name = 'c'.repeat(49) + '😀';

    await runImport('lb-phone', { apply: true });

    expect(db.contacts.map((c) => [c.firstname, c.lastname])).toContainEqual([
      'f'.repeat(49),
      'l'.repeat(49)
    ]);
    expect(db.conversations.map((c) => c.name)).toContain('c'.repeat(49));
  });

  it('stores no name on a 1:1 between two phones, and keeps a group its name', async () => {
    // MICA-339: a 1:1 is labelled by each reader from their own contacts and never sent with
    // a name, so the importer keeps none rather than an at-rest label nobody sees.
    seedLb();
    db.source.get('phone_message_channels')![0].name = 'Night shift';

    await runImport('lb-phone', { apply: true });

    const pair = db.conversations.find((c) => !c.is_group);
    expect(pair).toMatchObject({ participant_a: expect.any(String), name: null });
  });

  it('keeps an lb-phone username as the handle and threads a reply under its parent', async () => {
    seedLb();
    const report = await runImport('lb-phone', { apply: true });

    expect(table(report, 'phone_twitter_accounts')).toMatchObject({ read: 2, written: 1 });
    expect(db.accounts.map((a) => a.handle)).toEqual(['alice_ls']);
    expect(table(report, 'phone_twitter_tweets')).toMatchObject({ read: 3, written: 2 });
    const [parent, reply] = db.blabs;
    expect(parent).toMatchObject({
      body: 'First day in Los Santos',
      reply_to: null,
      root_id: null
    });
    expect(reply).toMatchObject({
      body: 'replying to myself',
      reply_to: parent.id,
      root_id: parent.id
    });
  });

  it('takes the next free handle when another character already holds it', async () => {
    seedLb();
    db.accounts.push({ id: 1, citizenid: 'CIT_B', app: 'blabber', handle: 'alice_ls' });
    await runImport('lb-phone', { apply: true });
    expect(db.accounts.find((a) => a.citizenid === 'CIT_A')?.handle).toBe('alice_ls_2');
  });

  it('reads an lb_phone_ prefixed install the same way', async () => {
    db.source.set('lb_phone_phones', [{ id: 'CIT_A', phone_number: '555-0001' }]);
    db.source.set('lb_phone_photos', [
      {
        phone_number: '555-0001',
        link: 'https://cdn.example.com/a.png',
        is_video: 0,
        timestamp: null
      }
    ]);
    const report = await runImport('lb-phone', { apply: false });
    expect(table(report, 'lb_phone_photos')).toMatchObject({ present: true, read: 1, written: 1 });
  });
});

describe('micaimport npwd', () => {
  it('skips hidden messages and embeds, and turns a retweet into a mouth', async () => {
    db.source.set('npwd_messages_conversations', [{ id: 1, label: '', is_group_chat: 0 }]);
    db.source.set('npwd_messages_participants', [
      { conversation_id: 1, participant: '555-0001' },
      { conversation_id: 1, participant: '555-0002' }
    ]);
    db.source.set('npwd_messages', [
      {
        id: 1,
        message: 'You up?',
        user_identifier: 'CIT_A',
        conversation_id: '1',
        createdAt: '2026-09-24 21:04:00',
        visible: 1,
        author: '555-0001',
        is_embed: 0
      },
      {
        id: 2,
        message: 'deleted',
        user_identifier: 'CIT_B',
        conversation_id: '1',
        createdAt: '2026-09-24 21:05:00',
        visible: 0,
        author: '555-0002',
        is_embed: 0
      },
      {
        id: 3,
        message: '{"type":"contact"}',
        user_identifier: 'CIT_B',
        conversation_id: '1',
        createdAt: '2026-09-24 21:06:00',
        visible: 1,
        author: '555-0002',
        is_embed: 1
      }
    ]);
    db.source.set('npwd_twitter_profiles', [
      { id: 1, profile_name: 'alice_ls', identifier: 'CIT_A', avatar_url: null },
      { id: 2, profile_name: 'bobby', identifier: 'CIT_B', avatar_url: null }
    ]);
    db.source.set('npwd_twitter_tweets', [
      {
        id: 10,
        message: 'First day',
        createdAt: '2026-09-20 10:00:00',
        visible: 1,
        retweet: null,
        profile_id: 1
      },
      {
        id: 11,
        message: 'First day',
        createdAt: '2026-09-20 11:00:00',
        visible: 1,
        retweet: 10,
        profile_id: 2
      }
    ]);
    // Spelled otherwise than the importer names them (`createdAt`): MariaDB matches a column
    // case-blind, so the read must too, or it is read raw and skewed (MICA-519).
    db.sourceTypes.set('npwd_messages.createdat', 'timestamp');
    db.sourceTypes.set('npwd_twitter_tweets.CREATEDAT', 'TIMESTAMP');

    const report = await runImport('npwd', { apply: true });

    const reads = dbMock.query.mock.calls.map(([sql]) => flat(sql as string));
    for (const t of ['npwd_messages', 'npwd_twitter_tweets']) {
      const mine = reads.filter((q) => q.includes(`FROM \`${t}\``));
      expect(mine.length, t).toBeGreaterThan(0);
      for (const q of mine) {
        expect(q, t).toContain('CAST(UNIX_TIMESTAMP(`createdAt`) * 1000 AS SIGNED) AS `createdAt`');
      }
    }
    expect(db.messages[0].created_at).toBe(new Date('2026-09-24 21:04:00').getTime());
    expect(table(report, 'npwd_messages')).toMatchObject({ read: 3, written: 1 });
    expect(skipped(report, 'npwd_messages')).toEqual({
      [SKIP.hiddenInSource]: 1,
      [SKIP.noText]: 1
    });
    const [original, mouth] = db.blabs;
    expect(mouth).toMatchObject({ citizenid: 'CIT_B', body: null, mouth_of: original.id });
  });
});

describe('the micaimport command', () => {
  it('refuses anyone but the server console, before reading anything', async () => {
    seedQb();
    await runImportCommand(5, ['qb-phone', '--apply']);

    expect(dbMock.query).not.toHaveBeenCalled();
    expect(dbMock.scalar).not.toHaveBeenCalled();
    expect((globalThis as any).emitNet).toHaveBeenCalledWith(
      'mica:client:shell:notify',
      5,
      expect.objectContaining({ key: 'server.schema.noPermission' })
    );
  });

  it('prints usage for a source it does not know, and reads nothing', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await runImportCommand(0, ['gksphone']);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('usage: micaimport'));
    expect(dbMock.scalar).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it('dry-runs by default and applies only with --apply', async () => {
    seedQb();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runImportCommand(0, ['qb-phone']);
    expect(db.inserts).toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('dry run'));

    await runImportCommand(0, ['qb-phone', '--apply']);
    expect(db.inserts).toBeGreaterThan(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('APPLIED'));
    log.mockRestore();
  });
});

describe('each row and its ledger entry commit together', () => {
  it('keeps neither when the pair fails, reports it, and a re-run writes it', async () => {
    seedQb();
    // The ledger insert for the Downtown Cab contact fails, after the contact itself went in.
    db.failWhen = (sql, params) =>
      sql.startsWith('INSERT INTO `mica_import_ledger`') &&
      params[2] === 'player_contacts' &&
      params[3] === '3';

    const first = await runImport('qb-phone', { apply: true });

    expect(table(first, 'player_contacts').written).toBe(2);
    expect(skipped(first, 'player_contacts')[SKIP.writeFailed]).toBe(1);
    // Rolled back: no orphan contact, no ledger row claiming one.
    expect(db.contacts.map((c) => c.phone)).toEqual(['555-0002', '555-0001']);
    expect(
      db.ledger.some((r) => r.source_table === 'player_contacts' && r.source_key === '3')
    ).toBe(false);

    db.failWhen = null;
    const second = await runImport('qb-phone', { apply: true });
    expect(table(second, 'player_contacts').written).toBe(1);
    expect(db.contacts.map((c) => c.phone)).toEqual(['555-0002', '555-0001', '555-0199']);
  });

  it('writes a new thread, its participants and its ledger row as one batch', async () => {
    seedQb();
    db.failWhen = (sql) => sql.startsWith('INSERT INTO `mica_messages_participants`');

    const report = await runImport('qb-phone', { apply: true });

    expect(db.conversations).toHaveLength(0);
    expect(db.participants).toHaveLength(0);
    expect(skipped(report, 'phone_messages')[SKIP.writeFailed]).toBe(6);
  });
});

describe('MICA-233 review: identity, membership, completeness, scale', () => {
  /** A minimal lb-phone install: A and B own 555-0001 and 555-0002 in lb-phone's own table. */
  const seedLbPair = (): void => {
    db.source.set('phone_phones', [
      { id: 'CIT_A', phone_number: '555-0001' },
      { id: 'CIT_B', phone_number: '555-0002' }
    ]);
    db.source.set('phone_phone_contacts', [
      {
        contact_phone_number: '555-0002',
        firstname: 'Bob',
        lastname: 'Test',
        favourite: 0,
        phone_number: '555-0001'
      }
    ]);
    db.source.set('phone_message_channels', [
      { channel_id: 'c1', is_group: 0, name: null },
      { channel_id: 'c2', is_group: 0, name: null }
    ]);
    db.source.set('phone_message_members', [
      { channel_id: 'c1', phone_number: '555-0001' },
      { channel_id: 'c1', phone_number: '555-0002' },
      { channel_id: 'c2', phone_number: '555-0001' },
      { channel_id: 'c2', phone_number: '555-0404' },
      { channel_id: 'gone', phone_number: '555-0001' }
    ]);
    db.source.set('phone_message_messages', [
      {
        id: 'm-b',
        channel_id: 'c1',
        sender: '555-0002',
        content: 'second',
        timestamp: '2026-09-24 21:05:00'
      },
      {
        id: 'm-a',
        channel_id: 'c1',
        sender: '555-0001',
        content: 'first',
        timestamp: '2026-09-24 21:04:00'
      }
    ]);
  };

  it("lands an lb-phone row with lb-phone's owner when the framework gives that number to someone else", async () => {
    seedLbPair();
    // The framework's charinfo says 555-0001 is B's now; lb-phone says it was A's.
    directory.numbers = new Map([
      ['555-0001', 'CIT_B'],
      ['555-0002', 'CIT_A']
    ]);

    await runImport('lb-phone', { apply: true });

    expect(db.contacts[0]).toMatchObject({ citizenid: 'CIT_A', device_id: 'phone-CIT_A' });
    expect(db.participants.map((p) => p.citizenid).sort()).toEqual(['CIT_A', 'CIT_B']);
    // Sender 555-0001 is A by lb-phone, so "first" is A's, not B's.
    expect(db.messages.map((m) => [m.citizenid, m.message])).toEqual([
      ['CIT_A', 'first'],
      ['CIT_B', 'second']
    ]);
  });

  it('skips a row whose number is now on a micaOS phone another character holds, rather than splitting it', async () => {
    seedLbPair();
    micaNumbers.set('555-0001', { deviceId: 'phone-X', holder: 'CIT_B' });

    const report = await runImport('lb-phone', { apply: true });

    expect(skipped(report, 'phone_phone_contacts')).toEqual({ [SKIP.numberReassigned]: 1 });
    expect(db.contacts).toHaveLength(0);
    // Both channels include 555-0001, so neither is written.
    expect(skipped(report, 'phone_message_channels')[SKIP.numberReassigned]).toBe(2);
    expect(skipped(report, 'phone_message_messages')).toEqual({ [SKIP.numberReassigned]: 2 });
    expect(db.conversations).toHaveLength(0);
    expect(db.messages).toHaveLength(0);
  });

  it('uses the micaOS phone on the number when the owner holds it, and phoneForCitizen otherwise', async () => {
    seedLbPair();
    micaNumbers.set('555-0001', { deviceId: 'phone-A-burner', holder: 'CIT_A' });
    await runImport('lb-phone', { apply: true });
    expect(db.contacts[0].device_id).toBe('phone-A-burner');
    expect(db.participants.map((p) => p.device_id).sort()).toEqual([
      'phone-A-burner',
      'phone-CIT_B'
    ]);
  });

  it('writes messages oldest first, whatever order the source ids are in', async () => {
    seedLbPair();
    await runImport('lb-phone', { apply: true });
    expect(db.messages.map((m) => m.message)).toEqual(['first', 'second']);
  });

  it('counts every lb-phone member row: written, unresolved, thin, or of a channel that is gone', async () => {
    seedLbPair();
    const report = await runImport('lb-phone', { apply: true });
    expect(table(report, 'phone_message_members')).toMatchObject({ read: 5, written: 2 });
    expect(skipped(report, 'phone_message_members')).toEqual({
      [SKIP.unresolvedMember]: 1,
      [SKIP.thinThread]: 1,
      [SKIP.threadNotInTable]: 1
    });
  });

  it('says why every message was skipped when the thread table is missing', async () => {
    seedLbPair();
    db.source.delete('phone_message_channels');
    const report = await runImport('lb-phone', { apply: false });
    expect(table(report, 'phone_message_messages')).toMatchObject({ read: 2, written: 0 });
    expect(skipped(report, 'phone_message_messages')).toEqual({
      [threadTableUnusable('phone_message_channels', false)]: 2
    });
  });

  it('refuses a message whose sender is not a member of the thread it would land in', async () => {
    directory.citizens.add('CIT_C');
    db.source.set('npwd_messages_conversations', [{ id: 1, label: '', is_group_chat: 0 }]);
    db.source.set('npwd_messages_participants', [
      { id: 1, conversation_id: 1, participant: '555-0001' },
      { id: 2, conversation_id: 1, participant: '555-0002' }
    ]);
    db.source.set('npwd_messages', [
      {
        id: 1,
        message: 'hi',
        user_identifier: 'CIT_A',
        conversation_id: '1',
        createdAt: null,
        visible: 1,
        author: '555-0001',
        is_embed: 0
      },
      {
        id: 2,
        message: 'intruder',
        user_identifier: 'CIT_C',
        conversation_id: '1',
        createdAt: null,
        visible: 1,
        author: '555-0003',
        is_embed: 0
      }
    ]);

    const report = await runImport('npwd', { apply: true });

    expect(skipped(report, 'npwd_messages')).toEqual({ [SKIP.senderNotMember]: 1 });
    expect(db.messages.map((m) => m.message)).toEqual(['hi']);
  });

  it('does not re-guess an NPWD owner from a number when its identifier names nobody', async () => {
    db.source.set('npwd_phone_contacts', [
      { id: 1, identifier: 'GHOST', number: '555-0001', display: 'x' }
    ]);
    const report = await runImport('npwd', { apply: true });
    expect(skipped(report, 'npwd_phone_contacts')).toEqual({ [SKIP.unresolvedOwner]: 1 });
  });

  it('notes an account folded into the owner’s oldest one at the per-app cap, and still writes it', async () => {
    (globalThis as any).GetConvar = (name: string, fallback: string) =>
      name === 'mica_max_accounts_per_app' ? '1' : fallback;
    db.accounts.push({ id: 7, citizenid: 'CIT_A', app: 'blabber', handle: 'already_here' });
    db.source.set('npwd_twitter_profiles', [
      { id: 1, profile_name: 'alice_ls', identifier: 'CIT_A', avatar_url: null }
    ]);
    db.source.set('npwd_twitter_tweets', [
      { id: 10, message: 'hello', createdAt: null, visible: 1, retweet: null, profile_id: 1 }
    ]);

    const report = await runImport('npwd', { apply: true });

    expect(table(report, 'npwd_twitter_profiles')).toMatchObject({ read: 1, written: 1 });
    expect(skipped(report, 'npwd_twitter_profiles')).toEqual({ [SKIP.foldedAtCap]: 1 });
    expect(db.accounts).toHaveLength(1);
    expect(db.blabs[0]).toMatchObject({ account_id: 7, body: 'hello' });
  });

  it('treats a link whose ledger key another writer just recorded as linked, and carries on', async () => {
    seedLbPair();
    // The two phones already share a thread, so c1 is linked rather than created.
    db.conversations.push({ id: 500, citizenid: 'CIT_A', is_group: 0 });
    db.participants.push(
      { id: 501, conversation_id: 500, citizenid: 'CIT_A', device_id: 'phone-CIT_A' },
      { id: 502, conversation_id: 500, citizenid: 'CIT_B', device_id: 'phone-CIT_B' }
    );
    const original = dbMock.insert.getMockImplementation()!;
    let raced = false;
    dbMock.insert.mockImplementation(async (sql: string, params: any[] = []) => {
      if (
        !raced &&
        flat(sql).startsWith('INSERT INTO `mica_import_ledger`') &&
        params[3] === 'c1'
      ) {
        raced = true;
        db.ledger.push({
          source: 'lb-phone',
          source_table: 'phone_message_channels',
          source_key: 'c1',
          target_id: 500
        });
        throw new Error("Duplicate entry for key 'source_row_unique'");
      }
      return original(sql, params);
    });

    const report = await runImport('lb-phone', { apply: true });

    expect(raced).toBe(true);
    expect(table(report, 'phone_message_messages').written).toBe(2);
    expect(db.messages.every((m) => m.conversation_id === 500)).toBe(true);
  });

  it('pages a big table, writes it in chunks of a hundred, and prints progress', async () => {
    const rows = Array.from({ length: 5001 }, (_, i) => ({
      id: i + 1,
      identifier: 'CIT_A',
      number: `555-${String(100000 + i)}`,
      display: `C ${i}`
    }));
    db.source.set('npwd_phone_contacts', rows);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const report = await runImport('npwd', { apply: true });

    expect(table(report, 'npwd_phone_contacts')).toMatchObject({ read: 5001, written: 5001 });
    expect(db.contacts).toHaveLength(5001);
    expect(dbMock.transaction).toHaveBeenCalledTimes(51);
    expect(db.pageReads).toBeGreaterThanOrEqual(6);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('npwd_phone_contacts: 5000 rows read')
    );
    log.mockRestore();
    // 5001 rows, each now also asking whether its phone already holds the number (MICA-335),
    // against an in-memory table: ~2s alone, past vitest's 5s default under the full suite.
  }, 20_000);

  it('reports a timed-out chunk and finishes the run', async () => {
    seedQb();
    db.timeouts = 1;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const report = await runImport('qb-phone', { apply: true });

    expect(skipped(report, 'player_contacts')[SKIP.writeTimedOut]).toBe(3);
    expect(table(report, 'phone_tweets').written).toBe(2);
    error.mockRestore();
  });
});

describe('NPWD on ESX', () => {
  /** es_extended's multicharacter `users.identifier`: a `charN:` prefix and the license hash. */
  const ESX_ID = 'char1:3f9a2c7e5b1d4f60a8c2e9b7d1f3a5c7e9b1d3f5';

  it('resolves an ESX identifier through PlayerDirectory exactly as NPWD stored it', async () => {
    directory.citizens = new Set([ESX_ID, 'CIT_B']);
    directory.numbers = new Map([
      ['555-0001', ESX_ID],
      ['555-0002', 'CIT_B']
    ]);
    db.source.set('npwd_phone_contacts', [
      { id: 1, identifier: ESX_ID, number: '555-0002', display: 'Bob Test' },
      // The license alone, or a different character slot, is not this character.
      {
        id: 2,
        identifier: '3f9a2c7e5b1d4f60a8c2e9b7d1f3a5c7e9b1d3f5',
        number: '555-0003',
        display: 'x'
      },
      {
        id: 3,
        identifier: 'char2:3f9a2c7e5b1d4f60a8c2e9b7d1f3a5c7e9b1d3f5',
        number: '555-0004',
        display: 'y'
      }
    ]);
    db.source.set('npwd_messages_conversations', [{ id: 1, label: '', is_group_chat: 0 }]);
    db.source.set('npwd_messages_participants', [
      { id: 1, conversation_id: 1, participant: '555-0001' },
      { id: 2, conversation_id: 1, participant: '555-0002' }
    ]);
    db.source.set('npwd_messages', [
      {
        id: 1,
        message: 'hi from ESX',
        user_identifier: ESX_ID,
        conversation_id: '1',
        createdAt: null,
        visible: 1,
        author: '555-0001',
        is_embed: 0
      }
    ]);

    const report = await runImport('npwd', { apply: true });

    expect(db.contacts).toHaveLength(1);
    expect(db.contacts[0]).toMatchObject({ citizenid: ESX_ID, device_id: `phone-${ESX_ID}` });
    expect(skipped(report, 'npwd_phone_contacts')).toEqual({ [SKIP.unresolvedOwner]: 2 });
    expect(db.messages[0]).toMatchObject({ citizenid: ESX_ID, message: 'hi from ESX' });
    expect(db.ledger.find((r) => r.target_table === 'mica_messages')?.citizenid).toBe(ESX_ID);
  });
});

describe('lb-phone messages and tweets in time order, without a sort per page', () => {
  it('scans by primary key once, then fetches rows by key in time order', async () => {
    db.source.set('phone_phones', [
      { id: 'CIT_A', phone_number: '555-0001' },
      { id: 'CIT_B', phone_number: '555-0002' }
    ]);
    db.source.set('phone_message_channels', [{ channel_id: 'c1', is_group: 0, name: null }]);
    db.source.set('phone_message_members', [
      { channel_id: 'c1', phone_number: '555-0001' },
      { channel_id: 'c1', phone_number: '555-0002' }
    ]);
    // Ids sort z, y, x; time says x, y, z.
    db.source.set('phone_message_messages', [
      {
        id: 'z',
        channel_id: 'c1',
        sender: '555-0001',
        content: 'third',
        timestamp: '2026-09-24 21:06:00'
      },
      {
        id: 'x',
        channel_id: 'c1',
        sender: '555-0002',
        content: 'first',
        timestamp: '2026-09-24 21:04:00'
      },
      {
        id: 'y',
        channel_id: 'c1',
        sender: '555-0001',
        content: 'second',
        timestamp: '2026-09-24 21:05:00'
      }
    ]);
    db.source.set('phone_twitter_accounts', [
      {
        username: 'alice_ls',
        display_name: 'A',
        phone_number: '555-0001',
        bio: null,
        profile_image: null
      }
    ]);
    db.source.set('phone_twitter_tweets', [
      {
        id: 'b',
        username: 'alice_ls',
        content: 'reply',
        reply_to: 'a2',
        timestamp: '2026-09-20 11:00:00'
      },
      {
        id: 'a2',
        username: 'alice_ls',
        content: 'parent',
        reply_to: null,
        timestamp: '2026-09-20 10:00:00'
      }
    ]);

    await runImport('lb-phone', { apply: true });

    expect(db.messages.map((m) => m.message)).toEqual(['first', 'second', 'third']);
    expect(db.blabs.map((b) => b.body)).toEqual(['parent', 'reply']);
    expect(db.blabs[1].reply_to).toBe(db.blabs[0].id);
    const sql = dbMock.query.mock.calls.map(([q]) => flat(String(q)));
    expect(sql.some((q) => /ORDER BY `timestamp`/.test(q))).toBe(false);
    expect(sql.some((q) => q.includes('FROM `phone_message_messages` WHERE `id` IN ('))).toBe(true);
  });
});

describe('where imported posts go (the posts target registry)', () => {
  const seedTweets = (): void => {
    db.source.set('npwd_twitter_profiles', [
      { id: 1, profile_name: 'alice_ls', identifier: 'CIT_A', avatar_url: null }
    ]);
    db.source.set('npwd_twitter_tweets', [
      { id: 10, message: 'hello', createdAt: null, visible: 1, retweet: null, profile_id: 1 }
    ]);
  };

  it('Blabber registered itself from its own service', () => {
    expect(blabberTarget).toMatchObject({ app: 'blabber', postTable: 'mica_blabber' });
  });

  it('counts accounts and posts under a reason when no app takes them, and writes nothing', async () => {
    seedTweets();
    __resetImportTargets();
    try {
      const report = await runImport('npwd', { apply: true });
      expect(skipped(report, 'npwd_twitter_profiles')).toEqual({ [SKIP.noPostsApp]: 1 });
      expect(skipped(report, 'npwd_twitter_tweets')).toEqual({ [SKIP.noPostsApp]: 1 });
      expect(db.accounts).toHaveLength(0);
      expect(db.blabs).toHaveLength(0);
    } finally {
      registerImportTarget('posts', blabberTarget!);
    }
  });

  it('says so when the owner has switched the app off', async () => {
    seedTweets();
    (globalThis as any).GetConvar = (name: string, fallback: string) =>
      name === 'mica_disabled_apps' ? 'blabber' : fallback;
    const report = await runImport('npwd', { apply: true });
    expect(skipped(report, 'npwd_twitter_tweets')).toEqual({ [SKIP.postsAppDisabled]: 1 });
    expect(db.blabs).toHaveLength(0);
  });
});

describe('MICA-165: an imported message is sealed like a sent one', () => {
  let dir = '';
  let registered = false;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mica-import-key-'));
    const path = join(dir, 'content.key');
    writeFileSync(path, `k1 ${randomBytes(32).toString('base64')}\n`);
    chmodSync(path, 0o600);
    (globalThis as any).GetConvar = (name: string, fallback: string) =>
      name === 'mica_content_key_file' ? path : fallback;
    resetContentCipherForTests();
    // Messages declares the column in game; registered here only if this bundle has not.
    registered = !encryptedColumn('mica_messages', 'message');
    if (registered) {
      registerEncryptedColumn({
        table: 'mica_messages',
        column: 'message',
        scope: ['conversation_id'],
        hasUpdatedAt: true
      });
    }
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    if (registered) unregisterEncryptedColumnForTests('mica_messages', 'message');
    resetContentCipherForTests();
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const opened = (m: Row): string =>
    openContent(contentContext(encryptedColumn('mica_messages', 'message')!, m), m.message, m.id);

  it('seals each body with its thread and sender, and it opens as the text it was', async () => {
    seedQb();
    const report = await runImport('qb-phone', { apply: true });

    expect(table(report, 'phone_messages').written).toBe(3);
    expect(db.messages.map((m) => sealedKeyId(m.message))).toEqual(['k1', 'k1', 'k1']);
    expect(db.messages.map((m) => [m.citizenid, opened(m)])).toEqual([
      ['CIT_A', 'You up?'],
      ['CIT_B', "Yeah, what's up"],
      ['CIT_A', 'Meet at Legion']
    ]);
    // Bound to the row it was written for: another sender, or another thread, cannot open it.
    const first = db.messages[0];
    expect(opened({ ...first, citizenid: 'CIT_B' })).not.toBe('You up?');
    expect(opened({ ...first, conversation_id: first.conversation_id + 1 })).not.toBe('You up?');
  });

  it('cuts a body to what still fits the column once sealed', async () => {
    seedQb();
    const long = 'é'.repeat(70_000);
    db.source.set('phone_messages', [
      {
        id: 1,
        citizenid: 'CIT_A',
        number: '555-0002',
        messages: qbHistory([['24-9-2026', '21:04', 'CIT_A', long]])
      },
      {
        id: 2,
        citizenid: 'CIT_B',
        number: '555-0001',
        messages: qbHistory([['24-9-2026', '21:05', 'CIT_B', 'ok']])
      }
    ]);

    await runImport('qb-phone', { apply: true });

    const written = db.messages.find((m) => m.citizenid === 'CIT_A')!;
    expect(written.message.length).toBeLessThanOrEqual(65_535);
    expect(opened(written)).toBe('é'.repeat(MESSAGE_BODY_MAX));
  });

  const PLANTED = '$mc1$k1$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const seedPlanted = (text = PLANTED): void => {
    seedQb();
    const thread = qbHistory([
      ['24-9-2026', '21:04', 'CIT_A', 'You up?'],
      ['24-9-2026', '21:06', 'CIT_A', text]
    ]);
    db.source.set('phone_messages', [
      { id: 1, citizenid: 'CIT_A', number: '555-0002', messages: thread },
      { id: 2, citizenid: 'CIT_B', number: '555-0001', messages: thread }
    ]);
  };

  it('imports a source text that starts like a sealed value, and it reads back exactly', async () => {
    seedPlanted();
    const dry = await runImport('qb-phone', { apply: false });
    const applied = await runImport('qb-phone', { apply: true });

    for (const report of [dry, applied]) {
      expect(table(report, 'phone_messages').written).toBe(2);
    }
    expect(db.messages.map((m) => sealedKeyId(m.message))).toEqual(['k1', 'k1']);
    expect(db.messages.map(opened)).toEqual(['You up?', PLANTED]);
    expect(table(applied, 'phone_tweets').written).toBe(2);
  });

  it('with no key, stores it behind a zero-width space, cut to the bound after the prefix', async () => {
    (globalThis as any).GetConvar = (_name: string, fallback: string) => fallback;
    resetContentCipherForTests();
    const long = PLANTED + 'x'.repeat(MESSAGE_BODY_MAX);
    seedPlanted(long);

    const applied = await runImport('qb-phone', { apply: true });

    expect(table(applied, 'phone_messages').written).toBe(2);
    const stored = db.messages.map((m) => m.message);
    expect(stored[0]).toBe('You up?');
    expect(stored[1]).toBe(`\u200B${long}`.slice(0, MESSAGE_BODY_MAX));
    expect(stored[1]).toHaveLength(MESSAGE_BODY_MAX);
    expect(sealedKeyId(stored[1])).toBeNull();
  });

  it('never cuts a body through an emoji', async () => {
    seedQb();
    const body = 'a'.repeat(MESSAGE_BODY_MAX - 1) + '😀';
    db.source.set('phone_messages', [
      {
        id: 1,
        citizenid: 'CIT_A',
        number: '555-0002',
        messages: qbHistory([['24-9-2026', '21:04', 'CIT_A', body]])
      },
      {
        id: 2,
        citizenid: 'CIT_B',
        number: '555-0001',
        messages: qbHistory([['24-9-2026', '21:05', 'CIT_B', 'ok']])
      }
    ]);

    await runImport('qb-phone', { apply: true });

    const written = opened(db.messages.find((m) => m.citizenid === 'CIT_A')!);
    expect(written).toBe('a'.repeat(MESSAGE_BODY_MAX - 1));
    expect(written.length).toBeLessThanOrEqual(MESSAGE_BODY_MAX);
  });

  it('writes nothing sealed on a dry run', async () => {
    seedQb();
    await runImport('qb-phone', { apply: false });
    expect(db.messages).toHaveLength(0);
    expect(db.inserts).toBe(0);
  });

  // ─── MICA-340: the ledger's key for a message is built from its body ──────────────────────

  const BODIES = ['You up?', "Yeah, what's up", 'Meet at Legion'];
  const messageKeys = (): string[] =>
    db.ledger.filter((r) => r.source_table === 'phone_messages').map((r) => r.source_key);
  const keyFile = (): string => join(dir, 'content.key');
  const useKeys = (lines: string[]): void => {
    writeFileSync(keyFile(), `${lines.join('\n')}\n`);
    resetContentCipherForTests();
  };
  const noKey = (): void => {
    (globalThis as any).GetConvar = (_name: string, fallback: string) => fallback;
    resetContentCipherForTests();
  };
  const withKey = (): void => {
    (globalThis as any).GetConvar = (name: string, fallback: string) =>
      name === 'mica_content_key_file' ? keyFile() : fallback;
    resetContentCipherForTests();
  };
  const walk = (apply: boolean) => walkLedgerKeys({ apply, batch: 2, pause: async () => {} });

  it('keys a message’s ledger entry with the content key, never with its body', async () => {
    seedQb();
    const report = await runImport('qb-phone', { apply: true });

    // The same counts as without a key: both participants' copies still collapse to one.
    expect(table(report, 'phone_messages')).toMatchObject({ read: 8, written: 3 });
    expect(skipped(report, 'phone_messages')).toEqual({
      [SKIP.duplicateInSource]: 3,
      [SKIP.thinThread]: 2
    });
    const keys = messageKeys();
    expect(keys).toHaveLength(3);
    for (const key of keys) expect(key).toMatch(/^hmac:k1:[0-9a-f]{40}$/);
    for (const row of db.ledger) {
      for (const body of BODIES) expect(row.source_key).not.toContain(body);
    }
    // Only the body-keyed table: a thread's key is its pair, and stays readable.
    expect(db.ledger.find((r) => r.source_table === 'phone_messages#threads')?.source_key).toBe(
      'CIT_A|CIT_B'
    );

    const again = await runImport('qb-phone', { apply: true });
    expect(table(again, 'phone_messages').written).toBe(0);
    expect(skipped(again, 'phone_messages')[SKIP.alreadyImported]).toBe(6);
  });

  it('keeps the ordinal: two same-minute texts alike are two messages, on both rows', async () => {
    seedQb();
    const thread = qbHistory([
      ['24-9-2026', '21:04', 'CIT_A', 'ok'],
      ['24-9-2026', '21:04', 'CIT_A', 'ok']
    ]);
    db.source.set('phone_messages', [
      { id: 1, citizenid: 'CIT_A', number: '555-0002', messages: thread },
      { id: 2, citizenid: 'CIT_B', number: '555-0001', messages: thread }
    ]);

    const report = await runImport('qb-phone', { apply: true });

    expect(table(report, 'phone_messages')).toMatchObject({ read: 4, written: 2 });
    expect(skipped(report, 'phone_messages')).toEqual({ [SKIP.duplicateInSource]: 2 });
    expect(new Set(messageKeys()).size).toBe(2);
    const again = await runImport('qb-phone', { apply: true });
    expect(skipped(again, 'phone_messages')).toEqual({ [SKIP.alreadyImported]: 4 });
  });

  /** One text whose key is too long to store as it is: written before MICA-340 as SHA-1. */
  const LONG = 'a long one: ' + 'x'.repeat(80);
  const seedWithLong = (): void => {
    seedQb();
    const thread = qbHistory([
      ['24-9-2026', '21:04', 'CIT_A', 'You up?'],
      ['24-9-2026', '21:05', 'CIT_B', LONG]
    ]);
    db.source.set('phone_messages', [
      { id: 1, citizenid: 'CIT_A', number: '555-0002', messages: thread },
      { id: 2, citizenid: 'CIT_B', number: '555-0001', messages: thread }
    ]);
  };

  /** No re-key ever sends the raw key: it is compared by digest (oxmysql logs parameters). */
  const noBodyInUpdates = (): void => {
    for (const params of db.ledgerUpdates) {
      for (const value of params) {
        expect(String(value)).not.toContain('You up?');
        expect(String(value)).not.toContain('a long one');
      }
    }
  };

  it('a keyed re-import matches what was imported unkeyed, raw or SHA-1, and re-keys it once', async () => {
    noKey();
    seedWithLong();
    await runImport('qb-phone', { apply: true });
    const legacy = messageKeys();
    expect(legacy.filter((k) => k.startsWith('sha1:'))).toHaveLength(1);
    expect(legacy.filter((k) => k.includes('You up?'))).toHaveLength(1);

    withKey();
    // A dry run counts what it would re-key, once per entry though each is met twice, and
    // writes nothing.
    const dry = await runImport('qb-phone', { apply: false });
    expect(table(dry, 'phone_messages')).toMatchObject({ written: 0, rekeyed: 2 });
    expect(formatReport(dry)).toContain(
      '[micaimport]     2 ledger entries would be re-keyed to the active content key ' +
        '(their rows are counted above as already imported)'
    );
    expect(messageKeys()).toEqual(legacy);
    expect(db.ledgerUpdates).toHaveLength(0);

    const again = await runImport('qb-phone', { apply: true });
    expect(table(again, 'phone_messages')).toMatchObject({ written: 0, rekeyed: 2 });
    expect(skipped(again, 'phone_messages')).toEqual({ [SKIP.alreadyImported]: 4 });
    const keys = messageKeys();
    expect(keys).toHaveLength(2);
    for (const key of keys) expect(key).toMatch(/^hmac:k1:[0-9a-f]{40}$/);
    expect(db.ledgerUpdates).toHaveLength(2);
    noBodyInUpdates();
    // Only the body-keyed table: the thread entry keeps its readable pair key.
    expect(db.ledger.find((r) => r.source_table === 'phone_messages#threads')?.source_key).toBe(
      'CIT_A|CIT_B'
    );

    const third = await runImport('qb-phone', { apply: true });
    expect(table(third, 'phone_messages').rekeyed).toBeUndefined();
    expect(skipped(third, 'phone_messages')).toEqual({ [SKIP.alreadyImported]: 4 });
    expect(db.ledgerUpdates).toHaveLength(2);
  });

  it('micacrypt backfill keys the raw entries and leaves SHA-1 ones for the import to key', async () => {
    noKey();
    seedWithLong();
    await runImport('qb-phone', { apply: true });
    withKey();

    const dry = await walk(false);
    expect(dry).toMatchObject({ missing: false, rows: 2, raw: 1, hashed: 1, rewritten: 0 });
    expect(messageKeys().some((k) => k.includes('You up?'))).toBe(true);

    const applied = await walk(true);
    expect(applied).toMatchObject({ rows: 2, raw: 1, hashed: 1, rewritten: 1, raced: 0 });
    let keys = messageKeys();
    expect(keys.filter((k) => /^hmac:k1:[0-9a-f]{40}$/.test(k))).toHaveLength(1);
    expect(keys.filter((k) => k.startsWith('sha1:'))).toHaveLength(1);
    for (const key of keys) expect(key).not.toContain('You up?');
    noBodyInUpdates();
    expect(db.ledger.find((r) => r.source_table === 'phone_messages#threads')?.source_key).toBe(
      'CIT_A|CIT_B'
    );
    expect(formatLedgerKeys(applied, true)).toEqual([
      '[micacrypt] mica_import_ledger (message keys): 2 row(s) — active key 0, older keys 0, ' +
        'keyed 1 of 1 in clear, unkeyed SHA-1 1 (keyed only by a micaimport --apply re-run), ' +
        'changed mid-run, left for the next run 0.'
    ]);
    expect(await walk(true)).toMatchObject({ raw: 0, active: 1, hashed: 1, rewritten: 0 });

    // The import holds the raw key, so it keys the SHA-1 entry the backfill could not.
    const again = await runImport('qb-phone', { apply: true });
    expect(table(again, 'phone_messages')).toMatchObject({ written: 0, rekeyed: 1 });
    keys = messageKeys();
    for (const key of keys) expect(key).toMatch(/^hmac:k1:[0-9a-f]{40}$/);
    expect(await walk(false)).toMatchObject({ rows: 2, active: 2, hashed: 0, raw: 0 });
  });

  it('after a rotation, re-keys entries under the old key while it is listed, and refuses once it is gone', async () => {
    seedQb();
    await runImport('qb-phone', { apply: true });
    const k1 = readFileSync(keyFile(), 'utf8').trim();
    const k2 = `k2 ${randomBytes(32).toString('base64')}`;

    useKeys([k2, k1]);
    const status = await walk(false);
    expect(status).toMatchObject({ rows: 3, active: 0, older: { k1: 3 }, raw: 0 });
    expect(formatLedgerKeys(status, null).at(-1)).toBe(
      '[micacrypt] entries keyed with k1 match only while that key stays in the key file; a ' +
        'micaimport --apply re-run re-keys those whose source rows it still reads.'
    );

    // The old key gone before a re-import: nothing can match those entries, so --apply refuses
    // before reading or writing anything, and a dry run warns in the same words.
    useKeys([k2]);
    expect(formatLedgerKeys(await walk(false), null).at(-1)).toBe(
      '[micacrypt] the key file no longer holds k1, so those entries cannot be matched; ' +
        'micaimport --apply refuses to run until that key is back in the key file.'
    );
    const inserts = db.inserts;
    const refused = await runImport('qb-phone', { apply: true });
    expect(refused.tables).toEqual([]);
    expect(refused.refused).toContain("the key file does not hold 'k1'");
    expect(refused.refused).toContain("3 in phone_messages under 'k1'");
    expect(formatReport(refused)).toEqual([
      `[micaimport] qb-phone — REFUSED, nothing written: ${refused.refused}`
    ]);
    expect(db.inserts).toBe(inserts);
    expect(db.ledgerUpdates).toHaveLength(0);
    const warned = await runImport('qb-phone', { apply: false });
    expect(warned.warnings).toEqual([refused.refused]);
    expect(formatReport(warned)[1]).toBe(
      `[micaimport] WARNING, --apply would refuse: ${refused.refused}`
    );

    // Listed again, a re-import re-keys all three to k2; after that k1 can go.
    useKeys([k2, k1]);
    const rekeyed = await runImport('qb-phone', { apply: true });
    expect(table(rekeyed, 'phone_messages')).toMatchObject({ written: 0, rekeyed: 3 });
    for (const key of messageKeys()) expect(key).toMatch(/^hmac:k2:[0-9a-f]{40}$/);
    useKeys([k2]);
    const after = await runImport('qb-phone', { apply: true });
    expect(after.refused).toBeUndefined();
    expect(table(after, 'phone_messages').written).toBe(0);
    expect(skipped(after, 'phone_messages')[SKIP.alreadyImported]).toBe(6);
  });

  it('with no usable key, says so, and the import refuses rather than duplicating', async () => {
    seedQb();
    await runImport('qb-phone', { apply: true });
    noKey();

    expect(formatLedgerKeys(await walk(false), null).at(-1)).toBe(
      '[micacrypt] no usable content key is loaded, so the entries keyed with k1 cannot be ' +
        'matched; micaimport --apply refuses to run until the key file is back.'
    );
    const refused = await runImport('qb-phone', { apply: true });
    expect(refused.refused).toMatch(/^no usable content key is loaded, .* holds 'k1', restart/);
    expect(refused.tables).toEqual([]);
  });

  it('counts an entry whose keyed form is already in the ledger, and stops on any other failure without the key', async () => {
    noKey();
    seedQb();
    await runImport('qb-phone', { apply: true });
    withKey();
    const raw = db.ledger.find((r) => r.source_table === 'phone_messages')!;
    const keyed = keyForms('qb-phone', 'phone_messages', raw.source_key).store;
    db.ledger.push({ ...raw, id: db.nextId++, source_key: keyed });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const report = await walk(true);
    expect(report).toMatchObject({ raw: 3, rewritten: 2, collided: 1, active: 1 });
    expect(String(vi.mocked(console.error).mock.calls.at(-1))).not.toContain(raw.source_key);

    noKey();
    seedQb();
    db.ledger.length = 0;
    await runImport('qb-phone', { apply: true });
    withKey();
    const body = db.ledger.find((r) => r.source_table === 'phone_messages')!.source_key;
    dbMock.update.mockRejectedValueOnce(new Error(`ER_LOCK_WAIT_TIMEOUT: UPDATE … ['${body}']`));
    const failed = await walk(true).catch((error: unknown) => String(error));
    expect(failed).toContain('could not be written');
    expect(failed).not.toContain(body);
  });

  it('refuses to key the ledger with no key loaded, before reading it', async () => {
    noKey();
    await expect(walk(true)).rejects.toThrow('no content key is loaded');
  });
});

/**
 * A rekey refused by the ledger's unique key is a collision; anything else is a failure. Read off
 * the driver's line only: oxmysql's text carries both keys among the parameters, and a source
 * key is whatever the old phone resource stored, so it may say "duplicate entry" itself.
 */
describe('rekeyEntry: a collision is the driver’s word, not the parameters’', () => {
  const sql = 'UPDATE `mica_import_ledger` SET `source_key` = ? WHERE `id` = ?';

  it('answers collided for the unique key’s refusal, as oxmysql delivers it', async () => {
    dbMock.update.mockRejectedValueOnce(
      oxmysqlRejection(sql, ['new', 7], duplicateEntry('qb-new', 'source_key'))
    );
    await expect(rekeyEntry(7, 'old', 'new')).resolves.toBe('collided');
  });

  it('answers failed when only a parameter quotes the phrase', async () => {
    dbMock.update.mockRejectedValueOnce(
      oxmysqlRejection(
        sql,
        ["Duplicate entry 'x' for key 'y'", 7],
        'Lock wait timeout exceeded; try restarting transaction'
      )
    );
    await expect(rekeyEntry(7, 'old', "Duplicate entry 'x' for key 'y'")).resolves.toBe('failed');
  });
});

describe('toDate (MICA-519)', () => {
  it('reads an epoch of seconds or ms, as a number or a long digit string', () => {
    expect(toDate(1792888200)?.getTime()).toBe(1792888200000);
    expect(toDate('1792888200000')?.getTime()).toBe(1792888200000);
    expect(toDate('2026')?.getUTCFullYear()).toBe(2026);
  });

  it('answers null, never an Invalid Date, for an epoch past what a Date holds', () => {
    expect(toDate('9999999999999999')).toBeNull();
    expect(toDate(1e300)).toBeNull();
    expect(toDate('99999999999999999999999')).toBeNull();
  });
});
