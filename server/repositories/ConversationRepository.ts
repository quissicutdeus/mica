// SPDX-FileCopyrightText: 2025 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { SchemaRepository } from '../lib/defineService';
import type { Conversation, Participant } from '@mica/shared/types';
import { Database } from '../lib/Database';
import {
  contentContext,
  encryptedColumn,
  isSealed,
  openContent,
  openRows,
  sealRow,
  UNREADABLE_CONTENT
} from '../lib/contentCipher';
import { recencyEpoch, recencyTime, type RecencyCursor } from '../lib/payload';
import { PHONE_NUMBERS_TABLE } from '../lib/phoneNumbers';
import { isDuplicateKey } from '../lib/sqlErrors';
import { versionContext, writeVersioned } from '../lib/versions';
import { instantAs } from '../lib/instants';

/**
 * A conversation as the server holds it — the row, not what a phone is shown (MICA-339).
 *
 * `citizenid` is the creator and `participant_a`/`participant_b` are the two phone ids of a 1:1
 * (or a phone id and a line's `ext:` key). All three stay here: `conversationForReader` below is
 * the one place a row becomes the wire `Conversation`, and it names none of them.
 */
export interface ConversationRow {
  id: number;
  citizenid: string;
  is_group: boolean;
  name?: string | null;
  participant_a?: string | null;
  participant_b?: string | null;
  /** The number on the side of a 1:1 nobody is in any more (MICA-350); see the declaration. */
  absent_number?: string | null;
  status?: Conversation['status'];
  created_at: Date | string;
  updated_at: Date | string;
}

/**
 * `absent_number`'s width (MICA-350): `mica_phone_numbers.number`'s, where every number a release
 * copies comes from.
 */
export const ABSENT_NUMBER_MAX_LENGTH = 16;

/**
 * A number as `absent_number` may hold it, or null (MICA-350): trimmed, and refused rather than
 * cut when it is longer than the column. A cut number is a different number, and a write over the
 * width is a failed statement, which a release must never be over a number it cannot read.
 */
export const absentNumberFrom = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= ABSENT_NUMBER_MAX_LENGTH ? trimmed : null;
};

/**
 * Whether the reader is alone in a 1:1, over a membership already read: what `messages:send`
 * refuses a text into (MICA-349, read once with the send's other questions since MICA-367) and
 * what `conversations:get` names the absent side for (MICA-350).
 *
 * An active thread that is not a group and has no line side, where every live member is on the
 * reader's phone. `memberPhones` is the `device_id` of each live membership; a legacy one with no
 * phone id counts as somebody else, the side that refuses nothing it should not. An empty list is
 * not "alone": the reader's own membership is always in it, so an empty one is a list that was
 * never read.
 *
 * Two kinds of thread answer yes: a 1:1 the other side has left (since MICA-342 the side that
 * leaves unpairs it, and the side that stays keeps it readable), and a 1:1 started to a number
 * nobody holds. A group never does, even with one member left: an admin may add people back. A
 * line thread never does: a line is never a member, and its texts reach it through
 * `tellLineAbout`.
 */
export const aloneInOneToOne = (
  row: Pick<ConversationRow, 'is_group' | 'status' | 'participant_a' | 'participant_b'>,
  readerPhoneId: string,
  memberPhones: readonly (string | null | undefined)[]
): boolean =>
  !row.is_group &&
  (row.status ?? 'active') === 'active' &&
  !isLineSide(row.participant_a) &&
  !isLineSide(row.participant_b) &&
  Boolean(readerPhoneId) &&
  memberPhones.length > 0 &&
  memberPhones.every((phone) => phone === readerPhoneId);

/**
 * Whether this phone, in this citizen's hand, is a live member, over a membership already read
 * (MICA-367): the predicate the `messages` membership declaration gives `Repository.isMember` —
 * the citizen, the phone, and `left_at IS NULL` — asked of `findParticipants`' rows rather than
 * of the database, so a send reads its thread's members once.
 *
 * `findParticipants` reads live rows only; `left_at` is checked again here so the answer never
 * rests on which read produced the list. Compared exactly, where the database compares under the
 * column's collation (case and trailing space ignored): stricter, so it can refuse a member the
 * query would admit, never admit one it would refuse. Every value compared here was written by
 * the server, from the same source the caller's are read from. No citizen or no phone is never a
 * member: `isMember` with no phone would have asked about the citizen alone.
 */
export const isLiveMemberOn = (
  participants: readonly ParticipantRow[],
  citizenid: string,
  deviceId: string
): boolean =>
  Boolean(citizenid) &&
  Boolean(deviceId) &&
  participants.some(
    (row) => !row.left_at && row.citizenid === citizenid && row.device_id === deviceId
  );

/** What `messages:send` reads of a thread before it decides anything (MICA-367). */
export interface ThreadForSend {
  /** The sides `aloneInOneToOne` reads; null for an id that names no thread. */
  thread: Pick<ConversationRow, 'is_group' | 'status' | 'participant_a' | 'participant_b'> | null;
  /** Its live members, each with the number on its phone (`findParticipants`). */
  participants: ParticipantRow[];
}

/** The newest live message of a thread, as `findForPhone` carries it: still the sender's row. */
export interface LastMessageRow {
  message: string;
  created_at: Date | string;
  citizenid: string;
  external_sender: string | null;
}

/** `findForPhone`'s row: the thread, plus what only the reader's own membership can say. */
export interface ConversationListRow extends ConversationRow {
  unread_count?: number;
  archived_at?: Date | string | null;
  last_message?: LastMessageRow;
}

/**
 * A membership row as the server holds it (MICA-339). `citizenid` is the phone's owner (MICA-438)
 * and `device_id` is the phone; neither reaches another member. `phone_number` is the number on
 * that phone, read with the row — see `PARTICIPANT_NUMBER` for which number that is.
 */
export interface ParticipantRow {
  id: number;
  conversation_id: number;
  citizenid: string;
  device_id?: string | null;
  role: Participant['role'];
  status?: Participant['status'];
  last_read: Date | string;
  created_at: Date | string;
  left_at?: Date | string | null;
  updated_at: Date | string;
  phone_number?: string | null;
}

/**
 * The number a member is shown by: the one on **the phone that is in the thread** (MICA-339).
 *
 * It used to be the directory's number for the member's citizenid — the phone they are using
 * *now* — so a thread with a burner carried its holder's main number the moment they switched
 * back, and the reader's contacts named it. Now, in order:
 *
 * 1. The number row on this membership's phone (`device_id_unique`). Every phone a qb or
 *    standalone server has seen in use carries one (MICA-284).
 * 2. The citizen's legacy row, a number on no phone yet: a citizen whose phone has not been
 *    synced since the upgrade, which attaches it (MICA-439). A character has one phone
 *    (MICA-438), so their number *is* this phone's either way.
 * 3. Neither: null. On es_extended micaOS holds no numbers at all and the number lives on the
 *    character; `Conversations.get` asks the directory for those, and only there.
 *
 * A correlated read per member, each on a unique or leading key, over at most one page of
 * threads' members — the same bound the membership read already has.
 */
const PARTICIPANT_NUMBER =
  `COALESCE(` +
  `(SELECT n.\`number\` FROM \`${PHONE_NUMBERS_TABLE}\` n WHERE n.\`device_id\` = p.\`device_id\` LIMIT 1), ` +
  `(SELECT l.\`number\` FROM \`${PHONE_NUMBERS_TABLE}\` l ` +
  `WHERE l.\`citizenid\` = p.\`citizenid\` AND l.\`device_id\` IS NULL ORDER BY l.\`id\` LIMIT 1)` +
  `) AS phone_number`;

/**
 * `PARTICIPANT_NUMBER`'s second answer, a citizen's legacy number, with the citizen bound rather
 * than joined: what a release records when the leaving phone has no number row of its own.
 */
const LEGACY_NUMBER =
  `(SELECT l.\`number\` FROM \`${PHONE_NUMBERS_TABLE}\` l ` +
  `WHERE l.\`citizenid\` = ? AND l.\`device_id\` IS NULL ORDER BY l.\`id\` LIMIT 1)`;

/** The side of a pair that is a line's key, or null (MICA-275): a phone id never has the prefix. */
const lineSide = (a: unknown, b: unknown): string | null => {
  for (const side of [a, b]) {
    if (typeof side === 'string' && side.startsWith(LINE_KEY_PREFIX)) return side;
  }
  return null;
};

/**
 * `lineKeyOf` over a thread row already read (MICA-367): the line side of an active 1:1, or null
 * for a group, a thread no longer active, a thread with no line, or no row at all.
 */
export const lineKeyOfThread = (
  row: Pick<ConversationRow, 'is_group' | 'status' | 'participant_a' | 'participant_b'> | null
): string | null =>
  !row || row.is_group || (row.status ?? 'active') !== 'active'
    ? null
    : lineSide(row.participant_a, row.participant_b);

/** Whether one side of a 1:1 is a line rather than a phone (MICA-223). */
export const isLineSide = (side: unknown): boolean =>
  typeof side === 'string' && side.startsWith(LINE_KEY_PREFIX);

/**
 * The member of this thread who sent a message, as the `Participant.id` a reader can match.
 *
 * Null for a text from a line, whose row sits under the recipient's citizenid and so would
 * otherwise name the recipient, and for a sender no longer in the thread. Matched on the
 * citizen because a message row names no phone; one person with two phones in one group is the
 * one case that cannot be told apart, and the lower membership id answers it every time.
 */
export const senderIdOf = (
  participants: readonly ParticipantRow[],
  senderCitizenId: string,
  externalSender?: string | null
): number | null => {
  if (externalSender) return null;
  let found: number | null = null;
  for (const row of participants) {
    if (row.citizenid !== senderCitizenId || row.left_at) continue;
    const id = Number(row.id);
    if (found === null || id < found) found = id;
  }
  return found;
};

/**
 * A membership row as another member of the thread is shown it (MICA-339): its own id, its role
 * and timestamps, whether it is the reader's, and the number on its phone. Built field by field,
 * so a column added to the table later is not handed to every member by a spread.
 */
export const participantForReader = (
  row: ParticipantRow,
  readerCitizenId: string,
  readerPhoneId: string,
  phone: string | null = row.phone_number ?? null
): Participant => ({
  id: Number(row.id),
  conversation_id: Number(row.conversation_id),
  role: row.role,
  status: row.status,
  last_read: row.last_read,
  created_at: row.created_at,
  left_at: row.left_at ?? null,
  updated_at: row.updated_at,
  self: row.citizenid === readerCitizenId && row.device_id === readerPhoneId,
  phone
});

/** The inbox's preview of a thread's newest message, for one reader. */
export const lastMessageForReader = (
  row: LastMessageRow,
  readerCitizenId: string,
  participants: readonly ParticipantRow[]
): NonNullable<Conversation['last_message']> => ({
  message: row.message,
  created_at: row.created_at,
  external_sender: row.external_sender ?? null,
  mine: !row.external_sender && row.citizenid === readerCitizenId,
  sender_id: senderIdOf(participants, row.citizenid, row.external_sender)
});

/**
 * A conversation row as a member is shown it (MICA-339).
 *
 * Built field by field rather than spread, so the creator's citizenid, the pair's phone ids and
 * the generated pair key never leave — and neither does anything added to the table later.
 *
 * **A 1:1 between two phones carries no name.** The row's `name` was, until this ticket, the
 * directory's name for the number the creator dialled, and rows written then still hold it. The
 * phone never shows a 1:1 by that field anyway — it labels it from the reader's contacts for the
 * other member's number — so withholding it costs nothing and stops the stored name reaching a
 * later holder of either phone. A group keeps the name its members gave it, and a thread with a
 * line keeps the line's label, which is the only name it has.
 */
export const conversationForReader = (
  row: ConversationRow,
  extras: Partial<
    Pick<
      Conversation,
      'participants' | 'last_message' | 'unread_count' | 'participant_count' | 'archived_at'
    >
  > = {},
  /**
   * Who is in the thread, for `absent_number` (MICA-350): the reader's phone and every live
   * member's. Left out, the reply carries no `absent_number`, which is right for every answer
   * that is not about a thread the reader may be alone in.
   */
  presence?: { readerPhoneId: string; memberPhones: readonly (string | null | undefined)[] }
): Conversation => {
  const withLine = isLineSide(row.participant_a) || isLineSide(row.participant_b);
  const named = Boolean(row.is_group) || withLine;
  const now = new Date().toISOString();
  /**
   * The number of the side nobody is in any more, only to a member alone in a 1:1 (MICA-350).
   * A healthy pair's members carry their own numbers, a group has no other side, and a line's
   * thread is named by its label. `null`, not absent, when the thread qualifies and the number
   * could not be recorded, so the phone can tell "unknown" from "not this kind of thread".
   */
  const alone =
    presence !== undefined && aloneInOneToOne(row, presence.readerPhoneId, presence.memberPhones);
  return {
    id: Number(row.id),
    is_group: Boolean(row.is_group),
    ...(named && row.name ? { name: row.name } : {}),
    status: row.status ?? 'active',
    created_at: row.created_at ?? now,
    updated_at: row.updated_at ?? now,
    ...extras,
    ...(alone ? { absent_number: absentNumberFrom(row.absent_number) } : {})
  };
};

/**
 * One player's thread with a line, as a job line's inbox reads it (MICA-307): the thread, the
 * number on the player's phone, and its newest live message, opened.
 */
export interface LineThreadRow {
  conversation_id: number;
  /** The number on the thread's phone, or null when micaOS holds none for it (ESX). */
  from_number: string | null;
  /** The newest live message's own columns. */
  id: number;
  citizenid: string;
  message: string;
  external_sender: string | null;
  created_at: unknown;
}

/**
 * The width of one side of a 1:1 thread: a phone id, or a line's `ext:` key (MICA-223).
 *
 * Its own constant since MICA-289, when a citizenid's width started to depend on the
 * framework: these columns have held phone ids since MICA-282, not citizenids, so they keep
 * the 50 they always had rather than widening with the owner key on ESX for nothing. Here
 * rather than in `Conversations.ts` since MICA-275, so the line helpers below can use it;
 * that module re-exports it.
 */
export const PARTICIPANT_KEY_MAX_LENGTH = 50;

/**
 * What marks the far side of a thread as a line rather than a phone (MICA-223). Phone ids
 * are bare hex, so no phone id can start with it.
 */
export const LINE_KEY_PREFIX = 'ext:';

/**
 * A sender that is not a player (MICA-223): a business name, a registered line, or both.
 * At least one is present; `publicApi.ts` has refused the call otherwise.
 */
export interface LineSender {
  name: string | null;
  number: string | null;
  /**
   * False only for a line registered with `blockable: false` by the resource sending as it
   * (MICA-278) — `publicApi.ts` decides that, since only it knows the invoking resource.
   * Absent means blockable: a player who blocked `number` gets no live push from it.
   */
  blockable?: boolean;
}

/**
 * The far side of a thread with a line, in the pair columns' own terms.
 *
 * A 1:1 thread is keyed on two phone ids. A line has no phone, so it gets a key that cannot
 * collide with one -- phone ids are bare hex, this carries a prefix -- built from the number
 * when there is one, else the name. Two resources texting from the same number therefore
 * share a thread, which is what a player expects of a number, and the same name with no
 * number is one thread too. Cut to the pair column's width; a label that long is truncated in
 * the thread name as well.
 */
export const lineKey = (from: LineSender): string =>
  `${LINE_KEY_PREFIX}${(from.number ?? from.name ?? '').trim().toLowerCase()}`.slice(
    0,
    PARTICIPANT_KEY_MAX_LENGTH
  );

/** What the thread and every message in it are labelled with. `name` wins when both exist. */
export const lineLabel = (from: LineSender): string =>
  (from.name ?? from.number ?? '').trim().slice(0, 50);

/**
 * The thread between a phone and a line, created if it does not exist yet (MICA-223).
 *
 * One path for both directions (MICA-275): `Messages.sendFromLine` when the line texts first,
 * and `conversations:create` when the player does, so a player who texts a line and the line
 * texting back land in the same thread. The player is its only participant — a line has no
 * `players` row — and the pair columns carry the line.
 */
export const openLineThread = async (
  repo: Pick<
    ConversationRepository,
    'findExternalThread' | 'createConversation' | 'ensureLineParticipant'
  >,
  citizenid: string,
  deviceId: string,
  from: LineSender
): Promise<ConversationRow> => {
  const key = lineKey(from);
  const label = lineLabel(from);

  const existing = await repo.findExternalThread(deviceId, key);
  if (existing) {
    // A player who left this thread before leaving deleted it (MICA-275) would otherwise
    // get it back with no membership, and every send into it would be refused.
    await repo.ensureLineParticipant(existing.id, citizenid, deviceId);
    return existing;
  }

  const created: Partial<ConversationRow> = {
    citizenid,
    is_group: false,
    name: label,
    participant_a: deviceId,
    participant_b: key
  };
  let conversationId: number;
  try {
    conversationId = await repo.createConversation(created);
  } catch (error) {
    // Two texts from the same line in the same instant: `pair_key_unique` refused the
    // second. The first one's thread is the answer. `isDuplicateKey`, not `instanceof
    // Error`: oxmysql's rejection is an `Error` from its own resource, never this realm's, and its text embeds the label.
    const winner = isDuplicateKey(error) ? await repo.findExternalThread(deviceId, key) : null;
    if (!winner) throw error;
    // Still added: the winner may not have written its participant row yet, and
    // `ensureLineParticipant` is a no-op when it already has.
    await repo.ensureLineParticipant(winner.id, citizenid, deviceId);
    return winner;
  }
  await repo.ensureLineParticipant(conversationId, citizenid, deviceId);
  return { ...created, id: conversationId } as ConversationRow;
};

/**
 * Bespoke queries for conversations. The schema and both allowlists come from the
 * declaration in `services/Conversations.ts` via `defineService`.
 *
 * Most of the methods below read or join `mica_messages_participants`, which is why
 * this class exists: membership lives in a join table that the generic single-table
 * path cannot reach. The join table's DDL is declared as a child table on the
 * conversations app so the generated schema stays complete.
 */
export class ConversationRepository extends SchemaRepository<ConversationRow> {
  async createConversation(data: Partial<ConversationRow>): Promise<number> {
    return await this.create(data as ConversationRow);
  }

  /**
   * Rename a thread, as its admin, through the phone the admin's membership is on (MICA-339).
   *
   * **Who may rename: the thread's admin, on the phone in their hand.** That is the creator's
   * membership — `create` writes it as `admin` — on the phone the thread was started on. The
   * generic owner-scoped update this replaces asked `citizenid = ?` of the conversation row
   * alone, with no phone in it. A member who is not the admin is refused, as they always were.
   *
   * One statement, the membership predicate in its `WHERE`, so there is no window between asking
   * and writing. Named and on the repository because it writes without the row's own ownership
   * predicate (§2.9); the `EXISTS` is the authorization, with the citizen **and** the phone in
   * it, never the phone alone. `false` for a thread the caller is not the admin of, a deleted
   * one, and a name that did not change, which is what the generic update answered too.
   *
   * **Why not `updateUnscoped`**, which §2.9 names as the door for a privileged write. It
   * builds `UPDATE … WHERE id = ?` and takes no further predicate, so the admin check would
   * have to be a read before it: an `isMember`-style query, then the write. Between the two
   * the phone can change hands or the admin can leave, and the rename would land for someone
   * who no longer holds it. Keeping the check in the write's own `WHERE` is the stronger
   * guarantee, and widening `updateUnscoped` to carry one is a change to every repository's
   * core (`lib/Repository.ts`), not this one's. What `applyUpdate` would add is covered here:
   * the column is a literal (no payload key reaches the SQL), `assertWritableValue` applies the
   * column's own rule, and the name is sealed here (MICA-432) to the thread's `seal_key`, read
   * first and named in the write's `WHERE` too, so the value lands only on the row it was sealed
   * for.
   */
  async renameAsAdmin(
    conversationId: number,
    name: string,
    citizenid: string,
    deviceId: string
  ): Promise<boolean> {
    if (!citizenid || !deviceId) return false;
    this.assertWritableValue('name', name);
    const sealKey = await Database.scalar<string | null>(
      'SELECT seal_key FROM mica_messages_conversations WHERE id = ?',
      [conversationId]
    );
    if (typeof sealKey !== 'string' || sealKey === '') return false;
    const sealed = await sealRow('mica_messages_conversations', { seal_key: sealKey, name });
    const where = `c.id = ? AND c.seal_key = ? AND c.status = 'active'
          AND EXISTS (
              SELECT 1 FROM mica_messages_participants p
               WHERE p.conversation_id = c.id
                 AND p.citizenid = ? AND p.device_id = ?
                 AND p.role = 'admin' AND p.status = 'active' AND p.left_at IS NULL
          )`;
    const whereParams = [conversationId, sealKey, citizenid, deviceId];
    // The name it replaces is kept, sealed as it was (MICA-430).
    const renamed = await writeVersioned({
      table: 'mica_messages_conversations',
      alias: 'c',
      values: ['name'],
      context: versionContext('mica_messages_conversations', ['name'], true),
      hasUpdatedAt: true,
      where,
      whereParams,
      next: { name },
      reason: 'rename',
      editedBy: citizenid,
      set: { sql: 'c.name = ?', params: [sealed.name] }
    });
    return renamed.applied;
  }

  /**
   * Unpair a 1:1 thread that one of its phones is leaving, so the two can start a fresh one
   * (MICA-342).
   *
   * **Why.** `findOneToOne` matches a pair only while both phones are still in the thread, and
   * `pair_key_unique` holds the pair for as long as the row is `active`. A thread one side has
   * left (the non-admin `delete`) or been taken out of (a privacy delete purges the membership
   * row) stays active for the other side, so it kept the key that nothing would find again.
   * Every new thread between the two was then a duplicate key, which reached either player only
   * as "something went wrong". Nulling both pair columns makes the generated `pair_key` NULL.
   * The thread itself stays: the side still in it keeps it and every text in it, `active` and
   * readable, and the next 1:1 between the two phones is a new row.
   *
   * **Who may.** Only a live member, on a phone that is one side of this thread's pair, and only
   * on a 1:1 between two phones. The thread id, the leaving phone as `participant_a` or
   * `participant_b`, and the `EXISTS` over that citizen's live membership on that phone are all
   * in the `WHERE`. A thread id is never authorization, and a phone id only narrows a predicate
   * that already names the citizen (§2.9), so this cannot unpair a thread the caller is not in.
   * A thread with a line is never unpaired: `findExternalThread` finds it by these columns, and
   * leaving it deletes it instead (`Conversations.delete`). The leave calls this *before* the
   * membership goes, because afterwards there is no live row to authorize it. A privacy delete
   * goes through `releasePairsOf`, for the same reason, before the purge.
   *
   * **Why not `updateUnscoped`.** The reason is the same as for `renameAsAdmin`. That method
   * builds `UPDATE … WHERE id = ?` and takes no further predicate, so the check would have to be
   * a read before the write. Every column written is a literal, and no payload key reaches the
   * SQL. `updated_at` is pinned, so the other side's inbox is not reordered by something it
   * cannot see.
   *
   * **The leaving phone's number stays behind** (MICA-350), in `absent_number`, so the side
   * that stays still sees who the thread was with. It is the number that phone was shown by in
   * the thread, `PARTICIPANT_NUMBER`'s answer: its own number row, else the citizen's legacy
   * row, else `frameworkNumber`, which only es_extended passes because micaOS holds no numbers
   * there. Read in the same statement, so it cannot fail apart from the release, and NULL when
   * none of them answers. It is assigned before the pair columns are nulled, which MariaDB
   * evaluates left to right.
   *
   * `false` for a group, a line thread, a thread already unpaired, and a caller who is not a
   * live member on a side of the pair.
   */
  async releasePair(
    conversationId: number,
    citizenid: string,
    deviceId: string,
    frameworkNumber: string | null = null
  ): Promise<boolean> {
    if (!citizenid || !deviceId) return false;
    const line = `${LINE_KEY_PREFIX}%`;
    return await Database.update(
      `UPDATE mica_messages_conversations c
          SET c.absent_number = COALESCE(
                (SELECT n.\`number\` FROM \`${PHONE_NUMBERS_TABLE}\` n WHERE n.\`device_id\` = ? LIMIT 1),
                ${LEGACY_NUMBER},
                ?),
              c.participant_a = NULL, c.participant_b = NULL, c.updated_at = c.updated_at
        WHERE c.id = ? AND c.is_group = 0 AND c.status = 'active'
          AND (c.participant_a = ? OR c.participant_b = ?)
          AND c.participant_a NOT LIKE ? AND c.participant_b NOT LIKE ?
          AND EXISTS (
              SELECT 1 FROM mica_messages_participants p
               WHERE p.conversation_id = c.id
                 AND p.citizenid = ? AND p.device_id = ? AND p.left_at IS NULL
          )`,
      [
        deviceId,
        citizenid,
        absentNumberFrom(frameworkNumber),
        conversationId,
        deviceId,
        deviceId,
        line,
        line,
        citizenid,
        deviceId
      ]
    );
  }

  /**
   * `releasePair` for every 1:1 a citizen is still in, in one statement. It runs before a
   * privacy delete purges that citizen's memberships (MICA-342).
   *
   * The predicates are `releasePair`'s, with the citizen's live membership standing in for
   * the one thread id. The thread is an active 1:1 with no line side. The membership is the
   * citizen's, live, and on a phone that is one side of the thread's pair. There is no thread
   * id or phone id from a payload, because a privacy delete names neither. The citizenid is
   * the authenticated session's. `false` when the citizen is in no such thread.
   *
   * Each thread keeps the number of the citizen's phone in it, as `releasePair` keeps it
   * (MICA-350). The phone is the citizen's live membership on a side of that thread's pair, the
   * same membership the `WHERE` asks for. It runs before the purge, so the number rows are still
   * there to read.
   */
  async releasePairsOf(citizenid: string, frameworkNumber: string | null = null): Promise<boolean> {
    if (!citizenid) return false;
    const line = `${LINE_KEY_PREFIX}%`;
    return await Database.update(
      `UPDATE mica_messages_conversations c
          SET c.absent_number = COALESCE(
                (SELECT n.\`number\`
                   FROM mica_messages_participants mine
                   JOIN \`${PHONE_NUMBERS_TABLE}\` n ON n.\`device_id\` = mine.device_id
                  WHERE mine.conversation_id = c.id AND mine.citizenid = ? AND mine.left_at IS NULL
                    AND (mine.device_id = c.participant_a OR mine.device_id = c.participant_b)
                  LIMIT 1),
                ${LEGACY_NUMBER},
                ?),
              c.participant_a = NULL, c.participant_b = NULL, c.updated_at = c.updated_at
        WHERE c.is_group = 0 AND c.status = 'active'
          AND c.participant_a NOT LIKE ? AND c.participant_b NOT LIKE ?
          AND EXISTS (
              SELECT 1 FROM mica_messages_participants p
               WHERE p.conversation_id = c.id
                 AND p.citizenid = ? AND p.left_at IS NULL
                 AND (p.device_id = c.participant_a OR p.device_id = c.participant_b)
          )`,
      [citizenid, citizenid, absentNumberFrom(frameworkNumber), line, line, citizenid]
    );
  }

  /**
   * Everything `messages:send` asks of a thread before it writes, read once (MICA-367): the
   * thread's sides and its live members. Membership (`isLiveMemberOn`), "nobody else is in it"
   * (`aloneInOneToOne`), the reply's `sender_id` and the push's recipients are all answered from
   * this, where a send used to read the members three times and the thread once more.
   *
   * Two statements, sent together: the thread by its primary key, and `findParticipants`. Nothing
   * here is authorization by itself — the caller decides membership from it before anything else
   * is read or written, and refuses an id it is not a member of with the same answer whether or
   * not the thread exists.
   */
  async readForSend(conversationId: number): Promise<ThreadForSend> {
    const [thread, participants] = await Promise.all([
      Database.single<ThreadForSend['thread']>(
        `SELECT c.is_group, c.status, c.participant_a, c.participant_b
           FROM mica_messages_conversations c
          WHERE c.id = ?`,
        [conversationId]
      ),
      this.findParticipants(conversationId)
    ]);
    return { thread: thread ?? null, participants };
  }

  /**
   * `isParticipant` used to live here. It is now the inherited `Repository.isMember`,
   * derived from this service's `membership` declaration — same query, one definition, and
   * Messages no longer reaches into this class to authorize its own reads.
   */

  /**
   * Soft-delete a conversation for everyone in it.
   *
   * Privileged: the caller must have already confirmed the actor is an admin
   * participant. Named method rather than a raw unscoped update, because the
   * actor is not necessarily the row's `citizenid`.
   */
  async markDeletedByAdmin(conversationId: number): Promise<boolean> {
    return await this.updateUnscoped(conversationId, { status: 'deleted' });
  }

  /**
   * Put someone in a thread, unless they are already in it.
   *
   * The guarantee itself is the database's: `conversation_participant_unique` makes one
   * row per person per thread a constraint rather than a convention, so nothing — a
   * concurrent request included — can write a second one. This statement is what keeps
   * that constraint from surfacing as an error. A plain `INSERT` racing another would
   * raise a duplicate-key failure, which reaches a player as a failed action for what is
   * really a no-op; `NOT EXISTS` makes "already in the thread" the quiet outcome it
   * should be, and the index stays underneath as the thing that is actually load-bearing.
   *
   * It is one statement, so the check and the write cannot be prised apart the way a
   * `SELECT` followed by an `INSERT` in the service could be. The subquery is wrapped in a
   * derived table because MySQL otherwise refuses to re-read the table it is inserting
   * into (ER 1093); the wrapper forces it to materialise first.
   *
   * Without any of this, `participants: ["555-victim" x 500]` wrote 500 live rows for one
   * person, and `Messages.deliverToParticipants` then emitted 500 packets per message for
   * the life of the thread (MICA-153).
   *
   * `left_at IS NULL` is in the guard rather than the key because it is the liveness rule
   * every other query here uses; the key is the pair, which is stricter and is what the
   * table can actually enforce.
   *
   * Returns whether a row was actually written, so a caller can tell "added" from
   * "already in the thread".
   */
  async addParticipant(
    conversationId: number,
    citizenid: string,
    /** The phone the membership is on (MICA-282): the thread lives on the device. */
    deviceId: string,
    role: 'admin' | 'member' = 'member'
  ): Promise<boolean> {
    const query = `
            INSERT INTO mica_messages_participants
                (conversation_id, citizenid, device_id, role, left_at, status)
            SELECT ?, ?, ?, ?, NULL, 'active' FROM DUAL
            WHERE NOT EXISTS (
                SELECT 1 FROM (
                    SELECT 1 FROM mica_messages_participants
                    WHERE conversation_id = ? AND device_id = ? AND left_at IS NULL
                    LIMIT 1
                ) live
            )
        `;
    const insertId = await Database.insert(query, [
      conversationId,
      citizenid,
      deviceId,
      role,
      conversationId,
      deviceId
    ]);
    // A conditional insert that matched nothing reports an insert id of 0.
    return Boolean(insertId);
  }

  /**
   * The phone's live membership of a thread with a line, restored if it had left (MICA-275).
   *
   * Not `addParticipant` alone: `conversation_live_device` is on `(conversation_id,
   * live_device)` — the phone, on every row but an erased one — and holds a left row too, so
   * inserting a second row for a phone that left is a duplicate-key error rather than a rejoin.
   * A `left` row is reopened and re-pointed at the phone's owner; a phone with no row
   * at all gets one; a live row is left alone. `removed` and `moderated` are never reopened.
   *
   * An erased row is never reopened either, and holds no seat (MICA-428): it is what a delete
   * left, naming its real member, so the phone gets a row of its own beside it.
   *
   * Reached only from `openLineThread`, after `findExternalThread` matched this phone as one
   * side of the thread's pair columns, so it can only ever restore the phone the thread is
   * with. Named and privileged because it writes the row's citizenid, which no ownership
   * predicate could name first — always the phone's owner, since a resolve answers no other
   * citizen the phone (MICA-438).
   */
  async ensureLineParticipant(
    conversationId: number,
    citizenid: string,
    deviceId: string
  ): Promise<void> {
    // Not versioned (MICA-430 review): a membership's citizenid is always its phone's owner,
    // which nothing moves (MICA-436, MICA-438).
    const restored = await Database.update(
      `UPDATE mica_messages_participants SET left_at = NULL, status = 'active', citizenid = ?
        WHERE conversation_id = ? AND device_id = ? AND status = 'left' AND left_at IS NOT NULL`,
      [citizenid, conversationId, deviceId]
    );
    if (restored) return;
    await this.addParticipant(conversationId, citizenid, deviceId, 'member');
  }

  async removeParticipant(
    conversationId: number,
    citizenid: string,
    deviceId: string,
    status: string = 'removed'
  ) {
    // Find existing active session (left_at IS NULL) and close it
    // Status: 1=Active, -1=Moderated, 0=Left, 2=Removed
    const query = `
            UPDATE mica_messages_participants
            SET left_at = CURRENT_TIMESTAMP, status = ?
            WHERE conversation_id = ? AND citizenid = ? AND device_id = ? AND left_at IS NULL
        `;
    return await Database.update(query, [status, conversationId, citizenid, deviceId]);
  }

  /** A thread's live members, each with the number on its phone (`PARTICIPANT_NUMBER`). */
  async findParticipants(conversationId: number): Promise<ParticipantRow[]> {
    const query = `
            SELECT p.*, ${instantAs('p.last_read')}, ${instantAs('p.created_at')}, ${instantAs('p.left_at')},
                   ${instantAs('p.archived_at')}, ${instantAs('p.updated_at')},
                   ${PARTICIPANT_NUMBER}
            FROM mica_messages_participants p
            WHERE p.conversation_id = ? AND p.left_at IS NULL
        `;
    return await Database.query<ParticipantRow[]>(query, [conversationId]);
  }

  /**
   * Move this participant's read cursor to now.
   *
   * Scoped by citizenid and `left_at IS NULL`, so a player can only ever mark
   * their own membership read, and only while they are still in the thread.
   */
  async markRead(conversationId: number, citizenid: string, deviceId: string): Promise<boolean> {
    const query = `
            UPDATE mica_messages_participants
            SET last_read = CURRENT_TIMESTAMP
            WHERE conversation_id = ? AND citizenid = ? AND device_id = ? AND left_at IS NULL
        `;
    return await Database.update(query, [conversationId, citizenid, deviceId]);
  }

  /**
   * Archive or unarchive a thread for one participant.
   *
   * `left_at IS NULL` keeps a player who has left the thread from mutating a row they
   * no longer own a view of. No separate membership check is needed: a non-participant
   * matches no row and the update reports false.
   */
  async setArchived(
    conversationId: number,
    citizenid: string,
    deviceId: string,
    archived: boolean
  ): Promise<boolean> {
    const query = `
            UPDATE mica_messages_participants
            SET archived_at = ${archived ? 'CURRENT_TIMESTAMP' : 'NULL'}
            WHERE conversation_id = ? AND citizenid = ? AND device_id = ? AND left_at IS NULL
        `;
    return await Database.update(query, [conversationId, citizenid, deviceId]);
  }

  /**
   * Every live participant of every conversation named, in **one** query.
   *
   * This replaces a per-conversation query in `Conversations.get` that was 1+N in the size of
   * a player's own thread list — and that hard-coded `LEFT JOIN players`, a table es_extended
   * does not have, so the whole Messages list threw on ESX (MICA-197).
   *
   * **No join onto the framework's character table, deliberately.** Putting the name here
   * looks obviously right and is not: micaOS pins every column to `utf8mb4_unicode_ci` and
   * es_extended's `users.identifier` takes the server default, which from MariaDB 11.4 is
   * `utf8mb4_uca1400_ai_ci` — and a column-to-column comparison across two collations is
   * MySQL errno 1267 rather than a slow query. `FrameworkBridge`'s own note above
   * `findOfflineByCitizenIds` has the whole finding. So this returns the membership and
   * `Conversations.get` asks `PlayerDirectory` for the names, whose lookups compare against
   * bound parameters and are collation-coercible.
   *
   * `conversation_id` values are bound parameters; the only interpolation is the placeholder
   * list (§2.9). Ids are deduplicated first, so a caller cannot turn a list of repeats into a
   * wider `IN`.
   */
  async findParticipantsForConversations(
    conversationIds: readonly number[]
  ): Promise<ParticipantRow[]> {
    const ids = [...new Set(conversationIds)].filter((id) => Number.isInteger(id));
    if (ids.length === 0) return [];

    const placeholders = ids.map(() => '?').join(', ');
    const query = `
            SELECT p.*, ${instantAs('p.last_read')}, ${instantAs('p.created_at')}, ${instantAs('p.left_at')},
                   ${instantAs('p.archived_at')}, ${instantAs('p.updated_at')},
                   ${PARTICIPANT_NUMBER}
            FROM \`mica_messages_participants\` p
            WHERE p.\`conversation_id\` IN (${placeholders}) AND p.\`left_at\` IS NULL
        `;
    return await Database.query<ParticipantRow[]>(query, ids);
  }

  /**
   * A page of the caller's own threads, **most recently messaged first**.
   *
   * **Bounded, where it never used to be.** There was no `LIMIT` at all, and every row
   * carried two correlated subqueries — so the cost of opening Messages grew with the number
   * of threads a player had ever been in, forever. Keyset rather than an offset, matching
   * every other paged read in this repo: a conversation created while somebody is paging
   * shifts an offset and would make them see a row twice or not at all.
   *
   * **The keyset is compound, and that is MICA-211.** It used to be `c.id DESC`, which is a
   * different order from the one the inbox is displayed in — an old thread somebody texts
   * daily has a low id and a recent last message, so a page walked by id left it for a later
   * page while quieter, newer threads came first. That was survivable only because the page
   * was pinned at 200, above any real list, which is exactly the bound this removes. The sort
   * key is `COALESCE(m.created_at, c.updated_at)` — the last message's time, falling back to
   * the row's own for a thread nobody has written in yet, which is the same expression
   * `web/src/services/conversations.ts` derives `lastMessageAt` from, so the server's paging
   * order and the client's display order are the same order rather than two that agree by
   * luck. `c.id DESC` is the tiebreak: two threads can share a timestamp to the second, and
   * without it the boundary between one page and the next is not a position.
   *
   * **What it costs.** Ordering by an expression over a joined row cannot ride an index, so
   * this filesorts — over the caller's *own* threads, because the `me` join has already
   * narrowed the set to their membership before the sort. That is bounded by how many threads
   * one player is in, not by the table, which is why this stays preferable to denormalising a
   * `last_message_at` column onto the conversations table: that column would need maintaining
   * on every send and a backfill on every existing install, to buy an index on a set that is
   * already small.
   *
   * **One row more than the page is asked for and dropped**, the way `ServiceEndpoint` does
   * it, so `nextCursor` is exact rather than a `COUNT` or an inference the client makes from a
   * short page.
   *
   * **`participant_count` is gone from the SQL and is not lost.** It was the second
   * correlated subquery, counting exactly the rows `findParticipantsForConversations` now
   * returns for the same page; `Conversations.get` derives it from those instead. Nothing in
   * `web/` reads it, but the shape is kept so nothing outside this repo has to care.
   *
   * `unread_count` stays a subquery — it needs `me.last_read`, which only this join has in
   * scope — but it is now evaluated for one page rather than for a whole history.
   */
  async findForPhone(
    citizenid: string,
    /** The phone whose inbox this is (MICA-282) — beside the citizen, never instead (§2.9). */
    deviceId: string,
    page: { limit: number; cursor: RecencyCursor | null }
  ): Promise<{ rows: ConversationListRow[]; nextCursor: RecencyCursor | null }> {
    const params: unknown[] = [citizenid, deviceId];

    /**
     * Written once and used three times — the projection, the cursor predicate and the sort —
     * because the three disagreeing is the whole failure mode: a page boundary tested against
     * one expression and drawn by another skips rows silently.
     *
     * The instant, as epoch seconds, and never the column's wall time (MICA-489). MariaDB
     * reads a `timestamp` in the session's time zone and oxmysql hands it to JavaScript as that
     * wall time parsed in the FXServer process's zone, so a cursor built from the row and
     * compared against the column drifted by any difference between the two — and in a zone
     * with daylight saving, two instants an hour apart share one wall time. `UNIX_TIMESTAMP`
     * of a `timestamp` column is its stored value with no zone applied, taken per column
     * before the `COALESCE` so no conversion happens in between; the cursor is compared as
     * that number too (`recencyEpoch`). A filesort either way: nothing indexes a key across
     * two tables.
     */
    const sortKey = 'COALESCE(UNIX_TIMESTAMP(m.`created_at`), UNIX_TIMESTAMP(c.`updated_at`))';

    /**
     * Strictly past the last row the caller already holds, in the compound order: an earlier
     * timestamp, or the same timestamp and a lower id. `<`, never `<=`, on both halves.
     */
    const cursorClause =
      page.cursor === null ? '' : `AND (${sortKey} < ? OR (${sortKey} = ? AND c.\`id\` < ?))`;
    if (page.cursor !== null) {
      // `recencyCursor` refused any time that does not parse, so this is never null here; a
      // cursor built some other way is refused rather than bound as nothing.
      const at = recencyEpoch(page.cursor.time);
      if (at === null) throw new Error('findForPhone: cursor time is not a UTC datetime');
      params.push(at, at, page.cursor.id);
    }
    // One more than the page, so "is there another" is answered by the read rather than guessed.
    params.push(page.limit + 1);

    // Joined rather than EXISTS-filtered so the caller's own participant row
    // (`me`) is in scope — `me.last_read` is what makes unread_count computable. The count and
    // the preview read live rows only, as the thread does: a text an admin took down
    // (`moderated`) neither counts as unread nor previews (MICA-426).
    const query = `
            SELECT c.*, ${instantAs('c.created_at')}, ${instantAs('c.updated_at')},
            ${sortKey} as inbox_recency,
            (SELECT COUNT(*) FROM mica_messages unread
                WHERE unread.conversation_id = c.id
                AND unread.status = 'active'
                AND (unread.citizenid <> me.citizenid OR unread.external_sender IS NOT NULL)
                AND unread.created_at > me.last_read) as unread_count,
            m.message as last_message_text,
            ${instantAs('m.created_at', 'last_message_time')},
            m.citizenid as last_message_sender,
            m.external_sender as last_message_external,
            ${instantAs('me.archived_at', 'archived_at')}
            FROM mica_messages_conversations c
            JOIN mica_messages_participants me
                ON me.conversation_id = c.id
                AND me.citizenid = ?
                AND me.device_id = ?
                AND me.left_at IS NULL
            LEFT JOIN mica_messages m ON m.id = (
                SELECT id FROM mica_messages
                WHERE conversation_id = c.id AND status = 'active'
                ORDER BY created_at DESC LIMIT 1
            )
            WHERE c.status = 'active'
            ${cursorClause}
            ORDER BY ${sortKey} DESC, c.\`id\` DESC
            LIMIT ?
        `;
    const results = await Database.query<any[]>(query, params);

    const hasMore = results.length > page.limit;
    // The thread's own name is sealed to the thread (MICA-432): opened off the `seal_key` `c.*`
    // carries, which `conversationForReader` never hands on.
    const kept = openRows(
      'mica_messages_conversations',
      hasMore ? results.slice(0, page.limit) : results
    );

    // Map flat results to Conversation objects with nested last_message. The last message's
    // text is sealed at rest (MICA-165): opened here off the context the join already carries,
    // its sender's citizenid and this conversation's id.
    // Declared by `services/Messages.ts`, which every server that reads this has loaded; a
    // sealed value with no declaration to open it by reads as the padlock, never as ciphertext.
    const sealedMessage = encryptedColumn('mica_messages', 'message');
    const rows = kept.map(({ inbox_recency: _position, ...row }) => {
      const raw = row.last_message_text;
      const text =
        typeof raw !== 'string' || !isSealed(raw)
          ? raw
          : sealedMessage
            ? openContent(
                contentContext(sealedMessage, {
                  citizenid: row.last_message_sender,
                  conversation_id: row.id
                }),
                raw,
                `last of conversation ${row.id}`
              )
            : UNREADABLE_CONTENT;
      return {
        ...row,
        last_message_text: text,
        last_message: text
          ? {
              message: text,
              created_at: row.last_message_time,
              citizenid: row.last_message_sender,
              // A text from a line (MICA-223) is owned by the recipient's row but was not
              // written by them; the inbox reads this before it draws a "sent" tick.
              external_sender: row.last_message_external ?? null
            }
          : undefined
      };
    });

    /**
     * The last kept row's own position, which is where the next page starts.
     *
     * Read off the sort key itself, never off `last_message_time`/`updated_at`, which oxmysql
     * answers in the process's zone (MICA-489). A value this cannot read ends the list rather
     * than emitting a cursor the predicate above would not match — see `recencyTime`. `null`
     * is also what a page shorter than the limit answers, so the client is told the end rather
     * than inferring it from a short page and paying an empty request to find out.
     */
    const last = kept[kept.length - 1];
    const lastTime = last ? recencyTime(last.inbox_recency) : null;
    const nextCursor =
      hasMore && last && lastTime !== null ? { time: lastTime, id: Number(last.id) } : null;

    return { rows, nextCursor };
  }

  /**
   * After creating a pair thread, settle which one survives if two were created at once.
   *
   * **Why this is not a `NOT EXISTS` guard on the insert, like `addParticipant`'s.** A
   * conversation only becomes *a pair* once both participant rows exist, and those are
   * written after the conversation row. At the moment of the `INSERT` there is nothing for a
   * subquery to look at: the pair the guard would test for is a fact that does not exist
   * yet. So the check has to run afterwards, when both racers' membership is visible to each
   * other, and repair rather than prevent.
   *
   * **The deterministic part is what makes it safe.** Both racers ask the same question —
   * which is the lowest active pair id for these two people — so both get the same answer no
   * matter who asks first. Whoever is not that id stands down. Without the total order, two
   * racers each seeing the other would each defer, and both threads would be discarded.
   *
   * **It narrows the window; on its own it does not close it.** If both re-checks run before
   * either has written its participant rows, both still see only themselves and both
   * survive. That residue needed a uniquely-indexed pair key on the conversations table —
   * `pair_key_unique`, generated-column support in `defineService`, and a decided story for
   * duplicates already on live servers, all landed in MICA-161. The service's `create`
   * catches the duplicate-key error that index now throws for a genuinely simultaneous
   * insert and resolves it by looking the winner up, so this method's own remaining job is
   * the case *that* insert-level check cannot see: two inserts landing far enough apart to
   * both succeed (different pair-key commit timing) while still racing to be the pair's
   * canonical thread. What this removes on its own is the wide window between the service's
   * `findOneToOne` and its `create`, which spans two round trips and is where two people
   * opening a chat at the same moment actually collide.
   *
   * **Never discards anything that holds a message.** The reconciliation is only ever run
   * against a thread this request just created, but a message can in principle be written
   * into it in between, and losing one to a tidy-up is a worse bug than the duplicate. The
   * count is the condition, not an assertion.
   *
   * Returns the conversation the caller should use — its own id, or the older one it just
   * stood down in favour of.
   */
  async reconcilePairDuplicate(
    conversationId: number,
    /** The two phones of the pair (MICA-282). */
    phone1: string,
    phone2: string
  ): Promise<number> {
    const canonical = await Database.scalar<number | null>(
      `
            SELECT c.id
            FROM mica_messages_conversations c
            WHERE c.is_group = 0 AND c.status = 'active'
            AND EXISTS (
                SELECT 1 FROM mica_messages_participants p1
                WHERE p1.conversation_id = c.id AND p1.device_id = ? AND p1.left_at IS NULL
            )
            AND EXISTS (
                SELECT 1 FROM mica_messages_participants p2
                WHERE p2.conversation_id = c.id AND p2.device_id = ? AND p2.left_at IS NULL
            )
            ORDER BY c.id ASC
            LIMIT 1
        `,
      [phone1, phone2]
    );

    // No answer means the pair is not readable as a pair — a participant write that has not
    // landed, or a query that failed. Keep what was created rather than guess.
    if (typeof canonical !== 'number' || canonical === conversationId) return conversationId;

    const messages = await Database.scalar<number>(
      `SELECT COUNT(*) FROM mica_messages WHERE conversation_id = ? AND status NOT IN ('deleted', 'expired', 'erased')`,
      [conversationId]
    );
    if (Number(messages) > 0) return conversationId;

    await this.discardEmptyDuplicate(conversationId);
    return canonical;
  }

  /**
   * Soft-delete a thread this request created and then found to be a duplicate.
   *
   * A named method over `updateUnscoped` rather than a service-level bypass, per AGENTS.md
   * §2.9: the row does belong to the caller, but the predicate that matters here is "this is
   * the duplicate we just made", which is not an ownership question and is established by
   * `reconcilePairDuplicate` rather than by the caller.
   */
  private async discardEmptyDuplicate(conversationId: number): Promise<boolean> {
    return await this.updateUnscoped(conversationId, { status: 'deleted' });
  }

  /**
   * The live 1:1 thread between two **phones** (MICA-282), or null.
   *
   * Phones rather than people, so one person's two phones can each hold a thread with the
   * same contact.
   */
  /**
   * The thread between a phone and a line that is not a player (MICA-223).
   *
   * `findOneToOne` asks for two participant rows and a line has none: the only member of
   * such a thread is the phone. So the pair columns are the key here, in either order --
   * `pair_key_unique` is what guarantees there is at most one of them.
   */
  async findExternalThread(deviceId: string, externalKey: string): Promise<ConversationRow | null> {
    const rows = openRows(
      'mica_messages_conversations',
      await Database.query<ConversationRow[]>(
        `SELECT c.*, ${instantAs('c.created_at')}, ${instantAs('c.updated_at')}
           FROM mica_messages_conversations c
          WHERE c.is_group = 0 AND c.status = 'active'
            AND ((c.participant_a = ? AND c.participant_b = ?)
              OR (c.participant_a = ? AND c.participant_b = ?))
          LIMIT 1`,
        [deviceId, externalKey, externalKey, deviceId]
      )
    );
    return rows.length > 0 ? rows[0] : null;
  }

  /**
   * The line side of a thread, or null when the thread is not one with a line (MICA-275).
   *
   * A line's side of the pair carries the `ext:` prefix `Messages.lineKey` gives it, and a
   * phone id never does (bare hex), so the prefix alone says which side it is. Filtered on
   * `active` for the same reason `findExternalThread` is: a deleted thread is no longer the
   * line's thread.
   */
  async lineKeyOf(conversationId: number): Promise<string | null> {
    const rows = await Database.query<Pick<ConversationRow, 'participant_a' | 'participant_b'>[]>(
      `SELECT c.participant_a, c.participant_b
         FROM mica_messages_conversations c
        WHERE c.id = ? AND c.is_group = 0 AND c.status = 'active'
        LIMIT 1`,
      [conversationId]
    );
    const row = rows[0];
    return row ? lineSide(row.participant_a, row.participant_b) : null;
  }

  /**
   * Every thread between a phone and the line `externalKey` names, newest activity first, at
   * most `limit` of them (MICA-307: a job line's shared inbox). One statement.
   *
   * **`participant_b` alone.** `openLineThread` is the only writer of a line thread and always
   * puts the line's key in `participant_b` and the phone in `participant_a`; `findExternalThread`
   * checks both orders only defensively. One column is what an index can serve — an `OR` over
   * both would not — and `participant_b_status` serves it, so this reads the line's own threads
   * rather than every active thread on the server. `pair_key_unique` cannot: `LEAST`/`GREATEST`
   * puts the key first or second depending on the phone id.
   *
   * The newest message per thread is a correlated subquery that reads one entry of
   * `conversation_status_created` backward, with no sort: ordered by `created_at` (with the
   * implicit `id` as the tiebreak) because an `id` order cannot ride that key and filesorts
   * every thread's messages. A thread nobody has written a live message in is not in the inbox,
   * and a deleted or moderated message is never the one shown to staff. The player's number
   * joins `mica_phone_numbers` on `device_id_unique`. The text is opened off the row's own
   * citizenid and conversation (MICA-165), as `findByConversation` opens a page. Checked by
   * EXPLAIN against MariaDB 11 with 5,200 threads and 104,000 messages.
   */
  async findLineThreads(externalKey: string, limit: number): Promise<LineThreadRow[]> {
    const rows = await Database.query<LineThreadRow[]>(
      `SELECT m.conversation_id, n.number AS from_number,
              m.id, m.citizenid, m.message, m.external_sender, ${instantAs('m.created_at')}
         FROM mica_messages_conversations c
         JOIN mica_messages m ON m.id = (
              SELECT x.id FROM mica_messages x
               WHERE x.conversation_id = c.id AND x.status = 'active'
               ORDER BY x.created_at DESC, x.id DESC LIMIT 1)
         LEFT JOIN \`${PHONE_NUMBERS_TABLE}\` n ON n.device_id = c.participant_a
        WHERE c.participant_b = ? AND c.is_group = 0 AND c.status = 'active'
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT ?`,
      [externalKey, limit]
    );
    return openRows('mica_messages', rows);
  }

  /**
   * The player a line thread is with: its participant, preferring one still in it (MICA-307).
   * A player who left keeps their row, and `openLineThread` puts them back when the line
   * texts, which is what a reply to them does. Null for a thread with no participant at all.
   */
  async lineThreadPlayer(conversationId: number): Promise<string | null> {
    const row = await Database.single<{ citizenid: string } | null>(
      `SELECT p.citizenid FROM mica_messages_participants p
        WHERE p.conversation_id = ?
        ORDER BY (p.left_at IS NULL) DESC, p.id DESC
        LIMIT 1`,
      [conversationId]
    );
    return row?.citizenid ?? null;
  }

  async findOneToOne(phone1: string, phone2: string): Promise<ConversationRow | null> {
    const query = `
            SELECT c.*, ${instantAs('c.created_at')}, ${instantAs('c.updated_at')}
            FROM mica_messages_conversations c
            WHERE c.is_group = 0 AND c.status = 'active'
            AND EXISTS (
                SELECT 1 FROM mica_messages_participants p1
                WHERE p1.conversation_id = c.id AND p1.device_id = ? AND p1.left_at IS NULL
            )
            AND EXISTS (
                SELECT 1 FROM mica_messages_participants p2
                WHERE p2.conversation_id = c.id AND p2.device_id = ? AND p2.left_at IS NULL
            )
            LIMIT 1
        `;
    const result = openRows(
      'mica_messages_conversations',
      await Database.query<ConversationRow[]>(query, [phone1, phone2])
    );
    return result.length > 0 ? result[0] : null;
  }
}
