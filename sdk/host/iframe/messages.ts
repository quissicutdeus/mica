// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { AppPermission } from '../../manifest';
import type { NumberFormat } from '../seam/numberFormat';

// MICA-16 step 4: the postMessage wire format between the shell and a sandboxed add-on iframe.

export type FactoryArgs = readonly unknown[];

/** A function argument crossing the wall: replaced by a callback id the other side can fire. */
export interface CallbackRef {
  __cb: number;
}
/** A function *result* crossing the wall (an unsubscribe/release): a handle the client can `invoke`. */
export interface FnRef {
  __fn: number;
}

export type ToShell =
  | { kind: 'hello'; appId: string }
  | {
      kind: 'call';
      id: number;
      facet: string;
      factoryArgs: FactoryArgs;
      member: string;
      args: unknown[];
    }
  | { kind: 'subscribe'; id: number; facet: string; factoryArgs: FactoryArgs; member: string }
  | { kind: 'unsubscribe'; id: number }
  | { kind: 'invoke'; handle: number; args: unknown[] }
  | { kind: 'error'; message: string; stack: string | null }
  | {
      kind: 'key';
      key: string;
      code: string;
      ctrlKey: boolean;
      shiftKey: boolean;
      altKey: boolean;
      metaKey: boolean;
      typing: boolean;
    }
  | { kind: 'typing'; typing: boolean }
  /**
   * MICA-245: a widget frame's root has mounted. The shell's crash-loop breaker clears its
   * "booting" marker on this, so a widget that hangs while mounting stays marked.
   */
  | { kind: 'ready' };

export interface HydratePayload {
  appId: string;
  permissions: readonly AppPermission[];
  props: Record<string, unknown>;
  /** The `--color-*:` declaration block PhoneFrame applies — see shell/state/theme.ts themeStyleStore. */
  theme: string;
  /**
   * Every full `mica:<appId>:<key>` key → raw string (not stripped of its prefix — the
   * iframe `storage.ts` twin re-adds it before every cache read), so storage reads are
   * sync from boot.
   */
  storage: Record<string, string>;
  constants: AddOnConstants;
  /**
   * MICA-245: which root this frame mounts. Absent is `'app'`, which is all a shell older
   * than widgets ever sent. A `'widget'` frame mounts the root the bundle handed `bootAddOn`
   * as `widget`, with `props` carrying its `size` — and nothing else about it differs: the
   * permissions above are the same intersection the app frame gets.
   */
  mode?: 'app' | 'widget';
}

export interface AddOnConstants {
  display: Record<string, number>;
  wallpaper: { presets: unknown; defaultWallpaper: unknown };
  systemHardware: { volumeStepChoices: unknown };
  theme: { defaultTheme: unknown };
  /**
   * The 12-versus-24-hour preference, as a plain value.
   *
   * Unlike everything else here this one *can* change mid-session (Settings toggles it),
   * and it is a constant anyway: `formatTime`'s default reads it synchronously during the
   * frame's first paint, which no subscribe reply can be in time for. See
   * `iframe/shims/time.ts`.
   */
  clock: { is24Hour: boolean };
  /**
   * MICA-445: the player's number format, read synchronously by `formatCurrency` for the
   * same reason as `clock`. Optional because a shell older than it sends none, which reads
   * as `''`, "follow the language".
   */
  numberFormat?: NumberFormat;
}

export type ToFrame =
  | { kind: 'hydrate'; payload: HydratePayload }
  | { kind: 'reply'; id: number; ok: true; value: unknown }
  | {
      kind: 'reply';
      id: number;
      ok: false;
      /**
       * Name and message, and nothing else of the shell's error — never a stack. `permission`
       * and `hookName` ride only on an `AppPermissionError`; `key` only on a `ServiceRefusal`
       * (MICA-310), the catalog key the server named, so the frame can rebuild one and an
       * add-on's `isRefusal(error, key)` answers as a core app's does.
       */
      error: {
        name: string;
        message: string;
        permission?: string;
        hookName?: string;
        key?: string;
      };
    }
  | { kind: 'push'; id: number; value: unknown }
  | { kind: 'callback'; cb: number; args: unknown[] }
  | { kind: 'theme'; css: string }
  /**
   * MICA-445: the player changed their number format while this frame was open. The first
   * value is `constants.numberFormat` at hydrate; this keeps an open frame current, the way
   * `theme` does. A frame older than it ignores the kind.
   */
  | { kind: 'numberFormat'; value: string }
  | { kind: 'storage'; snapshot: Record<string, string> }
  | { kind: 'props'; props: Record<string, unknown> };

export const isCallbackRef = (v: unknown): v is CallbackRef =>
  !!v && typeof v === 'object' && typeof (v as CallbackRef).__cb === 'number';
export const isFnRef = (v: unknown): v is FnRef =>
  !!v && typeof v === 'object' && typeof (v as FnRef).__fn === 'number';
