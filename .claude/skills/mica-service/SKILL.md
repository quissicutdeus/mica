---
name: mica-service
description:
  Declare or change a server service, table, or schema. Use when adding a
  defineService declaration, changing a column, adding an index, writing a
  migration, exposing a public or membership read, or wiring an app to a
  resource it does not own. Covers mica.sql generation and micaschema apply.
---

# Declaring a service, and changing a schema

A **service** is a named group of server actions, usually backed by a table,
declared once via `server/lib/defineService.ts` — never a hand-written
repository plus endpoint. One declaration derives the repository, the write
allowlist, the CRUD net events, and the DDL.

`docs/schema-and-services.md` is the authority — every field, the
accounts/identity model shared social apps build on, Blabber as the worked
public-read example, and the `mica.sql` generation and dev-reset mechanics. Read
it before your first `read: 'public'` or `access.membership` service.

## The declaration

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

- `id`, `citizenid`, `status`, `created_at`, `updated_at` are **supplied by the
  framework**. Declaring one in `schema` is an error.
- `access` is two independent axes. `read` and `write` are each `'owner'`
  (default), `'public'`, or `'members'`; `write` also takes `'server'`.
- **`read: 'public'` requires `paging`** — `defineService` throws without it,
  since an unpaged public read returns the whole table.
- `'members'` and `'public'` reads register no generic `get`. Membership needs
  `access.membership`
  (`{ table, foreignKey, localKey?, citizenColumn?, liveWhileNull? }`), which
  derives `Repository.isMember`.
- `access.editWindow` (seconds) time-boxes an **ownership-scoped update only**,
  never `delete`.
- `ColumnDef.private: true` withholds a column from a public read's projection.
  `citizenid` is withheld from every public projection automatically.
- `paging` is always keyset on `id DESC` — never offset, never configurable.
  `{ cursor?, limit? }` in, `{ rows, nextCursor }` out, `nextCursor: null`
  meaning end of list.
- `childTables` declares join/attachment tables: DDL only, no repository or
  events derived. Declare every column explicitly.
- `reportable` opts a table into Reports (`{ label, previewColumn }`), and
  `reactable` opts it into `mica_account_reactions` and carries the whole rule:
  `canReact(account, rowId)`, `visibleTo(ids, citizenid, appId)`, and an
  optional `emoji` set (absent means the open palette). Core reads both at call
  time (MICA-391); no list in Accounts or Reports names a table.
- A social app on the accounts layer registers its account policy, DM policy and
  block handler through one `defineSocialApp(appId, {...})` call from
  `server/lib/socialApp.ts` (MICA-394), never the individual registers.
- `repositoryFactory` subclasses `SchemaRepository` for reads the single-table
  generic path cannot express, without losing the identifier allowlist or the
  ownership scoping. `server/repositories/` holds the two that need it.
- `table` overrides the default `mica_<id>`; `options` (`disableGet`,
  `disableCreate`, …) turns off a generic action the shape doesn't fit.
- **A unique index needs `uniqueAfterDelete`** (MICA-321): `'revive'` (create
  brings back the caller's own deleted row under the key) or
  `{ optOut: '<reason>' }`. `delete` is soft, so without a decision the same key
  created again is a duplicate-key error. `uniqueKeyDecisions.test.ts` fails on
  an undecided table; `docs/schema-and-services.md` has the rules.

**An app with no table** — Bank — has no declaration: pass `null` as the
repository to `ServiceEndpoint` and disable every generic action.

## Security is not optional here

Every field and row id in a payload is attacker-controlled, and a registered net
event is reachable whether or not the app calls it. The declaration is what
makes the guarantees hold:

- **Never interpolate a payload key into SQL.** MySQL cannot parameterize an
  identifier, so keys are checked against the repository's `columns` allowlist,
  derived from the declaration.
- **Never mutate a row without an ownership predicate.** A row id is never
  authorization. Shared rows check `Repository.isMember`. Privileged writes get
  a **named** repository method over `protected updateUnscoped` — never a
  service-level bypass.
- `clientWritable` declares the writable set per table; `id`, `citizenid`,
  `created_at`, `updated_at` never are, and `status` is excluded everywhere.
- Do not register a generic action the app does not use.
  `server/__tests__/reachability.test.ts` enforces that.

Full model: `docs/security.md`. Constraints: AGENTS.md §2.9.

## Changing a schema

**Write the change once, in the declaration**, then `pnpm generate:sql`.

`mica.sql` is generated in full and committed. Never hand-edit it — a stale copy
silently breaks the `columns` allowlist, whose safety property holds only while
it matches the real table. The same declarations drive the first-start create on
an **empty** database (MICA-306, `server/lib/schemaBootstrap.ts`), and
`generatedSchema.test.ts` holds the two to each other. That create is the only
runtime DDL: it never runs against a database holding any micaOS table, so a
schema change to a live install still needs `micaschema apply`.

A live install is brought up to date by **`micaschema apply`** from the server
console (console-only, `source === 0`). It runs versioned migrations
oldest-first, **then** the additive pass (create any missing table, then
`ADD COLUMN` / `ADD KEY`) — that order is a correctness requirement, not a
preference: run the additive pass first and a rename finds an empty column
already sitting under the new name with the real data stranded. MySQL DDL is not
transactional, so both halves stop at the first failure rather than retrying
blind.

**A new `timestamp` column breaks reads, not only writes, until that apply
runs** (MICA-512). Every generic read (`findById`, `findAll`, `findDeleted`)
names each declared time column again as its epoch-ms instant, so a column the
live table does not have yet fails the read outright, where `SELECT *` used to
keep working. Say so in the changelog's "Action required" entry for any change
that adds one.

In development, against a database you don't mind losing:
`pnpm generate:sql:reset` writes a drop-and-rebuild file. **Ask before running
it** — it is destructive, and the output is gitignored on purpose.

### When you need a migration

A **rename, retype, widened enum, or drop** is not inferable from a diff — the
planner reports those as drift and never touches them. One TypeScript file per
breaking change in `server/migrations/`, `NNNN_snake_case_description.ts`:

```ts
export const migration: Migration = {
  id: '0001_rename_media_image_to_data',
  description: 'mica_media.image becomes mica_media.data',
  up: async () => {
    await Database.query('ALTER TABLE `mica_media` CHANGE COLUMN ...', []);
  }
};
```

- The export is named `migration`, exactly — the barrel generator imports that
  name.
- `id` must equal the filename stem (`server/__tests__/migrationsSeed.test.ts`),
  and the number is apply order. Ids sort as strings, so keep the width.
- **Re-run `pnpm generate:sql` afterwards**, or a fresh install runs the
  migration against a table that never needed it. Same test catches it.
- Forward-only. Fixing a bad migration is a new migration; a `down` for a
  narrowed varchar cannot be written honestly.
- `import type { Migration }` — a value import closes a runtime cycle.
- Nothing but migrations and the generated `index.ts` lives in that directory.

## Never read another resource's tables

Bank transactions, character data — go through that resource's **exports**,
behind a `*Bridge` in `server/lib/`. Querying their tables couples micaOS to a
schema it does not own and can read stale data.

The bridge also **normalizes**, because these resources disagree silently:
Renewed-Banking stores `amount` as a positive magnitude with the direction in
`trans_type`, so anything inferring direction from a negative amount renders
every withdrawal as a credit. Normalize onto the `shared/types.ts` shape at the
boundary, keep the mapping in an exported pure function so it is testable, and
make the mock emit the **same** normalized shape — otherwise `pnpm dev`
disagrees with production and hides the bug.

## Done

New or changed server logic **gets a test** in `server/__tests__/` — server code
is checked strictly under TS 7, but its tests are excluded from `tsc` and `tsc`
cannot prove behaviour.

Those tests mock `Database`, so they assert SQL text, never what MariaDB does
with it. Two opt-in suites run the real thing in a throwaway Docker container,
and CI runs both on every push (`build-test.yml`): **`pnpm test:migrations`**
applies the versioned migrations through the real `runPendingMigrations`, and
**`pnpm test:schema`** drives the real repositories against both framework
shapes. A migration, a new column or index, or a changed repository query runs
the one that covers it before it is called done — MICA-153 passed every mocked
assertion and aborted half-way through `ADD UNIQUE KEY` on the first real
database. `pnpm verify` runs `test:schema` whenever Docker answers and prints
NOT RUN otherwise (MICA-465); `test:migrations` joins it only with
`--migrations`. Run on its own, neither skips quietly: no Docker is a failure,
and the report says it could not run. What only a live FXServer shows —
oxmysql's actual answer, `micaschema apply` from the console — is the in-server
suite under `integration/` (MICA-302).

**In a lane, run the gates the brief names and never `pnpm verify`** — two
verify runs collide on port 4173 and `web/dist`, and the lead runs it once over
the integrated tree. Outside a lane, `pnpm verify` (AGENTS.md §9).
