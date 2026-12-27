// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { execFileSync } from 'child_process';
import mysql from 'mysql2/promise';

/**
 * The throwaway MariaDB that `test-schema.js` and `test-endpoints.js` both run against.
 *
 * A Docker container started for the run and stopped after it, or an already-running database
 * named by `MICA_DB_HOST`, `MICA_DB_PORT`, `MICA_DB_USER` and `MICA_DB_PASSWORD` (all four, or
 * none) — which is how CI hands over its service container.
 *
 * **A skip is never a pass.** No Docker, no daemon, half the variables set, or a database that
 * never answers: each one throws with a message saying nothing was tested.
 */

export const IMAGE = 'mariadb:11';
const ROOT_PASSWORD = 'mica-throwaway';
const READY_TIMEOUT = 90_000;

export const step = (message) => console.log(`\n== ${message}`);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const docker = (args, options = {}) =>
  execFileSync('docker', args, { encoding: 'utf8', stdio: 'pipe', ...options }).trim();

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

const startContainer = (label) => {
  step(`starting ${IMAGE}`);
  const id = docker([
    'run',
    '--detach',
    '--rm',
    '--label',
    label,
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

const connectWhenReady = async (port) => {
  step('waiting for the server to accept connections');
  const deadline = Date.now() + READY_TIMEOUT;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const config = { host: '127.0.0.1', port, user: 'root', password: ROOT_PASSWORD };
      const connection = await mysql.createConnection({ ...config, multipleStatements: true });
      return { connection, config };
    } catch (error) {
      lastError = error;
      await sleep(500);
    }
  }
  throw new Error(
    `the database never became reachable within ${READY_TIMEOUT / 1000}s: ${lastError?.message}`
  );
};

/**
 * MariaDB 11's default `sql_mode`, verified against the image this harness runs (11.8.9):
 * `STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION`.
 *
 * oxmysql sets no `sql_mode` of its own — nothing in its `src/` or `dist/` mentions it — so a
 * real server's session inherits the server's global default, and on MariaDB that default is
 * strict. A harness running lax hides errors a real server throws: MICA-488's `pruneStale`
 * bound an ISO string to a `timestamp`, which strict MariaDB answers with ERROR 1292, while a
 * session running `sql_mode=''` let the same statement warn and carry on.
 */
export const STRICT_SQL_MODE =
  'STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION';

const STRICT_FLAG = /(^|,)STRICT_(TRANS|ALL)_TABLES(,|$)/;

/**
 * Puts `connection`'s session in MariaDB's default strict mode (MICA-488), and says which it
 * did. A session already strict — any `STRICT_*_TABLES`, a server's own mode possibly wider
 * than the default — is left alone. A session that genuinely needs a lax mode may still set
 * one, but it must name that reason and restore the mode it found when it is done.
 */
export const ensureStrictSqlMode = async (connection, label = 'session') => {
  const [rows] = await connection.query('SELECT @@SESSION.sql_mode AS mode');
  const mode = String(rows?.[0]?.mode ?? '');
  if (STRICT_FLAG.test(mode)) {
    console.log(`    ${label}: sql_mode is already strict (${mode})`);
    return mode;
  }
  await connection.query('SET SESSION sql_mode = ?', [STRICT_SQL_MODE]);
  console.log(`    ${label}: sql_mode was '${mode || 'empty'}' — set to MariaDB's strict default`);
  return STRICT_SQL_MODE;
};

/**
 * A database to run against, and an admin connection to it with `multipleStatements` on — for
 * importing a schema file, never for the code under test.
 *
 * `config` is the host, port and credentials alone, so a harness can open connections of its
 * own. `external` says whether it came from the environment; `close` ends the connection and
 * stops the container, if there is one.
 */
export const openDatabase = async (label) => {
  const host = process.env.MICA_DB_HOST;
  const port = process.env.MICA_DB_PORT;
  const user = process.env.MICA_DB_USER;
  const password = process.env.MICA_DB_PASSWORD;

  if (host || port || user || password) {
    if (!host || !port || !user || !password) {
      throw new Error(
        'all four of MICA_DB_HOST, MICA_DB_PORT, MICA_DB_USER, MICA_DB_PASSWORD ' +
          'must be provided together. Nothing was tested.'
      );
    }
    step('connecting to provided database');
    const config = { host, port: Number(port), user, password };
    const connection = await mysql.createConnection({ ...config, multipleStatements: true });
    console.log(`    connected to ${host}:${port}`);
    // MICA-488: a provided database is not this harness's container — its global default is
    // nobody's promise. The admin connection gets the strict mode anyway; every session the
    // code under test runs on gets it from its own harness.
    await ensureStrictSqlMode(connection, 'admin connection');
    return {
      connection,
      config,
      external: true,
      close: async () => {
        await connection.end().catch(() => {});
      }
    };
  }

  assertDockerUsable();
  const container = startContainer(label);
  let ready;
  try {
    ready = await connectWhenReady(container.port);
  } catch (error) {
    stopContainer(container.id);
    throw error;
  }
  const { connection, config } = ready;
  await ensureStrictSqlMode(connection, 'admin connection');
  return {
    connection,
    config,
    external: false,
    close: async () => {
      await connection.end().catch(() => {});
      stopContainer(container.id);
    }
  };
};
