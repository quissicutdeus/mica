// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import esbuild from 'esbuild';
import mysql from 'mysql2/promise';
import { ensureStrictSqlMode } from './lib/mariadb-harness.js';
import {
  assertNoRecordedWarningFailures,
  assertNoWarnings,
  recordedWarningFailures
} from './lib/warning-gate.js';

/**
 * Run the versioned migrations against a real MariaDB, in a throwaway container.
 *
 * **Opt-in — `pnpm test:migrations`, deliberately not part of `pnpm verify`.** It needs
 * Docker and pulls an image, which is not a cost every gate should carry. Revisit that
 * separately; the point of leaving it out is that `verify` stays runnable anywhere.
 *
 * ## Why this exists
 *
 * `server/__tests__/` mocks `Database`, so a migration suite there can only assert SQL text
 * and call ordering. That is a real check, and it is blind to everything MySQL decides:
 * whether a statement parses, whether an `ALTER` succeeds against the rows actually present,
 * whether a constraint rejects what it should. MICA-153 shipped a draft whose every mocked
 * assertion passed and which aborted half-way through `ADD UNIQUE KEY` with ER 1062 on the
 * first database that had the duplicates it was written to remove.
 *
 * ## What it refuses to do
 *
 * **It drives the real module.** It imports `server/migrations` and calls the real
 * `runPendingMigrations`, with `exports.oxmysql` stubbed by an actual client, so the ledger,
 * the apply ordering, the `information_schema` guards and the id-to-filename contract are all
 * exercised as they run on a server. Extracting the SQL and running it in a shell tests a
 * transcription of the migration rather than the migration, which is the failure mode this
 * file is a reaction to — it would automate what a person can already do by hand and prove
 * nothing new.
 *
 * **A skip is never a pass.** Every path that cannot complete the work exits non-zero and
 * says so. There is no "Docker missing, nothing to do here" branch, because a green line
 * from a run that tested nothing is worse than no harness: somebody would trust it.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const IMAGE = 'mariadb:11';
const CONTAINER_LABEL = 'mica-migration-harness';
const ROOT_PASSWORD = 'mica-throwaway';
/** How long to wait for the server to accept connections, in ms. */
const READY_TIMEOUT = 90_000;

/**
 * Accept an already-running database from the environment, avoiding Docker startup.
 * All four are required together; if any is set, all must be provided.
 */
const DB_HOST = process.env.MICA_DB_HOST;
const DB_PORT = process.env.MICA_DB_PORT;
const DB_USER = process.env.MICA_DB_USER;
const DB_PASSWORD = process.env.MICA_DB_PASSWORD;
const EXTERNAL_DB = Boolean(DB_HOST || DB_PORT || DB_USER || DB_PASSWORD);

/**
 * Assertions are counted, and the run fails if too few of them happened.
 *
 * The same reasoning as `changelog.test.ts`'s "the check fires, rather than merely being
 * configured": a harness that returns early — a fixture that silently seeded nothing, a loop
 * over an empty list — would otherwise print a pass having checked almost nothing.
 *
 * The run currently makes **495** checks. The last census, at 258, named each fixture: the two
 * `runVariant`s (17 each), the two `runSweepFixtures` (17 each), the two `runNumberMigration`s
 * (MICA-284; 21 on qb, 16 on ESX), the two `runDataMigration`s (MICA-282; 38 each), the two
 * `runBatteryMigration`s (MICA-283; 9 each), and MICA-289's `runWidenMigration` (14 on qb, 15 on
 * ESX) with its `runWidenResume` (4), `runWidenQbWithoutKeys` (9), `runWidenUnknownFramework`
 * (5) and `runWidenEsxWithPlayersKeys` (4). Since then MICA-256's `runRingtoneMigration`s and
 * others brought it to 281 while the floor stayed at 250, and MICA-300's
 * `runPlayersKeysMigration`s (13 on qb, 11 on ESX), `runReimportOverOldSchema` (8) and
 * `runApplyWidensEsxWithPlayersKeys` (2) to 315, and MICA-301's `runReimportRunsMigrations`
 * (5 on each shape), `runReimportWithoutLedger` (5) and `runFreshImportSeeds` (2 on each) to
 * 334, and MICA-165's `runSealedWidthMigration`s (11 on each shape) and
 * `runSealedWidthRefusesCopy`s (5 on each) to 366, and MICA-344's `runRenameMigration`s (15 on
 * each shape) and `runReimportOverFlattenedBaseline` (4) to 401, and MICA-342's
 * `runWedgedPairsMigration`s (10 on each shape) to 421, and MICA-335's
 * `runContactKeyMigration`s (17 on each shape) to 455, and MICA-350's two more in each
 * `runWedgedPairsMigration` to 459, and MICA-330's `runMouthKeyMigration`s (18 on each shape)
 * to 495, and MICA-388's `runApplyCreatesMissingTables` (9 on each shape, over a current ledger
 * and over an empty one) to 531, and MICA-389's `runApplyFinishesHalfCreated` (11 on each
 * shape) to 553, and MICA-432's `runBlindIndexMigration`s (10 on each shape) to 573, and
 * MICA-428's `runHiddenRowsMigration`s (13 on each shape) to 599, and MICA-429's
 * `runChildRowsMigration`s (12 on each shape) to 623, and MICA-430's `runAuditChangedMigration`s
 * (7 on each shape) to 637, and the held-before-apply runs (5 on each shape) to 647, and
 * MICA-521's `runBuyerColumnApply`s (6 on each shape) to 659. The run makes 669 (MICA-521,
 * 2026-12-21), so the margin here is ten.
 * That is deliberately tight: losing any one fixture drops below it and fails, which is the
 * whole point. Raise the floor when you add checks, rather than letting the gap widen until it
 * stops catching anything.
 */
const MINIMUM_CHECKS = 659;
let checksRun = 0;

const check = (label, actual, expected) => {
  checksRun += 1;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${label}\n    expected: ${e}\n    actual:   ${a}`);
  console.log(`    ok  ${label}`);
};

const step = (message) => console.log(`\n== ${message}`);

/* ------------------------------------------------------------------ docker */

const docker = (args, options = {}) =>
  execFileSync('docker', args, { encoding: 'utf8', stdio: 'pipe', ...options }).trim();

/**
 * Fail before anything else if Docker cannot be used, naming which half is missing.
 *
 * `docker info` rather than `docker --version`: the binary being installed says nothing
 * about the daemon being reachable, and "command exists" is exactly the kind of check that
 * passes while the thing it stands for is unavailable.
 */
const assertDockerUsable = () => {
  try {
    docker(['--version']);
  } catch {
    throw new Error(
      'docker is not on PATH. This harness needs it — install Docker, or run this on a ' +
        'machine that has it. Nothing was tested.'
    );
  }

  try {
    docker(['info']);
  } catch {
    throw new Error(
      'the docker daemon is not reachable (`docker info` failed). Start Docker and try ' +
        'again. Nothing was tested.'
    );
  }
};

const startContainer = () => {
  step(`starting ${IMAGE}`);
  // Any free host port: a fixed one collides with whatever else is running, and that would
  // be an environment failure wearing the mask of a test failure.
  const id = docker([
    'run',
    '--detach',
    '--rm',
    '--label',
    CONTAINER_LABEL,
    '--env',
    `MARIADB_ROOT_PASSWORD=${ROOT_PASSWORD}`,
    // In memory, as CI's is: on a disk, nearly all of a run is waiting for each table to sync.
    '--tmpfs',
    '/var/lib/mysql:size=4g',
    '--publish',
    '127.0.0.1::3306',
    IMAGE
  ]);

  const mapping = docker(['port', id, '3306/tcp']);
  const port = Number(mapping.split('\n')[0].split(':').pop());
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`could not read the published port from \`docker port\`: ${mapping}`);
  }
  console.log(`    container ${id.slice(0, 12)} on 127.0.0.1:${port}`);
  return { id, port };
};

const stopContainer = (id) => {
  try {
    docker(['stop', '--time', '2', id]);
  } catch {
    console.error(`    warning: could not stop container ${id.slice(0, 12)}`);
  }
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const connectWhenReady = async (port) => {
  step('waiting for the server to accept connections');
  const deadline = Date.now() + READY_TIMEOUT;
  let lastError;
  while (Date.now() < deadline) {
    try {
      return await mysql.createConnection({
        host: '127.0.0.1',
        port,
        user: 'root',
        password: ROOT_PASSWORD,
        multipleStatements: true
      });
    } catch (error) {
      lastError = error;
      await sleep(500);
    }
  }
  throw new Error(
    `the database never became reachable within ${READY_TIMEOUT / 1000}s: ${lastError?.message}`
  );
};

/* ------------------------------------- the oxmysql shim, and the real module */

/**
 * `Database` reads `exports.oxmysql` through a getter, so a real client put here before the
 * bundle is imported is what every migration statement actually runs through.
 *
 * FiveM's `exports` is both callable and indexable, so a function carrying a property is the
 * faithful shape — the same reasoning as the stub in `scripts/generate-sql.js`.
 */
const installOxmysql = (connection) => {
  // Every statement below runs through `assertNoWarnings` (MICA-491): a warning is the same
  // class of silent data loss that let MICA-488 ship, so it fails the run here rather than
  // passing through. The deliberate `SET SESSION sql_mode = ''` legacy replay in
  // `runHeldBeforeApply` writes through `connection.query` directly and is never wrapped —
  // that is the scenario, not a warning this gate is meant to catch.
  // One call at a time (MICA-491 review): the diagnostics area belongs to the connection's last
  // statement, so a second call landing between this one's statement and its `SHOW WARNINGS`
  // would hand the gate the wrong statement's warnings, or clear them. `test-schema.js`'s shim
  // queues the same way.
  let tail = Promise.resolve();
  const serial = (work) => {
    const run = tail.then(work, work);
    tail = run.catch(() => {});
    return run;
  };
  const oxmysql = {
    query_async: (sql, params = []) =>
      serial(async () => {
        const [rows] = await connection.query(sql, params);
        await assertNoWarnings(connection, rows, sql);
        return rows;
      }),
    insert_async: (sql, params = []) =>
      serial(async () => {
        const [result] = await connection.query(sql, params);
        await assertNoWarnings(connection, result, sql);
        return result.insertId;
      }),
    update_async: (sql, params = []) =>
      serial(async () => {
        const [result] = await connection.query(sql, params);
        await assertNoWarnings(connection, result, sql);
        return result.affectedRows;
      }),
    scalar_async: (sql, params = []) =>
      serial(async () => {
        const [rows] = await connection.query(sql, params);
        await assertNoWarnings(connection, rows, sql);
        if (!Array.isArray(rows) || rows.length === 0) return null;
        return Object.values(rows[0])[0];
      }),
    single_async: (sql, params = []) =>
      serial(async () => {
        const [rows] = await connection.query(sql, params);
        await assertNoWarnings(connection, rows, sql);
        return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
      })
  };

  const exportsFn = function () {};
  exportsFn.oxmysql = oxmysql;
  globalThis.exports = exportsFn;
};

/**
 * Bundle and import the real server modules.
 *
 * The banner stubs only the FiveM globals that are genuinely absent, and each with `??`, so
 * the `exports` installed above survives. Overwriting it here is the one mistake that would
 * quietly turn this whole harness back into a mock.
 */
const loadServerModule = async () => {
  const entry = [
    `export { runPendingMigrations, reportPendingMigrations } from '${root}/server/lib/migrations.ts';`,
    `export { migrations } from '${root}/server/migrations/index.ts';`,
    // MICA-152. The services barrel is what fills `declaredServices`, and the sweep
    // derives its table set from it — so importing it is the only way to drive the real
    // derivation rather than a list retyped here.
    `import '${root}/server/services/index.ts';`,
    `export { sweepOrphanedRows, purgeOwnedRows, ownedTables } from '${root}/server/lib/orphanSweep.ts';`,
    `export { __setResourceLookup, detectFramework, FrameworkBridge } from '${root}/server/lib/FrameworkBridge.ts';`,
    // MICA-284. The additive planner, so a migration can be held to "leaves the table in the
    // declared shape": a fresh install and an upgraded one must not be able to disagree.
    `export { SchemaMigrator } from '${root}/server/lib/SchemaMigrator.ts';`,
    // MICA-289. 0004 and the planner decide the width from the running framework, so the
    // harness has to say which one it is standing in for, and can say "not known yet".
    `export { setOwnerTableResolver } from '${root}/server/lib/ownerWidth.ts';`,
    // MICA-300. What `micaschema apply` runs, and the start-up report of keys onto players.
    `export { runApply } from '${root}/server/services/Schema.ts';`,
    `export { reportOwnerForeignKeys } from '${root}/server/lib/ownerForeignKeys.ts';`,
    // MICA-389. The first-start bootstrap's statements and table order, to stop one part-way.
    `export { bootstrapTables, createStatements } from '${root}/server/lib/schemaSql.ts';`,
    // Review of MICA-428–430: the notification prune and the gate every such write asks.
    `export { getNotificationsRepository } from '${root}/server/services/Notifications.ts';`,
    `export { resetStatusWrites } from '${root}/server/lib/statusWrites.ts';`
  ].join('\n');

  const outfile = path.join(root, 'node_modules', '.cache', 'mica-migration-harness.mjs');
  await esbuild.build({
    stdin: { contents: entry, resolveDir: root, loader: 'ts' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    banner: {
      js: [
        'globalThis.exports = globalThis.exports ?? function () {};',
        'globalThis.onNet = globalThis.onNet ?? (() => {});',
        'globalThis.emitNet = globalThis.emitNet ?? (() => {});',
        'globalThis.on = globalThis.on ?? (() => {});',
        'globalThis.source = globalThis.source ?? 0;',
        "globalThis.GetCurrentResourceName = globalThis.GetCurrentResourceName ?? (() => 'mica');",
        'globalThis.RegisterCommand = globalThis.RegisterCommand ?? (() => {});',
        'globalThis.IsPlayerAceAllowed = globalThis.IsPlayerAceAllowed ?? (() => false);',
        'globalThis.GetConvar = globalThis.GetConvar ?? ((_n, fallback) => fallback);',
        'globalThis.GetConvarInt = globalThis.GetConvarInt ?? ((_n, fallback) => fallback);',
        /**
         * Shadowed, not stubbed globally, and only inside this bundle.
         *
         * Importing the services barrel starts four module-scope `setInterval` loops —
         * Battery, Signal, Music, HodlrMarket — each of which would then issue real queries
         * against whichever database the harness is currently pointed at, on its own
         * schedule. Background writes in the middle of assertions about row counts is how a
         * deterministic harness stops being one.
         *
         * A module-level `const` in an ESM bundle shadows the global for this file alone, so
         * the host process keeps a working `setInterval` (mysql2 needs one) and every
         * `if (typeof setInterval === 'function')` in the services still takes its branch
         * and calls nothing. `setTimeout` is deliberately left alone: `orphanSweep` yields
         * on it between delete chunks, and shadowing that would deadlock the thing under
         * test.
         */
        'const setInterval = () => 0;'
      ].join('\n')
    },
    outfile,
    logLevel: 'warning'
  });

  return await import(`file://${outfile}?t=${Date.now()}`);
};

/* ----------------------------------------------------------------- fixtures */

const PLAYERS_TABLE = `
CREATE TABLE IF NOT EXISTS players (
    citizenid varchar(50) NOT NULL,
    charinfo text DEFAULT NULL,
    PRIMARY KEY (citizenid)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;`;

const PEOPLE = ['CIT_A', 'CIT_B', 'CIT_EAVESDROPPER'];
/** Two phones, one per person in the genuine pair. Fixed ids, so assertions can name them. */
const A_PHONE = 'a'.repeat(32);
const B_PHONE = 'b'.repeat(32);

/**
 * The rows the flattened baseline's constraints are judged against.
 *
 * Before the flatten this seeded five fixtures full of duplicates, because migrations
 * existed to clean them up and the fixtures were the mess they had to survive. The
 * baseline now creates `conversation_device_unique` and `pair_key_unique` in their
 * final shape, so a duplicate cannot be inserted here at all -- which is the property
 * worth proving instead. What is left is the smallest legal graph the rejection tests
 * need: one genuine pair, and the people to build a second one from.
 */
const seedBaselineRows = async (connection, hasPlayers) => {
  if (hasPlayers) {
    await connection.query(PLAYERS_TABLE);
    for (const citizenid of PEOPLE) {
      await connection.query('INSERT INTO players (citizenid, charinfo) VALUES (?, ?)', [
        citizenid,
        JSON.stringify({ firstname: citizenid, lastname: 'Test', phone: `555-${citizenid}` })
      ]);
    }
  }

  const [conversation] = await connection.query(
    `INSERT INTO mica_messages_conversations
       (citizenid, is_group, name, participant_a, participant_b, status)
     VALUES (?, 0, ?, ?, ?, 'active')`,
    ['CIT_A', 'genuine pair', 'CIT_A', 'CIT_B']
  );
  const genuine = conversation.insertId;

  // A membership is the phone's (MICA-282): each row names the phone it is on.
  for (const [citizenid, phoneId, role] of [
    ['CIT_A', A_PHONE, 'admin'],
    ['CIT_B', B_PHONE, 'member']
  ]) {
    await connection.query(
      `INSERT INTO mica_messages_participants
         (conversation_id, citizenid, device_id, role, left_at, status)
       VALUES (?, ?, ?, ?, NULL, 'active')`,
      [genuine, citizenid, phoneId, role]
    );
  }

  return { genuine };
};

/* -------------------------------------------------------------- assertions */

const indexesOn = async (connection, table) => {
  const [rows] = await connection.query(
    `SELECT DISTINCT index_name AS name, non_unique
       FROM information_schema.STATISTICS
      WHERE table_schema = DATABASE() AND table_name = ?
      ORDER BY index_name`,
    [table]
  );
  return rows.map((row) => `${row.name}${Number(row.non_unique) === 0 ? ' (unique)' : ''}`);
};

const scalar = async (connection, sql, params = []) => {
  const [rows] = await connection.query(sql, params);
  return rows.length > 0 ? Object.values(rows[0])[0] : null;
};
/* -------------------------------------------------------------- the run */

/**
 * Import a schema file into its own database and judge what it created.
 *
 * This used to be a migration test: regress the schema to its pre-migration shape, seed
 * the mess, run `runPendingMigrations`, assert it cleaned up. The flatten removed every
 * migration, so there is no "before" to regress to -- the baseline *is* the end state.
 * What survives is the half that was never really about migrations: that both generated
 * files import into a real MariaDB at all, and that the constraints they declare are
 * enforced by the database rather than merely written down.
 */
const runVariant = async ({ connection, schemaFile, hasPlayers, server }) => {
  const database = `mica_${path.basename(schemaFile, '.sql').replace(/\./g, '_')}`;
  step(`${schemaFile} — importing into \`${database}\``);

  await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
  await connection.query(`CREATE DATABASE \`${database}\``);
  await connection.changeUser({ database });

  if (hasPlayers) {
    // The framework owns this table; micaOS's foreign keys point at it. A stand-in with the
    // one column those keys name is all the schema needs to import.
    await connection.query(PLAYERS_TABLE);
  }

  const sql = fs.readFileSync(path.join(root, schemaFile), 'utf8');
  await connection.query(sql);
  console.log(`    imported ${schemaFile} without error`);
  checksRun += 1;

  const tables = await scalar(
    connection,
    "SELECT COUNT(*) FROM information_schema.TABLES WHERE table_schema = DATABASE() AND table_name LIKE 'mica|_%' ESCAPE '|'"
  );
  check(`${schemaFile}: imports the mica tables`, Number(tables) > 20, true);

  /**
   * The ledger table outlives the migrations themselves, deliberately. Flattening reset
   * the list to empty; it did not delete the mechanism, and the next migration this repo
   * writes needs somewhere to record itself. A baseline that stopped creating the table
   * would fail that migration on a server that installed in between.
   */
  const ledger = await scalar(
    connection,
    "SELECT COUNT(*) FROM information_schema.TABLES WHERE table_schema = DATABASE() AND table_name = 'mica_schema_migrations'"
  );
  check(`${schemaFile}: the ledger table is still created`, Number(ledger), 1);

  // Pre-seeded with every migration on disk, so a fresh install never runs one against a
  // table that was created in its final shape.
  const seeded = await scalar(connection, 'SELECT COUNT(*) FROM mica_schema_migrations');
  check(
    `${schemaFile}: a fresh install seeds every migration on disk as already applied`,
    Number(seeded),
    server.migrations.length
  );

  const freshRun = await server.runPendingMigrations();
  check(`${schemaFile}: a fresh install applies nothing`, freshRun.applied, []);
  check(`${schemaFile}: a fresh install fails nothing`, freshRun.failed, null);
  check(`${schemaFile}: and has nothing left pending`, freshRun.remaining, []);

  step(`${schemaFile} — the constraints the baseline ships with`);
  const ids = await seedBaselineRows(connection, hasPlayers);

  const participantIndexes = await indexesOn(connection, 'mica_messages_participants');
  check(
    `${schemaFile}: the unique participant key is on, per phone (MICA-282), over the live one (MICA-428)`,
    participantIndexes.includes('conversation_live_device (unique)'),
    true
  );
  check(
    `${schemaFile}: and neither the old non-unique index nor the per-citizen key is`,
    participantIndexes.some((k) => k.startsWith('conversation_participant')),
    false
  );

  let rejected = null;
  try {
    await connection.query(
      `INSERT INTO mica_messages_participants (conversation_id, citizenid, device_id, role, left_at, status)
       VALUES (?, ?, ?, 'member', NULL, 'active')`,
      [ids.genuine, 'CIT_B', B_PHONE]
    );
  } catch (error) {
    rejected = error.code;
  }
  check(
    `${schemaFile}: a duplicate participant is rejected by the database`,
    rejected,
    'ER_DUP_ENTRY'
  );

  step(`${schemaFile} — MICA-70: the audit ledger accepts 'viewed'`);
  let viewedRejected = null;
  try {
    await connection.query(
      `INSERT INTO mica_audit_logs (citizenid, action, service, method, target_id)
       VALUES (?, 'viewed', 'reports', 'queue', 1)`,
      ['CIT_A']
    );
  } catch (error) {
    viewedRejected = error.code;
  }
  check(
    `${schemaFile}: an audit row with action 'viewed' is accepted, not rejected by the enum`,
    viewedRejected,
    null
  );

  step(`${schemaFile} — MICA-161: the generated pair key`);
  const [pairRows] = await connection.query(
    'SELECT participant_a, participant_b, pair_key FROM mica_messages_conversations WHERE id = ?',
    [ids.genuine]
  );
  check(`${schemaFile}: pair_key is generated and normalised`, pairRows[0].pair_key, 'CIT_A|CIT_B');

  const conversationIndexes = await indexesOn(connection, 'mica_messages_conversations');
  check(
    `${schemaFile}: pair_key_unique is unique`,
    conversationIndexes.includes('pair_key_unique (unique)'),
    true
  );

  let pairRejected = null;
  try {
    // The exact pair the seed already holds, with the two citizenids reversed —
    // `LEAST`/`GREATEST` must still see them as the same pair.
    await connection.query(
      `INSERT INTO mica_messages_conversations (citizenid, is_group, participant_a, participant_b, status)
       VALUES (?, 0, ?, ?, 'active')`,
      ['CIT_B', 'CIT_B', 'CIT_A']
    );
  } catch (error) {
    pairRejected = error.code;
  }
  check(`${schemaFile}: a reversed duplicate pair is rejected`, pairRejected, 'ER_DUP_ENTRY');

  // A *soft-deleted* duplicate must not block a later, genuinely new active pair —
  // `pair_key`'s CASE only ever gives an `active` row a non-null key, so a deleted row
  // occupies no slot in the unique index for a fresh pair to collide with.
  await connection.query(
    `INSERT INTO mica_messages_conversations (citizenid, is_group, participant_a, participant_b, status)
     VALUES (?, 0, ?, ?, 'deleted')`,
    ['CIT_A', 'CIT_A', 'CIT_EAVESDROPPER']
  );
  let freshAfterDeleteRejected = null;
  try {
    await connection.query(
      `INSERT INTO mica_messages_conversations (citizenid, is_group, participant_a, participant_b, status)
       VALUES (?, 0, ?, ?, 'active')`,
      ['CIT_A', 'CIT_EAVESDROPPER', 'CIT_A']
    );
  } catch (error) {
    freshAfterDeleteRejected = error.code;
  }
  check(
    `${schemaFile}: a soft-deleted duplicate does not block a fresh active pair`,
    freshAfterDeleteRejected,
    null
  );

  step(`${schemaFile} — the runner is idempotent with nothing to run`);
  const second = await server.runPendingMigrations();
  check(`${schemaFile}: a second call still applies nothing`, second.applied, []);
  check(`${schemaFile}: and still reports no failure`, second.failed, null);
};

/* --------------------------------------------- MICA-152: the orphan sweep */

/**
 * es_extended's own table, in the one shape micaOS reads it in.
 *
 * `identifier` is wider than micaOS's `citizenid varchar(50)` on purpose — stock ESX varies
 * between varchar(46) and varchar(60), and an `esx_multicharacter` identifier
 * (`char1:license:<40 hex>`) is 54. micaOS's column is the binding constraint, and the
 * mismatch that causes is MICA-158 rather than this ticket. The fixtures below stay inside
 * 50 characters so they are testing the sweep and not that bug.
 */
const USERS_TABLE = `
CREATE TABLE IF NOT EXISTS users (
    identifier varchar(60) NOT NULL,
    firstname varchar(50) DEFAULT NULL,
    lastname varchar(50) DEFAULT NULL,
    PRIMARY KEY (identifier)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;`;

const SWEEP_LIVE = 'char1:license:aaaaaaaaaaaaaaaaaa';
const SWEEP_GONE = 'char1:license:bbbbbbbbbbbbbbbbbb';

/** Framework stand-ins. `exposes` only ever reads one key off the resource it probes. */
const FRAMEWORK = {
  qb: (name) => (name === 'qbx_core' ? { GetPlayer: () => null } : undefined),
  esx: (name) => (name === 'es_extended' ? { getSharedObject: () => ({}) } : undefined),
  /** Neither has started yet. A legal `server.cfg` puts micaOS above its framework. */
  none: () => undefined
};

/**
 * Rows for one character who exists and one who does not, across three tables.
 *
 * `mica_audit_logs` is in there because it is the one swept table with no `defineService`
 * behind it, so a derivation bug that dropped it would otherwise show up nowhere.
 */
const seedSweepRows = async (connection, live, gone) => {
  for (const table of ['mica_notes', 'mica_contacts', 'mica_audit_logs']) {
    await connection.query(`DELETE FROM ${table}`);
  }
  await connection.query(
    'INSERT INTO mica_notes (citizenid, title, content) VALUES (?,?,?), (?,?,?), (?,?,?)',
    [live, 'mine', 'a', gone, 'ghost', 'b', gone, 'ghost again', 'c']
  );
  await connection.query(
    'INSERT INTO mica_contacts (citizenid, firstname, phone) VALUES (?,?,?), (?,?,?)',
    [live, 'Live', '555-0001', gone, 'Gone', '555-0002']
  );
  await connection.query(
    'INSERT INTO mica_audit_logs (citizenid, action, service, method, target_id) VALUES (?,?,?,?,?)',
    [gone, 'deleted', 'notes', 'delete', 1]
  );
};

const rowsIn = async (connection, table) =>
  Number(await scalar(connection, `SELECT COUNT(*) FROM ${table}`));

/** Rows still shown: `active`. An erase (MICA-428) hides a row and keeps it. */
const shownIn = async (connection, table) =>
  Number(await scalar(connection, `SELECT COUNT(*) FROM ${table} WHERE status = 'active'`));

/**
 * MICA-152, against a real server rather than a mocked `Database`.
 *
 * The unit suite asserts the SQL as text, which cannot tell you whether MariaDB accepts
 * `UPDATE … WHERE NOT EXISTS … LIMIT n`, and cannot tell you what an empty owner table
 * actually does. Those are the two questions worth a container.
 *
 * Since MICA-428 the sweep erases rather than deletes: an orphan moves to `erased` and stays.
 * So every count below is of rows still shown, beside the rows still there.
 *
 * **The fail-closed cases are the point.** A sweep that reads "I cannot see the owner table"
 * as "everything is an orphan" erases every row on the server while logging a success, so
 * each case below breaks exactly one precondition and asserts the shown counts did not move —
 * not merely that the return value was zero, which a guard that stopped running would also
 * produce.
 */
const runSweepFixtures = async ({ connection, schemaFile, hasPlayers, server }) => {
  const variant = hasPlayers ? 'qb' : 'esx';
  const database = `mica_sweep_${variant}`;
  const ownerTable = hasPlayers ? 'players' : 'users';
  const label = `${schemaFile} sweep`;

  step(`${schemaFile} — MICA-152 orphan sweep, on a ${variant} server`);

  await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
  await connection.query(`CREATE DATABASE \`${database}\``);
  await connection.changeUser({ database });
  await connection.query(hasPlayers ? PLAYERS_TABLE : USERS_TABLE);
  await connection.query(fs.readFileSync(path.join(root, schemaFile), 'utf8'));

  const live = hasPlayers ? 'CIT_LIVE' : SWEEP_LIVE;
  const gone = hasPlayers ? 'CIT_GONE' : SWEEP_GONE;
  const ownerColumn = hasPlayers ? 'citizenid' : 'identifier';
  const addOwner = (id) =>
    connection.query(`INSERT INTO ${ownerTable} (${ownerColumn}) VALUES (?)`, [id]);

  server.__setResourceLookup(FRAMEWORK[variant]);
  check(`${label}: detects the framework`, server.detectFramework(), variant);
  check(`${label}: resolves the owner table`, server.FrameworkBridge.ownerTable(), {
    table: ownerTable,
    column: ownerColumn
  });

  // The derived set, against the schema that actually imported. The unit suite ties it to
  // the committed file; this ties it to the live database, which is the thing rows are in.
  const swept = server.ownedTables().map((t) => t.table);
  // `mica_%` only, and the underscore escaped so it is a literal rather than a
  // single-character wildcard. On qb the framework's own `players` also has a `citizenid`
  // column and is emphatically not something micaOS sweeps.
  const [liveTables] = await connection.query(
    `SELECT t.table_name AS name FROM information_schema.TABLES t
       JOIN information_schema.COLUMNS c
         ON c.table_schema = t.table_schema AND c.table_name = t.table_name
      WHERE t.table_schema = DATABASE()
        AND t.table_name LIKE 'mica|_%' ESCAPE '|'
        AND c.column_name = 'citizenid'`
  );
  check(
    `${label}: sweeps exactly the imported tables that carry a citizenid`,
    swept.toSorted(),
    liveTables.map((r) => r.name).toSorted()
  );
  check(
    `${label}: includes the audit ledger, which no declaration produces`,
    swept.includes('mica_audit_logs'),
    true
  );
  check(`${label}: never sweeps the framework's own table`, swept.includes(ownerTable), false);

  /* --- it works ------------------------------------------------------------ */

  await addOwner(live);

  if (hasPlayers) {
    /**
     * qb first, because what changed there is the claim most worth executing (MICA-300). The
     * foreign keys onto `players` are gone, so a deleted character's rows stay where they are
     * until the sweep decides — and an orphan can be inserted at all, which the key used to
     * refuse.
     */
    await addOwner(gone);
    await seedSweepRows(connection, live, gone);

    const intact = await server.sweepOrphanedRows();
    check(`${label}: with both characters alive the sweep erases nothing`, intact.erased, 0);
    check(`${label}: and leaves every row shown`, await shownIn(connection, 'mica_notes'), 3);

    await connection.query(`DELETE FROM ${ownerTable} WHERE ${ownerColumn} = ?`, [gone]);
    check(
      `${label}: deleting a character takes no micaOS row any more`,
      await rowsIn(connection, 'mica_notes'),
      3
    );
  }

  await seedSweepRows(connection, live, gone);

  const sweptResult = await server.sweepOrphanedRows();
  check(`${label}: the sweep ran rather than refusing`, sweptResult.skipped, null);
  check(
    `${label}: nothing failed per-table`,
    sweptResult.failures.map((f) => f.table),
    []
  );
  check(
    `${label}: the orphans are hidden, and kept`,
    [await shownIn(connection, 'mica_notes'), await rowsIn(connection, 'mica_notes')],
    [1, 3]
  );
  check(
    `${label}: the live character kept their contact shown`,
    await shownIn(connection, 'mica_contacts'),
    1
  );

  /* --- and now every way it must refuse ------------------------------------ */

  const reseed = async () => {
    await connection.query(`DELETE FROM ${ownerTable}`);
    await addOwner(live);
    await seedSweepRows(connection, live, gone);
  };

  const refuses = async (why, expected) => {
    const before = await shownIn(connection, 'mica_notes');
    const result = await server.sweepOrphanedRows();
    check(`${label}: ${why} — refuses with '${expected}'`, result.skipped, expected);
    check(`${label}: ${why} — ERASED NOTHING`, await shownIn(connection, 'mica_notes'), before);
  };

  await reseed();
  await connection.query(`DELETE FROM ${ownerTable}`);
  await refuses('an empty owner table', 'owner-empty');

  // The one that would wipe twenty-two tables while logging success: an owner table that is
  // present and populated but holds identities from a different framework entirely. On an
  // ESX box that is a leftover `players` from a previous qb install; every micaOS row then
  // looks unowned.
  await connection.query(`INSERT INTO ${ownerTable} (${ownerColumn}) VALUES (?), (?)`, [
    'SOMEBODY_ELSE_1',
    'SOMEBODY_ELSE_2'
  ]);
  await refuses('a populated owner table full of strangers', 'identity-mismatch');

  // Unreadable rather than empty. On ESX today this is the *only* thing standing between a
  // sweep and the whole database, and it is the `catch` doing it rather than the count.
  await connection.query(`RENAME TABLE ${ownerTable} TO ${ownerTable}_hidden`);
  await refuses('an owner table that does not exist', 'owner-unreadable');
  await connection.query(`RENAME TABLE ${ownerTable}_hidden TO ${ownerTable}`);

  // The boot-order case. micaOS can start before its framework, and a two-state verdict
  // would answer "qb" here — on a box that may well still have a stale `players`.
  server.__setResourceLookup(FRAMEWORK.none);
  await refuses('no framework has answered yet', 'unknown-framework');

  /* --- the purge hook, which is told rather than inferring ------------------ */

  // Deliberately not guarded on the owner table: it is handed a citizenid by a resource
  // that just deleted the character, so there is no absence of evidence to misread. It has
  // to keep working on exactly the servers where the owner row is already gone.
  const purge = await server.purgeOwnedRows(gone);
  check(`${label}: the purge works with no framework at all`, purge.erased > 0, true);
  check(
    `${label}: the purge left the live character shown, and kept every row`,
    [await shownIn(connection, 'mica_notes'), await rowsIn(connection, 'mica_notes')],
    [1, 3]
  );
  check(
    `${label}: the purge leaves the audit ledger, which has no status, as it was`,
    await rowsIn(connection, 'mica_audit_logs'),
    1
  );

  server.__setResourceLookup();
};

/* ------------------- MICA-344: the device entity is named for any device */

const RENAME_MIGRATION = '0008_phones_become_devices';

/**
 * Every key 0008 renames: table as it was, key before, key after, unique, columns before.
 * Retyped from the DDL as it stood rather than imported from the migration, so the two can
 * disagree and fail.
 */
const RENAMED_KEYS = [
  ['mica_battery', 'phone_id_unique', 'device_id_unique', true, '(phone_id)'],
  ['mica_battery', 'phone_id', 'device_id', false, '(phone_id)'],
  ['mica_blocklist', 'phone_number_unique', 'device_number_unique', true, '(phone_id, number)'],
  ['mica_blocklist', 'phone_id', 'device_id', false, '(phone_id)'],
  ['mica_contacts', 'phone_id', 'device_id', false, '(phone_id)'],
  ['mica_lockscreen', 'phone_id_unique', 'device_id_unique', true, '(phone_id)'],
  ['mica_lockscreen', 'phone_id', 'device_id', false, '(phone_id)'],
  ['mica_media', 'phone_id', 'device_id', false, '(phone_id)'],
  [
    'mica_messages_participants',
    'conversation_phone_unique',
    'conversation_device_unique',
    true,
    '(conversation_id, phone_id)'
  ],
  ['mica_messages_participants', 'phone_id', 'device_id', false, '(phone_id)'],
  ['mica_notes', 'phone_id', 'device_id', false, '(phone_id)'],
  ['mica_notifications', 'phone_id', 'device_id', false, '(phone_id)'],
  ['mica_phone_call_log', 'phone_id', 'device_id', false, '(phone_id)'],
  ['mica_phone_numbers', 'phone_id_unique', 'device_id_unique', true, '(phone_id)'],
  ['mica_phones', 'phone_id_unique', 'device_id_unique', true, '(phone_id)'],
  ['mica_places', 'phone_id', 'device_id', false, '(phone_id)'],
  ['mica_settings', 'phone_app_key', 'device_app_key', true, '(phone_id, app, setting_key)'],
  ['mica_settings', 'phone_id', 'device_id', false, '(phone_id)']
];
/** Every table that carried a `phone_id` before 0008, under its name then. */
const RENAMED_TABLES = [...new Set(RENAMED_KEYS.map(([table]) => table))];
/** A table's name after 0008. */
const renamedTable = (table) => (table === 'mica_phones' ? 'mica_devices' : table);

/**
 * Put the current schema back into the names it had before 0008: `mica_phones`, `phone_id`,
 * and every key built on it under its old name — and the ledger row the seed pre-inserted
 * taken out, so the runner sees 0008 as pending. Every scenario for a migration older than
 * 0008 starts here, because that migration was written against these names; 0008 then runs
 * after it in the same apply, as it would on a server, and the scenario judges the end state.
 */
const regressDeviceNames = async (connection) => {
  // 0015 (MICA-428) put three of the keys 0008 renames over a status-aware copy of the phone.
  // Undone first, and pending again, so the apply rebuilds them after 0008 as a server would.
  await connection.query(
    'ALTER TABLE mica_settings DROP KEY live_device_app_key, DROP COLUMN live_device, ' +
      'ADD UNIQUE KEY device_app_key (device_id, app, setting_key)'
  );
  await connection.query(
    'ALTER TABLE mica_blocklist DROP KEY live_device_number, DROP COLUMN live_device, ' +
      'ADD UNIQUE KEY device_number_unique (device_id, number)'
  );
  await connection.query(
    'ALTER TABLE mica_messages_participants DROP KEY conversation_live_device, ' +
      'DROP COLUMN live_device, ADD UNIQUE KEY conversation_device_unique (conversation_id, device_id)'
  );
  await connection.query('DELETE FROM mica_schema_migrations WHERE id = ?', [
    HIDDEN_ROWS_MIGRATION
  ]);
  await connection.query('RENAME TABLE mica_devices TO mica_phones');
  for (const table of RENAMED_TABLES) {
    const changes = [
      `CHANGE COLUMN device_id phone_id varchar(32) ${
        table === 'mica_phones' ? 'NOT NULL' : 'DEFAULT NULL'
      }`
    ];
    for (const [owner, before, after, unique, columns] of RENAMED_KEYS) {
      if (owner !== table) continue;
      changes.push(`DROP KEY ${after}`, `ADD ${unique ? 'UNIQUE ' : ''}KEY ${before} ${columns}`);
    }
    await connection.query(`ALTER TABLE ${table} ${changes.join(', ')}`);
  }
  await connection.query('DELETE FROM mica_schema_migrations WHERE id = ?', [RENAME_MIGRATION]);
};

/* -------------------------- MICA-335: one live contact per number on a device */

const CONTACT_KEY_MIGRATION = '0010_contact_numbers_unique_per_device';

/**
 * Take out what 0010 adds — `device_phone_unique` and the `phone_key` it is built on — and the
 * ledger row the seed pre-inserted, so the runner sees 0010 as pending. The scenario for 0002
 * has to, because 0002 starts from a contacts table with no device column for the key to be on.
 */
const regressContactKey = async (connection) => {
  await connection.query(
    'ALTER TABLE mica_contacts DROP KEY device_phone_unique, DROP COLUMN phone_key'
  );
  // 0014 rebuilds the key 0010 makes onto the number's blind index (MICA-432): a database from
  // before 0010 is from before 0014 too, so both are pending, as they would be in the world.
  await connection.query('DELETE FROM mica_schema_migrations WHERE id IN (?, ?)', [
    CONTACT_KEY_MIGRATION,
    BLIND_INDEX_MIGRATION
  ]);
};

const BLIND_INDEX_MIGRATION = '0014_private_lookups_get_blind_indexes';

/* --------------------------------- MICA-284: the number follows the phone */

const NUMBERS = 'mica_phone_numbers';
const NUMBER_MIGRATION = '0001_phone_numbers_follow_the_phone';

/**
 * Put `mica_phone_numbers` back into the shape MICA-151 shipped, so there is something to
 * migrate. The baseline is the end state, so the "before" is reconstructed by hand from the
 * DDL as it stood: no `phone_id`, no `phone_id_unique`, `citizenid_unique` present — and the
 * ledger row the seed pre-inserted taken out, so the runner sees the migration as pending.
 */
const regressNumbersTable = async (connection) => {
  await connection.query(
    `ALTER TABLE ${NUMBERS}
       DROP KEY phone_id_unique,
       DROP COLUMN phone_id,
       ADD UNIQUE KEY citizenid_unique (citizenid)`
  );
  await connection.query('DELETE FROM mica_schema_migrations WHERE id = ?', [NUMBER_MIGRATION]);
};

/**
 * The qb characters the seed is judged against. One of each thing `charinfo` can do to it.
 *
 * `CIT_HAS` is a server that ran standalone before installing qb: a micaOS row already exists,
 * carrying a different number than `charinfo` says, and it has to win. The pair sharing a
 * number is the one case where somebody's number *does* change, and the migration prints how
 * many.
 *
 * The case pair and the trailing-space pair are the same collision under `number_unique`'s
 * collation (`utf8mb4_unicode_ci`, PAD SPACE), not byte for byte, so the seed's collation dedupe
 * is executed rather than read (MICA-491 review). In each, the lower `citizenid` is the one
 * spelled differently, so the winner is told apart by who got it *and* how it is spelled: their
 * own `charinfo`, never the other's.
 */
const QB_CHARACTERS = [
  ['CIT_A', { firstname: 'Ada', lastname: 'Lovelace', phone: '5550001' }],
  ['CIT_B', { firstname: 'Bob', lastname: 'Test', phone: '5550002' }],
  ['CIT_DUP1', { phone: '5550009' }],
  ['CIT_DUP2', { phone: '5550009' }],
  ['CIT_CASE1', { phone: '555-taxi' }],
  ['CIT_CASE2', { phone: '555-TAXI' }],
  ['CIT_PAD1', { phone: '5550077 ' }],
  ['CIT_PAD2', { phone: '5550077' }],
  ['CIT_NONE', { firstname: 'No', lastname: 'Phone' }],
  ['CIT_NULL', { phone: null }],
  ['CIT_EMPTY', { phone: '' }],
  ['CIT_LONG', { phone: '1'.repeat(17) }],
  ['CIT_NUM', { phone: 5550004 }],
  ['CIT_HAS', { phone: '5550005' }]
];

/** After 0008 has run, so on its column name. */
const insertNumber = (connection, citizenid, number, phoneId) =>
  connection.query(`INSERT INTO ${NUMBERS} (citizenid, number, device_id) VALUES (?, ?, ?)`, [
    citizenid,
    number,
    phoneId
  ]);

const rejects = async (run) => {
  try {
    await run();
    return null;
  } catch (error) {
    return error.code;
  }
};

/**
 * MICA-284's migration, executed rather than read.
 *
 * The unit suite asserts the statements as text and cannot tell you whether MariaDB accepts the
 * seed's `INSERT ... SELECT` over a JSON column, guarded by `JSON_VALID` and deduplicated against
 * `number_unique` before it inserts (`IGNORE` is kept only as a backstop, so a duplicate number
 * raises no 1062 for the warning gate, MICA-491), whether the seed really skips what it says it
 * skips, or whether the column the migration adds is the column the declaration describes. The last is the one worth a container: a fresh install and an
 * upgraded one must end up identical, and the additive planner is what judges that.
 */
const runNumberMigration = async ({ connection, schemaFile, hasPlayers, server }) => {
  const variant = hasPlayers ? 'qb' : 'esx';
  const database = `mica_numbers_${variant}`;
  const label = `${schemaFile} numbers`;

  step(`${schemaFile} — MICA-284 ${NUMBER_MIGRATION}, on a ${variant} server`);

  await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
  await connection.query(`CREATE DATABASE \`${database}\``);
  await connection.changeUser({ database });
  if (hasPlayers) await connection.query(PLAYERS_TABLE);
  await connection.query(fs.readFileSync(path.join(root, schemaFile), 'utf8'));
  await regressDeviceNames(connection);
  await regressNumbersTable(connection);

  const before = await indexesOn(connection, NUMBERS);
  check(
    `${label}: the regressed table is MICA-151's shape`,
    [before.includes('citizenid_unique (unique)'), before.includes('phone_id_unique (unique)')],
    [true, false]
  );

  const live = hasPlayers ? 'CIT_A' : SWEEP_LIVE;
  if (hasPlayers) {
    for (const [citizenid, charinfo] of QB_CHARACTERS) {
      await connection.query('INSERT INTO players (citizenid, charinfo) VALUES (?, ?)', [
        citizenid,
        JSON.stringify(charinfo)
      ]);
    }
    await connection.query('INSERT INTO players (citizenid, charinfo) VALUES (?, ?)', [
      'CIT_BAD',
      '{not json'
    ]);
    await connection.query(`INSERT INTO ${NUMBERS} (citizenid, number) VALUES (?, ?)`, [
      'CIT_HAS',
      '5560005'
    ]);
  } else {
    // Rows standalone issued, which only need the new column. Nothing to seed from.
    await connection.query(`INSERT INTO ${NUMBERS} (citizenid, number) VALUES (?, ?), (?, ?)`, [
      SWEEP_LIVE,
      '5560001',
      SWEEP_GONE,
      '5560002'
    ]);
  }

  const run = await server.runPendingMigrations();
  check(`${label}: the migration applied, and 0008 and 0015 after it`, run.applied, [
    NUMBER_MIGRATION,
    RENAME_MIGRATION,
    HIDDEN_ROWS_MIGRATION
  ]);
  check(`${label}: and failed nothing`, run.failed, null);

  const after = await indexesOn(connection, NUMBERS);
  check(
    `${label}: device_id_unique is on, citizenid_unique is gone, number_unique stays`,
    [
      after.includes('device_id_unique (unique)'),
      after.includes('citizenid_unique (unique)'),
      after.includes('number_unique (unique)')
    ],
    [true, false, true]
  );

  const [columns] = await connection.query(
    `SELECT column_type AS type, is_nullable AS nullable FROM information_schema.COLUMNS
      WHERE table_schema = DATABASE() AND table_name = ? AND column_name = 'device_id'`,
    [NUMBERS]
  );
  check(`${label}: device_id is a nullable varchar(32)`, columns[0], {
    type: 'varchar(32)',
    nullable: 'YES'
  });

  // The property that matters most: the migrated table *is* the declared table, so the
  // additive pass that follows in `micaschema apply` has nothing to add and nothing to
  // report. A fresh install and an upgraded one cannot disagree.
  const plan = (await server.SchemaMigrator.plan()).find((p) => p.table === NUMBERS);
  check(`${label}: the additive pass finds nothing to add`, plan.additive, []);
  check(`${label}: and reports no drift`, plan.drift, []);

  const [rows] = await connection.query(
    `SELECT citizenid, number, device_id FROM ${NUMBERS} ORDER BY citizenid`
  );
  const numbers = Object.fromEntries(rows.map((r) => [r.citizenid, r.number]));

  if (hasPlayers) {
    const dups = Object.keys(numbers).filter((c) => c.startsWith('CIT_DUP'));
    check(`${label}: exactly one of the pair sharing a number got it`, dups.length, 1);
    check(`${label}: and it is the number they shared`, numbers[dups[0]], '5550009');
    check(
      `${label}: every other character with a usable number got a legacy row, and nobody else`,
      Object.keys(numbers)
        .filter((c) => !c.startsWith('CIT_DUP'))
        .sort(),
      ['CIT_A', 'CIT_B', 'CIT_CASE1', 'CIT_HAS', 'CIT_NUM', 'CIT_PAD1']
    );
    check(
      `${label}: of two numbers that differ only in case, the lower citizenid gets it, as spelled`,
      [numbers.CIT_CASE1, numbers.CIT_CASE2 ?? null],
      ['555-taxi', null]
    );
    check(
      `${label}: of two that differ only by a trailing space, the lower citizenid, as spelled`,
      [numbers.CIT_PAD1, numbers.CIT_PAD2 ?? null],
      ['5550077 ', null]
    );
    check(`${label}: a string number is seeded as-is`, numbers.CIT_A, '5550001');
    check(`${label}: a JSON number is seeded as text`, numbers.CIT_NUM, '5550004');
    check(`${label}: a row that already existed keeps its number`, numbers.CIT_HAS, '5560005');
  } else {
    check(`${label}: the rows standalone issued are untouched`, numbers, {
      [SWEEP_LIVE]: '5560001',
      [SWEEP_GONE]: '5560002'
    });
  }
  check(
    `${label}: no seeded row is on a phone yet`,
    rows.every((r) => r.device_id === null),
    true
  );

  // Re-running `up()` by hand — a retry after a failed ledger write — adds nothing now that
  // the citizen key is gone. This is the claim the `NOT EXISTS` in the seed exists for.
  const count = () => rowsIn(connection, NUMBERS);
  const beforeRetry = await count();
  await server.migrations.find((m) => m.id === NUMBER_MIGRATION).up();
  check(`${label}: running up() a second time adds no rows`, await count(), beforeRetry);

  step(`${schemaFile} — the constraints the migrated table enforces`);
  await insertNumber(connection, live, '5567777', A_PHONE);
  check(
    `${label}: a citizen may now hold a second number, on a phone`,
    await scalar(connection, `SELECT COUNT(*) FROM ${NUMBERS} WHERE citizenid = ?`, [live]),
    2
  );
  check(
    `${label}: a second number on the same phone is rejected by the database`,
    await rejects(() => insertNumber(connection, live, '5568888', A_PHONE)),
    'ER_DUP_ENTRY'
  );
  check(
    `${label}: the same number on a second phone is rejected too`,
    await rejects(() => insertNumber(connection, live, '5567777', B_PHONE)),
    'ER_DUP_ENTRY'
  );
  check(
    `${label}: any number of legacy rows coexist, because NULL is exempt from the key`,
    await rejects(() => insertNumber(connection, live, '5569999', null)),
    null
  );

  const second = await server.runPendingMigrations();
  check(`${label}: a second run applies nothing`, second.applied, []);
  check(`${label}: and reports no failure`, second.failed, null);
};

/* ------------------------------ MICA-282: the phone's data follows the phone */

const DATA_MIGRATION = '0002_phone_data_follows_the_phone';
const DEVICE_TABLES = [
  'mica_contacts',
  'mica_notes',
  'mica_media',
  'mica_lockscreen',
  'mica_settings',
  'mica_notifications',
  'mica_phone_call_log',
  'mica_places',
  'mica_blocklist',
  'mica_messages_participants'
];
/**
 * The per-phone unique keys 0002 adds, the per-citizen ones it replaces, and the name 0008
 * gives the one it added.
 */
const KEY_SWAPS = [
  ['mica_lockscreen', 'phone_id_unique', 'citizenid_unique', '(citizenid)', 'device_id_unique'],
  [
    'mica_settings',
    'phone_app_key',
    'citizenid_app_key',
    '(citizenid, app, setting_key)',
    'device_app_key'
  ],
  [
    'mica_blocklist',
    'phone_number_unique',
    'citizenid_number_unique',
    '(citizenid, number)',
    'device_number_unique'
  ],
  [
    'mica_messages_participants',
    'conversation_phone_unique',
    'conversation_participant_unique',
    '(conversation_id, citizenid)',
    'conversation_device_unique'
  ]
];

/**
 * Put the schema back into the shape it had before 0002: no `phone_id` anywhere but the
 * two tables that already carried it, no `claimed`, and the four per-citizen unique keys.
 * Reconstructed by hand from the DDL as it stood, the same way `regressNumbersTable` is.
 */
const regressDeviceTables = async (connection) => {
  // `device_phone_unique` is on `device_id`, which is `phone_id` here and goes below; 0010 puts
  // it back after 0002 and 0008 have run.
  await regressContactKey(connection);
  for (const [table, added, dropped, columns] of KEY_SWAPS) {
    await connection.query(
      `ALTER TABLE ${table} DROP KEY ${added}, ADD UNIQUE KEY ${dropped} ${columns}`
    );
  }
  for (const table of DEVICE_TABLES) {
    await connection.query(`ALTER TABLE ${table} DROP KEY phone_id, DROP COLUMN phone_id`);
  }
  await connection.query('ALTER TABLE mica_phones DROP COLUMN claimed');
  await connection.query('DELETE FROM mica_schema_migrations WHERE id = ?', [DATA_MIGRATION]);
};

const columnsOn = async (connection, table) => {
  const [rows] = await connection.query(
    `SELECT column_name AS name FROM information_schema.COLUMNS
      WHERE table_schema = DATABASE() AND table_name = ? ORDER BY column_name`,
    [table]
  );
  return rows.map((r) => r.name);
};

/** After 0008 has run, so under its names. */
const phoneOf = async (connection, citizenid) =>
  await scalar(connection, 'SELECT device_id FROM mica_devices WHERE citizenid = ? ORDER BY id', [
    citizenid
  ]);

/**
 * 0002, executed against rows rather than read.
 *
 * Four characters, one of each kind the migration has to get right: one who already has a
 * phone minted into an item (kept, and their rows land on it), two who have rows and no phone
 * (one unclaimed phone each), and one with nothing (no phone at all). Between them: a 1:1
 * thread whose pair columns have to become phones, a legacy number that must attach and one
 * that must not because its phone already has a number, and a row on every one of the four
 * tables whose unique key changes shape — with the pair that used to collide only by citizen
 * (two people blocking the same number) still legal under the per-phone key.
 */
const runDataMigration = async ({ connection, schemaFile, hasPlayers, server }) => {
  const variant = hasPlayers ? 'qb' : 'esx';
  const database = `mica_devices_${variant}`;
  const label = `${schemaFile} devices`;
  const cid = (name) =>
    hasPlayers ? `CIT_${name}` : `char1:license:${name.toLowerCase().repeat(6)}`;
  const A = cid('A');
  const B = cid('B');
  const C = cid('C');
  const D = cid('D');
  const PHONE_A = 'a'.repeat(32);

  step(`${schemaFile} — MICA-282 ${DATA_MIGRATION}, on a ${variant} server`);

  await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
  await connection.query(`CREATE DATABASE \`${database}\``);
  await connection.changeUser({ database });
  if (hasPlayers) {
    await connection.query(PLAYERS_TABLE);
    for (const citizenid of [A, B, C, D]) {
      await connection.query('INSERT INTO players (citizenid, charinfo) VALUES (?, ?)', [
        citizenid,
        JSON.stringify({ firstname: citizenid, lastname: 'Test' })
      ]);
    }
  }
  await connection.query(fs.readFileSync(path.join(root, schemaFile), 'utf8'));
  await regressDeviceNames(connection);
  await regressDeviceTables(connection);

  check(
    `${label}: the regressed tables carry no phone_id`,
    (await columnsOn(connection, 'mica_contacts')).includes('phone_id'),
    false
  );

  // A already has a phone on an item (MICA-280 minted it); B and C have rows and no phone.
  await connection.query('INSERT INTO mica_phones (citizenid, phone_id) VALUES (?, ?)', [
    A,
    PHONE_A
  ]);
  await connection.query(
    'INSERT INTO mica_contacts (citizenid, firstname, phone) VALUES (?, ?, ?), (?, ?, ?)',
    [A, 'Ada', '5550001', B, 'Bob', '5550002']
  );
  await connection.query('INSERT INTO mica_notes (citizenid, title, content) VALUES (?, ?, ?)', [
    B,
    'note',
    'body'
  ]);
  await connection.query(
    'INSERT INTO mica_lockscreen (citizenid, passcode_hash, passcode_salt) VALUES (?, ?, ?), (?, ?, ?)',
    [A, 'h'.repeat(64), 's'.repeat(32), B, 'h'.repeat(64), 't'.repeat(32)]
  );
  await connection.query(
    'INSERT INTO mica_settings (citizenid, app, setting_key, setting_value) VALUES (?, ?, ?, ?), (?, ?, ?, ?)',
    [A, 'settings', 'theme', 'dark', B, 'settings', 'theme', 'light']
  );
  // Two people blocking the same number: legal by citizen, and it has to stay legal by phone.
  await connection.query('INSERT INTO mica_blocklist (citizenid, number) VALUES (?, ?), (?, ?)', [
    A,
    '5559999',
    B,
    '5559999'
  ]);
  await connection.query(
    'INSERT INTO mica_notifications (citizenid, app, kind, title, body) VALUES (?, ?, ?, ?, ?)',
    [C, 'messages', 'message', 'Hi', 'hello']
  );
  // A 1:1 thread between A and B, keyed by citizen as MICA-161 wrote it.
  const [conv] = await connection.query(
    `INSERT INTO mica_messages_conversations (citizenid, is_group, participant_a, participant_b, status)
     VALUES (?, 0, ?, ?, 'active')`,
    [A, A, B]
  );
  await connection.query(
    `INSERT INTO mica_messages_participants (conversation_id, citizenid, role, left_at, status)
     VALUES (?, ?, 'admin', NULL, 'active'), (?, ?, 'member', NULL, 'active')`,
    [conv.insertId, A, conv.insertId, B]
  );
  // Numbers: A's phone already carries one, so A's legacy row must stay unattached; B's legacy
  // row attaches to the phone B is about to be minted.
  await connection.query(
    'INSERT INTO mica_phone_numbers (citizenid, number, phone_id) VALUES (?, ?, ?), (?, ?, NULL), (?, ?, NULL)',
    [A, '5550009', PHONE_A, A, '5550001', B, '5550002']
  );

  const run = await server.runPendingMigrations();
  check(`${label}: the migration applied, and 0008, 0010, 0014 and 0015 after it`, run.applied, [
    DATA_MIGRATION,
    RENAME_MIGRATION,
    CONTACT_KEY_MIGRATION,
    BLIND_INDEX_MIGRATION,
    HIDDEN_ROWS_MIGRATION
  ]);
  check(`${label}: and failed nothing`, run.failed, null);

  step(`${schemaFile} — who has a phone afterwards`);
  const phoneB = await phoneOf(connection, B);
  const phoneC = await phoneOf(connection, C);
  check(`${label}: A keeps the phone already on their item`, await phoneOf(connection, A), PHONE_A);
  check(
    `${label}: B and C each got one unclaimed phone`,
    [/^[0-9a-f]{32}$/.test(phoneB), /^[0-9a-f]{32}$/.test(phoneC), phoneB !== phoneC],
    [true, true, true]
  );
  check(`${label}: D, who owns nothing, got none`, await phoneOf(connection, D), null);
  check(
    `${label}: the pre-existing phone is claimed and the minted ones are not`,
    (
      await connection.query('SELECT citizenid, claimed FROM mica_devices ORDER BY citizenid')
    )[0].map((r) => `${r.citizenid}:${r.claimed}`),
    [`${A}:1`, `${B}:0`, `${C}:0`]
  );

  step(`${schemaFile} — every row is on its owner's phone`);
  const rowsOf = async (table, extra = '') =>
    (await connection.query(`SELECT citizenid, device_id${extra} FROM ${table} ORDER BY id`))[0];
  check(
    `${label}: contacts`,
    (await rowsOf('mica_contacts')).map((r) => r.device_id),
    [PHONE_A, phoneB]
  );
  check(
    `${label}: notes`,
    (await rowsOf('mica_notes')).map((r) => r.device_id),
    [phoneB]
  );
  check(
    `${label}: lockscreen`,
    (await rowsOf('mica_lockscreen')).map((r) => r.device_id),
    [PHONE_A, phoneB]
  );
  check(
    `${label}: settings`,
    (await rowsOf('mica_settings')).map((r) => r.device_id),
    [PHONE_A, phoneB]
  );
  check(
    `${label}: blocklist`,
    (await rowsOf('mica_blocklist')).map((r) => r.device_id),
    [PHONE_A, phoneB]
  );
  check(
    `${label}: notifications`,
    (await rowsOf('mica_notifications')).map((r) => r.device_id),
    [phoneC]
  );
  check(
    `${label}: participants`,
    (await rowsOf('mica_messages_participants')).map((r) => r.device_id),
    [PHONE_A, phoneB]
  );

  const [[pair]] = await connection.query(
    'SELECT participant_a, participant_b, pair_key FROM mica_messages_conversations WHERE id = ?',
    [conv.insertId]
  );
  check(
    `${label}: the pair columns are the two phones now`,
    [pair.participant_a, pair.participant_b],
    [PHONE_A, phoneB]
  );
  check(
    `${label}: and the generated pair key follows`,
    pair.pair_key,
    `${[PHONE_A, phoneB].sort()[0]}|${[PHONE_A, phoneB].sort()[1]}`
  );

  const numbers = (
    await connection.query('SELECT number, device_id FROM mica_phone_numbers ORDER BY id')
  )[0];
  check(
    `${label}: B's legacy number is on B's phone; A's stays legacy because A's phone has one`,
    numbers.map((n) => `${n.number}:${n.device_id ?? 'NULL'}`),
    [`5550009:${PHONE_A}`, '5550001:NULL', `5550002:${phoneB}`]
  );

  step(`${schemaFile} — the migrated tables are the declared tables`);
  const plans = await server.SchemaMigrator.plan();
  for (const table of [...DEVICE_TABLES, 'mica_devices']) {
    const plan = plans.find((p) => p.table === table);
    check(`${label}: ${table} — nothing to add, no drift`, [plan.additive, plan.drift], [[], []]);
  }
  // 0015 (MICA-428) rebuilds three of them over a status-aware copy of the phone, after 0008.
  const settled = {
    device_app_key: 'live_device_app_key',
    device_number_unique: 'live_device_number',
    conversation_device_unique: 'conversation_live_device'
  };
  for (const [table, , dropped, , renamed] of KEY_SWAPS) {
    const final = settled[renamed] ?? renamed;
    const keys = await indexesOn(connection, table);
    check(
      `${label}: ${table} — ${final} is unique and ${dropped} is gone`,
      [keys.includes(`${final} (unique)`), keys.some((k) => k.startsWith(dropped))],
      [true, false]
    );
  }

  step(`${schemaFile} — running up() a second time changes nothing`);
  const snapshot = async () => ({
    phones: await rowsIn(connection, 'mica_devices'),
    contacts: await rowsIn(connection, 'mica_contacts'),
    numbers: numbers.length
  });
  const before = await snapshot();
  await server.migrations.find((m) => m.id === DATA_MIGRATION).up();
  check(`${label}: no phone minted, no row added`, await snapshot(), before);
  const second = await server.runPendingMigrations();
  check(`${label}: a second run applies nothing`, second.applied, []);

  step(`${schemaFile} — what the new keys allow and refuse`);
  check(
    `${label}: a second passcode for A on another phone is allowed`,
    await rejects(() =>
      connection.query(
        'INSERT INTO mica_lockscreen (citizenid, device_id, passcode_hash, passcode_salt) VALUES (?, ?, ?, ?)',
        [A, B_PHONE, 'x'.repeat(64), 'y'.repeat(32)]
      )
    ),
    null
  );
  check(
    `${label}: a second passcode on the same phone is rejected`,
    await rejects(() =>
      connection.query(
        'INSERT INTO mica_lockscreen (citizenid, device_id, passcode_hash, passcode_salt) VALUES (?, ?, ?, ?)',
        [A, PHONE_A, 'x'.repeat(64), 'y'.repeat(32)]
      )
    ),
    'ER_DUP_ENTRY'
  );
  check(
    `${label}: the same phone twice in one thread is rejected`,
    await rejects(() =>
      connection.query(
        `INSERT INTO mica_messages_participants (conversation_id, citizenid, device_id, role, left_at, status)
         VALUES (?, ?, ?, 'member', NULL, 'active')`,
        [conv.insertId, A, PHONE_A]
      )
    ),
    'ER_DUP_ENTRY'
  );
  check(
    `${label}: the same person's second phone in that thread is allowed`,
    await rejects(() =>
      connection.query(
        `INSERT INTO mica_messages_participants (conversation_id, citizenid, device_id, role, left_at, status)
         VALUES (?, ?, ?, 'member', NULL, 'active')`,
        [conv.insertId, A, B_PHONE]
      )
    ),
    null
  );
};

/* --------------------------------------- MICA-283: the charge follows the phone */

const BATTERY_MIGRATION = '0003_battery_follows_the_phone';

/**
 * 0003, executed rather than read. The battery is the one table 0002 left on the citizen, and
 * the one nearly every character has a row in without owning anything else — so the mint here
 * is the common path, not the edge.
 */
const runBatteryMigration = async ({ connection, schemaFile, hasPlayers, server }) => {
  const variant = hasPlayers ? 'qb' : 'esx';
  const database = `mica_battery_${variant}`;
  const label = `${schemaFile} battery`;
  const cid = (name) =>
    hasPlayers ? `CIT_${name}` : `char1:license:${name.toLowerCase().repeat(6)}`;
  const A = cid('A');
  const B = cid('B');
  const PHONE_A = 'a'.repeat(32);

  step(`${schemaFile} — MICA-283 ${BATTERY_MIGRATION}, on a ${variant} server`);

  await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
  await connection.query(`CREATE DATABASE \`${database}\``);
  await connection.changeUser({ database });
  if (hasPlayers) {
    await connection.query(PLAYERS_TABLE);
    for (const citizenid of [A, B]) {
      await connection.query('INSERT INTO players (citizenid, charinfo) VALUES (?, ?)', [
        citizenid,
        JSON.stringify({ firstname: citizenid, lastname: 'Test' })
      ]);
    }
  }
  await connection.query(fs.readFileSync(path.join(root, schemaFile), 'utf8'));
  await regressDeviceNames(connection);
  await connection.query(
    'ALTER TABLE mica_battery DROP KEY phone_id_unique, DROP KEY phone_id, DROP COLUMN phone_id, ADD UNIQUE KEY citizenid_unique (citizenid)'
  );
  await connection.query('DELETE FROM mica_schema_migrations WHERE id = ?', [BATTERY_MIGRATION]);

  // A has a phone (on an item); B has only a charge.
  await connection.query(
    'INSERT INTO mica_phones (citizenid, phone_id, claimed) VALUES (?, ?, 1)',
    [A, PHONE_A]
  );
  await connection.query('INSERT INTO mica_battery (citizenid, level) VALUES (?, 42), (?, 7)', [
    A,
    B
  ]);

  const run = await server.runPendingMigrations();
  check(`${label}: the migration applied, and 0008 and 0015 after it`, run.applied, [
    BATTERY_MIGRATION,
    RENAME_MIGRATION,
    HIDDEN_ROWS_MIGRATION
  ]);
  check(`${label}: and failed nothing`, run.failed, null);

  const phoneB = await phoneOf(connection, B);
  check(`${label}: B got an unclaimed phone for their charge`, /^[0-9a-f]{32}$/.test(phoneB), true);
  check(
    `${label}: every charge is on its owner's phone`,
    (
      await connection.query('SELECT citizenid, device_id, level FROM mica_battery ORDER BY id')
    )[0].map((r) => `${r.device_id}:${r.level}`),
    [`${PHONE_A}:42`, `${phoneB}:7`]
  );
  const keys = await indexesOn(connection, 'mica_battery');
  check(
    `${label}: device_id_unique is unique and citizenid_unique is gone`,
    [keys.includes('device_id_unique (unique)'), keys.includes('citizenid_unique (unique)')],
    [true, false]
  );
  const plan = (await server.SchemaMigrator.plan()).find((p) => p.table === 'mica_battery');
  check(`${label}: mica_battery — nothing to add, no drift`, [plan.additive, plan.drift], [[], []]);

  check(
    `${label}: a second charge for A, on another phone, is allowed`,
    await rejects(() =>
      connection.query('INSERT INTO mica_battery (citizenid, device_id, level) VALUES (?, ?, 99)', [
        A,
        B_PHONE
      ])
    ),
    null
  );
  check(
    `${label}: a second charge on the same phone is rejected`,
    await rejects(() =>
      connection.query('INSERT INTO mica_battery (citizenid, device_id, level) VALUES (?, ?, 99)', [
        A,
        PHONE_A
      ])
    ),
    'ER_DUP_ENTRY'
  );

  const before = await rowsIn(connection, 'mica_devices');
  await server.migrations.find((m) => m.id === BATTERY_MIGRATION).up();
  check(
    `${label}: running up() a second time mints nothing`,
    await rowsIn(connection, 'mica_devices'),
    before
  );
};

/** Every column named `name` in the current database, as `table.column`. */
const columnsNamed = async (connection, name) => {
  const [rows] = await connection.query(
    `SELECT table_name AS t FROM information_schema.COLUMNS
      WHERE table_schema = DATABASE() AND column_name = ? ORDER BY table_name`,
    [name]
  );
  return rows.map((r) => `${r.t}.${name}`);
};

/** Every key in the current database, as `table.key` with its uniqueness. */
const allIndexes = async (connection) => {
  const [rows] = await connection.query(
    `SELECT DISTINCT table_name AS t, index_name AS name, non_unique
       FROM information_schema.STATISTICS
      WHERE table_schema = DATABASE() AND table_name LIKE 'mica|_%' ESCAPE '|'
      ORDER BY table_name, index_name`
  );
  return rows.map((r) => `${r.t}.${r.name}${Number(r.non_unique) === 0 ? ' (unique)' : ''}`);
};

/**
 * MICA-344's 0008, executed rather than read: the current schema put back under the names it
 * had before (`regressDeviceNames`), a row on every renamed table, and the real runner. The
 * end state is held to a fresh import of the same file, column for column and key for key —
 * an upgraded database and a new one must not be able to disagree — and every row is still
 * on the device it was on.
 */
const runRenameMigration = async ({ connection, schemaFile, hasPlayers, server }) => {
  const variant = hasPlayers ? 'qb' : 'esx';
  const label = `${schemaFile} rename`;
  step(`${schemaFile} — MICA-344 ${RENAME_MIGRATION}, on a ${variant} database`);

  const fresh = async (database) => {
    await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await connection.query(`CREATE DATABASE \`${database}\``);
    await connection.changeUser({ database });
    if (hasPlayers) await connection.query(PLAYERS_TABLE);
    await connection.query(fs.readFileSync(path.join(root, schemaFile), 'utf8'));
  };

  await fresh(`mica_rename_shape_${variant}`);
  const shape = { columns: await wholeSchema(connection), keys: await allIndexes(connection) };

  await fresh(`mica_rename_${variant}`);
  await regressDeviceNames(connection);
  check(
    `${label}: the regressed schema has the old names and none of the new`,
    [
      (await columnsNamed(connection, 'phone_id')).length,
      await columnsNamed(connection, 'device_id'),
      await rowsIn(connection, 'mica_phones')
    ],
    [RENAMED_TABLES.length, [], 0]
  );

  const A = hasPlayers ? 'CIT_A' : SWEEP_LIVE;
  await connection.query('INSERT INTO mica_phones (citizenid, phone_id, kind, claimed) VALUES ?', [
    [
      [A, A_PHONE, 'phone', 1],
      [A, B_PHONE, 'tablet', 1]
    ]
  ]);
  await connection.query('INSERT INTO mica_notes (citizenid, phone_id, title) VALUES (?, ?, ?)', [
    A,
    B_PHONE,
    'on the tablet'
  ]);
  await connection.query(
    'INSERT INTO mica_settings (citizenid, phone_id, app, setting_key, setting_value) VALUES (?, ?, ?, ?, ?)',
    [A, A_PHONE, 'settings', 'theme', 'dark']
  );
  await connection.query(
    'INSERT INTO mica_phone_numbers (citizenid, number, phone_id) VALUES (?, ?, ?), (?, ?, NULL)',
    [A, '5551234', A_PHONE, A, '5554321']
  );
  const [conversation] = await connection.query(
    `INSERT INTO mica_messages_conversations (citizenid, is_group, name, status)
     VALUES (?, 1, 'group', 'active')`,
    [A]
  );
  await connection.query(
    `INSERT INTO mica_messages_participants (conversation_id, citizenid, phone_id, role, status)
     VALUES (?, ?, ?, 'admin', 'active')`,
    [conversation.insertId, A, A_PHONE]
  );

  const run = await server.runPendingMigrations();
  // 0015 is pending with it: it rebuilds two of the keys 0008 renames (MICA-428).
  check(`${label}: the migration applied`, run.applied, [RENAME_MIGRATION, HIDDEN_ROWS_MIGRATION]);
  check(`${label}: and failed nothing`, run.failed, null);

  check(
    `${label}: mica_phones is mica_devices now, with both rows`,
    [
      await scalar(
        connection,
        "SELECT COUNT(*) FROM information_schema.TABLES WHERE table_schema = DATABASE() AND table_name = 'mica_phones'"
      ),
      (await connection.query('SELECT device_id, kind FROM mica_devices ORDER BY id'))[0].map(
        (r) => `${r.device_id}:${r.kind}`
      )
    ],
    [0, [`${A_PHONE}:phone`, `${B_PHONE}:tablet`]]
  );
  check(
    `${label}: no column is called phone_id any more`,
    await columnsNamed(connection, 'phone_id'),
    []
  );
  check(
    `${label}: every row kept the device it was on`,
    [
      await scalar(connection, 'SELECT device_id FROM mica_notes WHERE citizenid = ?', [A]),
      await scalar(connection, 'SELECT device_id FROM mica_settings WHERE citizenid = ?', [A]),
      (
        await connection.query('SELECT number, device_id FROM mica_phone_numbers ORDER BY id')
      )[0].map((r) => `${r.number}:${r.device_id ?? 'NULL'}`),
      await scalar(
        connection,
        'SELECT device_id FROM mica_messages_participants WHERE conversation_id = ?',
        [conversation.insertId]
      )
    ],
    [B_PHONE, A_PHONE, [`5551234:${A_PHONE}`, '5554321:NULL'], A_PHONE]
  );
  check(
    `${label}: every column is a fresh import's, type, nullability and collation`,
    await wholeSchema(connection),
    shape.columns
  );
  check(`${label}: and every key is a fresh import's`, await allIndexes(connection), shape.keys);
  const plans = await server.SchemaMigrator.plan();
  check(
    `${label}: the planner finds nothing to add and no drift`,
    plans.flatMap((p) => [...p.additive, ...p.drift]),
    []
  );

  check(
    `${label}: a second number on the same device is still rejected`,
    await rejects(() =>
      connection.query(
        'INSERT INTO mica_phone_numbers (citizenid, number, device_id) VALUES (?, ?, ?)',
        [A, '5559876', A_PHONE]
      )
    ),
    'ER_DUP_ENTRY'
  );
  check(
    `${label}: and a second row for the same device id`,
    await rejects(() =>
      connection.query(
        'INSERT INTO mica_devices (citizenid, device_id, claimed) VALUES (?, ?, 0)',
        [A, A_PHONE]
      )
    ),
    'ER_DUP_ENTRY'
  );

  const settled = await wholeSchema(connection);
  await server.migrations.find((m) => m.id === RENAME_MIGRATION).up();
  check(
    `${label}: running up() a second time changes nothing`,
    await wholeSchema(connection),
    settled
  );
  const second = await server.runPendingMigrations();
  check(`${label}: a second run applies nothing`, second.applied, []);

  // A re-import over a database from before 0008 creates an empty `mica_devices` beside the
  // real `mica_phones`; `runReimportRunsMigrations` proves that one is dropped and the real one
  // renamed. One holding rows is not a state the migration may guess about.
  step(`${schemaFile} — ${RENAME_MIGRATION} refuses two device tables that both hold rows`);
  await fresh(`mica_rename_both_${variant}`);
  await regressDeviceNames(connection);
  await connection.query(`CREATE TABLE mica_devices LIKE mica_phones`);
  await connection.query('INSERT INTO mica_devices (citizenid, phone_id) VALUES (?, ?)', [
    A,
    A_PHONE
  ]);
  const refused = await captured(() => server.runPendingMigrations());
  check(
    `${label}: 0008 is the migration that failed, and is not recorded`,
    [refused.result.failed?.id, refused.result.applied.includes(RENAME_MIGRATION)],
    [RENAME_MIGRATION, false]
  );
  check(
    `${label}: and nothing was renamed`,
    [
      (await columnsNamed(connection, 'phone_id')).length,
      await columnsNamed(connection, 'device_id')
    ],
    [RENAMED_TABLES.length + 1, []]
  );
};

/**
 * MICA-344, from review: the current `mica.sql` re-imported over the flattened baseline of
 * 2026-09-04 (`scripts/fixtures/pre-0001/`), which predates `mica_phones` — MICA-280 added it
 * with no migration. The re-import creates `mica_devices` and never `mica_phones`, so 0002 has
 * no table to mint into. It must fail there, loudly and unrecorded, rather than read the new
 * table as "already past me", record itself, and leave every row it should have keyed on a
 * device with none.
 */
const runReimportOverFlattenedBaseline = async ({ connection, server }) => {
  const label = 'mica.sql re-imported over the flattened baseline';
  step(label);

  const database = 'mica_reimport_flattened';
  await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
  await connection.query(`CREATE DATABASE \`${database}\``);
  await connection.changeUser({ database });
  await connection.query(PLAYERS_TABLE);
  await connection.query(
    fs.readFileSync(path.join(root, 'scripts', 'fixtures', 'pre-0001', 'mica.sql'), 'utf8')
  );
  await connection.query('INSERT INTO players (citizenid, charinfo) VALUES (?, ?)', [
    'CIT_FLAT',
    JSON.stringify({ phone: '5550042' })
  ]);
  await connection.query(
    'INSERT INTO mica_contacts (citizenid, firstname, phone) VALUES (?, ?, ?)',
    ['CIT_FLAT', 'Ada', '5550001']
  );
  await connection.query(fs.readFileSync(path.join(root, 'mica.sql'), 'utf8'));

  const tables = async () =>
    (
      await connection.query(
        `SELECT table_name AS t FROM information_schema.TABLES
          WHERE table_schema = DATABASE() AND table_name IN ('mica_phones', 'mica_devices')
          ORDER BY table_name`
      )
    )[0].map((r) => r.t);
  check(
    `${label}: the re-import made mica_devices and no mica_phones, and contacts has no device column`,
    [
      await tables(),
      (await columnsOn(connection, 'mica_contacts')).filter(
        (c) => c === 'phone_id' || c === 'device_id'
      )
    ],
    [['mica_devices'], []]
  );

  runningFramework(server, true);
  const run = await captured(() => server.runPendingMigrations());
  check(
    `${label}: 0001 applies, and 0002 fails rather than recording itself`,
    [run.result.applied, run.result.failed?.id],
    [[NUMBER_MIGRATION], DATA_MIGRATION]
  );
  check(
    `${label}: the ledger does not claim 0002`,
    (await ledgerIds(connection)).includes(DATA_MIGRATION),
    false
  );
  check(
    `${label}: and the contact is left exactly as it was`,
    await rowsIn(connection, 'mica_contacts'),
    1
  );
};

/* --------------------- MICA-432: blind indexes, seal keys, a place's position */

/**
 * Put back what 0014 changes: the unique keys on the plaintext columns, no index or seal-key
 * columns, a place's three coordinates, the blob avatar, the narrow widths. Reconstructed by
 * hand from the DDL as it shipped, as the other regressions here are.
 */
const regressBlindIndexes = async (connection) => {
  await connection.query(
    'ALTER TABLE mica_contacts DROP KEY device_phone_unique, DROP COLUMN phone_key, ' +
      'DROP COLUMN phone_index'
  );
  await connection.query(
    'ALTER TABLE mica_contacts MODIFY phone varchar(20) NOT NULL, ' +
      'MODIFY avatar mediumblob DEFAULT NULL, ' +
      "ADD COLUMN phone_key varchar(20) GENERATED ALWAYS AS (CASE WHEN `status` = 'active' " +
      'THEN `phone` ELSE NULL END) VIRTUAL, ' +
      'ADD UNIQUE KEY device_phone_unique (device_id, phone_key), ADD KEY phone (phone), ' +
      'ADD KEY citizenid_phone (citizenid, phone)'
  );
  await connection.query(
    'ALTER TABLE mica_darkchat DROP KEY code_index, DROP COLUMN code_index, DROP COLUMN seal_key, ' +
      'MODIFY name varchar(32) NOT NULL, MODIFY code varchar(8) NOT NULL, ADD UNIQUE KEY code (code)'
  );
  await connection.query(
    'ALTER TABLE mica_darkchat_members DROP KEY channel_alias, DROP KEY handle_index, ' +
      'DROP COLUMN alias_key, DROP COLUMN alias_index, DROP COLUMN handle_index, ' +
      'MODIFY alias varchar(24) NOT NULL, MODIFY handle varchar(16) NOT NULL'
  );
  await connection.query(
    'ALTER TABLE mica_darkchat_members ADD COLUMN alias_key varchar(24) GENERATED ALWAYS AS ' +
      '(CASE WHEN `left_at` IS NULL THEN `alias` ELSE NULL END) VIRTUAL, ' +
      'ADD UNIQUE KEY channel_alias (channel_id, alias_key), ADD UNIQUE KEY handle (handle)'
  );
  await connection.query(
    'ALTER TABLE mica_messages_conversations DROP COLUMN seal_key, MODIFY name varchar(50) DEFAULT NULL'
  );
  await connection.query(
    'ALTER TABLE mica_places DROP COLUMN position, ADD COLUMN x float DEFAULT NULL, ' +
      'ADD COLUMN y float DEFAULT NULL, ADD COLUMN z float DEFAULT NULL'
  );
  await connection.query(
    'ALTER TABLE mica_invoices MODIFY from_label varchar(64) NOT NULL, MODIFY memo varchar(140) DEFAULT NULL'
  );
  await connection.query(
    'ALTER TABLE mica_mail MODIFY sender varchar(100) NOT NULL, ' +
      'MODIFY sender_address varchar(100) DEFAULT NULL, MODIFY subject varchar(255) NOT NULL'
  );
  await connection.query('DELETE FROM mica_schema_migrations WHERE id = ?', [
    BLIND_INDEX_MIGRATION
  ]);
};

/**
 * MICA-432's 0014, executed rather than read: the schema from before it, a row on every table it
 * touches, and the real runner. The end state is held to a fresh import column for column and
 * key for key; every value it filled is what the server would have written with no key; no
 * `updated_at` moved; and the keys it moved still refuse what they refused.
 */
const runBlindIndexMigration = async ({ connection, schemaFile, hasPlayers, server }) => {
  const variant = hasPlayers ? 'qb' : 'esx';
  const label = `${schemaFile} blind indexes`;
  step(`${schemaFile} — MICA-432 ${BLIND_INDEX_MIGRATION}, on a ${variant} database`);

  const fresh = async (database) => {
    await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await connection.query(`CREATE DATABASE \`${database}\``);
    await connection.changeUser({ database });
    if (hasPlayers) await connection.query(PLAYERS_TABLE);
    await connection.query(fs.readFileSync(path.join(root, schemaFile), 'utf8'));
  };
  await fresh(`mica_blind_shape_${variant}`);
  const shape = {
    columns: (await wholeSchema(connection)).toSorted(),
    keys: await allIndexes(connection)
  };

  await fresh(`mica_blind_${variant}`);
  await regressBlindIndexes(connection);
  const A = hasPlayers ? 'CIT_A' : SWEEP_LIVE;
  const PHONE = 'a'.repeat(32);
  const AT = '2026-01-01 00:00:00';
  const AVATAR = 'data:image/png;base64,AAAA';
  await connection.query(
    'INSERT INTO mica_contacts (citizenid, device_id, firstname, phone, avatar, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, NULL, ?)',
    [A, PHONE, 'Taxi', '555-TAXI ', AVATAR, AT, A, PHONE, 'Mom', '5550100', AT]
  );
  const [channel] = await connection.query(
    'INSERT INTO mica_darkchat (citizenid, name, code, updated_at) VALUES (?, ?, ?, ?), (?, ?, ?, ?)',
    [A, 'Docks', 'ABCD2345', AT, A, 'Pier', 'EFGH6789', AT]
  );
  await connection.query(
    'INSERT INTO mica_darkchat_members (channel_id, citizenid, alias, handle) VALUES (?, ?, ?, ?)',
    [channel.insertId, A, 'Ghost', 'HANDLEHANDLE2345']
  );
  await connection.query(
    'INSERT INTO mica_messages_conversations (citizenid, is_group, name, updated_at) ' +
      'VALUES (?, 1, ?, ?), (?, 1, NULL, ?)',
    [A, 'Crew', AT, A, AT]
  );
  // Coordinates a float holds only past six significant digits, which `JSON_OBJECT` over a
  // float rounds to (-1037.2342 to -1037.23, 99999.99 to 100000); and a row with only `x`.
  await connection.query(
    'INSERT INTO mica_places (citizenid, device_id, name, x, y, z, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, NULL, NULL, ?)',
    [A, PHONE, 'Home', -1037.2342, 99999.99, 0.1234567, AT, A, PHONE, 'Half', 5.5, AT]
  );
  // A run that stopped between adding `code_index`'s key and dropping `code`'s: both are there.
  await connection.query(
    'ALTER TABLE mica_darkchat ADD COLUMN code_index varchar(81) DEFAULT NULL AFTER code'
  );
  await connection.query(
    "UPDATE mica_darkchat SET code_index = CONCAT('plain:', code), updated_at = updated_at"
  );
  await connection.query('ALTER TABLE mica_darkchat ADD UNIQUE KEY code_index (code_index)');
  check(
    `${label}: a run stopped half-way through moving the code's key left both keys`,
    (await allIndexes(connection)).filter((key) => key.startsWith('mica_darkchat.code')),
    ['mica_darkchat.code (unique)', 'mica_darkchat.code_index (unique)']
  );

  const run = await server.runPendingMigrations();
  check(
    `${label}: 0014 applies, alone, and fails nothing`,
    [run.applied, run.failed],
    [[BLIND_INDEX_MIGRATION], null]
  );
  check(
    `${label}: every column a fresh import has, type, nullability and collation`,
    (await wholeSchema(connection)).toSorted(),
    shape.columns
  );
  check(`${label}: and every key`, await allIndexes(connection), shape.keys);

  const [[taxi]] = await connection.query(
    "SELECT phone_index, avatar, CAST(updated_at AS CHAR) AS at FROM mica_contacts WHERE firstname = 'Taxi'"
  );
  const [[member]] = await connection.query(
    'SELECT alias_index, handle_index FROM mica_darkchat_members LIMIT 1'
  );
  const [codes] = await connection.query('SELECT code_index FROM mica_darkchat ORDER BY id');
  check(
    `${label}: each index is what the server writes with no key: plain, and as it compares`,
    [taxi.phone_index, member.alias_index, member.handle_index, codes.map((c) => c.code_index)],
    [
      'plain:555-taxi',
      'plain:ghost',
      'plain:HANDLEHANDLE2345',
      ['plain:ABCD2345', 'plain:EFGH6789']
    ]
  );
  const [keys] = await connection.query(
    'SELECT seal_key FROM mica_darkchat UNION ALL SELECT seal_key FROM mica_messages_conversations'
  );
  const drawn = keys.map((row) => String(row.seal_key));
  check(
    `${label}: every channel and thread has a seal key of its own`,
    [drawn.length, drawn.every((key) => /^[0-9a-f]{32}$/.test(key)), new Set(drawn).size],
    [4, true, 4]
  );
  const [placed] = await connection.query('SELECT name, position FROM mica_places ORDER BY id');
  const home = JSON.parse(String(placed[0].position));
  const half = JSON.parse(String(placed[1].position));
  // What the float holds, to the double it is: within a millionth, where six digits are off by
  // thousandths and more.
  const near = (a, b) => typeof a === 'number' && Math.abs(a - Math.fround(b)) < 1e-6;
  check(
    `${label}: a place's coordinates moved into its position as doubles, a missing one as null`,
    [near(home.x, -1037.2342), near(home.y, 99999.99), near(home.z, 0.1234567), half],
    [true, true, true, { x: 5.5, y: null, z: null }]
  );
  const [stamps] = await connection.query(
    'SELECT CAST(updated_at AS CHAR) AS at FROM mica_contacts UNION ALL ' +
      'SELECT CAST(updated_at AS CHAR) FROM mica_darkchat UNION ALL ' +
      'SELECT CAST(updated_at AS CHAR) FROM mica_messages_conversations UNION ALL ' +
      'SELECT CAST(updated_at AS CHAR) FROM mica_places'
  );
  check(
    `${label}: nothing it filled reads as edited: no updated_at moved, and the avatar is the same text`,
    [stamps.every((row) => row.at === AT), String(taxi.avatar)],
    [true, AVATAR]
  );
  check(
    `${label}: the moved keys still refuse a second live number on a phone, and a live alias`,
    [
      await rejects(() =>
        connection.query(
          'INSERT INTO mica_contacts (citizenid, device_id, firstname, phone, phone_index) ' +
            "VALUES (?, ?, 'Again', 'x', 'plain:555-taxi')",
          [A, PHONE]
        )
      ),
      await rejects(() =>
        connection.query(
          'INSERT INTO mica_darkchat_members (channel_id, citizenid, alias, handle, alias_index, ' +
            "handle_index) VALUES (?, 'OTHER', 'x', 'y', 'plain:ghost', 'plain:Z')",
          [channel.insertId]
        )
      )
    ],
    ['ER_DUP_ENTRY', 'ER_DUP_ENTRY']
  );

  const settled = await wholeSchema(connection);
  await server.migrations.find((m) => m.id === BLIND_INDEX_MIGRATION).up();
  const second = await server.runPendingMigrations();
  check(
    `${label}: running up() again changes nothing, and a second run applies nothing`,
    [await wholeSchema(connection), second.applied],
    [settled, []]
  );
};

/**
 * MICA-521's `buyer_citizenid`, added by `micaschema apply` (`runApply`) to a database from before
 * it: a plain nullable column and its key, so no versioned migration, only the additive pass.
 *
 * What only a real database settles: that the pass adds the column and the key the declaration
 * describes, so an upgraded server and a fresh import cannot disagree; and that a listing already
 * `sold` before the column, the seller's own word, comes out with no buyer, so nothing counts it
 * as a paid sale (MICA-148's trigger reads `buyer_citizenid`).
 */
const runBuyerColumnApply = async ({ connection, schemaFile, hasPlayers, server }) => {
  const variant = hasPlayers ? 'qb' : 'esx';
  const label = `${schemaFile} marketplace buyer`;
  step(
    `${schemaFile} — MICA-521 buyer_citizenid through micaschema apply, on a ${variant} database`
  );

  const fresh = async (database) => {
    await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await connection.query(`CREATE DATABASE \`${database}\``);
    await connection.changeUser({ database });
    if (hasPlayers) await connection.query(PLAYERS_TABLE);
    await connection.query(fs.readFileSync(path.join(root, schemaFile), 'utf8'));
  };

  // Sorted: the additive pass appends the column, where a fresh import has it in declaration order.
  await fresh(`mica_buyer_shape_${variant}`);
  const shape = {
    columns: (await wholeSchema(connection)).toSorted(),
    keys: await allIndexes(connection)
  };

  await fresh(`mica_buyer_${variant}`);
  await connection.query(
    'ALTER TABLE mica_marketplace DROP KEY buyer_citizenid, DROP COLUMN buyer_citizenid'
  );
  check(
    `${label}: the regressed schema has neither the column nor its key`,
    [
      await columnsNamed(connection, 'buyer_citizenid'),
      (await allIndexes(connection)).filter((key) => key.includes('buyer_citizenid'))
    ],
    [[], []]
  );

  const seller = hasPlayers ? 'CIT_A' : SWEEP_LIVE;
  await connection.query(
    'INSERT INTO mica_marketplace (citizenid, title, price, description, status) VALUES ?',
    [
      [
        [seller, 'up', 10, 'still for sale', 'active'],
        [seller, 'marked', 20, 'sold on the seller’s word', 'sold']
      ]
    ]
  );
  const listings = async (withBuyer) =>
    (
      await connection.query(
        `SELECT id, citizenid, title, price, status${withBuyer ? ', buyer_citizenid' : ''}
           FROM mica_marketplace ORDER BY id`
      )
    )[0].map((r) => ({ ...r }));
  const before = await listings(false);

  runningFramework(server, hasPlayers);
  const apply = await captured(() => server.runApply(0));
  check(
    `${label}: apply adds the column and its key, failing nothing`,
    [
      apply.lines.includes('[mica] add column mica_marketplace.buyer_citizenid'),
      apply.lines.includes('[mica] add index mica_marketplace.buyer_citizenid'),
      apply.lines.filter((line) => /fail/i.test(line))
    ],
    [true, true, []]
  );
  check(
    `${label}: every listing is kept as it was, the one already sold included, with no buyer`,
    await listings(true),
    before.map((row) => ({ ...row, buyer_citizenid: null }))
  );
  check(
    `${label}: every column a fresh import has, type, nullability and collation`,
    (await wholeSchema(connection)).toSorted(),
    shape.columns
  );
  check(`${label}: and every key`, await allIndexes(connection), shape.keys);
  const plans = await server.SchemaMigrator.plan();
  check(
    `${label}: the planner finds nothing to add and no drift`,
    plans.flatMap((p) => [...p.additive, ...p.drift]),
    []
  );
};

/**
 * MICA-335's 0010, run the way an owner runs it: `micaschema apply` (`runApply`), so the
 * migration and then the additive pass, on a database that predates all three of MICA-335's
 * columns and holds the duplicates the key would refuse.
 *
 * Two claims only a real database can settle. That the settling compares rows exactly as the
 * key will — under the column's collation, so `555-TAXI` and `555-taxi` are one number — or the
 * `ADD UNIQUE KEY` aborts on ER 1062, which is how MICA-153 failed. And that every device row
 * that existed before `setup_pending` reads `0` once the additive pass has added it, so no phone
 * on an upgraded server re-runs its set-up.
 */
const runContactKeyMigration = async ({ connection, schemaFile, hasPlayers, server }) => {
  const variant = hasPlayers ? 'qb' : 'esx';
  const label = `${schemaFile} contact key`;
  step(`${schemaFile} — MICA-335 ${CONTACT_KEY_MIGRATION}, on a ${variant} database`);

  const fresh = async (database) => {
    await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await connection.query(`CREATE DATABASE \`${database}\``);
    await connection.changeUser({ database });
    if (hasPlayers) await connection.query(PLAYERS_TABLE);
    await connection.query(fs.readFileSync(path.join(root, schemaFile), 'utf8'));
  };

  // Sorted: 0010 and the additive pass append their columns, where a fresh import has them in
  // declaration order. Which columns, and what each one is, is the claim.
  await fresh(`mica_contact_key_shape_${variant}`);
  const shape = {
    columns: (await wholeSchema(connection)).toSorted(),
    keys: await allIndexes(connection)
  };

  await fresh(`mica_contact_key_${variant}`);
  await regressContactKey(connection);
  await connection.query('ALTER TABLE mica_contacts DROP COLUMN default_number');
  await connection.query('ALTER TABLE mica_devices DROP COLUMN setup_pending');
  check(
    `${label}: the regressed schema has none of MICA-335's columns, nor its key`,
    [
      await columnsNamed(connection, 'phone_key'),
      await columnsNamed(connection, 'default_number'),
      await columnsNamed(connection, 'setup_pending'),
      (await allIndexes(connection)).filter((key) => key.includes('device_phone_unique'))
    ],
    [[], [], [], []]
  );

  const A = hasPlayers ? 'CIT_A' : SWEEP_LIVE;
  const C_PHONE = 'c'.repeat(32);
  await connection.query(
    'INSERT INTO mica_devices (citizenid, device_id, kind, claimed) VALUES ?',
    [
      [
        [A, A_PHONE, 'phone', 1],
        [A, B_PHONE, 'phone', 0]
      ]
    ]
  );
  const contact = async (device, name, phone, options = {}) => {
    const { status = 'active', favorite = 0, at = '2026-01-01 00:00:00' } = options;
    const [result] = await connection.query(
      `INSERT INTO mica_contacts (citizenid, device_id, firstname, phone, status, favorite, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [A, device, name, phone, status, favorite, at]
    );
    return result.insertId;
  };
  const ids = {
    // Three live rows with one number: the favourite stays, though it is neither the newest nor
    // the last edited.
    mom: await contact(A_PHONE, 'Mom', '5550100', { at: '2026-01-01 00:00:00' }),
    mother: await contact(A_PHONE, 'Mother', '5550100', { favorite: 1, at: '2026-01-02 00:00:00' }),
    mum: await contact(A_PHONE, 'Mum', '5550100', { at: '2026-01-03 00:00:00' }),
    // Deleted beside them: legal under the key already, and left exactly as it is.
    gone: await contact(A_PHONE, 'Gone', '5550100', { status: 'deleted' }),
    // No favourite: the last edited stays, though it is the older row.
    taxi: await contact(A_PHONE, 'Taxi', '5550101', { at: '2026-03-01 00:00:00' }),
    cab: await contact(A_PHONE, 'Cab', '5550101', { at: '2026-02-01 00:00:00' }),
    // Nothing between them: the newest.
    tow: await contact(A_PHONE, 'Tow', '5550102'),
    towAgain: await contact(A_PHONE, 'Tow', '5550102'),
    // One number under the column's collation, not byte for byte.
    upper: await contact(A_PHONE, 'Upper', '555-TAXI'),
    lower: await contact(A_PHONE, 'Lower', '555-taxi'),
    // The same number on another device, and on none: nothing for the key to refuse.
    elsewhere: await contact(B_PHONE, 'Mom', '5550100'),
    loose: await contact(null, 'Loose', '5550100'),
    looseAgain: await contact(null, 'Loose', '5550100'),
    // Two spellings of one number are two contacts, as the player typed them.
    dashed: await contact(A_PHONE, 'Dashed', '555-0100')
  };
  const settledAway = [ids.mom, ids.mum, ids.cab, ids.tow, ids.upper];
  const rows = async () =>
    (
      await connection.query(
        'SELECT id, status, CAST(updated_at AS CHAR) AS at FROM mica_contacts ORDER BY id'
      )
    )[0].map((r) => `${r.id}:${r.status}:${r.at}`);
  const before = await rows();

  runningFramework(server, hasPlayers);
  const apply = await captured(() => server.runApply(0));
  check(
    `${label}: apply runs 0010, then the additive pass adds the two plain columns, failing nothing`,
    [
      apply.lines.includes(`[mica] applied migration ${CONTACT_KEY_MIGRATION}`),
      apply.lines.includes('[mica] add column mica_contacts.default_number'),
      apply.lines.includes('[mica] add column mica_devices.setup_pending'),
      apply.lines.filter((line) => /fail/i.test(line))
    ],
    [true, true, true, []]
  );
  check(
    `${label}: of each live duplicate, the favourite, else the last edited, else the newest stays live`,
    (
      await connection.query("SELECT id FROM mica_contacts WHERE status = 'active' ORDER BY id")
    )[0].map((r) => r.id),
    [
      ids.mother,
      ids.taxi,
      ids.towAgain,
      ids.lower,
      ids.elsewhere,
      ids.loose,
      ids.looseAgain,
      ids.dashed
    ]
  );
  check(
    `${label}: every other one is soft-deleted, updated_at unchanged, and nothing is removed`,
    await rows(),
    before.map((row) =>
      settledAway.some((id) => row.startsWith(`${id}:`))
        ? row.replace(':active:', ':deleted:')
        : row
    )
  );
  check(
    `${label}: the log names how many, and which`,
    apply.lines.some(
      (line) =>
        line.includes(`${settledAway.length} live contact(s)`) &&
        line.includes(`Ids: ${settledAway.join(', ')}.`)
    ),
    true
  );
  check(
    `${label}: every device that existed before setup_pending reads as set up`,
    (await connection.query('SELECT setup_pending FROM mica_devices ORDER BY id'))[0].map((r) =>
      Number(r.setup_pending)
    ),
    [0, 0]
  );
  check(
    `${label}: and no existing contact claims to be a seeded default`,
    Number(
      await scalar(
        connection,
        'SELECT COUNT(*) FROM mica_contacts WHERE default_number IS NOT NULL'
      )
    ),
    0
  );
  check(
    `${label}: every column a fresh import has, type, nullability and collation`,
    (await wholeSchema(connection)).toSorted(),
    shape.columns
  );
  check(`${label}: and every key`, await allIndexes(connection), shape.keys);
  const plans = await server.SchemaMigrator.plan();
  check(
    `${label}: the planner finds nothing to add and no drift`,
    plans.flatMap((p) => [...p.additive, ...p.drift]),
    []
  );

  step(`${schemaFile} — what device_phone_unique allows and refuses`);
  // The key is on the number's blind index since MICA-432, which the server writes beside the
  // number: here its no-key form, as a server with no content key writes it.
  const save = (device, status = 'active') =>
    connection.query(
      'INSERT INTO mica_contacts (citizenid, device_id, firstname, phone, phone_index, status) ' +
        'VALUES (?, ?, ?, ?, ?, ?)',
      [A, device, 'Again', '5550100', 'plain:5550100', status]
    );
  check(
    `${label}: a second live contact with a number the device has is refused`,
    await rejects(() => save(A_PHONE)),
    'ER_DUP_ENTRY'
  );
  check(
    `${label}: a deleted one beside it is not`,
    await rejects(() => save(A_PHONE, 'deleted')),
    null
  );
  check(
    `${label}: nor the number live on a third device`,
    await rejects(() => save(C_PHONE)),
    null
  );
  await connection.query("UPDATE mica_contacts SET status = 'deleted' WHERE id = ?", [ids.mother]);
  check(
    `${label}: once the live one is deleted, its number saves again — no revive needed`,
    await rejects(() => save(A_PHONE)),
    null
  );
  check(
    `${label}: and restoring the deleted one is then refused, which restore answers as false`,
    await rejects(() =>
      connection.query("UPDATE mica_contacts SET status = 'active' WHERE id = ?", [ids.mother])
    ),
    'ER_DUP_ENTRY'
  );

  const settled = { schema: await wholeSchema(connection), rows: await rows() };
  await server.migrations.find((m) => m.id === CONTACT_KEY_MIGRATION).up();
  check(
    `${label}: running up() a second time changes nothing`,
    { schema: await wholeSchema(connection), rows: await rows() },
    settled
  );
  const second = await server.runPendingMigrations();
  check(`${label}: a second run applies nothing`, second.applied, []);
};

const MOUTH_KEY_MIGRATION = '0012_blabber_mouths_unique_while_live';
const HIDDEN_ROWS_MIGRATION = '0015_hidden_rows_are_kept';
const CHILD_ROWS_MIGRATION = '0016_child_rows_are_kept';

/**
 * Put the child tables back as they were before MICA-429's 0016, by hand from the DDL as it
 * stood: no status, no live copy, each unique key over its plain columns, the two walks without
 * `status`. And 0016 pending again. Every scenario for a migration older than 0016 that rebuilds
 * a status ENUM starts here, so it never meets a status 0016 added.
 */
const regressChildRows = async (connection) => {
  for (const regress of [
    'ALTER TABLE mica_account_follows DROP KEY follower_live_followee, DROP COLUMN live_followee, ' +
      'DROP COLUMN status, ADD UNIQUE KEY follower_followee (follower_account_id, followee_account_id)',
    'ALTER TABLE mica_account_blocks DROP KEY blocker_live_blocked, DROP COLUMN live_blocked, ' +
      'DROP COLUMN status, ADD UNIQUE KEY blocker_blocked (blocker_account_id, blocked_account_id)',
    'ALTER TABLE mica_account_reactions DROP KEY account_live_target_emoji, DROP COLUMN live_target, ' +
      'DROP COLUMN status, ADD UNIQUE KEY account_target_emoji (account_id, target_table, target_id, emoji)',
    'ALTER TABLE mica_blabber_ears DROP KEY blab_live_account, DROP COLUMN live_account, ' +
      'DROP COLUMN status, ADD UNIQUE KEY blab_account (blab_id, account_id)',
    'ALTER TABLE mica_messages_reactions DROP KEY live_message_citizen_emoji, DROP COLUMN live_message, ' +
      'DROP COLUMN status, ADD UNIQUE KEY message_citizen_emoji (message_id, citizenid, emoji)',
    'ALTER TABLE mica_spark_photos DROP COLUMN status',
    'ALTER TABLE mica_spark_swipes DROP KEY swiper_live_target, DROP KEY status_kind_created_at, ' +
      'DROP COLUMN live_target, DROP COLUMN status, ' +
      'ADD UNIQUE KEY swiper_target (swiper_profile_id, target_profile_id), ' +
      'ADD KEY kind_created_at (kind, created_at)',
    'ALTER TABLE mica_spark_matches DROP KEY live_pair, DROP COLUMN live_b, DROP COLUMN status, ' +
      'ADD UNIQUE KEY pair (profile_a, profile_b)',
    'ALTER TABLE mica_hodlr_price_history DROP KEY status_recorded_at, DROP COLUMN status, ' +
      'ADD KEY recorded_at (recorded_at)'
  ]) {
    await connection.query(regress);
  }
  await connection.query('DELETE FROM mica_schema_migrations WHERE id = ?', [CHILD_ROWS_MIGRATION]);
};

/**
 * MICA-330's 0012, executed rather than read: the current schema put back to the key it had
 * before (`account_mouth` over `mouth_of` itself, no `mouth_key`), a mouth in each status, the
 * real `micaschema apply`, and then what the new key allows and refuses. The unit suite pins the
 * statements as text and a stand-in's idea of the key; only MariaDB can say what a generated
 * column under a unique key actually refuses.
 */
const runMouthKeyMigration = async ({ connection, schemaFile, hasPlayers, server }) => {
  const variant = hasPlayers ? 'qb' : 'esx';
  const label = `${schemaFile} mouth key`;
  step(`${schemaFile} — MICA-330 ${MOUTH_KEY_MIGRATION}, on a ${variant} database`);

  const fresh = async (database) => {
    await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await connection.query(`CREATE DATABASE \`${database}\``);
    await connection.changeUser({ database });
    if (hasPlayers) await connection.query(PLAYERS_TABLE);
    await connection.query(fs.readFileSync(path.join(root, schemaFile), 'utf8'));
  };

  // Sorted: 0012 appends its column, where a fresh import has it in declaration order.
  await fresh(`mica_mouth_key_shape_${variant}`);
  const shape = {
    columns: (await wholeSchema(connection)).toSorted(),
    keys: await allIndexes(connection)
  };

  await fresh(`mica_mouth_key_${variant}`);
  await connection.query(
    `ALTER TABLE mica_blabber
       DROP KEY account_mouth_key,
       DROP COLUMN mouth_key,
       ADD UNIQUE KEY account_mouth (account_id, mouth_of)`
  );
  // 0015 restates the key 0012 makes (MICA-428): a database from before 0012 is from before 0015
  // too, so both are pending, or 0012 would leave its own expression and 0015 never run.
  await connection.query('DELETE FROM mica_schema_migrations WHERE id IN (?, ?)', [
    MOUTH_KEY_MIGRATION,
    HIDDEN_ROWS_MIGRATION
  ]);
  const mouthKeys = async () =>
    (await allIndexes(connection)).filter((key) => key.startsWith('mica_blabber.account_mouth'));
  check(
    `${label}: the regressed schema has no mouth_key, and the old key over mouth_of`,
    [await columnsNamed(connection, 'mouth_key'), await mouthKeys()],
    [[], ['mica_blabber.account_mouth (unique)']]
  );

  const A = hasPlayers ? 'CIT_A' : SWEEP_LIVE;
  const B = hasPlayers ? 'CIT_B' : SWEEP_GONE;
  const account = async (citizenid, handle) =>
    (
      await connection.query(
        "INSERT INTO mica_accounts (citizenid, app, handle) VALUES (?, 'blabber', ?)",
        [citizenid, handle]
      )
    )[0].insertId;
  const ada = await account(A, 'ada');
  const bob = await account(B, 'bob');
  const blab = async (accountId, citizenid, mouthOf = null, status = 'active') =>
    (
      await connection.query(
        'INSERT INTO mica_blabber (citizenid, account_id, body, mouth_of, status) VALUES (?, ?, ?, ?, ?)',
        [citizenid, accountId, mouthOf === null ? 'a post' : null, mouthOf, status]
      )
    )[0].insertId;
  // Three of Bob's Blabs, and one of Ada's mouths of each, in each status there is.
  const wedged = await blab(bob, B);
  const live = await blab(bob, B);
  const takenDown = await blab(bob, B);
  const deletedMouth = await blab(ada, A, wedged, 'deleted');
  await blab(ada, A, live, 'active');
  const moderatedMouth = await blab(ada, A, takenDown, 'moderated');
  const rows = async () =>
    (
      await connection.query(
        'SELECT id, account_id, mouth_of, status FROM mica_blabber ORDER BY id'
      )
    )[0].map((r) => `${r.id}:${r.account_id}:${r.mouth_of}:${r.status}`);
  const before = await rows();

  runningFramework(server, hasPlayers);
  const apply = await captured(() => server.runApply(0));
  check(
    `${label}: apply runs 0012 and then 0015, failing nothing`,
    [
      apply.lines.includes(`[mica] applied migration ${MOUTH_KEY_MIGRATION}`),
      apply.lines.includes(`[mica] applied migration ${HIDDEN_ROWS_MIGRATION}`),
      apply.lines.filter((line) => /fail/i.test(line))
    ],
    [true, true, []]
  );
  check(`${label}: and touches no row`, await rows(), before);
  check(
    `${label}: mouth_key is generated as declared, NULL on a deleted, expired or erased row`,
    String(
      await scalar(
        connection,
        `SELECT generation_expression FROM information_schema.COLUMNS
          WHERE table_schema = DATABASE() AND table_name = 'mica_blabber'
            AND column_name = 'mouth_key'`
      )
    )
      .replace(/\s+/g, '')
      .toLowerCase(),
    "casewhen`status`notin('deleted','expired','erased')then`mouth_of`elsenullend"
  );
  check(`${label}: account_mouth_key replaces account_mouth`, await mouthKeys(), [
    'mica_blabber.account_mouth_key (unique)'
  ]);
  check(
    `${label}: every column a fresh import has, type, nullability and collation`,
    (await wholeSchema(connection)).toSorted(),
    shape.columns
  );
  check(`${label}: and every key`, await allIndexes(connection), shape.keys);
  const plans = await server.SchemaMigrator.plan();
  check(
    `${label}: the planner finds nothing to add and no drift`,
    plans.flatMap((p) => [...p.additive, ...p.drift]),
    []
  );

  step(`${schemaFile} — what account_mouth_key allows and refuses`);
  const mouth = (accountId, citizenid, of) =>
    rejects(() =>
      connection.query(
        'INSERT INTO mica_blabber (citizenid, account_id, mouth_of) VALUES (?, ?, ?)',
        [citizenid, accountId, of]
      )
    );
  check(
    `${label}: a Blab whose mouth was deleted before the migration mouths again`,
    await mouth(ada, A, wedged),
    null
  );
  check(
    `${label}: a second live mouth of it is refused`,
    await mouth(ada, A, wedged),
    'ER_DUP_ENTRY'
  );
  check(
    `${label}: a mouth still live before the migration still holds its slot`,
    await mouth(ada, A, live),
    'ER_DUP_ENTRY'
  );
  check(
    `${label}: a moderated mouth holds its slot too`,
    await mouth(ada, A, takenDown),
    'ER_DUP_ENTRY'
  );
  check(
    `${label}: so reopening its report restores it without a collision`,
    await rejects(() =>
      connection.query("UPDATE mica_blabber SET status = 'active' WHERE id = ?", [moderatedMouth])
    ),
    null
  );
  check(`${label}: another account mouths the same Blab`, await mouth(bob, B, wedged), null);
  check(
    `${label}: and ordinary posts never collide`,
    [await rejects(() => blab(ada, A)), await rejects(() => blab(ada, A))],
    [null, null]
  );
  check(
    `${label}: a deleted mouth cannot come back into a slot a new mouth holds`,
    await rejects(() =>
      connection.query("UPDATE mica_blabber SET status = 'moderated' WHERE id = ?", [deletedMouth])
    ),
    'ER_DUP_ENTRY'
  );

  const settled = { schema: await wholeSchema(connection), rows: await rows() };
  await server.migrations.find((m) => m.id === MOUTH_KEY_MIGRATION).up();
  check(
    `${label}: running up() a second time changes nothing`,
    { schema: await wholeSchema(connection), rows: await rows() },
    settled
  );
  const second = await server.runPendingMigrations();
  check(`${label}: a second run applies nothing`, second.applied, []);
};

/**
 * MICA-428's 0015, executed rather than read: the current schema put back to what it was before
 * — every status ENUM without `erased` or `expired`, and Blabber's and Spark's generated keys
 * reading "not deleted" — rows in every status the old ENUMs knew, the real `micaschema apply`,
 * and then what the restated keys free. Only MariaDB can say an ENUM append keeps every row's
 * value, and what a generated column under a unique key refuses.
 */
const runHiddenRowsMigration = async ({ connection, schemaFile, hasPlayers, server }) => {
  const variant = hasPlayers ? 'qb' : 'esx';
  const label = `${schemaFile} hidden rows`;
  step(`${schemaFile} — MICA-428 ${HIDDEN_ROWS_MIGRATION}, on a ${variant} database`);

  const fresh = async (database) => {
    await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await connection.query(`CREATE DATABASE \`${database}\``);
    await connection.changeUser({ database });
    if (hasPlayers) await connection.query(PLAYERS_TABLE);
    await connection.query(fs.readFileSync(path.join(root, schemaFile), 'utf8'));
  };

  // Sorted: 0015 appends the two key columns, where a fresh import has them in declaration order.
  await fresh(`mica_hidden_rows_shape_${variant}`);
  const shape = {
    columns: (await wholeSchema(connection)).toSorted(),
    keys: await allIndexes(connection)
  };

  await fresh(`mica_hidden_rows_${variant}`);
  // 0016 (MICA-429) gave the child tables their status; they had none before 0015 either.
  await regressChildRows(connection);
  const [enums] = await connection.query(
    `SELECT table_name AS t, column_type AS type FROM information_schema.COLUMNS
      WHERE table_schema = DATABASE() AND column_name = 'status'
        AND table_name LIKE 'mica|_%' ESCAPE '|'`
  );
  for (const { t, type } of enums) {
    // The version ledger (MICA-430) came after 0015 and was declared with `erased`.
    if (t === 'mica_versions') continue;
    const old = [...String(type).matchAll(/'([^']*)'/g)]
      .map((m) => m[1])
      .filter((value) => value !== 'erased' && (value !== 'expired' || t === 'mica_invoices'));
    await connection.query(
      `ALTER TABLE \`${t}\` MODIFY COLUMN \`status\` ENUM(${old.map((v) => `'${v}'`).join(', ')}) NOT NULL DEFAULT 'active'`
    );
  }
  await connection.query(
    `ALTER TABLE mica_blabber DROP KEY account_mouth_key, DROP COLUMN mouth_key,
       ADD COLUMN mouth_key int(11) GENERATED ALWAYS AS
         (CASE WHEN status <> 'deleted' THEN mouth_of ELSE NULL END) VIRTUAL,
       ADD UNIQUE KEY account_mouth_key (account_id, mouth_key)`
  );
  await connection.query(
    `ALTER TABLE mica_spark DROP KEY live_citizen, DROP COLUMN live_citizen,
       ADD COLUMN live_citizen varchar(50) GENERATED ALWAYS AS
         (CASE WHEN status <> 'deleted' THEN citizenid ELSE NULL END) VIRTUAL,
       ADD UNIQUE KEY live_citizen (live_citizen)`
  );
  // The five keys over the plain owner or phone, as they were before MICA-428.
  for (const regress of [
    'ALTER TABLE mica_hodlr DROP KEY live_citizen, DROP COLUMN live_citizen, ' +
      'ADD UNIQUE KEY citizenid_unique (citizenid)',
    'ALTER TABLE mica_highscores DROP KEY live_citizen_app, DROP COLUMN live_citizen, ' +
      'ADD UNIQUE KEY citizenid_app (citizenid, app)',
    'ALTER TABLE mica_settings DROP KEY live_device_app_key, DROP COLUMN live_device, ' +
      'ADD UNIQUE KEY device_app_key (device_id, app, setting_key)',
    'ALTER TABLE mica_blocklist DROP KEY live_device_number, DROP COLUMN live_device, ' +
      'ADD UNIQUE KEY device_number_unique (device_id, number)',
    'ALTER TABLE mica_messages_participants DROP KEY conversation_live_device, ' +
      'DROP COLUMN live_device, ADD UNIQUE KEY conversation_device_unique (conversation_id, device_id)'
  ]) {
    await connection.query(regress);
  }
  await connection.query('DELETE FROM mica_schema_migrations WHERE id = ?', [
    HIDDEN_ROWS_MIGRATION
  ]);
  const enumOf = async (table) =>
    String(
      await scalar(
        connection,
        `SELECT column_type FROM information_schema.COLUMNS
          WHERE table_schema = DATABASE() AND table_name = ? AND column_name = 'status'`,
        [table]
      )
    );
  check(
    `${label}: the regressed schema has neither erased nor expired anywhere but invoices`,
    [await enumOf('mica_notes'), await enumOf('mica_messages'), await enumOf('mica_invoices')],
    [
      "enum('active','archived','deleted','moderated')",
      "enum('active','deleted','moderated')",
      "enum('active','paid','declined','expired','deleted')"
    ]
  );

  const A = hasPlayers ? 'CIT_A' : SWEEP_LIVE;
  for (const status of ['active', 'archived', 'deleted', 'moderated']) {
    await connection.query(
      "INSERT INTO mica_notes (citizenid, title, content, status) VALUES (?, ?, 'x', ?)",
      [A, status, status]
    );
  }
  const account = (
    await connection.query(
      "INSERT INTO mica_accounts (citizenid, app, handle) VALUES (?, 'spark', 'ada')",
      [A]
    )
  )[0].insertId;
  const profile = async () =>
    (
      await connection.query(
        'INSERT INTO mica_spark (citizenid, account_id, age) VALUES (?, ?, 30)',
        [A, account]
      )
    )[0].insertId;
  const first = await profile();
  const rows = async () =>
    (await connection.query('SELECT id, status, updated_at FROM mica_notes ORDER BY id'))[0].map(
      (r) => `${r.id}:${r.status}:${new Date(r.updated_at).toISOString()}`
    );
  const before = await rows();

  runningFramework(server, hasPlayers);
  const apply = await captured(() => server.runApply(0));
  check(
    `${label}: apply runs 0015, failing nothing`,
    [
      apply.lines.includes(`[mica] applied migration ${HIDDEN_ROWS_MIGRATION}`),
      apply.lines.filter((line) => /fail/i.test(line))
    ],
    [true, []]
  );
  check(`${label}: every row keeps its status and its updated_at`, await rows(), before);
  check(
    `${label}: every status ENUM gains erased, the retained tables expired, at the end`,
    [await enumOf('mica_notes'), await enumOf('mica_messages'), await enumOf('mica_invoices')],
    [
      "enum('active','archived','deleted','moderated','erased')",
      "enum('active','deleted','moderated','expired','erased')",
      "enum('active','paid','declined','expired','deleted','erased')"
    ]
  );
  check(
    `${label}: every column a fresh import has, type, nullability and collation`,
    (await wholeSchema(connection)).toSorted(),
    shape.columns
  );
  check(`${label}: and every key`, await allIndexes(connection), shape.keys);
  const plans = await server.SchemaMigrator.plan();
  check(
    `${label}: the planner finds nothing to add and no drift`,
    plans.flatMap((p) => [...p.additive, ...p.drift]),
    []
  );

  step(`${schemaFile} — what the restated keys free`);
  check(`${label}: a second live profile is still refused`, await rejects(profile), 'ER_DUP_ENTRY');
  await connection.query("UPDATE mica_spark SET status = 'erased' WHERE id = ?", [first]);
  check(
    `${label}: an erased profile frees its citizen's slot, as a deleted one does`,
    await rejects(profile),
    null
  );

  // Settings' own upsert (`put`), over a key 0015 rebuilt from the plain phone.
  const put = (value) =>
    connection.query(
      `INSERT INTO mica_settings (citizenid, device_id, app, setting_key, setting_value, status)
       VALUES (?, 'p1', 'clock', 'format', ?, 'active')
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), status = 'active'`,
      [A, value]
    );
  const settingRows = async () =>
    (
      await connection.query(
        "SELECT status, setting_value AS v FROM mica_settings WHERE device_id = 'p1' ORDER BY id"
      )
    )[0].map((r) => `${r.status}:${r.v}`);
  await put('"12h"');
  await connection.query("UPDATE mica_settings SET status = 'deleted' WHERE device_id = 'p1'");
  await put('"24h"');
  check(
    `${label}: a deleted setting still holds its key, and the upsert brings it back`,
    await settingRows(),
    ['active:"24h"']
  );
  await connection.query("UPDATE mica_settings SET status = 'erased' WHERE device_id = 'p1'");
  await put('"12h"');
  check(
    `${label}: an erased setting holds none: the upsert writes beside it, and never over it`,
    await settingRows(),
    ['erased:"24h"', 'active:"12h"']
  );

  // A thread's one membership per phone (MICA-428 review): an erased one, a dead character's
  // that the handover left naming them, no longer refuses the phone's next holder.
  const thread = (
    await connection.query(
      'INSERT INTO mica_messages_conversations (citizenid, is_group) VALUES (?, 1)',
      [A]
    )
  )[0].insertId;
  const join = (citizenid) => () =>
    connection.query(
      `INSERT INTO mica_messages_participants (conversation_id, citizenid, device_id, status)
       VALUES (?, ?, 'p1', 'active')`,
      [thread, citizenid]
    );
  check(`${label}: a phone joins a thread`, await rejects(join(A)), null);
  check(
    `${label}: and a second live membership on it is refused`,
    await rejects(join(A)),
    'ER_DUP_ENTRY'
  );
  await connection.query(
    "UPDATE mica_messages_participants SET status = 'moderated' WHERE conversation_id = ?",
    [thread]
  );
  check(
    `${label}: a taken-down membership still holds the phone's seat`,
    await rejects(join('CIT_B')),
    'ER_DUP_ENTRY'
  );
  await connection.query(
    "UPDATE mica_messages_participants SET status = 'erased', left_at = NOW() WHERE conversation_id = ?",
    [thread]
  );
  check(
    `${label}: an erased one frees it for the phone's next holder`,
    await rejects(join('CIT_B')),
    null
  );

  const settled = { schema: await wholeSchema(connection), rows: await rows() };
  await server.migrations.find((m) => m.id === HIDDEN_ROWS_MIGRATION).up();
  check(
    `${label}: running up() a second time changes nothing`,
    { schema: await wholeSchema(connection), rows: await rows() },
    settled
  );
  const second = await server.runPendingMigrations();
  check(`${label}: a second run applies nothing`, second.applied, []);
};

/**
 * MICA-429's 0016, executed rather than read: the child tables put back to what they were (no
 * status, keys over the plain columns), a row in each, the real `micaschema apply`, and then
 * what the live-only keys allow and refuse. Every row that existed is live, since a removal was
 * a delete until now.
 */
const runChildRowsMigration = async ({ connection, schemaFile, hasPlayers, server }) => {
  const variant = hasPlayers ? 'qb' : 'esx';
  const label = `${schemaFile} child rows`;
  step(`${schemaFile} — MICA-429 ${CHILD_ROWS_MIGRATION}, on a ${variant} database`);

  const fresh = async (database) => {
    await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await connection.query(`CREATE DATABASE \`${database}\``);
    await connection.changeUser({ database });
    if (hasPlayers) await connection.query(PLAYERS_TABLE);
    await connection.query(fs.readFileSync(path.join(root, schemaFile), 'utf8'));
  };
  await fresh(`mica_child_rows_shape_${variant}`);
  const shape = {
    columns: (await wholeSchema(connection)).toSorted(),
    keys: await allIndexes(connection)
  };

  await fresh(`mica_child_rows_${variant}`);
  await regressChildRows(connection);
  const A = hasPlayers ? 'CIT_A' : SWEEP_LIVE;
  await connection.query(
    "INSERT INTO mica_accounts (id, citizenid, app, handle) VALUES (1, ?, 'blabber', 'a'), (2, ?, 'blabber', 'b'), (3, ?, 'spark', 'c'), (4, ?, 'spark', 'd')",
    [A, A, A, A]
  );
  // A row in each of the nine tables 0016 gives a status (MICA-429 review), and the parents
  // they need. Ids fixed, so the re-run below can tell a kept row from a rewritten one.
  await connection.query(
    "INSERT INTO mica_blabber (id, citizenid, account_id, body) VALUES (20, ?, 1, 'hi')",
    [A]
  );
  await connection.query('INSERT INTO mica_messages_conversations (id, citizenid) VALUES (30, ?)', [
    A
  ]);
  await connection.query(
    "INSERT INTO mica_messages (id, citizenid, conversation_id, message) VALUES (31, ?, 30, 'hi')",
    [A]
  );
  await connection.query('INSERT INTO mica_media (id, citizenid) VALUES (40, ?)', [A]);
  await connection.query(
    // One live profile per citizen (`live_citizen`): the second is another player's.
    "INSERT INTO mica_spark (id, citizenid, account_id, age) VALUES (10, ?, 3, 30), (11, 'CIT_B', 4, 30)",
    [A]
  );
  for (const [sql, params] of [
    [
      'INSERT INTO mica_account_follows (id, follower_account_id, followee_account_id) VALUES (1, 1, 2)',
      []
    ],
    [
      'INSERT INTO mica_account_blocks (id, blocker_account_id, blocked_account_id) VALUES (1, 2, 1)',
      []
    ],
    [
      "INSERT INTO mica_account_reactions (id, account_id, target_table, target_id, emoji) VALUES (1, 1, 'mica_blabber', 20, 'x')",
      []
    ],
    ['INSERT INTO mica_blabber_ears (id, blab_id, account_id) VALUES (1, 20, 2)', []],
    [
      "INSERT INTO mica_messages_reactions (id, message_id, citizenid, emoji) VALUES (1, 31, ?, 'x')",
      [A]
    ],
    [
      'INSERT INTO mica_spark_photos (id, profile_id, citizenid, media_id, position) VALUES (1, 10, ?, 40, 0)',
      [A]
    ],
    [
      "INSERT INTO mica_spark_swipes (id, swiper_profile_id, target_profile_id, kind) VALUES (1, 10, 11, 'pass')",
      []
    ],
    ['INSERT INTO mica_spark_matches (id, profile_a, profile_b) VALUES (1, 10, 11)', []],
    ['INSERT INTO mica_hodlr_price_history (id, price) VALUES (1, 100)', []]
  ]) {
    await connection.query(sql, params);
  }
  const CHILD_TABLES = [
    'mica_account_follows',
    'mica_account_blocks',
    'mica_account_reactions',
    'mica_blabber_ears',
    'mica_messages_reactions',
    'mica_spark_photos',
    'mica_spark_swipes',
    'mica_spark_matches',
    'mica_hodlr_price_history'
  ];
  /** Each table's rows as `table: id status`, the evidence a rebuild would have to keep. */
  const childRows = async () => {
    const out = [];
    for (const table of CHILD_TABLES) {
      const [rows] = await connection.query(`SELECT id, status FROM ${table} ORDER BY id`);
      out.push(`${table}: ${rows.map((r) => `${r.id} ${r.status}`).join(', ')}`);
    }
    return out;
  };
  const statusOf = async (table) =>
    String(
      await scalar(
        connection,
        `SELECT column_type FROM information_schema.COLUMNS
          WHERE table_schema = DATABASE() AND table_name = ? AND column_name = 'status'`,
        [table]
      )
    );
  check(
    `${label}: the regressed child tables have no status`,
    [await statusOf('mica_account_follows'), await statusOf('mica_spark_swipes')],
    ['null', 'null']
  );

  runningFramework(server, hasPlayers);
  const apply = await captured(() => server.runApply(0));
  check(
    `${label}: apply runs 0016, failing nothing`,
    [
      apply.lines.includes(`[mica] applied migration ${CHILD_ROWS_MIGRATION}`),
      apply.lines.filter((line) => /fail/i.test(line))
    ],
    [true, []]
  );
  check(
    `${label}: every column a fresh import has, type, nullability and collation`,
    (await wholeSchema(connection)).toSorted(),
    shape.columns
  );
  check(`${label}: and every key`, await allIndexes(connection), shape.keys);
  const plans = await server.SchemaMigrator.plan();
  check(
    `${label}: the planner finds nothing to add and no drift`,
    plans.flatMap((p) => [...p.additive, ...p.drift]),
    []
  );
  check(
    `${label}: every row that was there, in all nine tables, is live`,
    await childRows(),
    CHILD_TABLES.map((table) => `${table}: 1 active`)
  );

  step(`${schemaFile} — what the live-only keys free`);
  const follow = () =>
    connection.query(
      'INSERT INTO mica_account_follows (follower_account_id, followee_account_id) VALUES (1, 2)'
    );
  /**
   * Before what the keys free moves anything: run again, `up()` reads and does nothing. Told
   * apart from a rebuild, which would leave the same shape and the same rows, by the DDL it
   * issues — none (MICA-429 review).
   */
  const before = { schema: await wholeSchema(connection), rows: await childRows() };
  const ddl = [];
  const query = connection.query.bind(connection);
  connection.query = (sql, ...rest) => {
    if (/^\s*(ALTER|CREATE|DROP)\b/i.test(String(sql))) ddl.push(String(sql));
    return query(sql, ...rest);
  };
  try {
    await server.migrations.find((m) => m.id === CHILD_ROWS_MIGRATION).up();
  } finally {
    connection.query = query;
  }
  check(
    `${label}: running up() a second time issues no DDL, and every row keeps its id and status`,
    [ddl, await wholeSchema(connection), await childRows()],
    [[], before.schema, before.rows]
  );

  check(`${label}: a second live follow is still refused`, await rejects(follow), 'ER_DUP_ENTRY');
  await connection.query("UPDATE mica_account_follows SET status = 'deleted'");
  check(
    `${label}: an unfollow keeps its row, and frees a follow again beside it`,
    await rejects(follow),
    null
  );
  const swipe = (kind) =>
    connection.query(
      `INSERT INTO mica_spark_swipes (swiper_profile_id, target_profile_id, kind) VALUES (10, 11, ?)
       ON DUPLICATE KEY UPDATE kind = IF(kind = 'like', 'like', VALUES(kind))`,
      [kind]
    );
  await swipe('like');
  check(
    `${label}: a swipe on a live pass lands on that row`,
    (await connection.query('SELECT kind, status FROM mica_spark_swipes ORDER BY id'))[0].map(
      (r) => `${r.kind} ${r.status}`
    ),
    ['like active']
  );
  await connection.query("UPDATE mica_spark_swipes SET status = 'expired'");
  await swipe('pass');
  check(
    `${label}: one on an expired pass is a new row beside it`,
    (await connection.query('SELECT kind, status FROM mica_spark_swipes ORDER BY id'))[0].map(
      (r) => `${r.kind} ${r.status}`
    ),
    ['like expired', 'pass active']
  );

  const second = await server.runPendingMigrations();
  check(`${label}: a second run applies nothing`, second.applied, []);
};

const AUDIT_CHANGED_MIGRATION = '0017_audit_records_a_change';

/**
 * MICA-430's 0017, executed: the audit ledger's `action` put back to the list before it, a row of
 * every action that list had, the real `micaschema apply`, and then a `changed` row. Run twice:
 * the second `up()` issues no DDL at all, and leaves every row as it was.
 */
const runAuditChangedMigration = async ({ connection, schemaFile, hasPlayers, server }) => {
  const variant = hasPlayers ? 'qb' : 'esx';
  const label = `${schemaFile} audit changed`;
  step(`${schemaFile} — MICA-430 ${AUDIT_CHANGED_MIGRATION}, on a ${variant} database`);

  const fresh = async (database) => {
    await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await connection.query(`CREATE DATABASE \`${database}\``);
    await connection.changeUser({ database });
    if (hasPlayers) await connection.query(PLAYERS_TABLE);
    await connection.query(fs.readFileSync(path.join(root, schemaFile), 'utf8'));
  };
  await fresh(`mica_audit_changed_shape_${variant}`);
  const shape = {
    columns: (await wholeSchema(connection)).toSorted(),
    keys: await allIndexes(connection)
  };

  await fresh(`mica_audit_changed_${variant}`);
  const OLD = [
    'archived',
    'unarchived',
    'deleted',
    'left',
    'removed',
    'moderated',
    'unmoderated',
    'viewed'
  ];
  await connection.query(
    `ALTER TABLE mica_audit_logs MODIFY COLUMN action ENUM(${OLD.map((a) => `'${a}'`).join(', ')}) NOT NULL`
  );
  await connection.query('DELETE FROM mica_schema_migrations WHERE id = ?', [
    AUDIT_CHANGED_MIGRATION
  ]);
  for (const action of OLD) {
    await connection.query(
      "INSERT INTO mica_audit_logs (citizenid, action, service, method, target_id) VALUES ('CIT_A', ?, 'test', 'm', 1)",
      [action]
    );
  }
  const rows = async () =>
    (await connection.query('SELECT id, action FROM mica_audit_logs ORDER BY id'))[0].map(
      (r) => `${r.id} ${r.action}`
    );
  const before = await rows();
  check(
    `${label}: the regressed ledger refuses changed`,
    await rejects(() =>
      connection.query(
        "INSERT INTO mica_audit_logs (citizenid, action, service, method, target_id) VALUES ('CIT_A', 'changed', 'test', 'm', 1)"
      )
    ),
    'WARN_DATA_TRUNCATED'
  );

  runningFramework(server, hasPlayers);
  const apply = await captured(() => server.runApply(0));
  check(
    `${label}: apply runs 0017, failing nothing`,
    [
      apply.lines.includes(`[mica] applied migration ${AUDIT_CHANGED_MIGRATION}`),
      apply.lines.filter((line) => /fail/i.test(line))
    ],
    [true, []]
  );
  check(`${label}: every row keeps its action`, await rows(), before);
  check(
    `${label}: every column a fresh import has, and every key`,
    [(await wholeSchema(connection)).toSorted(), await allIndexes(connection)],
    [shape.columns, shape.keys]
  );
  check(
    `${label}: and changed now writes`,
    await rejects(() =>
      connection.query(
        "INSERT INTO mica_audit_logs (citizenid, action, service, method, target_id) VALUES ('CIT_A', 'changed', 'test', 'm', 1)"
      )
    ),
    null
  );

  const settled = { schema: await wholeSchema(connection), rows: await rows() };
  const ddl = [];
  const query = connection.query.bind(connection);
  connection.query = (sql, ...rest) => {
    if (/^\s*(ALTER|CREATE|DROP)\b/i.test(String(sql))) ddl.push(String(sql));
    return query(sql, ...rest);
  };
  try {
    await server.migrations.find((m) => m.id === AUDIT_CHANGED_MIGRATION).up();
  } finally {
    connection.query = query;
  }
  check(
    `${label}: running up() a second time issues no DDL, and changes nothing`,
    [ddl, await wholeSchema(connection), await rows()],
    [[], settled.schema, settled.rows]
  );
  const second = await server.runPendingMigrations();
  check(`${label}: a second run applies nothing`, second.applied, []);
};

/**
 * The write a server makes between deploying new code and `micaschema apply` (review of
 * MICA-428–430, found replaying 0013–0016 on a copy of a live database). A pre-0015
 * `mica_notifications` has no `expired` in its ENUM; under `sql_mode=''` MariaDB takes the old
 * code's write anyway and stores `''`, and the row's status is gone. The new code asks
 * `statusWritesMayRun` first: the prune and the purge write nothing and say once that the
 * database needs `micaschema apply`; after it runs, the prune does its work.
 *
 * Only the old code's write needs `sql_mode=''` — that is the scenario, not the setting
 * (MICA-488). The moment the new code takes over, the session goes back to the strict mode the
 * harness gave it, so the prune below is the statement a real server runs: the one that shipped
 * with an ISO string bound to a `timestamp` errors here instead of warning.
 */
const runHeldBeforeApply = async ({ connection, schemaFile, hasPlayers, server }) => {
  const variant = hasPlayers ? 'qb' : 'esx';
  const label = `${schemaFile} held before apply`;
  step(`${schemaFile} — sweeps held until micaschema apply, on a ${variant} database`);

  await connection.query(`DROP DATABASE IF EXISTS \`mica_held_${variant}\``);
  await connection.query(`CREATE DATABASE \`mica_held_${variant}\``);
  await connection.changeUser({ database: `mica_held_${variant}` });
  if (hasPlayers) await connection.query(PLAYERS_TABLE);
  await connection.query(fs.readFileSync(path.join(root, schemaFile), 'utf8'));
  const A = hasPlayers ? 'CIT_A' : SWEEP_LIVE;
  const [[{ mode: savedSqlMode }]] = await connection.query('SELECT @@SESSION.sql_mode AS mode');
  await connection.query("SET SESSION sql_mode = ''");
  try {
    // Before 0015: no `expired` and no `erased` on the notifications ENUM, and 0015 pending.
    await connection.query(
      "ALTER TABLE mica_notifications MODIFY COLUMN status ENUM('active', 'deleted', 'moderated') NOT NULL DEFAULT 'active'"
    );
    await connection.query('DELETE FROM mica_schema_migrations WHERE id = ?', [
      HIDDEN_ROWS_MIGRATION
    ]);
    const old = 'NOW() - INTERVAL 90 DAY';
    await connection.query(
      `INSERT INTO mica_notifications (id, citizenid, app, kind, title, body, created_at)
       VALUES (1, ?, 'mail', 'info', 't', 'b', ${old}), (2, ?, 'mail', 'info', 't', 'b', ${old})`,
      [A, A]
    );
    await connection.query("INSERT INTO mica_notes (id, citizenid, title) VALUES (1, ?, 'kept')", [
      A
    ]);
    const statusOf = async (table, id) =>
      String(
        (await connection.query(`SELECT status FROM ${table} WHERE id = ?`, [id]))[0][0].status
      );

    // What the old code did: the same statement, unguarded.
    await connection.query(
      "UPDATE mica_notifications SET status = 'expired', updated_at = updated_at WHERE id = 2"
    );
    check(
      `${label}: the old code's write under sql_mode '' blanks the status`,
      await statusOf('mica_notifications', 2),
      ''
    );

    // The demo above is the only part that needs the lax mode. Everything the new code does
    // from here runs under the harness's strict session (MICA-488), so the prune below is the
    // statement a real server runs — and would error here if it ever bound a string to a
    // timestamp again.
    await connection.query('SET SESSION sql_mode = ?', [savedSqlMode]);

    server.resetStatusWrites();
    runningFramework(server, hasPlayers);
    const pruned = await captured(() => server.getNotificationsRepository().pruneStale(30));
    check(
      `${label}: the new prune writes nothing, and says micaschema apply is needed`,
      [
        pruned.result,
        await statusOf('mica_notifications', 1),
        pruned.lines.some(
          (l) =>
            l.includes('the notification prune is held') && l.includes("Run 'micaschema apply'")
        )
      ],
      [0, 'active', true]
    );
    const purged = await captured(() => server.purgeOwnedRows(A));
    check(
      `${label}: nor does a purge, held whole as one failure`,
      [
        purged.result.erased,
        purged.result.failures.map((f) => f.table),
        await statusOf('mica_notes', 1)
      ],
      [0, ['*'], 'active']
    );

    const apply = await captured(() => server.runApply(0));
    check(
      `${label}: micaschema apply runs 0015`,
      apply.lines.includes(`[mica] applied migration ${HIDDEN_ROWS_MIGRATION}`),
      true
    );
    check(
      `${label}: after which the prune runs, and writes expired`,
      [
        await server.getNotificationsRepository().pruneStale(30),
        await statusOf('mica_notifications', 1)
      ],
      [1, 'expired']
    );
  } finally {
    await connection.query('SET SESSION sql_mode = ?', [savedSqlMode]);
    server.resetStatusWrites();
  }
};

const WIDEN_MIGRATION = '0004_citizenid_widens_on_esx';

/**
 * Every column that held a citizenid before 0004, retyped here on purpose and not imported
 * from the migration: a list read from the code under test agrees with it by construction.
 * The migration freezes the same 32; a column dropped from one list and not the other fails
 * the "was 50 before" or the "is 60 after" check below.
 */
const WIDEN_COLUMNS = [
  ...[
    'audit_logs',
    'accounts',
    'battery',
    'blabber_dms',
    'blocklist',
    'contacts',
    'messages_conversations',
    'messages_participants',
    'highscores',
    'hodlr',
    'import_ledger',
    'invoices',
    'lockscreen',
    'mail',
    'media',
    'blabber',
    'blabber_attachments',
    'marketplace',
    'marketplace_attachments',
    'messages',
    'messages_attachments',
    'messages_reactions',
    'notes',
    'notifications',
    'phone_call_log',
    'phone_numbers',
    'phones',
    'places',
    'reports',
    'settings'
  ].map((name) => [`mica_${name}`, 'citizenid']),
  ['mica_invoices', 'payee'],
  ['mica_reports', 'target_author']
];

/** A 54-character es_extended multicharacter identifier: `char1:license:` plus 40 hex. */
const LONG_IDENTIFIER = `char1:license:${'a1b2c3d4e5'.repeat(4)}`;

/**
 * The schema as it stood *before* 0004, frozen under `scripts/fixtures/pre-0004/`.
 *
 * Frozen and not `git show <sha>:mica.sql` at test time: this repo's history has been purged
 * and recreated once already, and a sha that stops resolving (or a shallow CI clone) would
 * turn this scenario into an error nobody trusts, or worse a skip. A frozen file cannot rot
 * silently — it only ever means "the world 0004 was written for", which is the point. The
 * live `mica.sql` cannot serve: it ships already widened and seeds 0004 as applied.
 */
const preWidenSchema = (schemaFile) =>
  fs.readFileSync(path.join(root, 'scripts', 'fixtures', 'pre-0004', schemaFile), 'utf8');

/**
 * Keyed by the frozen name, so a signature from before 0008 and one from after it compare: a
 * table 0008 renamed (MICA-344) is read under its new name once the old one is gone.
 */
const signatureOf = async (connection, columns) => {
  const out = {};
  for (const [table, column] of columns) {
    const read = async (name) =>
      (
        await connection.query(
          `SELECT column_type AS type, is_nullable AS nullable, collation_name AS collation
             FROM information_schema.COLUMNS
            WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`,
          [name, column]
        )
      )[0][0];
    out[`${table}.${column}`] = (await read(table)) ?? (await read(renamedTable(table))) ?? null;
  }
  return out;
};

/** Every column of every micaOS table — what "ends identical" means for the resume check. */
const wholeSchema = async (connection) => {
  const [rows] = await connection.query(
    `SELECT table_name AS t, column_name AS c, column_type AS type, is_nullable AS n,
            collation_name AS coll
       FROM information_schema.COLUMNS
      WHERE table_schema = DATABASE() AND table_name LIKE 'mica|_%' ESCAPE '|'
      ORDER BY table_name, ordinal_position`
  );
  return rows.map((r) => `${r.t}.${r.c} ${r.type} ${r.n} ${r.coll}`);
};

const ownerForeignKeys = async (connection) =>
  Number(
    await scalar(
      connection,
      `SELECT COUNT(*) FROM information_schema.REFERENTIAL_CONSTRAINTS
        WHERE constraint_schema = DATABASE() AND referenced_table_name = 'players'
          AND table_name LIKE 'mica|_%' ESCAPE '|'`
    )
  );

/** Which framework the bundle believes is running: true = qb, false = ESX/standalone, null = unknown. */
const runningFramework = (server, ownerTable) => server.setOwnerTableResolver(() => ownerTable);

const freshPreWidenDatabase = async ({ connection, schemaFile, hasPlayers, name, extra = '' }) => {
  const database = `mica_widen_${name}`;
  await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
  await connection.query(`CREATE DATABASE \`${database}\``);
  await connection.changeUser({ database });
  if (hasPlayers) await connection.query(PLAYERS_TABLE);
  if (extra) await connection.query(extra);
  await connection.query(preWidenSchema(schemaFile));
};

/**
 * 0004, executed rather than read — and *run*, which the rest of this harness never does for
 * it: every other scenario imports the current schema, which seeds 0004 as already applied.
 * This one imports the frozen pre-0004 schema, whose ledger does not know 0004, and hands the
 * real runner the work.
 */
const runWidenMigration = async ({ connection, schemaFile, hasPlayers, server }) => {
  const variant = hasPlayers ? 'qb' : 'esx';
  const label = `${schemaFile} widen`;
  step(`${schemaFile} — MICA-289 ${WIDEN_MIGRATION}, on a ${variant} database`);

  await freshPreWidenDatabase({ connection, schemaFile, hasPlayers, name: variant });

  check(`${label}: ${WIDEN_COLUMNS.length} columns are under test`, WIDEN_COLUMNS.length, 32);
  const before = await signatureOf(connection, WIDEN_COLUMNS);
  check(
    `${label}: every column starts as varchar(50)`,
    Object.values(before).every((c) => c && c.type === 'varchar(50)'),
    true
  );
  check(
    `${label}: the fixture's ledger does not know 0004`,
    await scalar(connection, 'SELECT COUNT(*) FROM mica_schema_migrations WHERE id = ?', [
      WIDEN_MIGRATION
    ]),
    0
  );
  check(
    `${label}: the runner does know 0004`,
    server.migrations.some((m) => m.id === WIDEN_MIGRATION),
    true
  );
  const keysBefore = await ownerForeignKeys(connection);
  check(`${label}: foreign keys onto players before`, keysBefore > 0, hasPlayers);

  if (!hasPlayers) {
    // The bug, reproduced: the identifier that motivated the migration is refused today.
    const code = await rejects(() =>
      connection.query('INSERT INTO mica_battery (citizenid, level) VALUES (?, 1)', [
        LONG_IDENTIFIER
      ])
    );
    check(
      `${label}: a ${LONG_IDENTIFIER.length}-char identifier is refused before (ER 1406)`,
      code,
      'ER_DATA_TOO_LONG'
    );
  }

  runningFramework(server, hasPlayers);
  const run = await server.runPendingMigrations();
  check(`${label}: 0004 applied`, run.applied.includes(WIDEN_MIGRATION), true);
  check(`${label}: and failed nothing`, run.failed, null);
  check(`${label}: and left nothing pending`, run.remaining, []);

  const after = await signatureOf(connection, WIDEN_COLUMNS);
  const keysAfter = await ownerForeignKeys(connection);
  // `micaschema apply` runs the additive pass after the migrations, and so does this: the
  // fixture is frozen before 0004, so any key or column a later ticket declared (MICA-167's
  // created_at keys, say) is still to add here, and that is the additive pass's job, not
  // drift. What must be empty afterwards is everything -- a width the migration missed
  // shows up as drift, which the additive pass never touches.
  const additive = await server.SchemaMigrator.apply();
  check(`${label}: the additive pass fails nothing`, additive.failed, null);
  const plans = await server.SchemaMigrator.plan();
  const drift = plans.flatMap((p) => [...p.additive, ...p.drift]);

  if (hasPlayers) {
    check(`${label}: every column is still varchar(50)`, after, before);
    // 0006 runs in the same apply, after 0004 (MICA-300).
    check(`${label}: and 0006 after it dropped every key onto players`, keysAfter, 0);
  } else {
    const expected = Object.fromEntries(
      Object.entries(before).map(([key, c]) => [key, { ...c, type: 'varchar(60)' }])
    );
    check(
      `${label}: every column is varchar(60), nullability and collation unchanged`,
      after,
      expected
    );
    await connection.query('INSERT INTO mica_battery (citizenid, level) VALUES (?, 1)', [
      LONG_IDENTIFIER
    ]);
    check(
      `${label}: the ${LONG_IDENTIFIER.length}-char identifier now fits`,
      await scalar(connection, 'SELECT citizenid FROM mica_battery WHERE citizenid = ?', [
        LONG_IDENTIFIER
      ]),
      LONG_IDENTIFIER
    );
    await connection.query('DELETE FROM mica_battery WHERE citizenid = ?', [LONG_IDENTIFIER]);
  }
  check(`${label}: the planner finds nothing to add and no drift`, drift, []);

  const second = await server.runPendingMigrations();
  check(`${label}: a second run applies nothing`, second.applied, []);
  check(`${label}: and reports no failure`, second.failed, null);
  check(
    `${label}: and the schema did not move`,
    await signatureOf(connection, WIDEN_COLUMNS),
    after
  );

  return { schema: await wholeSchema(connection), ledger: after };
};

const RINGTONE_MIGRATION = '0005_contact_ringtone_holds_owner_sounds';

/**
 * MICA-256: `mica_contacts.ringtone` from the five-value enum to `varchar(54)`, run for real
 * on a database that holds every built-in value and a NULL. The pre-0004 fixture carries the
 * enum and a ledger that knows neither 0004 nor 0005, so both run, in order, as they would on
 * a server that skipped an update.
 */
const runRingtoneMigration = async ({ connection, schemaFile, hasPlayers, server }) => {
  const variant = hasPlayers ? 'qb' : 'esx';
  const label = `${schemaFile} ringtone`;
  step(`${schemaFile} — MICA-256 ${RINGTONE_MIGRATION}, on a ${variant} database`);

  await freshPreWidenDatabase({ connection, schemaFile, hasPlayers, name: `ringtone_${variant}` });
  if (hasPlayers) {
    await connection.query('INSERT INTO players (citizenid, charinfo) VALUES (?, ?)', [
      'CIT_RING',
      JSON.stringify({ firstname: 'Ring', lastname: 'Test' })
    ]);
  }
  const kept = ['classic', 'chime', 'beacon', 'pulse', 'ascent', null];
  for (const [i, ringtone] of kept.entries()) {
    await connection.query(
      'INSERT INTO mica_contacts (citizenid, firstname, phone, ringtone) VALUES (?, ?, ?, ?)',
      ['CIT_RING', `c${i}`, `555-01${i}`, ringtone]
    );
  }
  const typeOf = async () =>
    await scalar(
      connection,
      `SELECT column_type FROM information_schema.COLUMNS
        WHERE table_schema = DATABASE() AND table_name = 'mica_contacts'
          AND column_name = 'ringtone'`
    );
  check(`${label}: starts as the enum`, String(await typeOf()).startsWith('enum('), true);
  const refused = await rejects(() =>
    connection.query(
      "INSERT INTO mica_contacts (citizenid, firstname, phone, ringtone) VALUES ('CIT_RING', 'o', '555-0199', 'owner:Bell')"
    )
  );
  check(`${label}: an owner id is refused before`, refused !== null, true);

  runningFramework(server, hasPlayers);
  const run = await server.runPendingMigrations();
  check(`${label}: 0005 applied`, run.applied.includes(RINGTONE_MIGRATION), true);
  check(`${label}: and failed nothing`, run.failed, null);
  check(`${label}: and left nothing pending`, run.remaining, []);

  check(`${label}: is varchar(54) after`, await typeOf(), 'varchar(54)');
  const [rows] = await connection.query(
    "SELECT ringtone FROM mica_contacts WHERE citizenid = 'CIT_RING' ORDER BY id"
  );
  check(
    `${label}: every stored value and the NULL survive`,
    rows.map((r) => r.ringtone),
    kept
  );
  const longest = `owner:${'a'.repeat(48)}`;
  await connection.query(
    'INSERT INTO mica_contacts (citizenid, firstname, phone, ringtone) VALUES (?, ?, ?, ?)',
    ['CIT_RING', 'o', '555-0199', longest]
  );
  check(
    `${label}: the longest owner id fits`,
    await scalar(connection, 'SELECT ringtone FROM mica_contacts WHERE phone = ?', ['555-0199']),
    longest
  );

  const second = await server.runPendingMigrations();
  check(`${label}: a second run applies nothing`, second.applied, []);
  check(`${label}: and the column did not move`, await typeOf(), 'varchar(54)');
};

const SEALED_MIGRATION = '0007_sealed_bodies_widen_their_columns';

/**
 * MICA-165: `mica_blabber_dms.body` and `mica_reports.target_preview` widen to hold their sealed
 * form, run for real on the frozen pre-0004 schema, where they are still `varchar(500)` and
 * `varchar(300)` and the ledger knows no migration from 0004 on. Every stored value, a NULL
 * preview included, has to survive; the longest sealed value has to fit afterwards.
 */
/** `<charset>/<collation>` of one column, as information_schema reports it. */
const collationOf = async (connection, table, column) => {
  const [rows] = await connection.query(
    `SELECT CHARACTER_SET_NAME AS cs, COLLATION_NAME AS co FROM information_schema.COLUMNS
      WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`,
    [table, column]
  );
  return rows[0] ? `${rows[0].cs}/${rows[0].co}` : null;
};

/**
 * MICA-165: 0007 widens **in place or not at all**. A `mica_reports` an owner moved to MyISAM
 * cannot be altered without a lock, so `ALGORITHM=INPLACE, LOCK=NONE` has to refuse it loudly
 * rather than copy the table under one. The body before it still widens in place, and the
 * preview is left exactly as it was.
 *
 * Not a narrow single-byte column, which was the first idea: MariaDB 11 widens a `latin1`
 * `varchar(60)` past a one-byte length prefix in place (a rebuild without a copy), so that
 * fixture could not fail and proved nothing.
 */
const runSealedWidthRefusesCopy = async ({ connection, schemaFile, hasPlayers, server }) => {
  const variant = hasPlayers ? 'qb' : 'esx';
  const label = `${schemaFile} sealed widths, no copy`;
  step(`${schemaFile} — MICA-165 ${SEALED_MIGRATION} refuses a copy, on a ${variant} database`);

  await freshPreWidenDatabase({ connection, schemaFile, hasPlayers, name: `nocopy_${variant}` });
  // MyISAM takes no foreign key, so any the fixture's reports table has go first.
  const [keys] = await connection.query(
    `SELECT CONSTRAINT_NAME AS name FROM information_schema.TABLE_CONSTRAINTS
      WHERE table_schema = DATABASE() AND table_name = 'mica_reports'
        AND constraint_type = 'FOREIGN KEY'`
  );
  for (const { name } of keys) {
    await connection.query(`ALTER TABLE mica_reports DROP FOREIGN KEY \`${name}\``);
  }
  await connection.query('ALTER TABLE mica_reports ENGINE = MyISAM');
  const typeOf = async (table, column) =>
    await scalar(
      connection,
      `SELECT column_type FROM information_schema.COLUMNS
        WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`,
      [table, column]
    );

  runningFramework(server, hasPlayers);
  const run = await server.runPendingMigrations();
  check(`${label}: 0007 is the migration that failed`, run.failed?.id, SEALED_MIGRATION);
  check(
    `${label}: and it says the widening could not be done in place`,
    /ALGORITHM|INPLACE|LOCK/i.test(String(run.failed?.error)),
    true
  );
  check(`${label}: and is not recorded as applied`, run.applied.includes(SEALED_MIGRATION), false);
  check(
    `${label}: the body before it widened in place`,
    await typeOf('mica_blabber_dms', 'body'),
    'varchar(2726)'
  );
  check(
    `${label}: the preview was not copied or changed`,
    [
      await typeOf('mica_reports', 'target_preview'),
      await scalar(
        connection,
        `SELECT ENGINE FROM information_schema.TABLES
          WHERE table_schema = DATABASE() AND table_name = 'mica_reports'`
      )
    ],
    ['varchar(300)', 'MyISAM']
  );
};

const runSealedWidthMigration = async ({ connection, schemaFile, hasPlayers, server }) => {
  const variant = hasPlayers ? 'qb' : 'esx';
  const label = `${schemaFile} sealed widths`;
  step(`${schemaFile} — MICA-165 ${SEALED_MIGRATION}, on a ${variant} database`);

  await freshPreWidenDatabase({ connection, schemaFile, hasPlayers, name: `sealed_${variant}` });
  if (hasPlayers) {
    await connection.query('INSERT INTO players (citizenid, charinfo) VALUES (?, ?)', [
      'CIT_SEAL',
      JSON.stringify({ firstname: 'Seal', lastname: 'Test' })
    ]);
  }
  for (const handle of ['ada', 'bo']) {
    await connection.query(
      "INSERT INTO mica_accounts (citizenid, app, handle) VALUES ('CIT_SEAL', 'blabber', ?)",
      [handle]
    );
  }
  const longest = 'd'.repeat(500);
  await connection.query(
    'INSERT INTO mica_blabber_dms (citizenid, from_account, to_account, body) VALUES (?, 1, 2, ?)',
    ['CIT_SEAL', longest]
  );
  const previews = ['p'.repeat(300), null];
  for (const preview of previews) {
    await connection.query(
      `INSERT INTO mica_reports (citizenid, target_table, target_id, target_preview)
       VALUES ('CIT_SEAL', 'mica_blabber_dms', 1, ?)`,
      [preview]
    );
  }
  const typeOf = async (table, column) =>
    await scalar(
      connection,
      `SELECT column_type FROM information_schema.COLUMNS
        WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`,
      [table, column]
    );
  // A body collation that is not the table's default: the widening has to keep it.
  await connection.query(
    `ALTER TABLE mica_blabber_dms MODIFY COLUMN body varchar(500)
       CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL`
  );
  check(
    `${label}: starts at varchar(500) and varchar(300)`,
    [await typeOf('mica_blabber_dms', 'body'), await typeOf('mica_reports', 'target_preview')],
    ['varchar(500)', 'varchar(300)']
  );

  runningFramework(server, hasPlayers);
  const run = await server.runPendingMigrations();
  check(`${label}: 0007 applied`, run.applied.includes(SEALED_MIGRATION), true);
  check(`${label}: and failed nothing`, run.failed, null);
  check(
    `${label}: both are as wide as their sealed form after`,
    [await typeOf('mica_blabber_dms', 'body'), await typeOf('mica_reports', 'target_preview')],
    ['varchar(2726)', 'varchar(1662)']
  );
  check(
    `${label}: each keeps its own character set and collation`,
    [
      await collationOf(connection, 'mica_blabber_dms', 'body'),
      await collationOf(connection, 'mica_reports', 'target_preview')
    ],
    ['utf8mb4/utf8mb4_general_ci', 'utf8mb4/utf8mb4_unicode_ci']
  );
  check(
    `${label}: the body keeps NOT NULL and the preview its NULL`,
    [
      await scalar(
        connection,
        `SELECT is_nullable FROM information_schema.COLUMNS
          WHERE table_schema = DATABASE() AND table_name = 'mica_blabber_dms'
            AND column_name = 'body'`
      ),
      await scalar(
        connection,
        `SELECT is_nullable FROM information_schema.COLUMNS
          WHERE table_schema = DATABASE() AND table_name = 'mica_reports'
            AND column_name = 'target_preview'`
      )
    ],
    ['NO', 'YES']
  );
  check(
    `${label}: every stored body survives`,
    await scalar(connection, 'SELECT body FROM mica_blabber_dms WHERE id = 1'),
    longest
  );
  const [rows] = await connection.query('SELECT target_preview FROM mica_reports ORDER BY id');
  check(
    `${label}: every stored preview and the NULL survive`,
    rows.map((r) => r.target_preview),
    previews
  );
  const sealedBody = `$mc1$${'k'.repeat(16)}$${'A'.repeat(2726 - 22)}`;
  await connection.query(
    'INSERT INTO mica_blabber_dms (citizenid, from_account, to_account, body) VALUES (?, 2, 1, ?)',
    ['CIT_SEAL', sealedBody]
  );
  check(
    `${label}: the longest sealed body fits, uncut`,
    await scalar(connection, 'SELECT LENGTH(body) FROM mica_blabber_dms WHERE id = 2'),
    2726
  );

  const second = await server.runPendingMigrations();
  check(`${label}: a second run applies nothing`, second.applied, []);
  check(
    `${label}: and the columns did not move`,
    [await typeOf('mica_blabber_dms', 'body'), await typeOf('mica_reports', 'target_preview')],
    ['varchar(2726)', 'varchar(1662)']
  );
};

/**
 * A crash part-way through the list. `up()` is not one transaction — each `ALTER` commits — so
 * a server that died after some columns leaves exactly this: some 60, the rest 50, and a ledger
 * that does not yet name 0004. Reproduced by widening a spread of columns by hand (first, a
 * middle one, the second column of a table, the last) and running the real runner.
 */
const runWidenResume = async ({ connection, server, complete }) => {
  const label = 'mica.esx.sql widen resume';
  step('mica.esx.sql — MICA-289 0004 resumes after a crash part-way through its list');

  await freshPreWidenDatabase({
    connection,
    schemaFile: 'mica.esx.sql',
    hasPlayers: false,
    name: 'resume'
  });
  const done = [0, 1, 2, 11, 12, 15, 30, 31].map((i) => WIDEN_COLUMNS[i]);
  for (const [table, column] of done) {
    const [[row]] = await connection.query(
      `SELECT is_nullable AS n FROM information_schema.COLUMNS
        WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`,
      [table, column]
    );
    await connection.query(
      `ALTER TABLE \`${table}\` MODIFY \`${column}\` varchar(60) ${
        row.n === 'YES' ? 'DEFAULT NULL' : 'NOT NULL'
      }`
    );
  }
  const half = await signatureOf(connection, WIDEN_COLUMNS);
  const widthsHalf = Object.values(half).map((c) => c.type);
  check(
    `${label}: the crash left ${done.length} columns at 60 and the rest at 50`,
    [
      widthsHalf.filter((t) => t === 'varchar(60)').length,
      widthsHalf.filter((t) => t === 'varchar(50)').length
    ],
    [done.length, WIDEN_COLUMNS.length - done.length]
  );

  runningFramework(server, false);
  const run = await server.runPendingMigrations();
  check(
    `${label}: the run completes`,
    [run.applied.includes(WIDEN_MIGRATION), run.failed],
    [true, null]
  );
  // The uninterrupted run it is compared with also ran the additive pass, as `micaschema apply`
  // does after the migrations: a column declared after the frozen fixture (MICA-264's
  // `mica_phones.kind`) is the additive pass's to add, so without it this would differ by that.
  const additive = await server.SchemaMigrator.apply();
  check(`${label}: the additive pass fails nothing`, additive.failed, null);
  check(
    `${label}: and ends identical to an uninterrupted run`,
    await wholeSchema(connection),
    complete.schema
  );
  const second = await server.runPendingMigrations();
  check(`${label}: a second run applies nothing`, second.applied, []);
};

/**
 * qb with its foreign keys gone. A qb server is recognised by its `players` table, not by the
 * keys micaOS put on it: an owner who dropped them (a restore, a hand-run cleanup) is still on
 * a 50-wide `players.citizenid`, and widening there would let an identifier in that the framework
 * cannot hold. Built from the pre-0004 qb schema with every key onto `players` dropped.
 */
const runWidenQbWithoutKeys = async ({ connection, server }) => {
  const label = 'mica.sql widen (qb, no foreign keys)';
  step('mica.sql — MICA-289 0004 on a qb database whose foreign keys were dropped');

  await freshPreWidenDatabase({
    connection,
    schemaFile: 'mica.sql',
    hasPlayers: true,
    name: 'qb_nofk'
  });
  const [keys] = await connection.query(
    `SELECT table_name AS t, constraint_name AS c FROM information_schema.REFERENTIAL_CONSTRAINTS
      WHERE constraint_schema = DATABASE() AND referenced_table_name = 'players'
        AND table_name LIKE 'mica|_%' ESCAPE '|'`
  );
  for (const { t, c } of keys) {
    await connection.query(`ALTER TABLE \`${t}\` DROP FOREIGN KEY \`${c}\``);
  }
  check(`${label}: the fixture really had keys to drop`, keys.length > 0, true);
  check(`${label}: and none is left`, await ownerForeignKeys(connection), 0);
  check(
    `${label}: the players table is still there`,
    await scalar(
      connection,
      "SELECT COUNT(*) FROM information_schema.TABLES WHERE table_schema = DATABASE() AND table_name = 'players'"
    ),
    1
  );
  const before = await signatureOf(connection, WIDEN_COLUMNS);

  runningFramework(server, true);
  const run = await server.runPendingMigrations();
  check(
    `${label}: 0004 applied and nothing failed`,
    [run.applied.includes(WIDEN_MIGRATION), run.failed],
    [true, null]
  );
  check(
    `${label}: every column is still varchar(50)`,
    await signatureOf(connection, WIDEN_COLUMNS),
    before
  );

  // As above: the additive pass follows the migrations in `micaschema apply`.
  const additive = await server.SchemaMigrator.apply();
  check(`${label}: the additive pass fails nothing`, additive.failed, null);
  const plans = await server.SchemaMigrator.plan();
  check(
    `${label}: the planner finds nothing to add and no drift`,
    plans.flatMap((p) => [...p.additive, ...p.drift]),
    []
  );
  const second = await server.runPendingMigrations();
  check(`${label}: a second run applies nothing`, second.applied, []);
};

/**
 * The framework is not known yet — `micaschema apply` before es_extended has answered. 0004
 * must refuse and stay pending rather than guess a width, then finish once it is known.
 */
const runWidenUnknownFramework = async ({ connection, server }) => {
  const label = 'mica.esx.sql widen (framework unknown)';
  step('mica.esx.sql — MICA-289 0004 refuses to guess while the framework is unknown');

  await freshPreWidenDatabase({
    connection,
    schemaFile: 'mica.esx.sql',
    hasPlayers: false,
    name: 'unknown',
    extra: USERS_TABLE
  });
  const before = await signatureOf(connection, WIDEN_COLUMNS);

  runningFramework(server, null);
  const refused = await server.runPendingMigrations();
  check(`${label}: 0004 did not apply`, refused.applied.includes(WIDEN_MIGRATION), false);
  check(
    `${label}: it failed loudly, naming the migration`,
    refused.failed !== null && JSON.stringify(refused.failed).includes(WIDEN_MIGRATION),
    true
  );
  check(`${label}: no column moved`, await signatureOf(connection, WIDEN_COLUMNS), before);

  runningFramework(server, false);
  const run = await server.runPendingMigrations();
  check(
    `${label}: once known (ESX, with a users table) it applies`,
    [run.applied.includes(WIDEN_MIGRATION), run.failed],
    [true, null]
  );
  const widths = Object.values(await signatureOf(connection, WIDEN_COLUMNS)).map((c) => c.type);
  check(
    `${label}: and widens all of them`,
    widths.every((t) => t === 'varchar(60)'),
    true
  );
};

/**
 * ESX running over a database that was given `mica.sql` by mistake: the foreign keys onto
 * `players` are there, MariaDB refuses to MODIFY a column one uses, so 0004 warns and leaves
 * every column alone instead of failing half-way.
 */
const runWidenEsxWithPlayersKeys = async ({ connection, server }) => {
  const label = 'mica.sql widen (ESX running, players keys present)';
  step('mica.sql — MICA-289 0004 on an ESX server whose tables carry players foreign keys');

  await freshPreWidenDatabase({
    connection,
    schemaFile: 'mica.sql',
    hasPlayers: true,
    name: 'esx_fk'
  });
  const before = await signatureOf(connection, WIDEN_COLUMNS);
  const keys = await ownerForeignKeys(connection);
  check(`${label}: the keys are there`, keys > 0, true);

  runningFramework(server, false);
  const run = await server.runPendingMigrations();
  check(
    `${label}: 0004 applied and nothing failed`,
    [run.applied.includes(WIDEN_MIGRATION), run.failed],
    [true, null]
  );
  check(
    `${label}: every column is untouched`,
    await signatureOf(connection, WIDEN_COLUMNS),
    before
  );
  // MICA-300: 0006 runs after 0004 in the same apply and drops the keys, but 0004 has already
  // been recorded, so these columns stay 50 wide. A known gap, reported with the ticket.
  check(`${label}: and 0006 then dropped the keys`, await ownerForeignKeys(connection), 0);
};

/* ----------------------------- MICA-300: the players cascade is dropped */

const KEYS_MIGRATION = '0006_players_foreign_keys_dropped';

/** Every foreign key between two micaOS tables: what 0006 must leave exactly as it was. */
const ownForeignKeys = async (connection) => {
  const [rows] = await connection.query(
    `SELECT table_name AS t, constraint_name AS c, referenced_table_name AS r
       FROM information_schema.REFERENTIAL_CONSTRAINTS
      WHERE constraint_schema = DATABASE() AND referenced_table_name <> 'players'
      ORDER BY table_name, constraint_name`
  );
  return rows.map((row) => `${row.t}.${row.c} -> ${row.r}`);
};

/**
 * 0006, run for real on a database created before it: the frozen pre-0004 schema, whose qb file
 * carries `REFERENCES players(citizenid) ON DELETE CASCADE` on every table and whose ledger knows
 * neither 0004, 0005 nor 0006. One key is renamed first, as a restore or a hand-made table
 * might have it, so the migration is shown to find keys by what they reference.
 *
 * On qb: every key onto `players` goes, every key between micaOS tables stays, deleting a
 * `players` row then leaves micaOS's rows in place, and a second apply changes nothing. On
 * ESX: nothing to drop, and nothing moves.
 */
const runPlayersKeysMigration = async ({ connection, schemaFile, hasPlayers, server }) => {
  const variant = hasPlayers ? 'qb' : 'esx';
  const label = `${schemaFile} players keys`;
  step(`${schemaFile} — MICA-300 ${KEYS_MIGRATION}, on a pre-0006 ${variant} database`);

  await freshPreWidenDatabase({
    connection,
    schemaFile,
    hasPlayers,
    name: `keys_${variant}`,
    extra: hasPlayers ? '' : USERS_TABLE
  });
  check(
    `${label}: the fixture's ledger does not know 0006`,
    await scalar(connection, 'SELECT COUNT(*) FROM mica_schema_migrations WHERE id = ?', [
      KEYS_MIGRATION
    ]),
    0
  );
  const own = await ownForeignKeys(connection);
  check(`${label}: micaOS's own keys are there to keep`, own.length > 10, true);
  const before = await ownerForeignKeys(connection);
  if (hasPlayers) {
    check(`${label}: the fixture has keys onto players`, before > 20, true);
    await connection.query(
      'ALTER TABLE mica_notes DROP FOREIGN KEY fk_notes_citizenid, ' +
        'ADD CONSTRAINT restored_by_hand FOREIGN KEY (citizenid) ' +
        'REFERENCES players (citizenid) ON DELETE CASCADE'
    );
    check(
      `${label}: one renamed by hand, as a restore might`,
      await ownerForeignKeys(connection),
      before
    );
    await connection.query('INSERT INTO players (citizenid) VALUES (?)', ['CIT_KEYS']);
    await connection.query('INSERT INTO mica_notes (citizenid, title) VALUES (?, ?)', [
      'CIT_KEYS',
      'kept'
    ]);
  } else {
    check(`${label}: the fixture has no key onto players`, before, 0);
  }

  runningFramework(server, hasPlayers);
  const run = await server.runPendingMigrations();
  check(
    `${label}: 0006 applied and nothing failed`,
    [run.applied.includes(KEYS_MIGRATION), run.failed, run.remaining],
    [true, null, []]
  );
  check(`${label}: no key onto players is left`, await ownerForeignKeys(connection), 0);
  check(`${label}: every key between micaOS tables is kept`, await ownForeignKeys(connection), own);

  const additive = await server.SchemaMigrator.apply();
  check(`${label}: the additive pass after it fails nothing`, additive.failed, null);
  const plans = await server.SchemaMigrator.plan();
  check(
    `${label}: and the planner finds nothing to create or add and no drift`,
    plans.flatMap((p) => [...(p.create ? [p.create] : []), ...p.additive, ...p.drift]),
    []
  );
  // The fixture predates tables an update added since, which the pass above created (MICA-388),
  // keys and all; what is kept is every key on a table that was there.
  const created = additive.applied
    .filter((line) => line.startsWith('create table '))
    .map((line) => line.slice('create table '.length));
  const keptKeys = async () =>
    (await ownForeignKeys(connection)).filter((key) => !created.includes(key.split('.')[0]));

  if (hasPlayers) {
    await connection.query('DELETE FROM players WHERE citizenid = ?', ['CIT_KEYS']);
    check(
      `${label}: deleting the players row now takes no micaOS row`,
      await rowsIn(connection, 'mica_notes'),
      1
    );
  }

  const second = await server.runPendingMigrations();
  check(
    `${label}: a second apply changes nothing`,
    [second.applied, second.failed, await ownerForeignKeys(connection)],
    [[], null, 0]
  );
  check(`${label}: and keeps micaOS's own keys`, await keptKeys(), own);

  // Run it once more by hand, as a retry after a failed ledger write would.
  const zeroSix = server.migrations.find((m) => m.id === KEYS_MIGRATION);
  await zeroSix.up();
  check(
    `${label}: and its up() on a database it already ran on is a no-op`,
    [await ownerForeignKeys(connection), await keptKeys()],
    [0, own]
  );
};

/**
 * Run `fn` with the console captured, answering its lines alongside its result.
 */
const captured = async (fn) => {
  const lines = [];
  const { log, warn, error } = console;
  const keep =
    (sink) =>
    (...parts) => {
      lines.push(parts.map((p) => (p instanceof Error ? p.message : String(p))).join(' '));
      sink(...parts);
    };
  console.log = keep(log);
  console.warn = keep(warn);
  console.error = keep(error);
  try {
    return { result: await fn(), lines };
  } finally {
    console.log = log;
    console.warn = warn;
    console.error = error;
  }
};

/**
 * MICA-300's must-fix, from review: the migrations ledger is not evidence the keys are gone. An
 * owner re-imports the current `mica.sql` over an existing qb database: every `CREATE TABLE IF
 * NOT EXISTS` keeps the old table, keys onto `players` and all, while the ledger seed records
 * 0006 as applied. So start reports the keys whatever the ledger says, and `micaschema apply`
 * drops them whatever the ledger says; a second apply and the next start are then quiet.
 */
const runReimportOverOldSchema = async ({ connection, server }) => {
  const label = 'mica.sql re-imported over a pre-0006 qb database';
  step(label);

  const database = 'mica_reimport';
  await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
  await connection.query(`CREATE DATABASE \`${database}\``);
  await connection.changeUser({ database });
  await connection.query(PLAYERS_TABLE);
  await connection.query(
    fs.readFileSync(path.join(root, 'scripts', 'fixtures', 'pre-0006', 'mica.sql'), 'utf8')
  );
  await connection.query(fs.readFileSync(path.join(root, 'mica.sql'), 'utf8'));
  // MICA-301: the current file no longer records 0006 over tables it did not create. A
  // `mica.sql` from before that did, and a ledger that says so is what this proves apply
  // ignores — so it is written here the way that file would have written it.
  await connection.query('INSERT IGNORE INTO mica_schema_migrations (id) VALUES (?)', [
    KEYS_MIGRATION
  ]);
  await connection.query('INSERT INTO players (citizenid) VALUES (?)', ['CIT_RE']);
  await connection.query('INSERT INTO mica_notes (citizenid, title) VALUES (?, ?)', [
    'CIT_RE',
    'kept'
  ]);
  const own = await ownForeignKeys(connection);

  const keys = await ownerForeignKeys(connection);
  check(`${label}: the keys onto players survive the re-import`, keys > 20, true);
  check(
    `${label}: while the ledger says 0006 is done (as a pre-MICA-301 file recorded it)`,
    await scalar(connection, 'SELECT COUNT(*) FROM mica_schema_migrations WHERE id = ?', [
      KEYS_MIGRATION
    ]),
    1
  );

  const start = await captured(() => server.reportOwnerForeignKeys());
  const loud = start.lines.find((line) => line.includes('foreign key(s)'));
  check(
    `${label}: start says so, with the count and the remedy`,
    [
      start.result,
      Boolean(loud?.includes(`${keys} foreign key(s)`)),
      Boolean(loud?.includes('micaschema apply'))
    ],
    [keys, true, true]
  );

  runningFramework(server, true);
  const apply = await captured(() => server.runApply(0));
  check(
    `${label}: apply drops them anyway, and fails nothing`,
    [await ownerForeignKeys(connection), apply.lines.filter((line) => /failed/.test(line))],
    [0, []]
  );
  check(
    `${label}: and keeps every key between micaOS tables`,
    await ownForeignKeys(connection),
    own
  );

  await connection.query('DELETE FROM players WHERE citizenid = ?', ['CIT_RE']);
  check(
    `${label}: deleting the players row then takes no micaOS row`,
    await rowsIn(connection, 'mica_notes'),
    1
  );

  const again = await captured(() => server.runApply(0));
  check(
    `${label}: a second apply is a no-op`,
    [
      again.lines.some((line) => line.includes('schema is already up to date')),
      await ownerForeignKeys(connection)
    ],
    [true, 0]
  );
  const quiet = await captured(() => server.reportOwnerForeignKeys());
  check(`${label}: and start is quiet`, [quiet.result, quiet.lines], [0, []]);
};

/**
 * MICA-300: `micaschema apply` drops the keys onto `players` before any migration, so on an ESX
 * server whose tables came from `mica.sql` by mistake, 0004 finds none and widens — where run
 * through the migrations alone (`runWidenEsxWithPlayersKeys`) it has to leave every column 50.
 */
const runApplyWidensEsxWithPlayersKeys = async ({ connection, server }) => {
  const label = 'micaschema apply on an ESX server whose tables carry players keys';
  step(label);
  await freshPreWidenDatabase({
    connection,
    schemaFile: 'mica.sql',
    hasPlayers: true,
    name: 'esx_fk_apply'
  });
  check(`${label}: the keys are there`, (await ownerForeignKeys(connection)) > 0, true);
  runningFramework(server, false);
  await captured(() => server.runApply(0));
  const widths = Object.values(await signatureOf(connection, WIDEN_COLUMNS)).map((c) => c.type);
  check(
    `${label}: the keys are gone, and 0004 widened every column`,
    [await ownerForeignKeys(connection), widths.every((t) => t === 'varchar(60)')],
    [0, true]
  );
};

/* ------------------------ MICA-301: a re-import cannot mark a migration run */

const ALL_MIGRATIONS = () =>
  fs
    .readdirSync(path.join(root, 'server', 'migrations'))
    .filter((f) => f.endsWith('.ts') && f !== 'index.ts')
    .map((f) => f.replace(/\.ts$/, ''))
    .sort();

const ledgerIds = async (connection) => {
  const [rows] = await connection.query('SELECT id FROM mica_schema_migrations ORDER BY id');
  return rows.map((row) => row.id);
};

const ringtoneType = async (connection) =>
  await scalar(
    connection,
    `SELECT column_type FROM information_schema.COLUMNS
      WHERE table_schema = DATABASE() AND table_name = 'mica_contacts' AND column_name = 'ringtone'`
  );

/**
 * MICA-301. `mica.sql` seeds the ledger with every migration id, and every table in it is
 * `CREATE TABLE IF NOT EXISTS`. Re-imported over an existing database it used to mark 0004 to
 * 0006 applied without running them against the tables that were already there, and apply then
 * skipped them for good. It seeds only when the import found no micaOS table at all now, so on
 * each shape: re-import the current file over the frozen pre-0004 schema, run apply's two
 * halves, and the migrations the ledger did not know actually take effect.
 */
const runReimportRunsMigrations = async ({ connection, schemaFile, hasPlayers, server }) => {
  const variant = hasPlayers ? 'qb' : 'esx';
  const label = `${schemaFile} re-imported over a pre-0004 ${variant} database`;
  step(label);

  await freshPreWidenDatabase({
    connection,
    schemaFile,
    hasPlayers,
    name: `reimport_${variant}`,
    extra: hasPlayers ? '' : USERS_TABLE
  });
  const before = await ledgerIds(connection);
  check(`${label}: the old ledger does not know 0004`, before.includes(WIDEN_MIGRATION), false);
  await connection.query(fs.readFileSync(path.join(root, schemaFile), 'utf8'));
  check(
    `${label}: the re-import records nothing it did not run`,
    await ledgerIds(connection),
    before
  );

  runningFramework(server, hasPlayers);
  const run = await server.runPendingMigrations();
  check(
    `${label}: apply runs every migration the old database had not`,
    [run.applied, run.failed],
    [ALL_MIGRATIONS().filter((id) => !before.includes(id)), null]
  );
  const widths = Object.values(await signatureOf(connection, WIDEN_COLUMNS)).map((c) => c.type);
  check(
    `${label}: and they take effect`,
    [
      widths.every((t) => t === (hasPlayers ? 'varchar(50)' : 'varchar(60)')),
      await ringtoneType(connection)
    ],
    [true, 'varchar(54)']
  );
  const additive = await server.SchemaMigrator.apply();
  const plans = await server.SchemaMigrator.plan();
  check(
    `${label}: and the additive pass after them leaves no drift`,
    [additive.failed, plans.flatMap((p) => [...p.additive, ...p.drift])],
    [null, []]
  );
};

/**
 * MICA-301. A database with micaOS tables and no ledger — one that predates it, or whose first
 * import stopped before reaching it — is not a fresh install, so nothing is seeded and apply
 * runs every migration. Two ways in: the frozen pre-0004 schema with its ledger removed, and the
 * current schema with its ledger removed, where every migration must find nothing to do.
 */
const runReimportWithoutLedger = async ({ connection, server }) => {
  const label = 'mica.esx.sql re-imported over micaOS tables with no ledger';
  step(label);

  await freshPreWidenDatabase({
    connection,
    schemaFile: 'mica.esx.sql',
    hasPlayers: false,
    name: 'noledger_old',
    extra: USERS_TABLE
  });
  await connection.query('DROP TABLE mica_schema_migrations');
  await connection.query(fs.readFileSync(path.join(root, 'mica.esx.sql'), 'utf8'));
  check(`${label} (pre-0004): the ledger comes back empty`, await ledgerIds(connection), []);
  runningFramework(server, false);
  const old = await server.runPendingMigrations();
  const widths = Object.values(await signatureOf(connection, WIDEN_COLUMNS)).map((c) => c.type);
  check(
    `${label} (pre-0004): apply runs all of them, and 0004 and 0005 take effect`,
    [
      old.applied,
      old.failed,
      widths.every((t) => t === 'varchar(60)'),
      await ringtoneType(connection)
    ],
    [ALL_MIGRATIONS(), null, true, 'varchar(54)']
  );

  const database = 'mica_noledger_current';
  await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
  await connection.query(`CREATE DATABASE \`${database}\``);
  await connection.changeUser({ database });
  await connection.query(USERS_TABLE);
  const file = fs.readFileSync(path.join(root, 'mica.esx.sql'), 'utf8');
  await connection.query(file);
  const shape = await wholeSchema(connection);
  await connection.query('DROP TABLE mica_schema_migrations');
  await connection.query(file);
  check(`${label} (current): the ledger comes back empty`, await ledgerIds(connection), []);
  const current = await server.runPendingMigrations();
  check(
    `${label} (current): every migration runs over tables already in shape, and moves nothing`,
    [current.applied, current.failed, await wholeSchema(connection)],
    [ALL_MIGRATIONS(), null, shape]
  );
  const again = await server.runPendingMigrations();
  check(`${label} (current): a second apply runs nothing`, again.applied, []);
};

/** MICA-301. A fresh import still records every migration, so none of them ever runs there. */
const runFreshImportSeeds = async ({ connection, schemaFile, hasPlayers, server }) => {
  const label = `${schemaFile} imported fresh`;
  step(label);
  const database = `mica_fresh_${hasPlayers ? 'qb' : 'esx'}`;
  await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
  await connection.query(`CREATE DATABASE \`${database}\``);
  await connection.changeUser({ database });
  await connection.query(hasPlayers ? PLAYERS_TABLE : USERS_TABLE);
  await connection.query(fs.readFileSync(path.join(root, schemaFile), 'utf8'));
  check(
    `${label}: the ledger knows every migration`,
    await ledgerIds(connection),
    ALL_MIGRATIONS()
  );
  runningFramework(server, hasPlayers);
  const run = await server.runPendingMigrations();
  check(`${label}: and apply runs none of them`, [run.applied, run.failed], [[], null]);
};

const WEDGED_MIGRATION = '0009_wedged_pairs_released';

/**
 * MICA-342's 0009, executed rather than read. The current schema is imported with 0009 taken
 * back out of the ledger. It holds the two wedged shapes a side leaving used to produce: a
 * 1:1 the non-admin left (a `left` row) and one a privacy delete took a side out of (no row at
 * all). Beside them sit what must not move: a healthy pair, a line's thread whose player left,
 * and a group. The wedge is proved real first, by the database refusing a new thread between
 * the same two phones. Only the wedged pairs may lose their key, and a second run must find
 * nothing.
 *
 * MICA-350 amended 0009 in place: it adds `absent_number`, so the import drops it first, and a
 * released pair keeps the number row of the phone that has gone. One side's row is there, one
 * was purged, and a third thread has lost both sides, which records nothing.
 */
const runWedgedPairsMigration = async ({ connection, schemaFile, hasPlayers, server }) => {
  const variant = hasPlayers ? 'qb' : 'esx';
  const label = `${schemaFile} wedged pairs`;
  step(`${schemaFile} — MICA-342 ${WEDGED_MIGRATION}, on a ${variant} database`);

  const database = `mica_wedged_${variant}`;
  await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
  await connection.query(`CREATE DATABASE \`${database}\``);
  await connection.changeUser({ database });
  await connection.query(hasPlayers ? PLAYERS_TABLE : USERS_TABLE);
  await connection.query(fs.readFileSync(path.join(root, schemaFile), 'utf8'));
  await connection.query('DELETE FROM mica_schema_migrations WHERE id = ?', [WEDGED_MIGRATION]);
  // MICA-350 amended 0009 to add this column, so the import starts without it.
  await connection.query('ALTER TABLE mica_messages_conversations DROP COLUMN absent_number');
  const absentColumn = async () =>
    (
      await connection.query(
        `SELECT CONCAT(COLUMN_TYPE, ':', IS_NULLABLE) AS t FROM information_schema.COLUMNS
          WHERE table_schema = DATABASE() AND table_name = 'mica_messages_conversations'
            AND column_name = 'absent_number'`
      )
    )[0][0]?.t ?? null;
  const absentBefore = await absentColumn();

  const C_PHONE = 'c'.repeat(32);
  const D_PHONE = 'd'.repeat(32);
  const LINE = 'ext:5550199';
  const OLD = '2026-01-02 03:04:05';
  const thread = async (isGroup, a, b) => {
    const [row] = await connection.query(
      `INSERT INTO mica_messages_conversations
         (citizenid, is_group, participant_a, participant_b, status, updated_at)
       VALUES ('CIT_A', ?, ?, ?, 'active', ?)`,
      [isGroup, a, b, OLD]
    );
    return row.insertId;
  };
  const member = async (conversationId, citizenid, deviceId, left = false) =>
    await connection.query(
      `INSERT INTO mica_messages_participants
         (conversation_id, citizenid, device_id, role, status, left_at)
       VALUES (?, ?, ?, 'member', ?, ?)`,
      [conversationId, citizenid, deviceId, left ? 'left' : 'active', left ? OLD : null]
    );

  // B left: the non-admin leave before the fix.
  const left = await thread(0, A_PHONE, B_PHONE);
  await member(left, 'CIT_A', A_PHONE);
  await member(left, 'CIT_B', B_PHONE, true);
  // C's row is gone: a privacy delete before the fix.
  const purged = await thread(0, A_PHONE, C_PHONE);
  await member(purged, 'CIT_A', A_PHONE);
  const healthy = await thread(0, B_PHONE, C_PHONE);
  await member(healthy, 'CIT_B', B_PHONE);
  await member(healthy, 'CIT_C', C_PHONE);
  const line = await thread(0, D_PHONE, LINE);
  await member(line, 'CIT_D', D_PHONE, true);
  const group = await thread(1, null, null);
  await member(group, 'CIT_A', A_PHONE);
  await member(group, 'CIT_D', D_PHONE, true);
  // MICA-350: both sides gone, so there is no telling which is the other one.
  const bothGone = await thread(0, C_PHONE, D_PHONE);
  await member(bothGone, 'CIT_D', D_PHONE, true);
  const RELEASED = [left, purged, bothGone];

  // Every phone has a number row but C's, which a privacy delete purged.
  await connection.query(
    `INSERT INTO mica_phone_numbers (citizenid, number, device_id)
     VALUES ('CIT_A', '5550001', ?), ('CIT_B', '5550002', ?), ('CIT_D', '5550004', ?)`,
    [A_PHONE, B_PHONE, D_PHONE]
  );

  /** Each thread as a string; with `absent_number` once 0009 has added it. */
  const threads = async (withNumber = true) =>
    (
      await connection.query(
        `SELECT id, participant_a AS a, participant_b AS b, pair_key AS k, status,
                DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s') AS at,
                ${withNumber ? 'absent_number' : 'NULL'} AS n
           FROM mica_messages_conversations ORDER BY id`
      )
    )[0].map(
      (r) =>
        `${r.id}:${r.a ?? '-'}:${r.b ?? '-'}:${r.k ?? '-'}:${r.status}:${r.at}` +
        (withNumber ? `:${r.n ?? '-'}` : '')
    );
  const members = async () =>
    (
      await connection.query(
        `SELECT conversation_id AS c, citizenid, device_id AS d, status, left_at IS NULL AS live
           FROM mica_messages_participants ORDER BY id`
      )
    )[0].map((r) => `${r.c}:${r.citizenid}:${r.d}:${r.status}:${r.live}`);
  const newPair = (a, b) =>
    connection.query(
      `INSERT INTO mica_messages_conversations (citizenid, is_group, participant_a, participant_b)
       VALUES ('CIT_B', 0, ?, ?)`,
      [b, a]
    );
  const keyOf = async (id) =>
    await scalar(connection, 'SELECT pair_key FROM mica_messages_conversations WHERE id = ?', [id]);

  check(
    `${label}: before, both wedged pairs hold their key and refuse a new thread`,
    [
      (await keyOf(left)) !== null,
      (await keyOf(purged)) !== null,
      await rejects(() => newPair(A_PHONE, B_PHONE)),
      await rejects(() => newPair(A_PHONE, C_PHONE))
    ],
    [true, true, 'ER_DUP_ENTRY', 'ER_DUP_ENTRY']
  );
  const before = await threads(false);
  const membersBefore = await members();
  const untouched = (rows) => rows.filter((r) => !RELEASED.includes(Number(r.split(':')[0])));

  const run = await server.runPendingMigrations();
  check(`${label}: 0009 applied`, run.applied, [WEDGED_MIGRATION]);
  check(`${label}: and failed nothing, leaving nothing`, [run.failed, run.remaining], [null, []]);
  check(
    `${label}: absent_number was missing, and 0009 added it as the declaration has it`,
    [absentBefore, await absentColumn()],
    [null, 'varchar(16):YES']
  );

  const after = await threads();
  check(
    `${label}: the wedged pairs are released, still active, with updated_at held, keeping ` +
      "the departed side's number: B's from its row, none for C's purged row or two gone sides",
    after.filter((r) => RELEASED.includes(Number(r.split(':')[0]))),
    [
      `${left}:-:-:-:active:${OLD}:5550002`,
      `${purged}:-:-:-:active:${OLD}:-`,
      `${bothGone}:-:-:-:active:${OLD}:-`
    ]
  );
  check(
    `${label}: the healthy pair, the line thread and the group did not move`,
    untouched(await threads(false)),
    untouched(before)
  );
  check(
    `${label}: and none of them records a number, though every phone in them has one`,
    untouched(after).map((r) => r.split(':').at(-1)),
    ['-', '-', '-']
  );
  check(`${label}: and no membership moved`, await members(), membersBefore);

  const second = await server.runPendingMigrations();
  check(`${label}: a second run applies nothing`, second.applied, []);
  await server.migrations.find((m) => m.id === WEDGED_MIGRATION).up();
  check(`${label}: running up() a second time changes nothing`, await threads(), after);

  check(
    `${label}: a new thread between each released pair now inserts`,
    [
      await rejects(() => newPair(A_PHONE, B_PHONE)),
      await rejects(() => newPair(A_PHONE, C_PHONE))
    ],
    [null, null]
  );
  check(
    `${label}: and the healthy pair still refuses one`,
    await rejects(() => newPair(B_PHONE, C_PHONE)),
    'ER_DUP_ENTRY'
  );
};

/* ------------------ MICA-388: micaschema apply creates a table that is missing */

/**
 * What is dropped from a current import starts from these: Glimpse's three tables (the qbox_dev
 * case MICA-388 was found on), `mica_media` — a target in another app that the creates must put
 * first — and the audit ledger, which no `defineService` declares. Every table that references
 * one of them is dropped too (`dropSetOf`); a hand-kept list of those went stale the day
 * MICA-255 added `mica_spark_photos` and MariaDB refused `DROP TABLE mica_media`.
 */
const SEED_TABLES = [
  'mica_glimpse_comments',
  'mica_glimpse_attachments',
  'mica_glimpse',
  'mica_media',
  'mica_audit_logs'
];

/**
 * The seeds plus every table that references one, directly or through another, read from the
 * foreign keys of the database `connection` is on, ordered children before parents so each
 * `DROP TABLE` is allowed. A cycle cannot be ordered and throws rather than dropping some.
 */
const dropSetOf = async (connection, seeds) => {
  const [rows] = await connection.query(
    `SELECT table_name AS child, referenced_table_name AS parent
       FROM information_schema.KEY_COLUMN_USAGE
      WHERE table_schema = DATABASE() AND referenced_table_schema = DATABASE()
        AND referenced_table_name IS NOT NULL AND table_name <> referenced_table_name`
  );
  const set = new Set(seeds);
  for (let grew = true; grew;) {
    grew = false;
    for (const { child, parent } of rows) {
      if (set.has(parent) && !set.has(child)) {
        set.add(child);
        grew = true;
      }
    }
  }
  const ordered = [];
  const left = new Set(set);
  while (left.size > 0) {
    const leaves = [...left].filter((t) => !rows.some((r) => r.parent === t && left.has(r.child)));
    if (leaves.length === 0) throw new Error(`foreign keys cycle among ${[...left].join(', ')}`);
    for (const t of leaves.toSorted()) {
      ordered.push(t);
      left.delete(t);
    }
  }
  return ordered;
};

/** Each named table's `SHOW CREATE TABLE`, which is every column, key and foreign key. */
const createTableOf = async (connection, tables) => {
  const out = {};
  for (const table of tables) {
    const [[row]] = await connection.query(`SHOW CREATE TABLE \`${table}\``);
    out[table] = row['Create Table'];
  }
  return out;
};

/**
 * MICA-388, run the way an owner runs it: `micaschema apply` (`runApply`) over an existing
 * database whose ledger is current and which lacks tables an update added. Until MICA-388 the
 * planner reported each as "import mica.sql" and apply, which ran only planned statements,
 * created nothing and then said the schema was already up to date.
 *
 * Only a real database settles the three claims: that the creates run in an order every foreign
 * key resolves in (errno 150 otherwise), that what they create is exactly what a fresh import
 * of the same file has — `SHOW CREATE TABLE`, byte for byte, citizenid width included — and that
 * a second run finds nothing to do.
 *
 * `ledger: false` is a half-created database instead — the ledger there but empty, which a
 * first-start create that stopped part-way leaves — where apply runs every migration over the
 * tables that exist before creating the rest; the bootstrap's refusal points such a database at
 * this command.
 */
const runApplyCreatesMissingTables = async ({
  connection,
  schemaFile,
  hasPlayers,
  server,
  ledger = true
}) => {
  const variant = hasPlayers ? 'qb' : 'esx';
  const label = `${schemaFile} missing tables${ledger ? '' : ', empty ledger'}`;
  step(
    `${schemaFile} — MICA-388 micaschema apply creates missing tables, on a ${variant} ` +
      `database${ledger ? '' : ' with an empty ledger'}`
  );

  const fresh = async (database) => {
    await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await connection.query(`CREATE DATABASE \`${database}\``);
    await connection.changeUser({ database });
    if (hasPlayers) await connection.query(PLAYERS_TABLE);
    await connection.query(fs.readFileSync(path.join(root, schemaFile), 'utf8'));
  };
  const suffix = `${variant}${ledger ? '' : '_noledger'}`;

  await fresh(`mica_missing_shape_${suffix}`);
  const MISSING_TABLES = await dropSetOf(connection, SEED_TABLES);
  console.log(`    drop set (${MISSING_TABLES.length}): ${MISSING_TABLES.join(', ')}`);
  const shape = {
    columns: await wholeSchema(connection),
    keys: await allIndexes(connection),
    creates: await createTableOf(connection, MISSING_TABLES)
  };

  await fresh(`mica_missing_${suffix}`);
  const A = hasPlayers ? 'CIT_A' : SWEEP_LIVE;
  await connection.query("INSERT INTO mica_notes (citizenid, title) VALUES (?, 'kept')", [A]);
  for (const table of MISSING_TABLES) await connection.query(`DROP TABLE \`${table}\``);
  if (!ledger) await connection.query('DELETE FROM mica_schema_migrations');
  const [present] = await connection.query(
    `SELECT table_name AS t FROM information_schema.TABLES
      WHERE table_schema = DATABASE() AND table_name IN (?)`,
    [MISSING_TABLES]
  );
  check(`${label}: the regressed database lacks every one of them`, present, []);

  runningFramework(server, hasPlayers);
  const report = await captured(() => server.SchemaMigrator.report());
  check(
    `${label}: micaschema describes each create and the command, never "up to date" or an import`,
    [
      MISSING_TABLES.filter(
        (t) => !report.lines.includes(`  create table ${t} (it does not exist)`)
      ),
      report.lines.some((line) => line.includes("run 'micaschema apply'")),
      report.lines.filter((line) => /up to date|import mica/i.test(line))
    ],
    [[], true, []]
  );

  const apply = await captured(() => server.runApply(0));
  const created = apply.lines
    .map((line) => /^\[mica\] create table (\S+)$/.exec(line)?.[1])
    .filter(Boolean);
  check(
    `${label}: apply creates every missing table, failing nothing and claiming nothing current`,
    [
      created.toSorted(),
      apply.lines.filter((line) => /fail|not attempted|up to date/i.test(line)),
      apply.lines.filter((line) => line.startsWith('[mica] add '))
    ],
    [MISSING_TABLES.toSorted(), [], []]
  );
  const before = (parent, child) => created.indexOf(parent) < created.indexOf(child);
  check(
    `${label}: in foreign-key order — mica_media and mica_glimpse before what references them`,
    [
      before('mica_media', 'mica_glimpse_attachments'),
      before('mica_media', 'mica_blabber_attachments'),
      before('mica_media', 'mica_marketplace_attachments'),
      before('mica_media', 'mica_messages_attachments'),
      before('mica_glimpse', 'mica_glimpse_attachments'),
      before('mica_glimpse', 'mica_glimpse_comments')
    ],
    [true, true, true, true, true, true]
  );
  check(
    `${label}: each created table is exactly what a fresh import of ${schemaFile} has`,
    await createTableOf(connection, MISSING_TABLES),
    shape.creates
  );
  check(
    `${label}: and so is every column and key of the whole schema`,
    [await wholeSchema(connection), await allIndexes(connection)],
    [shape.columns, shape.keys]
  );
  check(
    `${label}: rows in the tables that were there are untouched`,
    Number(await scalar(connection, "SELECT COUNT(*) FROM mica_notes WHERE title = 'kept'")),
    1
  );
  check(
    `${label}: ${ledger ? 'no migration ran' : 'every migration ran, and is recorded'}`,
    [
      apply.lines.filter((line) => line.startsWith('[mica] applied migration')).length,
      await ledgerIds(connection)
    ],
    [ledger ? 0 : ALL_MIGRATIONS().length, ALL_MIGRATIONS()]
  );

  const again = await captured(() => server.runApply(0));
  const quiet = await captured(() => server.SchemaMigrator.report());
  check(
    `${label}: a second apply changes nothing and says so, and micaschema agrees`,
    [again.lines, quiet.lines, await createTableOf(connection, MISSING_TABLES)],
    [['[mica] schema is already up to date.'], ['[mica] schema is up to date.'], shape.creates]
  );
};

/* ------------- MICA-389: micaschema apply finishes a half-created database */

/**
 * The table each of 0001, 0003 and 0002 altered without asking whether it was there: 0002's is
 * `mica_phones`, which the final shape never has, so its case is a missing `mica_contacts`.
 */
const UNGUARDED_TABLES = ['mica_phone_numbers', 'mica_battery', 'mica_contacts'];

/**
 * MICA-389: `micaschema apply` alone finishes a database whose ledger is empty and whose tables
 * are only partly there — what a first-start create that stopped part-way leaves. Apply runs
 * every migration first, over whatever exists, then creates the rest; until 0001, 0002 and 0003
 * asked whether their table existed, an `ALTER` of a missing one stopped it before a single
 * create, which is why the bootstrap's refusal used to say to import the file first.
 *
 * Three shapes of it. One table missing from a current import, for each migration that was
 * unguarded. The bootstrap's own statements (`createStatements`) stopped before **every** table
 * in turn, from the ledger alone to one short of the end: each must end exactly as a fresh
 * import of the same file, every migration recorded, and a second apply must find nothing to
 * do. And the case 0002 must still refuse — a `mica_contacts` with no `device_id` beside no
 * `mica_phones`, the re-import over an older database — where apply stops at 0002 and creates
 * nothing.
 */
const runApplyFinishesHalfCreated = async ({ connection, schemaFile, hasPlayers, server }) => {
  const variant = hasPlayers ? 'qb' : 'esx';
  const label = `${schemaFile} half-created`;
  step(`${schemaFile} — MICA-389 micaschema apply finishes a half-created ${variant} database`);

  const empty = async (database) => {
    await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await connection.query(`CREATE DATABASE \`${database}\``);
    await connection.changeUser({ database });
    if (hasPlayers) await connection.query(PLAYERS_TABLE);
  };
  const imported = async (database) => {
    await empty(database);
    await connection.query(fs.readFileSync(path.join(root, schemaFile), 'utf8'));
  };
  const schemaNow = async () => ({
    columns: await wholeSchema(connection),
    keys: await allIndexes(connection),
    foreignKeys: await ownForeignKeys(connection)
  });
  const problems = (lines) => lines.filter((line) => /fail|not attempted|up to date/i.test(line));

  await imported(`mica_half_shape_${variant}`);
  const shape = await schemaNow();
  runningFramework(server, hasPlayers);

  for (const table of UNGUARDED_TABLES) {
    const what = `${label}, ${table} missing, ledger empty`;
    await imported(`mica_half_${variant}_${table}`);
    await connection.query('DELETE FROM mica_schema_migrations');
    await connection.query(`DROP TABLE \`${table}\``);
    const apply = await captured(() => server.runApply(0));
    check(
      `${what}: apply runs every migration, fails nothing, and creates it`,
      [
        problems(apply.lines),
        await ledgerIds(connection),
        apply.lines.includes(`[mica] create table ${table}`)
      ],
      [[], ALL_MIGRATIONS(), true]
    );
    check(`${what}: and ends exactly as a fresh import`, await schemaNow(), shape);
  }

  // Every stop point, collected and then checked three ways, so a failure names its cuts.
  const tables = server.bootstrapTables();
  const statements = server.createStatements(hasPlayers);
  const unfinished = [];
  const misshapen = [];
  const restless = [];
  for (let cut = 1; cut < tables.length; cut++) {
    const at = `${cut}:${tables[cut]}`;
    await empty(`mica_half_${variant}_cut_${cut}`);
    for (const sql of statements.slice(0, cut)) await connection.query(sql);
    const apply = await captured(() => server.runApply(0));
    const trouble = problems(apply.lines);
    const ledger = await ledgerIds(connection);
    if (trouble.length > 0 || JSON.stringify(ledger) !== JSON.stringify(ALL_MIGRATIONS())) {
      unfinished.push(`${at} ${trouble[0] ?? `ledger ${ledger.length}`}`);
    }
    if (JSON.stringify(await schemaNow()) !== JSON.stringify(shape)) misshapen.push(at);
    const again = await captured(() => server.runApply(0));
    if (JSON.stringify(again.lines) !== JSON.stringify(['[mica] schema is already up to date.'])) {
      restless.push(`${at} ${again.lines[0] ?? '(silent)'}`);
    }
  }
  check(
    `${label}: stopped before every one of ${tables.length - 1} tables in turn`,
    [tables.length - 1 > 30, tables[0], statements.length >= tables.length],
    [true, 'mica_schema_migrations', true]
  );
  check(`${label}: at every stop, apply runs every migration and fails nothing`, unfinished, []);
  check(`${label}: and every stop ends exactly as a fresh import`, misshapen, []);
  check(`${label}: and a second apply at every stop changes nothing`, restless, []);

  // The refusal 0002 keeps: contacts from before `device_id`, no `mica_phones`.
  const refused = `${label}, contacts without device_id beside no mica_phones`;
  await imported(`mica_half_${variant}_refused`);
  await connection.query('DELETE FROM mica_schema_migrations');
  await connection.query('DROP TABLE mica_battery');
  await connection.query(
    'ALTER TABLE mica_contacts CHANGE COLUMN device_id phone_id varchar(32) DEFAULT NULL'
  );
  const apply = await captured(() => server.runApply(0));
  check(
    `${refused}: apply still stops at 0002 on the missing mica_phones, and creates nothing`,
    [
      apply.lines.some(
        (line) =>
          line.startsWith('[mica] migration 0002_phone_data_follows_the_phone failed:') &&
          line.includes('mica_phones')
      ),
      apply.lines.includes('[mica] additive changes were not applied — fix the migration first.'),
      apply.lines.filter((line) => line.startsWith('[mica] create table')),
      await ledgerIds(connection),
      Number(
        await scalar(
          connection,
          `SELECT COUNT(*) FROM information_schema.TABLES
            WHERE table_schema = DATABASE() AND table_name = 'mica_battery'`
        )
      )
    ],
    [true, true, [], ['0001_phone_numbers_follow_the_phone'], 0]
  );
};

const main = async () => {
  let container;
  let connection;
  try {
    if (EXTERNAL_DB) {
      // Validate all four environment variables are set
      if (!DB_HOST || !DB_PORT || !DB_USER || !DB_PASSWORD) {
        throw new Error(
          'all four of MICA_DB_HOST, MICA_DB_PORT, MICA_DB_USER, MICA_DB_PASSWORD ' +
            'must be provided together. Nothing was tested.'
        );
      }
      step('connecting to provided database');
      connection = await mysql.createConnection({
        host: DB_HOST,
        port: Number(DB_PORT),
        user: DB_USER,
        password: DB_PASSWORD,
        multipleStatements: true
      });
      console.log(`    connected to ${DB_HOST}:${DB_PORT}`);
    } else {
      assertDockerUsable();
      container = startContainer();
      connection = await connectWhenReady(container.port);
    }
    // MICA-488: every session runs in MariaDB's default strict mode. oxmysql sets no sql_mode,
    // so a real server inherits the (strict) server default, and a lax session hides the errors
    // one throws — the prune's ERROR 1292 passed every gate under one.
    await ensureStrictSqlMode(connection, 'the migrations connection');
    installOxmysql(connection);
    const server = await loadServerModule();

    // What catches a migration added to the directory without the barrel being regenerated.
    check(
      'the barrel exposes every migration on disk',
      server.migrations.map((m) => m.id),
      fs
        .readdirSync(path.join(root, 'server', 'migrations'))
        .filter((f) => f.endsWith('.ts') && f !== 'index.ts')
        .map((f) => f.replace(/\.ts$/, ''))
        .sort()
    );

    // Both files, because `mica.esx.sql` is generated by a transformation and has never
    // been imported anywhere. If it is not valid SQL, that is a MICA-150 finding.
    await runVariant({ connection, schemaFile: 'mica.sql', hasPlayers: true, server });
    await runVariant({ connection, schemaFile: 'mica.esx.sql', hasPlayers: false, server });

    // MICA-152. Both frameworks, because the sweep's whole job is to be the cascade ESX
    // does not have — and because "qb is unchanged" is a claim worth executing rather than
    // reasoning about.
    await runSweepFixtures({ connection, schemaFile: 'mica.sql', hasPlayers: true, server });
    await runSweepFixtures({
      connection,
      schemaFile: 'mica.esx.sql',
      hasPlayers: false,
      server
    });

    // MICA-284. Both shapes, because the seed reads qb's `players.charinfo` and has to do
    // nothing — loudly — where there is no such table.
    await runNumberMigration({ connection, schemaFile: 'mica.sql', hasPlayers: true, server });
    await runNumberMigration({
      connection,
      schemaFile: 'mica.esx.sql',
      hasPlayers: false,
      server
    });

    // MICA-282. Both shapes again: the seed and the pair rewrite touch only micaOS's own
    // tables, so the difference between them is the foreign keys onto `players` alone — which
    // is exactly the thing worth proving does not change what the migration does.
    await runDataMigration({ connection, schemaFile: 'mica.sql', hasPlayers: true, server });
    await runDataMigration({
      connection,
      schemaFile: 'mica.esx.sql',
      hasPlayers: false,
      server
    });

    // MICA-283. The battery, on both shapes.
    await runBatteryMigration({ connection, schemaFile: 'mica.sql', hasPlayers: true, server });
    await runBatteryMigration({
      connection,
      schemaFile: 'mica.esx.sql',
      hasPlayers: false,
      server
    });

    // MICA-344. 0008 alone, on both shapes; the three above also run it after their own.
    await runRenameMigration({ connection, schemaFile: 'mica.sql', hasPlayers: true, server });
    await runRenameMigration({
      connection,
      schemaFile: 'mica.esx.sql',
      hasPlayers: false,
      server
    });

    // MICA-342. 0009 alone, on both shapes: only a 1:1 one side has left loses its key.
    await runWedgedPairsMigration({
      connection,
      schemaFile: 'mica.sql',
      hasPlayers: true,
      server
    });
    await runWedgedPairsMigration({
      connection,
      schemaFile: 'mica.esx.sql',
      hasPlayers: false,
      server
    });

    // MICA-335. 0010 through `micaschema apply`, on both shapes; 0002's scenario runs it too.
    await runContactKeyMigration({ connection, schemaFile: 'mica.sql', hasPlayers: true, server });
    await runContactKeyMigration({
      connection,
      schemaFile: 'mica.esx.sql',
      hasPlayers: false,
      server
    });

    // MICA-521. buyer_citizenid through `micaschema apply`'s additive pass, on both shapes.
    await runBuyerColumnApply({ connection, schemaFile: 'mica.sql', hasPlayers: true, server });
    await runBuyerColumnApply({
      connection,
      schemaFile: 'mica.esx.sql',
      hasPlayers: false,
      server
    });

    // MICA-432. 0014 through the runner, on both shapes, then what its moved keys refuse.
    await runBlindIndexMigration({ connection, schemaFile: 'mica.sql', hasPlayers: true, server });
    await runBlindIndexMigration({
      connection,
      schemaFile: 'mica.esx.sql',
      hasPlayers: false,
      server
    });

    // MICA-330. 0012 through `micaschema apply`, on both shapes, then what its key refuses.
    await runMouthKeyMigration({ connection, schemaFile: 'mica.sql', hasPlayers: true, server });
    await runMouthKeyMigration({
      connection,
      schemaFile: 'mica.esx.sql',
      hasPlayers: false,
      server
    });

    // MICA-428. 0015 through `micaschema apply`, on both shapes, then what its keys free.
    await runHiddenRowsMigration({ connection, schemaFile: 'mica.sql', hasPlayers: true, server });
    await runHiddenRowsMigration({
      connection,
      schemaFile: 'mica.esx.sql',
      hasPlayers: false,
      server
    });

    // MICA-429. 0016 through `micaschema apply`, on both shapes, then what its keys free.
    await runChildRowsMigration({ connection, schemaFile: 'mica.sql', hasPlayers: true, server });
    await runChildRowsMigration({
      connection,
      schemaFile: 'mica.esx.sql',
      hasPlayers: false,
      server
    });

    // Review of MICA-428–430: nothing writes a status before `micaschema apply` — the old
    // code's write is demonstrated under `sql_mode=''`, everything after it under the harness's
    // strict session (MICA-488).
    await runHeldBeforeApply({ connection, schemaFile: 'mica.sql', hasPlayers: true, server });
    await runHeldBeforeApply({ connection, schemaFile: 'mica.esx.sql', hasPlayers: false, server });

    // MICA-430. 0017 through `micaschema apply`, on both shapes, then a second `up()`.
    await runAuditChangedMigration({
      connection,
      schemaFile: 'mica.sql',
      hasPlayers: true,
      server
    });
    await runAuditChangedMigration({
      connection,
      schemaFile: 'mica.esx.sql',
      hasPlayers: false,
      server
    });

    // MICA-289. 0004 is the one migration the scenarios above never run: they import the
    // current schema, which seeds it as applied. These import the frozen pre-0004 one.
    await runWidenMigration({ connection, schemaFile: 'mica.sql', hasPlayers: true, server });
    const widenedEsx = await runWidenMigration({
      connection,
      schemaFile: 'mica.esx.sql',
      hasPlayers: false,
      server
    });
    await runWidenResume({ connection, server, complete: widenedEsx });
    await runWidenQbWithoutKeys({ connection, server });
    await runWidenUnknownFramework({ connection, server });
    await runWidenEsxWithPlayersKeys({ connection, server });

    // MICA-256. Also from the frozen pre-0004 schema, the last one that still has the enum.
    await runRingtoneMigration({ connection, schemaFile: 'mica.sql', hasPlayers: true, server });
    await runRingtoneMigration({
      connection,
      schemaFile: 'mica.esx.sql',
      hasPlayers: false,
      server
    });

    // MICA-165. From the frozen pre-0004 schema, whose DM body and report preview are narrow.
    await runSealedWidthMigration({
      connection,
      schemaFile: 'mica.sql',
      hasPlayers: true,
      server
    });
    await runSealedWidthMigration({
      connection,
      schemaFile: 'mica.esx.sql',
      hasPlayers: false,
      server
    });
    await runSealedWidthRefusesCopy({
      connection,
      schemaFile: 'mica.sql',
      hasPlayers: true,
      server
    });
    await runSealedWidthRefusesCopy({
      connection,
      schemaFile: 'mica.esx.sql',
      hasPlayers: false,
      server
    });

    // MICA-300. From the frozen pre-0004 schema too: the qb file there still has the keys.
    await runPlayersKeysMigration({ connection, schemaFile: 'mica.sql', hasPlayers: true, server });
    await runPlayersKeysMigration({
      connection,
      schemaFile: 'mica.esx.sql',
      hasPlayers: false,
      server
    });
    await runReimportOverOldSchema({ connection, server });
    // MICA-344. The oldest schema an owner can still hold, re-imported under the new names.
    await runReimportOverFlattenedBaseline({ connection, server });
    await runApplyWidensEsxWithPlayersKeys({ connection, server });

    // MICA-301. A re-import records only what an import created; apply runs the rest.
    await runReimportRunsMigrations({
      connection,
      schemaFile: 'mica.sql',
      hasPlayers: true,
      server
    });
    await runReimportRunsMigrations({
      connection,
      schemaFile: 'mica.esx.sql',
      hasPlayers: false,
      server
    });
    await runReimportWithoutLedger({ connection, server });
    await runFreshImportSeeds({ connection, schemaFile: 'mica.sql', hasPlayers: true, server });
    await runFreshImportSeeds({
      connection,
      schemaFile: 'mica.esx.sql',
      hasPlayers: false,
      server
    });

    // MICA-388. `micaschema apply` creates missing tables, on both shapes, over a current
    // ledger and over an empty one.
    for (const ledger of [true, false]) {
      await runApplyCreatesMissingTables({
        connection,
        schemaFile: 'mica.sql',
        hasPlayers: true,
        server,
        ledger
      });
      await runApplyCreatesMissingTables({
        connection,
        schemaFile: 'mica.esx.sql',
        hasPlayers: false,
        server,
        ledger
      });
    }

    // MICA-389. A half-created database, finished by `micaschema apply` alone, on both shapes.
    await runApplyFinishesHalfCreated({
      connection,
      schemaFile: 'mica.sql',
      hasPlayers: true,
      server
    });
    await runApplyFinishesHalfCreated({
      connection,
      schemaFile: 'mica.esx.sql',
      hasPlayers: false,
      server
    });

    if (checksRun < MINIMUM_CHECKS) {
      throw new Error(
        `only ${checksRun} checks ran, fewer than the ${MINIMUM_CHECKS} expected. Something ` +
          'returned early — treat this as a failure, not a pass.'
      );
    }

    // MICA-491: a warning the server caught and degraded on still fails the run.
    assertNoRecordedWarningFailures();

    if (EXTERNAL_DB) {
      console.log(`\nAll ${checksRun} checks passed.`);
    } else {
      console.log(`\nAll ${checksRun} checks passed against ${IMAGE}.`);
    }
  } finally {
    if (connection) await connection.end().catch(() => {});
    if (container) stopContainer(container.id);
  }
};

main().catch((error) => {
  console.error(`\nmigration harness FAILED: ${error.message}`);
  // MICA-491: a check that fails because the server swallowed a gate failure (a migration
  // rolled back, a marker not recorded) says only what it expected. Name the warnings here, at
  // exit, never mid-run: a line printed then would land in the server lines a check captures.
  const raised = recordedWarningFailures();
  if (raised.length > 0) {
    console.error(`\nThe warning gate raised ${raised.length} failure(s) during the run:`);
    for (const failure of raised) console.error(`  - ${failure.message.replace(/\n/g, '\n    ')}`);
  }
  console.error('\nNothing here is a pass. Fix the failure or the environment and re-run.');
  process.exit(1);
});
