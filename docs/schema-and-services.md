# Schema changes and declaring a service

The long version. [`AGENTS.md`](../AGENTS.md) keeps only the rules that apply
every session — this is where the rationale behind them lives, so it doesn't get
re-read on every turn.

## Schema changes

**A schema change is written once, in the declaration.** Change the
`defineService` schema and run `pnpm generate:sql`: that regenerates `mica.sql`,
which is what a fresh install imports and is always the whole truth. Nothing
happens to a live database on its own — not at import, not at resource start. An
install that already has data is brought up to date by **`micaschema apply`**
from the server console, the only thing in this resource that changes a live
schema.

`apply` runs two halves in one pass, in this order and not the other:

1. **Versioned migrations** — every file in `server/migrations/` the
   `mica_schema_migrations` ledger has no row for, oldest id first.
   `server/lib/migrations.ts`.
2. **The additive pass** — `SchemaMigrator.apply()` executing what `plan()`
   derives from the difference between `information_schema` and the
   declarations: first a `CREATE TABLE IF NOT EXISTS` for every declared table
   that does not exist yet, in foreign-key order and in the same shape a fresh
   install gets (MICA-388), then the `ADD COLUMN` / `ADD KEY` statements for the
   tables that do. `server/lib/SchemaMigrator.ts` over `server/lib/migrate.ts`.

One command rather than two, because an operator thinks "bring my database up to
date", not "apply the two kinds of change separately".

**Migrations first is a correctness constraint, not a preference.** The additive
planner compares the live table against the declaration, and the declaration
already describes the shape the migration is about to produce. Run the additive
pass first and a migration renaming `image` to `data` never gets its chance: the
planner sees `data` declared, finds no such column live, adds an empty one, and
the rename then dies on a duplicate column with the real data stranded under a
name nothing reads. A failed migration aborts the command before the additive
pass runs at all, for the same reason — a half-migrated table is the one shape
the planner cannot reason about.

**Versioned migration files, not a smarter planner.** A rename, a retype, a
widened enum or a drop is not inferable from a diff: a renamed column is
indistinguishable from one dropped and another added. The planner reports those
as `drift` and never touches them, `defineService` stays purely declarative — it
describes the schema's current shape and carries no history — and the history
lives in `server/migrations/`, one file per breaking change. TypeScript rather
than `.sql`, because `server/` is typechecked and because this codebase already
moved away from hand-written per-app SQL files once (the old `sql/apps/`); a
directory of hand-written SQL migrations would be a step back toward it.
Forward-only: fixing a bad migration is a new migration, not a reversed old one,
and a `down` for a narrowed varchar or a dropped column cannot be written
honestly anyway.

**MySQL DDL is not transactional, and neither half pretends otherwise.**
`ALTER TABLE` and `RENAME TABLE` auto-commit in InnoDB regardless of any
surrounding transaction, so a migration of three statements is not
all-or-nothing the way a row-data transaction is. Both halves therefore **stop
at the first failure** — retrying blind would re-run whatever already succeeded
before it — and both return `{ applied, failed, remaining }` rather than
rejecting, deliberately the same shape in `runMigrations` and
`SchemaMigrator.apply()`. Throwing away the list of what already ran is not an
option in the one command that changes a live database. A migration reaches the
ledger only after its `up()` returns; a ledger write that fails _after_ a
successful `up()` says exactly that, because it is the one failure where
retrying without looking at the table first is unsafe.

**A fresh install never runs inherited migrations.** `mica.sql` declares every
table in its final shape already, so a migration renaming a column would meet a
table that never had the old name on this install. `pnpm generate:sql` scans
`server/migrations/` and pre-seeds the ledger with every id that exists as of
that generation, via `INSERT IGNORE` — the way Rails' `schema.rb` does. A new
install's ledger reads "already applied" for all of history without ever calling
`up()`, and only a database upgrading from an older `mica.sql` has gaps for the
runner to fill.

**`apply` is console-only**, and the check is `source === 0` inside `runApply`
itself rather than only at the command dispatch. That is the trust tier
AGENTS.md §1 already draws, and it is the one caller that can take a backup
first, which an in-game admin typically cannot. `micaschema` with no subcommand
still only reports, and so does the report at resource start: neither creates a
table, the migrations ledger included. Worth stating because it was broken once
— the boot report created the ledger, which is real DDL from a function whose
docstring promised it applied nothing.

The expected shape of a table comes from `expectedShape()` in
`server/lib/schemaSql.ts`, which both the `CREATE TABLE` generator and the
migration planner read. Do not restate a table's columns anywhere else: a fresh
install and an upgraded one must not be able to disagree.

**In development none of this is the fast path.** Against a database you do not
mind losing, `pnpm generate:sql:reset` writes the file that drops every `mica_`
table and rebuilds the schema — one import, no migration to write and review.

### Writing a migration

One file in `server/migrations/`, named `NNNN_snake_case_description.ts`, and
**the filename is the id**. `0001_phone_numbers_follow_the_phone` (MICA-284) is
the real one to read — it adds a column, seeds rows from another resource's
table, and drops a key, each step guarded so a retry is a no-op — and
`scripts/test-migrations.js` is what executes it against a real MariaDB on both
framework shapes, which no suite in `pnpm verify` does. The shape, at its
smallest, is the rename this codebase once made by hand:

```ts
import { Database } from '../lib/Database';
import type { Migration } from '../lib/migrations';

export const migration: Migration = {
  id: '0001_rename_media_image_to_data',
  description: 'mica_media.image becomes mica_media.data',
  up: async () => {
    await Database.query(
      'ALTER TABLE `mica_media` CHANGE COLUMN `image` `data` mediumtext DEFAULT NULL',
      []
    );
  }
};
```

- The export is named `migration`, exactly. `scripts/generate-barrels.js`
  imports that name from every file in the directory to build the ordered array
  in `index.ts`.
- `id` must equal the filename stem — `server/__tests__/migrationsSeed.test.ts`
  fails otherwise — and the number is apply order. Ids sort as strings, so keep
  the width.
- **Re-run `pnpm generate:sql` after adding one.** Without it the ledger seed in
  `mica.sql` does not name the new migration, and every fresh install runs it
  against a table that never needed it. Same test catches this.
- `server/migrations/` holds migration files and the generated `index.ts`,
  nothing else. The barrel imports `migration` from every `.ts` in there that is
  not `index.ts` or a `.test.ts`, so a helper module parked beside them breaks
  the generated file.
- `up` calls `Database.query` directly, the same convention as the rest of
  `server/lib`. It is not reached by a repository: a migration is about the
  shape of a table, not about rows a player owns.
- `Migration` comes in as `import type`. A value import of
  `server/lib/migrations.ts` would close a runtime cycle — that module imports
  the barrel, which imports this file.

## Declaring a service

A service is a named group of server actions, usually backed by a table. Most
apps have one; some services (`shell`, `phone`) have no app, and some apps
(Calculator) have no service.

Declare it once instead of hand-writing a repository and an endpoint.
`server/lib/defineService.ts` derives everything from one schema:

```ts
export const notes = defineService<Note>({
  id: 'notes', // matches the app manifest id, and the <service> event segment
  access: { read: 'owner', write: 'owner' },
  statuses: ['active', 'archived', 'deleted', 'moderated'],
  schema: {
    title: { type: 'string', length: 255 },
    content: 'text'
  },
  indexes: [['citizenid', 'status', 'updated_at']]
});
```

**Why one declaration and not two lists.** The `columns` allowlist from
AGENTS.md §2.9 is only _safe_ if it matches the real table. Keeping `mica.sql`
and a hand-written `columns` array in sync by hand means a silent divergence
breaks either security or writes. One schema drives both, plus the generated
DDL.

- **Nothing is a real delete** (MICA-428), and the status list says who hid a
  row. `defineService` appends `erased` to every service's `statuses`, so every
  table a purge reaches can take it: it means the owner is gone or asked to be,
  and is hidden from everyone, the owner included. A table a timer hides
  declares `expired` too (`server/lib/statuses.ts`), which retention sets and no
  player can restore. Migration 0015 appended both to every existing `status`
  ENUM, in place, with no row rewritten. A purge is an `UPDATE`, so it cascades
  nowhere, and a table with no `status` is left alone by it. A child table that
  hangs off an owned row by id and carries no citizenid is reached through
  `registerDependentRows(parent, { table, columns })`, which the owning service
  calls once per table: Accounts for follows, blocks and reactions, Blabber for
  ears, Spark for swipes and matches. Migration 0016 gave those tables a
  `status` (`active`, plus `deleted`, `blocked`, `ended`, `replaced`, `expired`
  or `erased` as each needs) and moved their unique keys onto a live-only copy
  of a column, `NULL` once the row is not `active`.
- `id, citizenid, status, created_at, updated_at` are **supplied by the
  framework**. Declaring any of them in `schema` is an error.
- **A citizenid is 50 characters on qb and 60 on ESX and standalone
  (MICA-289).** qb's own `players.citizenid` is `varchar(50)` and every `mica_`
  table carries a foreign key onto it, so a wider column would buy nothing;
  ESX's `users.identifier` is `varchar(60)` and a multicharacter identifier
  (`char1:license:<hash>`) is 54. A column that holds a citizenid but is not the
  implicit one declares `citizenId: true` instead of a `length` (declaring both
  throws), and `schemaSql` renders it at the owner table's width: 50 in
  `mica.sql`, 60 in `mica.esx.sql`. The write guard and the schema planner read
  the width from the detected framework (`server/lib/ownerWidth.ts`) and accept
  either while it is unknown. One that names a **second** player, an invoice's
  payee or a listing's buyer, must also say what erasing that player does to it
  (MICA-522), or `defineService` throws: `onErase: 'clear'` sets it to NULL and
  leaves the row, `onErase: 'keep'` is for evidence. Participant keys on
  conversations hold phone ids and line keys, not citizenids, and keep their own
  50 (`PARTICIPANT_KEY_MAX_LENGTH`).
- **`app` names the one app this service belongs to (MICA-234), when no other
  app reaches it.** An owner who disables that app with `mica_disabled_apps`
  then has every event here refused too, custom and generic — not just hidden
  from the UI. It is not always the service's own `id`: Glimpse's comments
  declare `app: 'glimpse'`, not `app: 'glimpse_comments'`, and Snek's high-score
  board declares `app: 'snek'` from a service called `highscores`. Leave it off
  for a service more than one app legitimately reaches — Contacts, Media, and
  Bank's own balance are three of them — and it is never refused, whatever the
  owner names. **A service that leaves `app` off must be listed in
  `NEVER_REFUSED_SERVICES` (`server/lib/ownerConfig.ts`)**, or
  `server/__tests__/ownerConfig.test.ts` fails: every registered service has to
  declare an app or appear there, never both, so a forgotten declaration cannot
  pass silently. `app` is not `defineService`-only, either — a hand-built
  `ServiceEndpoint` takes it in its own options object, the same way Jobs does
  (`server/services/Jobs.ts`), for a service with no table and no
  `defineService` declaration behind it at all. `server/lib/ownerConfig.ts`
  reads it back through `server/lib/services.ts`; core itself never names an
  app, so the declaration lives on the service, not in a table core would have
  to keep in sync.
- Declared fields are client-writable by default; opt out with
  `clientWritable: false`. Filtering is opt-in via `clientFilterable: true`.
- **`encrypted: true` seals a text column at rest (MICA-165)**, and the service
  must then declare `encryptionScope`: its own columns that say which thread a
  row belongs to, bound with the table, the column and `citizenid` into every
  sealed value, so a ciphertext copied into another thread does not open. `[]`
  is a real answer (a mail row is its own thread). On a `deviceOwned` table the
  value is bound to the row's phone, `device_id`, not to `citizenid` (MICA-431),
  so it opens on that phone and on no other. MICA-431 chose that while a
  handover rewrote `citizenid` on every row of a phone, which a value bound to
  the character would not have survived; MICA-436 removed the handover and the
  binding stayed, for what it still does (`server/lib/contentCipher.ts`). A row
  with no `device_id` binds to its own character. `ascii: true` beside
  `encrypted` is for a column that only ever holds ASCII (a base64 photo): it
  sizes the plaintext bound at one byte a character rather than four, and a
  write with any other character is refused. A service that is not the
  character's alone declares `encryptionBinding: 'row'` (MICA-432, Dark Chat
  channels, Messages threads): every row draws a random `seal_key` when written
  and never rewrites it, and its values bind to that, so a change of owner does
  not strand them. A child table declares its own `encryptionScope` and seals
  with it. A sealed value that is looked up or kept unique declares
  `blindIndex: { scope, normalize }`, which adds a `<column>_index` holding an
  HMAC under a key derived from the content key (`<kid>$<hex>`, or
  `plain:<normalized>` with no key). `scope` is what the value is unique within,
  bound into the digest; `normalize` is what counts as the same value. The
  unique key goes on the index, never on the value, and every lookup goes
  through `blindIndexCandidates`, which tries each loaded key id plus `plain:`.
  The field is never `clientFilterable`. A scope column may never be
  client-writable, or rewritten by anything once the row exists: the value bound
  to it would no longer open. `Repository` seals on every generic write and
  opens on every generic read; SQL written by hand calls `lib/contentCipher.ts`
  itself, and `server/__tests__/encryptedColumns.test.ts` fails on a file that
  names an encrypted column in SQL without being on its list. For a `string`,
  `length` stays the **plaintext** bound and the column is emitted wide enough
  for its sealed form; a `text` keeps its width and its plaintext bound drops
  instead (`MESSAGE_BODY_MAX`). An encrypted column cannot also be
  `clientFilterable`, indexed, defaulted or generated: none of those means
  anything over ciphertext. `docs/security.md` has what this defends.
- **`access` is two axes, not one.** It replaced a single `scope`, which
  conflated them — the thing Conversations' own header had been complaining
  about: the row genuinely has an owner, and what is shared is _visibility_. A
  table can need ownership-scoped writes and membership-scoped reads at the same
  time, and one value could not say that. Defaults to
  `{ read: 'owner', write: 'owner' }`.
  - **`read: 'owner'`** forces the caller's citizenid into the WHERE.
  - **`read: 'public'`** drops the ownership predicate: any authenticated player
    reads every active row. **It requires `paging`, and `defineService` throws
    without it** — which is the highest-value rule in the file.
    `Repository.findAll` returns every matching row, and until a public table
    existed the only thing bounding that was the citizenid predicate. A public
    read has no per-player bound, so an unpaged one is the whole table.
  - **`read: 'members'`** does not register the generic `get` at all. A
    membership read needs the parent id, and the generic filter path has no way
    to require one — so the endpoint the old `shared` scope left registered
    could only ever have answered by ownership.
  - **`write: 'owner'`** scopes create/update/delete by the row's citizenid.
  - **`write: 'server'`** means rows arrive from the server, never the phone's
    owner — mail from a job, a dispatch, a bank alert. Nothing becomes
    client-writable and create/update are not registered. Delete stays, because
    the row still belongs to exactly one citizenid.
  - **`write: 'members'`** registers no generic mutation at all, for the same
    reason as the read.
- **`access.editWindow` (seconds) time-boxes the ownership-scoped update.** For
  "fix a typo", not "rewrite history". A predicate in the same `UPDATE` rather
  than a check before it, so there is no gap between deciding and writing; both
  sides of the comparison are the database's clock, so it is immune to
  server/client skew. **It never applies to `delete`** — removing your own post
  stays possible forever, and the first version of this shared one code path and
  silently made an expired post undeletable. Declaring it on anything but
  `write: 'owner'` throws, since nothing else goes through the update it
  constrains.
- **An owner cannot write over a `moderated` row.** The ownership-scoped update
  carries `status != 'moderated'`. The row is already out of every read, so it
  is not a visibility hole alone — but without it an author keeps rewriting a
  moderated post, and a moderator who later reinstates it reinstates text nobody
  reviewed. Only `moderated`: excluding `deleted` would make deleting an
  already-deleted row report failure, and excluding an app's own away-state
  (Notes and Conversations both declare `archived`) would break editing a row
  merely put away. `updateUnscoped` is exempt, because moderating and
  un-moderating are the writes that must reach those rows.
- **`ColumnDef.private: true` withholds a column from a public read's
  projection**, and `citizenid` is withheld from every public projection
  automatically without being declared. That is not hygiene: a public table
  returns rows the reader does not own, and once a player can hold several
  accounts in one app, the owner's citizenid correlates two
  deliberately-separate identities back to one person — which is the entire
  thing an alt account exists to prevent. Enforced in the `SELECT`, not by
  dropping keys from the returned rows, so a `repositoryFactory` override cannot
  re-add a column the query never named. A client establishes "this is mine"
  from ids it already holds; the server authorizes writes from the session
  regardless.
- **`paging` is keyset, on `id DESC`, and the order is not configurable.** Four
  reasons, and they all come from `id` being the primary key: in InnoDB it _is_
  the clustered index, so the scan needs no sort step; every primary table
  already emits `KEY status (status)` and InnoDB appends the PK to every
  secondary index, so that key is physically `(status, id)` and the feed query
  is a plain range scan on something already shipped; the cursor is one column
  and needs no tie-break, where a `created_at` cursor needs
  `(created_at < ? OR (created_at = ? AND id < ?))` because the column is
  second-resolution and the naive form silently drops a row at every page
  boundary; and `id` never changes, so editing a row cannot reorder a feed under
  a reader. Not offset paging either — a feed takes inserts at the head, so
  `OFFSET N` skips and duplicates across pages, and nothing in the phone has a
  jump-to-page control to pay for that with.
  - Wire shape is a payload concern, so `get` stays `get` and `shared/routes.ts`
    needs nothing: `{ cursor?, limit? }` in, `{ rows, nextCursor }` out.
    `nextCursor: null` means the end, and a client must be able to tell that
    from "ask again" or the scroll never terminates.
  - The cursor is a **bare row id**, validated by `requirePositiveInt`. It needs
    no signing — it names a position in a result set the caller is already
    authorized to read — but it must never name a _column_: the sort column
    comes from the declaration, and a payload offering one is ignored rather
    than honored.
  - An over-large `limit` is clamped to `maxPageSize` rather than rejected. The
    request is legitimate; only the number is not.
  - **A custom action pages itself, so it clamps itself** — `ServiceEndpoint`
    only wraps the generic `get`. Use
    `pageBounds(data, service.resolved.paging)` from `server/lib/payload.ts`
    rather than writing the four lines again, and pass the resolved declaration
    rather than retyping the numbers: that is what stops a change to a `paging`
    block from silently missing that service's own actions. `id DESC` still, and
    the cursor is still the row id of whichever table the query walks — for a
    join that is the **driving** table, not the one being joined on. Blabber's
    `profile` and `following` and the accounts service's `followers` and
    `following` are the four worked examples.
- **`access.membership` declares how membership is decided, as data.** Never a
  SQL fragment: §2.9's identifier allowlist has to extend across the join, and a
  caller-supplied `where` is the exact hole it exists to close.
  `{ table, foreignKey, localKey?, citizenColumn?, liveWhileNull? }` derives the
  inherited `Repository.isMember`, which is what a custom action calls.
  - `localKey` is what makes it general rather than a Conversations special
    case. A conversation's membership is keyed on its own `id`; a _message_'s on
    its `conversation_id`. Same join table, different local column — without it,
    Messages was inexpressible.
  - Declaring `membership` with neither axis set to `members` is **allowed**,
    and Conversations is why: its generic writes really are owner-scoped, while
    `read`/`archive`/`delete` are custom actions that check participation.
    Rejecting that would push it back to a hand-written predicate.
  - `liveWhileNull: 'left_at'` is the liveness rule. It used to be re-typed into
    every participants query by hand; omitting it means a player who left a
    thread can still act on it.
- `indexes` takes full ordered column lists, either bare
  (`['citizenid', 'status']`, named by joining) or explicit
  (`{ name: 'citizenid_status_updated', columns: [...] }`). Prefer explicit: the
  derived name is what appears in EXPLAIN output, and MySQL caps index names at
  64 characters. A name that collides with one the primary table already emits
  (`status`, `citizenid_status`) is rejected at declaration time — it would
  otherwise be MySQL error 1061 at apply time.
- `default` on a field emits a SQL default. Set it when migrating an existing
  table — `favorite tinyint(1) DEFAULT 0` behaves differently from
  `DEFAULT NULL` once anything aggregates.
- **`table` overrides the table name; the default is `mica_<id>`.** Two apps may
  not declare the same table, and the check is on the resolved name rather than
  the id.
- **`reportable` and `reactable` opt a table into Reports and into
  `mica_account_reactions`, and each carries its whole rule.** `reportable` is
  `{ label, previewColumn }`; `reactable` is `canReact(account, rowId)`,
  `visibleTo(ids, citizenid, appId)` and an optional `emoji` set, absent meaning
  the open palette. Core reads both from the declarations at call time
  (MICA-391), so an add-on's rows can take reactions without a list in Accounts
  naming its table; before that, Glimpse had to edit core to be reactable.
- **A social app registers with the shared `accounts` and `dms` services through
  one call**, `defineSocialApp(appId, { accounts?, dms?, onBlocked? })` from
  `server/lib/socialApp.ts`, made once at import in the app's own service file
  (MICA-394). `accounts` is the per-app account policy (cap, `listed`), `dms`
  the DM policy (`canSend`, `canRead`, `notify`), `onBlocked` what a block in
  that app also does. A second definition for the app throws before registering
  anything, and a registry that refuses undoes the rest, so an app is never
  half-wired. `reportable` and `reactable` stay on the declaration.
- **`options` passes through to `ServiceEndpoint` to turn a generic action off**
  — `{ disableGet, disableCreate, disableUpdate, disableDelete }`. Reach for it
  when the generic shape is not merely incomplete but wrong: Blabber disables
  `create` because a post has to prove the account it claims belongs to the
  caller, and the shared `dms` service additionally disables `update` because a
  sent message is not editable, so there is nothing for it to do. Some of these
  are set for you — `read: 'members'` implies `disableGet`, `write: 'server'`
  implies no create or update — and declaring one that is already implied is
  harmless.
- **An index may be `unique: true`.** Either form takes it:
  `{ name, columns, unique: true }`. It is a constraint, not an optimisation,
  and it is the right tool where the alternative is find-then-insert with a race
  two rapid taps will find — Blabber's one-mouth-per-account and one like per
  account per post are both enforced this way, and both translate the driver's
  duplicate error into something a player can read. A unique index over a
  nullable column constrains only the non-null rows, which is what makes
  `(account_id, mouth_of)` safe on a table where ordinary posts have no
  `mouth_of` at all.
- **A table with a unique index must say what a create does after a delete**
  (`uniqueAfterDelete`, MICA-321). `delete` is soft, so a deleted row keeps
  holding every unique key it is under, and the same key created again is a
  duplicate-key error (MICA-318). `'revive'` makes `create` bring back the
  caller's own `'deleted'` row under that key — scoped by `citizenid` and, on a
  device-owned table, `device_id` (§2.9), never a moderated row or another
  owner's — writing the new values, resetting the rest to their defaults and
  refreshing `created_at`; a revive that loses a race falls through to the
  insert. `{ optOut: '<reason>' }` keeps the error, and the reason is the record
  of why: a handle taken for good, an upsert with real deletes, a feed ordered
  by id that a revived row would corrupt (MICA-330). The declaration throws for
  a unique index with no decision, a decision with no unique index, a blank
  reason, a revive over an encrypted key column, or a revive table with a
  `NOT NULL` column that has no default and is not in every key — a revive would
  reset that column where an insert would refuse.
  `server/__tests__/uniqueKeyDecisions.test.ts` holds every table to it.
- Per-column `index: true` is shorthand for an index paired with `citizenid`.
  Right for an owner-scoped table, dead weight on a public one that never
  filters by owner — declare those explicitly instead.
- The generic filter now understands null: `{ reply_to: null }` emits `IS NULL`.
  There is still no equality meaning "has a parent", which is why Blabber's
  profile tabs are a custom action.

### Which tables follow the phone

Since MICA-282 a table's data can belong to the **phone** rather than to the
character as a whole, and since MICA-438 the phone is the character's one phone:
the item that opens it is a key and carries nothing, and a character has exactly
one phone and one tablet. A service opts in with `deviceOwned: true`, which
injects a nullable `device_id` column and a `device_id` key, makes every generic
action scope by the caller's device as well as their citizenid, and hands custom
handlers the device id as their sixth argument. The id is resolved by
`ServiceEndpoint` from the caller's own `mica_devices` row
(`services/Devices.ts`, through `lib/deviceIdentity.ts`), never from a payload
and never from an item — `device_id` is refused by the write and filter
allowlists whatever a client sends (MICA-281). Because a character has one
device of each kind, `device_id` says which of the character's devices a row
belongs to, phone or tablet; it no longer tells one of their phones from
another.

**The predicate is still both, and `citizenid` is the device's owner.** Every
read and write on a device-owned table names `citizenid = ? AND device_id = ?`.
The `citizenid` on such a row, `mica_devices` first, is the citizen the device
belongs to, and it stays the orphan sweep's key. Nothing rewrites it:
`resolveDevice` finds the row by the caller's own citizenid (`identityDevice` in
`services/Devices.ts`), so there is never a row of somebody else's to skip. On a
server that gates a device on an item, a player holding none is answered
`'none'` and refused with `server.phone.notHeld`; the item gate
(`lib/deviceItem.ts`) counts the item by name and nothing else.

That rules out, for anyone adding a table or a write path: a statement that
rewrites `citizenid` on a device-owned row to the player in hand. Before
MICA-436 a handover did exactly that, across every table with a `device_id`
column, and a possessed item was full read access to its owner's phone. A new
device-owned table needs nothing to follow its phone. One named write still sets
`citizenid` on a phone's rows, and sets it to the phone's owner:
`ConversationRepository.ensureLineParticipant` reopens a line thread's
membership for the phone it left.

**A tablet is a device too (MICA-264).** `mica_devices.kind` says which, and a
device-owned table keys a tablet's rows on the tablet's own id exactly as it
keys a phone's, so nothing above changes shape. Which devices a service answers
is declared with `devices` (default `['phone']`), on `defineService` or on a
hand-built `ServiceEndpoint`'s options; a request from a device not listed is
refused before the player lookup. Notes, Settings and Lockscreen list
`['phone', 'tablet']` and so hold separate rows per device. Admin, Reports,
Store, Privacy, Mail and the shell list both and are not device-owned, so either
device reads the character's rows (Mail's app is still phone-only; the service
answers a tablet so it can follow without a server change). Everything else
keeps the default. The app manifest's `devices` decides where an icon shows;
this decides what the server answers, and the two should agree.

**The split, decided table by table** — a table moved by accident is a data-loss
bug that looks like a feature, so the reasoning is written down:

| Follows the phone (`deviceOwned`)                          | Why                                                                                                                     |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `mica_contacts`, `mica_notes`, `mica_media`, `mica_places` | What is stored _on_ a device                                                                                            |
| `mica_lockscreen`, `mica_settings`                         | A passcode and a theme are the device's                                                                                 |
| `mica_notifications`, `mica_phone_call_log`                | Arrive at, and are logged by, one phone                                                                                 |
| `mica_blocklist`                                           | Kept per phone; **enforced** per citizen, see `isBlocked`. No events yet (MICA-414), so nothing writes it until MICA-64 |
| `mica_messages_participants`                               | Membership: the thread lives on the phone                                                                               |
| `mica_battery`                                             | The charge is the device's; a bank charges the one in hand (MICA-283)                                                   |
| `mica_devices`, `mica_phone_numbers`                       | The phone itself, and its number (MICA-284)                                                                             |

| Stays with the person                                                           | Why                                                                                               |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `mica_accounts`, `mica_blabber`, `mica_blabber_dms`, `mica_blabber_attachments` | Social identities are the person's                                                                |
| `mica_hodlr`, `mica_marketplace`, `mica_marketplace_attachments`                | Money and listings — a lost phone must not take them with it                                      |
| `mica_highscores`, `mica_reports`, `mica_audit_logs`                            | Scores, moderation and audit are about the person                                                 |
| `mica_mail`                                                                     | Addressed to the character by other resources, by citizenid                                       |
| `mica_messages`, `mica_messages_attachments`, `mica_messages_reactions`         | Authored content: the author keeps authorship, the _thread_ follows via participants              |
| `mica_messages_conversations`                                                   | The creator's row; its `participant_a`/`participant_b` are **phone ids**, so a pair is two phones |

**Unique keys are per device.** `mica_lockscreen`, `mica_settings`,
`mica_blocklist` and `mica_messages_participants` are unique per phone, not per
citizen, because a character's phone and their tablet each have a passcode, a
theme, a block list and a membership in a thread of their own.
`0002_phone_data_follows_the_phone` did the swap, at a time when a character
could hold several phones; a new device-owned table with a per-owner unique key
should name `device_id` in it from the start.

**Rows written on a player's behalf** — a notification, a photo dropped on them,
a contact a job hands them, a call logged against them — land on the phone
`phoneForCitizen` resolves, which is the character's one phone (`identityPhone`
in `services/Devices.ts`), created if they have none yet. It does not matter
whether they are online or holding an item. A row addressed by **number** lands
on the phone that owns the number (`readPhoneIdByNumber`).

**After a robbery, those rows wait on the phone** (MICA-339). A thief holding
the victim's item opens the thief's own phone, so the rows filed under the
victim keep landing on the victim's, where only they can read them, whenever
they next hold a phone item. That is a phone in a stash, and the owner chose it
that way.

**Every server resolves the same way.** An ungated qb server, standalone,
es_extended's own inventory and a gated ox_inventory server all find or create
the citizen's `mica_devices` row of that kind by their citizenid; nothing is
read from or written to an item. This is what used to be called the _identity
phone_, the path a server took when no inventory could carry a phone id, and
since MICA-438 it is the only path. The `claimed` column that tracked whether an
item had adopted it is unused: every insert leaves it at its default and no read
names it, and it is kept only because dropping it would be a schema change for
nothing. A player on a gated server holding no phone item is refused with a
player-facing message, because the phone is closed for them.

**A character with several phone rows** — only a database an earlier build ran
on can have them — uses the one whose `updated_at` is newest, then the highest
`id`; the others stay where they are. `docs/phone-as-an-item.md` has the rest.

### Declaring the custom actions: `contract`

Generic CRUD derives its allowlist from the columns. A custom action has no
column to derive from, so since MICA-195 it declares its input once, in a
contract, and `ServiceEndpoint` parses the payload against it before the handler
runs:

```ts
// shared/contracts/media.ts
import { defineContract } from '../contract';
import { s } from '../schema';

export const mediaContract = defineContract({
  id: 'media',
  actions: {
    shareLocation: {
      input: s.object({ label: s.string({ max: 255 }).optional() }),
      clientPrepared: true
    }
  }
});
```

`shared/schema.ts` is the DSL: `s.string`, `s.int`, `s.positiveInt`, `s.number`,
`s.boolean`, `s.enum`, `s.array`, `s.object` (strict — an unknown key is
refused, which is the point), plus `.optional()` and `.nullable()`. Every schema
also carries a Standard Schema v1 `~standard`, and the contract accepts anything
that does, so an add-on may bring zod, valibot or arktype for its own service.
`shared/contracts/index.ts` is a generated barrel; add a file, never edit the
index.

The service links the two with
`defineService({ ..., contract: mediaContract })`, and
`registerEvent('shareLocation', handler)` then hands the handler the parsed,
typed input. Registering an action the contract does not declare throws at
start; declaring one nothing registers fails
`server/__tests__/reachability.test.ts`. `clientPrepared: true` marks an action
whose client relay must run a native first (today only `shareLocation`, for the
street name).

**An add-on declares its contract in its own server file**, not under
`shared/contracts/`: `sdk/coreBoundary.test.ts` refuses an add-on id in a core
directory, and an add-on outside this repo has no `shared/` to write into
anyway. Notes, Blabber and Hodlr are the in-tree examples.

What a schema cannot say, the handler still says: whose row it is, whether the
caller is a member, whether an admin is asking. A schema states what a field is,
never whose.

### Identity: one accounts table, shared

`mica_accounts` (`server/services/Accounts.ts`) is the identity every social app
posts under — a handle, a display name, an avatar, a bio — with `app` as a
column rather than one table per app, because those fields do not differ between
a Twitter-alike and an Instagram-alike. An app-specific _presentation_ field, if
one ever genuinely exists, goes in its own table keyed on `account_id`.

Two consequences worth knowing before building on it:

- **A player may hold several accounts per app**, so nothing keyed on identity
  here is one-per-citizenid. `citizenid` stays the ownership anchor and never
  leaves the server; the display identity is `account_id`. This is the concrete
  reason `private`/`publicColumns` exists above — a public read that carried the
  citizenid would correlate two deliberately-separate identities back to one
  person.
- **A payload naming an account is not proof of owning it.**
  `ownedAccount(id, citizenid, app)` is the check, and every action that writes
  as an account calls it first (AGENTS.md §2.9). Without it a player posts under
  anyone's handle by guessing an id.
- **But a _read_ about an account is usually nobody's to own.** `followers` and
  `following` have no ownership check on purpose: requiring one would mean you
  could only see your own followers, which is not what the count on a stranger's
  profile is counting. What has to hold instead is the projection —
  `publicColumns`, so `citizenid` is withheld. A follower list is the single
  screen that would otherwise correlate every alt in the graph back to one
  person, so the rule to carry over from a write is "check the projection", not
  "check the owner".

`handle` is `clientWritable: false` and claimed once: renaming it would silently
break every mention of it, and there is nothing to un-break it with.

### Blabber is the worked example of a public read

`server/services/Blabber.ts` is the first table in this codebase whose rows are
readable by players who do not own them, so it is the first real consumer of
nearly everything in this section: `read: 'public'` with mandatory keyset
paging, `access.editWindow`, `publicColumns` withholding `citizenid`, and the
accounts table above. Read it before writing another public service — the
comments there record which decisions were forced and which were free.

A reply and a **mouth** (a repeat; with a body, a quote) are both
self-references on the same table rather than tables of their own, because a
reply is a Blab and a mouth is a Blab: they inherit the feed, the paging, the
edit window and the moderation predicate instead of duplicating them. Counts are
read in one batched `engagement` action rather than three per row, and are
deliberately **not** denormalised onto the Blab row — a `like_count` column is a
second copy of a fact the likes table already holds, and it drifts the first
time a like is removed by a path that forgets to decrement.

`server/services/DirectMessages.ts` (service id `dms`, table `mica_blabber_dms`,
MICA-390) is one-to-one **by construction**: two account columns and no
participants table, so there is no shape a third person could be added to. It
belongs to no app: every action names the `app` its two accounts live in, and a
per-app policy registered with `registerDmPolicy` decides who may message whom
there — Blabber's is open, Spark's requires a match — while the shared rules
(blocks either way, no messaging yourself, both accounts in the same app) stay
in the service. An app with no policy is refused. The table kept Blabber's name
because every sealed body is bound to it (`contentCipher`); renaming it would
mean re-sealing every message. Contrast Conversations, which needs a join table
precisely because a thread there can grow, and pays for it with `left_at`,
roles, and a membership predicate in every query. Reach for `access.membership`
when a thread can grow; reach for two columns when it cannot.

### Apps that own more than one table

The primary `schema` describes a table in the standard micaOS shape: `id`,
`citizenid`, `status`, `created_at`, `updated_at` supplied by the framework.
Join and attachment tables do not fit that — `mica_messages_participants`
carries `role`, its own status enum and two nullable timestamps;
`mica_messages_attachments` carries neither `status` nor timestamps. Declare
them as `childTables`:

```ts
childTables: [
  {
    name: 'mica_messages_attachments',
    columns: {
      message_id: {
        type: 'int',
        notNull: true,
        references: { table: 'mica_messages', column: 'id' }
      },
      photo_id: {
        type: 'int',
        notNull: true,
        references: { table: 'mica_media', column: 'id' }
      }
    },
    indexes: [['message_id']]
  }
];
```

- **DDL-only.** No repository is derived and no events are registered — a child
  table is reached through named methods on the primary repository. Its point is
  that `pnpm generate:sql` emits a **complete** schema; without it the generated
  file looks authoritative while leaving dangling foreign keys, which is worse
  than no file.
- **Nothing is implicit.** Declare every column. `autoIncrementId: false` drops
  even the `id`.
- Child tables are emitted after the primary table so foreign keys resolve.

Use the full column vocabulary when mirroring an existing table, or the
generated DDL is quietly weaker than the real one: `type: 'enum'` with `values`
(a varchar stand-in drops the database-level constraint), `defaultNow` and
`onUpdateNow` for timestamps (omitting `onUpdateNow` on an `updated_at` produces
a column that never moves), and `references` for any FK that is not `citizenid`.

### When an app needs custom repository behavior

`repositoryFactory` receives the resolved schema; subclass the exported
`SchemaRepository` so the result still inherits the identifier allowlist and the
ownership scoping. Overriding a read is additive — it is not a way around §2.9,
and there are tests asserting that.

```ts
repositoryFactory: (resolved) =>
  new (class extends SchemaRepository<Photo> {
    async findAll(where: Partial<Photo> = {}) {
      return (await super.findAll(where)).map(coerceImage);
    }
  })(resolved);
```

Media uses this because `image` can come back as a Buffer depending on driver
and column type, which would cross NUI as `{type:'Buffer',data:[...]}` and
render as nothing.

### Generating `mica.sql`

**`mica.sql` is generated in full and must not be hand-edited.** It holds the
framework half — the audit ledger, which has no owning module and does not fit
the app-table shape, and whose DDL is `auditLogDdl` in `server/lib/schemaSql.ts`
— followed by every app table in dependency order. Editing the output
reintroduces exactly the drift the generator removes, and a stale copy silently
breaks the `columns` allowlist's safety property (AGENTS.md §2.9): that
allowlist is only sound while it matches the real table.

It used to be `mica.sql` plus one numbered file per service in `sql/apps/`,
imported in filename order because foreign keys cross app boundaries. That
worked and cost three things: a rule every server owner had to be told, a
numeric prefix that renumbered existing files whenever an app was added, and two
places to look for one schema. One file in the order the generator already
computed removes all three.

#### The dev reset

`pnpm generate:sql:reset` additionally writes `sql/dev-reset.sql`: a single file
that **drops every `mica_`-prefixed table in the schema it is run against** —
audit ledger included — then recreates the whole schema. Development only.

- It discovers tables at apply time from `information_schema` rather than
  listing the declared ones, because the point is to clear orphans left by a
  renamed or deleted declaration.
- Scoped by `table_schema = DATABASE()`, so it cannot reach another schema, and
  it no-ops if no database is selected.
- **Gitignored on purpose.** A committed "wipe everything" file is a footgun for
  anyone who clones the repo. Regenerate it when you need it.
- Never emitted by plain `pnpm generate:sql` — the flag is required.
- Nothing in this repo connects to a database. Apply the file yourself in a DB
  client; it uses `PREPARE`/`EXECUTE`, so it will not run through oxmysql.

`pnpm generate:sql` writes `mica.sql`, which is **committed**. On an **empty**
database micaOS creates the same schema itself at first start (MICA-306,
`server/lib/schemaBootstrap.ts`), from the same declarations, with plain
`CREATE TABLE` so nothing can silently no-op; `generatedSchema.test.ts` holds
the runtime statements to the generated files. That is the only runtime DDL. It
never runs against a database holding any micaOS table, because
`CREATE TABLE IF NOT EXISTS` silently does nothing against an existing table, so
a schema change applied that way would be a no-op with no error — the same
silent-failure shape as a missing NUI layer. Regenerate and review the diff.

What a running server _can_ do is bring an existing table up to date, and only
when an operator asks it to by name: `micaschema apply` runs the versioned
migrations and then the additive plan. Its `CREATE TABLE IF NOT EXISTS`
statements are exempt from the objection above: the ledger
`mica_schema_migrations` has a single fixed shape, and the additive plan creates
a declared table only after reading that it does not exist, then adds missing
columns to the ones that do. "Already there" really is nothing to do, rather
than a change quietly skipped.

**The numeric prefix is apply order, and alphabetical would be wrong.** Foreign
keys cross app boundaries — `mica_messages_attachments` references `mica_media`,
and `messages` sorts before `photos`; `mica_blabber` references `mica_accounts`.
`orderAppsByDependency` in `scripts/generate-sql.js` topologically sorts the
declared services and numbers the files, so globbing the directory or importing
it in name order is correct by default rather than correct if you happen to read
the DDL first. Targets nothing owns (`players`) are external and do not
constrain the order. The prefix is positional, so **adding an app can renumber
existing files** — that is a real diff, not a spurious one, and stale output is
deleted rather than left to orphan.

Every micaOS-owned table is now declared. `server/repositories/` holds
`SchemaRepository` subclasses for the two apps with multi-table queries — the
declaration owns the schema, the subclass owns the joins the single-table
generic path cannot express.

### The owner column need not share micaOS's collation

Every micaOS table is created `COLLATE = utf8mb4_unicode_ci` (`TABLE_COLLATION`
in `server/lib/schemaSql.ts`). The framework's owner column —
`players.citizenid` on qb, `users.identifier` on ESX — often does not carry the
same one: both frameworks create it with no explicit collation, so it takes the
server default, which MariaDB 11.4 moved to `utf8mb4_uca1400_ai_ci`.

Nothing depends on them matching any more. micaOS declares **no foreign key onto
the framework's table** on either framework (MICA-300): on qb the `players`
cascades used to fail at DDL time with errno 150 on a mismatch, and worse, took
a deleted character's rows inside the database before any evidence hold could
apply; migration `0006_players_foreign_keys_dropped` removes them from existing
installs. Every comparison against the owner table is either against a **bound
parameter**, which has no collation of its own and is coerced to the column's
(`PlayerDirectory` looks names up that way, and
`ConversationRepository.findParticipantsForConversations` deliberately does not
join the character table), or the orphan sweep's, which reads the owner column's
charset and collation from `information_schema` once per sweep and converts
micaOS's side to them —
`ow.<column> = CONVERT(t.citizenid USING <cs>) COLLATE <coll>` — leaving the
owner column bare so its primary key still serves each lookup (MICA-299). A
collation it cannot read, or a name that is not a plain identifier, refuses the
sweep as `owner-unreadable` rather than guessing. So there is no collation check
before `micaschema apply` any more. **A new column-to-column join against
`players` or `users` must collate the same way**, or it fails with errno 1267
"Illegal mix of collations" on exactly the servers that have been fine so far.

### Who cleans up after a deleted character

With no foreign key onto the framework's table, micaOS hides a deleted
character's rows itself, in two places: the local server event
`mica:server:shell:characterDeleted` (fired by an owner's deletion flow), and
the orphan sweep at every resource start, which hides rows whose owner no longer
exists. Both go through `purgePlanned` in `server/lib/sweep/purge.ts` (MICA-168,
MICA-300, MICA-428), and **neither deletes anything**: each row moves to
`erased` and stays, with `updated_at` pinned. A `moderated` row (MICA-426) stays
`moderated`, with its takedown told the owner erased it. Several survive live:
reports the character filed that staff have not resolved, their rows in the
audit ledger (never swept), and their phone number (`mica_phone_numbers`), so it
is never issued again. Their phone, passcode and battery (`mica_devices`,
`mica_lockscreen`, `mica_battery`) are erased with the rest (MICA-440): on ESX
the next character in a deleted character's slot has the same citizenid, and
would otherwise inherit them. A table with no `status` is skipped. The rows that
hang off an erased account or profile (follows, blocks, reactions, ears, swipes,
matches) are erased with it, through `registerDependentRows`. A row that belongs
to somebody else and only names the character stays, with the name cleared where
its column is `onErase: 'clear'` (MICA-522).

**A shared row stays while others are in it** (`registerSharedRows`, from
`lib/orphanSweep.ts`). A service whose rows other players share through a
membership table registers the row table, the membership table, its reference
column, its owner column and its `left_at` column. A purge then leaves that row
live while any other member is `active`, erases the owner's own membership and
marks it left, and the next orphan sweep erases the row once the last member has
gone. Messages' threads and Dark Chat's channels register theirs
(`server/services/Conversations.ts`, `Darkchat.ts`); one registered twice
throws.

### Never read another resource's tables

Some data micaOS displays belongs to a different resource — bank transactions to
the banking script, character data to the core. **Go through that resource's
exports, behind a `*Bridge` in `server/lib/`.** Querying their tables directly
couples micaOS to a schema it does not own, breaks on their migrations, and can
read stale data: Renewed-Banking keeps transactions in an in-memory cache that
`player_transactions` lags behind, so the export is both correct and fresher
than the table.

A bridge's other job is to **normalize**, because these resources disagree in
ways that fail silently. Renewed stores `amount` as a positive magnitude with
the direction in `trans_type`; anything inferring direction from a negative
amount renders every withdrawal as a credit. Normalize onto the
`shared/types.ts` shape at the boundary, keep the pure mapping in an exported
function so it is testable without a running server, and make the mock emit the
same normalized shape — otherwise `pnpm dev` disagrees with production and hides
the bug.

Such an app has **no table and no declaration**: pass `null` as the repository
to `ServiceEndpoint` and disable every generic CRUD action. `Bank` is the worked
example.
