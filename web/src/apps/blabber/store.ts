// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { writable, derived, get } from 'svelte/store';
import type {
  Account,
  Blab,
  BlabEngagement,
  BlabberDmThread,
  FollowStats
} from '@mica/shared/types';
import {
  MODERATION_APP_EVENT,
  parseModerationEvent,
  createPagedStore,
  createReactionStore,
  useAccounts,
  useAppEvents,
  useDirectMessages,
  usePersisted,
  useService
} from '@mica/sdk';

/**
 * Blabber's own data layer, inside the app.
 *
 * It used to be `web/src/services/blabber.ts` plus `sdk/host/useBlabber.ts` — a store in
 * core and a hook in the SDK, for an app declaring `core: false`. Neither is something an
 * app installed from the Store can add, which made the label aspirational;
 * `sdk/coreBoundary.test.ts` counted the references saying so.
 *
 * Blabber's own service goes through `useService`, so `shared/routes.ts` needs no rows for
 * it. **The `accounts` calls stay named**, and that is not an oversight: `mica_accounts`
 * is the shared identity service every social app posts under, so it is core, and its
 * routes are core's to declare.
 */
// Resolved per call for the same reason as `accounts` below: a handle captured at module
// scope closes over the transport as it was at import time.
const blabberService = () => useService('blabber');
// MICA-390: DMs are the shared `dms` service, Blabber's being the app it is asked about.
const dmService = () => useDirectMessages('blabber');
/**
 * Resolved per call, not destructured once — same reasoning as `blabberService`/`dmService`
 * above: a handle captured at module scope closes over the transport as it was at import time.
 */
const accounts = () => useAccounts();
const { on: onBlabberKind } = useAppEvents('blabber');

/**
 * Blabber's data: a paged public feed, plus the accounts the player can post from.
 *
 * Accounts are a separate concern from posts on purpose — the switcher has to work before
 * anything has been posted, and a player with no account yet needs to be told to claim one
 * rather than shown an empty feed.
 */

export const feed = createPagedStore<Blab>('feed', { pageSize: 30, service: 'blabber' });

/**
 * Loads (or reloads) the public feed as whichever account is active, so the server can filter
 * out accounts that account has blocked. A bare `feed.load({})` would ask for the unfiltered
 * feed every time — correct for a fresh player with no account yet, wrong for everyone else.
 */
export const loadFeed = async (): Promise<void> => {
  await feed.load({ account_id: getActiveAccountId() ?? undefined });
};

/**
 * The Following feed, a second paged store rather than a filter on the first.
 *
 * They are two server reads answering two different questions, each with its own cursor. Sharing
 * one store would mean one cursor walking two result sets, so switching tabs would resume the
 * other feed's position — and re-filtering a loaded page client-side is exactly what keyset
 * paging exists to avoid.
 */
export const followingFeed = createPagedStore<Blab>('following', {
  pageSize: 30,
  service: 'blabber'
});

/** Every account this player holds in Blabber. Not anyone else's — the server scopes it. */
export const myAccounts = writable<Account[]>([]);
export const accountsLoaded = writable(false);

/**
 * Which account new posts are attributed to. Null until accounts have loaded.
 *
 * Persisted, because it is a choice rather than a cache: a player with a main and an alt was
 * silently returned to the first account every time the phone reloaded, so the next post went
 * out under the wrong handle with nothing on screen having changed.
 *
 * `useStorage` is `localStorage`, so this is per-PC and shared between characters — which is
 * survivable here precisely because `loadMyAccounts` re-validates the stored id against the
 * accounts the server actually returned and falls back to the first one. A stale id from
 * another character corrects itself on the next load rather than posting as somebody else.
 */
export const activeAccountId = usePersisted<number | null>('blabber', 'activeAccountId', null, {
  sanitize: (value) =>
    typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null
});

export const activeAccount = derived(
  [myAccounts, activeAccountId],
  ([accounts, id]) => accounts.find((account) => account.id === id) ?? accounts[0] ?? null
);

/**
 * How long after posting an edit is still accepted, in seconds.
 *
 * Reported by the server so the UI can hide the Edit button once it has passed. A courtesy —
 * the predicate in the `UPDATE` is the boundary — but a button that appears and then fails is
 * worse than one that was never there.
 */
export const editWindow = writable(900);

/**
 * How many accounts this player may hold in Blabber, as reported by the server.
 *
 * A convar (`mica_max_accounts_per_app`) the phone cannot read, so it arrives with the account
 * list. Not hardcoded here: a copy of a server default drifts the first time an owner raises it,
 * and the symptom is a Claim button missing for a player who is entitled to another handle.
 */
export const accountLimit = writable(3);

/** Room for another identity. What decides whether the account sheet offers to claim one. */
export const canClaimAnother = derived(
  [myAccounts, accountLimit],
  ([accounts, limit]) => accounts.length < limit
);

/**
 * Read this player's accounts. Never rejects: it runs from `preload` and `onAppForeground`.
 *
 * `accountsLoaded` is set only by a real answer. It used to be set in a `finally`, and the read
 * answered an empty list on failure, so one failed request showed a player who already holds a
 * handle the screen for claiming their first — and a claim that then fails as taken, by them.
 * A failure now keeps the last list, and the stored active account, exactly as they were; with
 * nothing loaded yet the app stays on its skeleton, and the next foreground asks again.
 */
export const loadMyAccounts = async (): Promise<void> => {
  let reply: Awaited<ReturnType<ReturnType<typeof accounts>['getMyAccounts']>>;
  try {
    reply = await accounts().getMyAccounts('blabber');
  } catch (error) {
    console.warn('micaOS Blabber: could not load your accounts', error);
    return;
  }
  const rows = reply.rows;
  myAccounts.set(rows);
  if (typeof reply.limit === 'number') accountLimit.set(reply.limit);
  activeAccountId.update((current) =>
    current !== null && rows.some((a) => a.id === current) ? current : (rows[0]?.id ?? null)
  );
  accountsLoaded.set(true);
};

/**
 * Edit the display half of an identity.
 *
 * `handle` is absent on purpose and cannot be added: it is `clientWritable: false` server-side,
 * because renaming it would silently break every mention already posted and there is nothing to
 * un-break them with.
 */
export const updateAccount = async (
  id: number,
  patch: Pick<Partial<Account>, 'display_name' | 'avatar' | 'bio'>
): Promise<void> => {
  await accounts().updateAccount({ id, ...patch });
  myAccounts.update((current) =>
    current.map((account) => (account.id === id ? { ...account, ...patch } : account))
  );
};

/** Claim a handle. Throws with a readable message when it is taken or malformed. */
export const claimAccount = async (handle: string, displayName?: string): Promise<Account> => {
  const created = await accounts().createAccount({
    app: 'blabber',
    handle,
    display_name: displayName
  });
  myAccounts.update((current) => [...current, created]);
  activeAccountId.set(created.id);
  return created;
};

/** Post. Prepends optimistically only after the server has confirmed the row. */
export const postBlab = async (
  body: string,
  replyTo?: number | null,
  attachments?: { photo_id: number }[]
): Promise<Blab> => {
  const accountId = getActiveAccountId();
  if (accountId === null) throw new Error('Claim a handle before posting.');

  const created = await blabberService().call<Blab & { editWindow?: number }>('create', {
    account_id: accountId,
    body,
    reply_to: replyTo ?? undefined,
    attachments
  });
  if (typeof created.editWindow === 'number') editWindow.set(created.editWindow);
  feed.prepend(created);
  return created;
};

export const editBlab = async (id: number, body: string): Promise<void> => {
  await blabberService().call('update', { id, body });
  feed.replace({ ...findInFeed(id), id, body } as Blab);
};

export const deleteBlab = async (id: number): Promise<void> => {
  await blabberService().call('delete', { id });
  feed.remove(id);
};

/** Reading a store's value without subscribing, for the two callers that need it imperatively. */
let activeIdSnapshot: number | null = null;
activeAccount.subscribe((account) => (activeIdSnapshot = account?.id ?? null));
const getActiveAccountId = () => activeIdSnapshot;

let feedSnapshot: Blab[] = [];
feed.subscribe((rows) => (feedSnapshot = rows));
const findInFeed = (id: number): Partial<Blab> => feedSnapshot.find((row) => row.id === id) ?? {};

/**
 * Engagement for the Blabs currently on screen.
 *
 * Fetched in one batch for a page of ids rather than three counts per row — thirty posts asking
 * individually is ninety round trips through NUI. Kept in its own map rather than merged onto the
 * rows so an ear can update without the feed store replacing a row and losing its identity in
 * the keyed `{#each}`.
 *
 * Not denormalised onto the Blab either: an `ear_count` column is a second copy of a fact the
 * ears table already holds, and it drifts the first time something removes an ear without
 * decrementing.
 */
export const engagement = writable<Record<number, BlabEngagement>>({});

const EMPTY: BlabEngagement = {
  replies: 0,
  mouths: 0,
  ears: 0,
  earedByMe: false,
  mouthedByMe: false
};

export const loadEngagement = async (ids: number[]): Promise<void> => {
  if (ids.length === 0) return;
  const reply = await blabberService().call<Record<number, BlabEngagement>>(
    'engagement',
    { ids },
    {}
  );
  engagement.update((current) => ({ ...current, ...reply }));
};

/** Optimistic, then reconciled: an ear must fill on tap, not after a round trip. */
export const toggleEar = async (blabId: number): Promise<void> => {
  const accountId = getActiveAccountId();
  if (accountId === null) throw new Error('Claim a handle first.');

  let eared = false;
  engagement.update((current) => {
    const existing = current[blabId] ?? EMPTY;
    eared = existing.earedByMe;
    return {
      ...current,
      [blabId]: {
        ...existing,
        earedByMe: !eared,
        ears: Math.max(0, existing.ears + (eared ? -1 : 1))
      }
    };
  });

  try {
    // Two literal calls rather than one with a ternary action name. A computed action is
    // invisible to `routes.test.ts`, which cross-references every layer by scanning for
    // literals — and a route it cannot see is reported as dead weight.
    if (eared) {
      await blabberService().call('unear', { blab_id: blabId, account_id: accountId });
    } else {
      await blabberService().call('ear', { blab_id: blabId, account_id: accountId });
    }
  } catch (error) {
    // Put it back. An optimistic update that survives a failed write is a lie the UI tells.
    await loadEngagement([blabId]);
    throw error;
  }
};

/**
 * The follow graph.
 *
 * Keyed by the account being looked at, like `engagement` is keyed by Blab — a profile is opened,
 * read, and left, so caching by id means going back to one shows what it showed before rather
 * than a blank while it refetches.
 */
export const followStats = writable<Record<number, FollowStats>>({});

const NO_FOLLOWS: FollowStats = {
  followers: 0,
  following: 0,
  followedByMe: false,
  blockedByMe: false
};

/**
 * Read one profile's counts. Rejects on failure and leaves the entry it holds alone — the
 * read used to answer zeros on failure, which overwrote real counts and looked like an
 * account nobody follows.
 */
export const loadFollowStats = async (accountId: number): Promise<void> => {
  const reply = await accounts().getFollowStats({
    app: 'blabber',
    account_id: accountId,
    viewer_account_id: getActiveAccountId() ?? undefined
  });
  followStats.update((current) => ({ ...current, [accountId]: reply }));
};

/**
 * The two lists behind the counts, each its own paged store.
 *
 * Two stores rather than one keyed by direction, for the reason `followingFeed` is separate from
 * `feed`: each holds a cursor, and one cursor cannot walk two result sets. They are *not* keyed by
 * account, though — unlike `followStats`, which caches per profile because a profile is opened,
 * read and left. A list is opened deliberately, is expected to be current, and only one is ever on
 * screen, so `load` replacing the window is the right behavior and a per-account cache would just
 * be a way to show a stale list.
 *
 * Read through the `accounts` facet rather than by route name, and that part is not a style
 * choice. These two were the last reads in this app naming a row in `shared/routes.ts`
 * directly, and Blabber is an add-on now (`core: false`): inside the sandbox a named NUI
 * action is refused outright (`sdk/host/iframe/fetchNui.ts`) and the generic service route is
 * pinned to the app's own namespace (`IframeHostServer`'s `serviceAllowed`), so the
 * enumerated facet is the only door an add-on has to a *shared* service. The refusal was not
 * silent, but it landed in the frame's own console — on screen the Followers and Following
 * lists simply stayed empty under a follower count that had already moved, because the count
 * is optimistic and the list is not.
 */
const followList =
  (member: 'getFollowers' | 'getFollowing') => (payload: Record<string, unknown>) =>
    accounts()[member]({
      app: 'blabber',
      account_id: Number(payload.account_id),
      cursor: payload.cursor as number | undefined,
      limit: payload.limit as number | undefined
    });

// No explicit type argument here, unlike the stores above. `routes.test.ts`'s scanner reads
// this factory's name followed by a lazily-matched type argument, which backtracks past a
// non-string first argument and picks up a quoted word further down the file as if it were an
// action name. The element type infers from the reader's own return type either way.
export const followers = createPagedStore(followList('getFollowers'), { pageSize: 30 });
export const following = createPagedStore(followList('getFollowing'), { pageSize: 30 });

/**
 * Whose followers, or whose following. Public, so no viewer identity is sent: these read the same
 * whoever is looking, and the Follow button lives on the profile a row opens rather than in the
 * list — thirty rows each asking for their own follow state is the round-trip storm the batched
 * `engagement` read exists to avoid.
 */
export const loadFollowers = async (accountId: number): Promise<void> => {
  await followers.load({ app: 'blabber', account_id: accountId });
};

export const loadFollowingList = async (accountId: number): Promise<void> => {
  await following.load({ app: 'blabber', account_id: accountId });
};

/**
 * Put a profile's counts back after a refused write: the server's, if it answers, otherwise
 * what the map held before the optimistic update. Never rejects — the refused write is the
 * error the caller toasts, and a failed refetch must neither replace it nor leave the
 * optimistic entry standing.
 */
const reconcileFollowStats = async (
  accountId: number,
  before: FollowStats | undefined
): Promise<void> => {
  try {
    await loadFollowStats(accountId);
  } catch {
    followStats.update((current) => {
      const next = { ...current };
      if (before) next[accountId] = before;
      else delete next[accountId];
      return next;
    });
  }
};

/**
 * Follow or unfollow, optimistically.
 *
 * Same shape as `toggleEar`, and for the same reason: a Follow button must change on tap rather
 * than after a round trip. A failure puts it back, because an optimistic update that survives a
 * refused write is a lie the UI tells.
 *
 * The count moves with the button. Following somebody and watching their follower count sit still
 * reads as the tap not having worked.
 */
export const toggleFollow = async (accountId: number): Promise<void> => {
  const follower = getActiveAccountId();
  if (follower === null) throw new Error('Claim a handle first.');
  if (follower === accountId) throw new Error('You cannot follow yourself.');

  let wasFollowing = false;
  let before: FollowStats | undefined;
  followStats.update((current) => {
    before = current[accountId];
    const existing = current[accountId] ?? NO_FOLLOWS;
    wasFollowing = existing.followedByMe;
    return {
      ...current,
      [accountId]: {
        ...existing,
        followedByMe: !wasFollowing,
        followers: Math.max(0, existing.followers + (wasFollowing ? -1 : 1))
      }
    };
  });

  try {
    // Two literal calls rather than one with a computed action name, which `routes.test.ts`
    // cannot see — and a route it cannot see is reported as dead weight.
    if (wasFollowing) {
      await accounts().unfollowAccount({
        app: 'blabber',
        follower_account_id: follower,
        followee_account_id: accountId
      });
    } else {
      await accounts().followAccount({
        app: 'blabber',
        follower_account_id: follower,
        followee_account_id: accountId
      });
    }
  } catch (error) {
    await reconcileFollowStats(accountId, before);
    throw error;
  }
};

/**
 * Block or unblock, optimistically — same shape as `toggleFollow`.
 *
 * One-directional and silent: the blocked account is never told, and nothing here surfaces a
 * "you have been blocked" state anywhere, because there isn't one to surface.
 */
export const toggleBlock = async (accountId: number): Promise<void> => {
  const blocker = getActiveAccountId();
  if (blocker === null) throw new Error('Claim a handle first.');
  if (blocker === accountId) throw new Error('You cannot block yourself.');

  let wasBlocked = false;
  let before: FollowStats | undefined;
  followStats.update((current) => {
    before = current[accountId];
    const existing = current[accountId] ?? NO_FOLLOWS;
    wasBlocked = existing.blockedByMe;
    return { ...current, [accountId]: { ...existing, blockedByMe: !wasBlocked } };
  });

  try {
    // Two literal calls, matching `toggleFollow`'s reasoning: a computed action name is
    // invisible to `routes.test.ts`.
    if (wasBlocked) {
      await accounts().unblockAccount({
        app: 'blabber',
        blocker_account_id: blocker,
        blocked_account_id: accountId
      });
    } else {
      await accounts().blockAccount({
        app: 'blabber',
        blocker_account_id: blocker,
        blocked_account_id: accountId
      });
    }
  } catch (error) {
    await reconcileFollowStats(accountId, before);
    throw error;
  }
};

/**
 * The Following feed for whichever account is active.
 *
 * The account id is a filter rather than something the server infers, because a player may hold
 * several and only one of them is posting — the server still verifies it belongs to the caller.
 */
export const loadFollowing = async (): Promise<void> => {
  const accountId = getActiveAccountId();
  if (accountId === null) return;
  await followingFeed.load({ account_id: accountId });
};

/** Mouth a Blab — a repeat, or a quote when a body is supplied. */
export const mouthBlab = async (blabId: number, body?: string): Promise<Blab> => {
  const accountId = getActiveAccountId();
  if (accountId === null) throw new Error('Claim a handle first.');

  const created = await blabberService().call<Blab>('create', {
    account_id: accountId,
    mouth_of: blabId,
    body: body?.trim() || undefined
  });
  // The server hydrates `mouthed` into its echo. This used to graft it on from the local feed,
  // which meant mouthing from a profile or a thread — anywhere the target was not already in the
  // window — prepended a row whose quote card was empty.
  feed.prepend(created);
  await loadEngagement([blabId]);
  return created;
};

/**
 * One flattened screen for any Blab. The server resolves the root from whatever id is given —
 * a top-level post or any of its replies — so this is the single call every "open a Blab" site
 * makes, never a top-level-only read plus a separate replies fetch.
 */
export const viewBlab = async (
  id: number,
  opts: { anchorId?: number } = {}
): Promise<{ root: Blab | null; replies: Blab[]; nextCursor: number | null }> =>
  await blabberService().call(
    'view',
    { id, ...opts },
    { root: null, replies: [], nextCursor: null }
  );

/** A plain continuation page — "load older" from an already-open flattened view, no anchor. */
export const loadMoreReplies = async (
  rootId: number,
  cursor: number
): Promise<{ rows: Blab[]; nextCursor: number | null }> =>
  await blabberService()
    .call('view', { id: rootId, cursor }, { root: null, replies: [], nextCursor: null })
    .then((reply) => ({ rows: reply.replies, nextCursor: reply.nextCursor }));

/**
 * There is deliberately no local mention counter here any more.
 *
 * There was one — a module-scope `writable(0)` incremented from the mention push — and it was
 * right for as long as nothing persisted a mention. Once the server began writing a
 * `mica_notifications` row for the same event, the launcher badge summed both and one mention
 * counted twice. The persisted count is the better of the two anyway: it survives a resource
 * restart, where an in-memory counter can only ever know what arrived while it was subscribed.
 *
 * The badge reads `useNotifications('blabber').unreadCount` alone. See `manifest.ts`.
 */

/**
 * Direct messages. Strictly 1:1, so a thread is identified by the peer account rather than by a
 * conversation row — there is no thread entity to create, and none to accidentally add a third
 * person to.
 */
export const dmThreads = writable<BlabberDmThread[]>([]);

/** Unread DMs across every account, for the badge. */
export const unreadDms = derived(dmThreads, (threads) =>
  threads.reduce((total, thread) => total + thread.unread, 0)
);

export const loadDmThreads = async (): Promise<void> => {
  dmThreads.set(await dmService().threads());
};

/**
 * Reactions on a page of DMs, on the shared reactions primitive (MICA-98).
 *
 * The keyed map, the batched read, the optimistic toggle and its rollback used to be written
 * out here. All four are properties of "a reaction" rather than of Blabber, and Messages wants
 * the same behaviour (MICA-68), so they live in `createReactionStore` now and this file
 * supplies only the part that is genuinely Blabber's: which table is being reacted to, and the
 * fact that identity here is an **account** rather than a citizenid.
 *
 * `mica_account_reactions` lives on the shared `accounts` service (§10's "the accounts
 * graph" framing), so the transport goes through the `accounts` facet rather than
 * `blabberService()` — an add-on reaches a *shared* service only through an enumerated facet.
 */
const DM_TARGET_TABLE = 'mica_blabber_dms';

/**
 * The write payload, rebuilt per call rather than closed over.
 *
 * The active account can change between one reaction and the next — a player with a main and
 * an alt switches in the account sheet — and a payload captured when the store was created
 * would keep reacting as whoever was active at import time.
 */
const dmReactionPayload = (targetId: number, emoji: string) => {
  const accountId = getActiveAccountId();
  if (accountId === null) throw new Error('Claim a handle first.');
  return {
    app: 'blabber',
    account_id: accountId,
    target_table: DM_TARGET_TABLE,
    target_id: targetId,
    emoji
  };
};

export const dmReactions = createReactionStore({
  load: (ids) =>
    accounts().getReactionsFor({
      app: 'blabber',
      target_table: DM_TARGET_TABLE,
      target_ids: ids
    }),
  // Two literal calls, matching every other toggle here: a computed action name is
  // invisible to `routes.test.ts`.
  react: (targetId, emoji) => accounts().reactToTarget(dmReactionPayload(targetId, emoji)),
  unreact: (targetId, emoji) => accounts().unreactToTarget(dmReactionPayload(targetId, emoji))
});

/**
 * Never rejects: `DmThread`'s `onpage` fires it without waiting. A failed read leaves the chips
 * the store already holds, and the next page of DMs asks again.
 */
export const loadDmReactions = (ids: number[]): Promise<void> =>
  dmReactions.load(ids).catch((error) => {
    console.warn('micaOS Blabber: could not load reactions', error);
  });

/**
 * Toggle, with the handle check in front of it.
 *
 * The check is here rather than inside the transport on purpose: the store paints its
 * optimistic update *before* it calls the transport, so a player with no handle would see the
 * chip fill and then snap back. Refusing up front means nothing moves.
 */
export const toggleDmReaction = async (messageId: number, emoji: string): Promise<void> => {
  if (getActiveAccountId() === null) throw new Error('Claim a handle first.');
  await dmReactions.toggle(messageId, emoji);
};

/**
 * An incoming DM, subscribed at module scope.
 *
 * Same reasoning as the mention badge: the registry imports this file before anything mounts and
 * the CEF page never unloads, so this survives the phone closing. A subscription inside the app
 * would only see DMs that arrived while Blabber happened to be on screen.
 */
onBlabberKind('dm', () => {
  void loadDmThreads();
});

/**
 * The People segment: accounts whose handle or display name matches the query, this app only.
 *
 * Read through the `accounts` facet, exactly as `followers`/`following` above are and for the
 * same reason: this paged `{ service: 'accounts' }` through the generic route, and `accounts` is
 * not Blabber's own namespace, so `IframeHostServer`'s `serviceAllowed` refused it once Blabber
 * became an add-on. On screen that looked like a working search that never matched anybody —
 * "No people found" for every query, including a handle sitting in the fixture.
 */
const searchPage = (payload: Record<string, unknown>) =>
  accounts().searchAccounts({
    app: 'blabber',
    q: typeof payload.q === 'string' ? payload.q : '',
    cursor: payload.cursor as number | undefined,
    limit: payload.limit as number | undefined
  });

// No explicit type argument, for the reason `followers`/`following` give above.
export const accountResults = createPagedStore(searchPage);
export const searchAccounts = (q: string): Promise<void> => accountResults.load({ q });

/** The Blabs segment: body search, replies included. */
export const blabResults = createPagedStore<Blab>('search', { service: 'blabber' });
export const searchBlabs = (q: string): Promise<void> => blabResults.load({ q });

/** The Tags segment: matching tag names with a usage count, not a body search. */
export const tagResults = writable<{ tag: string; uses: number }[]>([]);
export const searchTags = async (q: string): Promise<void> => {
  const reply = await blabberService().call<{ rows: { tag: string; uses: number }[] }>(
    'search_tags',
    { q },
    { rows: [] }
  );
  tagResults.set(reply.rows);
};

/** A bounded snapshot loaded once when the Search tab opens, not paged. */
export const trendingTags = writable<{ tag: string; uses: number }[]>([]);
export const loadTrendingTags = async (): Promise<void> => {
  const rows = await blabberService().call<{ tag: string; uses: number }[]>(
    'trending_tags',
    {},
    []
  );
  trendingTags.set(rows);
};

/** Blabs carrying one exact tag — the shared landing spot for a Tags result, an inline tap, or a trending chip. */
export const taggedBlabs = createPagedStore<Blab>('by_tag', { service: 'blabber' });
export const loadTaggedBlabs = (tag: string): Promise<void> => taggedBlabs.load({ tag });

/**
 * A moderation decision about a row Blabber renders (MICA-427), applied to what is held.
 *
 * A takedown drops the Blab by id from every list that can hold one: the two feeds, search and a
 * tag's page. A restore reads the Blab back through `view` and `insert`s it into the public
 * feed at its place by id, the order the feed is read in. `view` answers only an `active` row,
 * so a restore to `deleted` comes back empty, and that is not an error to show: the Blab is
 * dropped quietly, as it is when the read is refused. It is only put back when it is a post of
 * its own (`view` answers a reply with its root, and a reply belongs in its thread, not the
 * feed), and not when its author is one I have blocked, which `view` does not filter. The
 * Following feed, search and tags pick it up on their next load.
 *
 * A DM (`dms`) refreshes the inbox, whose previews may quote the message. An open thread is
 * component state and reads again when it is opened.
 *
 * A replayed restore is skipped, because `onAppForeground` already reloads for it. A replayed
 * takedown still applies, because dropping by id is idempotent.
 */
export const applyModeration = async (raw: unknown, replayed = false): Promise<void> => {
  const event = parseModerationEvent(raw);
  if (!event || (replayed && event.action === 'restored')) return;

  if (event.service === 'dms') {
    await loadDmThreads();
    return;
  }
  if (event.service !== 'blabber') return;

  if (event.action === 'hidden') {
    for (const list of [feed, followingFeed, blabResults, taggedBlabs]) list.remove(event.id);
    return;
  }

  const { root } = await viewBlab(event.id).catch(() => ({ root: null }));
  if (!root || root.id !== event.id || get(followStats)[root.account_id]?.blockedByMe) {
    feed.remove(event.id);
    return;
  }
  feed.insert(root);
};

/**
 * At module scope, like the `dm` listener above, so a decision lands whether or not the feed is
 * on screen: the store outlives the view.
 */
onBlabberKind(MODERATION_APP_EVENT, (event) => {
  void applyModeration(event.payload, event.replayed).catch((error: unknown) => {
    console.warn('micaOS Blabber: could not apply a moderation update', error);
  });
});

/**
 * What the app's components call. Was `sdk/host/useBlabber.ts`; an add-on cannot put a
 * hook in the SDK, which is the whole reason this moved.
 */
export function useBlabber() {
  return {
    feed,
    loadFeed: () => loadFeed(),
    followingFeed,
    /**
     * The two lists behind a profile's counts. Read-only from an app's side: they are filled by
     * the loaders below, which name whose list is wanted.
     */
    followers,
    following,
    loadFollowers: (accountId: number) => loadFollowers(accountId),
    loadFollowingList: (accountId: number) => loadFollowingList(accountId),
    followStats,
    loadFollowing: () => loadFollowing(),
    loadFollowStats: (accountId: number) => loadFollowStats(accountId),
    toggleFollow: (accountId: number) => toggleFollow(accountId),
    toggleBlock: (accountId: number) => toggleBlock(accountId),
    myAccounts,
    accountsLoaded,
    accountLimit,
    canClaimAnother,
    activeAccount,
    activeAccountId,
    editWindow,
    engagement,
    dmThreads,
    unreadDms,
    loadDmThreads: () => loadDmThreads(),
    dmReactions,
    loadDmReactions: (ids: number[]) => loadDmReactions(ids),
    toggleDmReaction: (messageId: number, emoji: string) => toggleDmReaction(messageId, emoji),
    loadEngagement: (ids: number[]) => loadEngagement(ids),
    toggleEar: (blabId: number) => toggleEar(blabId),
    mouthBlab: (blabId: number, body?: string) => mouthBlab(blabId, body),
    loadMyAccounts: () => loadMyAccounts(),
    claimAccount: (handle: string, displayName?: string) => claimAccount(handle, displayName),
    updateAccount: (id: number, patch: Parameters<typeof updateAccount>[1]) =>
      updateAccount(id, patch),
    postBlab: (body: string, replyTo?: number | null, attachments?: { photo_id: number }[]) =>
      postBlab(body, replyTo, attachments),
    editBlab: (id: number, body: string) => editBlab(id, body),
    deleteBlab: (id: number) => deleteBlab(id),
    viewBlab: (id: number, opts?: { anchorId?: number }) => viewBlab(id, opts),
    loadMoreReplies: (rootId: number, cursor: number) => loadMoreReplies(rootId, cursor),
    accountResults,
    searchAccounts: (q: string) => searchAccounts(q),
    blabResults,
    searchBlabs: (q: string) => searchBlabs(q),
    tagResults,
    searchTags: (q: string) => searchTags(q),
    trendingTags,
    loadTrendingTags: () => loadTrendingTags(),
    taggedBlabs,
    loadTaggedBlabs: (tag: string) => loadTaggedBlabs(tag)
  };
}
