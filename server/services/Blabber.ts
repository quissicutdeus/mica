// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { PlayerFacingError } from '../lib/errors';
import { defineService } from '../lib/defineService';
import {
  ownedAccount,
  accountHasBlocked,
  accountsByHandle,
  accountsOwnedBy,
  HANDLE_PATTERN,
  maxPerApp
} from './Accounts';
// Media is a declared app; reuse its derived repository rather than a second instance, so
// the attachment-ownership check runs against the same allowlist Messages already uses.
import { media } from './Media';
import { Blab } from '@mica/shared/types';
import { pageBounds, requirePositiveInt, type PayloadNoun } from '../lib/payload';
import { defineContract } from '@mica/shared/contract';
import { s } from '@mica/shared/schema';
import { resolveOwnedAttachments } from '../lib/attachments';
import { Database } from '../lib/Database';
import { ERASED } from '../lib/statuses';
import { registerDependentRows } from '../lib/orphanSweep';
import { isDuplicateKey, traceOf } from '../lib/sqlErrors';
import {
  registerImportTarget,
  type AccountPlan,
  type ImportedAccount,
  type PostWrite
} from '../lib/import/targets';
import { appEventChannel } from '../lib/appEvents';
import { mentionedHandles, taggedTopics } from '@mica/shared/richText';
import { BlabberRepository } from '../repositories/BlabberRepository';
import { buildDeepLink } from '@mica/shared/deepLink';
import { isInlineImage } from '@mica/shared/imageSource';
import { defineSocialApp } from '../lib/socialApp';
import { INSTANT_OR_NOW, columnList, instantParam } from '../lib/instants';

/** The app id, which is also the handle namespace accounts are claimed in. */
const APP = 'blabber';

const EDIT_WINDOW_CONVAR = 'mica_blabber_edit_window';
const DEFAULT_EDIT_WINDOW = 900;

/**
 * How long after posting an author may still fix a typo, in seconds.
 *
 * One number, and it governs both halves of the rule: `access.editWindow` below turns it into
 * the recency predicate on the `UPDATE` that actually refuses a late edit (§2.9), and `create`
 * echoes the same value so the app hides its Edit button at the same moment the server stops
 * accepting the save.
 *
 * It used to be two numbers — a literal `900` in the declaration and this convar read per
 * request for the echo alone — so raising the convar moved the button without moving the rule,
 * which produced exactly the "a button that appears and then fails" the echo exists to prevent
 * (MICA-108).
 *
 * **Read once, here, at resource start**, so a change to the convar needs a restart. That is
 * forced rather than chosen: `defineService` resolves `access.editWindow` at declaration time,
 * and the alternative — widening the resolver to a per-request thunk — buys a live tunable for
 * a policy nobody adjusts mid-session, at the cost of a core API every service pays for.
 * `mica_notification_retention` makes the same deal, and the README says so for both.
 *
 * A non-numeric or non-positive value falls back to fifteen minutes rather than removing the
 * window: a typo in `server.cfg` should not make every Blab editable forever.
 */
const EDIT_WINDOW_SECONDS = ((): number => {
  if (typeof GetConvar !== 'function') return DEFAULT_EDIT_WINDOW;
  const raw = Number.parseInt(GetConvar(EDIT_WINDOW_CONVAR, String(DEFAULT_EDIT_WINDOW)), 10);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_EDIT_WINDOW;
})();

/**
 * Blabber: short public posts.
 *
 * The first table in this codebase whose rows are readable by players who do not own them, so
 * it is the first real consumer of nearly everything added for it — `read: 'public'` with
 * keyset paging, the `editWindow` predicate, `publicColumns` withholding `citizenid`, and the
 * shared accounts table.
 *
 * `citizenid` is the ownership anchor and never leaves the server. The **display** identity is
 * `account_id`, because a player may hold several accounts here and switch between them: if a
 * public read carried the citizenid, two deliberately-separate identities could be correlated
 * back to one person, which is the whole thing an alt exists to prevent.
 *
 * Ordered by `id DESC` like every paged read — see `PagingDefinition`. That is also what makes
 * an edit invisible to pagination: `id` never changes, so fixing a typo cannot move a post
 * under a reader mid-scroll.
 */

/**
 * Blabber's contract, declared here rather than in `shared/contracts/`.
 *
 * Blabber is `core: false`, and `shared/` is core — `sdk/coreBoundary.test.ts` refuses core any
 * mention of an app the Store installs, because an add-on is not in this repository and a core
 * file naming one works for what ships in-tree and silently does not for anybody else's. So an
 * add-on declares its contract in its own resource, beside the `defineService` call it belongs
 * to; this is the shape an external add-on writes, which is the point of it being here rather
 * than a special case.
 *
 * `update` and `delete` are **not** here. Editing and deleting a Blab ride the generic
 * ownership-scoped path, where the write allowlist and `access.editWindow` are what validate
 * them. Everything else this file registers by hand is below.
 *
 * None of these schemas is an authorization check. `ownedAccount` decides whether the acting
 * account belongs to the session and runs in every handler that takes one: an `account_id` is a
 * number in a payload, and nothing about a payload proves whose it is (§2.9).
 */
const page = {
  cursor: s.positiveInt().nullable().optional(),
  limit: s.positiveInt().optional()
};

export const blabberContract = defineContract({
  id: 'blabber',
  actions: {
    create: {
      input: s.object({
        account_id: s.positiveInt(),
        /**
         * `mica_blabber.body` is a varchar(280), and this is that number. It used to be
         * unbounded here and bounded only by the column, which in non-strict MySQL means a
         * post silently stored shorter than it was written.
         */
        body: s.string({ max: 280 }).optional(),
        reply_to: s.positiveInt().nullable().optional(),
        mouth_of: s.positiveInt().nullable().optional(),
        attachments: s.array(s.object({ photo_id: s.positiveInt() }), { max: 4 }).optional()
      })
    },

    ear: { input: s.object({ account_id: s.positiveInt(), blab_id: s.positiveInt() }) },
    unear: { input: s.object({ account_id: s.positiveInt(), blab_id: s.positiveInt() }) },

    /**
     * Counts for a page of posts. The ids are interpolated as a placeholder list, so the bound
     * is what stops one request asking for one enormous query — and the handler's own
     * `slice(0, 60)` meant a feed page longer than sixty silently answered nothing for its
     * tail. Refused past 200 now, which is far above any window the app renders.
     */
    engagement: { input: s.object({ ids: s.array(s.positiveInt(), { max: 200 }) }) },

    /** `account_id` is optional: a viewer with no claimed account sees the unfiltered feed. */
    feed: { input: s.object({ account_id: s.positiveInt().nullable().optional(), ...page }) },

    view: {
      input: s.object({
        id: s.positiveInt(),
        /** Only meaningful on an initial open, and only if it belongs to this subtree. */
        anchorId: s.positiveInt().nullable().optional(),
        ...page
      })
    },

    /** An empty `q` stays legal — clearing a search box is a real thing to do. */
    search: { input: s.object({ q: s.string({ max: 64 }), ...page }) },
    search_tags: { input: s.object({ q: s.string({ max: 32 }) }) },
    by_tag: { input: s.object({ tag: s.string({ min: 1, max: 32 }), ...page }) },
    trending_tags: { input: s.none() },

    profile: {
      input: s.object({
        account_id: s.positiveInt(),
        /**
         * Which half of a profile to page. `blabs` is what the app sends for the top-level
         * timeline; the handler tests for `replies` and everything else is the other tab, so
         * the pair is declared rather than a boolean invented here.
         */
        tab: s.enum(['blabs', 'replies']).optional(),
        viewer_account_id: s.positiveInt().nullable().optional(),
        ...page
      })
    },

    following: { input: s.object({ account_id: s.positiveInt(), ...page }) }
  }
});

export const blabber = defineService<Blab, typeof blabberContract>({
  contract: blabberContract,
  id: APP,
  app: APP,
  reportable: { label: 'Blab', previewColumn: 'body' },
  access: {
    read: 'public',
    write: 'owner',
    /**
     * Fifteen minutes to fix a typo, then the post freezes — `mica_blabber_edit_window`
     * seconds, in fact, since `EDIT_WINDOW_SECONDS` above is the one number behind both this
     * predicate and the window `create` reports to the UI. Read at resource start, so a change
     * takes effect on the next restart.
     */
    editWindow: EDIT_WINDOW_SECONDS
  },
  paging: { pageSize: 30, maxPageSize: 60 },
  statuses: ['active', 'deleted', 'moderated'],
  schema: {
    /**
     * Which of the author's identities posted this. Never client-writable: the create action
     * verifies the account belongs to the caller, and letting a generic update move a post
     * between accounts would let somebody reattribute their own words to an alt after the fact.
     */
    account_id: {
      type: 'int',
      notNull: true,
      clientWritable: false,
      clientFilterable: true,
      references: { table: 'mica_accounts', column: 'id' }
    },
    /**
     * 280 characters, enforced server-side from this declaration (§2.9).
     *
     * Nullable, because a plain mouth has nothing of its own to say. `create` enforces the
     * real rule — a Blab needs a body *or* something to mouth — which the DDL cannot express.
     */
    body: { type: 'string', length: 280, versioned: true },
    /**
     * The post this replies to, or null for a top-level Blab. Self-referencing rather than a
     * separate replies table: a reply is a Blab, and duplicating the shape would mean
     * duplicating the edit window, the moderation predicate and the paging.
     */
    reply_to: {
      type: 'int',
      // Set at create and never after: a generic update that could change it would let an
      // author re-parent their own words into somebody else's thread retroactively.
      clientWritable: false,
      clientFilterable: true,
      references: { table: 'mica_blabber', column: 'id' }
    },
    /**
     * The Blab this one repeats — a **mouth**.
     *
     * Self-referencing rather than its own table, for the same reason a reply is: a mouth *is*
     * a Blab. It gets the feed, the paging, the edit window and the moderation predicate for
     * free, and it appears in the timeline at its own `id` — which is when it was mouthed,
     * which is what a reader expects.
     *
     * With a body it is a quote; without one it is a plain repeat. Both fall out of the same
     * column rather than needing a second concept.
     */
    mouth_of: {
      type: 'int',
      clientWritable: false,
      clientFilterable: true,
      references: { table: 'mica_blabber', column: 'id' }
    },
    /**
     * The top-level ancestor of this Blab's reply chain, or null if this Blab is itself
     * top-level. Set once at create (below) from the parent's own `root_id` — never from a
     * walk up `reply_to`, and never mutated afterward. Same discipline as `reply_to` and
     * `mouth_of`: a self-reference fixed at creation, so "flatten this thread" and "find a
     * reply's top-level ancestor" are both a single indexed lookup rather than a recursive
     * query.
     */
    root_id: {
      type: 'int',
      clientWritable: false,
      clientFilterable: true,
      references: { table: 'mica_blabber', column: 'id' }
    },
    /**
     * `mouth_of` unless the row is `'deleted'`, `NULL` then: what `account_mouth_key` constrains
     * (MICA-330), so an account holds at most one mouth of a Blab that it has not deleted. The
     * technique is `phone_key`'s in `Contacts.ts`: a unique key never collides on `NULL`, so
     * every ordinary post and every deleted mouth passes it.
     *
     * Status by status, of the three `statuses` declares:
     * - `'active'` holds the slot. It is the mouth.
     * - `'moderated'` holds it too. A takedown is reversible — reopening the report puts the row
     *   back to the status its takedown replaced (`restoreTarget`, MICA-386), `'active'` for a
     *   mouth that was live — so a re-mouth in the meantime would make that restore a second
     *   live mouth, and the key would refuse the admin instead. A mouth its author had deleted
     *   goes back to `'deleted'`, freeing the slot again.
     * - `'deleted'` frees it: the author withdrew the mouth, and no action restores a deleted
     *   Blab, so mouthing it again is a new row at the top of the feed.
     *
     * Written as the statuses that free it — `deleted`, and since MICA-428 `expired` and
     * `erased`, hidden for good — rather than as a list of the statuses that hold, so a status
     * added to the enum later holds the slot until someone decides otherwise: a refused
     * re-mouth can be undone, two live mouths of one Blab cannot.
     *
     * **`0015_hidden_rows_are_kept` restates this expression**, frozen as it shipped, as
     * `0012_blabber_mouths_unique_while_live` did the one before it: change it here and a fresh
     * install and an upgraded one disagree, which the planner cannot see (it compares a generated
     * column by name only). A change is a new migration.
     *
     */
    mouth_key: {
      type: 'int',
      clientWritable: false,
      private: true,
      generatedAs:
        "CASE WHEN `status` NOT IN ('deleted', 'expired', 'erased') THEN `mouth_of` ELSE NULL END"
    }
  },
  /**
   * Declared explicitly rather than with the per-column `index: true`, which pairs a column
   * with `citizenid` — right for an owner-scoped table and dead weight here, because a public
   * read never filters by owner. These are the two reads the app actually makes: one account's
   * posts, and one post's replies.
   *
   * Single-column on purpose. InnoDB appends the primary key to every secondary index, so
   * `KEY account_id` *is* physically `(account_id, id)` — which is exactly what a profile feed
   * ordered by `id DESC` wants, with nothing further to declare.
   */
  indexes: [
    { name: 'account_id', columns: ['account_id'] },
    { name: 'reply_to', columns: ['reply_to'] },
    { name: 'root_id', columns: ['root_id'] },
    /**
     * One live mouth per account per Blab, enforced by the database.
     *
     * Safe as a unique index *because* MySQL permits many NULLs in one: `mouth_key` is `NULL`
     * on every ordinary post and on every deleted mouth, so this constrains the mouths an
     * author has not withdrawn, live or taken down. A find-then-insert would have a race two
     * rapid taps would find.
     *
     * It was `account_mouth` over `mouth_of` itself until MICA-330, which held the slot through
     * a soft delete; `0012_blabber_mouths_unique_while_live` replaces it on an existing install.
     */
    { name: 'account_mouth_key', columns: ['account_id', 'mouth_key'], unique: true }
  ],
  /**
   * Not a revive, and not needed: a deleted mouth's `mouth_key` is `NULL`, so mouthing the same
   * Blab again is a plain insert of a new row (MICA-330). A moderated mouth keeps its slot, so
   * its author is refused a re-mouth while the takedown stands. Reviving would be wrong besides.
   * The feed pages by `id DESC`, so a revived mouth would surface at the deleted one's place in
   * the timeline rather than at the top, and it would bring back the reactions and reports
   * filed against the deleted row's id.
   */
  uniqueAfterDelete: {
    optOut:
      "`mouth_key` is generated NULL only on a 'deleted' row, so a deleted mouth holds no key " +
      'and mouthing the same Blab again inserts a new row at the top of the feed. A moderated ' +
      'mouth keeps its key, so reopening its report restores it without a collision.'
  },
  /**
   * Ears. Pairs with a Mouth: one speaks, one listens. A child table rather than a service of
   * its own: it is Blabber's, not shared, and DDL-only keeps the generic CRUD off something
   * that only ever needs insert, delete and count. Uniqueness is the point of declaring it here
   * at all.
   */
  childTables: [
    {
      name: 'mica_blabber_ears',
      columns: {
        blab_id: {
          type: 'int',
          notNull: true,
          references: { table: 'mica_blabber', column: 'id' }
        },
        account_id: {
          type: 'int',
          notNull: true,
          references: { table: 'mica_accounts', column: 'id' }
        },
        /** The ear's account while it stands: what the one-ear key is over (MICA-429). */
        live_account: {
          type: 'int',
          generatedAs: "CASE WHEN `status` = 'active' THEN `account_id` ELSE NULL END"
        },
        /** `deleted` an un-ear, `erased` by a purge of the account (MICA-429). */
        status: {
          type: 'enum',
          values: ['active', 'deleted', ERASED],
          notNull: true,
          default: 'active'
        },
        created_at: { type: 'timestamp', notNull: true, defaultNow: true }
      },
      indexes: [
        { name: 'blab_live_account', columns: ['blab_id', 'live_account'], unique: true },
        { name: 'account_id', columns: ['account_id'] }
      ],
      uniqueAfterDelete: {
        optOut:
          'Kept, never deleted (MICA-429): the key is over a live-only copy that an ended row ' +
          'does not carry, so taking it back keeps the row and doing it again is a new row ' +
          'beside it. Never revived, which would overwrite the old one; the key only ever ' +
          'refuses a duplicate of a live row, which is what makes the insert idempotent.'
      }
    },
    /**
     * Hashtags. A child table for the same reason likes is one: it belongs to Blabber alone and
     * only ever needs insert and a keyword lookup, never the generic CRUD path.
     */
    {
      name: 'mica_blabber_tags',
      columns: {
        blab_id: {
          type: 'int',
          notNull: true,
          references: { table: 'mica_blabber', column: 'id' }
        },
        tag: { type: 'string', length: 32, notNull: true }
      },
      indexes: [
        { name: 'tag', columns: ['tag'] },
        { name: 'blab_id', columns: ['blab_id'] }
      ]
    },
    /**
     * Attachments. Mirrors `mica_messages_attachments` — `media_id` rather than a bare
     * base64 blob, so an attachment can be a photo, a video or a GIF without a second shape.
     * `citizenid` is carried for the same reason it is on the Messages table: the ownership
     * check in `resolveOwnedAttachments` runs before insert, but the row still needs to say
     * whose upload this was for any later moderation pass, even though a public read never
     * projects it back out (§10).
     */
    {
      name: 'mica_blabber_attachments',
      columns: {
        blab_id: {
          type: 'int',
          notNull: true,
          references: { table: 'mica_blabber', column: 'id' }
        },
        citizenid: {
          type: 'string',
          citizenId: true,
          notNull: true
        },
        media_id: {
          type: 'int',
          notNull: true,
          references: { table: 'mica_media', column: 'id' }
        }
      },
      indexes: [
        { name: 'blab_id', columns: ['blab_id'] },
        { name: 'citizenid', columns: ['citizenid'] },
        { name: 'media_id', columns: ['media_id'] }
      ]
    }
  ],
  /**
   * Both custom. `create` has to verify the account is the caller's before accepting a post.
   * `get` is replaced by the `feed` action below — the generic path has no way to filter out
   * accounts the viewer has blocked, since `ServiceEndpoint` never threads a caller identity
   * into a public read's `findAll` (§10's public-read reasoning stops at the ownership
   * predicate, which a public read does not have). A custom action already has `citizenid` in
   * hand, the same way `following` and `profile` do.
   */
  options: { disableCreate: true, disableGet: true },
  /**
   * Author hydration. Every read here returns rows the reader does not own, so the handle,
   * display name and avatar have to be joined on — see `BlabberRepository` for why the join
   * names its columns rather than selecting everything.
   */
  repositoryFactory: (resolved) => new BlabberRepository(resolved)
});

const app = blabber.app;

// An erased account's ears go with it (MICA-429), as its follows do.
registerDependentRows('mica_accounts', { table: 'mica_blabber_ears', columns: ['account_id'] });
const repo = blabber.repo as BlabberRepository;
const mediaRepo = media.repo;
const channel = appEventChannel(APP);

/**
 * Blabber's DMs (MICA-390): any two accounts may message, past the block and the rest the
 * service holds for every app. The notification is the sender's handle and the text, and opens
 * the thread, which Blabber keys on the peer's handle.
 */
defineSocialApp(APP, {
  dms: {
    canSend: () => true,
    notify: (from, text) => ({
      title: `@${from.handle}`,
      message: text.slice(0, 120),
      deepLink: buildDeepLink(APP, { dmHandle: from.handle })
    })
  }
});

/**
 * The declared page bounds, for the custom paged reads below. Non-null by construction: this is a
 * public read, and `defineService` throws for one without `paging` (§10).
 */
const paging = blabber.resolved.paging;
if (!paging) {
  throw new Error("defineService('blabber'): a public read must declare paging.");
}

/**
 * Notify every account mentioned in a Blab, once per owner.
 *
 * Handles resolve to accounts, and accounts to citizenids — several handles can belong to one
 * player, so the fan-out is deduplicated by owner rather than by handle. Being mentioned twice
 * in one post is one notification.
 *
 * Self-mentions are dropped: telling somebody they said their own name is noise.
 *
 * `pushMany` takes one `getAllPlayers()` snapshot for the whole set. Offline recipients are
 * skipped rather than queued — the row is written, so they get it from the ordinary fetch, which
 * is the rule §11.6 already states for message delivery.
 */
const notifyMentions = async (
  body: string,
  fromAccountId: number,
  fromHandle: string,
  blabId: number
): Promise<void> => {
  const handles = mentionedHandles(body).filter((handle) => handle !== fromHandle);
  if (handles.length === 0) return;

  // Through the Accounts resolver rather than a hand-written read of its table: the
  // `app = ? AND status = 'active'` predicate has one definition now (MICA-197).
  const rows = await accountsByHandle(handles.slice(0, 20), APP);

  /**
   * Dropped when the mentioned account has blocked the poster — the same reasoning as the DM
   * refusal: a block is meant to end contact, and a mention is a form of contact a block-list
   * screen has no other way to prevent.
   */
  const notBlocked = await Promise.all(
    rows.map(async (row) =>
      (await accountHasBlocked(row.id, fromAccountId)) ? null : row.citizenid
    )
  );
  const citizenids = [...new Set(notBlocked.filter((id): id is string => id !== null))];
  if (citizenids.length === 0) return;

  channel.pushMany(
    citizenids,
    'mention',
    { blab_id: blabId, handle: fromHandle },
    {
      notify: { type: 'info', title: `@${fromHandle} mentioned you`, message: body.slice(0, 120) },
      kind: 'mention',
      title: `@${fromHandle} mentioned you`,
      deepLink: buildDeepLink('blabber', { blabId })
    }
  );
};

/**
 * A Blab this caller may attach to: it exists and is visible.
 *
 * Shared by replies and mouths, because both point at another row and both have the same hole
 * if unchecked — attaching to a moderated Blab would resurrect removed content inside a thread
 * or a timeline.
 */
const visibleTarget = async (raw: unknown, what: PayloadNoun): Promise<Blab> => {
  const id = requirePositiveInt(raw, what);
  const target = await repo.findById(id);
  if (!target || target.status !== 'active') {
    throw new PlayerFacingError('That Blab is no longer available.', {
      key: 'server.blabber.blabGone'
    });
  }
  return target;
};

app.registerEvent('create', async (source, cbId, data, citizenid) => {
  // Trimmed, not capped: the contract already refused anything over the column's length, so
  // trimming can only ever shorten a body that already fits.
  const text = data.body?.trim() ?? '';

  /**
   * The account id arrives in the payload, and nothing about the payload proves it belongs to
   * the session that sent it (§2.9). Without this, a player could post as anyone's handle by
   * guessing an id.
   */
  const account = await ownedAccount(data.account_id, citizenid, APP);
  if (!account)
    throw new PlayerFacingError('That account is not yours to post from.', {
      key: 'server.blabber.notYoursToPost'
    });

  const replyParent =
    data.reply_to === undefined || data.reply_to === null
      ? null
      : await visibleTarget(data.reply_to, 'replyTarget');
  const replyTo = replyParent?.id ?? null;
  // Inherited, never walked: the parent is either top-level (root_id null, so it becomes the
  // root) or itself a reply (root_id already the true top-level ancestor, so it passes through
  // unchanged). Either way this is one lookup already in hand, not a second query.
  const rootId = replyParent === null ? null : (replyParent.root_id ?? replyParent.id);

  const mouthOf =
    data.mouth_of === undefined || data.mouth_of === null
      ? null
      : (await visibleTarget(data.mouth_of, 'mouthTarget')).id;

  const attachments = await resolveOwnedAttachments(data.attachments, citizenid, mediaRepo);

  /**
   * The rule the DDL cannot express: something to say, something to repeat, or something to
   * show.
   *
   * A mouth with a body is a quote; a mouth without one is a plain repeat; a Blab with an
   * attachment and no text is a picture post; a Blab with none of the three is nothing at all,
   * and would render as an empty row nobody can explain.
   */
  if (!text && mouthOf === null && attachments.length === 0) {
    throw new PlayerFacingError('A Blab needs something in it.', {
      key: 'server.blabber.emptyBlab'
    });
  }
  if (mouthOf !== null && replyTo !== null) {
    throw new PlayerFacingError('A Blab can reply or mouth, not both.', {
      key: 'server.blabber.replyOrMouth'
    });
  }

  try {
    const id = await repo.create({
      citizenid,
      account_id: account.id,
      body: text || null,
      reply_to: replyTo,
      mouth_of: mouthOf,
      root_id: rootId,
      attachments
    } as Partial<Blab> & { attachments: { photo_id: number }[] });

    /**
     * Fixed at creation, never re-extracted on edit — the 15-minute edit window (§10) is framed
     * as a typo fix, not a rewrite, and re-indexing on every edit would be work for a case this
     * app doesn't have.
     *
     * Never allowed to fail the post, same discipline as the mention notification just below:
     * the Blab is committed either way.
     */
    const tags = taggedTopics(text).slice(0, 20);
    if (tags.length > 0) {
      void Promise.all(
        tags.map((tag) =>
          Database.insert('INSERT INTO `mica_blabber_tags` (`blab_id`, `tag`) VALUES (?, ?)', [
            id,
            tag
          ])
        )
      ).catch((error) => console.error('[blabber] Tag indexing failed for', id, traceOf(error)));
    }

    /**
     * Tell whoever was mentioned.
     *
     * Derived with the **same tokenizer the UI renders with** (`@mica/shared/richText`), which is why
     * that file lives in `shared/` rather than under `web/`. Two definitions of "what counts as
     * a mention" is how you get one that highlights and never notifies.
     *
     * After the row is written, and never allowed to fail the post: the Blab is committed either
     * way, and the author should not see an error for something that already happened.
     */
    void notifyMentions(text, account.id, account.handle, id).catch((error) =>
      console.error('[blabber] Mention notification failed for', id, traceOf(error))
    );

    /**
     * The echo is shaped like a hydrated row, because the client prepends it straight into the
     * feed. Anything absent here renders blank until the next fetch — which is how mouthing
     * came to attach its quoted Blab client-side from whatever happened to be in the local
     * feed, and so showed nothing at all for a Blab mouthed from a profile or a thread.
     */
    // Resolved before the return so the mouthed target's own hydration (which does its own
    // queries) runs first — this keeps the two independent regardless of statement order below.
    const mouthedEcho = mouthOf === null ? null : await repo.findPublicById(mouthOf);
    const attachmentsById = await repo.findAttachmentsFor([id]);

    return {
      id,
      account_id: account.id,
      handle: account.handle,
      display_name: account.display_name ?? null,
      avatar: account.avatar ?? null,
      body: text || null,
      reply_to: replyTo,
      mouth_of: mouthOf,
      mouthed: mouthedEcho,
      attachments: attachmentsById.get(id) ?? [],
      status: 'active',
      /**
       * The same number the declaration above enforces, so the UI hides Edit exactly when the
       * server would start refusing the save. A courtesy, not the boundary — the predicate in
       * the `UPDATE` is what refuses a late edit (§2.9).
       *
       * Note for whoever wires the UI: compare against `Date.now()`, **not** `useClock()`. That
       * store is fed by the client's `setTime`, which is in-game time of day, and comparing a
       * row's `created_at` to it is nonsense.
       */
      editWindow: EDIT_WINDOW_SECONDS
    };
  } catch (error) {
    // The unique index refusing a second mouth of the same Blab. Translated, because the raw
    // driver text reaches a player's toast. `isDuplicateKey` reads the driver's own message
    // only: oxmysql's text embeds the parameters, and a quote's body may say "duplicate".
    if (mouthOf !== null && isDuplicateKey(error)) {
      // `{ cause }` is the constructor's ES2022 form; this repo's lib target is ES2021, so
      // the property is set directly instead — same effect, portable to the older lib.
      const already = new PlayerFacingError('You have already mouthed that.', {
        key: 'server.blabber.alreadyMouthed'
      });
      (already as PlayerFacingError & { cause?: unknown }).cause = error;
      throw already;
    }
    throw error;
  }
});

// A phone in hand, server-side: a post is published to everyone (MICA-339).
app.requirePhoneFor('create');

/**
 * Ear a Blab, as one of the caller's accounts.
 *
 * Insert-only; the unique index is what makes it idempotent rather than a read-then-write with
 * a race two rapid taps would find. A duplicate is reported as success, because from the
 * player's point of view the ear is exactly as applied as they wanted.
 */
app.registerEvent('ear', async (source, cbId, data, citizenid) => {
  const account = await ownedAccount(data.account_id, citizenid, APP);
  if (!account)
    throw new PlayerFacingError('That account is not yours.', { key: 'server.blabber.notYours' });

  const target = await visibleTarget(data.blab_id, 'blab');

  try {
    await Database.insert(
      'INSERT INTO `mica_blabber_ears` (`blab_id`, `account_id`) VALUES (?, ?)',
      [target.id, account.id]
    );
  } catch (error) {
    // `isDuplicateKey`, not `instanceof Error`: oxmysql's rejection is an `Error` from its own resource, never this realm's.
    if (!isDuplicateKey(error)) throw error;
  }
  return true;
});

app.registerEvent('unear', async (source, cbId, data, citizenid) => {
  const account = await ownedAccount(data.account_id, citizenid, APP);
  if (!account)
    throw new PlayerFacingError('That account is not yours.', { key: 'server.blabber.notYours' });

  const blabId = data.blab_id;
  // Scoped to the caller's own account, so a row id is not authorization to remove somebody
  // else's ear (§2.9). Kept, as `deleted` (MICA-429).
  await Database.update(
    "UPDATE `mica_blabber_ears` SET `status` = 'deleted' " +
      "WHERE `blab_id` = ? AND `account_id` = ? AND `status` = 'active'",
    [blabId, account.id]
  );
  return true;
});

/**
 * Reply, mouth and ear counts for a page of Blabs, plus what this player has already done.
 *
 * One batched read rather than three per row. A feed of thirty posts asking individually is
 * ninety round trips through NUI, and the counts are the part a reader notices missing.
 *
 * Not denormalised onto the Blab row, which was the alternative. An `ear_count` column is a
 * second copy of a fact the ears table already holds, and it drifts the first time an ear is
 * removed by a path that forgets to decrement — the same defect class as the invented storage
 * figure in `72b6d10`.
 */
const byId = (rows: { parent?: number; blab_id?: number; total: number }[]) =>
  new Map(rows.map((row) => [Number(row.parent ?? row.blab_id), Number(row.total)]));

app.registerEvent('engagement', async (source, cbId, data, citizenid) => {
  /**
   * Every id is validated and the list is bounded by the contract before any of it reaches
   * SQL — the ids are interpolated as a placeholder list, so an unbounded array is both an
   * injection-shaped risk and a way to ask for one enormous query (§2.9). Deduplicated here
   * rather than trimmed: a repeated id would otherwise add a placeholder and a bind parameter
   * for a row already named.
   */
  const ids = [...new Set(data.ids)];

  if (ids.length === 0) return {};

  const myAccountIds = (await accountsOwnedBy(citizenid, APP)).map((row) => row.id);

  const placeholders = ids.map(() => '?').join(', ');

  const [replies, mouths, ears] = await Promise.all([
    Database.query<{ parent: number; total: number }[]>(
      `SELECT \`reply_to\` AS parent, COUNT(*) AS total FROM \`mica_blabber\`
       WHERE \`reply_to\` IN (${placeholders}) AND \`status\` = 'active'
       GROUP BY \`reply_to\``,
      ids
    ),
    Database.query<{ parent: number; total: number; account_id: number }[]>(
      `SELECT \`mouth_of\` AS parent, COUNT(*) AS total FROM \`mica_blabber\`
       WHERE \`mouth_of\` IN (${placeholders}) AND \`status\` = 'active'
       GROUP BY \`mouth_of\``,
      ids
    ),
    Database.query<{ blab_id: number; total: number }[]>(
      `SELECT \`blab_id\`, COUNT(*) AS total FROM \`mica_blabber_ears\`
       WHERE \`blab_id\` IN (${placeholders}) AND \`status\` = 'active'
       GROUP BY \`blab_id\``,
      ids
    )
  ]);

  const myEars = myAccountIds.length
    ? await Database.query<{ blab_id: number }[]>(
        `SELECT \`blab_id\` FROM \`mica_blabber_ears\`
         WHERE \`blab_id\` IN (${placeholders}) AND \`status\` = 'active'
         AND \`account_id\` IN (${myAccountIds.map(() => '?').join(', ')})`,
        [...ids, ...myAccountIds]
      )
    : [];

  /**
   * "Mouthed by me" means what `account_mouth_key` means: a mouth that is not deleted
   * (MICA-330). A moderated one still holds the slot, so counting only `'active'` showed its
   * author a Blab as un-mouthed and then refused the mouth as "already mouthed". Only the
   * caller's own accounts are read, so this tells nobody but the author that their own
   * taken-down mouth exists; the public `mouths` count above stays live rows only.
   */
  const myMouths = myAccountIds.length
    ? await Database.query<{ mouth_of: number }[]>(
        `SELECT \`mouth_of\` FROM \`mica_blabber\`
         WHERE \`mouth_of\` IN (${placeholders})
         AND \`account_id\` IN (${myAccountIds.map(() => '?').join(', ')})
         AND \`status\` NOT IN ('deleted', 'expired', 'erased')`,
        [...ids, ...myAccountIds]
      )
    : [];

  const earedByMe = new Set(myEars.map((row) => row.blab_id));
  const mouthedByMe = new Set(myMouths.map((row) => row.mouth_of));

  const replyCounts = byId(replies);
  const mouthCounts = byId(mouths);
  const earCounts = byId(ears);

  const out: Record<number, unknown> = {};
  for (const id of ids) {
    out[id] = {
      replies: replyCounts.get(id) ?? 0,
      mouths: mouthCounts.get(id) ?? 0,
      ears: earCounts.get(id) ?? 0,
      earedByMe: earedByMe.has(id),
      mouthedByMe: mouthedByMe.has(id)
    };
  }
  return out;
});

/**
 * One account's public profile feed, split into Blabs and Replies.
 *
 * A custom action rather than the generic `get`, for one concrete reason: the two tabs are
 * `reply_to IS NULL` and `reply_to IS NOT NULL`, and the generic filter is equality. Null is now
 * handled (`{ reply_to: null }` emits `IS NULL`), which covers the Blabs tab — but there is no
 * equality that means "has a parent", and inventing a sentinel value for one caller would be
 * worse than fifteen lines here. A second app wanting this is when it gets generalised.
 *
 * Same keyset shape as every paged read — `id DESC`, cursor is the last id delivered, and
 * `nextCursor: null` means the end — because a client that has to page two different ways is a
 * client that will get one of them wrong.
 */
/**
 * The page bounds every paged read here shares, from the declaration above rather than from two
 * numbers retyped.
 *
 * `defineService` clamps the generic `get` inside `ServiceEndpoint`; a custom action does its own
 * paging and so has to clamp its own. This lived here as a local helper until the accounts
 * service's follower lists needed the same thing, at which point copying it a third time was the
 * wrong move — it is `pageBounds` in `lib/payload.ts` now.
 */
const pageOf = (body: { cursor?: number | null; limit?: number }) => pageBounds(body, paging);

/**
 * The public feed — every account's top-level Blabs, newest first. Supersedes the generic
 * `get` (`options.disableGet: true` above), because the generic path has no caller identity to
 * filter blocked accounts with: `ServiceEndpoint` never threads one into a public read's
 * `findAll`, and a public read has no ownership predicate for a `repositoryFactory` override
 * to hook. `following` already needed exactly this shape for its own subquery.
 *
 * `account_id` is optional. A viewer with no claimed account yet (or none supplied) sees the
 * unfiltered feed — the same thing the generic `get` always returned — and the block filter
 * only ever narrows what an authenticated viewer sees, never what an anonymous read returns.
 */
app.registerEvent('feed', async (source, cbId, data, citizenid) => {
  const { limit, cursor } = pageOf(data);

  const viewer =
    data.account_id === undefined || data.account_id === null
      ? null
      : await ownedAccount(data.account_id, citizenid, APP);

  const projection = columnList(blabber.resolved, blabber.resolved.publicColumns);
  const cursorClause = cursor === null ? '' : ' AND `id` < ?';
  const blockClause = viewer
    ? " AND `account_id` NOT IN (SELECT `blocked_account_id` FROM `mica_account_blocks` WHERE `blocker_account_id` = ? AND `status` = 'active')"
    : '';

  const params: unknown[] = [];
  if (viewer) params.push(viewer.id);
  if (cursor !== null) params.push(cursor);
  params.push(limit + 1);

  const rows = await Database.query<Blab[]>(
    `SELECT ${projection} FROM \`mica_blabber\`
     WHERE \`status\` = 'active' AND \`reply_to\` IS NULL${blockClause}${cursorClause}
     ORDER BY \`id\` DESC
     LIMIT ?`,
    params
  );

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return {
    rows: await repo.hydrate(page),
    nextCursor: hasMore ? page[page.length - 1].id : null
  };
});

/**
 * The one way to open a Blab. Every entry point — a feed tap, a search result, a tag tap, a
 * deep link — calls this and gets the same flattened screen: the root, then every reply at any
 * depth, `id DESC`, keyset-paged.
 *
 * Supersedes the earlier single-row `blab` action: that one answered "what is this row," which
 * left `Thread.svelte` making a second call for its direct replies and had no way to reach a
 * reply's own top-level ancestor at all.
 */
app.registerEvent('view', async (source, cbId, data) => {
  const id = data.id;
  const { limit, cursor } = pageBounds(data, paging);

  const requested = await repo.findById(id);
  if (!requested || requested.status !== 'active') {
    return { root: null, replies: [], nextCursor: null };
  }

  const rootId = requested.root_id ?? requested.id;
  // Always through the public projection, never the raw `requested` row: `findById` is
  // `SELECT *` and carries `citizenid`, and the id-is-already-the-root case (every feed tap,
  // every top-level deep link) used to hand that row straight back over the wire.
  const root = await repo.findPublicById(rootId);
  if (!root) return { root: null, replies: [], nextCursor: null };

  /**
   * `anchorId` only means anything as an initial open (no cursor) and only when it genuinely
   * belongs to this subtree — a payload value naming an unrelated Blab is not proof it applies
   * here (§2.9). `findById` rather than a second `findFlattenedPage` call: this only needs to
   * know the row exists and shares this root, not its hydrated shape.
   */
  const candidate = data.anchorId;
  let anchorId: number | null = null;
  if (cursor === null && candidate !== undefined && candidate !== null) {
    const owns = await repo.findById(candidate);
    if (owns && owns.status === 'active' && (owns.id === rootId || owns.root_id === rootId)) {
      anchorId = candidate;
    }
  }

  const page = await repo.findFlattenedPage(rootId, { limit, cursor, anchorId });

  // `findFlattenedPage` returns `{ rows, nextCursor }` — the generic paging shape every other
  // reader in this file uses. Renamed to `replies` here rather than spread, since `rows` next to
  // `root` reads as "which rows," and this reply is the one place in the app that answers "the
  // root, and everything under it" as two distinctly-named things.
  // `root` came from `findPublicById`, which already hydrates internally — a second `hydrate`
  // call here would be redundant work on an already-complete row.
  return {
    root,
    replies: page.rows,
    nextCursor: page.nextCursor
  };
});

/**
 * Body search. Unlike the feed and Following, replies are included: a search answers "what was
 * said," not "what was said at the top level" — a matched reply opens through `view` like
 * everything else, landing on its flattened root screen.
 */
app.registerEvent('search', async (source, cbId, data) => {
  const q = data.q;
  const { limit, cursor } = pageBounds(data, paging);

  const projection = columnList(blabber.resolved, blabber.resolved.publicColumns);
  const cursorClause = cursor === null ? '' : ' AND `id` < ?';
  const like = `%${q}%`;

  const params: unknown[] = [like];
  if (cursor !== null) params.push(cursor);
  params.push(limit + 1);

  const rows = await Database.query<Blab[]>(
    `SELECT ${projection} FROM \`mica_blabber\`
     WHERE \`status\` = 'active' AND \`body\` LIKE ?${cursorClause}
     ORDER BY \`id\` DESC
     LIMIT ?`,
    params
  );

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return { rows: await repo.hydrate(page), nextCursor: hasMore ? page[page.length - 1].id : null };
});

/**
 * Tag-name autocomplete for the Tags search segment.
 *
 * Not keyset-paged: a tag-name search answers a bounded autocomplete list, not a feed a player
 * scrolls to the bottom of. Twenty rows is generous for a dropdown and cheap for the index scan
 * this LIKE-prefix query runs against.
 */
app.registerEvent('search_tags', async (source, cbId, data) => {
  const q = data.q;

  const rows = await Database.query<{ tag: string; uses: number }[]>(
    `SELECT \`tag\`, COUNT(*) AS uses FROM \`mica_blabber_tags\`
     WHERE \`tag\` LIKE ?
     GROUP BY \`tag\`
     ORDER BY uses DESC
     LIMIT 20`,
    [`${q}%`]
  );

  return { rows, nextCursor: null };
});

/**
 * Blabs carrying one exact tag — the shared landing spot for a Tags-search result, an inline
 * `#tag` tap, and a trending-chip tap. Exact match, never a substring: `#car` must not surface
 * `#cars` or `#carpet`.
 */
app.registerEvent('by_tag', async (source, cbId, data) => {
  const tag = data.tag.trim();
  if (!tag)
    throw new PlayerFacingError('A tag is required.', { key: 'server.blabber.tagRequired' });

  const { limit, cursor } = pageBounds(data, paging);
  const projection = columnList(blabber.resolved, blabber.resolved.publicColumns, 'b');
  const cursorClause = cursor === null ? '' : ' AND b.`id` < ?';

  const params: unknown[] = [tag.toLowerCase()];
  if (cursor !== null) params.push(cursor);
  params.push(limit + 1);

  const rows = await Database.query<Blab[]>(
    `SELECT ${projection} FROM \`mica_blabber_tags\` t
     JOIN \`mica_blabber\` b ON b.\`id\` = t.\`blab_id\`
     WHERE t.\`tag\` = ? AND b.\`status\` = 'active'${cursorClause}
     ORDER BY b.\`id\` DESC
     LIMIT ?`,
    params
  );

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return { rows: await repo.hydrate(page), nextCursor: hasMore ? page[page.length - 1].id : null };
});

/**
 * A bounded snapshot, not a list a player pages through — no cursor.
 *
 * Recomputed per request rather than cached: a windowed aggregate over an indexed range is not
 * the per-row denormalized count AGENTS.md's "Blabber is the worked example" section warns
 * against.
 */
app.registerEvent('trending_tags', async () => {
  return await Database.query<{ tag: string; uses: number }[]>(
    `SELECT t.\`tag\`, COUNT(*) AS uses
     FROM \`mica_blabber_tags\` t
     JOIN \`mica_blabber\` b ON b.\`id\` = t.\`blab_id\`
     WHERE b.\`status\` = 'active' AND b.\`created_at\` > NOW() - INTERVAL 48 HOUR
     GROUP BY t.\`tag\`
     ORDER BY uses DESC
     LIMIT 10`
  );
});

app.registerEvent('profile', async (source, cbId, data, citizenid) => {
  const accountId = data.account_id;
  const repliesOnly = data.tab === 'replies';

  const { limit, cursor } = pageOf(data);

  /**
   * Optional, and checked the same way `following`'s and `follows`'s viewer is: an absent or
   * unowned viewer just means an unfiltered read, since viewing a profile is not a privileged
   * act. One-directional — this filters what *the viewer* sees when they have blocked the
   * profile's account, never the reverse.
   */
  const viewer =
    data.viewer_account_id === undefined || data.viewer_account_id === null
      ? null
      : await ownedAccount(data.viewer_account_id, citizenid, APP);
  const viewerBlocksAuthor = viewer ? await accountHasBlocked(viewer.id, accountId) : false;

  /**
   * Every identifier here is a literal in this file and every value is bound — the account id,
   * the cursor and the limit all arrive from a NUI payload (§2.9). `publicColumns` is what the
   * projection comes from, so `citizenid` cannot leak: on a profile it would be the single most
   * useful field for correlating an alt back to its owner.
   */
  const projection = columnList(blabber.resolved, blabber.resolved.publicColumns);
  const parentClause = repliesOnly ? 'IS NOT NULL' : 'IS NULL';
  const cursorClause = cursor === null ? '' : ' AND `id` < ?';

  // A viewer who has blocked this account sees an empty profile rather than a filtered one —
  // there is nothing left to page through once every post is excluded, and a partial timeline
  // would be a stranger fact to explain than an empty one.
  if (viewerBlocksAuthor) {
    return { rows: [], nextCursor: null };
  }

  const params: unknown[] = [accountId];
  if (cursor !== null) params.push(cursor);
  params.push(limit + 1);

  const rows = await Database.query<Blab[]>(
    `SELECT ${projection} FROM \`mica_blabber\`
     WHERE \`account_id\` = ? AND \`status\` = 'active' AND \`reply_to\` ${parentClause}${cursorClause}
     ORDER BY \`id\` DESC
     LIMIT ?`,
    params
  );

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return {
    /**
     * Through the same hydration the generic read uses, so the two feeds cannot disagree about
     * what an author looks like. Hydrated after slicing: the probe row exists only to answer
     * "is there more" and is never returned.
     */
    rows: await repo.hydrate(page),
    nextCursor: hasMore ? page[page.length - 1].id : null
  };
});

/**
 * The feed of accounts one of the caller's accounts follows.
 *
 * A custom action rather than the generic `get`, and unavoidably so: the generic filter compares
 * a column to a value and this needs a set the database has to look up. The shape is otherwise
 * identical to every other paged read — `id DESC`, cursor is the last id delivered, `nextCursor:
 * null` means the end — because a client paging two different ways is a client that will get one
 * of them wrong.
 *
 * Scoped to **one** account rather than every account the player holds, which is the whole point
 * of holding several: a main and an alt follow different people, so switching accounts changes
 * the feed. `ownedAccount` is what makes that safe, since the id arrives in the payload (§2.9).
 *
 * `IN (subquery)` rather than a join, for two reasons. A join would emit one row per matching
 * follow row, so a duplicate follow — which the unique index prevents, but which the query should
 * not depend on — would duplicate a post; and the projection below names bare columns from
 * `publicColumns`, which stay unambiguous only while one table is in the FROM.
 *
 * Top-level only, like the public feed: a timeline with replies mixed in shows half a
 * conversation with no way to see what it was replying to.
 */
app.registerEvent('following', async (source, cbId, data, citizenid) => {
  const viewer = await ownedAccount(data.account_id, citizenid, APP);
  if (!viewer)
    throw new PlayerFacingError('That account is not yours.', { key: 'server.blabber.notYours' });

  const { limit, cursor } = pageOf(data);

  const projection = columnList(blabber.resolved, blabber.resolved.publicColumns);
  const cursorClause = cursor === null ? '' : ' AND `id` < ?';

  const params: unknown[] = [viewer.id, viewer.id];
  if (cursor !== null) params.push(cursor);
  params.push(limit + 1);

  const rows = await Database.query<Blab[]>(
    `SELECT ${projection} FROM \`mica_blabber\`
     WHERE \`account_id\` IN (
       SELECT \`followee_account_id\` FROM \`mica_account_follows\`
       WHERE \`follower_account_id\` = ? AND \`status\` = 'active'
     )
     AND \`account_id\` NOT IN (
       SELECT \`blocked_account_id\` FROM \`mica_account_blocks\` WHERE \`blocker_account_id\` = ?
         AND \`status\` = 'active'
     )
     AND \`status\` = 'active' AND \`reply_to\` IS NULL${cursorClause}
     ORDER BY \`id\` DESC
     LIMIT ?`,
    params
  );

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return {
    rows: await repo.hydrate(page),
    nextCursor: hasMore ? page[page.length - 1].id : null
  };
});

// ─── micaimport (MICA-233) ───────────────────────────────────────────────────

const HANDLE_MAX = 32;

/**
 * A source username folded into `Accounts.ts`'s handle pattern. An old phone's usernames allow
 * capitals, dots and dashes; a Blabber handle does not, and refusing the account over it would
 * lose every post it wrote.
 */
export const normaliseImportedHandle = (raw: string): string => {
  let handle = raw
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, HANDLE_MAX);
  if (handle.length < 3) handle = `${handle || 'user'}_imp`.slice(0, HANDLE_MAX);
  return HANDLE_PATTERN.test(handle) ? handle : 'user_imp';
};

/** The handle, then `_2` … `_20`, trimmed to fit. */
const handleCandidates = (base: string): string[] => {
  const out = [base];
  for (let n = 2; n <= 20; n++) {
    const suffix = `_${n}`;
    out.push(`${base.slice(0, HANDLE_MAX - suffix.length)}${suffix}`);
  }
  return out;
};

/**
 * The avatar an imported account keeps: an inline image that fits `mica_accounts.avatar`
 * (`varchar(255)`), else none. MICA-339.
 *
 * This kept any `http(s)` URL, cut to 255 characters. Every feed viewer draws an avatar as an
 * `<img src>`, so a remote one made each of their phones request it — F9's beacon by the
 * importer's door, and the one path into the column that `accepts` on the declaration does not
 * see. An inline image is never cut either: a truncated data URI is a broken picture, not a
 * shorter one.
 */
const importedAvatar = (avatar: string | null | undefined): string | null =>
  isInlineImage(avatar) && avatar.length <= 255 ? avatar : null;

/**
 * What a source account becomes on Blabber: the account of the same handle this character
 * already holds; else, at `maxPerApp` accounts, their oldest (folded, so the cap holds); else a
 * new account under the first free handle. Reads only — `micaimport`'s dry run plans the same.
 *
 * A free handle is asked for rather than learned from `app_handle`'s duplicate-key failure,
 * because inside the importer's transaction that failure is only a rollback. The key is still
 * unique underneath: a player claiming the same handle in between is a rollback, reported.
 */
const planImportedAccount = async (
  citizenid: string,
  account: ImportedAccount
): Promise<AccountPlan> => {
  const candidates = handleCandidates(normaliseImportedHandle(account.handle));

  const same = await Database.single<{ id: number } | null>(
    "SELECT `id` FROM `mica_accounts` WHERE `app` = ? AND `handle` = ? AND `citizenid` = ? AND `status` = 'active' LIMIT 1",
    [APP, candidates[0], citizenid]
  );
  if (same) return { link: same.id, folded: false };

  const held = Number(
    (await Database.scalar<number | null>(
      "SELECT COUNT(*) FROM `mica_accounts` WHERE `citizenid` = ? AND `app` = ? AND `status` = 'active'",
      [citizenid, APP]
    )) ?? 0
  );
  if (held >= maxPerApp()) {
    const oldest = await Database.single<{ id: number } | null>(
      "SELECT `id` FROM `mica_accounts` WHERE `citizenid` = ? AND `app` = ? AND `status` = 'active' ORDER BY `id` ASC LIMIT 1",
      [citizenid, APP]
    );
    if (oldest) return { link: oldest.id, folded: true };
  }

  for (const handle of candidates) {
    const taken = await Database.scalar<number | null>(
      'SELECT 1 FROM `mica_accounts` WHERE `app` = ? AND `handle` = ? LIMIT 1',
      [APP, handle]
    );
    if (taken) continue;
    return {
      create: {
        query: `INSERT INTO \`mica_accounts\`
           (\`citizenid\`, \`app\`, \`handle\`, \`display_name\`, \`avatar\`, \`bio\`)
         VALUES (?, ?, ?, ?, ?, ?)`,
        params: [
          citizenid,
          APP,
          handle,
          account.displayName ? account.displayName.slice(0, 50) : null,
          importedAvatar(account.avatar),
          account.bio ? account.bio.slice(0, 160) : null
        ]
      }
    };
  }
  return 'none';
};

/**
 * Blabber takes `micaimport`'s posts (MICA-233). Registered here, in Blabber's own service, so
 * core never names this app: without this file the importer counts every tweet as having no app
 * to go to, and an owner who switches Blabber off gets the same with its own reason.
 */
registerImportTarget('posts', {
  app: APP,
  accountTable: 'mica_accounts',
  postTable: 'mica_blabber',
  maxBody: 280,
  planAccount: planImportedAccount,
  // `updated_at` is the source's time too: left to its default it is the moment of the import,
  // and a post whose `updated_at` is later than its `created_at` reads as edited (`BlabRow`).
  insertPost: (post: PostWrite) => ({
    query: `INSERT INTO \`mica_blabber\`
       (\`citizenid\`, \`account_id\`, \`body\`, \`reply_to\`, \`root_id\`, \`mouth_of\`, \`created_at\`, \`updated_at\`)
     VALUES (?, ?, ?, ?, ?, ?, ${INSTANT_OR_NOW}, ${INSTANT_OR_NOW})`,
    params: [
      post.citizenid,
      post.accountId,
      post.body,
      post.replyTo,
      post.rootId,
      post.mouthOf,
      instantParam(post.at),
      instantParam(post.at)
    ]
  }),
  ownerOf: async (accountId) =>
    (await Database.scalar<string | null>(
      'SELECT `citizenid` FROM `mica_accounts` WHERE `id` = ? LIMIT 1',
      [accountId]
    )) ?? null,
  rootOf: async (postId) =>
    (await Database.scalar<number | null>(
      'SELECT `root_id` FROM `mica_blabber` WHERE `id` = ? LIMIT 1',
      [postId]
    )) ?? null,
  // Asks exactly what `account_mouth_key` refuses: a mouth that is not hidden. A deleted one holds
  // no key since MICA-330, nor an erased or expired one since MICA-428, so a repeat of it imports
  // as a new row rather than a skip.
  repeats: async (accountId, postId) =>
    Boolean(
      await Database.scalar<number | null>(
        "SELECT 1 FROM `mica_blabber` WHERE `account_id` = ? AND `mouth_of` = ? AND `status` NOT IN ('deleted', 'expired', 'erased') LIMIT 1",
        [accountId, postId]
      )
    )
});
