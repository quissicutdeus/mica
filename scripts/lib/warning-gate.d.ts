// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/** Types for `warning-gate.js`, a plain JS build module. */

/** One row of `SHOW WARNINGS`. */
export interface MariaDbWarning {
  Level: string;
  Code: number | string;
  Message: string;
}

/** The slice of a mysql2 connection the gate uses. */
export interface WarningConnection {
  query(sql: string): Promise<[unknown, unknown?]>;
}

export declare const isAllowlistedWarning: (warning: MariaDbWarning | null | undefined) => boolean;

export declare class MariaDbWarningError extends Error {
  constructor(warnings: MariaDbWarning[], sql: string);
  warnings: MariaDbWarning[];
  sql: string;
}

export declare class MultiStatementResultError extends Error {
  constructor(sql: string);
  sql: string;
}

export declare const recordedWarningFailures: () => Error[];
export declare const assertNoRecordedWarningFailures: () => void;

export declare const assertNoWarnings: (
  connection: WarningConnection,
  result: unknown,
  sql: string
) => Promise<void>;
