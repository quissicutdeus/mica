// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import esbuild from 'esbuild';
import { createRuntime } from './lib/fivem-server-runtime.js';
import { IMAGE, ensureStrictSqlMode, openDatabase, step } from './lib/mariadb-harness.js';
import { errorLevelLine, unexpectedFailureLines } from './lib/log-gate.js';
import { assertNoRecordedWarningFailures, recordedWarningFailures } from './lib/warning-gate.js';
import { connectAsOxmysql, createOxmysql } from './lib/oxmysql-shim.js';
import { PNG, runAccessMatrix } from './lib/access-matrix.js';

/**
 * The real net-event handlers, for several players at once, against a real database (MICA-304).
 *
 * Every other suite proves a third of this. The unit tests run the handlers with the database
 * mocked; `test:schema` runs the repositories against MariaDB with no handlers; the in-server
 * suite runs the bundle inside FXServer with nobody connected. Nothing ran a call from one
 * player to another, a text and its push, or a bill paid, through the code a server actually
 * loads and the SQL it actually sends. This does.
 *
 * **What runs is the shipped server, unmodified.** `server/server.ts` is bundled by esbuild as
 * `build/build-bundle.js` bundles it, and imported against a stand-in for the FXServer runtime
 * (`lib/fivem-server-runtime.js`): `onNet`, `on`, `emitNet`, exports, convars and the player
 * natives. A "client" is a source number and a list of identifiers; firing a net event sets
 * `source` as FXServer does and waits for the handler; every `emitNet` is captured, so a push
 * is asserted as the arguments a phone would have been handed. The database is a throwaway
 * MariaDB with the shipped schema imported, reached through an oxmysql stand-in that returns
 * what oxmysql returns (`lib/oxmysql-shim.js`). Nothing in `server/` knows it is under test.
 * One thing rides along that the shipped bundle lacks: MICA-463's schema recorder, imported
 * first, which notes what each contract's input was declared as for the access matrix. Every
 * schema is still the builder's own object and validates as it does in production.
 *
 * **Two shapes.** Standalone (`mica_standalone`, identity from each player's `license:`
 * identifier, `mica.esx.sql`), and qb (`mica.sql`, a seeded `players` table, and a fake qb-core
 * whose `GetCoreObject` hands out player objects carrying money and a job). The qb core is a
 * stand-in the harness writes, not qb-core: it proves what micaOS does with what a qb core
 * answers, not that qb-core answers it.
 *
 * **What this proves:** a call between two players (ring, answer, the same id to both, end,
 * a call-log row each; busy, unreachable, declined); a job line's group ring, first answer
 * winning under a fresh id; a text written and pushed, and withheld from a player who blocked
 * the sender; settings that survive a reconnect on a new server id; an invoice billed by
 * another resource's export, paid (money moving on qb, refused on standalone) and declined;
 * an unauthenticated source refused, a client unable to raise a runtime event, and the rate
 * limit tripping. Then the export and line surface: `CreateCall` answering ok only for a call
 * that rang, and busy, unreachable, blocked and rejected each as such (MICA-276); `micacall`'s
 * console caller, source -1, never addressed (MICA-277); a line hanging up the call it
 * answered, and blocked like a number unless its owner says otherwise (MICA-278); a line told
 * of a player's text and replying into the same thread (MICA-275); `SendMessage` to a player
 * online and offline (MICA-223); qb-phone's mail events (MICA-222); and a player's own data
 * exported and deleted with another's untouched (MICA-168); and a report or a reaction refused,
 * exactly as a missing id is, on a DM, a text or a photo its sender cannot see (MICA-339); a
 * Marketplace buy moving the price once from buyer to seller, two buyers or a buy and the
 * seller's close racing to one winner, every refusal writing nothing, and a failed payment
 * reopening the listing (MICA-521). Last, the cross-citizen access matrix (MICA-464,
 * `lib/access-matrix.js`): every action that takes a row id, generated from the declarations
 * and contracts the server registered, sent by a second
 * citizen against a row the first earned through the shipped handlers, refused with every
 * `mica_*` row unchanged, and paired with the owner or a member doing the same and being
 * answered. qb-phone's `CustomNotification` is a client event with no server half, so it is not
 * here.
 *
 * **What this does not prove, and nothing in this repo can:** the client relay (`client/`)
 * and whether a phone acts on what it is sent; CEF and NUI; voice; a real `GetPlayerIdentifiers`
 * and a real license; FXServer's event loop, its msgpack encoding and its cross-resource
 * function references; a real qb-core, qbx_core or ox_inventory (MICA-304's qbx stack mode on
 * hoth is for that); and two statements racing on oxmysql's pool. What only a live FXServer
 * shows is the in-server suite, MICA-302.
 *
 * **A skip is never a pass.** No Docker is exit 1. Every flow asserts with `check`, and the
 * run fails if fewer than `MINIMUM_CHECKS` ran, so a flow that returns early cannot pass.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const CONTAINER_LABEL = 'mica-endpoints-harness';

let checksRun = 0;
/**
 * What each flow asserts, per shape. Held per flow as well as in total: a flow that stops
 * short fails the run even when another one grew. The group ring has two more on standalone,
 * where another resource's line is registered and its handler is seen being asked.
 */
const FLOW_CHECKS = {
  connect: { standalone: 8, qb: 8 },
  call: { standalone: 33, qb: 33 },
  groupRing: { standalone: 17, qb: 15 },
  text: { standalone: 15, qb: 15 },
  invoice: { standalone: 14, qb: 14 },
  refusals: { standalone: 12, qb: 12 },
  reconnect: { standalone: 8, qb: 8 },
  createCall: { standalone: 25, qb: 25 },
  micacall: { standalone: 15, qb: 15 },
  unreachableTarget: { standalone: 21, qb: 27 },
  confiscatedCall: { standalone: 28, qb: 28 },
  lineCall: { standalone: 22, qb: 22 },
  lineText: { standalone: 13, qb: 13 },
  sendMessage: { standalone: 12, qb: 12 },
  qbMail: { standalone: 10, qb: 10 },
  devices: { standalone: 27, qb: 33 },
  reports: { standalone: 14, qb: 14 },
  moderationPush: { standalone: 12, qb: 12 },
  privacy: { standalone: 30, qb: 30 },
  leftThread: { standalone: 15, qb: 15 },
  inboxPaging: { standalone: 10, qb: 10 },
  instants: { standalone: 6, qb: 6 },
  instantsInbox: { standalone: 9, qb: 9 },
  characterSwitch: { standalone: 0, qb: 18 },
  matrix: { standalone: 8, qb: 8 },
  hodlrJump: { standalone: 14, qb: 22 },
  marketplaceBuy: { standalone: 12, qb: 26 }
};
const MINIMUM_CHECKS = Object.values(FLOW_CHECKS).reduce(
  (sum, perShape) => sum + perShape.standalone + perShape.qb,
  0
);

const check = (label, actual, expected) => {
  checksRun += 1;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${label}\n    expected: ${e}\n    actual:   ${a}`);
  console.log(`    ok  ${label}`);
};

/* ------------------------------------------------------------------ the bundle */

const BUNDLE = path.join(root, 'node_modules', '.cache', 'mica-endpoints-server.mjs');

/**
 * MICA-463's schema recorder, installed before any contract is evaluated: a module of its own,
 * imported first, because an import is evaluated before any statement of the module importing
 * it. It wraps the builders on `s` so the access matrix can read each contract's input shape;
 * every schema is still the builder's own object and validates exactly as it does in production
 * (`server/__tests__/schemaShapes.ts`).
 */
const RECORD_SHAPES = {
  name: 'mica-record-shapes',
  setup(build) {
    build.onResolve({ filter: /^mica-record-shapes$/ }, () => ({
      path: 'mica-record-shapes',
      namespace: 'mica-record-shapes'
    }));
    build.onLoad({ filter: /.*/, namespace: 'mica-record-shapes' }, () => ({
      contents: [
        `import { s } from '${root}/shared/schema.ts';`,
        `import { recordSchemaShapes } from '${root}/server/__tests__/schemaShapes.ts';`,
        'recordSchemaShapes(s);'
      ].join('\n'),
      resolveDir: root,
      loader: 'ts'
    }));
  }
};

/**
 * `server/server.ts`, bundled with `build/build-bundle.js`'s options for the server target, as
 * an ES module rather than a script: Node gives a CommonJS module its own `exports`, which
 * would shadow the global FXServer provides. `shared/rpc.ts` rides along so the harness names
 * request and reply events with the same functions the client does, and the two number caches'
 * test seams so a flow can forget them the way a restart does (MICA-439).
 */
const buildBundle = async () => {
  step('bundling server/server.ts');
  await esbuild.build({
    stdin: {
      contents: [
        // First, so every contract is built by a recorded `s` (see `RECORD_SHAPES`).
        `import 'mica-record-shapes';`,
        `import '${root}/server/server.ts';`,
        `export { requestEventFor, responseEventFor } from '${root}/shared/rpc.ts';`,
        `export { __resetPhoneNumberState } from '${root}/server/services/PhoneNumbers.ts';`,
        `export { __resetAssignedNumbers } from '${root}/server/lib/phoneNumbers.ts';`,
        // What the access matrix derives its cases from (MICA-464).
        `export { declaredServices } from '${root}/server/lib/defineService.ts';`,
        `export { registeredCustomActions } from '${root}/server/lib/services.ts';`,
        `export { dispatcherFor } from '${root}/server/lib/ServiceEndpoint.ts';`,
        `export { contractFor } from '${root}/shared/contract.ts';`,
        `export { shapeOf, synthesize } from '${root}/server/__tests__/schemaShapes.ts';`,
        `export { __resetRateLimits } from '${root}/server/lib/rateLimit.ts';`,
        // So the matrix can quiesce Battery's wall-clock tick before it diffs the tables.
        `export { __resetBatteryState } from '${root}/server/services/Battery.ts';`,
        // So the matrix can start a crash round that cannot bust under its control (MICA-490).
        `export { __setCrashDrawForTests } from '${root}/server/services/Casino.ts';`,
        // MICA-512: the declared notes repository, so `findById` is read as the server reads it.
        `export { notes } from '${root}/server/services/Notes.ts';`,
        // MICA-521: so a flow can export a player's data after the privacy flow spent the limit.
        `export { __resetPrivacyLimits } from '${root}/server/services/Privacy.ts';`
      ].join('\n'),
      resolveDir: root,
      loader: 'ts'
    },
    bundle: true,
    platform: 'node',
    target: 'node22',
    charset: 'utf8',
    format: 'esm',
    outfile: BUNDLE,
    logLevel: 'warning',
    plugins: [RECORD_SHAPES]
  });
};

/* ------------------------------------------------------------------ fixtures */

const PLAYERS_TABLE = `
CREATE TABLE IF NOT EXISTS players (
    citizenid varchar(50) NOT NULL,
    charinfo text DEFAULT NULL,
    PRIMARY KEY (citizenid)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;`;

/**
 * The people. Sources 1 and 2 are the two players every flow is about; 4 is a third who
 * calls the job line, since a line never rings its own caller; 3 is connected and cannot be
 * named — no identifiers on standalone, no loaded character on qb.
 */
const PEOPLE = {
  1: {
    name: 'Alice Test',
    license: 'license:' + 'a1'.repeat(20),
    citizenid: 'CIT_A',
    phone: '5550001',
    bank: 1000,
    job: 'police'
  },
  2: {
    name: 'Bob Test',
    license: 'license:' + 'b2'.repeat(20),
    citizenid: 'CIT_B',
    phone: '5550002',
    bank: 500,
    job: 'police'
  },
  4: {
    name: 'Dana Test',
    license: 'license:' + 'd4'.repeat(20),
    citizenid: 'CIT_D',
    phone: '5550004',
    bank: 100,
    job: 'unemployed'
  }
};
const NOBODY = 3;

/**
 * A qb core, as far as micaOS reads one: `GetCoreObject().Functions.GetPlayer` and
 * `GetQBPlayers`, player objects with `PlayerData` (citizenid, charinfo, money, job) and the
 * `Functions` micaOS calls. Money moves for real here, so a paid invoice changes two balances.
 */
const createQbCore = () => {
  const loaded = new Map();
  const items = new Map();
  /** What each held item carries in its `info`, which micaOS never reads (MICA-438). */
  const infos = new Map();
  /**
   * Money calls the framework refuses, by citizenid: `'remove'`, `'add'`, or both (MICA-521). A
   * real core refuses a debit or a credit for its own reasons; this is how a flow makes one.
   */
  const refusing = new Map();
  const core = {
    Functions: {
      GetPlayer: (src) => loaded.get(Number(src)) ?? null,
      GetQBPlayers: () => Object.fromEntries(loaded),
      CreateUseableItem: () => {}
    }
  };
  const playerFor = (src, person) => {
    const PlayerData = {
      source: src,
      citizenid: person.citizenid,
      charinfo: { firstname: person.name.split(' ')[0], lastname: 'Test', phone: person.phone },
      money: { bank: person.bank, cash: 0 },
      job: { name: person.job, label: person.job, onduty: true, grade: { name: 'one', level: 0 } },
      metadata: {}
    };
    return {
      PlayerData,
      Functions: {
        // What a qb player answers for an item (MICA-264's tablet gate): qb-core's item table,
        // with the slot it sits in and its `info`, as qb-core answers it. micaOS counts the
        // `amount` and reads nothing else (MICA-438). Nobody holds anything unless a flow puts
        // it in `items`, so an unset item convar is the only gate in use.
        GetItemByName: (name) => {
          const key = `${person.citizenid}:${name}`;
          const amount = items.get(key) ?? 0;
          return amount > 0 ? { name, amount, slot: 1, info: infos.get(key) ?? {} } : null;
        },
        GetMoney: (type) => PlayerData.money[type],
        RemoveMoney: (type, amount) => {
          if (refusing.get(person.citizenid)?.has('remove')) return false;
          if (PlayerData.money[type] < amount) return false;
          PlayerData.money[type] -= amount;
          return true;
        },
        AddMoney: (type, amount) => {
          if (refusing.get(person.citizenid)?.has('add')) return false;
          PlayerData.money[type] += amount;
          return true;
        },
        SetMetaData: (key, value) => {
          PlayerData.metadata[key] = value;
        },
        SetPlayerData: (key, value) => {
          PlayerData[key] = value;
        },
        SetJobDuty: (onDuty) => {
          PlayerData.job.onduty = onDuty;
        }
      }
    };
  };
  return {
    resource: { GetCoreObject: () => core },
    load: (src, person) => {
      const player = playerFor(src, person);
      loaded.set(src, player);
      return player;
    },
    unload: (src) => loaded.delete(src),
    give: (person, name, amount, info) => {
      items.set(`${person.citizenid}:${name}`, amount);
      if (info) infos.set(`${person.citizenid}:${name}`, info);
    },
    bank: (src) => loaded.get(src)?.PlayerData.money.bank,
    /** Set a loaded character's bank balance, as an admin command on a real core would. */
    setBank: (src, amount) => {
      loaded.get(src).PlayerData.money.bank = amount;
    },
    /** Make the core refuse `calls` (`['remove']`, `['add']`) for this person; none to stop. */
    refuse: (person, calls = []) => refusing.set(person.citizenid, new Set(calls))
  };
};

/* ------------------------------------------------------------------ one shape */

/**
 * A fresh database with the shipped schema, a fresh runtime, and a fresh copy of the bundle
 * imported into it — module state included, so nothing one shape did is visible to the next.
 */
const startShape = async ({ db, kind }) => {
  const database = `mica_endpoints_${kind}`;
  const schemaFile = kind === 'qb' ? 'mica.sql' : 'mica.esx.sql';
  const admin = db.connection;

  step(`${kind}: ${schemaFile} into \`${database}\``);
  await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
  await admin.query(`CREATE DATABASE \`${database}\``);
  await admin.changeUser({ database });
  if (kind === 'qb') {
    await admin.query(PLAYERS_TABLE);
    for (const person of Object.values(PEOPLE)) {
      await admin.query('INSERT INTO players (citizenid, charinfo) VALUES (?, ?)', [
        person.citizenid,
        JSON.stringify({
          firstname: person.name.split(' ')[0],
          lastname: 'Test',
          phone: person.phone
        })
      ]);
    }
  }
  await admin.query(fs.readFileSync(path.join(root, schemaFile), 'utf8'));

  const ox = await connectAsOxmysql(db.config, database);
  // MICA-488: the session every query of the shipped server runs on. oxmysql sets no
  // sql_mode, so a real server inherits MariaDB's strict default here — and a lax session
  // would hide an ERROR 1292 the way the prune's ISO string once did.
  await ensureStrictSqlMode(ox, `the oxmysql session under test (${kind})`);
  const shim = createOxmysql(ox);
  const qb = kind === 'qb' ? createQbCore() : null;
  const runtime = createRuntime({
    root,
    convars: kind === 'standalone' ? { mica_standalone: '1' } : {},
    // The resources this server can see: the database, the two that call micaOS's exports in
    // the flows below, and on qb the core.
    resources: {
      oxmysql: shim.oxmysql,
      fake_dispatch: {},
      fake_billing: {},
      fake_cab: {},
      fake_bank: {},
      fake_other: {},
      ...(qb ? { 'qb-core': qb.resource } : {})
    }
  });
  runtime.install();

  let restarts = 0;
  let bundle = await import(`file://${BUNDLE}?shape=${kind}`);

  /**
   * Wait until the handlers' work is done: no statement in flight and no short timer pending,
   * for several turns of the event loop. Handlers write fire-and-forget (a call-log row, a push after a write), and an
   * assertion made before those land would be about a moment nobody can observe in game.
   */
  const settle = async () => {
    const deadline = Date.now() + 10_000;
    let quiet = 0;
    while (quiet < 5) {
      if (Date.now() > deadline) throw new Error('the server never went quiet within 10s');
      await new Promise((resolve) => setImmediate(resolve));
      quiet = shim.idle() && !runtime.shortTimerPending() ? quiet + 1 : 0;
    }
  };

  let nextCb = 0;
  /**
   * A NUI round trip as the client relay makes it: `emitNet(request, cbId, data[, device])`,
   * then the reply on the derived response event for this source and this callback id.
   */
  const call = async (src, service, action, data, ...device) => {
    const cbId = `endpoints-${++nextCb}`;
    const mark = runtime.sent.length;
    // MICA-264: a request's optional third argument names the device it speaks for. `device`
    // is a rest list so that "absent", which means the phone, is told apart from `undefined`.
    const ran = await runtime.fire(
      src,
      bundle.requestEventFor(service, action),
      cbId,
      data,
      ...device
    );
    await settle();
    if (ran === 0) throw new Error(`nothing handles ${service}:${action}`);
    const reply = runtime
      .since(mark)
      .find(
        (m) =>
          m.event === bundle.responseEventFor(service, action) &&
          m.target === src &&
          m.args[0] === cbId
      );
    if (!reply) throw new Error(`${service}:${action} from ${src} was never answered`);
    return reply.args[1];
  };

  /** A client's raw `TriggerServerEvent`, and what the server sent back to anyone because of it. */
  const fire = async (src, event, ...args) => {
    const mark = runtime.sent.length;
    const ran = await runtime.fire(src, event, ...args);
    await settle();
    return { ran, sent: runtime.since(mark) };
  };

  /** A runtime- or framework-raised event, and what it sent. */
  const raise = async (work) => {
    const mark = runtime.sent.length;
    await work();
    await settle();
    return runtime.since(mark);
  };

  /** Another resource calling one of micaOS's exports: its answer, and what it sent. */
  const invoke = async (invoker, name, ...args) => {
    const mark = runtime.sent.length;
    const result = await runtime.callExport(invoker, name, ...args);
    await settle();
    return { result, sent: runtime.since(mark) };
  };

  const connect = (src, person) =>
    raise(async () => {
      if (kind === 'standalone') {
        runtime.addPlayer(src, {
          name: person.name,
          identifiers: [person.license, `ip:127.0.0.${src}`]
        });
        await runtime.raise(src, 'playerJoining', '0');
      } else {
        runtime.addPlayer(src, { name: person.name, identifiers: [person.license] });
        const player = qb.load(src, person);
        await runtime.local('QBCore:Server:PlayerLoaded', player);
      }
    });

  const disconnect = (src) =>
    raise(async () => {
      await runtime.raise(src, 'playerDropped', 'Exiting');
      runtime.removePlayer(src);
      qb?.unload(src);
    });

  /** The citizenid a person's rows are keyed on in this shape. */
  const citizenOf = (person) => (kind === 'standalone' ? person.license : person.citizenid);

  const rows = async (sql, params = []) => (await admin.query(sql, params))[0];

  /**
   * A block, seeded as a row (MICA-414). The blocklist has no NUI route that writes any more,
   * so the scenarios that prove a block is *enforced* put one in the table, as the screen
   * that used to will again. Returns the row id; `person` is the PEOPLE entry, since a person's
   * source moves on a reconnect and their rows do not.
   */
  const blockRow = async (person, number) =>
    (
      await admin.query('INSERT INTO `mica_blocklist` (`citizenid`, `number`) VALUES (?, ?)', [
        citizenOf(person),
        number
      ])
    )[0].insertId;

  /** Lifts a block the way the old delete did: a soft delete. True if a row was lifted. */
  const unblockRow = async (id) =>
    (await admin.query("UPDATE `mica_blocklist` SET `status` = 'deleted' WHERE `id` = ?", [id]))[0]
      .affectedRows === 1;

  const numberOf = async (person) =>
    (
      await rows(
        "SELECT `number` FROM `mica_phone_numbers` WHERE `citizenid` = ? AND `status` = 'active' ORDER BY `id` DESC LIMIT 1",
        [citizenOf(person)]
      )
    )[0]?.number ?? null;

  await raise(() => runtime.local('onResourceStart', 'mica'));

  return {
    kind,
    runtime,
    qb,
    /** The bundle as currently loaded; a restart replaces it. */
    bundle: () => bundle,
    call,
    fire,
    raise,
    invoke,
    connect,
    disconnect,
    citizenOf,
    numberOf,
    blockRow,
    unblockRow,
    rows,
    /**
     * A statement on the oxmysql session itself, the one every query of the shipped server runs
     * on, answered through its `typeCast` — for a flow that sets that session's time zone
     * (MICA-489). Only between steps, after `settle`: nothing of the server's is in flight.
     */
    oxSession: async (sql, params = []) => (await ox.query(sql, params))[0],
    settle,
    /**
     * Forget what this process knows of every number — the sync's per-phone cache and the
     * citizen-to-number maps — as a restart would, with nothing else touched (MICA-439). The
     * next sync has to read the table.
     */
    forgetNumbers: () => {
      bundle.__resetPhoneNumberState();
      bundle.__resetAssignedNumbers();
    },
    /**
     * A resource restart with the players still connected: every handler the old bundle
     * registered goes, a fresh copy of the bundle is imported (its module state empty, as a
     * restarted resource's is), and `onResourceStart` is raised. The framework's characters, the
     * connected players and the database are untouched, because a restart does not touch them.
     * The old copy's timers keep running; they only read state nothing asserts on afterwards.
     */
    restart: async () => {
      runtime.handlers.clear();
      runtime.netSafe.clear();
      runtime.commands.clear();
      restarts += 1;
      bundle = await import(`file://${BUNDLE}?shape=${kind}&restart=${restarts}`);
      await raise(() => runtime.local('onResourceStart', 'mica'));
    },
    stop: async () => {
      await ox.end().catch(() => {});
      runtime.shutdown();
    }
  };
};

/** Every message in `sent` with this event, to this source. */
const to = (sent, event, target) => sent.filter((m) => m.event === event && m.target === target);
const events = (sent) => sent.map((m) => `${m.target} ${m.event}`);

const INCOMING = 'mica:client:phone:incoming';
const ACCEPTED = 'mica:client:phone:accepted';
const ENDED = 'mica:client:phone:ended';
const FAILED = 'mica:client:phone:failed';
const NOTIFY = 'mica:client:shell:notify';
const RECEIVED = 'mica:client:messages:received';
const APP_EVENT = 'mica:client:shell:appEvent';

/* ------------------------------------------------------------------ the flows */

/** Everyone connects; each is issued a number and told to re-read their settings. */
const runConnect = async (shape) => {
  step(`${shape.kind}: three players connect, and one nobody can name`);
  const numbers = {};
  for (const [src, person] of Object.entries(PEOPLE)) {
    const sent = await shape.connect(Number(src), person);
    numbers[src] = await shape.numberOf(person);
    check(
      `${shape.kind}: source ${src} is told to re-read its settings on connect`,
      to(sent, 'mica:client:settings:rehydrate', Number(src)).length,
      1
    );
  }
  if (shape.kind === 'qb') {
    // A qb core issued these; micaOS adopts the framework's number rather than minting one.
    check(`${shape.kind}: each player keeps the number the framework issued`, numbers, {
      1: PEOPLE[1].phone,
      2: PEOPLE[2].phone,
      4: PEOPLE[4].phone
    });
  } else {
    check(
      `${shape.kind}: each player is issued a number of their own`,
      Object.values(numbers).every((n) => typeof n === 'string' && n.length > 0) &&
        new Set(Object.values(numbers)).size === 3,
      true
    );
  }

  // Source 3 is connected and cannot be named: no identifiers, or no character loaded.
  shape.runtime.addPlayer(NOBODY, { name: 'Nobody', identifiers: [] });
  const nobody = await shape.raise(() => shape.runtime.raise(NOBODY, 'playerJoining', '0'));
  // On standalone the join itself is the "loaded" event, so the subscribers run and push
  // their no-character defaults: nothing read from any row (`Battery.ts`'s 100, two empty
  // rehydrates). On qb no character loads, so nothing fires at all.
  check(
    `${shape.kind}: an unnameable source is pushed defaults and no data on connect`,
    nobody.map((m) => [m.target, m.event, m.args]).sort(),
    shape.kind === 'standalone'
      ? [
          [NOBODY, 'mica:client:battery:set', [100]],
          [NOBODY, 'mica:client:settings:rehydrate', []],
          [NOBODY, 'mica:client:shell:rehydrate', []]
        ]
      : []
  );
  check(
    `${shape.kind}: an unnameable source is issued no number`,
    (await shape.rows('SELECT COUNT(*) AS n FROM `mica_phone_numbers`'))[0].n,
    3
  );

  // `playerJoining` is the runtime's, registered with `on`: a client cannot raise it.
  const forged = await shape.fire(1, 'playerJoining', '0');
  check(`${shape.kind}: a client cannot raise playerJoining`, forged.ran, 0);
  check(`${shape.kind}: and the forged event pushed nothing`, events(forged.sent), []);
  return numbers;
};

/** A call from 1 to 2: ring, answer, end, and the three ways a call does not connect. */
const runCall = async (shape, numbers) => {
  const { kind } = shape;
  const A = PEOPLE[1];
  const B = PEOPLE[2];
  const callLog = async (person) =>
    await shape.rows(
      'SELECT `kind`, `number`, `duration` FROM `mica_phone_call_log` WHERE `citizenid` = ? ORDER BY `id`',
      [shape.citizenOf(person)]
    );

  step(`${kind}: 1 calls 2, 2 answers, 1 hangs up`);
  const start = await shape.fire(1, 'mica:server:phone:start', numbers[2]);
  const incoming = to(start.sent, INCOMING, 2);
  check(`${kind}: 2 is rung once`, incoming.length, 1);
  check(`${kind}: the ring says who is calling`, incoming[0]?.args[0]?.from, numbers[1]);
  check(`${kind}: and nobody else hears of it`, events(start.sent), [`2 ${INCOMING}`]);
  const callId = incoming[0]?.args[0]?.callId;

  const answer = await shape.fire(2, 'mica:server:phone:answer');
  const accepted = (src) => to(answer.sent, ACCEPTED, src).map((m) => m.args[0].callId);
  check(`${kind}: the caller is told it connected, under the ringing id`, accepted(1), [callId]);
  check(`${kind}: so is the callee, under the same id`, accepted(2), [callId]);
  check(`${kind}: nothing else is sent on answer`, answer.sent.length, 2);

  const end = await shape.fire(1, 'mica:server:phone:end');
  check(`${kind}: the caller is told it ended`, to(end.sent, ENDED, 1).length, 1);
  check(`${kind}: so is the callee`, to(end.sent, ENDED, 2).length, 1);
  const aLog = await callLog(A);
  const bLog = await callLog(B);
  check(
    `${kind}: the caller has an outgoing row to the callee`,
    aLog.map((r) => [r.kind, r.number]),
    [['outgoing', numbers[2]]]
  );
  check(
    `${kind}: the callee has an incoming row from the caller`,
    bLog.map((r) => [r.kind, r.number]),
    [['incoming', numbers[1]]]
  );
  check(
    `${kind}: both rows carry a duration`,
    [...aLog, ...bLog].every((r) => Number.isInteger(r.duration) && r.duration >= 0),
    true
  );

  step(`${kind}: 2 is ringing when 4 calls them — busy`);
  await shape.fire(1, 'mica:server:phone:start', numbers[2]);
  const busy = await shape.fire(4, 'mica:server:phone:start', numbers[2]);
  check(`${kind}: the second caller is told it failed`, to(busy.sent, FAILED, 4).length, 1);
  check(
    `${kind}: with 'Line busy'`,
    to(busy.sent, NOTIFY, 4).map((m) => m.args[0].key),
    ['server.phone.lineBusy']
  );
  check(`${kind}: and 2 is not rung a second time`, to(busy.sent, INCOMING, 2).length, 0);

  step(`${kind}: 2 declines`);
  const decline = await shape.fire(2, 'mica:server:phone:end');
  check(
    `${kind}: the caller is told the declined call ended`,
    to(decline.sent, ENDED, 1).length,
    1
  );
  check(`${kind}: so is the one who declined`, to(decline.sent, ENDED, 2).length, 1);
  check(
    `${kind}: the caller logs an outgoing row`,
    (await callLog(A)).map((r) => [r.kind, r.number, r.duration]).slice(1),
    [['outgoing', numbers[2], 0]]
  );
  check(
    `${kind}: the callee logs it as missed`,
    (await callLog(B)).map((r) => [r.kind, r.number, r.duration]).slice(1),
    [['missed', numbers[1], 0]]
  );
  check(
    `${kind}: the busy caller logged nothing for a call that never rang`,
    (await callLog(PEOPLE[4])).length,
    0
  );

  step(`${kind}: 1 calls a number nobody holds`);
  const nowhere = await shape.fire(1, 'mica:server:phone:start', '5559999');
  check(`${kind}: the caller is told it failed`, to(nowhere.sent, FAILED, 1).length, 1);
  check(
    `${kind}: with 'Number unavailable'`,
    to(nowhere.sent, NOTIFY, 1).map((m) => m.args[0].key),
    ['server.phone.numberUnavailable']
  );
  check(`${kind}: and nobody is rung`, to(nowhere.sent, INCOMING, 2).length, 0);
  check(
    `${kind}: the caller logs an outgoing row to the number`,
    (await callLog(A)).map((r) => [r.kind, r.number]).slice(2),
    [['outgoing', '5559999']]
  );

  step(`${kind}: 1 calls 2 when 2 has blocked 1 — indistinguishable from nobody`);
  const blocked = await shape.blockRow(PEOPLE[2], numbers[1]);
  check(`${kind}: 2's block is written`, typeof blocked, 'number');
  const refused = await shape.fire(1, 'mica:server:phone:start', numbers[2]);
  check(`${kind}: 2 is not rung`, to(refused.sent, INCOMING, 2).length, 0);
  check(
    `${kind}: the caller sees exactly what an unheld number shows`,
    events(refused.sent),
    events(nowhere.sent)
  );
  check(
    `${kind}: with the same message`,
    to(refused.sent, NOTIFY, 1).map((m) => m.args[0].key),
    ['server.phone.numberUnavailable']
  );
  check(
    `${kind}: and the same kind of row`,
    (await callLog(A)).map((r) => [r.kind, r.number]).slice(3),
    [['outgoing', numbers[2]]]
  );
  const unblocked = await shape.unblockRow(blocked);
  check(`${kind}: 2 lifts the block`, unblocked, true);

  // The generic `uniqueAfterDelete: 'revive'` check that stood here (block, lift, block the same
  // number again, MICA-318/321) went with the blocklist's generic create and delete
  // (MICA-414): nothing inserts a blocklist row through a handler now. Battery's and Hodlr's
  // 'revive' is not reached through a handler in this harness either; the two-statement revive
  // is proved on a real MariaDB by `runReviveVariant` in `test-schema.js`, through their
  // declared repositories.

  step(`${kind}: 1 calls themselves`);
  const self = await shape.fire(1, 'mica:server:phone:start', numbers[1]);
  check(
    `${kind}: is refused as busy`,
    to(self.sent, NOTIFY, 1).map((m) => m.args[0].key),
    ['server.phone.busy']
  );
  check(`${kind}: and is told it failed`, to(self.sent, FAILED, 1).length, 1);

  step(`${kind}: 2 answers a call nobody placed`);
  const stray = await shape.fire(2, 'mica:server:phone:answer');
  check(`${kind}: nothing is sent`, events(stray.sent), []);
  check(
    `${kind}: and no call-log rows were written beyond the six above`,
    (await shape.rows('SELECT COUNT(*) AS n FROM `mica_phone_call_log`'))[0].n,
    6
  );
};

const LINE = { number: '5550911', label: 'Dispatch' };

/**
 * MICA-307's group ring: a line whose staff are 1 and 2, called by 4. On qb it is a real
 * `mica_job_lines` entry, and 1 and 2 are staff because the qb core says they hold the job
 * on duty. Standalone has no jobs, so the same ring is asked for by another resource's line
 * through `RegisterNumber`, whose `onCall` answers `ring` — the verdict a job line's own
 * handler gives — and the part under test, `Phone.ts`'s ring, is the same code either way.
 */
const runGroupRing = async (shape, numbers) => {
  const { kind } = shape;
  const asked = [];
  if (kind === 'qb') {
    shape.runtime.setConvar(
      'mica_job_lines',
      JSON.stringify([{ number: LINE.number, label: LINE.label, jobs: ['police'] }])
    );
  } else {
    const registered = await shape.runtime.callExport(
      'fake_dispatch',
      'RegisterNumber',
      LINE.number,
      {
        label: LINE.label,
        onCall: (incoming) => {
          asked.push(incoming);
          return { action: 'ring', sources: [1, 2] };
        }
      }
    );
    check(`${kind}: another resource registers the line`, registered, { ok: true });
  }
  const callLogCount = async (person) =>
    (
      await shape.rows('SELECT COUNT(*) AS n FROM `mica_phone_call_log` WHERE `citizenid` = ?', [
        shape.citizenOf(person)
      ])
    )[0].n;
  const aRowsBefore = await callLogCount(PEOPLE[1]);

  step(`${kind}: 4 calls the line, and both staff ring`);
  const dial = await shape.fire(4, 'mica:server:phone:start', LINE.number);
  const rings = [1, 2].map((src) => to(dial.sent, INCOMING, src).map((m) => m.args[0]));
  check(
    `${kind}: each of the staff is rung once`,
    rings.map((r) => r.length),
    [1, 1]
  );
  const ringId = rings[0][0]?.callId;
  check(`${kind}: both under one call id`, rings[1][0]?.callId, ringId);
  check(`${kind}: from the caller, on the line`, rings[0][0], {
    from: numbers[4],
    callId: ringId,
    line: LINE
  });
  check(
    `${kind}: the caller is told nothing until somebody answers`,
    to(dial.sent, ACCEPTED, 4),
    []
  );
  if (kind === 'standalone') {
    check(`${kind}: the line's handler was asked once, with the caller and the call id`, asked, [
      { from: numbers[4], source: 4, callId: ringId }
    ]);
  }

  step(`${kind}: 2 answers first`);
  const answer = await shape.fire(2, 'mica:server:phone:answer');
  const acceptedId = (src) => to(answer.sent, ACCEPTED, src).map((m) => m.args[0].callId);
  const callId = acceptedId(4)[0];
  check(`${kind}: the caller and the winner are told it connected, under one id`, acceptedId(2), [
    callId
  ]);
  check(`${kind}: which is not the id the losers were rung with`, callId !== ringId, true);
  check(`${kind}: the other phone stops ringing`, to(answer.sent, ENDED, 1).length, 1);
  check(`${kind}: and is never told the call connected`, acceptedId(1), []);

  const late = await shape.fire(1, 'mica:server:phone:answer');
  check(`${kind}: a second answer takes nothing`, events(late.sent), []);

  step(`${kind}: the caller hangs up`);
  const end = await shape.fire(4, 'mica:server:phone:end');
  check(
    `${kind}: the caller and the winner are told it ended`,
    [to(end.sent, ENDED, 4).length, to(end.sent, ENDED, 2).length],
    [1, 1]
  );
  const lastRow = async (person) =>
    (
      await shape.rows(
        'SELECT `kind`, `number` FROM `mica_phone_call_log` WHERE `citizenid` = ? ORDER BY `id` DESC LIMIT 1',
        [shape.citizenOf(person)]
      )
    )[0];
  check(`${kind}: the caller logs an outgoing row to the line`, await lastRow(PEOPLE[4]), {
    kind: 'outgoing',
    number: LINE.number
  });
  check(`${kind}: the winner logs an incoming row from the caller`, await lastRow(PEOPLE[2]), {
    kind: 'incoming',
    number: numbers[4]
  });
  check(`${kind}: the loser logs nothing`, await callLogCount(PEOPLE[1]), aRowsBefore);

  step(`${kind}: every staff phone is busy`);
  await shape.fire(1, 'mica:server:phone:start', numbers[2]);
  const nobodyFree = await shape.fire(4, 'mica:server:phone:start', LINE.number);
  check(
    `${kind}: nobody is rung`,
    to(nobodyFree.sent, INCOMING, 1).length + to(nobodyFree.sent, INCOMING, 2).length,
    0
  );
  check(
    `${kind}: and the caller sees an unheld number, not 'busy'`,
    to(nobodyFree.sent, NOTIFY, 4).map((m) => m.args[0].key),
    ['server.phone.numberUnavailable']
  );
  await shape.fire(1, 'mica:server:phone:end');
};

/** A text from 1 to 2: written, pushed to 2; and withheld from 2's phone once 2 blocks 1. */
const runText = async (shape, numbers) => {
  const { kind } = shape;
  step(`${kind}: 1 starts a thread with 2's number and texts it`);
  const thread = await shape.call(1, 'conversations', 'create', { phone: numbers[2] });
  check(`${kind}: the thread is created`, typeof thread?.id, 'number');

  const mark = shape.runtime.sent.length;
  const sent = await shape.call(1, 'messages', 'send', {
    conversation_id: thread.id,
    message: 'hello from 1'
  });
  check(`${kind}: the sender is answered with the stored row`, typeof sent?.id, 'number');
  const [row] = await shape.rows(
    'SELECT `citizenid`, `conversation_id`, `message` FROM `mica_messages` WHERE `id` = ?',
    [sent.id]
  );
  check(`${kind}: the row is written, owned by the sender`, row, {
    citizenid: shape.citizenOf(PEOPLE[1]),
    conversation_id: thread.id,
    message: 'hello from 1'
  });
  const pushes = shape.runtime.since(mark, (m) => m.event === RECEIVED);
  check(
    `${kind}: the text is pushed to 2 and nobody else`,
    pushes.map((m) => m.target),
    [2]
  );
  const push = pushes[0]?.args[0];
  check(
    `${kind}: the push carries the thread, the text and the number, never the sender's name or citizenid`,
    {
      conversation_id: push?.conversation_id,
      message: push?.message,
      phone: push?.phone,
      senderName: push?.senderName,
      row: push?.row?.id,
      rowCitizenid: push?.row?.citizenid,
      mine: push?.row?.mine
    },
    {
      // MICA-339: a player's real name and citizenid never reach another player; the
      // reader names the sender from their own contacts, else the number.
      conversation_id: thread.id,
      message: 'hello from 1',
      phone: numbers[1],
      senderName: undefined,
      row: sent.id,
      rowCitizenid: undefined,
      mine: false
    }
  );

  const page = await shape.call(2, 'messages', 'get', { conversation_id: thread.id });
  check(
    `${kind}: 2 reads it in the thread`,
    page?.rows?.map((m) => m.message),
    ['hello from 1']
  );
  const outsider = await shape.call(4, 'messages', 'get', { conversation_id: thread.id });
  check(`${kind}: 4, not in the thread, is refused it`, typeof outsider?.error, 'string');
  check(`${kind}: and is shown no rows`, outsider?.rows, undefined);

  step(`${kind}: 1 blocks 2, and 2 texts`);
  const block = await shape.blockRow(PEOPLE[1], numbers[2]);
  check(`${kind}: 1's block is written`, typeof block, 'number');
  const mark2 = shape.runtime.sent.length;
  const second = await shape.call(2, 'messages', 'send', {
    conversation_id: thread.id,
    message: 'are you there'
  });
  check(`${kind}: the send still succeeds`, typeof second?.id, 'number');
  check(
    `${kind}: the row is still written`,
    (await shape.rows('SELECT `message` FROM `mica_messages` WHERE `id` = ?', [second.id]))[0]
      ?.message,
    'are you there'
  );
  check(
    `${kind}: and nothing is pushed to 1`,
    shape.runtime.since(mark2, (m) => m.event === RECEIVED).length,
    0
  );

  step(`${kind}: 1 unblocks 2, and 2 texts again`);
  check(`${kind}: the block is lifted`, await shape.unblockRow(block), true);
  const mark3 = shape.runtime.sent.length;
  await shape.call(2, 'messages', 'send', { conversation_id: thread.id, message: 'yes' });
  check(
    `${kind}: the text is pushed to 1, in the same thread`,
    shape.runtime
      .since(mark3, (m) => m.event === RECEIVED)
      .map((m) => [m.target, m.args[0].conversation_id, m.args[0].message]),
    [[1, thread.id, 'yes']]
  );
  const again = await shape.call(1, 'conversations', 'create', { phone: numbers[2] });
  check(`${kind}: starting the thread again finds the same one`, again?.id, thread.id);
};

/**
 * MICA-240: another resource bills 1 through `SendInvoice`, payable to 2. On qb money moves
 * between the two players; standalone has no money, so the same tap is refused and the
 * invoice stays open.
 */
const runInvoice = async (shape) => {
  const { kind } = shape;
  const A = shape.citizenOf(PEOPLE[1]);
  const B = shape.citizenOf(PEOPLE[2]);
  const told = [];
  const bill = (amount, memo) =>
    shape.runtime.callExport('fake_billing', 'SendInvoice', A, {
      from: 'Los Santos Customs',
      amount,
      memo,
      payee: B,
      onPaid: (invoice) => told.push(['paid', invoice.id]),
      onDeclined: (invoice) => told.push(['declined', invoice.id])
    });
  const invoice = async (id) =>
    (
      await shape.rows(
        'SELECT `citizenid`, `amount`, `status`, `paid_at`, `resource`, `payee` FROM `mica_invoices` WHERE `id` = ?',
        [id]
      )
    )[0];

  step(`${kind}: a resource bills 1, payable to 2`);
  const mark = shape.runtime.sent.length;
  const sent = await bill(250, 'Repair');
  await shape.settle();
  check(
    `${kind}: SendInvoice answers the new id`,
    sent?.ok === true && typeof sent.value?.id,
    'number'
  );
  const id = sent.value.id;
  check(`${kind}: the invoice is written, open, naming the biller`, await invoice(id), {
    citizenid: A,
    amount: 250,
    status: 'active',
    paid_at: null,
    resource: 'fake_billing',
    payee: B
  });
  const pushed = shape.runtime.since(mark, (m) => m.event === APP_EVENT);
  check(
    `${kind}: 1's Bank app is told, and nobody else`,
    pushed.map((m) => [m.target, m.args[0].app, m.args[0].event, m.args[0].payload]),
    [[1, 'bank', 'invoice', { id }]]
  );
  const open = await shape.call(1, 'invoices', 'getOpen');
  check(
    `${kind}: 1 sees it open`,
    open.map((row) => row.id),
    [id]
  );

  step(`${kind}: 2 tries to pay 1's invoice`);
  check(
    `${kind}: refused as unknown, not as someone else's`,
    await shape.call(2, 'invoices', 'pay', { id }),
    {
      ok: false,
      reason: 'unknown_invoice'
    }
  );

  step(`${kind}: 1 pays`);
  const paid = await shape.call(1, 'invoices', 'pay', { id });
  if (kind === 'qb') {
    check(`${kind}: the payment succeeds`, [paid.ok, paid.invoices], [true, []]);
    check(
      `${kind}: 250 moves from 1's bank to 2's`,
      [shape.qb.bank(1), shape.qb.bank(2)],
      [750, 750]
    );
    const row = await invoice(id);
    check(
      `${kind}: the invoice is paid and stamped`,
      [row.status, typeof row.paid_at],
      ['paid', 'number']
    );
    check(`${kind}: the biller is told`, told, [['paid', id]]);
  } else {
    check(`${kind}: there is no money to pay with`, paid, {
      ok: false,
      reason: 'insufficient_funds'
    });
    const row = await invoice(id);
    check(`${kind}: the invoice is still open`, [row.status, row.paid_at], ['active', null]);
    check(
      `${kind}: 1 still sees it open`,
      (await shape.call(1, 'invoices', 'getOpen')).map((r) => r.id),
      [id]
    );
    check(`${kind}: the biller is told nothing`, told, []);
  }

  step(`${kind}: a second bill, and 1 declines it`);
  const second = (await bill(40, 'Tow')).value.id;
  await shape.settle();
  const declined = await shape.call(1, 'invoices', 'decline', { id: second });
  check(`${kind}: the decline succeeds`, declined.ok, true);
  check(`${kind}: the invoice is declined`, (await invoice(second)).status, 'declined');
  check(`${kind}: the biller is told`, told.at(-1), ['declined', second]);
  check(
    `${kind}: a second decline finds nothing open`,
    await shape.call(1, 'invoices', 'decline', { id: second }),
    {
      ok: false,
      reason: 'not_open'
    }
  );

  step(`${kind}: a bill for nobody`);
  const nobody = await shape.runtime.callExport('fake_billing', 'SendInvoice', 'NOT_A_CITIZEN', {
    from: 'Los Santos Customs',
    amount: 5,
    payee: B
  });
  check(
    `${kind}: is refused as an unknown player`,
    [nobody.ok, nobody.reason],
    [false, 'unknown_player']
  );
};

/** An unauthenticated source, a forged column, an unregistered event, and the rate limit. */
const runRefusals = async (shape, numbers) => {
  const { kind } = shape;
  step(`${kind}: source ${NOBODY}, which nobody can name, asks for things`);
  check(
    `${kind}: a read is refused as unauthenticated`,
    await shape.call(NOBODY, 'settings', 'getAll'),
    {
      error: 'Player not authenticated',
      key: 'server.notAuthenticated'
    }
  );
  const before = (await shape.rows('SELECT COUNT(*) AS n FROM `mica_messages`'))[0].n;
  const write = await shape.call(NOBODY, 'messages', 'send', { conversation_id: 1, message: 'hi' });
  check(`${kind}: a write is refused the same way`, write?.key, 'server.notAuthenticated');
  check(
    `${kind}: and writes nothing`,
    (await shape.rows('SELECT COUNT(*) AS n FROM `mica_messages`'))[0].n,
    before
  );
  const dial = await shape.fire(NOBODY, 'mica:server:phone:start', numbers[2]);
  check(`${kind}: a raw net event from it does nothing at all`, events(dial.sent), []);

  step(`${kind}: a client sends what nothing registered`);
  check(
    `${kind}: an unregistered event reaches no handler`,
    (await shape.fire(1, 'mica:server:phone:teleport')).ran,
    0
  );

  step(`${kind}: 1 creates a contact and names 2 as its owner`);
  const contact = await shape.call(1, 'contacts', 'create', {
    firstname: 'Forged',
    phone: '5551234',
    citizenid: shape.citizenOf(PEOPLE[2])
  });
  check(
    `${kind}: the row is 1's, whatever the payload said`,
    (await shape.rows('SELECT `citizenid` FROM `mica_contacts` WHERE `id` = ?', [contact.id]))[0]
      ?.citizenid,
    shape.citizenOf(PEOPLE[1])
  );

  // MICA-432: the number is found by its blind index — here its no-key form, as this harness
  // loads no key — and the same number again, as the index compares it, is refused end to end.
  step(`${kind}: 1 saves the same number again, and reads it back`);
  check(
    `${kind}: the number's blind index is beside it`,
    (await shape.rows('SELECT `phone_index` FROM `mica_contacts` WHERE `id` = ?', [contact.id]))[0]
      ?.phone_index,
    'plain:5551234'
  );
  check(
    `${kind}: the same number with a trailing space is the same number, and refused`,
    (await shape.call(1, 'contacts', 'create', { firstname: 'Twice', phone: '5551234 ' }))?.key,
    'server.contacts.numberTaken'
  );
  check(
    `${kind}: and the list reads the number back as saved`,
    ((await shape.call(1, 'contacts', 'get', {})) ?? []).some(
      (row) => row.id === contact.id && row.phone === '5551234'
    ),
    true
  );

  step(`${kind}: 4 asks for its invoices sixty-one times in a minute`);
  const answers = [];
  for (let i = 0; i < 61; i++) answers.push(await shape.call(4, 'invoices', 'getOpen'));
  check(`${kind}: the first sixty are answered`, answers.slice(0, 60).every(Array.isArray), true);
  check(
    `${kind}: the sixty-first is refused as rate limited`,
    answers[60]?.key,
    'server.rateLimited'
  );
  check(
    `${kind}: and another player is unaffected`,
    Array.isArray(await shape.call(2, 'invoices', 'getOpen')),
    true
  );
};

/** Settings 1 writes survive a disconnect and a reconnect on a different server id. */
const runReconnect = async (shape, numbers) => {
  const { kind } = shape;
  step(`${kind}: 1 sets a preference`);
  check(
    `${kind}: the write is accepted`,
    await shape.call(1, 'settings', 'set', { app: 'clock', key: 'format', value: '"24h"' }),
    true
  );
  const mine = (list) =>
    list
      .filter((row) => row.app === 'clock' && row.setting_key === 'format')
      .map((row) => row.setting_value);
  check(`${kind}: 1 reads it back`, mine(await shape.call(1, 'settings', 'getAll')), ['"24h"']);
  check(`${kind}: 2 does not see it`, mine(await shape.call(2, 'settings', 'getAll')), []);

  step(`${kind}: 1 disconnects, and comes back as source 5`);
  await shape.disconnect(1);
  check(
    `${kind}: the old source is no longer anybody`,
    (await shape.call(1, 'settings', 'getAll'))?.key,
    'server.notAuthenticated'
  );
  const back = await shape.connect(5, PEOPLE[1]);
  check(
    `${kind}: the new source is told to re-read its settings`,
    to(back, 'mica:client:settings:rehydrate', 5).length,
    1
  );
  check(`${kind}: and finds the preference`, mine(await shape.call(5, 'settings', 'getAll')), [
    '"24h"'
  ]);
  check(`${kind}: on the same number`, await shape.numberOf(PEOPLE[1]), numbers[1]);
  const ring = await shape.fire(2, 'mica:server:phone:start', numbers[1]);
  check(`${kind}: which now rings the new source`, to(ring.sent, INCOMING, 5).length, 1);
  await shape.fire(2, 'mica:server:phone:end');
};

/* ------------------------------------------------------- the export and line flows */

/**
 * Every flow below runs after the reconnect, so 1's person (Alice) is source 5 from here on.
 * `live` names who is on which source now; the sendMessage flow moves Dana to source 6.
 */
const outcome = (result) => (result?.ok === true ? 'ok' : result?.reason);
/** Every message addressed to something that is not a player: -1 is FiveM's broadcast. */
const toNobody = (sent) => sent.filter((m) => !(m.target > 0)).map((m) => `${m.target} ${m.event}`);
const lastCallRow = async (shape, person) =>
  (
    await shape.rows(
      'SELECT `kind`, `number` FROM `mica_phone_call_log` WHERE `citizenid` = ? ORDER BY `id` DESC LIMIT 1',
      [shape.citizenOf(person)]
    )
  )[0];
const isInCall = async (shape, src) =>
  (await shape.runtime.callExport('fake_dispatch', 'IsInCall', src))?.value;

/**
 * MICA-276: `CreateCall` answers ok only for a call that rang or connected. Busy is
 * `not_ready`; a number nobody holds, a blocked caller and a line that rejects are each
 * `unknown_player` — one word on purpose (MICA-64), after the same toast the caller's phone
 * shows. A source with no character and a value that is no number are refused before anything.
 */
const runCreateCall = async (shape, numbers, live) => {
  const { kind } = shape;
  const { A, B, D } = live;
  const create = (src, number) => shape.invoke('fake_dispatch', 'CreateCall', src, number);

  step(`${kind}: a resource places a call from 2 to 1`);
  const placed = await create(B, numbers[1]);
  check(`${kind}: CreateCall answers ok for a call that rang`, placed.result, { ok: true });
  check(
    `${kind}: and 1 is rung, from 2's number`,
    to(placed.sent, INCOMING, A).map((m) => m.args[0].from),
    [numbers[2]]
  );
  check(
    `${kind}: IsInCall agrees for both`,
    [await isInCall(shape, A), await isInCall(shape, B)],
    [true, true]
  );

  step(`${kind}: while it rings, a resource places a call from 4 to 1`);
  const busy = await create(D, numbers[1]);
  check(`${kind}: CreateCall answers not_ready`, outcome(busy.result), 'not_ready');
  check(
    `${kind}: after 4's phone is told 'Line busy'`,
    to(busy.sent, NOTIFY, D).map((m) => m.args[0].key),
    ['server.phone.lineBusy']
  );
  check(`${kind}: and 1 is not rung again`, to(busy.sent, INCOMING, A).length, 0);
  const hangup = await shape.fire(B, 'mica:server:phone:end');
  check(`${kind}: the rung call ends like any other`, to(hangup.sent, ENDED, A).length, 1);

  step(`${kind}: a resource places a call to a number nobody holds`);
  const nowhere = await create(B, '5559998');
  check(`${kind}: CreateCall answers unknown_player`, outcome(nowhere.result), 'unknown_player');
  check(
    `${kind}: after 2's phone is told 'Number unavailable'`,
    to(nowhere.sent, NOTIFY, B).map((m) => m.args[0].key),
    ['server.phone.numberUnavailable']
  );
  check(`${kind}: and that it failed`, to(nowhere.sent, FAILED, B).length, 1);

  step(`${kind}: 2 blocks 4, and a resource places a call from 4 to 2`);
  const block = await shape.blockRow(PEOPLE[2], numbers[4]);
  check(`${kind}: 2's block is written`, typeof block, 'number');
  const blocked = await create(D, numbers[2]);
  check(
    `${kind}: CreateCall answers unknown_player, as for nobody`,
    outcome(blocked.result),
    'unknown_player'
  );
  check(
    `${kind}: after the same messages a number nobody holds sends`,
    blocked.sent.map((m) => m.event),
    nowhere.sent.map((m) => m.event)
  );
  check(`${kind}: and 2 is not rung`, to(blocked.sent, INCOMING, B).length, 0);
  check(`${kind}: 2 lifts the block`, await shape.unblockRow(block), true);

  step(`${kind}: a resource places a call to a line that rejects it`);
  check(
    `${kind}: the line is registered`,
    await shape.runtime.callExport('fake_dispatch', 'RegisterNumber', '5550601', {
      onCall: () => ({ action: 'reject' })
    }),
    { ok: true }
  );
  const rejected = await create(B, '5550601');
  check(`${kind}: CreateCall answers unknown_player`, outcome(rejected.result), 'unknown_player');
  check(
    `${kind}: after 2's phone is told 'Number unavailable'`,
    to(rejected.sent, NOTIFY, B).map((m) => m.args[0].key),
    ['server.phone.numberUnavailable']
  );

  step(`${kind}: a resource places a call to a line that accepts it`);
  check(
    `${kind}: the line is registered`,
    await shape.runtime.callExport('fake_dispatch', 'RegisterNumber', '5550602', {
      onCall: () => ({ action: 'accept' })
    }),
    { ok: true }
  );
  const accepted = await create(B, '5550602');
  check(`${kind}: CreateCall answers ok`, accepted.result, { ok: true });
  check(`${kind}: and 2 is told it connected`, to(accepted.sent, ACCEPTED, B).length, 1);
  await shape.fire(B, 'mica:server:phone:end');
  for (const number of ['5550601', '5550602']) {
    await shape.runtime.callExport('fake_dispatch', 'UnregisterNumber', number);
  }

  step(`${kind}: a source nobody can name, and a number that is not one`);
  const nobody = await create(NOBODY, numbers[1]);
  check(`${kind}: no character is unknown_player`, outcome(nobody.result), 'unknown_player');
  check(`${kind}: and nothing is sent`, events(nobody.sent), []);
  const bad = await create(B, { not: 'a number' });
  check(`${kind}: no number is invalid_args`, outcome(bad.result), 'invalid_args');
  check(`${kind}: and nothing is sent`, events(bad.sent), []);
};

/**
 * MICA-277: `micacall`'s caller is source -1, which FiveM's `emitNet` broadcasts to every
 * client. Nothing about that call may be addressed to it — not `accepted`, not `ended` —
 * while the admin's own phone is told everything (the positive twin of each).
 */
const runMicacall = async (shape, live) => {
  const { kind } = shape;
  const { B, D } = live;
  const run = (src, args) => shape.raise(() => shape.runtime.command(src, 'micacall', args));
  shape.runtime.grantAce(B, 'command');

  step(`${kind}: 4, not an admin, runs micacall`);
  const refused = await run(D, []);
  check(
    `${kind}: is refused`,
    to(refused, NOTIFY, D).map((m) => m.args[0].type),
    ['error']
  );
  check(
    `${kind}: and nobody is rung`,
    refused.filter((m) => m.event === INCOMING),
    []
  );

  step(`${kind}: 2, an admin, rings themselves from 5550123, answers, and hangs up`);
  const ring = await run(B, ['5550123']);
  const incoming = to(ring, INCOMING, B).map((m) => m.args[0]);
  check(
    `${kind}: 2 is rung from that number`,
    incoming.map((m) => m.from),
    ['5550123']
  );
  check(`${kind}: and nothing is addressed to the console's caller`, toNobody(ring), []);
  const answer = await shape.fire(B, 'mica:server:phone:answer');
  check(
    `${kind}: 2 is told it connected, under the ringing id`,
    to(answer.sent, ACCEPTED, B).map((m) => m.args[0].callId),
    [incoming[0]?.callId]
  );
  check(
    `${kind}: and accepted goes to nobody else, -1 included`,
    answer.sent.filter((m) => m.event === ACCEPTED).map((m) => m.target),
    [B]
  );
  const end = await shape.fire(B, 'mica:server:phone:end');
  check(
    `${kind}: ended goes to 2 and to nobody else, -1 included`,
    end.sent.filter((m) => m.event === ENDED).map((m) => m.target),
    [B]
  );
  check(`${kind}: nothing at all is addressed to -1`, toNobody(end.sent), []);
  check(
    `${kind}: 2 logs an incoming row from the test number`,
    await lastCallRow(shape, PEOPLE[2]),
    {
      kind: 'incoming',
      number: '5550123'
    }
  );

  step(`${kind}: 2 is rung again, and ends it with micacall end`);
  const again = await run(B, []);
  check(
    `${kind}: rung from the default test number`,
    to(again, INCOMING, B).map((m) => m.args[0].from),
    ['5550100']
  );
  const forced = await run(B, ['end']);
  check(
    `${kind}: ended goes to 2 and to nobody else, -1 included`,
    forced.filter((m) => m.event === ENDED).map((m) => m.target),
    [B]
  );
  check(`${kind}: nothing at all is addressed to -1`, toNobody(forced), []);
  check(
    `${kind}: and 2 is told it ended`,
    to(forced, NOTIFY, B).map((m) => m.args[0].type),
    ['success']
  );
  check(`${kind}: 2 logs it as missed`, await lastCallRow(shape, PEOPLE[2]), {
    kind: 'missed',
    number: '5550100'
  });
  const idle = await run(B, ['end']);
  check(
    `${kind}: micacall end with no call says so, and ends nothing`,
    [to(idle, NOTIFY, B).map((m) => m.args[0].type), idle.filter((m) => m.event === ENDED)],
    [['error'], []]
  );
};

/**
 * MICA-474: a phone that may not be used is not rung, at any of the places a call rings — a
 * dial, a line's group ring, a line's forward, and `micacall`. The server keeps what its
 * `SetPhoneEnabled` said, and on qb counts the phone item, at the ring; the client's refusal to
 * raise the phone (MICA-467) is not what stops it. A refused dial shows its caller exactly what a
 * number nobody holds shows (MICA-64), a forward never names the player behind the line, and
 * each refusal has a positive twin that rings.
 */
const runUnreachableTarget = async (shape, numbers, live) => {
  const { kind } = shape;
  const { A, B } = live;
  const RINGS_B = '5550474';
  const FORWARDS_B = '5550475';
  const setEnabled = (src, enabled) =>
    shape.invoke('fake_dispatch', 'SetPhoneEnabled', src, enabled);
  /** A dials, and the shape of what came back to A. */
  const dial = async (number) => {
    const sent = (await shape.fire(A, 'mica:server:phone:start', number)).sent;
    return {
      sent,
      shown: [events(sent), to(sent, NOTIFY, A).map((m) => m.args[0].key)],
      rung: to(sent, INCOMING, B).length
    };
  };
  const lastRowOfA = () => lastCallRow(shape, PEOPLE[1]);
  const nowhere = await dial('5559999');

  step(`${kind}: two lines reach 2, one by ringing and one by forwarding`);
  const lines = [
    [RINGS_B, { action: 'ring', sources: [B] }],
    [FORWARDS_B, { action: 'forward', source: B }]
  ];
  for (const [number, verdict] of lines) {
    check(
      `${kind}: ${number} is registered`,
      await shape.runtime.callExport('fake_dispatch', 'RegisterNumber', number, {
        onCall: () => ({ ...verdict })
      }),
      { ok: true }
    );
  }

  try {
    step(`${kind}: a resource confiscates 2's phone, and 1 calls 2`);
    const taken = await setEnabled(B, false);
    check(`${kind}: SetPhoneEnabled answers ok`, taken.result, { ok: true });
    const toTaken = await dial(numbers[2]);
    check(`${kind}: 2 is not rung`, toTaken.rung, 0);
    check(
      `${kind}: the caller sees what a number nobody holds shows`,
      toTaken.shown,
      nowhere.shown
    );
    check(`${kind}: with 'Number unavailable'`, toTaken.shown[1], [
      'server.phone.numberUnavailable'
    ]);
    check(`${kind}: and logs an outgoing row to the number dialled`, await lastRowOfA(), {
      kind: 'outgoing',
      number: numbers[2]
    });
    check(
      `${kind}: and neither is left in a call`,
      [await isInCall(shape, A), await isInCall(shape, B)],
      [false, false]
    );

    step(`${kind}: 1 calls each line, and neither rings 2's confiscated phone`);
    const toLine = await dial(RINGS_B);
    check(`${kind}: 2 is not rung by the ringing line`, toLine.rung, 0);
    check(`${kind}: and the caller sees what nobody shows`, toLine.shown, nowhere.shown);
    const toForward = await dial(FORWARDS_B);
    check(`${kind}: 2 is not rung by the forwarding line`, toForward.rung, 0);
    check(`${kind}: and the caller sees what nobody shows`, toForward.shown, nowhere.shown);
    check(`${kind}: and logs the line's number, never 2's`, await lastRowOfA(), {
      kind: 'outgoing',
      number: FORWARDS_B
    });

    step(`${kind}: 2, an admin, runs micacall with the phone confiscated`);
    const micacall = await shape.raise(() => shape.runtime.command(B, 'micacall', []));
    check(`${kind}: 2 is not rung`, to(micacall, INCOMING, B).length, 0);
    check(
      `${kind}: and is told why, as an error`,
      to(micacall, NOTIFY, B).map((m) => m.args[0].type),
      ['error']
    );
    check(`${kind}: and nothing is addressed to -1`, toNobody(micacall), []);

    step(`${kind}: the phone is returned, and every path rings 2 again`);
    check(`${kind}: SetPhoneEnabled answers ok`, (await setEnabled(B, true)).result, { ok: true });
    check(`${kind}: 1's call rings 2`, (await dial(numbers[2])).rung, 1);
    await shape.fire(A, 'mica:server:phone:end');
    check(`${kind}: the ringing line rings 2`, (await dial(RINGS_B)).rung, 1);
    await shape.fire(A, 'mica:server:phone:end');
    check(`${kind}: the forwarding line rings 2`, (await dial(FORWARDS_B)).rung, 1);
    await shape.fire(A, 'mica:server:phone:end');
    check(`${kind}: and 1 logs the forwarded call to the line, not to 2`, await lastRowOfA(), {
      kind: 'outgoing',
      number: FORWARDS_B
    });

    if (shape.qb) {
      step(`${kind}: a phone item is required, 1 holds one and 2 holds none, and 1 calls 2`);
      shape.runtime.setConvar('mica_phone_item', 'probe_phone');
      shape.qb.give(PEOPLE[1], 'probe_phone', 1);
      try {
        const toEmpty = await dial(numbers[2]);
        check(`${kind}: 2 is not rung`, toEmpty.rung, 0);
        check(`${kind}: the caller sees what nobody shows`, toEmpty.shown, nowhere.shown);
        const forwardToEmpty = await dial(FORWARDS_B);
        check(`${kind}: 2 is not rung through the forward`, forwardToEmpty.rung, 0);
        check(
          `${kind}: and the caller sees what nobody shows`,
          forwardToEmpty.shown,
          nowhere.shown
        );
        check(`${kind}: and logs the line's number, as for a confiscation`, await lastRowOfA(), {
          kind: 'outgoing',
          number: FORWARDS_B
        });
        shape.qb.give(PEOPLE[2], 'probe_phone', 1);
        check(`${kind}: once 2 holds one, 2 is rung`, (await dial(numbers[2])).rung, 1);
        await shape.fire(A, 'mica:server:phone:end');
      } finally {
        shape.qb.give(PEOPLE[1], 'probe_phone', 0);
        shape.qb.give(PEOPLE[2], 'probe_phone', 0);
        shape.runtime.setConvar('mica_phone_item', undefined);
      }
    }
  } finally {
    for (const [number] of lines) {
      await shape.runtime.callExport('fake_dispatch', 'UnregisterNumber', number);
    }
  }
};

/**
 * MICA-477: a call already connected ends the moment a resource confiscates either party's phone
 * through `SetPhoneEnabled`, through the hang-up's own teardown: both told `ended`, neither left
 * in a call, and a row for each side read straight from MariaDB. Returning a phone, or taking
 * only the tablet, is the positive twin and leaves the call up. Voice teardown in game is not
 * something this can see.
 */
const runConfiscatedCall = async (shape, numbers, live) => {
  const { kind } = shape;
  const { A, B } = live;
  const setEnabled = (src, enabled, device) =>
    device === undefined
      ? shape.invoke('fake_dispatch', 'SetPhoneEnabled', src, enabled)
      : shape.invoke('fake_dispatch', 'SetPhoneEnabled', src, enabled, device);
  const callRows = async (person) =>
    await shape.rows(
      'SELECT `id`, `kind`, `number`, `duration` FROM `mica_phone_call_log` WHERE `citizenid` = ? ORDER BY `id`',
      [shape.citizenOf(person)]
    );
  const connected = async () => {
    const ring = await shape.fire(A, 'mica:server:phone:start', numbers[2]);
    check(`${kind}: 2 is rung`, to(ring.sent, INCOMING, B).length, 1);
    const answer = await shape.fire(B, 'mica:server:phone:answer');
    check(
      `${kind}: and both are told it connected`,
      [to(answer.sent, ACCEPTED, A).length, to(answer.sent, ACCEPTED, B).length],
      [1, 1]
    );
  };

  for (const [taker, side] of [
    [B, 'the callee'],
    [A, 'the caller']
  ]) {
    step(`${kind}: 1 calls 2, 2 answers, and a resource confiscates ${side}'s phone`);
    await connected();

    // The positive twins first: neither returning a phone nor taking the tablet ends the call.
    const returned = await setEnabled(taker, true);
    check(`${kind}: returning ${side}'s phone answers ok`, returned.result, { ok: true });
    check(`${kind}: and ends nothing`, to(returned.sent, ENDED, A).length, 0);
    const tablet = await setEnabled(taker, false, 'tablet');
    check(`${kind}: taking ${side}'s tablet answers ok`, tablet.result, { ok: true });
    check(
      `${kind}: and ends nothing, so both are still in the call`,
      [
        to(tablet.sent, ENDED, A).length + to(tablet.sent, ENDED, B).length,
        await isInCall(shape, A),
        await isInCall(shape, B)
      ],
      [0, true, true]
    );
    await setEnabled(taker, true, 'tablet');

    const aBefore = (await callRows(PEOPLE[1])).length;
    const bBefore = (await callRows(PEOPLE[2])).length;
    const taken = await setEnabled(taker, false);
    try {
      check(`${kind}: SetPhoneEnabled answers ok`, taken.result, { ok: true });
      check(
        `${kind}: both are told the call ended, once each, with no payload`,
        [to(taken.sent, ENDED, A), to(taken.sent, ENDED, B)].map((m) => m.map((e) => e.args)),
        [[[]], [[]]]
      );
      check(
        `${kind}: neither is left in a call`,
        [await isInCall(shape, A), await isInCall(shape, B)],
        [false, false]
      );
      check(`${kind}: and nothing is addressed to -1`, toNobody(taken.sent), []);
      const aRows = (await callRows(PEOPLE[1])).slice(aBefore);
      const bRows = (await callRows(PEOPLE[2])).slice(bBefore);
      check(
        `${kind}: the caller files one outgoing row to the callee`,
        aRows.map((r) => [r.kind, r.number]),
        [['outgoing', numbers[2]]]
      );
      check(
        `${kind}: the callee files one incoming row from the caller`,
        bRows.map((r) => [r.kind, r.number]),
        [['incoming', numbers[1]]]
      );
      check(
        `${kind}: both rows carry a duration`,
        [...aRows, ...bRows].every((r) => Number.isInteger(r.duration) && r.duration >= 0),
        true
      );
    } finally {
      await setEnabled(taker, true);
    }

    step(`${kind}: the phone is returned, and 1 calls 2 again`);
    const again = await shape.fire(A, 'mica:server:phone:start', numbers[2]);
    check(
      `${kind}: 2 is rung, not 'Line busy'`,
      [to(again.sent, INCOMING, B).length, to(again.sent, NOTIFY, A).map((m) => m.args[0].key)],
      [1, []]
    );
    await shape.fire(A, 'mica:server:phone:end');
  }
};

const CAB = { number: '5550777', label: 'Downtown Cab' };
const CAB_UNBLOCKABLE = '5550778';

/**
 * MICA-278: a line that answered a call can hang it up (`EndLineCall`), and only its owner
 * can; a call that is not a line's is refused. A player can block a line's number like any
 * other — its texts arrive unpushed — unless its owner registered it `blockable: false`, and
 * then only for texts the owner itself sends.
 */
const runLineCall = async (shape, numbers, live) => {
  const { kind } = shape;
  const { A, B, D } = live;
  const asked = [];
  check(
    `${kind}: a cab company registers its line`,
    await shape.runtime.callExport('fake_cab', 'RegisterNumber', CAB.number, {
      label: CAB.label,
      onCall: (call) => {
        asked.push(call);
        return { action: 'accept' };
      }
    }),
    { ok: true }
  );
  const endLine = (invoker, callId) => shape.invoke(invoker, 'EndLineCall', callId);

  step(`${kind}: 1 calls the cab, and the line answers`);
  const dial = await shape.fire(A, 'mica:server:phone:start', CAB.number);
  const callId = to(dial.sent, ACCEPTED, A)[0]?.args[0]?.callId;
  check(
    `${kind}: 1 is connected under the id the line was asked with`,
    [callId],
    asked.map((c) => c.callId)
  );

  step(`${kind}: another resource tries to hang it up`);
  const stolen = await endLine('fake_other', callId);
  check(`${kind}: refused as not_owner`, outcome(stolen.result), 'not_owner');
  check(`${kind}: and the call is still up`, await isInCall(shape, A), true);

  step(`${kind}: the cab names calls that are not its line's`);
  const ring = await shape.fire(B, 'mica:server:phone:start', numbers[4]);
  const playerCallId = to(ring.sent, INCOMING, D)[0]?.args[0]?.callId;
  const notLine = await endLine('fake_cab', playerCallId);
  check(
    `${kind}: a call between two players is invalid_args`,
    outcome(notLine.result),
    'invalid_args'
  );
  check(`${kind}: and keeps ringing`, await isInCall(shape, D), true);
  await shape.fire(B, 'mica:server:phone:end');
  check(
    `${kind}: an id nothing holds is invalid_args`,
    outcome((await endLine('fake_cab', 42)).result),
    'invalid_args'
  );

  step(`${kind}: the cab hangs up`);
  const hangup = await endLine('fake_cab', callId);
  check(`${kind}: EndLineCall answers ok`, hangup.result, { ok: true });
  check(
    `${kind}: 1 is told it ended, and nobody else`,
    hangup.sent.filter((m) => m.event === ENDED).map((m) => m.target),
    [A]
  );
  check(`${kind}: nothing is addressed to the line's side`, toNobody(hangup.sent), []);
  check(`${kind}: 1 is free`, await isInCall(shape, A), false);
  check(`${kind}: and logs an outgoing row to the line`, await lastCallRow(shape, PEOPLE[1]), {
    kind: 'outgoing',
    number: CAB.number
  });
  check(
    `${kind}: hanging up twice is invalid_args`,
    outcome((await endLine('fake_cab', callId)).result),
    'invalid_args'
  );

  const text = (invoker, number, body) =>
    shape.invoke(invoker, 'SendMessage', shape.citizenOf(PEOPLE[1]), { from: { number }, body });
  const pushedTo = (sent, src) =>
    sent.filter((m) => m.event === RECEIVED && m.target === src).map((m) => m.args[0].message);

  step(`${kind}: the cab texts 1, then 1 blocks the cab`);
  const before = await text('fake_cab', CAB.number, 'Your cab is outside');
  check(
    `${kind}: before the block it is delivered and pushed`,
    [before.result.value?.delivered, pushedTo(before.sent, A)],
    [true, ['Your cab is outside']]
  );
  const block = await shape.blockRow(PEOPLE[1], CAB.number);
  check(`${kind}: 1 blocks the line's number`, typeof block, 'number');
  const after = await text('fake_cab', CAB.number, 'Still outside');
  check(
    `${kind}: after it the text is written but not delivered`,
    [outcome(after.result), after.result.value?.delivered],
    ['ok', false]
  );
  check(
    `${kind}: and nothing is pushed to anyone`,
    after.sent.filter((m) => m.event === RECEIVED),
    []
  );
  check(
    `${kind}: the row is in the thread`,
    (
      await shape.rows('SELECT `conversation_id` FROM `mica_messages` WHERE `id` = ?', [
        after.result.value?.messageId
      ])
    )[0]?.conversation_id,
    before.result.value?.conversationId
  );
  const redial = await shape.fire(A, 'mica:server:phone:start', CAB.number);
  check(`${kind}: 1 can still call the line it blocked`, to(redial.sent, ACCEPTED, A).length, 1);
  await endLine('fake_cab', to(redial.sent, ACCEPTED, A)[0]?.args[0]?.callId);

  step(`${kind}: a line registered blockable: false`);
  check(
    `${kind}: the cab registers it`,
    await shape.runtime.callExport('fake_cab', 'RegisterNumber', CAB_UNBLOCKABLE, {
      blockable: false,
      onCall: () => ({ action: 'reject' })
    }),
    { ok: true }
  );
  // Seeded as a row. The old check here, that a generic create of a `blockable: false` number
  // is accepted, went with the create path (MICA-414); what is proved below is that a block
  // row on such a number is not *enforced*.
  await shape.blockRow(PEOPLE[1], CAB_UNBLOCKABLE);
  const owner = await text('fake_cab', CAB_UNBLOCKABLE, 'Fare receipt');
  check(
    `${kind}: the owner's text is delivered and pushed anyway`,
    [owner.result.value?.delivered, pushedTo(owner.sent, A)],
    [true, ['Fare receipt']]
  );
  const borrowed = await text('fake_other', CAB_UNBLOCKABLE, 'Borrowed number');
  check(
    `${kind}: another resource sending as that number is still withheld`,
    [outcome(borrowed.result), borrowed.result.value?.delivered, pushedTo(borrowed.sent, A)],
    ['ok', false, []]
  );
};

const TOW = { number: '5550333', label: 'Tow Desk' };

/**
 * MICA-275: a player texts a line, its `onMessage` is told who, what and where, and its
 * `SendMessage` reply lands in the same thread and is pushed. A text in a thread with no line
 * tells it nothing; an unregistered line keeps the text and tells nobody.
 */
const runLineText = async (shape, numbers, live) => {
  const { kind } = shape;
  const { A, B } = live;
  const told = [];
  check(
    `${kind}: a tow company registers a line that reads texts`,
    await shape.runtime.callExport('fake_cab', 'RegisterNumber', TOW.number, {
      label: TOW.label,
      onCall: () => ({ action: 'reject' }),
      onMessage: (message) => told.push(message)
    }),
    { ok: true }
  );

  step(`${kind}: 2 texts the line`);
  const thread = await shape.call(B, 'conversations', 'create', { phone: TOW.number });
  check(`${kind}: the thread is created`, typeof thread?.id, 'number');
  const mark = shape.runtime.sent.length;
  const sent = await shape.call(B, 'messages', 'send', {
    conversation_id: thread.id,
    message: 'Flat tyre on Route 68'
  });
  check(`${kind}: the send answers the stored row`, typeof sent?.id, 'number');
  check(`${kind}: onMessage is told once, with who, what and where`, told, [
    {
      to: TOW.number,
      from: numbers[2],
      source: B,
      citizenid: shape.citizenOf(PEOPLE[2]),
      body: 'Flat tyre on Route 68',
      conversationId: thread.id,
      messageId: sent.id
    }
  ]);
  check(
    `${kind}: and the player's own text is pushed to nobody`,
    shape.runtime.since(mark, (m) => m.event === RECEIVED),
    []
  );

  step(`${kind}: the line replies`);
  const reply = await shape.invoke('fake_cab', 'SendMessage', told[0]?.citizenid, {
    from: { number: TOW.number },
    body: 'A truck is on its way'
  });
  check(
    `${kind}: SendMessage lands in the same thread, delivered`,
    [outcome(reply.result), reply.result.value?.conversationId, reply.result.value?.delivered],
    ['ok', thread.id, true]
  );
  check(
    `${kind}: pushed to 2 alone, in that thread`,
    reply.sent
      .filter((m) => m.event === RECEIVED)
      .map((m) => [m.target, m.args[0].conversation_id, m.args[0].message]),
    [[B, thread.id, 'A truck is on its way']]
  );
  const page = await shape.call(B, 'messages', 'get', { conversation_id: thread.id });
  check(
    `${kind}: 2 reads both in the thread, in the order sent`,
    page?.rows?.map((m) => m.message),
    ['Flat tyre on Route 68', 'A truck is on its way']
  );

  step(`${kind}: 2 texts 1 in their own thread`);
  const players = await shape.call(B, 'conversations', 'create', { phone: numbers[1] });
  const mark2 = shape.runtime.sent.length;
  await shape.call(B, 'messages', 'send', {
    conversation_id: players.id,
    message: 'tow is coming'
  });
  check(
    `${kind}: 1 is pushed it`,
    shape.runtime.since(mark2, (m) => m.event === RECEIVED).map((m) => m.target),
    [A]
  );
  check(`${kind}: and the line is told nothing`, told.length, 1);

  step(`${kind}: the line goes away, and 2 texts it again`);
  check(
    `${kind}: the line is unregistered`,
    await shape.runtime.callExport('fake_cab', 'UnregisterNumber', TOW.number),
    { ok: true }
  );
  const orphan = await shape.call(B, 'messages', 'send', {
    conversation_id: thread.id,
    message: 'hello?'
  });
  check(`${kind}: the text is still written`, typeof orphan?.id, 'number');
  check(`${kind}: and nobody is told`, told.length, 1);
};

/**
 * MICA-223: `SendMessage` from a business to a player online (a row, and a push to that
 * source alone) and offline (a row and no push). Nothing is queued: the player who comes back
 * is pushed nothing for it and reads it from the thread, as the code says.
 */
const runSendMessage = async (shape, numbers, live) => {
  const { kind } = shape;
  const { A, B } = live;
  const send = (citizenid, from, body) =>
    shape.invoke('fake_bank', 'SendMessage', citizenid, { from, body });
  const BANK = { name: 'Maze Bank' };

  step(`${kind}: a bank texts 2, who is online`);
  const online = await send(shape.citizenOf(PEOPLE[2]), BANK, 'Your statement is ready');
  const value = online.result.value;
  check(
    `${kind}: SendMessage answers ok, delivered`,
    [
      outcome(online.result),
      typeof value?.conversationId,
      typeof value?.messageId,
      value?.delivered
    ],
    ['ok', 'number', 'number', true]
  );
  check(
    `${kind}: the row is 2's, marked as from the bank`,
    (
      await shape.rows(
        'SELECT `citizenid`, `conversation_id`, `external_sender` FROM `mica_messages` WHERE `id` = ?',
        [value?.messageId]
      )
    )[0],
    {
      citizenid: shape.citizenOf(PEOPLE[2]),
      conversation_id: value?.conversationId,
      external_sender: BANK.name
    }
  );
  check(
    `${kind}: pushed to 2 alone, named as the bank`,
    online.sent
      .filter((m) => m.event === RECEIVED)
      .map((m) => [m.target, m.args[0].senderName, m.args[0].message]),
    [[B, BANK.name, 'Your statement is ready']]
  );
  const second = await send(shape.citizenOf(PEOPLE[2]), BANK, 'Payment received');
  check(
    `${kind}: a second text from the bank is in the same thread`,
    second.result.value?.conversationId,
    value?.conversationId
  );
  const outsider = await shape.call(A, 'messages', 'get', {
    conversation_id: value?.conversationId
  });
  check(`${kind}: 1 cannot read 2's thread with the bank`, outsider?.rows, undefined);

  step(`${kind}: SendMessage refuses what it must`);
  check(
    `${kind}: a number a character holds is number_in_use`,
    outcome((await send(shape.citizenOf(PEOPLE[2]), { number: numbers[1] }, 'hi')).result),
    'number_in_use'
  );
  check(
    `${kind}: a citizenid nobody has is unknown_player`,
    outcome((await send('NOT_A_CITIZEN', BANK, 'hi')).result),
    'unknown_player'
  );

  step(`${kind}: 4 disconnects, and the bank texts them`);
  await shape.disconnect(live.D);
  const before = shape.runtime.sent.length;
  const offline = await send(
    shape.citizenOf(PEOPLE[4]),
    { name: 'Maze Bank', number: '5550800' },
    'Overdraft notice'
  );
  check(
    `${kind}: SendMessage answers ok, not delivered`,
    [outcome(offline.result), offline.result.value?.delivered],
    ['ok', false]
  );
  check(
    `${kind}: the row is written, 4's`,
    (
      await shape.rows('SELECT `citizenid` FROM `mica_messages` WHERE `id` = ?', [
        offline.result.value?.messageId
      ])
    )[0]?.citizenid,
    shape.citizenOf(PEOPLE[4])
  );
  check(
    `${kind}: and nothing is pushed to anyone`,
    shape.runtime.since(before, (m) => m.event === RECEIVED),
    []
  );

  step(`${kind}: 4 comes back as source 6`);
  const back = await shape.connect(6, PEOPLE[4]);
  live.D = 6;
  check(`${kind}: nothing queued is pushed on connect`, to(back, RECEIVED, 6), []);
  const page = await shape.call(6, 'messages', 'get', {
    conversation_id: offline.result.value?.conversationId
  });
  check(
    `${kind}: 4 reads it in the thread`,
    page?.rows?.map((m) => m.message),
    ['Overdraft notice']
  );
};

const QB_MAIL = {
  sender: 'Los Santos Customs',
  subject: 'Your car is ready',
  message: 'Pick it up at the garage.'
};

/**
 * MICA-222: qb-phone's mail events, answered unmodified. `sendNewMail` is a net event and
 * mails only its own source; `sendNewMailToOffline` names a citizenid, so a client cannot
 * raise it and a server script can. Registered whatever the framework, so it runs on both
 * shapes. qb-phone's `CustomNotification` is a client event and has no server half here.
 */
const runQbMail = async (shape, live) => {
  const { kind } = shape;
  const { A, B } = live;
  const D = live.D;
  const mailOf = async (person) =>
    await shape.rows(
      'SELECT `sender`, `subject` FROM `mica_mail` WHERE `citizenid` = ? ORDER BY `id`',
      [shape.citizenOf(person)]
    );
  const total = async () => (await shape.rows('SELECT COUNT(*) AS n FROM `mica_mail`'))[0].n;

  step(`${kind}: a qb script fires sendNewMail as 2`);
  const sent = await shape.fire(B, 'qb-phone:server:sendNewMail', QB_MAIL);
  check(`${kind}: micaOS answers it`, sent.ran, 1);
  check(`${kind}: the mail is 2's`, await mailOf(PEOPLE[2]), [
    { sender: QB_MAIL.sender, subject: QB_MAIL.subject }
  ]);
  check(
    `${kind}: 2 reads the body qb called message`,
    (await shape.call(B, 'mail', 'getMail')).map((m) => m.content),
    [QB_MAIL.message]
  );
  check(`${kind}: 1 has none of it`, await shape.call(A, 'mail', 'getMail'), []);
  check(
    `${kind}: 2's phone is told, and nobody else's`,
    sent.sent.map((m) => [m.target, m.event, m.args[0]?.app ?? null]),
    [
      [B, 'mica:client:mail:receive', null],
      [B, APP_EVENT, 'mail']
    ]
  );

  step(`${kind}: payloads it must not deliver`);
  const count = await total();
  const noSubject = await shape.fire(B, 'qb-phone:server:sendNewMail', {
    sender: 'x',
    message: 'y'
  });
  check(
    `${kind}: one with no subject writes nothing and sends nothing`,
    [await total(), events(noSubject.sent)],
    [count, []]
  );
  const nobody = await shape.fire(NOBODY, 'qb-phone:server:sendNewMail', QB_MAIL);
  check(
    `${kind}: one from a source nobody can name writes nothing`,
    [await total(), events(nobody.sent)],
    [count, []]
  );
  const forged = await shape.fire(
    B,
    'qb-phone:server:sendNewMailToOffline',
    shape.citizenOf(PEOPLE[1]),
    QB_MAIL
  );
  check(
    `${kind}: a client cannot raise sendNewMailToOffline`,
    [forged.ran, await total()],
    [0, count]
  );

  step(`${kind}: a server script raises sendNewMailToOffline for 4`);
  const local = await shape.raise(() =>
    shape.runtime.local('qb-phone:server:sendNewMailToOffline', shape.citizenOf(PEOPLE[4]), {
      ...QB_MAIL,
      subject: 'Invoice overdue'
    })
  );
  check(`${kind}: the mail is 4's`, await mailOf(PEOPLE[4]), [
    { sender: QB_MAIL.sender, subject: 'Invoice overdue' }
  ]);
  check(`${kind}: and 4, online, is told`, to(local, 'mica:client:mail:receive', D).length, 1);
};

/**
 * MICA-264: a request names the device it speaks for, and each device is its own identity.
 *
 * Nothing in the in-server suite connects as a client, so this is where the acceptance is
 * proved, through the real handlers and real SQL: four identities (two characters, a phone and
 * a tablet each) that never see one another's notes or settings; mail that follows the citizen
 * rather than the device; and the refusals a client can be handed. On standalone there is no
 * item gate, so a tablet request resolves to the citizen's identity tablet; the "holds none"
 * refusal needs an inventory and is qb's alone.
 */
const runDevices = async (shape, live) => {
  const { kind } = shape;
  const { A, B } = live;
  const people = { A: PEOPLE[1], B: PEOPLE[2] };
  const identities = [
    ['A phone', A, undefined],
    ['A tablet', A, 'tablet'],
    ['B phone', B, undefined],
    ['B tablet', B, 'tablet']
  ];
  // `undefined` is "no third argument", which is every client from before the tablet.
  const as = (device) => (device === undefined ? [] : [device]);
  const titles = async (src, device) =>
    (await shape.call(src, 'notes', 'get', {}, ...as(device))).map((n) => n.title).sort();
  const probe = async (src, device) =>
    (await shape.call(src, 'settings', 'getAll', undefined, ...as(device)))
      .filter((row) => row.app === 'probe')
      .map((row) => `${row.setting_key}=${row.setting_value}`)
      .sort();

  step(`${kind}: four identities each write a note and a setting`);
  for (const [name, src, device] of identities) {
    const made = await shape.call(
      src,
      'notes',
      'create',
      { title: name, content: 'x' },
      ...as(device)
    );
    check(`${kind}: ${name} creates a note`, typeof made?.id, 'number');
    check(
      `${kind}: ${name} sets a preference`,
      await shape.call(
        src,
        'settings',
        'set',
        { app: 'probe', key: 'who', value: JSON.stringify(name) },
        ...as(device)
      ),
      true
    );
  }
  for (const [name, src, device] of identities) {
    check(`${kind}: ${name} reads back only its own note`, await titles(src, device), [name]);
    check(`${kind}: and only its own preference`, await probe(src, device), [
      `who=${JSON.stringify(name)}`
    ]);
  }
  const deviceIds = await shape.rows(
    "SELECT `citizenid`, `kind`, COUNT(*) AS n FROM `mica_devices` WHERE `status` = 'active' AND `citizenid` IN (?, ?) GROUP BY `citizenid`, `kind` ORDER BY `citizenid`, `kind`",
    [shape.citizenOf(people.A), shape.citizenOf(people.B)]
  );
  check(
    `${kind}: each character has a tablet identity of its own beside the phone's`,
    deviceIds
      .filter((r) => r.kind === 'tablet')
      .map((r) => r.citizenid)
      .sort(),
    [shape.citizenOf(people.A), shape.citizenOf(people.B)].sort()
  );

  step(`${kind}: mail follows the citizen, not the device`);
  for (const [who, person] of Object.entries(people)) {
    await shape.invoke('fake_other', 'SendSystemEmail', shape.citizenOf(person), {
      sender: 'Probe',
      subject: `For ${who}`,
      content: `body ${who}`
    });
  }
  // Only this flow's own mail: the qb-phone flow before it left some in the same inboxes.
  const mailOf = async (src, device) =>
    (await shape.call(src, 'mail', 'getMail', undefined, ...as(device)))
      .map((m) => m.subject)
      .filter((subject) => subject.startsWith('For '))
      .sort();
  check(
    `${kind}: A reads the same mail from the phone and the tablet`,
    [await mailOf(A, undefined), await mailOf(A, 'tablet')],
    [['For A'], ['For A']]
  );
  check(
    `${kind}: and B's, from both, is B's alone`,
    [await mailOf(B, undefined), await mailOf(B, 'tablet')],
    [['For B'], ['For B']]
  );

  step(`${kind}: what a request is refused`);
  const generic = { error: 'Something went wrong. Try again in a moment.', key: 'server.generic' };
  const before = (await shape.rows('SELECT COUNT(*) AS n FROM `mica_notes`'))[0].n;
  check(
    `${kind}: a device that is not one gets the generic refusal`,
    await shape.call(A, 'notes', 'create', { title: 'laptop', content: 'x' }, 'laptop'),
    generic
  );
  check(
    `${kind}: and so does one that is not even a string`,
    await shape.call(A, 'notes', 'get', {}, { device: 'tablet' }),
    generic
  );
  check(
    `${kind}: and neither wrote a note`,
    (await shape.rows('SELECT COUNT(*) AS n FROM `mica_notes`'))[0].n,
    before
  );
  check(
    `${kind}: a tablet request to a phone-only service is refused as unsupported`,
    (await shape.call(A, 'contacts', 'get', {}, 'tablet'))?.key,
    'server.device.unsupported'
  );
  check(
    `${kind}: where the same request from the phone is answered`,
    Array.isArray(await shape.call(A, 'contacts', 'get', {})),
    true
  );

  shape.runtime.setConvar('mica_tablet', 'false');
  check(
    `${kind}: a tablet request while mica_tablet is false is refused as off`,
    (await shape.call(A, 'notes', 'get', {}, 'tablet'))?.key,
    'server.device.off'
  );
  check(`${kind}: and the phone is unaffected`, await titles(A, undefined), ['A phone']);
  shape.runtime.setConvar('mica_tablet', undefined);
  check(`${kind}: back on, the tablet answers with its own note again`, await titles(A, 'tablet'), [
    'A tablet'
  ]);

  if (shape.qb) {
    // An inventory exists only on qb here: a stand-in whose players hold nothing until told.
    shape.runtime.setConvar('mica_tablet_item', 'probe_tablet');
    check(
      `${kind}: with a tablet item configured and none held, a tablet request is refused as not held`,
      (await shape.call(A, 'notes', 'get', {}, 'tablet'))?.key,
      'server.device.notHeld'
    );
    check(
      `${kind}: and so is one to a service that is not device-owned`,
      (await shape.call(A, 'mail', 'getMail', undefined, 'tablet'))?.key,
      'server.device.notHeld'
    );
    check(
      `${kind}: while the phone, which has no item configured, is answered`,
      await titles(A, undefined),
      ['A phone']
    );
    shape.qb.give(people.A, 'probe_tablet', 1);
    check(
      `${kind}: holding one, the same tablet request is not refused as not held`,
      Array.isArray(await shape.call(A, 'mail', 'getMail', undefined, 'tablet')),
      true
    );
    // MICA-438: a tablet item is a key. One whose `info` names B's tablet opens A's own.
    const [bTablet] = await shape.rows(
      "SELECT `device_id` FROM `mica_devices` WHERE `citizenid` = ? AND `kind` = 'tablet'",
      [shape.citizenOf(people.B)]
    );
    shape.qb.give(people.A, 'probe_tablet', 1, { deviceId: bTablet.device_id });
    check(
      `${kind}: holding an item that names B's tablet, A's tablet request answers A's own`,
      await titles(A, 'tablet'),
      ['A tablet']
    );
    shape.runtime.setConvar('mica_tablet_item', undefined);

    /*
     * MICA-439: a phone item turned on and then off keeps A's number on A's phone. Each sync
     * runs from a cold cache, as after a restart, so it reads the table: the ungated one used to
     * read only a legacy row, miss the row already on the phone, and issue a second number.
     */
    const aCitizen = shape.citizenOf(people.A);
    const numbersOfA = async () =>
      (
        await shape.rows(
          'SELECT `number`, `device_id` FROM `mica_phone_numbers` WHERE `citizenid` = ? ORDER BY `id`',
          [aCitizen]
        )
      ).map((row) => `${row.number}@${row.device_id ? 'phone' : 'none'}`);
    shape.runtime.setConvar('mica_phone_item', 'probe_phone');
    shape.qb.give(people.A, 'probe_phone', 1);
    shape.forgetNumbers();
    await shape.fire(A, 'mica:server:shell:checkDeviceItem');
    const gatedRows = await numbersOfA();
    const gatedNumber = await shape.numberOf(people.A);
    shape.runtime.setConvar('mica_phone_item', undefined);
    shape.forgetNumbers();
    await shape.fire(A, 'mica:server:shell:checkDeviceItem');
    // Everybody else's cached number back, before any later flow dials one.
    await shape.fire(B, 'mica:server:shell:checkDeviceItem');
    await shape.fire(live.D, 'mica:server:shell:checkDeviceItem');
    check(
      `${kind}: A keeps one number on A's phone through a phone item turned on, then off`,
      [
        gatedRows.length,
        gatedRows[0]?.endsWith('@phone'),
        await numbersOfA(),
        await shape.numberOf(people.A)
      ],
      [1, true, gatedRows, gatedNumber]
    );
  }
};

/**
 * MICA-168: a player's export is their own rows, and their delete hides them while another
 * player's — including their messages in a thread the deleter started — stay as they were.
 * Since MICA-428 the delete erases rather than removes: every row is kept, and none is shown to
 * anyone, the player's own export included. Last, because it erases 1's data.
 */
const runPrivacy = async (shape, live) => {
  const { kind } = shape;
  const { A, B } = live;
  const OWNED = ['mica_settings', 'mica_contacts', 'mica_phone_call_log', 'mica_messages'];
  /** A person's rows in each table: not erased, or with `all`, every row there is. */
  const counts = async (person, all = false) => {
    const out = {};
    for (const table of OWNED) {
      out[table] = (
        await shape.rows(
          `SELECT COUNT(*) AS n FROM \`${table}\` WHERE \`citizenid\` = ?` +
            (all ? '' : " AND `status` <> 'erased'"),
          [shape.citizenOf(person)]
        )
      )[0].n;
    }
    return out;
  };
  const exported = (result) =>
    Object.fromEntries(
      OWNED.map((table) => [
        table,
        result?.categories?.find((c) => c.category === table.replace(/^mica_/, ''))?.rows?.length
      ])
    );
  const clock = (result) =>
    result?.categories
      ?.find((c) => c.category === 'settings')
      ?.rows?.filter((row) => row.app === 'clock' && row.setting_key === 'format')
      .map((row) => row.setting_value);

  step(`${kind}: 1 and 2 export their data`);
  const aRows = await counts(PEOPLE[1]);
  const bRows = await counts(PEOPLE[2]);
  check(
    `${kind}: 1 has rows in every table checked`,
    Object.values(aRows).every((n) => n > 0),
    true
  );
  const aExport = await shape.call(A, 'privacy', 'export');
  const bExport = await shape.call(B, 'privacy', 'export');
  check(`${kind}: 1's export holds exactly 1's rows`, exported(aExport), aRows);
  check(`${kind}: 2's export holds exactly 2's rows`, exported(bExport), bRows);
  check(`${kind}: 1's export has 1's clock setting`, clock(aExport), ['"24h"']);
  check(`${kind}: 2's export does not`, clock(bExport), []);

  /**
   * MICA-429: a follow and a reaction are kept when taken back, and doing it again is a new row
   * beside the kept one. Then 1's delete erases 1's account, and every follow and reaction of
   * 1's with it, either way round: 2's follower count and 2's reaction totals stop counting 1.
   */
  step(`${kind}: 1 and 2 follow each other, and 1 reacts to 2's DM`);
  const blabberAccount = async (src, handle) =>
    (await shape.call(src, 'accounts', 'mine', { app: 'blabber' }))?.rows?.[0] ??
    (await shape.call(src, 'accounts', 'create', { app: 'blabber', handle }));
  const a = await blabberAccount(A, `pa_${kind}`);
  const b = await blabberAccount(B, `pb_${kind}`);
  const follow = (src, from, to, action = 'follow') =>
    shape.call(src, 'accounts', action, {
      app: 'blabber',
      follower_account_id: from,
      followee_account_id: to
    });
  await follow(B, b?.id, a?.id);
  await follow(A, a?.id, b?.id);
  await follow(A, a?.id, b?.id, 'unfollow');
  await follow(A, a?.id, b?.id);
  const followRows = async (from, to) =>
    (
      await shape.rows(
        'SELECT `status` FROM `mica_account_follows` WHERE `follower_account_id` = ? AND `followee_account_id` = ? ORDER BY `id`',
        [from, to]
      )
    ).map((r) => r.status);
  check(
    `${kind}: an unfollow keeps its row, and a follow again is a new one beside it`,
    await followRows(a?.id, b?.id),
    ['deleted', 'active']
  );
  const dm = await shape.call(B, 'dms', 'send', {
    app: 'blabber',
    account_id: b?.id,
    peer_account_id: a?.id,
    body: 'react to this'
  });
  const react = (action) =>
    shape.call(A, 'accounts', action, {
      app: 'blabber',
      account_id: a?.id,
      target_table: 'mica_blabber_dms',
      target_id: dm?.id,
      emoji: '👍'
    });
  await react('react');
  await react('unreact');
  await react('react');
  check(
    `${kind}: an unreact keeps its row, and a react again is a new one beside it`,
    (
      await shape.rows(
        "SELECT `status` FROM `mica_account_reactions` WHERE `account_id` = ? AND `target_table` = 'mica_blabber_dms' AND `target_id` = ? ORDER BY `id`",
        [a?.id, dm?.id]
      )
    ).map((r) => r.status),
    ['deleted', 'active']
  );
  const twoSees = async () => {
    const graph = await shape.call(B, 'accounts', 'follows', {
      app: 'blabber',
      account_id: b?.id,
      viewer_account_id: b?.id
    });
    const totals = await shape.call(B, 'accounts', 'reactionsFor', {
      app: 'blabber',
      target_table: 'mica_blabber_dms',
      target_ids: [dm?.id]
    });
    return [graph?.followers, graph?.following, totals?.[dm?.id]?.counts];
  };
  check(`${kind}: 2 counts 1's follow, 2's follow of 1, and 1's reaction`, await twoSees(), [
    1,
    1,
    { '👍': 1 }
  ]);

  step(`${kind}: 1 deletes their data`);
  const typo = await shape.call(A, 'privacy', 'delete', { confirm: 'delete' });
  check(
    `${kind}: the wrong word is refused, and deletes nothing`,
    [typo?.key, await counts(PEOPLE[1])],
    ['server.privacy.confirmRequired', aRows]
  );
  const numberBefore = await shape.numberOf(PEOPLE[1]);
  const allBefore = await counts(PEOPLE[1], true);
  const deleted = await shape.call(A, 'privacy', 'delete', { confirm: 'DELETE' });
  check(`${kind}: the delete completes`, [deleted?.complete, deleted?.failed], [true, []]);
  const aAfter = await counts(PEOPLE[1]);
  check(
    `${kind}: 1's settings, contacts and call log are erased`,
    [aAfter.mica_settings, aAfter.mica_contacts, aAfter.mica_phone_call_log],
    [0, 0, 0]
  );
  check(`${kind}: and every row of 1's is kept`, await counts(PEOPLE[1], true), allBefore);
  check(
    `${kind}: 1 keeps the phone number, which is the device's`,
    await shape.numberOf(PEOPLE[1]),
    numberBefore
  );
  check(`${kind}: 2's rows are untouched`, await counts(PEOPLE[2]), bRows);
  check(
    `${kind}: 2 counts no follow and no reaction of 1's erased account, either way (MICA-429)`,
    await twoSees(),
    [0, 0, {}]
  );
  check(
    `${kind}: and every one of them is kept, erased`,
    [await followRows(a?.id, b?.id), await followRows(b?.id, a?.id)],
    [['erased', 'erased'], ['erased']]
  );
  const shared = (
    await shape.rows(
      'SELECT `conversation_id` FROM `mica_messages` WHERE `citizenid` = ? AND `message` IS NOT NULL AND `external_sender` IS NULL ORDER BY `id` LIMIT 1',
      [shape.citizenOf(PEOPLE[2])]
    )
  )[0]?.conversation_id;
  const page = await shape.call(B, 'messages', 'get', { conversation_id: shared });
  check(
    `${kind}: 2 still reads their own texts in the thread 1 started`,
    page?.rows?.map((m) => m.message).filter((m) => m === 'are you there'),
    ['are you there']
  );
  check(
    `${kind}: 1's export now has no clock setting`,
    clock(await shape.call(A, 'privacy', 'export')),
    []
  );
  check(
    `${kind}: a second delete within the hour is refused`,
    (await shape.call(A, 'privacy', 'delete', { confirm: 'DELETE' }))?.key,
    'server.privacy.deleteTooSoon'
  );

  /**
   * MICA-342. The delete took 1 out of the thread with 2, but 2 is still in it, so the thread
   * stayed active and kept the pair's key. A new thread between them was then a duplicate key,
   * and each side was told only that something went wrong. Leaving a 1:1 now releases its key.
   * The next thread between the two is a fresh one that both of them reach, and the old one
   * stays 2's to read. A leave breaks the pair in the same way, so it is checked the same way.
   */
  step(`${kind}: after the delete, 1 and 2 start a thread with each other again`);
  const twoNumber = await shape.numberOf(PEOPLE[2]);
  const fresh = await shape.call(A, 'conversations', 'create', { phone: twoNumber });
  check(
    `${kind}: 1 starts a new thread with 2, not the one 1 was taken out of`,
    [typeof fresh?.id, fresh?.id === shared],
    ['number', false]
  );
  check(
    `${kind}: 2 starting one with 1 finds that new thread`,
    (await shape.call(B, 'conversations', 'create', { phone: numberBefore }))?.id,
    fresh?.id
  );
  const mark = shape.runtime.sent.length;
  await shape.call(B, 'messages', 'send', { conversation_id: fresh?.id, message: 'welcome back' });
  check(
    `${kind}: 2's text in it reaches 1`,
    shape.runtime
      .since(mark, (m) => m.event === RECEIVED)
      .map((m) => [m.target, m.args[0].conversation_id, m.args[0].message]),
    [[A, fresh?.id, 'welcome back']]
  );
  const inbox = async (src) =>
    (await shape.call(src, 'conversations', 'get', {}))?.rows?.map((c) => c.id) ?? [];
  const aInbox = await inbox(A);
  check(
    `${kind}: 1's inbox has the new thread and not the old one`,
    [aInbox.includes(fresh?.id), aInbox.includes(shared)],
    [true, false]
  );
  const bInbox = await inbox(B);
  const oldPage = await shape.call(B, 'messages', 'get', { conversation_id: shared });
  check(
    `${kind}: 2's inbox has both, and the old thread still reads`,
    [
      bInbox.includes(fresh?.id),
      bInbox.includes(shared),
      oldPage?.rows?.some((m) => m.message === 'are you there')
    ],
    [true, true, true]
  );
  // MICA-350: 2 sees the number of the phone 1 was on, and the pair both are in carries none.
  const listed = async (src, id) =>
    (await shape.call(src, 'conversations', 'get', {}))?.rows?.find((c) => c.id === id);
  const oldRow = await listed(B, shared);
  const freshRow = await listed(B, fresh?.id);
  check(
    `${kind}: 2's list names 1's number on the old thread, and nothing on the new one`,
    [oldRow?.absent_number, freshRow ? 'absent_number' in freshRow : 'missing'],
    [numberBefore, false]
  );
  // MICA-349: the old thread reads, and a text typed into it would reach nobody.
  check(
    `${kind}: 2's text into the thread 1 was taken out of is refused`,
    (await shape.call(B, 'messages', 'send', { conversation_id: shared, message: 'hello?' }))?.key,
    'server.messages.noRecipient'
  );

  step(`${kind}: 2 leaves the new thread, and they start one again`);
  check(
    `${kind}: 2, who is not its admin, leaves it`,
    await shape.call(B, 'conversations', 'delete', { id: fresh?.id }),
    true
  );
  const third = await shape.call(B, 'conversations', 'create', { phone: numberBefore });
  check(
    `${kind}: 2 starting one with 1 gets a new thread`,
    [typeof third?.id, third?.id === fresh?.id],
    ['number', false]
  );
  check(
    `${kind}: and 1 starting one with 2 finds it`,
    (await shape.call(A, 'conversations', 'create', { phone: twoNumber }))?.id,
    third?.id
  );
  check(
    `${kind}: 1's list names 2's number on the thread 2 left`,
    (await listed(A, fresh?.id))?.absent_number,
    twoNumber
  );
};

/* ------------------------------------------------------------------ a thread nobody else is in */

/**
 * A text into a 1:1 with nobody else in it is refused, and says why (MICA-349).
 *
 * Since MICA-342 the side that leaves unpairs the thread and the side that stays keeps it to
 * read. Typing into it stored a text that reached nobody. Whether anyone else is still in it
 * is a NOT EXISTS over the membership table, with the pair columns NULL after the leave,
 * which the unit suites only stub. So this asks the real one. Before the leave the same thread
 * delivers, so the refusal is not a send that never worked. After it, a new thread between the
 * two reaches the other side again. A group whose other members all left is not a 1:1, and
 * its last member still posts. Last, the other kind of 1:1 with nobody else in it: one started
 * to a number nobody holds.
 */
const runLeftThread = async (shape, { A, B, D }) => {
  const { kind } = shape;
  const oneNumber = await shape.numberOf(PEOPLE[1]);
  const twoNumber = await shape.numberOf(PEOPLE[2]);
  const rowsIn = async (id) =>
    (await shape.rows('SELECT `id` FROM `mica_messages` WHERE `conversation_id` = ?', [id])).length;

  step(`${kind}: 1 texts 2, then leaves the thread`);
  const thread = await shape.call(B, 'conversations', 'create', { phone: oneNumber });
  check(`${kind}: 2 has a thread with 1`, typeof thread?.id, 'number');
  let mark = shape.runtime.sent.length;
  await shape.call(A, 'messages', 'send', { conversation_id: thread?.id, message: 'still here?' });
  check(
    `${kind}: before the leave, 1's text reaches 2`,
    shape.runtime
      .since(mark, (m) => m.event === RECEIVED)
      .map((m) => [m.target, m.args[0].conversation_id, m.args[0].message]),
    [[B, thread?.id, 'still here?']]
  );
  check(
    `${kind}: 1, who is not its admin, leaves it`,
    await shape.call(A, 'conversations', 'delete', { id: thread?.id }),
    true
  );

  step(`${kind}: 2 texts into the thread 1 left`);
  const before = await rowsIn(thread?.id);
  mark = shape.runtime.sent.length;
  const refused = await shape.call(B, 'messages', 'send', {
    conversation_id: thread?.id,
    message: 'are you there'
  });
  check(
    `${kind}: the text is refused, saying no one else is there`,
    refused?.key,
    'server.messages.noRecipient'
  );
  check(
    `${kind}: nothing is written and nothing is pushed`,
    [await rowsIn(thread?.id), shape.runtime.since(mark, (m) => m.event === RECEIVED).length],
    [before, 0]
  );
  check(
    `${kind}: 2 still reads the thread`,
    (await shape.call(B, 'messages', 'get', { conversation_id: thread?.id }))?.rows?.some(
      (m) => m.message === 'still here?'
    ),
    true
  );

  step(`${kind}: 2 starts a new thread with 1`);
  const again = await shape.call(B, 'conversations', 'create', { phone: oneNumber });
  check(
    `${kind}: it is a new thread, not the one 1 left`,
    [typeof again?.id, again?.id === thread?.id],
    ['number', false]
  );
  check(
    `${kind}: 1 starting one with 2 finds it`,
    (await shape.call(A, 'conversations', 'create', { phone: twoNumber }))?.id,
    again?.id
  );
  const list = (await shape.call(B, 'conversations', 'get', {}))?.rows ?? [];
  const leftRow = list.find((c) => c.id === thread?.id);
  const againRow = list.find((c) => c.id === again?.id);
  check(
    `${kind}: 2's list names 1's number on the thread 1 left (MICA-350), and nothing on the new one`,
    [leftRow?.absent_number, againRow ? 'absent_number' in againRow : 'missing'],
    [oneNumber, false]
  );
  mark = shape.runtime.sent.length;
  const sent = await shape.call(B, 'messages', 'send', {
    conversation_id: again?.id,
    message: 'there you are'
  });
  check(
    `${kind}: 2's text in it is sent and reaches 1`,
    [
      typeof sent?.id,
      shape.runtime
        .since(mark, (m) => m.event === RECEIVED)
        .map((m) => [m.target, m.args[0].conversation_id, m.args[0].message])
    ],
    ['number', [[A, again?.id, 'there you are']]]
  );

  step(`${kind}: a group whose other members left still takes its last member's text`);
  const group = await shape.call(A, 'conversations', 'create', {
    participants: [twoNumber, await shape.numberOf(PEOPLE[4])]
  });
  check(
    `${kind}: 1 starts a group with 2 and 4`,
    [typeof group?.id, group?.is_group],
    ['number', true]
  );
  check(
    `${kind}: 2 and 4 leave it`,
    [
      await shape.call(B, 'conversations', 'delete', { id: group?.id }),
      await shape.call(D, 'conversations', 'delete', { id: group?.id })
    ],
    [true, true]
  );
  const alone = await shape.call(A, 'messages', 'send', {
    conversation_id: group?.id,
    message: 'anyone?'
  });
  check(
    `${kind}: 1's text into it is sent, not refused`,
    [typeof alone?.id, alone?.key, await rowsIn(group?.id)],
    ['number', undefined, 1]
  );

  /**
   * The other kind of thread with nobody else in it. A `phone` nobody holds (and no line
   * answers) is refused at create with no thread at all. A `participants` list of only such
   * numbers makes a 1:1 with no pair and the caller as its only member. 5550404 sits in the
   * exchange no generated number is drawn from, and nothing in this harness seeds it.
   */
  step(`${kind}: 1 starts a thread with a number nobody holds, and texts into it`);
  const solo = await shape.call(A, 'conversations', 'create', { participants: ['5550404'] });
  const unheard = await shape.call(A, 'messages', 'send', {
    conversation_id: solo?.id,
    message: 'hello?'
  });
  check(
    `${kind}: the thread exists, and the text is refused with nothing written`,
    [typeof solo?.id, solo?.is_group, unheard?.key, await rowsIn(solo?.id)],
    ['number', false, 'server.messages.noRecipient', 0]
  );
  check(
    `${kind}: it carries the number dialled, in the reply and in 1's list (MICA-350)`,
    [
      solo?.absent_number,
      (await shape.call(A, 'conversations', 'get', {}))?.rows?.find((c) => c.id === solo?.id)
        ?.absent_number
    ],
    ['5550404', '5550404']
  );
};

/* ------------------------------------------------------------------ moderation pushes */

/** Staff, for the moderation flow: the one who takes content down and puts it back. */
const MODERATOR = {
  src: 41,
  name: 'Moss Test',
  license: 'license:' + 'f1'.repeat(20),
  citizenid: 'CIT_F427',
  phone: '5550041',
  bank: 0,
  job: 'unemployed'
};
/** Connected, in nothing the flow moderates: whoever a push must not reach. */
const STRANGER = {
  src: 42,
  name: 'Gale Test',
  license: 'license:' + 'f2'.repeat(20),
  citizenid: 'CIT_G427',
  phone: '5550042',
  bank: 0,
  job: 'unemployed'
};

/** A player whose data is erased mid-flow, so one end of a DM is an erased account. */
const IVY = {
  src: 43,
  name: 'Ivy Test',
  license: 'license:' + 'f3'.repeat(20),
  citizenid: 'CIT_I427',
  phone: '5550043',
  bank: 0,
  job: 'unemployed'
};
/** A new character under Ivy's citizenid and license, as ESX reissues a deleted one. */
const IVY_AGAIN = { ...IVY, src: 44, name: 'Ione Test', phone: '5550044' };

/**
 * A takedown and a restore tell exactly the players who can see the row (MICA-427), through
 * the shipped `reports:resolve` and `reports:reopen` against MariaDB: the audience query
 * (`moderationAudience`, and the DM's own) runs on the oxmysql stand-in, never a stub.
 *
 * Three rows, each written and reported through the shipped handlers. A group text in a thread
 * 1 made with 2 and 4, and a Dark Chat message in a channel 1 made and 2 and 4 joined, where 4
 * has left both: the push goes to the live members, 1 and 2, under the thread or the channel,
 * and never to 4, who left, or the stranger, who was never in it. A Blabber DM from 1 to 2: each
 * end is told under its own peer's account, and 4, who holds a Blabber account too, and the
 * stranger are told nothing. Each check reads the row's status straight from the table beside
 * every `moderation` push anybody was sent, so a push for a write that did not land, or one to
 * an extra player, both fail. Each takedown is then reopened, to the same audience.
 */
const runModerationPush = async (shape, live) => {
  const { kind } = shape;
  const { A, B, D } = live;
  const M = MODERATOR.src;
  const S = STRANGER.src;
  const call = (src, service, action, data) => {
    shape.bundle().__resetRateLimits();
    return shape.call(src, service, action, data);
  };

  /**
   * A person beyond `PEOPLE`, with a qb `players` row where the shape has one: replaced, so a
   * new character under a reissued citizenid carries its own name.
   */
  const connectExtra = async (person) => {
    if (kind === 'qb') {
      await shape.rows('REPLACE INTO players (citizenid, charinfo) VALUES (?, ?)', [
        person.citizenid,
        JSON.stringify({
          firstname: person.name.split(' ')[0],
          lastname: 'Test',
          phone: person.phone
        })
      ]);
    }
    await shape.connect(person.src, person);
  };

  step(`${kind}: a moderator and a stranger connect`);
  for (const person of [MODERATOR, STRANGER]) await connectExtra(person);
  shape.runtime.grantAce(M, 'mica.admin');

  step(`${kind}: 1 texts a group thread with 2 and 4, and 4 leaves it`);
  const others = [await shape.numberOf(PEOPLE[2]), await shape.numberOf(PEOPLE[4])];
  const thread = await call(A, 'conversations', 'create', { participants: others });
  const text = await call(A, 'messages', 'send', {
    conversation_id: thread?.id,
    message: 'moderate me'
  });
  await call(D, 'conversations', 'delete', { id: thread?.id });

  step(`${kind}: 1 opens a Dark Chat channel, 2 and 4 join, 4 leaves, and 1 posts`);
  const channel = await call(A, 'darkchat', 'create', { name: `mod ${kind}`, alias: 'one' });
  for (const [src, alias] of [
    [B, 'two'],
    [D, 'four']
  ]) {
    await call(src, 'darkchat', 'join', { code: channel?.code, alias });
  }
  await call(D, 'darkchat', 'leave', { channel_id: channel?.channel?.id });
  const post = await call(A, 'darkchat_messages', 'send', {
    channel_id: channel?.channel?.id,
    body: 'moderate me too'
  });

  step(`${kind}: 1 DMs 2 on Blabber`);
  const blabberOf = async (src) =>
    (await call(src, 'accounts', 'mine', { app: 'blabber' }))?.rows?.[0]?.id;
  const [a, b, d] = [await blabberOf(A), await blabberOf(B), await blabberOf(D)];
  const dm = await call(A, 'dms', 'send', {
    app: 'blabber',
    account_id: a,
    peer_account_id: b,
    body: 'moderate this DM'
  });

  step(`${kind}: 1 and 2 save Spark profiles`);
  const sparkOf = async (src, name) => {
    const photo = await call(src, 'media', 'create', { kind: 'photo', data: PNG });
    return call(src, 'spark', 'save', {
      display_name: name,
      age: 30,
      bio: `moderate ${name}`,
      photos: [{ photo_id: photo?.id }]
    });
  };
  const profile = await sparkOf(A, 'One');
  // 2's own, so 2 has a deck to have seen 1's on, and may report it.
  const reporterProfile = await sparkOf(B, 'Two');

  /*
   * An end erased under a citizenid that comes back (MICA-429). Ivy claims a Blabber account, 2
   * DMs her, she reports it (a pending report outlives her delete), then deletes her data, which
   * erases her account. She drops, and a new character with her citizenid connects, as ESX
   * reissues a deleted one. The DM is 2's row and stays up: taking it down tells 2, under Ivy's
   * erased account, and never the newcomer.
   */
  step(`${kind}: 2 DMs Ivy; she reports it, deletes her data, and a new character takes her id`);
  await connectExtra(IVY);
  const ivy = (await call(IVY.src, 'accounts', 'create', { app: 'blabber', handle: `ivy_${kind}` }))
    ?.id;
  const toErased = await call(B, 'dms', 'send', {
    app: 'blabber',
    account_id: b,
    peer_account_id: ivy,
    body: 'to somebody about to go'
  });
  const erasedReport = (
    await call(IVY.src, 'reports', 'create', {
      targetTable: 'mica_blabber_dms',
      targetId: toErased?.id,
      category: 'spam'
    })
  )?.id;
  const purge = await call(IVY.src, 'privacy', 'delete', { confirm: 'DELETE' });
  await shape.disconnect(IVY.src);
  await connectExtra(IVY_AGAIN);
  const one = async (sql, params) => Object.values((await shape.rows(sql, params))[0] ?? {})[0];
  check(
    `${kind}: Ivy's account is erased, her report pending, and her citizenid is on a new character`,
    [
      purge?.complete,
      await one('SELECT `status` FROM `mica_accounts` WHERE `id` = ?', [ivy]),
      await one('SELECT `resolution` FROM `mica_reports` WHERE `id` = ?', [erasedReport]),
      shape.citizenOf(IVY_AGAIN) === shape.citizenOf(IVY)
    ],
    [true, 'erased', 'pending', true]
  );

  const left = async (table, key, id, person) =>
    (
      await shape.rows(
        `SELECT \`left_at\` IS NOT NULL AS gone FROM \`${table}\` WHERE \`${key}\` = ? AND \`citizenid\` = ?`,
        [id, shape.citizenOf(person)]
      )
    ).map((r) => Number(r.gone));
  const made = [thread?.id, text?.id, channel?.channel?.id, post?.id, dm?.id, a, b, d];
  made.push(profile?.id, reporterProfile?.id, ivy, toErased?.id);
  check(
    `${kind}: a text, a Dark Chat post, two DMs and two Spark profiles exist; 4 has left the thread and the channel; 4 has a Blabber account`,
    [
      made.map((x) => typeof x),
      await left('mica_messages_participants', 'conversation_id', thread?.id, PEOPLE[4]),
      await left('mica_darkchat_members', 'channel_id', channel?.channel?.id, PEOPLE[4])
    ],
    [Array(12).fill('number'), [1], [1]]
  );

  const reportOf = async (table, id) =>
    (await call(B, 'reports', 'create', { targetTable: table, targetId: id, category: 'spam' }))
      ?.id;
  const statusOf = async (table, id) =>
    (await shape.rows(`SELECT \`status\` FROM \`${table}\` WHERE \`id\` = ?`, [id]))[0]?.status;
  /** Every `moderation` push anybody was sent while `work` ran, by target. */
  const moderated = async (table, id, work) => {
    const mark = shape.runtime.sent.length;
    const reply = await work();
    await shape.settle();
    const pushes = shape.runtime
      .since(mark, (m) => m.event === APP_EVENT && m.args[0]?.event === 'moderation')
      .map((m) => [m.target, m.args[0].app, m.args[0].payload])
      .sort((x, y) => x[0] - y[0]);
    return { ok: reply?.ok === true, status: await statusOf(table, id), pushes };
  };
  /** The pushes a case expects: one per player it names, under the parent that player sees. */
  const told = (c, action) =>
    c.told
      .map(([src, parent]) => [
        src,
        c.app,
        { service: c.service, id: c.id, action, parent_id: parent }
      ])
      .sort((x, y) => x[0] - y[0]);

  const cases = [
    {
      what: "1's group text",
      table: 'mica_messages',
      id: text?.id,
      app: 'messages',
      service: 'messages',
      told: [
        [A, thread?.id],
        [B, thread?.id]
      ],
      who: '1 and 2 are told, 4 (who left) and the stranger are not'
    },
    {
      what: "1's Dark Chat post",
      table: 'mica_darkchat_messages',
      id: post?.id,
      app: 'darkchat',
      service: 'darkchat_messages',
      told: [
        [A, channel?.channel?.id],
        [B, channel?.channel?.id]
      ],
      who: '1 and 2 are told, 4 (who left) and the stranger are not'
    },
    {
      what: "1's DM to 2",
      table: 'mica_blabber_dms',
      id: dm?.id,
      app: 'blabber',
      service: 'dms',
      told: [
        [A, b],
        [B, a]
      ],
      who: 'each end is told under its peer, 4 and the stranger are not'
    },
    {
      what: "1's Spark profile",
      table: 'mica_spark',
      id: profile?.id,
      app: 'spark',
      service: 'spark',
      told: [[A, null]],
      who: 'only 1, its owner, is told: not 2, on whose deck it was, nor the stranger'
    },
    {
      what: "2's DM to Ivy's erased account",
      table: 'mica_blabber_dms',
      id: toErased?.id,
      app: 'blabber',
      service: 'dms',
      report: erasedReport,
      told: [[B, ivy]],
      who: "only 2 is told: not the new character holding the erased end's citizenid"
    }
  ];
  for (const c of cases) {
    const report = c.report ?? (await reportOf(c.table, c.id));
    if (!(report > 0)) throw new Error(`nobody could report ${c.what}: ${report}`);

    step(`${kind}: the moderator takes down ${c.what}, then reopens the report`);
    check(
      `${kind}: ${c.what} taken down — ${c.who}`,
      await moderated(c.table, c.id, () =>
        call(M, 'reports', 'resolve', { id: report, action: 'moderate' })
      ),
      { ok: true, status: 'moderated', pushes: told(c, 'hidden') }
    );
    check(
      `${kind}: ${c.what} restored — told to the same players, and nobody else`,
      await moderated(c.table, c.id, () => call(M, 'reports', 'reopen', { id: report })),
      { ok: true, status: 'active', pushes: told(c, 'restored') }
    );
  }

  step(`${kind}: the moderator, the stranger and Ivy's successor disconnect`);
  for (const src of [M, S, IVY_AGAIN.src]) await shape.disconnect(src);
};

/* ------------------------------------------------------------------ instants */

/** The process zone for the instants flow: a DST zone that is not the session's (MICA-512). */
const PROCESS_ZONE = 'America/New_York';

/**
 * MICA-512: a time column comes back as the instant it stores, in epoch milliseconds, whatever
 * zone the MariaDB session and the FXServer process are on. oxmysql's `typeCast` reads a
 * DATETIME/TIMESTAMP as the session's wall time and parses it in the process's zone, so with the
 * two on different DST zones both skews are live, and in Europe/Berlin's fall-back hour two
 * instants an hour apart share one wall time. Seeded by instant, in a UTC session, on notes the
 * player created through the handler.
 *
 * The positive control is the raw read: the same rows through the same oxmysql `typeCast` with
 * `SELECT *` must come back wrong, or the harness is not reproducing the skew and the instant
 * reads prove nothing. What is not driven here yet: a NULL time column, and a `timestamp` beside a
 * varchar `read_at` — both are reads through Messages and Blabber that MICA-512's part 2 sweeps.
 */
const runInstants = async (shape, { A }) => {
  const { kind } = shape;
  const call = (data, action = 'create') => {
    shape.bundle().__resetRateLimits();
    return shape.call(A, 'notes', action, data);
  };
  const owner = shape.citizenOf(PEOPLE[1]);
  const FALL_CEST = Date.UTC(2026, 9, 25, 0, 30);
  const FALL_CET = Date.UTC(2026, 9, 25, 1, 30);
  const SPRING = Date.UTC(2026, 2, 29, 1, 30);
  const seeds = [FALL_CEST, FALL_CET, SPRING];

  step(`${kind}: 1 writes three notes, timed in Berlin's fall-back hour and spring-forward gap`);
  const ids = [];
  for (const at of seeds) {
    const note = await call({ title: `instant ${at}`, content: 'MICA-512' });
    if (!(note?.id > 0)) throw new Error(`a seeded note was not created: ${JSON.stringify(note)}`);
    ids.push(note.id);
  }
  const [{ tz: adminZone }] = await shape.rows('SELECT @@session.time_zone AS tz');
  await shape.rows("SET time_zone = '+00:00'");
  try {
    for (const [i, id] of ids.entries()) {
      const changed = await shape.rows(
        'UPDATE `mica_notes` SET `created_at` = FROM_UNIXTIME(?) WHERE `id` = ?',
        [seeds[i] / 1000, id]
      );
      if (changed.affectedRows !== 1) throw new Error(`seeding note ${id} changed nothing`);
    }
  } finally {
    await shape.rows('SET time_zone = ?', [adminZone]);
  }

  const [{ tz: oxZone }] = await shape.oxSession('SELECT @@session.time_zone AS tz');
  const processZone = process.env.TZ;
  await shape.oxSession('SET time_zone = ?', [INBOX_ZONE]);
  process.env.TZ = PROCESS_ZONE;
  try {
    const [fall] = await shape.oxSession(
      "SELECT @@session.time_zone AS tz, DATE_FORMAT(FROM_UNIXTIME(?), '%Y-%m-%d %H:%i:%s') AS cest, " +
        "DATE_FORMAT(FROM_UNIXTIME(?), '%Y-%m-%d %H:%i:%s') AS cet",
      [FALL_CEST / 1000, FALL_CET / 1000]
    );
    check(
      `${kind}: the session is on ${INBOX_ZONE} and the process on ${PROCESS_ZONE}, and two seeded instants share a wall time`,
      [fall.tz, Intl.DateTimeFormat().resolvedOptions().timeZone, fall.cest, fall.cet],
      [INBOX_ZONE, PROCESS_ZONE, '2026-10-25 02:30:00', '2026-10-25 02:30:00']
    );

    step(`${kind}: 1 reads the notes back`);
    const listed = await call({}, 'get');
    if (!Array.isArray(listed)) throw new Error(`notes:get failed: ${JSON.stringify(listed)}`);
    const byId = new Map(listed.map((row) => [row.id, row]));
    const read = ids.map((id) => byId.get(id)?.created_at);
    check(`${kind}: notes:get (findAll) answers each note's instant exactly`, read, seeds);
    check(`${kind}: and the two fall-back notes an hour apart`, read[1] - read[0], 3_600_000);
    const { repo } = shape.bundle().notes;
    const found = [];
    for (const id of ids) found.push((await repo.findById(id, owner))?.created_at);
    check(`${kind}: findById answers each note's instant exactly`, found, seeds);

    // The control: the raw column through the same typeCast lands on the wall time.
    const raw = await shape.oxSession(
      'SELECT * FROM `mica_notes` WHERE `id` IN (?, ?) ORDER BY `id`',
      ids.slice(0, 2)
    );
    check(
      `${kind}: a raw SELECT * through the same oxmysql reads both fall-back notes as one wrong time`,
      [
        raw.length,
        raw[0]?.created_at === raw[1]?.created_at,
        raw.some((row, i) => row.created_at === seeds[i])
      ],
      [2, true, false]
    );

    step(`${kind}: 1 deletes them, and reads the deleted list`);
    for (const id of ids) await call({ id }, 'delete');
    const now = Math.floor(Date.now() / 1000) * 1000;
    const deletedAt = [now - 3 * 3_600_000, now - 3_600_000, now - 2 * 3_600_000];
    await shape.rows("SET time_zone = '+00:00'");
    try {
      for (const [i, id] of ids.entries()) {
        await shape.rows('UPDATE `mica_notes` SET `updated_at` = FROM_UNIXTIME(?) WHERE `id` = ?', [
          deletedAt[i] / 1000,
          id
        ]);
      }
    } finally {
      await shape.rows('SET time_zone = ?', [adminZone]);
    }
    const deleted = await call({}, 'getDeleted');
    if (!Array.isArray(deleted)) throw new Error(`getDeleted failed: ${JSON.stringify(deleted)}`);
    const mine = deleted.filter((row) => ids.includes(row.id));
    check(
      `${kind}: getDeleted (findDeleted) orders by the instant, newest first, and answers it`,
      mine.map((row) => [row.id, row.updated_at, row.created_at]),
      [1, 2, 0].map((i) => [ids[i], deletedAt[i], seeds[i]])
    );
  } finally {
    await shape.oxSession('SET time_zone = ?', [oxZone]);
    if (processZone === undefined) delete process.env.TZ;
    else process.env.TZ = processZone;
  }
};

/**
 * MICA-512 part 2: the hand-written reads, end to end through their handlers, under the same two
 * zones as `runInstants`. The inbox (`conversations:get`, `findForPhone` and the members read): a
 * thread's newest message in the fall-back hour, its own times, a NULL `archived_at` and `left_at`
 * that stay null, and an archive that reads back as a number. A Blabber DM thread
 * (`dms:get`): a `timestamp` `read_at`, null until read and an instant after. And the shade's
 * notifications, whose `read_at` is a varchar: it comes back as the stored string, untouched.
 */
const runInstantsInbox = async (shape, { A, B, D }) => {
  const { kind } = shape;
  const call = (src, service, action, data) => {
    shape.bundle().__resetRateLimits();
    return shape.call(src, service, action, data);
  };
  const FALL_CEST = Date.UTC(2026, 9, 25, 0, 30);
  const FALL_CET = Date.UTC(2026, 9, 25, 1, 30);
  const OPENED = Date.UTC(2026, 9, 24, 22, 0);
  const near = (value) => typeof value === 'number' && Math.abs(value - Date.now()) < 60_000;
  const inUtc = async (work) => {
    const [{ tz }] = await shape.rows('SELECT @@session.time_zone AS tz');
    await shape.rows("SET time_zone = '+00:00'");
    try {
      return await work();
    } finally {
      await shape.rows('SET time_zone = ?', [tz]);
    }
  };
  const seed = async (sql, params) => {
    const changed = await shape.rows(sql, params);
    if (changed.affectedRows !== 1) throw new Error(`seeding changed nothing: ${sql} ${params}`);
  };

  step(`${kind}: 1 opens a group thread and writes twice in it; 2 sends 4 a Blabber DM`);
  const others = [await shape.numberOf(PEOPLE[2]), await shape.numberOf(PEOPLE[4])];
  const thread = await call(A, 'conversations', 'create', { participants: others });
  if (!(thread?.id > 0)) throw new Error(`the thread was not created: ${JSON.stringify(thread)}`);
  for (const text of ['first', 'second']) {
    const sent = await call(A, 'messages', 'send', { conversation_id: thread.id, message: text });
    if (!sent || sent.error !== undefined || sent.ok === false) {
      throw new Error(`a text was not sent: ${JSON.stringify(sent)}`);
    }
  }
  const account = async (src, handle) =>
    (await call(src, 'accounts', 'mine', { app: 'blabber' }))?.rows?.[0] ??
    (await call(src, 'accounts', 'create', { app: 'blabber', handle }));
  const b = await account(B, `ib_${kind}`);
  const d = await account(D, `id_${kind}`);
  if (!(b?.id > 0 && d?.id > 0)) throw new Error(`no Blabber accounts: ${JSON.stringify([b, d])}`);
  const [{ top }] = await shape.rows(
    'SELECT COALESCE(MAX(`id`), 0) AS top FROM `mica_notifications`'
  );
  const dm = await call(B, 'dms', 'send', {
    app: 'blabber',
    account_id: b.id,
    peer_account_id: d.id,
    body: 'MICA-512'
  });
  if (!(dm?.id > 0)) throw new Error(`the DM was not sent: ${JSON.stringify(dm)}`);
  await shape.settle();

  const messageIds = (
    await shape.rows('SELECT `id` FROM `mica_messages` WHERE `conversation_id` = ? ORDER BY `id`', [
      thread.id
    ])
  ).map((r) => r.id);
  if (messageIds.length !== 2) throw new Error(`the thread holds ${messageIds.length} texts`);
  await inUtc(async () => {
    await seed('UPDATE `mica_messages` SET `created_at` = FROM_UNIXTIME(?) WHERE `id` = ?', [
      FALL_CEST / 1000,
      messageIds[0]
    ]);
    await seed('UPDATE `mica_messages` SET `created_at` = FROM_UNIXTIME(?) WHERE `id` = ?', [
      FALL_CET / 1000,
      messageIds[1]
    ]);
    await seed(
      'UPDATE `mica_messages_conversations` SET `created_at` = FROM_UNIXTIME(?), `updated_at` = FROM_UNIXTIME(?) WHERE `id` = ?',
      [OPENED / 1000, FALL_CET / 1000, thread.id]
    );
    await seed('UPDATE `mica_blabber_dms` SET `created_at` = FROM_UNIXTIME(?) WHERE `id` = ?', [
      FALL_CEST / 1000,
      dm.id
    ]);
  });

  const [{ tz: oxZone }] = await shape.oxSession('SELECT @@session.time_zone AS tz');
  const processZone = process.env.TZ;
  await shape.oxSession('SET time_zone = ?', [INBOX_ZONE]);
  process.env.TZ = PROCESS_ZONE;
  try {
    const [zones] = await shape.oxSession('SELECT @@session.time_zone AS tz');
    check(
      `${kind}: the session is on ${INBOX_ZONE} and the process on ${PROCESS_ZONE}`,
      [zones.tz, Intl.DateTimeFormat().resolvedOptions().timeZone],
      [INBOX_ZONE, PROCESS_ZONE]
    );

    /** 1's row for the thread, walking the inbox until it turns up. */
    const inboxRow = async () => {
      let cursor = null;
      for (let pages = 0; pages < 50; pages += 1) {
        const page = await call(A, 'conversations', 'get', { limit: 50, cursor });
        if (!Array.isArray(page?.rows)) throw new Error(`a page failed: ${JSON.stringify(page)}`);
        const row = page.rows.find((r) => r.id === thread.id);
        if (row || !page.nextCursor) return row;
        cursor = page.nextCursor;
      }
      throw new Error('the inbox never ended');
    };

    step(`${kind}: 1 reads the inbox`);
    const row = await inboxRow();
    check(
      `${kind}: the thread's newest text is the later of the two in the fall-back hour, exactly`,
      // `last_message_time` is read as an instant and answered as the preview's `created_at`.
      row?.last_message?.created_at,
      FALL_CET
    );
    check(
      `${kind}: the thread's own created_at and updated_at are its instants`,
      [row?.created_at, row?.updated_at],
      [OPENED, FALL_CET]
    );
    check(`${kind}: an unarchived thread's archived_at is null, not 0`, row?.archived_at, null);
    check(
      `${kind}: every live member's left_at is null, and each joined at an instant`,
      (row?.participants ?? []).map((p) => [p.left_at, typeof p.created_at]),
      [0, 1, 2].map(() => [null, 'number'])
    );
    await call(A, 'conversations', 'archive', { id: thread.id, status: 'archived' });
    check(
      `${kind}: once archived, archived_at reads back as now`,
      near((await inboxRow())?.archived_at),
      true
    );

    step(`${kind}: 4 reads 2's DM, before and after marking it read`);
    const thread4 = async () =>
      (
        await call(D, 'dms', 'get', { app: 'blabber', account_id: d.id, peer_account_id: b.id })
      )?.rows?.find((r) => r.id === dm.id);
    const unread = await thread4();
    check(
      `${kind}: the DM's created_at is its instant, and its timestamp read_at is null`,
      [unread?.created_at, unread?.read_at],
      [FALL_CEST, null]
    );
    await call(D, 'dms', 'read', { app: 'blabber', account_id: d.id, peer_account_id: b.id });
    check(`${kind}: once read, read_at reads back as now`, near((await thread4())?.read_at), true);

    step(`${kind}: 4 marks the DM's notification read`);
    const notice = (
      await shape.rows(
        'SELECT `id` FROM `mica_notifications` WHERE `id` > ? AND `citizenid` = ? ORDER BY `id`',
        [top, shape.citizenOf(PEOPLE[4])]
      )
    ).map((r) => r.id);
    if (notice.length !== 1) throw new Error(`the DM left ${notice.length} notifications for 4`);
    await call(D, 'notifications', 'markAsRead', { ids: notice });
    const shade = await call(D, 'notifications', 'getShadeNotifications', {});
    const [{ stored }] = await shape.rows(
      'SELECT `read_at` AS stored FROM `mica_notifications` WHERE `id` = ?',
      notice
    );
    const read = (Array.isArray(shade) ? shade : []).find((n) => n.id === notice[0])?.read_at;
    check(
      `${kind}: the varchar read_at comes back as the stored string, untouched`,
      [typeof stored, read],
      ['string', stored]
    );
  } finally {
    await shape.oxSession('SET time_zone = ?', [oxZone]);
    if (processZone === undefined) delete process.env.TZ;
    else process.env.TZ = processZone;
  }
};

/* ------------------------------------------------------------------ hodlr jumps */

/**
 * MICA-148: the coin moved by something in the world. A jump is `floor(p(1 + j))` up or
 * `ceil(p / (1 + j))` down, `j` a share of `min(mica_hodlr_jump_pct, mica_hodlr_spread_pct)`,
 * reflected off the 50/5000 band, written to the price history as a tick is, and refused while
 * the market is closed, switched off, or inside one cooldown every trigger shares.
 *
 * Every opening price is a history row the harness writes, and a restart reads it back the way a
 * server reopens: a jump at 4990 cannot be reached by ticking. A restart also starts the jump
 * cooldown afresh, which is why each case begins with one. Each refusal has its positive twin in
 * the case before or after it. Read straight from MariaDB: the newest history row is the price a
 * restart restores, so each jump is also proven to survive one.
 *
 * The sale trigger runs with the session on Europe/Berlin and the process on America/New_York:
 * its 30-minute age is `UNIX_TIMESTAMP(created_at)` against `UNIX_TIMESTAMP()`, and a listing 29
 * minutes old must not move the coin where one 31 minutes old does. Not driven here: the export
 * from a Lua resource (the outcome as a Lua table) and its console line naming the invoker.
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const runHodlrJump = async (shape, { A, B }) => {
  const { kind } = shape;
  const call = (src, service, action, data) => {
    shape.bundle().__resetRateLimits();
    return shape.call(src, service, action, data);
  };
  const jump = async (direction, strength) =>
    (
      await (strength === undefined
        ? shape.invoke('fake_dispatch', 'TriggerHodlrJump', direction)
        : shape.invoke('fake_dispatch', 'TriggerHodlrJump', direction, strength))
    ).result;
  const reason = (outcome) => (outcome?.ok ? 'ok' : outcome?.reason);
  const history = async () => {
    const [{ n, newest }] = await shape.rows(
      'SELECT COUNT(*) AS n, (SELECT `price` FROM `mica_hodlr_price_history` ORDER BY `id` DESC LIMIT 1) AS newest FROM `mica_hodlr_price_history`'
    );
    return { n: Number(n), newest: newest === null ? null : Number(newest) };
  };
  const quote = async () => {
    const answer = await call(A, 'hodlr', 'price');
    return answer?.ready ? answer.current : 'closed';
  };
  /** Restart, and wait for the market to answer: open at `want`, or closed. */
  const restartUntil = async (want) => {
    await shape.restart();
    const by = Date.now() + 10_000;
    for (;;) {
      const now = await quote();
      if (now === want || Date.now() > by) return now;
      await sleep(50);
    }
  };
  const reopenAt = async (price) => {
    await shape.rows('INSERT INTO `mica_hodlr_price_history` (`price`) VALUES (?)', [price]);
    const opened = await restartUntil(price);
    if (opened !== price) throw new Error(`the market reopened at ${opened}, not ${price}`);
  };

  step(`${kind}: the market reopens at 1000, and another resource jumps the coin up`);
  await reopenAt(1000);
  const before = await history();
  const up = await jump('up');
  check(`${kind}: TriggerHodlrJump answers the price before and after`, up, {
    ok: true,
    value: { previous: 1000, price: 1020 }
  });
  check(
    `${kind}: the jump is one new history row, and the price every reader is quoted`,
    [(await history()).n - before.n, (await history()).newest, await quote()],
    [1, 1020, 1020]
  );
  step(`${kind}: a second jump inside the cooldown, and a direction that is none`);
  check(
    `${kind}: the cooldown refuses it, and writes nothing`,
    [reason(await jump('down')), (await history()).n - before.n],
    ['rate_limited', 1]
  );
  check(
    `${kind}: 'sideways' is refused as invalid`,
    reason(await jump('sideways')),
    'invalid_args'
  );
  check(`${kind}: and so is a strength above 1`, reason(await jump('up', 1.5)), 'invalid_args');
  step(`${kind}: a restart restores the jumped price`);
  check(`${kind}: the market reopens at 1020`, await restartUntil(1020), 1020);

  step(`${kind}: at 4990 a full jump up reflects off the ceiling`);
  await reopenAt(4990);
  check(`${kind}: 4990 jumps to 4911, not past 5000`, (await jump('up', 1))?.value, {
    previous: 4990,
    price: 4911
  });
  check(`${kind}: and 4911 is the row a restart reads`, (await history()).newest, 4911);

  step(`${kind}: at a 10% bound, 51 jumps down and reflects off the floor`);
  shape.runtime.setConvar('mica_hodlr_spread_pct', '10');
  shape.runtime.setConvar('mica_hodlr_jump_pct', '10');
  try {
    await reopenAt(51);
    check(`${kind}: 51 jumps to 53, not below 50`, (await jump('down', 1))?.value, {
      previous: 51,
      price: 53
    });
    check(`${kind}: and 53 is the newest row`, (await history()).newest, 53);
  } finally {
    shape.runtime.setConvar('mica_hodlr_spread_pct', undefined);
    shape.runtime.setConvar('mica_hodlr_jump_pct', undefined);
  }

  step(`${kind}: a spread of zero switches jumps off`);
  shape.runtime.setConvar('mica_hodlr_spread_pct', '0');
  try {
    await reopenAt(1000);
    const off = await history();
    check(
      `${kind}: the jump is refused as switched off, and writes nothing`,
      [reason(await jump('up')), (await history()).n - off.n, await quote()],
      ['app_disabled', 0, 1000]
    );
  } finally {
    shape.runtime.setConvar('mica_hodlr_spread_pct', undefined);
  }
  check(`${kind}: with the spread back, the same jump is taken`, reason(await jump('up')), 'ok');

  step(
    `${kind}: marketplace sales, with the session on ${INBOX_ZONE} and the process on ${PROCESS_ZONE}`
  );
  const [{ tz: oxZone }] = await shape.oxSession('SELECT @@session.time_zone AS tz');
  const processZone = process.env.TZ;
  await shape.oxSession('SET time_zone = ?', [INBOX_ZONE]);
  process.env.TZ = PROCESS_ZONE;
  try {
    await reopenAt(1000);
    const list = async (title, price, minutesAgo) => {
      const listing = await call(A, 'marketplace', 'create', {
        title,
        price,
        description: 'MICA-148'
      });
      if (!(listing?.id > 0)) throw new Error(`no listing: ${JSON.stringify(listing)}`);
      const [{ tz }] = await shape.rows('SELECT @@session.time_zone AS tz');
      await shape.rows("SET time_zone = '+00:00'");
      try {
        await shape.rows(
          'UPDATE `mica_marketplace` SET `created_at` = FROM_UNIXTIME(UNIX_TIMESTAMP() - ?) WHERE `id` = ?',
          [minutesAgo * 60, listing.id]
        );
      } finally {
        await shape.rows('SET time_zone = ?', [tz]);
      }
      return listing.id;
    };
    /** The listener is fire and forget: give its read and its row time to land. */
    const landed = async (reply) => {
      await sleep(300);
      await shape.settle();
      return reply;
    };
    const closeBy1 = async (id) => landed(await call(A, 'marketplace', 'markSold', { id }));
    const buyBy2 = async (id, price) =>
      reason(await landed(await call(B, 'marketplace', 'buy', { id, price })));
    const young = await list('too new to count', 25_000, 29);
    const cheap = await list('too cheap to count', 24_999, 31);
    const closed = await list('old and dear, and closed', 25_000, 31);
    const counts = await list('old and dear enough', 25_000, 31);
    const quiet0 = await history();
    // MICA-521: `markSold` is a close now. Old enough and dear enough, it still counts for nothing.
    check(
      `${kind}: 1 closing an old listing at 25000 with markSold records no sale and moves nothing`,
      [
        await closeBy1(closed),
        await shape.rows(
          'SELECT `status`, `buyer_citizenid` FROM `mica_marketplace` WHERE `id` = ?',
          [closed]
        ),
        (await history()).n - quiet0.n,
        await quote()
      ],
      [true, [{ status: 'removed', buyer_citizenid: null }], 0, 1000]
    );
    // A sale is 2 paying for it (MICA-521).
    if (shape.qb) shape.qb.setBank(B, 200_000);
    if (!shape.qb) {
      check(
        `${kind}: standalone has no money: 2's buy that would count is refused, and moves nothing`,
        [await buyBy2(counts, 25_000), (await history()).n - quiet0.n, await quote()],
        ['insufficient_funds', 0, 1000]
      );
    } else {
      check(
        `${kind}: 2 buying one 29 minutes after listing, and one at 24999, moves nothing`,
        [
          await buyBy2(young, 25_000),
          await buyBy2(cheap, 24_999),
          (await history()).n - quiet0.n,
          await quote()
        ],
        ['ok', 'ok', 0, 1000]
      );
      check(
        `${kind}: 2 buys one 31 minutes after listing, at exactly 25000`,
        await buyBy2(counts, 25_000),
        'ok'
      );
      const moved = await history();
      const lands = moved.newest;
      check(
        `${kind}: and moves the coin by between half and all of the bound, one row`,
        [
          moved.n - quiet0.n,
          (lands >= 1010 && lands <= 1020) || (lands >= 981 && lands <= 991),
          await quote()
        ],
        [1, true, lands]
      );
      check(
        `${kind}: the sale's jump shares the cooldown: the export is refused next`,
        reason(await jump('up')),
        'rate_limited'
      );
    }
  } finally {
    await shape.oxSession('SET time_zone = ?', [oxZone]);
    if (processZone === undefined) delete process.env.TZ;
    else process.env.TZ = processZone;
  }

  if (shape.qb) {
    step(`${kind}: 1 holds a coin, and the price history is lost`);
    // Cheap, so the coin is within what 1 has left in the bank after every flow before this.
    await reopenAt(100);
    check(`${kind}: 1 buys a coin`, reason(await call(A, 'hodlr', 'buy', { quantity: 1 })), 'ok');
    const [{ copy }] = await shape.rows('SELECT COUNT(*) AS copy FROM `mica_hodlr_price_history`');
    await shape.rows(
      'CREATE TEMPORARY TABLE `kix148_history` SELECT * FROM `mica_hodlr_price_history`'
    );
    try {
      await shape.rows('DELETE FROM `mica_hodlr_price_history`');
      check(
        `${kind}: with holdings and no history the market stays closed`,
        await restartUntil('closed'),
        'closed'
      );
      check(
        `${kind}: and a jump does nothing: refused as not ready, no row written`,
        [reason(await jump('up')), (await history()).n],
        ['not_ready', 0]
      );
    } finally {
      await shape.rows('INSERT INTO `mica_hodlr_price_history` SELECT * FROM `kix148_history`');
      await shape.rows('DROP TEMPORARY TABLE `kix148_history`');
    }
    check(`${kind}: the history is put back whole`, (await history()).n, Number(copy));
    check(`${kind}: and the market reopens from it`, await restartUntil(100), 100);
  }
};

/* ------------------------------------------------------------------ marketplace buy */

/** MICA-521: a seller who lists and then leaves, so a buy finds nobody to pay. */
const SELA = {
  src: 47,
  name: 'Sela Test',
  license: 'license:' + '5a'.repeat(20),
  citizenid: 'CIT_S521',
  phone: '5550047',
  bank: 0,
  job: 'unemployed'
};

/**
 * MICA-521: a Marketplace buy, against MariaDB and the qb stand-in's money. 1 sells; 2 and 4 buy.
 *
 * Every refusal is held to three channels: the reply, the listing row read straight from MariaDB
 * (its `updated_at` stamped into the past first, so a claim the handler took and gave back shows
 * even when the status reads the same), and every balance. Standalone has no money, so there no
 * buy goes through and the refusals are the whole flow; on qb the paid buy is the positive
 * control every refusal is measured against.
 *
 * **What this cannot prove:** two statements in flight on oxmysql's pool at once. The shim runs
 * one connection, so the races below interleave the two handlers at every `await`, and the claim
 * statements reach MariaDB one after the other. The claim's own `status = 'active'` predicate is
 * what is judged, not row locking under a pool.
 */
const runMarketplaceBuy = async (shape, live) => {
  const { kind } = shape;
  const { A, B, D } = live;
  const call = (src, service, action, data) => {
    shape.bundle().__resetRateLimits();
    return shape.call(src, service, action, data);
  };
  const buy = (src, id, price) => call(src, 'marketplace', 'buy', { id, price });
  const no = (reason) => ({ ok: false, reason });
  const list = async (src, title, price) => {
    const made = await call(src, 'marketplace', 'create', {
      title,
      price,
      description: 'MICA-521'
    });
    if (!(made?.id > 0)) throw new Error(`no listing: ${JSON.stringify(made)}`);
    return made.id;
  };
  /** The listing as MariaDB holds it, never as a reply describes it. */
  const row = async (id) =>
    (
      await shape.rows(
        'SELECT `citizenid`, `status`, `price`, `buyer_citizenid`, CAST(`updated_at` AS CHAR) AS at FROM `mica_marketplace` WHERE `id` = ?',
        [id]
      )
    )[0] ?? null;
  const sale = async (id) => {
    const r = await row(id);
    return [r.status, r.buyer_citizenid];
  };
  /** Every party's bank, 1, 2 and 4, in that order; null on standalone, which has none. */
  const money = () => (shape.qb ? [A, B, D].map((src) => shape.qb.bank(src)) : null);
  const moved = (before, delta) => before.map((n, i) => n + delta[i]);
  const citB = shape.citizenOf(PEOPLE[2]);
  const citD = shape.citizenOf(PEOPLE[4]);
  /** A buy, and everything the server sent to anyone while it ran, bar the reply itself. */
  const buySeen = async (src, id, price) => {
    const mark = shape.runtime.sent.length;
    const reply = await buy(src, id, price);
    const answer = shape.bundle().responseEventFor('marketplace', 'buy');
    return [reply, shape.runtime.since(mark).filter((m) => m.event !== answer)];
  };
  /**
   * A refusal writes nothing and tells nobody: the row, `updated_at` included (stamped into the
   * past first, so a claim taken and handed back shows), every balance, and no push to anyone.
   */
  const refused = async (label, src, id, price, reason) => {
    if (id !== MISSING) {
      await shape.rows(
        "UPDATE `mica_marketplace` SET `updated_at` = '2026-01-01 00:00:00' WHERE `id` = ?",
        [id]
      );
    }
    const was = [await row(id), money()];
    const [reply, sent] = await buySeen(src, id, price);
    check(
      `${kind}: ${label}`,
      [reply, await row(id), money(), events(sent)],
      [no(reason), ...was, []]
    );
  };

  if (shape.qb) {
    shape.qb.setBank(B, 10_000);
    shape.qb.setBank(D, 10_000);
  }

  step(`${kind}: 1 lists one thing at 100 and one for free`);
  const dear = await list(A, 'kix521 dear', 100);
  const free = await list(A, 'kix521 free', 0);
  await refused('1 buying its own listing is refused as its own', A, dear, 100, 'own_listing');
  await refused('2 buying the free one is refused as free', B, free, 0, 'free');
  await refused('2 offering 99 for the 100 is refused as unavailable', B, dear, 99, 'unavailable');
  await refused('and so is offering 101', B, dear, 101, 'unavailable');
  await refused('a listing that does not exist is unavailable', B, MISSING, 100, 'unavailable');
  shape.runtime.setConvar('mica_bank_transfer_max', '99');
  try {
    await refused('over mica_bank_transfer_max (99) is refused', B, dear, 100, 'exceeds_limit');
  } finally {
    shape.runtime.setConvar('mica_bank_transfer_max', undefined);
  }
  if (shape.qb) {
    shape.qb.setBank(B, 99);
    try {
      await refused(
        '2 with 99 in the bank is refused as short',
        B,
        dear,
        100,
        'insufficient_funds'
      );
    } finally {
      shape.qb.setBank(B, 10_000);
    }
  } else {
    await refused('2 has no money to buy with', B, dear, 100, 'insufficient_funds');
  }

  step(`${kind}: a seller lists and leaves`);
  await shape.connect(SELA.src, SELA);
  const orphan = await list(SELA.src, 'kix521 seller gone', 10);
  await shape.disconnect(SELA.src);
  await refused('a buy from a seller who is not on is refused', B, orphan, 10, 'seller_offline');

  step(`${kind}: 1 takes a listing down, and 2 tries to buy it`);
  const down = await list(A, 'kix521 taken down', 10);
  check(`${kind}: 1 removes it`, await call(A, 'marketplace', 'remove', { id: down }), true);
  await refused('a removed listing is unavailable', B, down, 10, 'unavailable');

  if (shape.qb) {
    step(`${kind}: 2 buys 1's listing at the price shown`);
    const was = money();
    const [bought, told] = await buySeen(B, dear, 100);
    check(`${kind}: the buy is answered ok`, bought, { ok: true });
    check(
      `${kind}: 1's Marketplace is told it sold, nobody else anything, and nothing sent names 2`,
      [
        told.map((m) => [m.target, m.event, m.args[0]?.app, m.args[0]?.event, m.args[0]?.payload]),
        JSON.stringify(told).includes(citB)
      ],
      [
        [[A, APP_EVENT, 'marketplace', 'sold', { id: dear, title: 'kix521 dear', price: 100 }]],
        false
      ]
    );
    check(`${kind}: MariaDB holds it sold, to 2`, await sale(dear), ['sold', citB]);
    check(
      `${kind}: exactly 100 moves from 2 to 1, and 4 is untouched`,
      money(),
      moved(was, [100, -100, 0])
    );
    const after = money();
    check(
      `${kind}: 4 buying it next, and 2 tapping again, are unavailable, and move nothing`,
      [await buy(D, dear, 100), await buy(B, dear, 100), await sale(dear), money()],
      [no('unavailable'), no('unavailable'), ['sold', citB], after]
    );

    step(`${kind}: 2 and 4 buy one listing at once`);
    const contested = await list(A, 'kix521 contested', 10);
    const before = money();
    shape.bundle().__resetRateLimits();
    const [byB, byD] = await Promise.all([
      shape.call(B, 'marketplace', 'buy', { id: contested, price: 10 }),
      shape.call(D, 'marketplace', 'buy', { id: contested, price: 10 })
    ]);
    const bWon = byB?.ok === true;
    console.log(`    (${bWon ? '2' : '4'} won the contested buy)`);
    check(
      `${kind}: one sale, one debit: the winner is the buyer of record, the loser is unavailable`,
      [[byB, byD].map((r) => (r?.ok ? 'ok' : r?.reason)).sort(), await sale(contested), money()],
      [
        ['ok', 'unavailable'],
        ['sold', bWon ? citB : citD],
        moved(before, bWon ? [10, -10, 0] : [10, 0, -10])
      ]
    );

    for (const close of ['markSold', 'remove']) {
      for (const first of ['buy', 'close']) {
        step(`${kind}: 1's ${close} races 2's buy, the ${first} sent first`);
        const id = await list(A, `kix521 ${close} vs buy`, 10);
        const atStart = money();
        const sendBuy = () => shape.call(B, 'marketplace', 'buy', { id, price: 10 });
        const sendClose = () => shape.call(A, 'marketplace', close, { id });
        shape.bundle().__resetRateLimits();
        const [racer, closed] =
          first === 'buy'
            ? await Promise.all([sendBuy(), sendClose()])
            : (await Promise.all([sendClose(), sendBuy()])).reverse();
        const winner = racer?.ok === true ? 'buy' : closed === true ? 'close' : 'neither';
        console.log(`    (the ${winner} won)`);
        check(
          `${kind}: ${close} against a buy, ${first} first: one wins, and money moves only on a sale`,
          [winner, await sale(id), money(), winner === 'buy' ? closed?.key : racer],
          winner === 'buy'
            ? ['buy', ['sold', citB], moved(atStart, [10, -10, 0]), 'server.marketplace.notActive']
            : ['close', ['removed', null], atStart, no('unavailable')]
        );
      }
    }

    step(`${kind}: the framework refuses the money after the listing is claimed`);
    const retry = await list(A, 'kix521 refused money', 10);
    for (const [who, calls, what] of [
      [PEOPLE[2], ['remove'], "2's debit"],
      [PEOPLE[1], ['add'], "1's credit, and 2 is refunded"]
    ]) {
      const held = money();
      shape.qb.refuse(who, calls);
      let reply;
      try {
        reply = await buy(B, retry, 10);
      } finally {
        shape.qb.refuse(who);
      }
      check(
        `${kind}: ${what} refused: payment_failed, the listing back up with no buyer, no money moved`,
        [reply, await sale(retry), money()],
        [no('payment_failed'), ['active', null], held]
      );
    }
    const was2 = money();
    check(
      `${kind}: with the framework willing again, the same buy goes through`,
      [await buy(B, retry, 10), await sale(retry), money()],
      [{ ok: true }, ['sold', citB], moved(was2, [10, -10, 0])]
    );

    step(`${kind}: the framework refuses 1's credit, and then 2's refund`);
    const stranded = await list(A, 'kix521 stranded', 10);
    const was3 = money();
    shape.qb.refuse(PEOPLE[1], ['add']);
    shape.qb.refuse(PEOPLE[2], ['add']);
    let strandedSeen;
    try {
      strandedSeen = await buySeen(B, stranded, 10);
    } finally {
      shape.qb.refuse(PEOPLE[1]);
      shape.qb.refuse(PEOPLE[2]);
    }
    check(
      `${kind}: payment_failed, and the claim is kept under 2, who paid 10 that reached nobody`,
      [strandedSeen[0], await sale(stranded), money(), events(strandedSeen[1])],
      [no('payment_failed'), ['sold', citB], moved(was3, [0, -10, 0]), []]
    );
  }

  step(`${kind}: 1 reads its own listings, and exports its data`);
  const mine = await call(A, 'marketplace', 'mine', {});
  check(
    `${kind}: mine lists the listing 2 bought, and no row carries a buyer`,
    [
      mine?.rows?.find((r) => r.id === dear)?.status,
      mine?.rows?.filter((r) => 'buyer_citizenid' in r).length
    ],
    [shape.qb ? 'sold' : 'active', 0]
  );
  shape.bundle().__resetPrivacyLimits();
  const exported = await call(A, 'privacy', 'export');
  const listings = exported?.categories?.find((c) => c.category === 'marketplace');
  check(
    `${kind}: 1's export holds that listing, withholds the buyer, and names 2 nowhere in it`,
    [
      listings?.rows?.some((r) => r.id === dear),
      listings?.withheld?.includes('buyer_citizenid'),
      listings?.rows?.filter((r) => 'buyer_citizenid' in r).length,
      JSON.stringify(listings ?? null).includes(citB)
    ],
    [true, true, 0, false]
  );
};

/* ------------------------------------------------------------------ inbox paging */

/** Epoch seconds of a UTC `YYYY-MM-DDTHH:MM:SS`. */
const utcSeconds = (iso) => Date.parse(`${iso}Z`) / 1000;

/**
 * The inbox's seeded positions, newest first as written; the walk's expected order is these
 * sorted by instant, then id, both descending. `tie` shares a second with the one before it.
 * The two `fallBack` instants are an hour apart and both read 02:30 on Europe/Berlin's wall
 * clock on 2026-10-25, the night it falls back: the earlier instant goes on the thread created
 * later (the higher id), so a keyset on the wall time with the id as tiebreak puts them in the
 * wrong order. `empty` is a thread nobody has written in, placed by its own `updated_at`.
 */
const INBOX_SEEDS = [
  { at: '2026-10-26T12:00:00' },
  { at: '2026-10-26T11:00:00' },
  { at: '2026-10-26T11:00:00', tie: true },
  { at: '2026-10-25T12:00:00', empty: true },
  { at: '2026-10-25T01:30:00', fallBack: 'CET' },
  { at: '2026-10-25T00:30:00', fallBack: 'CEST' },
  { at: '2026-10-24T09:00:00' },
  { at: '2026-10-23T09:00:00' },
  { at: '2026-10-22T09:00:00' }
];
const INBOX_ZONE = 'Europe/Berlin';
const INBOX_LIMITS = [1, 2, 3];

/**
 * The inbox pages past its first screen (MICA-489). oxmysql answers a `timestamp` as epoch
 * milliseconds, which the old cursor builder could not read, so `nextCursor` was null on every
 * real server and no inbox paged at all; every unit fixture fed it a string or a `Date`. This
 * walks `conversations:get` through the oxmysql stand-in's own `typeCast`, cursor by cursor,
 * with the session and this process both on a daylight-saving zone, over threads seeded for
 * at least three pages at every limit walked, a tie on one second, a thread with no messages
 * and a pair straddling the 2026-10-25 fall-back.
 *
 * Every thread is 1's, created and written in through the shipped handlers; only the times
 * are set behind them, in a UTC session, since nothing a player sends picks its own
 * timestamp. 1's earlier threads are in the walk too: it must hold each of 1's live threads on
 * this phone exactly once (counted straight from the tables), and the seeded ones in order.
 */
const runInboxPaging = async (shape, { A }) => {
  const { kind } = shape;
  const call = (src, service, action, data) => {
    shape.bundle().__resetRateLimits();
    return shape.call(src, service, action, data);
  };
  const others = [await shape.numberOf(PEOPLE[2]), await shape.numberOf(PEOPLE[4])];

  step(`${kind}: 1 opens ${INBOX_SEEDS.length} group threads and writes in all but one`);
  const seeded = [];
  for (const seed of INBOX_SEEDS) {
    const thread = await call(A, 'conversations', 'create', { participants: others });
    if (!(thread?.id > 0))
      throw new Error(`a seeded thread was not created: ${JSON.stringify(thread)}`);
    if (!seed.empty) {
      const sent = await call(A, 'messages', 'send', {
        conversation_id: thread.id,
        message: `inbox ${seed.at}`
      });
      if (!sent || sent.error !== undefined || sent.ok === false) {
        throw new Error(`a seeded text was not sent: ${JSON.stringify(sent)}`);
      }
    }
    seeded.push({ ...seed, id: thread.id, epoch: utcSeconds(seed.at) });
  }
  await shape.settle();

  // The times, in a UTC session so `FROM_UNIXTIME` names one instant even in the repeated hour.
  const [{ tz: adminZone }] = await shape.rows('SELECT @@session.time_zone AS tz');
  await shape.rows("SET time_zone = '+00:00'");
  try {
    for (const s of seeded) {
      const changed = s.empty
        ? await shape.rows(
            'UPDATE `mica_messages_conversations` SET `updated_at` = FROM_UNIXTIME(?) WHERE `id` = ?',
            [s.epoch, s.id]
          )
        : await shape.rows(
            'UPDATE `mica_messages` SET `created_at` = FROM_UNIXTIME(?) WHERE `conversation_id` = ?',
            [s.epoch, s.id]
          );
      if (changed.affectedRows !== 1) {
        throw new Error(`seeding thread ${s.id} at ${s.at} changed ${changed.affectedRows} rows`);
      }
    }
  } finally {
    await shape.rows('SET time_zone = ?', [adminZone]);
  }

  const expected = [...seeded].sort((x, y) => y.epoch - x.epoch || y.id - x.id).map((s) => s.id);
  const [{ device }] = await shape.rows(
    'SELECT `device_id` AS device FROM `mica_messages_participants` WHERE `conversation_id` = ? AND `citizenid` = ?',
    [seeded[0].id, shape.citizenOf(PEOPLE[1])]
  );
  const [{ n: total }] = await shape.rows(
    'SELECT COUNT(*) AS n FROM `mica_messages_participants` me ' +
      'JOIN `mica_messages_conversations` c ON c.`id` = me.`conversation_id` ' +
      "WHERE me.`citizenid` = ? AND me.`device_id` = ? AND me.`left_at` IS NULL AND c.`status` = 'active'",
    [shape.citizenOf(PEOPLE[1]), device]
  );

  const [{ tz: oxZone }] = await shape.oxSession('SELECT @@session.time_zone AS tz');
  const processZone = process.env.TZ;
  await shape.oxSession('SET time_zone = ?', [INBOX_ZONE]);
  process.env.TZ = INBOX_ZONE;
  try {
    const [fall] = await shape.oxSession(
      "SELECT @@session.time_zone AS tz, DATE_FORMAT(FROM_UNIXTIME(?), '%Y-%m-%d %H:%i:%s') AS cet, " +
        "DATE_FORMAT(FROM_UNIXTIME(?), '%Y-%m-%d %H:%i:%s') AS cest",
      [utcSeconds('2026-10-25T01:30:00'), utcSeconds('2026-10-25T00:30:00')]
    );
    check(
      `${kind}: the server's session and process are on ${INBOX_ZONE}, where two seeded instants share a wall time`,
      [fall.tz, Intl.DateTimeFormat().resolvedOptions().timeZone, fall.cet, fall.cest],
      [INBOX_ZONE, INBOX_ZONE, '2026-10-25 02:30:00', '2026-10-25 02:30:00']
    );

    for (const limit of INBOX_LIMITS) {
      step(`${kind}: 1 walks the inbox ${limit} at a time`);
      const walked = [];
      const cursors = new Set();
      let pages = 0;
      let cursor = null;
      // Page 1's own `nextCursor`, the one the old builder always answered null (MICA-489).
      let firstCursor = null;
      // Ids a page repeats from the page before it; a boundary drawn off the wrong key re-serves.
      let repeated = 0;
      const sizes = [];
      let previous = new Set();
      do {
        const page = await call(A, 'conversations', 'get', { limit, cursor });
        if (!Array.isArray(page?.rows)) throw new Error(`a page failed: ${JSON.stringify(page)}`);
        pages += 1;
        const ids = page.rows.map((r) => r.id);
        repeated += ids.filter((id) => previous.has(id)).length;
        previous = new Set(ids);
        sizes.push(ids.length);
        walked.push(...ids);
        cursor = page.nextCursor ?? null;
        if (pages === 1) firstCursor = cursor;
        const key = JSON.stringify(cursor);
        if (cursor !== null && cursors.has(key)) {
          throw new Error(`limit ${limit}: the cursor ${key} came back twice; the walk never ends`);
        }
        cursors.add(key);
        if (pages > total + 2) throw new Error(`limit ${limit}: the walk ran past ${pages} pages`);
      } while (cursor !== null);
      const fullPages = Math.floor(total / limit);
      check(
        `${kind}: at limit ${limit} page 1 answers a cursor, every page is full but the last, and none repeats the page before`,
        {
          firstCursor: typeof firstCursor?.time === 'string' && firstCursor.id > 0,
          sizes,
          repeated
        },
        {
          firstCursor: true,
          sizes: [
            ...Array.from({ length: fullPages }, () => limit),
            ...(total % limit ? [total % limit] : [])
          ],
          repeated: 0
        }
      );
      check(
        `${kind}: at limit ${limit} the walk takes ${Math.ceil(total / limit)} pages and holds each of 1's ${total} threads once`,
        { pages, threads: walked.length, distinct: new Set(walked).size },
        { pages: Math.ceil(total / limit), threads: total, distinct: total }
      );
      const seededIds = new Set(expected);
      check(
        `${kind}: at limit ${limit} the ${expected.length} seeded threads come in order — the tie by id, the fall-back pair by instant`,
        walked.filter((id) => seededIds.has(id)),
        expected
      );
    }
  } finally {
    await shape.oxSession('SET time_zone = ?', [oxZone]);
    if (processZone === undefined) delete process.env.TZ;
    else process.env.TZ = processZone;
  }
};

/* ------------------------------------------------------------------ reports and reactions */

/**
 * A report or a reaction only reaches a row its sender can see (MICA-339).
 *
 * 1 and 2 (sources `A` and `B`) share a Blabber DM, a text thread and a photo sent into it; 4
 * (`D`) is in neither. 4 reports and reacts to what is between 1 and 2 and is answered exactly as
 * an id that does not exist is answered, while 1 and 2 are not refused. The visibility rules are
 * SQL the unit suites only stub — the correlated EXISTS behind a photo, the DM ends through
 * `mica_accounts`, the batched read's join — so this is the first place they run.
 *
 * The photos and the Blab are seeded straight into the database: what is under test is who may
 * report them, not how they were posted.
 */
const MISSING = 999_999;

const runReports = async (shape, live) => {
  const { kind } = shape;
  const { A, B, D } = live;
  const report = (src, targetTable, targetId) =>
    shape.call(src, 'reports', 'create', { targetTable, targetId, category: 'harassment' });
  const react = (src, account, targetId) =>
    shape.call(src, 'accounts', 'react', {
      app: 'blabber',
      account_id: account,
      target_table: 'mica_blabber_dms',
      target_id: targetId,
      emoji: '👍'
    });

  step(`${kind}: 1, 2 and 4 claim Blabber handles; 1 DMs 2 and texts 2`);
  const claim = (src, handle) => shape.call(src, 'accounts', 'create', { app: 'blabber', handle });
  const [a, b, d] = [
    await claim(A, `alice_${kind}`),
    await claim(B, `bob_${kind}`),
    await claim(D, `dana_${kind}`)
  ];
  const dm = await shape.call(A, 'dms', 'send', {
    app: 'blabber',
    account_id: a?.id,
    peer_account_id: b?.id,
    body: 'between 1 and 2'
  });
  const thread = await shape.call(A, 'conversations', 'create', {
    phone: await shape.numberOf(PEOPLE[2])
  });
  const text = await shape.call(A, 'messages', 'send', {
    conversation_id: thread?.id,
    message: 'also between 1 and 2'
  });
  check(
    `${kind}: three accounts, a DM and a text exist`,
    [a?.id, b?.id, d?.id, dm?.id, text?.id].map((id) => typeof id),
    ['number', 'number', 'number', 'number', 'number']
  );

  step(`${kind}: 4 reports and reacts to what is between 1 and 2`);
  const gone = await report(D, 'mica_blabber_dms', MISSING);
  check(
    `${kind}: an id that does not exist is answered as gone`,
    gone?.key,
    'server.reports.targetGone'
  );
  check(
    `${kind}: 4 reporting 1 and 2's DM is answered exactly as that`,
    await report(D, 'mica_blabber_dms', dm?.id),
    gone
  );
  check(
    `${kind}: 4 reporting 1's text to 2 is answered exactly as a missing text`,
    [await report(D, 'mica_messages', text?.id), await report(D, 'mica_messages', MISSING)],
    [gone, gone]
  );
  const reactGone = await react(D, d?.id, MISSING);
  check(
    `${kind}: 4 reacting to 1 and 2's DM is answered exactly as a missing DM`,
    [await react(D, d?.id, dm?.id), reactGone?.key],
    [reactGone, 'server.reports.targetGone']
  );
  const written = async (sql, params) => Number((await shape.rows(sql, params))[0]?.n);
  check(
    `${kind}: and nothing of 4's is written`,
    [
      await written('SELECT COUNT(*) AS n FROM `mica_reports` WHERE `citizenid` = ?', [
        shape.citizenOf(PEOPLE[4])
      ]),
      await written('SELECT COUNT(*) AS n FROM `mica_account_reactions` WHERE `account_id` = ?', [
        d?.id
      ])
    ],
    [0, 0]
  );

  step(`${kind}: 1 and 2 react to their DM, and 2 reports what 1 sent`);
  check(
    `${kind}: both ends of the DM may react to it`,
    [await react(A, a?.id, dm?.id), await react(B, b?.id, dm?.id)],
    [true, true]
  );
  const filed = [
    await report(B, 'mica_blabber_dms', dm?.id),
    await report(B, 'mica_messages', text?.id)
  ];
  check(
    `${kind}: 2 may report 1's DM and 1's text`,
    filed.map((r) => r?.ok),
    [true, true]
  );

  step(`${kind}: 1 unsends a text, and 2 reports it`);
  const unsent = await shape.call(A, 'messages', 'send', {
    conversation_id: thread?.id,
    message: 'taken back'
  });
  await shape.call(A, 'messages', 'delete', { id: unsent?.id });
  check(
    `${kind}: a report on an unsent text is answered as a missing one`,
    await report(B, 'mica_messages', unsent?.id),
    gone
  );

  step(`${kind}: a photo on 2's public Blab, and one 1 sent only into the thread with 2`);
  const photo = async (person) =>
    (
      await shape.rows(
        "INSERT INTO `mica_media` (`citizenid`, `kind`, `data`) VALUES (?, 'photo', 'data:image/webp;base64,AAAA')",
        [shape.citizenOf(person)]
      )
    ).insertId;
  const onBlab = await photo(PEOPLE[2]);
  const blab = (
    await shape.rows(
      'INSERT INTO `mica_blabber` (`citizenid`, `account_id`, `body`) VALUES (?, ?, ?)',
      [shape.citizenOf(PEOPLE[2]), b?.id, 'look at this']
    )
  ).insertId;
  await shape.rows(
    'INSERT INTO `mica_blabber_attachments` (`blab_id`, `citizenid`, `media_id`) VALUES (?, ?, ?)',
    [blab, shape.citizenOf(PEOPLE[2]), onBlab]
  );
  const inThread = await photo(PEOPLE[1]);
  await shape.rows(
    'INSERT INTO `mica_messages_attachments` (`message_id`, `citizenid`, `photo_id`) VALUES (?, ?, ?)',
    [text?.id, shape.citizenOf(PEOPLE[1]), inThread]
  );
  check(
    `${kind}: 4 may report the photo on a public Blab`,
    (await report(D, 'mica_media', onBlab))?.ok,
    true
  );
  check(
    `${kind}: 4 reporting the photo in 1 and 2's thread is answered as a missing one`,
    [await report(D, 'mica_media', inThread), await report(D, 'mica_media', MISSING)],
    [gone, gone]
  );
  check(
    `${kind}: 2, in that thread, may report it`,
    (await report(B, 'mica_media', inThread))?.ok,
    true
  );

  step(`${kind}: 4 and 2 ask for the reactions on 1 and 2's DM`);
  const reactionsFor = (src) =>
    shape.call(src, 'accounts', 'reactionsFor', {
      app: 'blabber',
      target_table: 'mica_blabber_dms',
      target_ids: [dm?.id]
    });
  check(
    `${kind}: 2 is counted both reactions, one of them its own`,
    (await reactionsFor(B))?.[dm?.id],
    { counts: { '👍': 2 }, mine: ['👍'] }
  );
  check(`${kind}: 4 is counted none`, (await reactionsFor(D))?.[dm?.id], { counts: {}, mine: [] });
};

/* ------------------------------------------------------------ a character switch */

/**
 * A second character for a source to switch to. Not in `PEOPLE`: nobody connects as them, they
 * are only ever picked on a connection that is already someone else.
 */
const ERIN = {
  name: 'Erin Test',
  license: 'license:' + 'e5'.repeat(20),
  citizenid: 'CIT_E',
  phone: '5550007',
  bank: 50,
  job: 'unemployed'
};

/**
 * A character switch on one source (MICA-347): MICA-336's "forget what the previous character
 * was doing", driven through the real local `QBCore:Server:PlayerLoaded` and the fake qb core.
 *
 * **qb-core is not vendored**, so which event pair a stock qb-core fires on a switch is
 * unconfirmed here: `shell.ts` documents qbx_core's (the local `PlayerLoaded` from its
 * character load, the network `OnPlayerLoaded` from the client on a spawn). This drives the
 * local one, which carries the Player object, and proves what micaOS does when it is told a
 * different citizen now holds a source, not that any core announces it that way.
 *
 * Qb only: standalone has no characters, a source there is one license until it drops.
 *
 * **The gate is the shell's own `loadedCharacter` map**, not the bridge's source registry
 * (`shell.ts`, `forgetOnPlayerLoaded`) — the registry refills by lazy reseed, and the shell
 * deliberately does not trust that. So after a resource restart the gate knows nobody until
 * its first dispatch on a source; the last step pins what that does.
 */
const runCharacterSwitch = async (shape, numbers, live) => {
  const { kind } = shape;
  const { A, B } = live;
  const signalOf = async (src) =>
    (await shape.runtime.callExport('fake_other', 'GetSignal', src))?.value?.override;
  const callRows = (person) =>
    shape.rows(
      'SELECT `kind`, `number` FROM `mica_phone_call_log` WHERE `citizenid` = ? ORDER BY `id`',
      [shape.citizenOf(person)]
    );
  /** The framework announcing a load on `src`: the core seats the character, then fires. */
  const announce = (src, person) =>
    shape.raise(async () => {
      await shape.runtime.local('QBCore:Server:PlayerLoaded', shape.qb.load(src, person));
    });

  await shape.rows('INSERT INTO players (citizenid, charinfo) VALUES (?, ?)', [
    ERIN.citizenid,
    JSON.stringify({ firstname: 'Erin', lastname: 'Test', phone: ERIN.phone })
  ]);

  step(`${kind}: 1 is on a call with 2 and has a signal override`);
  await shape.fire(A, 'mica:server:phone:start', numbers[2]);
  await shape.fire(B, 'mica:server:phone:answer');
  await shape.invoke('fake_other', 'SetSignal', A, 1);
  const aBefore = (await callRows(PEOPLE[1])).length;
  check(
    `${kind}: both are in the call, and 1 is overridden`,
    [await isInCall(shape, A), await isInCall(shape, B), await signalOf(A)],
    [true, true, 1]
  );

  step(`${kind}: the framework announces 1's character again — the same citizen`);
  const again = await announce(A, PEOPLE[1]);
  check(
    `${kind}: no call ended, for either party`,
    [to(again, ENDED, A), to(again, ENDED, B)],
    [[], []]
  );
  check(
    `${kind}: the call is still up and the override still set`,
    [await isInCall(shape, A), await isInCall(shape, B), await signalOf(A)],
    [true, true, 1]
  );
  check(`${kind}: and no call-log row was written`, (await callRows(PEOPLE[1])).length, aBefore);

  step(`${kind}: the framework announces a different citizen on 1's source`);
  const switched = await announce(A, ERIN);
  check(`${kind}: the call ended for the source that switched`, to(switched, ENDED, A).length, 1);
  check(`${kind}: and for the other party`, to(switched, ENDED, B).length, 1);
  check(
    `${kind}: neither is in a call any more`,
    [await isInCall(shape, A), await isInCall(shape, B)],
    [false, false]
  );
  const aRows = await callRows(PEOPLE[1]);
  check(`${kind}: the call was filed under the first character`, aRows.length, aBefore + 1);
  check(
    `${kind}: as the outgoing call it was`,
    [aRows.at(-1)?.kind, aRows.at(-1)?.number],
    ['outgoing', numbers[2]]
  );
  check(`${kind}: the second character has no call-log row`, (await callRows(ERIN)).length, 0);
  const bRow = await lastCallRow(shape, PEOPLE[2]);
  check(
    `${kind}: the other party's row is the incoming call from the first character's number`,
    [bRow?.kind, bRow?.number],
    ['incoming', numbers[1]]
  );
  check(
    `${kind}: the signal override did not follow to the second character`,
    await signalOf(A),
    null
  );
  check(`${kind}: the second character has their number`, await shape.numberOf(ERIN), ERIN.phone);
  const toErin = await shape.fire(B, 'mica:server:phone:start', ERIN.phone);
  check(
    `${kind}: a call to that number rings this source`,
    [to(toErin.sent, INCOMING, A).length, to(toErin.sent, INCOMING, A)[0]?.args[0]?.from],
    [1, numbers[2]]
  );
  await shape.fire(B, 'mica:server:phone:end');
  const toFirst = await shape.fire(B, 'mica:server:phone:start', numbers[1]);
  check(
    `${kind}: the first character's number no longer rings this source`,
    to(toFirst.sent, INCOMING, A).length,
    0
  );
  await shape.fire(B, 'mica:server:phone:end');

  step(`${kind}: the resource restarts with everyone connected, then the source switches`);
  await shape.restart();
  await shape.invoke('fake_other', 'SetSignal', A, 2);
  check(`${kind}: after the restart the override is set on the new copy`, await signalOf(A), 2);
  await announce(A, PEOPLE[1]);
  // PINNED, whatever the code does: the restarted shell has dispatched on nobody, so
  // `replacedCharacter` finds no previous character and the load counts as a first load —
  // the override of the character who was on the source is NOT forgotten. Nothing is torn
  // down, which fails safe for a call but keeps a jailed player's override on the new
  // character until the next switch. The bridge's lazy reseed is not what decides this
  // (`shell.ts` `loadedCharacter` is deliberately not the registry), so it does not close the
  // window either; only a dispatch or a logout on the source does.
  check(
    `${kind}: a switch in that window forgets nothing — the override stays`,
    await signalOf(A),
    2
  );
  await announce(A, ERIN);
  check(
    `${kind}: the window is closed by that first dispatch — the next switch forgets again`,
    await signalOf(A),
    null
  );
};

/* ------------------------------------------------------------------ main */

/** One flow, held to its own floor. */
const flow = async (shape, name, run) => {
  const before = checksRun;
  const result = await run();
  const ran = checksRun - before;
  const expected = FLOW_CHECKS[name][shape.kind];
  console.log(`  ${shape.kind}, ${name}: ${ran} checks`);
  if (ran < expected) {
    throw new Error(
      `${shape.kind}: the ${name} flow ran ${ran} checks, fewer than its ${expected}. ` +
        'Something returned early — treat this as a failure, not a pass.'
    );
  }
  return result;
};

/**
 * `work`, with every interval the bundle started paused: its tickers and polls run on the wall
 * clock here (`scripts/lib/fivem-server-runtime.js`), and one that writes a row or pushes to
 * every player can land inside a check that holds a whole table or a whole list of pushes.
 * Settled after pausing, so a tick already in flight lands before `work` starts. Throws if
 * there was nothing to pause: a runtime that stopped tracking intervals would otherwise make
 * this a silent no-op.
 */
const quiet = async (shape, work) => {
  if (shape.runtime.pauseIntervals() === 0) {
    shape.runtime.resumeIntervals();
    throw new Error(`${shape.kind}: the bundle started no interval to pause`);
  }
  try {
    await shape.settle();
    return await work();
  } finally {
    shape.runtime.resumeIntervals();
  }
};

const runShape = async (db, kind) => {
  const shape = await startShape({ db, kind });
  const before = checksRun;
  try {
    const numbers = await flow(shape, 'connect', () => runConnect(shape));
    await flow(shape, 'call', () => runCall(shape, numbers));
    await flow(shape, 'groupRing', () => runGroupRing(shape, numbers));
    await flow(shape, 'text', () => runText(shape, numbers));
    await flow(shape, 'invoice', () => runInvoice(shape));
    await flow(shape, 'refusals', () => runRefusals(shape, numbers));
    await flow(shape, 'reconnect', () => runReconnect(shape, numbers));
    // 1's person is source 5 from the reconnect on.
    const live = { A: 5, B: 2, D: 4 };
    await flow(shape, 'createCall', () => runCreateCall(shape, numbers, live));
    await flow(shape, 'micacall', () => runMicacall(shape, live));
    /*
     * Every dial here is held to exactly what a number nobody holds shows, the whole list of
     * messages it sent included, so an ambient push landing mid-dial fails it. Signal's 2 s poll
     * did: `signal:set` to 2, 4 and 5 failed "the caller sees what nobody shows" once. Paused,
     * not filtered, so a `signal:set` the dial itself sent would still fail it.
     */
    await quiet(shape, () =>
      flow(shape, 'unreachableTarget', () => runUnreachableTarget(shape, numbers, live))
    );
    // Held to the whole list of what each confiscation sent, so paused as the flow above is.
    await quiet(shape, () =>
      flow(shape, 'confiscatedCall', () => runConfiscatedCall(shape, numbers, live))
    );
    await flow(shape, 'lineCall', () => runLineCall(shape, numbers, live));
    await flow(shape, 'lineText', () => runLineText(shape, numbers, live));
    await flow(shape, 'sendMessage', () => runSendMessage(shape, numbers, live));
    // Held to every push it causes, right after 4 reconnects as source 6: Signal's first poll
    // for a new source pushes it within 2 s of the join, and could land inside this flow.
    await quiet(shape, () => flow(shape, 'qbMail', () => runQbMail(shape, live)));
    await flow(shape, 'devices', () => runDevices(shape, live));
    await flow(shape, 'reports', () => runReports(shape, live));
    await flow(shape, 'moderationPush', () => runModerationPush(shape, live));
    await flow(shape, 'privacy', () => runPrivacy(shape, live));
    await flow(shape, 'leftThread', () => runLeftThread(shape, live));
    await flow(shape, 'inboxPaging', () => runInboxPaging(shape, live));
    await flow(shape, 'instants', () => runInstants(shape, live));
    await flow(shape, 'instantsInbox', () => runInstantsInbox(shape, live));
    // Held to every push each buy causes, so no ambient tick may land inside one.
    await quiet(shape, () => flow(shape, 'marketplaceBuy', () => runMarketplaceBuy(shape, live)));
    /*
     * The matrix diffs every table around each attack, so no wall-clock tick may write while it
     * runs: Hodlr's 30 s price snapshot landed between two snapshots once and read as
     * `notifications:clearNotifications` adding a price row (MICA-490). The matrix settles
     * before its first snapshot, so a tick already in flight lands first. Battery is quiesced
     * inside it as well, since a connect reloads its state.
     */
    await quiet(shape, () => flow(shape, 'matrix', () => runAccessMatrix(shape, { check, step })));
    // Restarts the resource, so after everything that keeps state across one; held still, so no
    // tick moves the coin between a jump and the row it is read back from.
    await quiet(shape, () => flow(shape, 'hodlrJump', () => runHodlrJump(shape, live)));
    // Qb only: a standalone source is one license until it drops, so nothing there switches.
    // Last, because it restarts the resource.
    if (kind === 'qb') {
      await flow(shape, 'characterSwitch', () => runCharacterSwitch(shape, numbers, live));
    }
  } finally {
    await shape.stop();
  }
  console.log(`\n${kind}: ${checksRun - before} checks passed.`);
};

/**
 * Failure lines a run may contain (MICA-488; every `console.error` and every failure-worded
 * tagged line since MICA-491, `log-gate.js`). A failure line the shipped server logs means
 * something broke and moved on, and this suite fails on it. An entry is a substring of a line
 * that is expected *for a stated reason* — add one only with that reason, in a comment here.
 */
const EXPECTED_FAILURE_LINES = [
  // Standalone's source 3 connects with no identifiers on purpose ("three players connect, and
  // one nobody can name"), and `FrameworkBridge` refuses to name it at error level each time
  // a handler asks. The refusal is the behaviour under test; the access checks pin it.
  'standalone returned a player for source 3 with no usable citizenid',
  // MICA-148's hodlrJump flow empties the price history while 1 holds a coin, on qb, to prove a
  // jump does nothing with the market closed; the restore refusing to reopen at error level is
  // the behaviour that case rests on, and the flow asserts the market stayed closed.
  'hodlr has holdings but no price history; market stays closed',
  // MICA-521's marketplaceBuy flow has the qb core refuse the seller's credit after a claim, on
  // purpose, to prove the buyer is refunded and the listing reopened; `Payments` warning that the
  // credit failed and was refunded is the behaviour that case asserts. No other flow fails one.
  '[Payments] Credit to ',
  // The same flow then refuses the credit and the refund both, on qb, to prove a stranded payment
  // keeps the claim: `Payments` logging the stranded money at error level is that case's premise.
  '[Payments] STRANDED ',
  // And Marketplace logging, at error level, that it kept the listing sold for staff is the
  // behaviour that case asserts.
  'is kept sold under '
];

const main = async () => {
  // MICA-488: the server catches and logs some of its own failures — `[mica] the notification
  // prune failed: …` and its kind — and moves on, so a run passed with the prune erroring on
  // every start. Tee the console (the harness prints through it too), and fail on any failure
  // line that is not allowlisted, before this run can be called a pass.
  const logged = [];
  const sinks = { log: console.log, warn: console.warn, error: console.error };
  for (const level of Object.keys(sinks)) {
    console[level] = (...args) => {
      const text = args.map((a) => (a instanceof Error ? a.message : String(a))).join(' ');
      // MICA-491: tagged as FXServer prints a `console.error`, so the log gate fails on its level
      // whatever its wording — the half of the gate that cannot miss a phrasing.
      logged.push(level === 'error' ? errorLevelLine(text) : text);
      sinks[level](...args);
    };
  }
  let db;
  try {
    db = await openDatabase(CONTAINER_LABEL);
    await buildBundle();
    await runShape(db, 'standalone');
    await runShape(db, 'qb');

    if (checksRun < MINIMUM_CHECKS) {
      throw new Error(
        `only ${checksRun} checks ran, fewer than the ${MINIMUM_CHECKS} expected. Something ` +
          'returned early — treat this as a failure, not a pass.'
      );
    }

    const unexpected = unexpectedFailureLines(logged, EXPECTED_FAILURE_LINES);
    if (unexpected.length > 0) {
      throw new Error(
        `the shipped server logged ${unexpected.length} failure line(s), and a logged ` +
          `server-side failure is a failed run:\n${unexpected.map((l) => `  ${l}`).join('\n')}\n` +
          'Fix the failure, or allowlist the line in EXPECTED_FAILURE_LINES with its reason.'
      );
    }
    // MICA-491: a MariaDB warning fails the run even when the server swallowed the shim's throw.
    // The log gate above catches the `Error in <event>` line `ServiceEndpoint` prints for it, by
    // its level, but not a path that swallows it silently or logs below error level, and an
    // access-matrix case expecting a refusal would read the generic answer as a correct denial.
    // The gate's own record covers all of them.
    assertNoRecordedWarningFailures();
    console.log(`\nAll ${checksRun} checks passed${db.external ? '' : ` against ${IMAGE}`}.`);
  } finally {
    for (const level of Object.keys(sinks)) console[level] = sinks[level];
    if (db) await db.close();
  }
};

main().catch((error) => {
  console.error(`\nendpoints harness FAILED: ${error.stack ?? error.message}`);
  // MICA-491: a check that failed because the server swallowed a gate failure says only what it
  // expected; name the warnings here, at exit.
  const raised = recordedWarningFailures();
  if (raised.length > 0) {
    console.error(`\nThe warning gate raised ${raised.length} failure(s) during the run:`);
    for (const failure of raised) console.error(`  - ${failure.message.replace(/\n/g, '\n    ')}`);
  }
  console.error('\nNothing here is a pass. Fix the failure or the environment and re-run.');
  process.exit(1);
});
