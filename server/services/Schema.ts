// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { SchemaMigrator } from '../lib/SchemaMigrator';
import { resetStatusWrites } from '../lib/statusWrites';
import { runPendingMigrations, reportPendingMigrations } from '../lib/migrations';
import { isAdmin } from './Admin';
import { notifyPlayer } from '../lib/shell';
import { dropOwnerForeignKeys, reportOwnerForeignKeys } from '../lib/ownerForeignKeys';
import { whenSchemaReady } from '../lib/schemaBootstrap';
import { schemaReady } from '../lib/schemaReady';
import { isNoop } from '../lib/migrate';
import { traceOf } from '../lib/sqlErrors';

/**
 * Schema reconciliation at resource start, plus a dry run and an explicit apply on demand.
 *
 * Triggered by `onResourceStart`, not import order, so every `defineService` call has
 * registered before the declarations are read.
 */

/**
 * `micaschema apply` — actually change the database.
 *
 * Console-only: `source === 0` is the trust tier AGENTS.md §1 already draws around the
 * server console, and it is the one that can take a backup first, which an in-game admin
 * typically cannot. One command rather than two, because an operator thinks "bring my
 * database up to date", not "apply the two kinds of change separately". See AGENTS.md §8,
 * "Schema changes", for the whole design.
 *
 * **Versioned migrations first, then the additive pass**, and the order is the load-bearing
 * part. The additive planner reads the declaration, which already describes the *post*-
 * migration shape: given a migration renaming `image` to `data`, the planner sees `data`
 * declared, finds no such column live, and adds an empty one — after which the rename fails
 * on a duplicate column, and the real data is stranded in a column nothing reads. Running
 * the migration first leaves the additive pass looking at a table that has already caught
 * up, where its whole job is the columns no migration was ever written for.
 *
 * A failed migration stops the whole command. A half-migrated table is exactly the state
 * the additive planner cannot reason about, so patching it further is the one thing not to
 * do next.
 *
 * **Before either, a standing step: drop every foreign key onto `players` (MICA-300)**, found
 * in `information_schema` whatever the ledger says. The ledger is not evidence here: an owner
 * who re-imports the current `mica.sql` over an existing qb database gets 0006 recorded as
 * applied while every `CREATE TABLE IF NOT EXISTS` keeps the old keys, and the cascade they
 * carry deletes reported evidence before any hold applies — silently, for good, if this trusted
 * the ledger. First rather than after the migrations, for three reasons:
 *
 * - The property must not depend on every migration succeeding. A failed migration stops the
 *   command, and nothing about it makes the cascade safer to keep.
 * - No migration needs the keys. 0001 was written while they stood, but only relied on the
 *   collations they forced to match, which dropping them leaves as they are.
 * - One migration is blocked by them: 0004 cannot widen a column a foreign key uses, and
 *   refuses on an ESX server whose tables carry keys onto `players` (imported from `mica.sql`
 *   by mistake). With them gone first, it widens.
 *
 * Migration 0006 is the same drop, recorded in the ledger; after this step it finds nothing.
 *
 * @returns whether everything it attempted was applied.
 */
export const runApply = async (source: number): Promise<boolean> => {
  if (source !== 0) {
    console.log('[micaschema] apply only runs from the server console.');
    return false;
  }

  // MICA-300. Stops the command when it cannot finish, like a failed migration.
  let dropped: number;
  try {
    dropped = await dropOwnerForeignKeys();
  } catch (error) {
    console.error(
      '[mica] could not drop the foreign keys onto players; nothing else was applied:',
      traceOf(error)
    );
    return false;
  }
  if (dropped > 0) console.log(`[mica] dropped ${dropped} foreign key(s) onto players.`);

  const result = await runPendingMigrations();
  // Some may have applied even if one failed: the held sweeps ask again (`lib/statusWrites.ts`).
  resetStatusWrites();
  for (const id of result.applied) console.log(`[mica] applied migration ${id}`);
  if (result.failed) {
    console.error(`[mica] migration ${result.failed.id} failed: ${result.failed.error}`);
    if (result.remaining.length > 0) {
      console.error(`[mica] not attempted: ${result.remaining.join(', ')}`);
    }
    console.error('[mica] additive changes were not applied — fix the migration first.');
    return false;
  }

  const additive = await SchemaMigrator.apply();
  // Whatever applied, the sweeps held on the schema ask again (`lib/statusWrites.ts`).
  resetStatusWrites();
  for (const line of additive.applied) console.log(`[mica] ${line}`);
  if (additive.failed) {
    console.error(`[mica] ${additive.failed.description} failed: ${additive.failed.error}`);
    if (additive.remaining.length > 0) {
      console.error(`[mica] not attempted: ${additive.remaining.join(', ')}`);
    }
    return false;
  }

  if (additive.applied.length === 0 && result.applied.length === 0 && dropped === 0) {
    console.log('[mica] schema is already up to date.');
  }
  return true;
};

/**
 * What the last `micaschema apply` of this start came to, for `micaschema status`.
 *
 * An apply answers long after the command returned, so whatever sent it over RCON, which hears
 * only what a command prints at once, never learns how it went. `scripts/deploy/deploy.sh` sends
 * the apply, asks this until it settles, and fails the deploy on anything but `up to date`.
 */
type ApplyStatus = 'not run' | 'running' | 'up to date' | 'failed' | 'differences remain';
let applyStatus: ApplyStatus = 'not run';

/**
 * Run an apply and then ask the database again, rather than trust that what was attempted
 * landed: drift the migrator refuses to touch is not an error to `runApply`, and is not up to
 * date either. Waits for the first-start check, so an apply sent the moment the resource is up
 * cannot run beside the create of a fresh database.
 */
const applyFromConsole = async (source: number): Promise<void> => {
  applyStatus = 'running';
  try {
    await schemaReady();
    if (!(await runApply(source))) {
      applyStatus = 'failed';
      return;
    }
    applyStatus = (await SchemaMigrator.plan()).every(isNoop) ? 'up to date' : 'differences remain';
  } catch (error) {
    applyStatus = 'failed';
    console.error('[micaschema] apply failed:', traceOf(error));
  }
};

/**
 * `micaschema` — print what would change, without changing it.
 *
 * Worth having even with `apply` available: it is how you check a live server before an
 * update, and how you see the drift the migrator deliberately refuses to touch.
 */
RegisterCommand(
  'micaschema',
  (source: number, args: string[]) => {
    // Before the sub-dispatch, so a player without the ace gets the same refusal whichever
    // form they typed. `apply` would still refuse them on `source !== 0`, but silently and
    // only in the server console — nothing in front of the player, and a log line they can
    // repeat at will.
    if (!isAdmin(source)) {
      notifyPlayer(source, {
        type: 'error',
        message: 'You do not have permission to use that.',
        key: 'server.schema.noPermission'
      });
      return;
    }

    // `isAdmin(0)` is true — the console is trusted by definition (AGENTS.md §1) — so this
    // gate does not stand between an operator and `apply`.
    const sub = (args?.[0] ?? '').toLowerCase();
    if (sub === 'apply') {
      // Refused here too, so a player's attempt cannot change what `status` says.
      if (source === 0) void applyFromConsole(source);
      else void runApply(source);
      return;
    }
    if (sub === 'status') {
      console.log(`[micaschema] last apply: ${applyStatus}`);
      return;
    }

    void SchemaMigrator.report();
  },
  false
);

/**
 * Report on resource start. Reports only — nothing here changes the database.
 *
 * **One thing at start can write, and only to a database with no micaOS table at all**: the
 * first-start bootstrap (`lib/schemaBootstrap.ts`, MICA-306) creates a fresh install's schema
 * and seeds its ledger, so no owner imports SQL by hand. These reports wait for it
 * (`whenSchemaReady`) so they read the schema it settled on, and do not run when it refused.
 * Against a database that already has even one micaOS table, start changes nothing, as before.
 *
 * There was an auto-apply behind a `mica_auto_migrate` convar, adding missing columns
 * and indexes at start. It is gone: a boot that changes an existing schema by itself gives an
 * operator no moment at which to take a backup, and no say in whether today is the day.
 * Applying to existing data is a deliberate `micaschema apply` from the console — see
 * `runApply` above — never this hook. A fresh database has no data to back up, which is why
 * the bootstrap is the one exception.
 *
 * None of the reports may reject: each is `.catch()`ed or catches for itself
 * (`reportOwnerForeignKeys` says it could not check, rather than staying silent). This runs
 * before anything is guaranteed to be up: oxmysql may not have started, the database user may
 * lack a privilege, and an unhandled rejection at boot is a stack trace in the operator's
 * console on a resource that is otherwise fine.
 *
 * `onResourceStart` rather than a deferred timer for two reasons. It fires after the
 * whole controller graph has imported, so `declaredServices` is complete — reading it at
 * module scope would see only the apps imported before this file. And it is inert
 * outside a running server: `pnpm generate:sql` imports every controller to read the
 * declarations, and a timer fired there, reaching for a database that does not exist.
 * A stubbed `on()` simply never calls back.
 */
on('onResourceStart', (resourceName: string) => {
  if (resourceName !== GetCurrentResourceName()) return;
  whenSchemaReady(() => {
    void SchemaMigrator.report();
    // MICA-300: keys onto players are asked of the database, never inferred from the ledger.
    void reportOwnerForeignKeys();
    void reportPendingMigrations().catch((error) => {
      console.error('[mica] could not report pending schema migrations:', traceOf(error));
    });
  });
});
