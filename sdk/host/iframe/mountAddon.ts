// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * MICA-398: an add-on's screen, mounted in a unit test the way `bootAddOn` mounts it in the
 * phone, with no phone behind it.
 *
 * In the phone, every hook an add-on calls is a twin in its own frame that asks the shell over
 * `postMessage`. A unit test has no shell, so nothing answers, and an app waiting on
 * `onAppForeground` never loads. `mountAddon` puts a stand-in shell transport in its place:
 *
 * - **A few phone features are stood in**, the ones an add-on screen calls on load or on a
 *   tap: lifecycle (so the app is in the foreground and `onAppForeground` fires), the toast
 *   `useAppAction` shows, `usePhoneNotification`, `useNotifications`, `useLocale`,
 *   `useAppEvents` for an id with no mock, `useDisplay` and `useSound`. Each call is recorded,
 *   for `calls(hook)`, and answered with a harmless default; a store keeps the seed its twin
 *   already starts from.
 * - **Everything else fails, naming the facet and member**: a call rejects, and a store throws
 *   when it is first read, so the mount fails rather than sitting on a seed nobody updates.
 * - **Permissions are the manifest's, checked twice, as in the phone.** The frame's own host
 *   is built from `manifest.permissions`, so a hook the manifest does not declare throws
 *   `AppPermissionError` when called; and the stand-in transport re-checks every facet it is
 *   asked for against the same list, as the shell does with `HOOK_OF_FACET`. A permission no
 *   add-on may declare is refused at mount, as the shell refuses the frame.
 * - **Your own server half** is `options.mock`, installed through `installAddonMock` with its
 *   real checks; `useService` for an id with no mock rejects and says so.
 *
 * Answers arrive on a later microtask, as over the wire, never during the component's own
 * setup: await one (`await tick()` from `svelte`, or `vi.waitFor`) before asserting.
 */
import './registerFacets';
import './fetchNui';
import { mount, unmount as unmountComponent } from 'svelte';
import { setClientTransport, type ClientTransport } from './transport';
import type { ToShell } from './messages';
import { setConstants } from './constants';
import { hydrateStorage } from './storageCache';
import { locale } from './facets/locale';
import { installAddonMock, resetAddonMocksForTest } from './devMock';
import { createInProcessHost } from '../inProcess/createInProcessHost';
import { facets, registerFacet, registerHost, resetHostsForTest, setSystemHost } from '../current';
import type { Facets } from '../facets';
import { AppPermissionError, HOST_CONTEXT_KEY } from '../protocol';
import {
  ADD_ON_REFUSED_PERMISSIONS,
  DENIED_FACETS,
  membersOfFacet,
  permissionOfFacet
} from '../../permissions';
import type { AppComponent, AppManifest, AppPermission } from '../../manifest';
import type {
  AddonMockDefinition,
  AddonMockTools,
  AddonServiceDeclaration
} from '@mica/shared/addonService';

/** What `mountAddon` takes besides the component. */
export interface MountAddonOptions<D extends AddonServiceDeclaration = AddonServiceDeclaration> {
  /**
   * Your manifest. `id` is the app the stand-in shell puts in the foreground; `permissions`
   * is everything the test host will answer; `services` widens which service ids `mock` may
   * stand for, exactly as it does in the phone.
   */
  manifest: Pick<AppManifest, 'id' | 'permissions' | 'services'>;
  /** Your server half, as `src/mock.ts` declares it for `pnpm dev`. */
  mock?: AddonMockDefinition<D>;
  /** Props for the component. `onback` is supplied, and counted by `backs()`. */
  props?: Record<string, unknown>;
  /** Where to mount. A fresh `<div>` appended to `document.body` when absent. */
  target?: HTMLElement;
}

/** A mounted add-on screen, and what the stand-in shell saw it do. */
export interface MountedAddon {
  /** The element the component was mounted into. Query it for what the screen shows. */
  readonly target: HTMLElement;
  /** The mock's tools — `push` reaches `useAppEvents(id)` — or `undefined` with no `mock`. */
  readonly tools: AddonMockTools | undefined;
  /** How many times the screen called its `onback` prop. */
  backs(): number;
  /**
   * Every method you called directly on one stood-in hook's object, in order:
   * `calls('usePhoneNotification')` holds each `sendNotification(options)`,
   * `calls('useAppAction')` each `notify(n)`. Any other hook name throws, so a typo fails
   * rather than reading as "none".
   *
   * `member` is the public method's name, and `args` exactly the arguments you passed, the
   * same function included (`useAppEvents(id).on(event, handler)`). **Direct calls only; what a
   * hook sends for you is not recorded**: the toast `run(work, { success })` shows, the back
   * handler `useAppLevels` claims (`backs()` counts back). Nor is anything the mock answers:
   * `useService`, and `useAppEvents` for the mock's own id.
   */
  calls(
    hook:
      | 'useAppAction'
      | 'usePhoneNotification'
      | 'useNotifications'
      | 'useLocale'
      | 'useAppEvents'
      | 'useSound'
  ): readonly { member: string; args: readonly unknown[] }[];
  /**
   * Unmount the component and forget the stand-in shell, the mock and the host. One screen is
   * mounted at a time — they share the frame's one facet registry, as in the phone — so
   * unmount each before the next `mountAddon`, in an `afterEach`.
   */
  unmount(): void;
}

/** One recorded call, as `calls(hook)` hands it back. */
type Recorded = { member: string; args: readonly unknown[] };

type RecordedHook = Parameters<MountedAddon['calls']>[0];

/**
 * The hooks `calls` answers for, in the order its type lists them. Internal, not exported from
 * `@mica/sdk/dev`; `publicSurface.test.ts` pins it beside the `calls` type it must equal.
 */
export const RECORDED_HOOKS = [
  'useAppAction',
  'usePhoneNotification',
  'useNotifications',
  'useLocale',
  'useAppEvents',
  'useSound'
] as const satisfies readonly RecordedHook[];

// Both directions: a hook in the `calls` type and not in the list fails to compile here.
type Unlisted = Exclude<RecordedHook, (typeof RECORDED_HOOKS)[number]>;
const everyHookListed: [Unlisted] extends [never] ? true : Unlisted = true;
void everyHookListed;

/**
 * The hook behind each recorded wire request, by facet. Every member on these is one the
 * author calls directly, so the wire args are the author's own. `appAction` is not here: its
 * `run` sends `notify` for you over the same wire, so a direct `notify` is recorded where the
 * author calls it instead (`recordDirectNotify`).
 */
const HOOK_OF_REQUEST: Readonly<Record<string, RecordedHook>> = {
  phoneNotification: 'usePhoneNotification',
  notifications: 'useNotifications',
  locale: 'useLocale',
  appEvents: 'useAppEvents',
  sound: 'useSound'
};

const hookOfRequest = (facet: string): RecordedHook | undefined => HOOK_OF_REQUEST[facet];

/**
 * The frame's `appAction` facet with its returned `notify` recorded, and `run` left alone: `run`
 * calls the twin's own `notify`, not this one, so only a direct call reaches `record`.
 */
const recordDirectNotify =
  (original: Facets['appAction'], record: (entry: Recorded) => void): Facets['appAction'] =>
  (...factoryArgs) => {
    const twin = original(...factoryArgs);
    const notify: typeof twin.notify = (...args) => {
      record({ member: 'notify', args });
      return twin.notify(...args);
    };
    return { ...twin, notify };
  };

/** The one live mount: its facets are the frame's globals, so two would answer each other. */
let live: string | undefined;

/**
 * A stood-in facet: `stores` names each store member it accepts, with the value it pushes,
 * or `SEED` to leave the twin's own seed; `calls` answers each callable member, given the
 * decoded arguments and a way to hand a function back. `anyStore` accepts every store member.
 */
interface StandIn {
  stores?: Readonly<Record<string, unknown>>;
  anyStore?: true;
  calls?: Readonly<Record<string, (args: unknown[], release: () => unknown) => unknown>>;
}

/** A store the stand-in accepts without pushing: the reader keeps the twin's own seed. */
const SEED = Symbol('seed');

const nothing = () => undefined;
const handBack = (_args: unknown[], release: () => unknown) => release();

/** The stand-in shell's features. Anything not here fails, naming itself. */
const standIns = (appId: string): Readonly<Record<string, StandIn>> => {
  let notification = 0;
  return {
    lifecycle: {
      stores: { currentApp: { id: appId, props: {} }, visible: true },
      calls: { onBack: handBack, goHome: nothing, consumeDeepLink: () => false }
    },
    appAction: { calls: { notify: nothing } },
    phoneNotification: {
      stores: { toast: SEED },
      calls: {
        sendNotification: () => `test-notification-${++notification}`,
        dismissNotification: nothing
      }
    },
    notifications: {
      anyStore: true,
      calls: { load: nothing, markRead: nothing, clear: nothing, clearAll: nothing }
    },
    locale: { stores: { locale: 'en', catalogs: SEED }, calls: { setLocale: nothing } },
    appEvents: { calls: { on: handBack, onAny: handBack, clear: nothing } },
    display: { anyStore: true },
    sound: { calls: { play: nothing } }
  };
};

/** The defaults the shell hands over at hydrate, for a phone that has none of its own. */
const TEST_CONSTANTS = {
  display: {},
  wallpaper: { presets: [], defaultWallpaper: null },
  systemHardware: { volumeStepChoices: [] },
  theme: { defaultTheme: null },
  clock: { is24Hour: false }
};

const isCallbackRef = (value: unknown): value is { __cb: number } =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { __cb?: unknown }).__cb === 'number';

/** The stand-in shell: answers what `standIns` names, refuses the rest by name. */
function standInTransport(
  appId: string,
  permissions: readonly AppPermission[],
  record: (hook: RecordedHook, entry: Recorded) => void
): ClientTransport {
  const table = standIns(appId);
  const replies = new Map<number, Parameters<ClientTransport['onReply']>[1]>();
  const pushes = new Map<number, (value: unknown) => void>();
  const callbacks = new Map<number, (...args: unknown[]) => unknown>();
  const callbackIds = new WeakMap<(...args: unknown[]) => unknown, number>();
  const handles = new Map<number, () => unknown>();
  let nextCallback = 1;
  let nextHandle = 1;

  const later = (work: () => void) => queueMicrotask(work);

  /** The shell's own checks, in its order: reachable, declared, then a stand-in exists. */
  const check = (facet: string, member: string): StandIn => {
    if (DENIED_FACETS.has(facet)) throw new Error(`[micaOS] '${facet}' is not reachable directly`);
    const allowed = membersOfFacet(facet);
    if (!allowed) throw new Error(`[micaOS] '${facet}' is not reachable from an add-on`);
    if (!allowed.includes(member)) throw new Error(`[micaOS] '${facet}.${member}' is core only`);
    const perm = permissionOfFacet(facet);
    if (!perm) throw new Error(`[micaOS] unknown facet '${facet}'`);
    // Typed, not inferred: `Array.isArray` narrows a readonly array to `any[]`.
    const row: AppPermission | readonly AppPermission[] | null = perm.needed;
    const needed: readonly AppPermission[] =
      row === null ? [] : typeof row === 'string' ? [row] : row;
    const missing = needed.find((p) => !permissions.includes(p));
    if (missing !== undefined) throw new AppPermissionError(appId, missing, perm.hook);
    const standIn = table[facet];
    if (!standIn) {
      throw new Error(
        facet === 'service'
          ? `[mountAddon] useService has no mock to answer '${member}': pass your server half ` +
              `as \`mock\`. There is no server in a unit test.`
          : `[mountAddon] '${facet}.${member}' is not answered in a unit test. ` +
              `The test host stands in only for lifecycle, appAction, phoneNotification, ` +
              `notifications, locale, appEvents, display and sound.`
      );
    }
    return standIn;
  };

  const decode = (args: unknown[]): unknown[] =>
    args.map((a) => {
      if (isCallbackRef(a)) return callbacks.get(a.__cb);
      if (a && typeof a === 'object' && !Array.isArray(a)) {
        return Object.fromEntries(
          Object.entries(a).map(([k, v]) => [k, isCallbackRef(v) ? callbacks.get(v.__cb) : v])
        );
      }
      return a;
    });

  const fail = (id: number, error: unknown) => {
    const e = error instanceof Error ? error : new Error(String(error));
    const reply = replies.get(id);
    replies.delete(id);
    reply?.({
      kind: 'reply',
      id,
      ok: false,
      error:
        e instanceof AppPermissionError
          ? { name: e.name, message: e.message, permission: e.permission, hookName: e.hookName }
          : { name: e.name, message: e.message }
    });
  };

  const call = (msg: Extract<ToShell, { kind: 'call' }>) => {
    let answer: unknown;
    try {
      const standIn = check(msg.facet, msg.member);
      const answerer = standIn.calls?.[msg.member];
      if (!answerer) {
        throw new Error(
          `[mountAddon] '${msg.facet}.${msg.member}' is not answered in a unit test.`
        );
      }
      const args = decode(msg.args);
      const hook = hookOfRequest(msg.facet);
      if (hook) record(hook, { member: msg.member, args });
      const release = () => {
        const handle = nextHandle++;
        handles.set(handle, nothing);
        return { __fn: handle };
      };
      answer = answerer(args, release);
    } catch (e) {
      later(() => fail(msg.id, e));
      return;
    }
    later(() => {
      const reply = replies.get(msg.id);
      replies.delete(msg.id);
      reply?.({ kind: 'reply', id: msg.id, ok: true, value: answer });
    });
  };

  const subscribe = (msg: Extract<ToShell, { kind: 'subscribe' }>) => {
    // Thrown, not logged: the real shell logs and never pushes, which in a test reads as a
    // screen that simply never updates. Throwing fails the mount where the store was read.
    const standIn = check(msg.facet, msg.member);
    const value =
      standIn.stores && Object.prototype.hasOwnProperty.call(standIn.stores, msg.member)
        ? standIn.stores[msg.member]
        : standIn.anyStore
          ? SEED
          : undefined;
    if (value === undefined) {
      throw new Error(`[mountAddon] '${msg.facet}.${msg.member}' is not answered in a unit test.`);
    }
    if (value !== SEED) later(() => pushes.get(msg.id)?.(value));
  };

  return {
    send(msg) {
      switch (msg.kind) {
        case 'call':
          return call(msg);
        case 'subscribe':
          return subscribe(msg);
        case 'unsubscribe':
          pushes.delete(msg.id);
          return;
        case 'invoke':
          handles.get(msg.handle)?.();
          handles.delete(msg.handle);
          return;
        default:
          // `hello`, `ready`, `error`, `key`, `typing`: nothing in a test is listening.
          return;
      }
    },
    hydrated: () => new Promise(() => {}),
    onReply: (id, cb) => {
      replies.set(id, cb);
    },
    onPush: (id, cb) => {
      pushes.set(id, cb);
      return () => pushes.delete(id);
    },
    registerCallback: (fn) => {
      const id = nextCallback++;
      callbacks.set(id, fn);
      callbackIds.set(fn, id);
      return id;
    },
    releaseCallback: (fn) => {
      const id = callbackIds.get(fn);
      if (id === undefined) return;
      callbacks.delete(id);
      callbackIds.delete(fn);
    },
    onTheme: nothing,
    onStorage: nothing,
    onProps: nothing
  };
}

/**
 * Mount an add-on's screen against a stand-in phone, for a unit test.
 *
 * ```ts
 * import { tick } from 'svelte';
 * import { mountAddon } from '@mica/sdk/dev';
 * import App from './index.svelte';
 * import manifest from './manifest';
 * import mock from './mock';
 *
 * const screen = mountAddon(App, { manifest, mock });
 * await tick();
 * expect(screen.target.textContent).toContain('No notes yet');
 * screen.unmount();
 * ```
 *
 * Needs a DOM: run the file under Vitest's `jsdom` environment.
 */
export function mountAddon<D extends AddonServiceDeclaration>(
  App: AppComponent,
  options: MountAddonOptions<D>
): MountedAddon {
  const { manifest, mock, props } = options;
  const permissions = manifest.permissions ?? [];
  const refused = permissions.filter((p) => ADD_ON_REFUSED_PERMISSIONS.includes(p));
  if (refused.length > 0) {
    throw new Error(
      `[mountAddon] '${manifest.id}' declares ${refused.map((p) => `'${p}'`).join(', ')}, ` +
        `which no add-on may hold; the phone refuses to run it.`
    );
  }
  const appId = manifest.id.toLowerCase();
  if (live !== undefined) {
    throw new Error(
      `[mountAddon] '${live}' is still mounted. Call its unmount() first — in an afterEach — ` +
        `since both would share this frame's one mock and host.`
    );
  }

  // Whatever a test left without mounting through here goes first.
  resetAddonMocksForTest();
  resetHostsForTest();

  const recorded = new Map<RecordedHook, Recorded[]>();
  const record = (hook: RecordedHook, entry: Recorded) => {
    const list = recorded.get(hook) ?? [];
    list.push(entry);
    recorded.set(hook, list);
  };
  setClientTransport(standInTransport(appId, permissions, record));
  setConstants(TEST_CONSTANTS);
  hydrateStorage({});

  let target: HTMLElement | undefined;
  let instance: ReturnType<typeof mount> | undefined;
  let tools: AddonMockTools | undefined;
  let backs = 0;
  live = appId;
  const appAction = facets.appAction;
  registerFacet(
    'appAction',
    recordDirectNotify(appAction, (entry) => record('useAppAction', entry))
  );
  const forget = () => {
    if (target && !options.target) target.remove();
    resetAddonMocksForTest();
    resetHostsForTest();
    registerFacet('appAction', appAction);
    live = undefined;
  };
  try {
    const host = createInProcessHost(appId, permissions);
    registerHost(host);
    setSystemHost(host);
    // As `bootAddOn` does: follow the phone's language before the first paint.
    locale();

    tools = mock ? installAddonMock(mock, manifest) : undefined;

    target = options.target ?? document.body.appendChild(document.createElement('div'));
    instance = mount(App, {
      target,
      props: { ...props, onback: () => void backs++ },
      context: new Map([[HOST_CONTEXT_KEY, host]])
    });
  } finally {
    // A mount that threw leaves no element, mock or host behind for the next test.
    if (instance === undefined) forget();
  }

  const mounted = instance;
  const element = target;
  let open = true;
  return {
    target: element,
    tools,
    backs: () => backs,
    calls: (hook) => {
      if (!(RECORDED_HOOKS as readonly string[]).includes(hook)) {
        throw new Error(
          `[mountAddon] calls('${String(hook)}'): the test host records only ` +
            `${[...RECORDED_HOOKS].join(', ')}.`
        );
      }
      return [...(recorded.get(hook) ?? [])];
    },
    unmount() {
      if (!open) return;
      open = false;
      void unmountComponent(mounted);
      forget();
    }
  };
}
