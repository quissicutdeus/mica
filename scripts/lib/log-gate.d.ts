// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/** Types for `log-gate.js`, a plain JS build module. */

export declare const errorLevelLine: (text: string) => string;
export declare const FAILURE_LINE: RegExp;
export declare const isFailureLine: (line: string) => boolean;
export declare const unexpectedFailureLines: (lines: string[], expected?: string[]) => string[];
