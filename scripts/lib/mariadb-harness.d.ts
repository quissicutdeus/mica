// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/** Types for `mariadb-harness.js`, a plain JS build module. */

export interface HarnessConfig {
  host: string;
  port: number;
  user: string;
  password: string;
}

export interface OpenedDatabase {
  connection: {
    query: (sql: string, params?: unknown[]) => Promise<unknown>;
    changeUser: (options: { database: string }) => Promise<void>;
    end: () => Promise<void>;
  };
  config: HarnessConfig;
  external: boolean;
  close: () => Promise<void>;
}

export declare const IMAGE: string;
export declare const STRICT_SQL_MODE: string;
export declare const step: (message: string) => void;
export declare const openDatabase: (label: string) => Promise<OpenedDatabase>;
export declare const ensureStrictSqlMode: (
  connection: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  label?: string
) => Promise<string>;
