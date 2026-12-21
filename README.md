# micaOS

**A modern, open-source custom phone resource for FiveM** —
[micaOS](https://mica.gg/) · [Phone Demo](https://mica.gg/demo/?device=phone) ·
[Tablet Demo](https://mica.gg/demo/?device=tablet) ·
[SDK Docs](https://docs.mica.gg/)

**Try it in game:** two public servers run micaOS, open to anyone.
[`micaOS - #main`](https://cfx.re/join/qqqg956) runs the `main` branch, and
[`micaOS - #dev`](https://cfx.re/join/zjjevrd) runs `dev` and updates on every
push. Neither is a roleplay community: they are there so you can pick up the
phone before you install it.

Powered by TypeScript, Svelte 5, Vite, and esbuild.

| Home                                      | Messages                                            | Contacts                                   | Media                                            | Bank                               | Settings                                   | Blabber                                                  |
| ----------------------------------------- | --------------------------------------------------- | ------------------------------------------ | ------------------------------------------------ | ---------------------------------- | ------------------------------------------ | -------------------------------------------------------- |
| ![Home screen](docs/screenshots/home.png) | ![A Messages thread](docs/screenshots/messages.png) | ![Contacts](docs/screenshots/contacts.png) | ![The Media gallery](docs/screenshots/media.png) | ![Bank](docs/screenshots/bank.png) | ![Settings](docs/screenshots/settings.png) | ![Blabber, a Store add-on](docs/screenshots/blabber.png) |

Every picture above is taken from the phone itself by
`web/e2e/screenshots.spec.ts`, against the same mock transport the e2e suite
runs on, so it cannot drift from the build. Regenerate them with
`SCREENSHOTS=1 pnpm --filter web exec playwright test e2e/screenshots.spec.ts`;
the normal suite never writes them.

Ready to install it on your own server? Jump to
[Installation & Setup](#installation--setup). Want to see it running first? Join
[`#main`](https://cfx.re/join/qqqg956) or [`#dev`](https://cfx.re/join/zjjevrd).

---

## How micaOS compares

|                     | micaOS                                     | lb-phone                                                      | NPWD                                                      |
| ------------------- | ------------------------------------------ | ------------------------------------------------------------- | --------------------------------------------------------- |
| Licence             | AGPL-3.0-or-later                          | Proprietary (FiveM escrow)                                    | GPL-3.0-or-later                                          |
| Price               | Free                                       | Paid (one-time, plus a monthly bundle option)                 | Free                                                      |
| Source available    | Yes, full source                           | No — escrowed; UI code is not editable                        | Yes, full source                                          |
| Frameworks          | Qbox, QBCore, ESX, standalone              | Qbox, QBCore, ESX, standalone                                 | ESX, QBCore, or any custom framework (framework-agnostic) |
| Third-party app SDK | Yes — `@mica/sdk`, sandboxed Store add-ons | Yes — documented custom-apps API and an app template repo     | Yes — `npwd-hooks` package for external apps              |
| Tablet              | Yes — a second, independently sized device | Yes — sold as LB Tablet, standalone or bundled with the phone | ?                                                         |
| Still maintained    | Yes — commits and tagged builds this week  | Yes — support repos updated within the last month             | Yes — commits ongoing; last tagged release March 2025     |

---

## Overview

**micaOS** is a feature-rich, open-source smartphone resource designed for FiveM
servers. Built from the ground up using modern web technologies and a decoupled
TypeScript architecture, micaOS provides a slick, realistic mobile experience
for players and seamless framework integration for server developers.

---

## Key Features

### 📱 Applications & UI

Out of the box the home screen holds the core apps listed first below. Every
entry marked _(add-on)_ installs from the Store and is not preinstalled — a
decision, recorded in [`docs/decisions.md`](docs/decisions.md).

- **Phone & Dialer**: Full contact dialing, active call management, and custom
  in-game phone prop animations.
- **Contacts**: Contact management with favoriting, custom avatars, and soft
  deletion.
- **Messages**: Individual and group messaging with support for image
  attachments directly linked to the photo gallery.
- **Mail System**: Dedicated email application with full database integration
  and unread status indicators. **Receive-only by design** — mail arrives from
  jobs, businesses and dispatches through the `SendSystemEmail` export, and
  players hold conversations in Messages instead. There is no compose or reply,
  and the server registers no action that would author one.
- **Banking**: A bank card, live balance tracking, and transfer handling. The
  card's number is masked (`•••• •••• •••• ••••`), not derived from anything: it
  used to be computed from the player's citizen ID, which on ESX is their
  licence. A transfer answers the sender only whether it went through.
- **Jobs**: Every job the character holds, on the framework's own multi-job
  model where it has one, with a tap to switch the active job, a duty toggle
  where the framework has duty, the society balance for a boss grade, and any
  number a job script registered as a line to call. The framework is the
  authority; the app only asks, and hides itself on a server with no framework.
- **Media & Camera**: In-game screenshot/camera integration, automatic image
  compression, gallery view, location sharing, and attachment sharing.
- **Notes** _(add-on)_: Full-featured note-taking app with instant saving.
  Written in this repo, but a Store add-on like the others so marked.
- **Bluetooth Proximity Sharing**: Share a contact or drop a photo to the
  nearest few Bluetooth-visible players — computed server-side from live in-game
  position, no external player list ever reaches the client. Range defaults to
  15 meters (`mica_bluetooth_range`) and one share reaches at most five people,
  nearest first (`mica_bluetooth_max_nearby`). A player turns discoverability
  off in Settings > Network; while off, they are invisible to a scan and receive
  nothing unsolicited.
- **Calculator**: Full mathematical calculator with an optimized touchscreen
  keypad layout.
- **Blabber** _(add-on)_: Short public posts under an `@handle`. Replies,
  **mouths** (a repeat, or a quote when you add your own words), likes,
  `@mention` notifications, and strictly one-to-one direct messages. Follow an
  account and its posts turn up in a Following feed of their own; the counts on
  a profile open the lists behind them. An author can fix a typo for 15 minutes
  — `mica_blabber_edit_window` — and then the post freezes. A player may hold
  several accounts and switch between them, and the owning `citizenid` never
  reaches another reader, so alts stay uncorrelated. Not on the home screen out
  of the box: it is the first genuinely non-core app and installs from the
  Store.
- **Glimpse** _(add-on)_: A photo feed under an `@handle`. Post photos from the
  gallery with a caption, like with a heart, comment, and follow accounts into a
  Following feed; a profile shows its posts as a grid. The owner of a post can
  remove comments on it, and posts and comments can be reported to Admin.
  Message another account privately from its profile; a DM shows up in a
  Messages tab and as a notification. Handles are separate from Blabber's, and
  the owning `citizenid` never reaches another reader. A caption stays editable
  for 15 minutes — `mica_glimpse_edit_window`. Installs from the Store.
- **Dark Chat** _(add-on)_: Anonymous channels joined by an eight-character
  code. Each member picks an alias per channel, and no name, handle or phone
  number is ever shown. The creator owns the channel: they can read and replace
  its code and remove members, and if they leave, the longest-standing member
  takes over. Messages are hidden after `mica_darkchat_retention` hours, a
  member can report another's message to Admin, and a job script can post into a
  channel with `PostToDarkChat`. Installs from the Store.
- **Spark** _(add-on)_: Dating with swipe matching. Opt in with a profile (a
  name, an in-character age of 18 or over, a bio and one to four gallery
  photos), swipe through other profiles, and a mutual like opens a direct
  message; nobody learns who liked them until it is mutual. A pass comes back
  after 14 days, a like does not. Profiles and messages can be reported to
  Admin, and deleting the profile removes it from every deck at once. One
  profile per character, hidden from search and follows. Installs from the
  Store.
- **Marketplace**: Peer-to-peer classified listings — a feed with debounced
  search, a detail screen that can Call, Text or Report the seller, a create
  form capped at four photos, and a My Listings screen to mark sold or remove.
  Ships with the phone.
- **Hodlr** _(add-on)_: Trade **mCoin**, the one simulated coin. A single global
  price the server walks every 30 seconds within a $50–$5000 band, a 24-hour
  chart, and buy/sell settling against the player's bank balance. Both trades
  are atomic conditional SQL, so two concurrent taps cannot double-spend or lose
  an update.
- **Casino** _(add-on)_: Two games for bank cash. European roulette — a
  single-zero board with straight, dozen, column and even-money bets, standard
  payouts, every bet on the board settled in one spin — and Crash, where a
  multiplier climbs from 1.00 and the player cashes out before it busts at a
  point the server drew before the round began. Outcomes come from the server's
  `crypto`, read nothing about the player, and every round is kept in the
  player's history. Bet limits and Crash's house edge are convars
  (`mica_casino_bet_min`, `mica_casino_bet_max`, `mica_casino_crash_edge_pct`);
  roulette's edge is the zero. Hidden on a server with no framework, like Hodlr.
- **Snek** _(add-on)_: The phone's game, with a leaderboard on the shared
  `highscores` service.
- **Store Application**: Built-in app marketplace to browse, install, and manage
  community add-on apps. Features Installed tab sorting (`newest`, `oldest`,
  `updated`, `name`), installation date metrics (`installedAt`, `updatedAt`), a
  permissions inspector — enforced by the host rather than documented — and app
  storage footprint metrics.
- **Admin**: Review and moderate player reports. Hidden from the home screen for
  anyone without an admin ace; the server gates the queue and every moderation
  action independently of what the UI shows.
- **Settings & Status**: Settings application with an **About** section (phone
  number, OS version, first boot timestamp, and smart git build/commit info),
  24-hour time toggles, embedded Developer Tools, dynamic battery drain
  lifecycle, and hardware controls.
- **Home Screen Edit Mode**: Right-click icon gesture to trigger Edit Mode,
  swapping unread notification badges for gray minus action buttons on removable
  add-on apps with automatic Edit Mode exit when no add-on apps remain.
- **Home Screen Layout**: Drag-and-drop icon arrangement across the grid, a
  pinned dock, a slide-up app drawer, and a first-run hint for the (empty by
  default) home screen.
- **Search**: One live search from the home screen across apps, contacts and
  messages.
- **Your data**: Settings > Privacy > Your data shows a player everything micaOS
  holds for their character, by category, and copies it as JSON; or deletes it
  after they type `DELETE`. It never takes another player's rows, content under
  an open report, or content staff have taken down; what it keeps as evidence it
  hides from everyone (it is no longer live), and it keeps moderation records
  and the phone itself; both requests are audit-logged. Details in
  [`docs/security.md`](docs/security.md) (MICA-168).

### 🛠️ Backend & Core Architecture

- **SDK-First Architecture (`@mica/sdk`)**: OS hooks for data (`useContacts`,
  `useMedia`, `useMail`, `useMessages`, `useAccount`/`useAccounts`, `useCall`,
  `useReports`/`useReport`, `useMarketplace`, `useHighscores`, `useJobs`,
  `useNotifications`), for the device (`useSystemHardware`, `useClock`,
  `useDisplay`, `useCamera`, `useSound`, `useKeybinds`, `useLocation`), and for
  the app itself (`useNavigation`, `useAppLevels`, `useAppAction`, `useStorage`,
  `usePersisted`, `useTimer`, `useDeepLink`, `usePagedList`,
  `usePhoneNotification(appId)`, `useAppRegistry`, `useAppEvents`, `useTheme`,
  `useWallpaper`, `useNotificationSettings`, `useAdmin`, `useDevTools`,
  `useService`). Plus `AppProps` — the one boundary every app crosses, and
  typechecked. Apps import the SDK and nothing else, enforced by a test rather
  than documented and hoped for. A `core: false` add-on runs the SDK inside a
  sandboxed `<iframe sandbox="allow-scripts" srcdoc>`, opaque-origin and talking
  to the shell only over `postMessage`.
- **Written for app authors**: `pnpm new:app <id>` scaffolds a working app,
  `localhost:5173/?app=<id>` boots straight into one (`?device=tablet` boots the
  1280x800 tablet frame instead of the phone), and `renderApp` from
  `@mica/sdk/testing` unit-tests one — a helper for apps in this repository
  only, since that specifier is an alias in `web/` and not a package export. An
  add-on outside the repo runs in the demo phone with `pnpm dev` in
  `tools/addon-template/`, its server half mocked with `@mica/sdk/dev`. See
  [docs/writing-an-app.md](docs/writing-an-app.md).
- **Client & NUI Transport Safety**: Deterministic ID generation and 15-second
  safety timeouts (`ClientApp.ts`) preventing NUI callbacks from hanging CEF
  indefinitely.
- **Core vs. Add-on Protection Engine**: Every manifest declares `core`
  explicitly — `true` ships with the phone and cannot be uninstalled, `false` is
  a Store-managed add-on. Stated rather than inferred, because it was once
  derived from the app's `author` string, which made a display value decide
  whether an app could be removed. A remote bundle is never core.
- **App Isolation & Guardrails**: Wrapped dynamic app rendering with Svelte 5
  `<svelte:boundary>` (`ErrorBoundary.svelte`) preventing third-party app
  runtime exceptions from locking FiveM NUI mouse focus or breaking OS
  navigation.
- **Dual-Runtime Transport Abstraction**: Pluggable `ITransportAdapter` layer
  (`NuiTransportAdapter`, `MockTransportAdapter`, `WebSocketTransportAdapter`)
  cleanly separating FiveM CEF callbacks from browser mock engines and external
  WebSocket device sync.
- **In-Phone DevTools**: Embedded developer control panel in Settings app for
  browser testing (power button, volume HUD overlay, battery drain, signal
  levels, call/SMS/email simulation).
- **Click & Drag Touch/Mouse Scrolling**: Universal pointer drag-scrolling
  delegation across all phone screens and scrollable containers with hidden
  scrollbar styling.
- **Dynamic App Registry**: Reactive `appRegistryStore` supporting persistent
  `firstBoot` timestamps, app installation dates, runtime third-party app
  registration (`registerApp`, `unregisterApp`), and home screen grid updates.
- **Framework Bridge**: Built-in support for **QBX Core** (`qbx_core`),
  **QBCore** (`qb-core`) and **ESX Legacy** (`es_extended`), with automatic
  player lookup and money handlers. A framework is detected, not configured —
  there is no convar that picks one. micaOS also runs **standalone**, with no
  framework resource at all, and that mode alone is opt-in via
  `mica_standalone`, because "no framework is installed" and "the framework has
  not started yet" look identical from inside the resource. On ESX a phone
  belongs to the **player** where on a qb core it belongs to the **character**,
  and standalone is per-player as well; that and the rest of the differences are
  set out under Installation.
- **Banking Bridge**: Reads transaction history and society balances through the
  banking resource's own exports rather than its tables, normalizing each
  script's record shape onto one contract. **Renewed-Banking** (verified against
  source) and **okokBanking** (from its published export docs) provide history;
  **qb-banking** and **ox_banking** are detected but publish no export for their
  statements, so the Bank app says "history not available" and names the script
  rather than showing an empty list. Society balances come from Renewed-Banking,
  qb-banking or qb-management. No supported resource at all is said once at
  start (`mica: banking bridge -> …`).
- **Declarative Server Schema**: Each app declares its server half once via
  `defineService` — the schema drives the SQL identifier allowlist, the
  client-writable field set, and the generated DDL in `mica.sql`, so they cannot
  drift apart.
- **Inventory Integration**: Out-of-the-box support for `ox_inventory` item
  registration and removal.
- **Central Audit Logging**: Comprehensive action auditing (`mica_audit_logs`)
  tracking archive, deletion, moderation, and participant events.
- **Animation & Control**: Client-side animation, camera capture, and freelook
  camera systems.

---

## Tech Stack

- **Frontend**: [Svelte 5](https://svelte.dev/) — runes for component-local
  state only; global state is `writable`/`derived` **stores**, one file per
  domain, in `web/src/services/` (server-backed caches) and
  `web/src/shell/state/` (state the phone itself owns).
  [Vite](https://vitejs.dev/), hand-written CSS (Material 3 tokens + a utility
  layer), [TypeScript](https://www.typescriptlang.org/). Tested with
  [Playwright](https://playwright.dev/) (E2E) and [Vitest](https://vitest.dev/)
  (unit).
- **Backend (Client/Server)**: TypeScript 7 compiled via high-performance
  `esbuild` pipeline (8–12x typecheck speedup)
- **Runtime transport**: a pluggable `ITransportAdapter`
  (`web/src/nui/transport.ts`) — `NuiTransportAdapter` talks to FiveM's CEF over
  `fetch()`/`window.message`, `MockTransportAdapter` answers from fixtures in a
  plain browser, and `WebSocketTransportAdapter` is available for
  remote-device/external sync, with reconnection and request timeouts built in.
- **Database**: MySQL / MariaDB via `oxmysql` with foreign keys, compound
  indexes, and status moderation
- **Package Manager**: `pnpm` Workspaces — `web/`, `sdk/` and `shared/` are
  separate packages. TypeScript versions differ across the repo on purpose:
  everything is type-checked on TypeScript 7.1, with TypeScript 6 kept beside it
  for the tools that still need it; see
  [AGENTS.md §3](AGENTS.md#3-typescript-is-split-by-package--on-purpose).

---

## Requirements

Before installing, ensure your server environment meets the following
requirements:

- **FiveM Artifacts**: a recent recommended server build. The resource declares
  `node_version '22'`, so the artifact has to be new enough to carry Node 22
- **Dependencies**:
  - `oxmysql`
  - Framework: `qbx_core`, `qb-core`, or `es_extended` (ESX **Legacy** only) —
    see "Housekeeping on ESX" below before installing on the last of these.
    **Optional**: micaOS also runs with no framework at all, which you turn on
    deliberately with `mica_standalone`. See "Running with no framework" below
    for what that mode costs you.
  - _(Optional)_ `ox_inventory`

**No toolchain.** A release zip is prebuilt, and nothing on that list is Node or
pnpm. Node.js 26 and pnpm 11 are needed only to build from source, under "From
source" below, which is for changing the phone rather than running it.

---

## Installation & Setup

<!-- release-zip:start -->

1. **Download the release.** Every GitHub release attaches `mica-<version>.zip`,
   built by CI from the tagged commit. Unpack it into your server's `resources`
   directory: it unpacks to a single `mica` folder (for example
   `resources/[standalone]/mica`) holding the manifest, the built bundles, both
   schema files, the licence and a README.

   The release also carries `SHA256SUMS` and a signed provenance attestation, so
   you can check the zip is the one CI built rather than a copy something else
   has touched:

   ```sh
   sha256sum -c --ignore-missing SHA256SUMS
   gh attestation verify mica-<version>.zip --repo quissicutdeus/mica
   ```

2. **Database — on a fresh install there is nothing to import (MICA-306).**
   Point oxmysql at an empty database and start micaOS. On its first start, if
   the database holds no micaOS table at all, micaOS creates its own schema, for
   the framework it finds, and records the shipped migrations as applied. The
   console says so:

   ```text
   [mica] created micaOS's schema for qbx/qb (citizenid 50 wide): 37 tables, 7 migration(s) recorded as applied.
   ```

   - **Start your framework before micaOS** (`ensure qbx_core` above
     `ensure mica`, as below). The two shapes differ: on qbx_core or qb-core the
     `players` table must already exist, and on es_extended, or standalone
     (`mica_standalone`), identifiers are wider. micaOS waits up to a minute for
     a framework to answer; if none does, it creates nothing and says how to fix
     the order.
   - **The database user needs CREATE, INDEX and REFERENCES** for that first
     start. Without them micaOS creates nothing and says so; grant them, or use
     the manual import below.
   - **A database that already has micaOS's tables is never changed
     automatically.** Updates that change the schema go through
     `micaschema apply`, below.
   - **If the create stops part-way** (it logs the table and the error, and
     records no migration), run `micaschema apply` from the server console, then
     restart micaOS. It runs the migrations and then creates only the tables
     still missing (MICA-388, MICA-389).
   - **To import by hand instead**, `set mica_auto_schema 0` and import
     [`mica.sql`](mica.sql) on qbx_core or qb-core, or
     [`mica.esx.sql`](mica.esx.sql) on es_extended or standalone. On a qb core
     import the framework's schema first: `mica.sql` checks that `players`
     exists before it creates anything, so importing it into the wrong database
     fails at once rather than creating columns too narrow for ESX identifiers.
     With auto-create off, a fresh database just logs which file to import.

   **micaOS declares no foreign key onto `players`** (MICA-300), so the
   framework's table does not have to share micaOS's collation, and a `players`
   table on MariaDB 11.4's default `utf8mb4_uca1400_ai_ci` works. Cleanup after
   a deleted character works the same on every framework; see **Housekeeping on
   ESX** below.

   Both files, and the first-start create, are **generated** from each app's
   `defineService` declaration, which is the single source of truth: the same
   declaration drives the SQL identifier allowlist that guards against
   injection, so a second hand-maintained copy of the DDL would not just drift,
   it would quietly weaken that guard.

   Every statement is `CREATE TABLE IF NOT EXISTS`, so re-importing creates any
   missing table and leaves an existing one as it is. **Re-importing is not a
   substitute for `micaschema apply`:** the file records the shipped migrations
   as done only when the import found no micaOS table at all — a fresh install.
   Over an existing database it records nothing, and the next `micaschema apply`
   runs every migration that database has not had, each of which does nothing
   where its change is already in place (MICA-301). `apply` also removes the old
   foreign keys onto `players` whatever any record says (MICA-300), and the
   console warns at every start while any remain. Apart from creating the schema
   in an empty database, micaOS applies no schema changes automatically:
   `micaschema` in the server console reports any difference between the
   database and what the code expects, and `micaschema apply` — console-only —
   applies any pending versioned migration and then the safe, additive half of
   that difference: missing tables first, then missing columns and indexes. A
   rename, a retype or a drop still needs its migration written and reviewed
   first; `apply` only ever runs migrations that already exist in
   `server/migrations/`.

   **Resetting the schema during development:** `pnpm generate:sql:reset`
   additionally writes `sql/dev-reset.sql`, which **drops every `mica_`-prefixed
   table in the schema you run it against** — including the audit ledger — and
   then recreates everything. It discovers tables from `information_schema` at
   apply time, so it also clears orphans left behind by a renamed table.

   Development only, and never run against a live server. It is gitignored and
   is not produced by plain `pnpm generate:sql`.

3. **Resource Manifest** Ensure `mica` is started in your `server.cfg`:

   ```cfg
   ensure oxmysql
   ensure qbx_core # or qb-core, or es_extended; omit it to run standalone
   ensure mica
   ```

<!-- release-zip:end -->

### From source

`dist/` is not in the repository, so a clone is not yet a resource. Building one
needs Node.js 26 and pnpm 11:

```sh
git clone https://github.com/quissicutdeus/mica.git mica
cd mica
pnpm install --frozen-lockfile
pnpm build
```

Then follow steps 2 and 3 above with that directory in `resources`. The build
regenerates `fxmanifest.lua` and writes `dist/`; `pnpm generate:sql` regenerates
both schema files after a change to a service declaration. The release zip is
exactly this output, packed by `scripts/pack-resource.js` from the tagged
commit, so building from source buys nothing unless you mean to change the
phone.

### Housekeeping on ESX

**ESX Legacy only.** micaOS reaches ESX through one route, es_extended's
`getSharedObject` export, on the server and on the client alike. A build from
before Legacy has no such export, and the old `esx:getSharedObject` event is
never sent as a fallback, so such a server gets a phone with no ESX data and one
logged error per side naming the missing export — a blank phone with a reason,
not one that waits silently. Update es_extended rather than looking for a
setting.

Five differences an ESX operator will meet, none of which has a convar and most
of which are consequences of the identity mapping rather than gaps waiting to be
filled.

**A phone belongs to the player, not the character.** micaOS keys every row on
`citizenid`, and on ESX that column holds the player's own `identifier` — the
`license:` or `steam:` string. ESX issues one per account where a qb core issues
one per character, so every character a player has shares one phone: one contact
list, one inbox, one gallery. This is intended.

**Cleanup after a deleted character is micaOS's job, on every framework.**
Nothing in the database touches micaOS's rows when a character is deleted —
there is no foreign key onto `players` or `users` (MICA-300). Two things hide
them: the server event `mica:server:shell:characterDeleted`, if your deletion
flow fires it, and the sweep at every resource start, which asks the framework's
table (`users(identifier)` on ESX, `players(citizenid)` on qb) who exists and
hides the rows belonging to characters who do not. **Nothing is deleted**
(MICA-428): the rows move to `erased` and stay in the database, hidden from
every player and kept for staff. Both leave a row staff have taken down, the
character's pending reports, their audit-log entries and their micaOS phone
number, which stays live so it is never issued to another character; the phone
itself, its passcode and its battery are erased with the rest (MICA-440). On
ESX, fire the event: esx_multicharacter gives a deleted character's identifier
to the next character in its slot, and a slot reused before the next restart
holds a character the sweep sees as existing, who inherits everything the old
one had. A group thread or Dark Chat channel the character started stays live
while another member is still in it, and the next sweep erases it once the last
has left.

**It refuses to run rather than guess, and you will see it say so.** Treating an
owner table it cannot read as "everybody is an orphan" would delete your
database, so the sweep skips and logs a reason whenever it cannot prove what it
is about to delete: no framework has answered yet, `users` is empty or
unreadable, or none of the identities sampled from micaOS's own rows exist in
`users` at all. That last one is the guard for a box with a leftover `players`
table from a previous qb install. Each prints one line naming the reason, and
each is a refusal rather than a result — a skipped sweep leaves rows behind, it
never removes extra ones. The sweep also logs a line when it starts and a line
when it finishes, including when it removed nothing, so "it ran and found
nothing" is distinguishable from "it never got as far as the database".

**A deletion flow can reclaim the space immediately** by triggering the server
event `mica:server:shell:characterDeleted` with the identifier, which removes
that character's rows from every table at once instead of waiting for the next
restart. `mica:server:media:characterDeleted` still exists and still does
exactly what it always did — media only. Both are local server events: another
resource can fire them, a game client cannot.

**Phone numbers are not part of core ESX.** There is no `charinfo`. micaOS looks
for `phoneNumber`, `phone_number` or `phone` on the player object and reports no
number when it finds none, so a phone-number resource that stores it anywhere
else leaves players without a number and without number-based lookup. Names
degrade more gently: `esx_identity`'s first and last name are used when present,
otherwise the framework's own `getName()` split at the first space.

**An offline player resolves by identifier, and by phone number when `users`
carries one.** micaOS reads es_extended's own `users` table for someone who is
not connected, so an offline player renders with their name as they would on a
qb core. Core `users` has no phone column; the resources that add one call it
`phoneNumber`, `phone_number` or `phone`, so at start micaOS asks the database
which of those three the table actually has and reads by that one, saying which
in the console
(`es_extended: offline lookup by phone number reads users.phone_number`). A
`users` with none of them means an offline player is found by identifier only —
mail to a number nobody online holds does not deliver, and `GetCitizenId(phone)`
answers `unknown_player` — and the console says that too. A resource that keeps
the number in its own table rather than on `users` is not read; micaOS declines
to guess at another project's schema.

That read degrades rather than throws. `users` is a table micaOS neither creates
nor migrates, so if it is missing a column your build does not have, the lookup
returns nothing — a nameless offline player, which is exactly the behaviour
before it existed — instead of failing the conversation being built around it.
It logs once per distinct failure per resource start, so a genuinely broken
table says so without filling your console.

**Other resources may not see the battery level.** micaOS mirrors a player's
charge onto the framework player object so other scripts can read it. ESX Legacy
1.10+ takes that mirror exactly as a qb core does. Earlier Legacy builds accept
it only as a session value that does not survive a reconnect, and a build
offering neither drops it and warns once per resource start — once for the
server, not once per player, since it is a property of the build rather than of
anyone playing on it. The phone is unaffected in every case — micaOS's own
`mica_battery` table is the source of truth and is written either way — so what
degrades is a third-party integration reading the mirror, never the battery
itself.

### Multicharacter: what your resource must fire

A player who logs out to character select stays connected, so FiveM fires no
`playerDropped`. micaOS therefore listens for the framework's own logout event
and, when it hears one, ends that character's call for both parties (filing the
call-log row under them), turns off their speakerphone and music broadcast, and
stops addressing pushes such as a 911 call, a contact share or a notification to
the player until a character loads again.

| Framework         | Event micaOS listens for       | Fired by                         |
| ----------------- | ------------------------------ | -------------------------------- |
| qbx_core, qb-core | `QBCore:Server:OnPlayerUnload` | the core's `Logout`              |
| ESX Legacy        | `esx:playerLogout`             | `esx_multicharacter`, on a relog |

Both are local server events and micaOS listens with `on` only, so a player's
client cannot raise either. **If your multicharacter resource fires neither, you
lose nothing you had before:** the same things end when the next character
loads, and a player sitting on character select stays in their call and
addressable until they pick.

Some state deliberately waits for that next load rather than ending at logout:
battery's stale-phone mark, the locks `LockPhone` sets, and a `SetSignal`
override. They belong to the character rather than the session, so a jailed
character who relogs as themselves is still locked. Picking a _different_
character runs every one of them again, including those that already ran at
logout.

---

### Running with no framework

Set `set mica_standalone 1` and micaOS runs with no framework resource at all.
Import [`mica.esx.sql`](mica.esx.sql) rather than [`mica.sql`](mica.sql): the
two differ only in the foreign keys onto qb's `players` table, and a standalone
server has no such table for them to point at.

**Identity is the player's `license:` identifier**, read from the FiveM runtime.
A phone therefore belongs to the **player**, exactly as it does on ESX — one
phone per person rather than one per character. Rows written in this mode do not
carry over if you later install a framework: a license identifier and a qb
`citizenid` are different strings, so moving between them is a data migration
and not a config change.

**micaOS issues the phone numbers**, because there is no framework to issue
them. A number is generated at random on a player's first connection, stored in
`mica_phone_numbers`, and stays with them across reconnects — every contact
anyone had saved would break otherwise. The same table records every number on a
qb core too, mirrored into `charinfo.phone` (see "A number belongs to the phone"
under the phone-as-item section); on ESX it stays empty and the framework's own
number is used exactly as before.

**There is no money, and the apps that need it are hidden rather than broken.**
Bank and Hodlr do not appear on a standalone server. That is deliberate: a Bank
that is present and errors on every tap is worse than one that is not there.
Marketplace is unaffected — it never moved money in the first place, and its
buyers and sellers settle in-world.

**Metadata mirroring degrades.** `setMeta` has no framework player to write to,
so it is dropped and reported once per resource start. micaOS's own tables are
untouched — the battery level lives in `mica_battery` either way — so what is
lost is visibility to _other_ resources, never the phone's own state.

**Offline players are looked up from micaOS's own table**, as there is no
`players` or `users` table to read. Somebody micaOS has never seen has no name
and no number, which is the same degraded-but-working answer ESX already gives
for a phone number.

**The orphan sweep does not run.** It removes micaOS rows whose character no
longer exists, and it answers that question against the framework's own table.
Standalone has none, so the sweep skips rather than guessing — and a sweep that
guessed wrong here would delete the entire phone database.

### Coming from qb-phone

Hundreds of qb-core scripts mail or notify the phone by firing qb-phone's own
net events, and a server replacing qb-phone should not have to edit them. Net
events are global rather than keyed by resource, so micaOS listens for the ones
those scripts fire and answers them itself, with the payload shapes they already
send. Nothing to configure; the server console says what is answered at start:

```text
[mica] answering qb-phone events: qb-phone:server:sendNewMail, qb-phone:server:sendNewMailToOffline, qb-phone:client:CustomNotification
```

| qb-phone event                         | Fired as                                                                   | Becomes                                                                          |
| -------------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `qb-phone:server:sendNewMail`          | `TriggerEvent(name, { sender, subject, message })`, player as `source`     | Mail to that player, through `SendSystemEmail`                                   |
| `qb-phone:server:sendNewMailToOffline` | `TriggerEvent(name, citizenid, { sender, subject, message })`, server only | Mail to that citizen, online or off                                              |
| `qb-phone:client:CustomNotification`   | `TriggerClientEvent(name, src, title, text, icon, color, timeout)`         | The shell's toast, with the title and text. Icon, colour and timeout are dropped |

What is deliberately different from qb-phone:

- **`sendNewMailToOffline` is a local event here, not a net event.** qb-phone
  registered it so that any client could name any citizenid; micaOS answers it
  only from another server resource. A script firing it from the server, which
  is what every one of them does, notices nothing.
- **`sendNewMail` mails the `source`, and only the `source`.** A client can fire
  it and gets mail to itself, rate limited like every other raw net event. A
  server script firing it outside a player's own event context has no `source`
  to speak of and mails nobody; use the offline form with a citizenid instead.
- **A qb mail `button` is dropped.** micaOS's Mail has no client event to fire
  when a mail is tapped. The mail arrives; the button does not.
- **Everything else with the `qb-phone:` prefix is not answered**, and cannot be
  reported: an event nobody listens for never reaches this resource. Calls,
  adverts, tweets, garage lists and the like are qb-phone's own UI talking to
  its own server half, and micaOS has its own shape for each. A script that used
  qb-phone's QBCore callbacks (`qb-phone:server:GetCallState` and its kind)
  needs the corresponding export from the table above instead.

To bring players' qb-phone contacts, threads, gallery and posts across as well,
see [Bringing players' data across](#bringing-players-data-across).

### Bringing players' data across

Contacts, message threads, gallery images and posts from qb-phone, lb-phone or
NPWD come across with one console command, reading the old phone's tables where
they sit. Back the database up, run `micaschema apply`, then read the dry run
before writing anything:

```text
micaimport qb-phone            # or lb-phone, npwd — reports, writes nothing
micaimport qb-phone --apply    # brings it across; a second run brings nothing new
```

The report counts every row it will not bring across under a reason, and the old
tables are never changed.
[`docs/in-game-commands.md`](docs/in-game-commands.md#micaimport-takes-the-console-for-its-dry-run-too)
has the detail.

### Coming from lb-phone or NPWD

Scripts written for lb-phone or NPWD call exports on a resource of that exact
name — `exports['lb-phone']:SendMessage(...)`,
`exports.npwd:createNotification(...)` — and FiveM finds an export by the
resource's name, so a phone called anything else cannot answer them. micaOS
ships two small bridge resources that take those names and forward each call to
micaOS's own exports. They are optional and nothing ensures them: copy the one
you need out of the release and ensure it after micaOS.

```sh
cp -r resources/mica/bridges/lb-phone resources/   # or bridges/npwd
```

```text
ensure mica
ensure lb-phone
```

A bridge cannot run beside the phone it imitates, since the two would claim the
same resource name, so remove the real one first. Each bridge answers with the
shapes the original's documentation gives — plain values and `nil`/`false`
rather than micaOS's outcome objects — and never throws into your script. A name
with no micaOS equivalent is still registered: it logs once, naming what to use
instead, and answers what the original would answer when it has nothing. The
tables below are generated from the bridges' own source by
`pnpm generate:bridge-table`, and `pnpm lint:md` fails if they drift.

Two limits apply to every entry. The bridges are JavaScript, so a Lua caller
that reads two return values (`local a, b = ...`) gets the first and `nil`. And
an export that has to ask the server is asynchronous: call it from a thread (an
event handler or `CreateThread`), as with micaOS's own asynchronous exports.

The bridges answer scripts; they bring no data across. For players' contacts,
threads, gallery and posts, see
[Bringing players' data across](#bringing-players-data-across).

**Every script behind a bridge shares one rate limit.** micaOS limits
`SendMessage` per calling resource, and through a bridge the caller is always
`lb-phone` or `npwd`, so all the scripts using that bridge share one budget of
120 texts a minute. One script stuck in a loop spends it for all of them. A
script that texts in volume should call `exports['mica']:SendMessage` directly,
where it gets its own.

#### lb-phone

<!-- bridge:lb-phone:start -->

| lb-phone export          | Side   | micaOS                                                       | Notes                                                                                                                                                                                                                 |
| ------------------------ | ------ | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SendMessage`            | server | `GetCitizenId`, `SendMessage`                                | `from` must be a line, not a number a character holds -- micaOS refuses to speak for a player. Attachment URLs are appended to the body; `channelId` is ignored. `cb` gets `true`/`false` (best reading of the docs). |
| `SendNotification`       | server | `GetCitizenIdFromSource`, `GetCitizenId`, `SendNotification` | Grouped under the calling resource (`ext_<resource>`), labelled with lb-phone's `app`. Answers `true` rather than a notification id, which micaOS does not expose; `customData` buttons are dropped.                  |
| `SendMail`               | server | `GetCitizenId`, `GetPhoneNumber`, `SendSystemEmail`          | micaOS mail has no addresses: `to` must be a phone number or a citizenid, and an lb-phone address answers `false`. Answers `success` only, not `success, id`; `attachments` and `actions` are dropped.                |
| `AddContact`             | server | `GetCitizenId`, `AddContact`                                 | `avatar` and `address` have no micaOS column and are dropped.                                                                                                                                                         |
| `GetEquippedPhoneNumber` | server | `GetCitizenIdFromSource`, `GetPhoneNumber`                   | A source, or a citizenid as the identifier.                                                                                                                                                                           |
| `GetSourceFromNumber`    | server | `GetSourceFromNumber`                                        | nil when nobody connected holds the number.                                                                                                                                                                           |
| `CreateCall`             | server | `CreateCall`                                                 | Calls from `caller.source`'s own number; `caller.phoneNumber` and `options` are ignored. Answers `true` rather than a call id, which micaOS does not expose.                                                          |
| `IsInCall`               | server | `IsInCall`                                                   | Answers `inCall` only; no call id or call table.                                                                                                                                                                      |
| `HasPhoneItem`           | server | `HasPhoneItem`                                               | `phoneNumber` is ignored: micaOS asks whether the player holds any phone.                                                                                                                                             |
| `EndCall`                | server | none -- logs once                                            | No equivalent: a call ends from the phone.                                                                                                                                                                            |
| `GetCall`                | server | none -- logs once                                            | No equivalent. `IsInCall(source)` answers whether there is one.                                                                                                                                                       |
| `NotifyEveryone`         | server | none -- logs once                                            | No equivalent; call micaOS's `SendNotification` per citizenid.                                                                                                                                                        |
| `SendCoords`             | server | none -- logs once                                            | No equivalent.                                                                                                                                                                                                        |
| `IsOpen`                 | client | `IsPhoneOpen`                                                |                                                                                                                                                                                                                       |
| `ToggleOpen`             | client | `OpenPhone`, `ClosePhone`, `TogglePhone`                     | `noFocus` is ignored.                                                                                                                                                                                                 |
| `IsDisabled`             | client | `IsPhoneEnabled`                                             |                                                                                                                                                                                                                       |
| `ToggleDisabled`         | client | `SetPhoneEnabled`                                            |                                                                                                                                                                                                                       |
| `OpenApp`                | client | `OpenApp`                                                    | lb-phone's app identifier is lowercased; micaOS's own ids differ for most apps.                                                                                                                                       |
| `SendNotification`       | client | `Notify`                                                     | A toast only, as in lb-phone; `thumbnail` and `avatar` are dropped.                                                                                                                                                   |
| `GetEquippedPhoneNumber` | client | `GetPhoneNumber`                                             |                                                                                                                                                                                                                       |
| `CreateCall`             | client | `server:CreateCall`                                          | Places the call through this bridge's server half, at most one every two seconds; `company`, `videoCall` and `hideNumber` are ignored.                                                                                |
| `IsInCall`               | client | `IsInCall`                                                   |                                                                                                                                                                                                                       |
| `AddContact`             | client | none -- logs once                                            | Server-side only in micaOS: `AddContact(citizenid, contact)`.                                                                                                                                                         |
| `HasPhoneItem`           | client | none -- logs once                                            | Server-side only in micaOS: `HasPhoneItem(source)`. The client `IsPhoneEnabled` is also false while the phone is confiscated.                                                                                         |
| `GetBattery`             | client | none -- logs once                                            | Server-side only in micaOS: `GetBatteryLevel(source)`.                                                                                                                                                                |
| `CloseApp`               | client | none -- logs once                                            | No equivalent.                                                                                                                                                                                                        |

<!-- bridge:lb-phone:end -->

#### NPWD

<!-- bridge:npwd:start -->

| NPWD export                | Side   | micaOS                                                     | Notes                                                                                                                                                              |
| -------------------------- | ------ | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `getPlayerData`            | server | `GetCitizenIdFromSource`, `GetCitizenId`, `GetPhoneNumber` | `identifier` is the citizenid. `firstName`, `lastName` and `name` are nil: micaOS exports no character names.                                                      |
| `emitMessage`              | server | `GetCitizenId`, `SendMessage`                              | `senderNumber` must be a line, not a number a character holds -- micaOS refuses to speak for a player. `embed` is dropped.                                         |
| `isPlayerBusy`             | server | `IsInCall`                                                 |                                                                                                                                                                    |
| `isPhoneNumberBusy`        | server | `GetSourceFromNumber`, `IsInCall`                          | false when nobody connected holds the number.                                                                                                                      |
| `onCall`                   | server | none -- logs once                                          | No drop-in equivalent: micaOS's `RegisterNumber(number, { onCall })` answers `{ action = 'accept' \| 'reject' \| 'forward' }` rather than NPWD's middleware `ctx`. |
| `onMessage`                | server | none -- logs once                                          | No equivalent: a text to a registered line is not delivered to a script.                                                                                           |
| `generatePhoneNumber`      | server | none -- logs once                                          | No equivalent: numbers come from the framework.                                                                                                                    |
| `newPlayer`                | server | none -- logs once                                          | No equivalent: micaOS loads players from the framework.                                                                                                            |
| `unloadPlayer`             | server | none -- logs once                                          | No equivalent: micaOS loads players from the framework.                                                                                                            |
| `openApp`                  | client | `OpenApp`                                                  | NPWD's app id is lowercased (`CONTACTS` becomes `contacts`).                                                                                                       |
| `setPhoneVisible`          | client | `OpenPhone`, `ClosePhone`                                  | Refused while the phone is disabled, as in NPWD.                                                                                                                   |
| `isPhoneVisible`           | client | `IsPhoneOpen`                                              |                                                                                                                                                                    |
| `setPhoneDisabled`         | client | `SetPhoneEnabled`                                          |                                                                                                                                                                    |
| `isPhoneDisabled`          | client | `IsPhoneEnabled`                                           |                                                                                                                                                                    |
| `getPhoneNumber`           | client | `GetPhoneNumber`                                           |                                                                                                                                                                    |
| `createNotification`       | client | `Notify`                                                   | A toast: `secondaryTitle` is the title. `path`, `duration` and `keepOpen` are dropped.                                                                             |
| `createSystemNotification` | client | `Notify`                                                   | A toast with no controls: `onConfirm` and `onCancel` are never called, so do not gate anything on them.                                                            |
| `startPhoneCall`           | client | `server:CreateCall`                                        | Places the call through this bridge's server half, at most one every two seconds.                                                                                  |
| `isInCall`                 | client | `IsInCall`                                                 |                                                                                                                                                                    |
| `endCall`                  | client | none -- logs once                                          | No equivalent: a call ends from the phone.                                                                                                                         |
| `fillNewContact`           | client | none -- logs once                                          | No equivalent. The server's `AddContact(citizenid, contact)` saves one outright.                                                                                   |
| `fillNewNote`              | client | none -- logs once                                          | No equivalent.                                                                                                                                                     |
| `sendUIMessage`            | client | none -- logs once                                          | No equivalent: a micaOS add-on talks to its own iframe through the SDK.                                                                                            |

<!-- bridge:npwd:end -->

## Configuration

Everything a server owner can tune is a convar, set in `server.cfg` above
`ensure mica`. Most are read on the server, so plain `set` is enough. **Five are
worth `setr`**, because a client reads them and a plain `set` never leaves the
server — though for one of them, `mica_disabled_apps`, only the client's own
`OpenApp` export depends on it; see below:

- **`mica_music_range`** — both halves of proximity music read it: the server to
  decide who is on a listener's roster, the client to decide what that roster
  sounds like. A plain `set` leaves every client on the default while the server
  fans out at your value.
- **`mica_camera_quality`** — the photo is encoded in the phone's own UI, which
  cannot read a convar at all, so the client reads it and hands it over. A plain
  `set` leaves every photo at the default.
- **`mica_addon_hosts`** and **`mica_addon_catalog`** — the server fetches the
  catalog, but the phone checks every bundle it downloads against the allowlist
  the client hands it, and the client resolves both convars to build that list.
  A plain `set` leaves every phone on the default: your own catalog lists, and
  every install from it is refused, because only `mica.gg` is allowed.
- **`mica_disabled_apps`** — the client's own `OpenApp` export checks the convar
  locally, ahead of the round trip that would otherwise refuse it. With a plain
  `set` it cannot read the list, so it answers `ok()` for an app the shell still
  refuses once its NUI message arrives — the phone lands on its home screen, not
  the app, exactly as it would for any other disabled id. `setr` only changes
  what the export itself reports.

The values below are the defaults as written in the code, so a server that sets
none of them behaves exactly as shown and this block is only worth pasting if
you intend to change something.

```cfg
set mica_standalone ""
set mica_auto_schema 1
set mica_phone_item ""
set mica_tablet "true"
set mica_tablet_item ""
set mica_battery_item "battery_bank"
set mica_battery_item_charge 100
set mica_admin_aces "mica.admin,command"
set mica_rate_limit 60
set mica_lockscreen_scrypt_cost 16384
set mica_lockscreen_max_attempts 5
set mica_source_url "https://github.com/quissicutdeus/mica"
set mica_locale "en"
set mica_theme_seed ""
set mica_wallpapers "branding/wallpapers"
set mica_brand_logo ""
set mica_default_frame "classic"
set mica_bank_transfer_max 50000
set mica_hodlr_trade_max 50000
set mica_hodlr_spread_pct 2
set mica_hodlr_jump_pct 2
set mica_hodlr_sale_jump_min 25000
set mica_casino_bet_min 10
set mica_casino_bet_max 5000
set mica_casino_crash_edge_pct 3
set mica_emergency_number "911"
set mica_max_accounts_per_app 3
set mica_bluetooth_range 15
set mica_bluetooth_max_nearby 5
setr mica_music_range 30
set mica_music_max_nearby 8
set mica_speaker_range 4
set mica_speaker_volume 30
setr mica_camera_quality 95
set mica_blabber_edit_window 900
set mica_glimpse_edit_window 900
set mica_notification_retention 30
set mica_restore_window_days 30
set mica_media_quota_mb 64
set mica_media_retention 365
set mica_media_upload_url ""
set mica_media_upload_header ""
set mica_media_upload_field "file"
set mica_media_upload_response_path "url"
set mica_media_image_host ""
set mica_media_delete_url ""
set mica_message_retention 180
set mica_dm_retention 90
set mica_darkchat_retention 24
set mica_content_key_file ""
set mica_orphan_owner_table ""
setr mica_addon_hosts ""
# unset: the public catalog for this phone's SDK; "off" disables remote add-ons
# setr mica_addon_catalog "off"
set mica_discord_webhook ""
set mica_discord_webhook_payment_min 10000
set mica_discord_webhook_content ""
setr mica_disabled_apps ""
set mica_default_dock ""
set mica_default_contacts ""
set mica_job_lines ""
set mica_map_image ""
set mica_map_bounds ""
set mica_location_interval 5
```

| Convar                             | Type                                                    | Default                             | Controls                                                                                                                              |
| ---------------------------------- | ------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `mica_standalone`                  | boolean                                                 | empty (off)                         | Run with no framework resource at all                                                                                                 |
| `mica_integration`                 | `1` or unset                                            | unset                               | Test servers only: opens the in-server suite's local door to service handlers. Never set it on a live server                          |
| `mica_auto_schema`                 | boolean                                                 | `1` (on)                            | Create micaOS's schema on first start when the database holds none of its tables                                                      |
| `mica_phone_item`                  | item name                                               | empty (off)                         | Gate the phone on holding this inventory item                                                                                         |
| `mica_tablet`                      | boolean                                                 | `true` (on)                         | Turn the tablet on; the phone is always on. A tablet has its own identity and no phone number (MICA-264)                              |
| `mica_tablet_item`                 | item name                                               | empty (off)                         | Gate the tablet on holding this inventory item; independent of `mica_phone_item`                                                      |
| `mica_battery_item`                | item name                                               | `battery_bank`                      | Item that recharges the phone; empty turns it off                                                                                     |
| `mica_battery_item_charge`         | integer, 1-100                                          | `100`                               | Percent one use of that item adds                                                                                                     |
| `mica_admin_aces`                  | comma-separated aces                                    | `mica.admin,command`                | Who counts as a micaOS admin                                                                                                          |
| `mica_rate_limit`                  | integer                                                 | `60`                                | Requests per player, per action, per minute                                                                                           |
| `mica_lockscreen_scrypt_cost`      | power of two                                            | `16384`                             | Lock screen passcode hashing cost — lower on weak hardware                                                                            |
| `mica_lockscreen_max_attempts`     | integer                                                 | `5`                                 | Wrong passcodes before a one-minute lockout                                                                                           |
| `mica_source_url`                  | https:// URL                                            | this repository                     | Where Settings > About > License says your source lives                                                                               |
| `mica_locale`                      | BCP 47 language tag                                     | unset                               | The phone's default language; players can override it. Must be a language in `locales/` — see [Adding a language](#adding-a-language) |
| `mica_theme_seed`                  | `#rrggbb` colour                                        | empty (built-in theme)              | Colour a new phone's theme is generated from; a player's own choice wins                                                              |
| `mica_wallpapers`                  | folder under `branding/`                                | `branding/wallpapers`               | Wallpapers offered in Settings > Display: the folder's png/jpg/jpeg/webp files, up to 50                                              |
| `mica_brand_logo`                  | file under `branding/` (.png, .jpg, .jpeg, .webp, .svg) | empty (micaOS mark)                 | Logo on the boot and power-off screens                                                                                                |
| `mica_default_frame`               | `classic`, `notch` or `punch`                           | `classic`                           | Phone frame a player starts with until they choose one                                                                                |
| `mica_bank_transfer_max`           | integer                                                 | `50000`                             | Ceiling on one player-to-player send                                                                                                  |
| `mica_invoice_expiry_days`         | integer                                                 | `7`                                 | Days an unpaid invoice stays payable before it lapses                                                                                 |
| `mica_hodlr_trade_max`             | integer                                                 | `50000`                             | Ceiling on what one Hodlr buy or sell is worth                                                                                        |
| `mica_hodlr_spread_pct`            | number, percent                                         | `2`                                 | Gap between Hodlr's buy and sell quotes, around mid                                                                                   |
| `mica_hodlr_jump_pct`              | number, percent                                         | `2`                                 | Largest one-off mCoin jump; the effective size is the smaller of this and the spread, and `0` turns jumps off                         |
| `mica_hodlr_sale_jump_min`         | integer                                                 | `25000`                             | Price a paid Marketplace sale must reach to move mCoin; only a listing up at least 30 minutes counts                                  |
| `mica_casino_bet_min`              | integer                                                 | `10`                                | Smallest single roulette bet or Crash stake                                                                                           |
| `mica_casino_bet_max`              | integer                                                 | `5000`                              | Most one roulette spin (all bets together) or one Crash stake may be worth                                                            |
| `mica_casino_crash_edge_pct`       | number, percent, 0–20                                   | `3`                                 | The house edge on Crash; roulette's is the single zero and has no setting                                                             |
| `mica_emergency_number`            | phone number                                            | `911`                               | Always connects, regardless of any block                                                                                              |
| `mica_max_accounts_per_app`        | integer                                                 | `3`                                 | Identities one player may hold in one social app                                                                                      |
| `mica_bluetooth_range`             | integer, meters                                         | `15`                                | How far a proximity share reaches                                                                                                     |
| `mica_bluetooth_max_nearby`        | integer                                                 | `5`                                 | How many phones one proximity share reaches                                                                                           |
| `mica_music_range`                 | integer, meters                                         | `30`                                | How far music from a phone is heard (needs `setr`)                                                                                    |
| `mica_music_max_nearby`            | integer                                                 | `8`                                 | Broadcasters one listener is told about at once                                                                                       |
| `mica_speaker_range`               | integer, meters, at most 10                             | `4`                                 | How far a call on speaker is heard; `0` hides the Speaker control                                                                     |
| `mica_speaker_volume`              | integer, 1-100                                          | `30`                                | pma-voice call volume a bystander hears a speakerphone call at                                                                        |
| `mica_blabber_edit_window`         | integer, seconds                                        | `900`                               | How long a Blab stays editable by its author                                                                                          |
| `mica_glimpse_edit_window`         | integer, seconds                                        | `900`                               | How long a Glimpse caption stays editable by its author                                                                               |
| `mica_notification_retention`      | integer, days                                           | `30`                                | How long notification rows are kept                                                                                                   |
| `mica_restore_window_days`         | integer, days                                           | `30`                                | How long a deleted Contact/Note/Media stays restorable                                                                                |
| `mica_camera_quality`              | integer, 1-100                                          | `95`                                | Encode quality of a stored photo (needs `setr`)                                                                                       |
| `mica_media_quota_mb`              | integer, MiB                                            | `64`                                | Storage one player's photo library may occupy                                                                                         |
| `mica_media_retention`             | integer, days, or `off`                                 | `365`                               | How long stored media is kept; a photo still attached to a message, blab or listing is never removed                                  |
| `mica_media_upload_url`            | https URL                                               | empty (off)                         | Image host photos are posted to instead of stored in the database                                                                     |
| `mica_media_upload_header`         | `Name: value`                                           | empty (none)                        | One header sent with every upload and delete, usually the API key (`set`, never `setr`)                                               |
| `mica_media_upload_field`          | form field name                                         | `file`                              | Multipart field the photo is posted in                                                                                                |
| `mica_media_upload_response_path`  | dot path                                                | `url`                               | Where the photo's URL is in the host's JSON reply, e.g. `data.link`                                                                   |
| `mica_media_image_host`            | host name                                               | the upload URL's host               | The only host a returned photo URL may be on                                                                                          |
| `mica_media_delete_url`            | https URL with `{url}` or `{name}`                      | empty (off)                         | Retired (MICA-428): ignored, with a one-time warning at start; nothing is deleted from the host                                       |
| `mica_message_retention`           | integer, days, or `off`                                 | `180`                               | How long text messages are kept                                                                                                       |
| `mica_dm_retention`                | integer, days, or `off`                                 | `90`                                | How long direct messages are kept, in every social app that has them                                                                  |
| `mica_darkchat_retention`          | integer, hours, at least 1                              | `24`                                | How long a Dark Chat message is kept; there is no off switch                                                                          |
| `mica_content_key_file`            | absolute file path                                      | empty (off)                         | Key file that seals message, DM and mail bodies at rest (`set`, never `setr`); see below                                              |
| `mica_orphan_owner_table`          | `table.column`                                          | empty (off)                         | Overrides which table the orphan sweep checks against                                                                                 |
| `mica_addon_hosts`                 | hostname list                                           | `mica.gg` when the catalog is unset | Hosts a Store add-on may be fetched from; the catalog's host is always among them                                                     |
| `mica_addon_catalog`               | https URL, or `off`                                     | the public catalog                  | The add-on catalog the Store lists; the server fetches it, never a phone                                                              |
| `mica_discord_webhook`             | https URL                                               | empty (off)                         | Discord webhook that receives moderation events                                                                                       |
| `mica_discord_webhook_payment_min` | integer                                                 | `10000`                             | Smallest payment the webhook is told about                                                                                            |
| `mica_discord_webhook_content`     | boolean                                                 | empty (off)                         | Let moderation reasons, report notes and raw citizenids reach Discord                                                                 |
| `mica_disabled_apps`               | comma-separated app ids                                 | empty (off)                         | Hide apps everywhere in the UI; blocks a handful server-side too                                                                      |
| `mica_default_dock`                | comma-separated app ids, positional                     | empty (built-in dock)               | Dock a phone starts with, until its player rearranges it                                                                              |
| `mica_default_contacts`            | JSON array, or a path to one                            | empty (off)                         | Contacts seeded once into every new phone                                                                                             |
| `mica_job_lines`                   | JSON array, or a path to one                            | empty (off)                         | Phone numbers micaOS answers for a job: a call rings everyone on duty                                                                 |
| `mica_map_image`                   | https URL, or a file under `branding/`                  | empty (grid)                        | Picture the Places map draws; micaOS ships none                                                                                       |
| `mica_map_bounds`                  | `minX,minY,maxX,maxY`, world units                      | the 8192px atlas                    | Which part of the world that picture covers                                                                                           |
| `mica_location_interval`           | integer, seconds, 2-60                                  | `5`                                 | How often a live location share is sampled                                                                                            |

Most are read on every use rather than cached, so changing one with `set` from
the live console takes effect on the next request and needs no restart.
`mica_blabber_edit_window`, `mica_glimpse_edit_window` and
`mica_notification_retention` are read once at resource start, so a change to
any of them needs a restart, for the reasons given under them below. The three
content-retention convars (`mica_media_retention`, `mica_message_retention`,
`mica_dm_retention`) are read whenever a prune runs, which is at resource start,
every six hours and on `micamedia prune`, and `mica_orphan_owner_table` whenever
the orphan sweep runs, at resource start and on `micamedia prune`, so a change
to any of them takes effect on the next run rather than needing a restart.
`mica_camera_quality` is read on every use as well, but the phone only asks for
it when the Camera app comes to the foreground, so a change reaches a player the
next time they open the camera rather than the next time they take a photo.
`mica_addon_hosts` and `mica_addon_catalog` are the same shape for the
allowlist: read whenever asked for, and asked for once, when a player's phone UI
loads — so a change reaches them when they next reconnect. The catalog the
server fetches is cached for ten minutes (sixty seconds after a failed fetch),
so a new catalog URL, or a new entry in the one you have, shows in the Store
within that window. `mica_disabled_apps` and `mica_default_dock` are the same
shape again: both are answered once, together, by `shell:ownerConfig` when a
phone loads, so a change to either reaches a player on their next reconnect too.
`mica_default_contacts` is read only when seeding a brand-new phone, so a change
to it affects phones created after the change, never one already seeded — but
that is only true of the convar's own value. When it points at a file, the
resolved contacts are memoized against that value (`contactsMemo` in
`server/lib/ownerConfig.ts`), so editing the file's contents without changing
the convar is invisible until the resource restarts.

- **`mica_auto_schema`** — whether micaOS creates its own schema on first start
  (MICA-306). On by default. It acts only when the database holds **no** micaOS
  table at all, and never touches a database that has any. Set it to `0` to
  import `mica.sql` or `mica.esx.sql` by hand instead, typically when the
  database user may not create tables; a fresh database then logs which file to
  import, and micaOS's start-up jobs do not run until it is imported and micaOS
  restarted. `1`, `true`, `yes`, `on` and blank mean on; `0`, `false`, `no` and
  `off` mean off; anything else is read as off, with a warning, since a typo
  should not create tables. Read once, at start.
- **`mica_standalone`** — run micaOS with no framework resource at all. Off by
  default, and the only convar here that changes where micaOS's _identity_ comes
  from, which is why it is opt-in rather than inferred. micaOS cannot tell "this
  server has no framework" apart from "the framework has not started yet": FiveM
  starts resources in `server.cfg` order, `ensure mica` above `ensure qbx_core`
  is a legal config, and a resource that is not yet running answers an export
  probe exactly the way one that does not exist does. Guessing standalone on a
  qb server would key that server's rows on license identifiers instead of
  citizenids — a silent identity switch on a live database — so micaOS waits to
  be told instead. Setting it while a qb or ESX core is present is a
  misconfiguration rather than an override: the real framework wins and micaOS
  says so once in the console, rather than quietly picking one. A value that is
  neither on nor off (`1`/`true`/`yes`/`on` against
  empty/`0`/`false`/`no`/`off`) is read as off and reported once, because
  `set mica_standalone yes-please` is an operator who meant to enable this and
  has not.
- **`mica_integration`** — for the throwaway servers the in-server test suite
  starts, and for nothing else. Set to `1` at resource start, it opens three
  local events that let the suite seed a synthetic player with a ledger bank,
  run a service action for it through the same dispatch a real request takes,
  and read every event the server sent to it. They are plain `on()` handlers,
  not net events, so a client cannot trigger them; the convar is read once at
  start, so a `set` on a running server opens nothing; and the synthetic players
  live only on sources no connected player can have — a seeded player can be
  flagged admin, and that flag is read for those sources alone, never for a
  connected one. Leave it unset on any server players join; `docs/security.md`
  has the model.
- **`mica_admin_aces`** — which ace objects grant micaOS admin: the phone's
  Developer Tools, and the `mica*` console commands. The default recognises two,
  and the second is the interesting one. `command` is the near-universal proxy
  for "runs this server" (`add_ace group.admin command allow`), so an owner who
  is already a full admin is not asked to grant themselves a second,
  phone-specific ace before the phone will believe them — but that convenience
  is not free. micaOS admin includes the pending report queue, which has no
  console equivalent, and its previews include excerpts of private messages and
  DMs (`mica_messages` and `mica_blabber_dms` are both reportable, alongside
  listings, accounts, Blabs and photos), plus moderate/un-moderate across those
  six tables and `micaseed`/`micacharge`. A server that grants `command` to a
  staff or moderator group so they can run `/kick`/`/ban` is granting all of
  that too, whether or not anyone meant to. `mica.admin` stays for the case the
  dedicated ace actually exists for: giving phone admin to somebody who is not a
  server admin. A staff-tier server that wants `/kick`/`/ban` without the report
  queue and the rest should set `mica_admin_aces "mica.admin"`, which drops
  `command` from the recognised set — or, to hand the phone to that staff group
  deliberately instead of excluding them,
  `set mica_admin_aces "mica.admin,mygroup.staff"`. Either way, note that the
  value **replaces** the list rather than adding to it, so dropping `command`
  revokes anyone whose only qualification was that ace, quite possibly including
  you. An empty or whitespace-only value falls back to the default rather than
  silently locking everyone out. The server console is trusted whatever this
  says, and `micaschema apply` takes the console and nobody else no matter how
  this is set.
- **`mica_rate_limit`** — how many requests one player may make of one action
  within a fixed 60-second window, enforced at the net-event boundary so custom
  actions are covered and not just generic CRUD. Over the limit the request is
  answered with "Too many … requests. Slow down and try again." rather than
  dropped, so an honest client sees a reason instead of hanging. The window
  length itself is not configurable. Sixty is measured against real bursts: the
  heaviest legitimate pattern is a player clicking through conversations or
  paging a feed, both a handful per minute, and the counter is keyed per action,
  so opening the phone — several services preloading at once — spends one
  request each rather than eight against one bucket. Raise it if players on a
  busy server hit that message during ordinary use; lower it if you are being
  spammed by a modified client. A non-numeric or non-positive value falls back
  to 60.
- **`mica_bank_transfer_max`** — the ceiling on a single player-to-player send
  from the Bank app; a larger amount is refused before any money moves. Per
  transfer, not per day: there is no cumulative cap, so this bounds what one
  request can do rather than what a session can. Set it against your economy's
  scale — it is the main brake on a compromised client emptying an account in
  one action. A non-numeric or non-positive value falls back to 50000.
- **`mica_hodlr_trade_max`** — the same ceiling for one Hodlr buy or sell,
  measured in money rather than in coins: a coin cap would mean something very
  different at 50 a coin than at 5000. A larger trade is refused before any
  money or any coin moves. It exists for the same reason the bank one does — a
  modified client can emit `mica:server:hodlr:buy` with any quantity, and
  without this the effective ceiling was the player's whole bank balance on a
  buy and their whole holding on a sell, so one request moved an entire
  position. Per trade, not per session: the rate limit bounds how many requests
  a player makes, this bounds what one of them can be worth. A non-numeric or
  non-positive value falls back to 50000.
- **`mica_hodlr_spread_pct`** — the gap between what a buy costs and what a sell
  nets, in percent of the mid/reference price the chart plots: a buy settles
  slightly above mid, a sell slightly below, each rounded against the trader (up
  for a buy, down for a sell) rather than to nearest, so a fractional cent is
  never handed back for free. This is the real brake on rapid buy-then-sell
  round-tripping — it costs the spread every time, by construction — rather than
  a cooldown or a position limit, neither of which this release adds. `0` is
  accepted and means exactly what it says: no spread, Hodlr trades at a single
  flat price the way it always has. Only a negative or non-numeric value falls
  back to the default of `2`. A spread of `0` also turns off price jumps
  (below), since nothing would then stop a jump being a free bet.
- **`mica_hodlr_jump_pct`** and **`mica_hodlr_sale_jump_min`** — one-off price
  jumps (MICA-148). A paid Marketplace sale (MICA-521) of a listing priced at
  least `mica_hodlr_sale_jump_min` that stayed up at least 30 minutes, or a
  resource calling `TriggerHodlrJump`, moves mCoin by one jump. A jump is never
  larger than the smaller of `mica_hodlr_jump_pct` and the spread, so trading
  around one never pays; it is recorded in the price history like any tick, held
  to the 50–5000 band, and pulled back toward 500 by the walk afterwards. One
  jump per 10 minutes, from any trigger. A sale is a real purchase that moved
  bank money, but a player can still buy from their own second character, which
  is why the size is capped rather than trusted. Keep this below
  `mica_bank_transfer_max`, or no sale can reach it. `0` turns jumps off.
- **`mica_casino_bet_min`** and **`mica_casino_bet_max`** — the floor on one
  roulette bet or Crash stake, and the ceiling on what one spin (every bet on
  the board together) or one Crash stake may be worth. The ceiling is the
  Casino's version of `mica_hodlr_trade_max`: a modified client can emit
  `mica:server:casino:crashStart` with any stake, and this bounds what one
  request can lose — or, at Crash's 1000× cap, win. Per round, not per session;
  the rate limit bounds how many rounds a player starts. A non-numeric or
  non-positive value falls back to the default.
- **`mica_casino_crash_edge_pct`** — the house edge on Crash, in percent. The
  crash point is drawn so that the chance of reaching any multiplier `x` is
  `(1 − edge) / x`, and a round busts at 1.00 with probability `edge`, which is
  the ordinary public crash-game formula; `docs/decisions.md` has why that is
  written down. Roulette has no edge setting: its single zero is the edge, as on
  any European wheel. Clamped to 0–20; a non-numeric value falls back to 3.
- **`mica_emergency_number`** — the one number a block can never reach.
  `Phone.ts` skips the blocklist check entirely for a call dialing this number,
  so a player who has blocked someone (or been blocked) can still place, and
  still receive, an emergency call. It does not by itself make the number
  reachable — that still needs a player or NPC session registered under this
  phone number through your framework, the same as any other contact, which a
  dispatch resource sets up on its own. `GetEmergencyNumber` is the matching
  export, so that resource's own setup code can read the configured value
  instead of hardcoding `911` and drifting from a server that changed it. An
  empty value falls back to `911`.
- **`mica_max_accounts_per_app`** — how many identities one player may hold in
  one social app; Blabber's `@handle`s are the only current consumer. Capped
  because the handle namespace is public and finite: with no limit, one player
  can claim every good name in an afternoon. Three is a main and a couple of
  alts. The number is also reported to the app so the Claim button matches what
  the server will accept, which means the UI follows the convar without a client
  change. Lowering it takes nothing away — accounts already claimed keep
  working; their holder simply cannot create another until they are back under
  the cap. A non-numeric or non-positive value falls back to 3.
- **`mica_bluetooth_range`** — how far a Bluetooth proximity share reaches, in
  meters, measured server-side from live in-game position; the client never
  sends a distance and never receives a player list. Fifteen keeps it a "hand it
  to the person next to you" gesture, which is what the feature is for. A large
  value quietly turns every share into a broadcast across half the map and
  undoes the point of the discoverability toggle in Settings > Network. This is
  the one value micaOS does not sanity-check before using: it is passed through
  as given, so `0` disables proximity sharing outright — nobody is ever in range
  — rather than falling back to 15.
- **`mica_bluetooth_max_nearby`** — how many phones one proximity share reaches,
  nearest first. Range was never a bound on _how many_: fifteen meters is a
  doorway on a quiet street and a full nightclub on a busy one, and each
  recipient of a photo drop is written their own full copy of it — so without
  this one tap in a crowd is a row per bystander, which is a griefing surface
  rather than a feature. Five is the gesture the feature is for, handing
  something to the people around you; raise it if your server's idea of "nearby"
  is a whole club. Anyone past the cap is simply not reached and is told
  nothing, and because the sender's Share button reports how many phones took
  it, they can see it happen. Raising it past 16 gets 16 — the ceiling is in the
  code — and a non-numeric or non-positive value falls back to 5 rather than
  disabling proximity sharing, which is `mica_bluetooth_range 0`'s job.
- **`mica_music_range`** — how far a phone playing music out loud is heard, in
  meters. **Set this one with `setr`.** The server uses it to decide who is told
  about a broadcast at all, and the client uses it to attenuate what it was told
  about; a plain `set` leaves the client on 30 while the server fans out at your
  value, so a broadcaster who should be fading in at the edge instead cuts in at
  full volume the moment they are on the roster. Fan out at least as far as the
  client attenuates — entries a client scores at zero are harmless, entries it
  never hears about are silence. A non-numeric value falls back to 30.
- **`mica_music_max_nearby`** — how many broadcasters one listener is told about
  at once, nearest first. This is a bound on the _roster_, not on what plays:
  the phone picks the nearest few of them to actually sound, because only the
  client knows the distances that ranking depends on. It exists because every
  broadcast a client accepts is another live YouTube player decoding video
  behind a running game, and a busy street corner is otherwise however many
  people are standing in it. Raising it past 16 gets 16 — the ceiling is in the
  code — and a non-numeric or non-positive value falls back to 8.
- **`mica_speaker_range`** — how far from a phone on speaker other players are
  put into the call, in meters. They hear the far side and the far side hears
  them, through pma-voice's call channel rather than from the phone's position —
  [`docs/testing-voip.md`](docs/testing-voip.md#speakerphone-what-pma-voice-allows)
  says why that is the only mechanism available. The Speaker control appears
  only when pma-voice is started with `voice_enableCalls` on and this is above
  `0`; `0` turns speakerphone off rather than leaving a button that does
  nothing. Raising it past 10 gets 10 — the ceiling is in the code. At most six
  bystanders are added per phone, nearest first, and nobody dead or already on a
  call of their own.
- **`mica_speaker_volume`** — the pma-voice call volume (its own 0-100 scale,
  where its default call volume is 60) a bystander hears a speakerphone call at.
  Their own call volume is saved and put back when they walk away or the call
  ends.
- **`mica_glimpse_edit_window`** — the same rule for a Glimpse post's caption,
  with its own number, and likewise read once at resource start.
- **`mica_blabber_edit_window`** — how long after posting a Blab its author may
  still fix a typo; after it the post freezes and only deleting is left, since
  withdrawing your own words stays possible forever. One number does both jobs:
  it becomes the recency predicate on the server's `UPDATE`, which is what
  actually refuses a late edit, and the same value is reported to the app so the
  Edit button disappears at the moment the save would start failing rather than
  before or after it. **This one needs a restart.** Blabber's service
  declaration resolves the window when the resource starts, so `set` from a live
  console changes nothing until `ensure mica` runs again. A non-numeric or
  non-positive value falls back to 900 rather than removing the window — a typo
  here should not make every Blab editable forever.
- **`mica_notification_retention`** — how many days of notification history to
  show. At resource start micaOS hides every live row in `mica_notifications`
  older than this, read or unread: it moves to `expired` and is kept (MICA-428),
  and nothing else ever prunes them: there is no timer, so a server that never
  restarts never prunes, and one that restarts often prunes at each start. That
  is also why this is the one convar here whose change needs a restart — it is
  read once, at the moment the prune runs. Raise it if you want players to keep
  more history; lower it if the table grows faster than you care to carry. A
  non-positive value falls back to 30.
- **`mica_restore_window_days`** — how many days after deleting a contact, note
  or photo a player may still undo it through that app's `restore` action.
  Shared across all three rather than one convar each: a "recently deleted"
  window is the same kind of thing everywhere in the phone, and a server owner
  tuning it almost certainly wants one answer, not three that can drift apart.
  Read per call, not cached, so `set` from the console takes effect on the next
  restore attempt with no restart. Past the window the row is not gone — nothing
  in micaOS ever deletes a contact, note or photo, and since MICA-428 nothing
  deletes any row — it is only no longer reachable through `restore`. A
  non-positive value falls back to 30.

- **`mica_camera_quality`** — how hard the phone squeezes a photo before it is
  stored, 1 to 100. Every capture is a single lossy encode (WebP where the
  browser has it, JPEG where it does not), and the result lives in a database
  column, so this is the knob that decides how fast your `mica_media` table
  grows. 95 is the default and is close to visually lossless. 90 is worth
  considering: measured through libwebp on a detail-dense plate it is roughly a
  third fewer bytes for about a decibel, which is not a difference a player
  finds on a phone screen. Below about 80 the dark sky gradients this game is
  full of start to band, which is the first thing anyone notices. Needs `setr`,
  and applies from the next time a player opens the Camera app. A value the
  server cannot parse reads as 0, which would be unusable, so 0 and anything
  negative fall back to 95; anything above 100 is clamped to 100.
- **`mica_media_quota_mb`** — the most storage one player's photo library may
  occupy, in mebibytes. Photos are base64 in a database column, so a gallery
  nobody bounds is a table that only ever grows; this is the bound, and it is
  the everyday one. It counts the rows a player can actually see — a photo they
  delete frees their allowance immediately — and it is measured the same way
  `micamedia` reports sizes, by the photo's plaintext size even when it is
  sealed, so the number a player is held to and the number you read in the
  console are the same number. With an external image host
  (`mica_media_upload_url`), a hosted photo counts at the size it was uploaded
  at, or 320KiB for one hosted before that size was recorded, so a host does not
  turn the quota off (MICA-293). 64MiB is roughly 150 to 200 captures at the
  default quality, which is a library a player has to work at to fill; a hundred
  players at the ceiling is 6.4GB. It works with the 4MB per-photo cap rather
  than replacing it: that bounds one write, this bounds the sum. The check runs
  before the write, so a player just under the line can still add one more photo
  — the true worst case is your value plus one capped photo. A proximity share
  checks each recipient too, and quietly skips anyone with no room, since a
  bystander should not be pushed over their ceiling by somebody else's gesture.
  **A value micaOS cannot parse turns the quota off rather than refusing every
  photo on the server**, which is the safer direction for something in the write
  path; the resolved value is printed at resource start so "off" is something
  you read rather than discover. Set it to 0 for no ceiling.
- **Content retention: `mica_message_retention` (180 days), `mica_dm_retention`
  (90) and `mica_media_retention` (365) (MICA-167).** Text messages, direct
  messages in any social app, and stored media older than the window are hidden
  after it, not deleted (MICA-428): the row moves from `active` to `expired` and
  stays in the database, for staff, and the photo's bytes stay with it. A player
  sees none of it, and an expired row is never restorable. `0` or `off` keeps
  showing that content forever; a value micaOS cannot read falls back to the
  default with a warning. The prune runs at resource start and every six hours,
  500 rows at a time and at most 100,000 rows per table per run, and
  `micamedia prune` runs it on demand. What is never hidden: anything under an
  open report -- the reported message's whole conversation, the reported DM's
  whole thread, and every DM of a reported account -- until the report is
  resolved; anything staff have taken down, for as long as it stays taken down
  (the row is the evidence, and a reopen puts it back); and any photo still
  attached to a message, blab or listing that is still shown. Only `active` rows
  expire: one a player deleted stays `deleted`. A conversation itself is never
  touched, only its old messages. **Nothing is hidden on the first start with a
  window on.** The console says how many rows would be hidden and at what time,
  24 hours later, and names the convar that stops it; setting it to `0` before
  then keeps everything showing. Shortening a window later gets its own 24-hour
  notice, and so does turning retention off and back on. A table is not pruned
  at all until `micaschema apply` has added its `created_at` index, and the
  console says so. The notices are recorded as `retention:<table>:<days>d` rows
  in `mica_schema_migrations`; turning retention off records a `retention-off:`
  marker that voids them, and turning it back on starts a fresh notice. Run
  `micamedia` first to see how large the media table is, and `micastorage` for
  every table's size and rows by status. **This frees no disk**: a hidden row is
  still stored.
- **`mica_darkchat_retention` — Dark Chat's window, in hours (24) (MICA-254).**
  A Dark Chat message older than the window is never shown and is moved to
  `expired`, kept but hidden, by a sweep every 15 minutes, 500 rows at a time.
  Unlike the content-retention convars above, it has no `0` or `off` and no
  first-start notice: a value that is not a whole number of hours of at least
  one warns and uses 24. A message under an open report is kept until the report
  is resolved, and one staff have taken down is kept while it stays taken down.
  A line a reopen restores is still subject to the window. Neither reaches the
  player data export once it is past the window. Read on every use, so a change
  takes effect without a restart.
- **`mica_content_key_file` — conversations and a phone's own content encrypted
  at rest (MICA-165, MICA-431).** The path of a key file, never a key:
  `server.cfg` is the file that travels with a database dump. **The file has to
  sit inside a resource folder** — FXServer lets a resource read nothing outside
  one, with no setting to lift it (MICA-303) — so it goes in a resource of its
  own, `mica-keys`, never inside `mica` (an update replaces that folder). Best
  of all, keep the real file outside `server-data` and put a symlink to it in
  `mica-keys`, so a backup of `server-data` does not carry it.
  `micacrypt keygen` from the console prints the exact steps; it writes nothing
  and never prints a key, because FXServer lets micaOS write nowhere a key
  belongs and the console is logged. On Windows, write the key line with
  PowerShell's cryptographic generator instead of `openssl` (never `Get-Random`,
  which is not one): `$b = [byte[]]::new(32)`, then
  `[Security.Cryptography.RandomNumberGenerator]::Fill($b)`, then
  `"<kid> " + [Convert]::ToBase64String($b)` gives the line to save. Set it with
  `set`, never `setr`. With it set, text messages, Blabber DMs, mail bodies,
  Dark Chat lines, and report snapshots and notes are sealed with AES-256-GCM
  before they reach the database, and so is a phone's own content (MICA-431):
  its notes, contacts, call log, saved places, photos with their thumbnails and
  alt text, and notifications. MICA-432 adds the names and numbers that identify
  who and what: a contact's number and picture, a mail's subject and sender, an
  invoice's memo and sender, a thread's name, a saved place's position, and Dark
  Chat's channel names, join codes, aliases and handles. A phone's content is
  tied to the phone, not the character, so a value copied onto a row of another
  phone does not open. A value that is looked up or kept unique (a contact's
  number, a join code, an alias) has a keyed blind index beside it; the index
  key is derived from the content key and is not the sealing key, so rotating
  the content key means running the backfill to re-index. Run `micaschema apply`
  first (migrations 0013 and 0014 widen and add columns; 0014 copies several
  tables, so allow for the time on a large one), then
  `micacrypt backfill --apply` once to seal what was already there. **This
  defends a leaked dump, not a curious operator** — whoever runs the server has
  the key — and a backup taken before the backfill stays readable.
  [`docs/security.md`](docs/security.md#message-bodies-at-rest) has what stays
  readable and why. Keep the real file out of the database backup and out of git
  (the server warns at start when it sits inside `mica` or inside
  `server-data`), and back it up somewhere else, **as a setup step**: nothing is
  deleted any more, so the rows kept as evidence are sealed under it too, and
  **a lost key is every body and every kept row sealed with it gone**, shown as
  🔒. A database backup without its key file is unreadable. Once anything has
  been sealed, a missing or unreadable key file refuses new messages rather than
  storing them in plaintext. Read once at resource start. Rotating it is in
  [`docs/in-game-commands.md`](docs/in-game-commands.md). A text message or a
  note is at most 12,276 characters, so its sealed form still fits the column; a
  longer note already stored stays plaintext, and `micacrypt status` counts it
  as too long to seal.
- **Image hosting: `mica_media_upload_url` and its five companions (MICA-243).**
  Off by default, and off means photos are base64 in `mica_media` exactly as
  above. Set `mica_media_upload_url` to an https upload endpoint and the server
  posts each new photo there as `multipart/form-data`, in the field
  `mica_media_upload_field` names, reads the URL from the JSON reply at
  `mica_media_upload_response_path` (`url`, or `data.link`, or `files.0.url`),
  and stores that URL instead of the bytes. `mica_media_upload_header` is one
  `Name: value` header sent with it — `Authorization: Bearer <key>`, say. It is
  read only on the server and never sent to a player, **so set it with `set`,
  never `setr`**, which would replicate your key to every client. A returned URL
  is stored only if it is `https://` on exactly `mica_media_image_host` (by
  default the upload URL's own host), on the default port, with no credentials
  or quotes in it, and fits the 512-character column. **A failed upload never
  loses a photo**: refused, timed out, unreadable or a URL that fails that
  check, the photo is stored in the database as if no host were configured, and
  the console says why. Old base64 photos keep working, and the phone draws
  either kind; Store add-ons may load images from the image host and from
  nowhere else new. Thumbnails stay in the database — they are small. When A
  hosted file is never deleted (MICA-428): retention expires the row and a purge
  erases it, and the file stays on the host for as long as the row, which is for
  good. **`mica_media_delete_url` is retired.** It used to be sent a `DELETE`
  for a photo no row named; a server that still sets it now logs one line at
  start saying so, and nothing is sent. Remove files on the host yourself if you
  want them gone. A hosted photo is still a row, so the quota counts only its
  thumbnail.

  **Changing `mica_media_image_host` does not move old photos.** micaOS records
  each host it has uploaded to, and a photo on an earlier one is still drawn and
  still counted against the quota.

  **Run `micaschema apply` on qb if you have not since MICA-300.** Until
  migration 0006 has run, the old `ON DELETE CASCADE` onto `players` removes a
  deleted character's photo rows inside the database, bypassing the erase that
  would have kept them. With an image host set, the console warns about this at
  every start while that constraint exists.

Two things about media storage that are not convars, since this is where you
will be looking if the table is bigger than you expected. **Nothing shrinks it**
(MICA-428): retention expires rows and the purges erase them, and both keep the
row and its bytes. micaOS hides a deleted character's photos in two ways: a
sweep at every resource start erases rows whose owner no longer exists, and a
deletion script of your own can trigger the server event
`mica:server:shell:characterDeleted` with a citizenid to do it immediately,
across every table rather than photos alone.
`mica:server:media:characterDeleted` does the same for photos only. Both are
local events — another server resource can fire them, a game client cannot.
Neither touches a photo a takedown holds.

**The sweep refuses rather than guesses.** It skips, and logs which of these it
hit, whenever it cannot prove what it is about to erase: no framework has
answered yet, the owner table is empty or unreadable, or not one of the
identities sampled out of micaOS's own rows exists in that table. Treating an
owner table it cannot read as "everybody is an orphan" would hide your whole
database, so a refusal always leaves rows live and never erases extra ones. It
also logs a line when it starts and a line when it finishes, including a finish
that erased nothing, so a sweep that ran and found nothing is distinguishable
from one that never reached the database at all.

- **`mica_orphan_owner_table`** — names the table and column the orphan sweep
  should check against, as `table.column`, instead of only ever trusting the
  qb/ESX detection above. For a fork, a custom identity resource, or a framework
  migration in progress, where the detection above cannot know what you renamed
  `players` to. **Empty means "use the detected framework's own owner table"** —
  the behavior above, unchanged — not "skip the sweep". A value is checked
  against `information_schema` before the sweep trusts it at all: naming a table
  or column that does not actually exist in your database refuses the sweep
  outright and says so loudly in the console, the same way an unreadable owner
  table does, rather than silently falling back to the framework's own answer or
  running with an unverified name.

The last two are the Store's. **Left unset, the Store offers the project's
public catalog** (MICA-237): `https://mica.gg/addons/sdk-<n>/catalog.json`,
keyed to the add-on contract this phone speaks, with `mica.gg` allowed as a
bundle host. It lists only add-ons micaOS does not already ship, so it never
replaces a built-in app with a remote copy, and today it is empty. **The server
fetches the catalog and hands it to phones**, caching it for ten minutes, so the
catalog's host sees your server's address and never a player's; a phone fetches
a bundle itself when a player installs it, and again at each boot for add-ons
already installed. **`off` needs `setr` too**: with a plain `set`, the server
stops listing the catalog but every phone keeps `mica.gg` on its allowlist and
keeps loading add-ons already installed from it.
**`setr mica_addon_catalog off`** (or setting it to an empty string) turns
remote add-ons off entirely: no catalog, no hosts, and the Store lists only what
ships with micaOS, as it did before.

- **`mica_addon_hosts`** — the hostnames a Store add-on's bundle, and the
  catalog listing it, may be fetched from. Separated by commas or spaces
  (`setr mica_addon_hosts "store.example.com cdn.example.com"`), and a whole URL
  is accepted and reduced to its hostname, since that is the value you are most
  likely to have in front of you. **Read this before setting it**: a host here
  is one you are allowing to ship JavaScript that runs inside your players'
  phones. micaOS bounds what that code can do — an add-on runs in a sandboxed
  iframe with no access to the shell, it may only reach the exact server actions
  the permissions a player agreed to allow, and its bytes are checked against
  the SHA-256 the catalog published before they run at all — but the host is
  still choosing what code that is, on every fetch, forever. Allowlist a host
  you would give a database password to, and nobody else. With the catalog
  unset, `mica.gg` is added to whatever you list; with your own catalog, the
  list is exactly what you wrote.
- **`mica_addon_catalog`** — the `https://` URL of the JSON listing your Store
  offers, and the update check reads the same one. Its host has to appear in
  `mica_addon_hosts` too: micaOS holds the catalog to the same allowlist as the
  bundles on it, so there is one list to keep right rather than two. Setting
  this and forgetting that is the mistake worth knowing about — the Store then
  lists nothing at all — so the client says so in the console at resource start
  rather than leaving you to find it. Unset means the public catalog, and `off`
  means none; the console says which at resource start. The entry format, the
  hash pinning and what the phone does with a published update are in
  [`docs/addon-catalog.md`](docs/addon-catalog.md).
- **`mica_discord_webhook`** — a Discord webhook URL, and the one way anything
  in the moderation ledger leaves the server. Off by default; empty means
  nothing is posted and nothing is queued. Set, it receives an embed for every
  moderation action (a `resolve`, a `reopen`, an admin deleting a conversation)
  and for every admin _read_ of reported content, so a staff channel sees who
  looked as well as who acted — plus every report a player files and every
  payment at or above the minimum below. Posts are batched (up to ten embeds
  each) and held to Discord's rate limit; a post that fails is logged once and
  dropped, never retried, so a deleted webhook cannot fill your console or your
  queue. Read on every event, so it can be set and cleared live. A real post is
  the only thing that proves the URL is right — the server cannot tell a wrong
  webhook from a quiet one until Discord answers.
- **`mica_discord_webhook_payment_min`** — the smallest payment the webhook
  announces, `10000` by default. Every move through `server/lib/Payments.ts`
  counts — a bank send, an invoice settled, a society paying or being paid — and
  only once the credit has landed; a refunded or stranded transfer is never
  announced. `0` announces everything.
- **`mica_discord_webhook_content`** — off by default, and worth leaving off.
  Unset, an embed carries ids, the action and a timestamp, and nothing a player
  wrote; the Actor, From, To and Reporter fields are a short token for the
  character (`who()`, see [`docs/security.md`](docs/security.md)), the same one
  the server console prints, so a post and a log line can be matched without
  Discord ever holding a licence. A society (`society:police`) is not a person
  and passes as it is. On (`1`, `true`, `on`, `yes`), those fields carry the raw
  citizenid, and the moderation reason, a reporter's note and a payment's reason
  line are added. No message body, photo or attachment reaches Discord under
  either setting.
- **The server console no longer logs a payment that went through** (MICA-433).
  It named both characters, the amount and the player's own note. A transfer
  that fails, is refunded or is stranded is still logged, naming the characters
  by the same `who()` token, never by citizenid.

- **`mica_disabled_apps`** — a comma-separated list of app ids to hide: from the
  launcher, the app drawer, search, the dock and the Store, all at once. Hiding
  needs nothing but a plain `set`: the phone asks for the list itself, over
  `shell:ownerConfig`, when it loads — the server does not push it — so a plain
  `set` is read correctly regardless of who is asking. Server-side refusal is
  separate, and narrower: a service is refused only when it declares the one app
  it belongs to, and only when no other app reaches it. Today that is Blabber
  (its own service and Blabber DMs), Bank's invoices, Hodlr, Jobs, Mail,
  Marketplace (the Snatchr app), Notes, Places, and Snek's high scores — disable
  any of those and a modified client's direct net event is refused too, not just
  the UI. Everything else — Messages, Contacts, Media, Music, Bank's own balance
  and transfers, Accounts (shared with whatever Store social add-on reaches it),
  and the phone's own services (Settings, battery, lock screen and the rest) —
  is hidden only: the server keeps answering because another app still
  legitimately reaches the same data. `settings` cannot be named here — a phone
  with Language, Display and Shortcuts disabled cannot be recovered from a bad
  choice a player made in one of them — and an attempt to disable it is ignored
  with a warning rather than silently dropped. The server's own `OpenApp` export
  refuses a disabled app and fails with `app_disabled` on a plain `set`, the
  same as the UI. **`setr` is still worth setting**, because the client's own
  `OpenApp` export checks the convar locally, ahead of that round trip: with a
  plain `set` it cannot see the list, so it answers `ok()` for an app it then
  hands to the shell — which still refuses it and opens the phone on its home
  screen rather than the app, exactly as it would for any other disabled id. The
  difference is only that the export itself does not report `app_disabled` back
  to its caller. Re-enabling an app brings it back where it was.
- **`mica_default_dock`** — up to four app ids, comma-separated and positional:
  the first is slot one, and so on. An empty entry between commas is an empty
  slot, so `phone,,camera,messages` leaves slot two blank rather than shifting
  `camera` into it. Phone only — this convar does not touch the tablet's dock.
  It applies to a phone whose player has not arranged their own dock; a player
  who already has stops seeing this convar's value. Unset, or blank, means the
  built-in dock: phone, messages, media, camera.
- **`mica_default_contacts`** — the contacts a brand-new phone starts with,
  either as inline JSON (an array of `{ "name": "...", "number": "..." }`
  objects) or as a path to a JSON file of the same shape, resolved inside this
  resource — no absolute path, and no `..` segment. At most **50** are seeded;
  the rest are named in the one warning below, the same as any other rejected
  entry, rather than silently dropped. Seeding runs **after** the phone's row is
  created, not inside the request that created it, so a brand-new phone's first
  contact list can arrive a request or two before the seeded contacts do —
  nothing waits on it. It runs once per phone, the moment this server first
  creates that phone's row, and never again — there is no marker column; the
  row's own one-time insert is the mark, so a phone that already existed before
  this convar was set is never seeded, and a player who deletes a seeded contact
  does not have it come back. A failed seed is logged and not retried; the phone
  itself is still created either way. A malformed entry — missing a name or a
  number, or the document itself not being valid JSON or not an array — is
  skipped, with a warning naming what was skipped, rather than failing the rest
  of the seed.
- **`mica_job_lines`** — phone numbers micaOS answers on behalf of a job, so
  calling 911 rings the police with no script to write (MICA-307). Inline JSON
  (the value starts with `[`) or a path to a JSON file inside this resource,
  under the same rules as `mica_default_contacts`:

  ```json
  [
    {
      "number": "911",
      "label": "Emergency",
      "jobs": ["police", "sheriff"],
      "blockable": false
    },
    { "number": "5550199", "label": "Mechanic", "jobs": ["mechanic"] }
  ]
  ```

  A call to a line rings every player who counts as **staff**, all at once, and
  the first to answer takes the call; the other phones stop ringing. Staff are
  connected players whose **active** job is one of the line's `jobs` and who are
  not off duty. Where the framework cannot say whether a job is on duty (ESX
  without a boolean `job.onDuty`), holding it as the active job is enough, or
  the line would never ring. With nobody available, the caller sees "Number
  unavailable", the same as for a number nobody holds, and also when every staff
  member is already on a call or ringing for another one: a "busy" answer would
  tell anyone whether the job has anyone on duty. A call that rings still says
  that much, which no phone line can avoid. Who counts is read from the
  framework on every call, never from anything a phone sends.

  `number` and `jobs` (lower_snake_case job names) are required. `label` (at
  most 40 characters) is what a phone shows for the line. `requireDuty` (default
  `true`) set to `false` rings players with the job active whether or not they
  are on duty. `maxRing` (default `10`, at most `32`) caps how many phones one
  call rings. `blockable` (default `true`) is the same option `RegisterNumber`
  takes. An unknown key, or a bad value, refuses that entry with a console error
  naming it, and the rest still register. A number another resource already
  holds through `RegisterNumber`, or a character holds, is skipped with a
  console error naming the holder: whichever registers first keeps it. Lines
  appear in the Jobs app under each job that staffs them. The start-up line
  lists them: `mica: job lines -> 1 registered (911)`.

  The value is checked every five seconds, and before any call to a number
  nobody answers for, so a `set` on a running server applies without a restart.
  Lines it no longer lists are released, and new ones registered. When the value
  is a path, editing the file without changing the value goes unnoticed until
  the resource restarts.

  **Texts go to a shared inbox.** A player who texts a job line gets a thread
  with it in Messages, the same as with any other number. Everyone who is staff
  of that line right now sees all of those threads in one inbox in the Jobs app,
  newest first, with the ones nobody has answered yet marked, and replies to
  them **as the line**: the player sees the answer from the line, under its
  label, in the same thread, never from a staff member's own number. A thread
  that starts waiting for an answer notifies staff once, naming the line and the
  sender's number, never the text; further texts in a thread nobody has answered
  yet update the inbox without notifying again, so one player cannot flood every
  officer's phone. Staff see that a photo was attached, but not the photo. Who
  may open the inbox is checked on the server at every read and every reply, the
  same way as for ringing; a script's own `RegisterNumber` line has no inbox,
  since its texts go to its `onMessage`. A call that comes in through a job line
  shows "via" and the line's label on the ringing phone, so staff know it is a
  911 call and not a personal one.

- **`mica_map_image`** — the picture the Places map draws (MICA-244). micaOS is
  AGPL and ships no map image, because the game's own map art is not ours to
  license; with this unset the map is a neutral grid, and pins, pan, zoom and
  live sharing all work the same over it. Either an `https://` URL or a file
  under `branding/` (served as `https://cfx-nui-<resource>/branding/...`). The
  picture is stretched to a square, so give it one. Anything else is refused
  with one warning and the grid is drawn instead.
- **`mica_map_bounds`** — which world rectangle that picture covers, as
  `minX,minY,maxX,maxY` in GTA world units (x east, y north). Unset means the
  edges of the common 8192px atlas, `-5661,-4058,6694,8429`; a cropped or
  differently framed picture needs its own. An inverted or partial box is
  refused with a warning and the default is used.
- **`mica_location_interval`** — how often, in seconds, the server samples a
  player who is sharing their live location, and how often the map asks for it.
  Positions always come from the server's own view of the sharer's ped, never
  from a client. Clamped to 2-60; the floor keeps the map's polling well under
  `mica_rate_limit`. Read on every sample, so `set` from the console takes
  effect on the next one; the phone picks up a new value when Places next comes
  to the foreground. A share reaches only contacts the sharer picked from their
  own address book (at most 10, minus anyone who has blocked them), lasts 15
  minutes, an hour or four hours, and ends early on Stop or when the sharer
  leaves. Nothing about it is stored, so a restart ends every share.

One convar you may still find in an old config: `mica_auto_migrate`. An earlier
build added missing columns and indexes at start when it was set, and that
behaviour is gone — nothing reads the name now. A boot that changes the schema
by itself gives an operator no moment at which to take a backup and no say in
whether today is the day, so schema changes are applied deliberately, by
`micaschema apply` from the console. If the line is in your `server.cfg` it is
inert, and can be deleted.

### Your own images and sounds

Wallpapers, the boot logo and sounds live in the resource's `branding/` folder,
which FiveM serves to the phone and a micaOS update never overwrites (the
release ships only its README). Wallpapers go in `branding/wallpapers/` and the
logo anywhere under `branding/` (see `mica_wallpapers` and `mica_brand_logo`
above). **Ringtones and notification sounds (MICA-256)** go in
`branding/sounds/`: `.ogg`, `.oga`, `.opus`, `.mp3` or `.wav`, up to 1 MiB each
and 30 in all, named with letters, digits, `.`, `_` and `-` (up to 48 characters
before the extension). They appear after the built-in tones in Settings > Sound,
as a separate notification tone, and in each contact's ringtone picker, labelled
with the file name. A file that is skipped -- wrong format, too big, unsafe name
-- is named once in the console. Restart the resource after adding one: the
folder is read at start. `branding/README.md` has the same rules beside the
files.

### Adding a language

The phone ships in English and German. A language is a folder of JSON files in
the resource, and adding one needs no build and no code:

```text
resources/mica/locales/
  en/           # generated from the source; the template to translate from
  de/
  fr/           # yours: one file per namespace you translate
    shell.json
    settings.json
    messages.json
```

Copy any file from `locales/en/`, keep its keys, translate the values, and
restart the resource. Each file is one namespace — an app id, `shell` for the
phone itself, `ui` for the shared controls, `server` for what the server says to
a player — and a flat object of strings. A key you leave out falls back to
English one key at a time, so a half-finished language is usable; at start the
server console lists, per language, how many keys each namespace is missing and
which. The new language appears in Settings > Language, and `mica_locale` may
name it. A file dropped into `locales/de/` or `locales/en/` overrides the
built-in strings for those keys, so a server can reword the English too — but an
update replaces those two folders, so keep a copy of any file you change there.

Store add-ons get the same treatment: `locales/fr/<add-on id>.json` translates
that add-on, and an add-on is only ever sent its own file and `ui.json`.

Translations are welcome upstream: see [Contributing](#contributing).

### The phone as an item

Set `mica_phone_item` to the name of an inventory item and the phone becomes
something a player has to be holding. Using the item opens the phone; the
keybind still works while they hold at least one; losing the last one closes the
phone and keeps it closed, exactly as `SetPhoneEnabled(false)` would, until one
is picked up again. The two are independent: a phone a job has confiscated stays
confiscated whatever the inventory says, and the other way round. Empty, which
is the default, gates nothing.

The server decides, every time. A client never reports what it holds; it asks
the server to look again when its inventory changes, and the server counts
through the inventory and pushes the answer. A modified client gets exactly the
phone its real inventory earns.

**Define the item for your inventory first.** qb-core and ox_inventory both ship
an item named `phone`, so on those `set mica_phone_item "phone"` needs nothing
else. Otherwise:

```lua
-- ox_inventory (qbx_core, or ox_inventory on qb-core or ESX): data/items.lua
['phone'] = {
    label = 'Phone',
    weight = 190,
    stack = false,
    close = true,
    description = 'Ring ring'
},

-- qb-core with qb-inventory: shared/items.lua
phone = { name = 'phone', label = 'Phone', weight = 700, type = 'item', image = 'phone.png',
          unique = true, useable = true, shouldClose = true, description = 'Ring ring' },
```

```sql
-- es_extended with its own inventory: the items table
INSERT INTO items (name, label, weight) VALUES ('phone', 'Phone', 1);
```

The item has to be **usable** in the inventory's own terms (`useable = true` on
qb-core; ox_inventory and ESX make every registered item usable), or using it
does nothing and only the keybind opens the phone.

**A phone item is a key, not a phone** (MICA-438). A character has exactly one
phone, and holding any phone item opens _their_ phone, with their contacts,
messages, photos and number on it. Nothing is written into the item and nothing
is read from it, so it does not matter which copy it is, which slot it sits in
or who bought it. There is no burner to buy and no phone to remember to pick:
one keybind opens the one phone. A player holding no phone item sees a closed
phone and, if a script asks anyway, is told they are not holding one.

**A stolen phone costs its owner a new item and nothing else.** A thief using
your item opens _their own_ phone, with their own data. You buy another phone
item and have everything back, as though it had been restored from a backup, and
getting the stolen one back changes nothing. A phone item sold or handed to
someone else is a key to that person's phone, so a phone cannot be passed on
with its contents. `docs/phone-as-an-item.md` has what a shop, a robbery and a
confiscation look like on top of this.

**Every inventory behaves the same.** micaOS only counts the item
(ox_inventory's `GetItemCount`, a qb player's `GetItemByName`, an ESX xPlayer's
`getInventoryItem`), so ox_inventory, qb-inventory and es_extended's own
inventory work alike and none of them needs per-item metadata. Who can add and
remove the item is a control on whether a player can open their own phone and on
nothing else: a duplicated item is another key to the same phone, and no item
opens anyone else's.

**An older development build may have left a character several phones.** The
newest row (newest `updated_at`, then the highest `id`) is their phone now, and
the others stay where they are (`docs/phone-as-an-item.md` has how to find
them). A server that never ran one has nothing to do.

**A number belongs to the phone.** On standalone and on both qb cores micaOS is
the source of truth for phone numbers, recorded in `mica_phone_numbers` against
the phone they are on. A character has one phone and so one number, whichever
item they hold, and a thief using your item rings on their own number, not
yours. Nothing changes for an existing server on upgrade — the migration copies
every character's `charinfo.phone` in, and a new character keeps the number qb
issued — and whenever the number micaOS has differs from the framework's, it is
written back into `charinfo.phone` through the framework's own export
(`SetCharInfo` on qbx_core, `SetPlayerData` on qb-core), so `GetPlayerByPhone`,
dispatch and job scripts keep working unmodified. A player holding no phone
keeps the last value the framework had rather than a blank. **ESX is the
exception**: there is no standard setter for an ESX phone number, so micaOS
keeps reading whatever your phone-number resource provides, issues none of its
own, and says so once at start. Without the gate, every server behaves as one
number per character, as it always has. Turning the gate on or off changes
nobody's number (MICA-439); `docs/phone-as-an-item.md`, "Turning the gate on and
off", has the detail.

**The phone's data belongs to the phone.** Contacts, notes, photos, saved
places, the passcode, settings, notifications, the call log, the block list,
message threads and the battery charge are keyed on the character's phone, and
the tablet keeps its own set. A message sent to a number reaches the phone that
number is on whether or not its owner is holding an item, and waits there. A
battery bank charges your phone, and a phone another script locked (`LockPhone`)
stays locked. Bank, Hodlr, Marketplace listings, Blabber, mail and high scores
stay with the character. The migration that moved this onto phones put every
existing row on its owner's phone; `docs/schema-and-services.md` has the
table-by-table split.

**Standalone ignores the gate.** With no framework there is no inventory to hold
the item in, so `mica_standalone` with `mica_phone_item` set is reported once at
start and the phone opens as it always did. A framework whose inventory micaOS
cannot count through (none of ox_inventory's `GetItemCount`, a qb player's
`GetItemByName`, or an ESX xPlayer's `getInventoryItem`) is reported the same
way, and the phone is left open rather than locked for everyone.

### The tablet

micaOS can also be a tablet: a second device, opened with `F2` by default, laid
out for a 1280x800 frame, shipping Admin, Settings, Notes and the Store. It is
**on by default**; set `mica_tablet "false"` to turn it off.

A tablet is a device of its own, not a second screen on the phone. It has its
own identity and no phone number: calls, messages, contacts, mail, the camera,
Bank and Hodlr stay on the phone. Notes, Settings, the Store and the lock screen
are the tablet's own, so its notes, its preferences, the add-ons installed from
its Store and its passcode are separate from the phone's. Admin reads the same
on either device. An add-on installed from a remote catalog is the exception:
that list is kept by the player's game client, so it shows on both devices.

A character has exactly one tablet, with or without `mica_tablet_item`. With it
set, the tablet is gated on holding the item, and the item is a key as the
phone's is: any copy opens the holder's own tablet, and a tablet item passed to
another character opens theirs.

`mica_tablet_item` gates it on an inventory item exactly as `mica_phone_item`
gates the phone (above), and the two are independent: holding a phone does not
unlock the tablet, and confiscating one leaves the other alone. Give them
different item names; if both name the same item, the phone keeps it and the
console says so once. Standalone ignores both item gates but still honours
`mica_tablet`, because that switch turns the tablet on rather than gating it.

`IsPhoneOpen`, `SetPhoneEnabled`, `LockPhone`, `UnlockPhone`, `IsPhoneLocked`
and `OpenApp` take an optional trailing `device` (`'phone'` or `'tablet'`),
defaulting to the phone, so every existing caller is unchanged. A device that is
not one of those is refused with `invalid_args`, never read as the phone.
`OpenApp` with no device opens the phone. With a `device` of `'tablet'`, every
one of these exports fails with `disabled` while `mica_tablet` is off, and locks
or reads the tablet's own lock screen when it is on; the phone is unaffected.

### The battery bank

The phone's charge drains while a player carries it, and so does the tablet's,
separately: each device has its own charge and its own flat-battery screen, and
a flat tablet never stops the phone (MICA-337). `mica_battery_item` names the
inventory item that tops one back up: the tablet if it is open, otherwise the
phone. Using one removes it and adds `mica_battery_item_charge` percent — 100 by
default, so one battery bank is a full phone. Set the charge lower and a bank
becomes a partial top-up worth carrying several of:

```cfg
set mica_battery_item "battery_bank"
set mica_battery_item_charge 25
```

Set `mica_battery_item ""` to turn the item off entirely, for a server that
would rather recharge through a charger prop calling `SetCharging`, through
`SetBatteryLevel` from your own script, or not at all. The `micacharge` admin
command works either way, so a flat phone is never unrecoverable.

**Define the item for your inventory first**, the same as the phone item above.
Nothing ships `battery_bank`, so until you add it the item simply does not exist
and nothing recharges:

```lua
-- ox_inventory (qbx_core, or ox_inventory on qb-core or ESX): data/items.lua
['battery_bank'] = {
    label = 'Battery Bank',
    weight = 200,
    stack = true,
    close = true,
    description = 'Enough for one more night'
},

-- qb-core with qb-inventory: shared/items.lua
battery_bank = { name = 'battery_bank', label = 'Battery Bank', weight = 200, type = 'item',
                 image = 'battery_bank.png', unique = false, useable = true,
                 shouldClose = true, description = 'Enough for one more night' },
```

```sql
-- es_extended with its own inventory: the items table
INSERT INTO items (name, label, weight) VALUES ('battery_bank', 'Battery Bank', 1);
```

As with the phone item, it has to be **usable** in the inventory's own terms
(`useable = true` on qb-core; ox_inventory and ESX make every registered item
usable), or using it does nothing.

The item is the only path a player drives. There is no net event to emit: a
resource that wants to add charge without an item calls the `AddBatteryCharge`
or `SetBatteryLevel` export, which authenticates its caller the way an event
could not.

---

## Development

micaOS uses `pnpm` workspaces for concurrent frontend and client/server
development with live hot-reloading:

### Start Development Server

```sh
pnpm dev
```

This runs watch scripts for client/server bundles (`pnpm watch`) and the Vite
web development server (`pnpm watch:web`) concurrently.

### Every Gate, One Command

`pnpm verify` runs the full pipeline in order — barrels, format, container,
typecheck, unit, e2e, build, dead-code. Every gate runs even after one fails,
and the summary names all of them, so one bad gate cannot hide the state of the
rest. CI runs the same command, so a green local run means a green CI run.

```sh
pnpm verify         # every gate, every failure reported
pnpm verify:quick   # skips e2e only — what the pre-push hook runs
pnpm verify --bail  # stop at the first failing gate, for a fast inner loop
```

`--quick` drops e2e and nothing else. It used to drop `build` and `dead-code`
too, which meant the only place they ran was CI: a dead-code failure sat on
`main` for four commits because `dead-code` runs after `e2e`, and `e2e` is flaky
on some machines under full-suite load. Between them those two gates cost about
fifteen seconds, which is worth paying before a push.

Check its exit code rather than eyeballing the output: piping it through `tail`
reports `tail`'s status, not the suite's.

### The Web Demo Container

The phone in a browser with no FiveM server behind it — the shipped NUI bundle
served standalone against the mock transport. One static binary and one
directory of static files on `scratch`, 3.62 MB all in.

```sh
pnpm demo          # build and serve on http://127.0.0.1:8080
pnpm demo:up       # same, detached
pnpm demo:down     # stop and remove
pnpm demo:smoke    # probe a running container
```

Open `http://127.0.0.1:8080/?device=tablet` and it boots the 1280x800 tablet
instead of the phone (MICA-252). It binds to `127.0.0.1`, not every interface,
and runs read-only with all capabilities dropped. This is not a development loop
— there is no bind mount and no live reload, because `pnpm dev` already does
that better. See [docs/demo-container.md](docs/demo-container.md) for stamping a
real version into Settings > About, the `TZ` and port knobs, and what the gates
check.

### Scaffolding an App

```sh
pnpm new:app journal            # the app
pnpm new:app journal --service  # and its server half, store and mock
```

Then `pnpm dev` and open `http://localhost:5173/?app=journal` to boot straight
into it instead of clicking through the launcher.

### Type Checking

Run type checks across all three targets (client, server, and web):

```sh
pnpm typecheck
```

### Testing & Quality Assurance

Run unit test suites (Vitest for service caches, shell state, helpers, SDK, and
transport adapters) and Playwright End-to-End (E2E) test suites:

```sh
# Run all unit tests (Vitest)
pnpm test:unit

# Run full Playwright E2E suite
pnpm --filter web test:e2e

# Run headed E2E test in visual browser window
pnpm --filter web test:e2e:headed

# Serve interactive Playwright HTML Web View Report at http://localhost:9323
pnpm --filter web test:e2e:report
```

---

## Exports for other resources

micaOS publishes a small API so other scripts can reach the phone. Every export
returns a discriminated outcome rather than a bare boolean — a `false` that
cannot tell you "the player is offline" from "micaOS has not started yet" leaves
you guessing — and no export ever throws into your resource.

```lua
local result = exports['mica']:SendNotification(citizenid, {
    app         = 'ext_towing',      -- your own group, or a micaOS app id
    sourceLabel = 'Tow Company',     -- required for ext_, shown in the shade
    title       = 'Job available',
    body        = 'Pickup at Sandy Shores',
    deepLink    = nil                -- optional; see BuildDeepLink
})

if not result.ok then
    print(('mica refused: %s (%s)'):format(result.message, result.reason))
end
```

`reason` is one of `unknown_player`, `offline`, `not_ready`, `invalid_args`,
`internal_error`, `already_registered` (another resource already holds that
number), `not_owner` (that number belongs to a different resource),
`number_in_use` (a character holds it, and a character always wins),
`rate_limited` (your resource has called that export more times this minute than
it allows; the call was dropped), `disabled` (the device will not open for this
player right now: confiscated, switched off, or an item they do not hold) or
`unsupported` (the device has no such feature yet: the tablet's lock, until
MICA-264).

| Export                                             | Identifies a player by | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GetApiVersion()`                                  | —                      | The API version. Bumped when an existing export changes shape, not when one is added                                                                                                                                                                                                                                                                                                                                                                 |
| `SendSystemEmail(...)`                             | citizenid              | Sends mail. Predates this API and keeps its original signature                                                                                                                                                                                                                                                                                                                                                                                       |
| `SendMessage(citizenid, message)`                  | citizenid              | Puts a text in Messages from a business or a line, never a player. Works offline; see below                                                                                                                                                                                                                                                                                                                                                          |
| `SendNotification(citizenid, opts)`                | citizenid              | Raises a notification. Works offline — the row is written and shown next time they open the phone                                                                                                                                                                                                                                                                                                                                                    |
| `SendInvoice(citizenid, invoice)`                  | citizenid              | Bills a player; they pay or decline from the Bank app. Works offline; see below                                                                                                                                                                                                                                                                                                                                                                      |
| `BuildDeepLink(app, props)`                        | —                      | Builds a `app?key=value` link without needing to know the format                                                                                                                                                                                                                                                                                                                                                                                     |
| `AddMedia(citizenid, media)`                       | citizenid              | Puts a GIF, a video poster, a voice clip or a file in a player's gallery                                                                                                                                                                                                                                                                                                                                                                             |
| `AddContact(citizenid, contact)`                   | citizenid              | Adds a contact to a player's address book. Works offline, same as `AddMedia`                                                                                                                                                                                                                                                                                                                                                                         |
| `GetPhoneNumber(citizenid)`                        | citizenid              | The phone number for a citizenid, online or off                                                                                                                                                                                                                                                                                                                                                                                                      |
| `GetCitizenId(phone)`                              | —                      | The reverse lookup: whose phone number is this                                                                                                                                                                                                                                                                                                                                                                                                       |
| `IsPhoneOpen(source, device?)`                     | source                 | Whether that player's phone, or `device`, is open right now                                                                                                                                                                                                                                                                                                                                                                                          |
| `SetPhoneEnabled(source, enabled, device?)`        | source                 | Confiscates or returns a player's phone, or `device`; disabling while open force-closes it                                                                                                                                                                                                                                                                                                                                                           |
| `OpenApp(source, appId, props, device?)`           | source                 | Force-opens the phone, or `device`, on a named app; `props` becomes that app's `useDeepLink` payload                                                                                                                                                                                                                                                                                                                                                 |
| `GetBatteryLevel(source, device?)`                 | source                 | The saved charge, 0-100; `internal_error` if it cannot be read                                                                                                                                                                                                                                                                                                                                                                                       |
| `SetBatteryLevel(source, level, device?)`          | source                 | Sets the charge. Clamped rather than refused                                                                                                                                                                                                                                                                                                                                                                                                         |
| `AddBatteryCharge(source, delta, device?)`         | source                 | Adds or, with a negative delta, drains — an EMP, a taser                                                                                                                                                                                                                                                                                                                                                                                             |
| `SetCharging(source, isCharging, device?)`         | source                 | Puts the phone, or `device`, on or off charge. A state, not a top-up: it reverses the drain loop                                                                                                                                                                                                                                                                                                                                                     |
| `SetGlobalSignal(level)`                           | —                      | City-wide reception, 0-4. `0` is a blackout                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ClearGlobalSignal()`                              | —                      | Back to full bars                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `AddDeadZone({x,y,z,radius,level})`                | —                      | A jammer, a tunnel, a basement. Returns an id                                                                                                                                                                                                                                                                                                                                                                                                        |
| `RemoveDeadZone(id)`                               | —                      | Removes one by the id `AddDeadZone` gave you                                                                                                                                                                                                                                                                                                                                                                                                         |
| `SetSignal(source, level)`                         | source                 | One player, overriding the zones. `null` hands them back to the world                                                                                                                                                                                                                                                                                                                                                                                |
| `GetSignal(source)`                                | source                 | The rules they are subject to — not their bars, which depend on where they stand                                                                                                                                                                                                                                                                                                                                                                     |
| `RegisterNumber(number, options)`                  | —                      | Owns a phone number, so a call placed to it reaches your handler instead of failing                                                                                                                                                                                                                                                                                                                                                                  |
| `UnregisterNumber(number)`                         | —                      | Gives a number back. Only the resource that registered it may                                                                                                                                                                                                                                                                                                                                                                                        |
| `CreateCall(source, number)`                       | source                 | Places a call for a player, the way a payphone or a dispatch pick-up would. Async                                                                                                                                                                                                                                                                                                                                                                    |
| `EndLineCall(callId)`                              | —                      | Hangs up a call a line your resource registered has answered. See below                                                                                                                                                                                                                                                                                                                                                                              |
| `IsInCall(source)`                                 | source                 | Whether that player is ringing, connected, or waiting on a line's handler — when `true`, `CreateCall` answers `not_ready`                                                                                                                                                                                                                                                                                                                            |
| `HasPhoneItem(source)`                             | source                 | Whether they hold a phone item right now. `true` when no item is required, or when no inventory can count it                                                                                                                                                                                                                                                                                                                                         |
| `GetSourceFromNumber(number)`                      | —                      | The online player holding that number. `offline` when a character holds it but is not connected. Async                                                                                                                                                                                                                                                                                                                                               |
| `GetCitizenIdFromSource(source)`                   | source                 | The citizenid of the character loaded on that source. `unknown_player` before one loads                                                                                                                                                                                                                                                                                                                                                              |
| `RegisterService(declaration, handlers)`           | —                      | Gives your Store add-on a server half: micaOS answers its `useService` calls with your handlers. See below                                                                                                                                                                                                                                                                                                                                           |
| `UnregisterService(id)`                            | —                      | Takes it down. Only the resource that registered it may                                                                                                                                                                                                                                                                                                                                                                                              |
| `PushToApp(id, citizenid, event, payload, notify)` | citizenid              | Pushes to your add-on on those players' phones; `citizenid` may be a list                                                                                                                                                                                                                                                                                                                                                                            |
| `PostToDarkChat(code, alias, body)`                | —                      | Posts a line into the live Dark Chat channel `code` opens, signed `alias` and badged as a script's. See below                                                                                                                                                                                                                                                                                                                                        |
| `TriggerHodlrJump(direction, strength?)`           | —                      | Moves mCoin by one bounded jump: `direction` is `'up'`, `'down'` or `'random'`, `strength` a share of the bound in (0, 1], default 1. Answers `{ previous, price }`; refuses `invalid_args`, `not_ready` before the market reopens, `app_disabled` when Hodlr, the spread or the jump size is off, and `rate_limited` within 10 minutes of any jump or past 10 calls a minute per resource. A jump too small to move a whole coin starts no cooldown |

**citizenid or source, and it matters which.** Anything that must work while the
player is offline takes a citizenid; anything inherently live takes a source. No
export reads an implicit `source` global, because `TriggerEvent` from another
resource would make that the wrong player.

**`SendMessage` is a text, not mail, and the sender is not a player.** Delivery,
dispatch, taxi and business scripts text the player from a name, a number, or
both; the thread is titled with the name and a block is checked against the
number, so give the number you registered with `RegisterNumber` when you have
one and replies to it will at least reach a thread the player recognises.

```lua
local result = exports['mica']:SendMessage(citizenid, {
    from = { name = 'Downtown Cab', number = '5550199' },  -- one of the two at least
    body = 'Your ride is outside.',
    attachments = { { photo_id = mediaId } }  -- optional; the player's own media, see AddMedia
})
-- result.value = { conversationId = 12, messageId = 340, delivered = true }
```

Works offline: the row lands in the thread and `delivered` is `false`. A number
a character holds is refused with `number_in_use` -- putting words in a player's
mouth is not something another resource gets to do quietly -- and the call is
rate limited per calling resource at 120 a minute, answering `rate_limited` past
that. The player can reply in the thread; nothing is delivered anywhere for a
reply yet, so a script that wants to hear back registers the number and takes
calls, or reads the thread it created.

**`PostToDarkChat` speaks as a script, never as a member.** A dealer's restock
bot or a gang's lookout posts into a Dark Chat channel by its join code:

```lua
local result = exports['mica']:PostToDarkChat('K7QX2MPV', 'Lookout', 'Patrols doubled tonight.')
-- result.value = { messageId = 512 }
```

The line is badged as a script's in the app and cannot be reported. It is
refused with `invalid_args` for a code no live channel has, for an alias a
member of that channel goes by (compared ignoring case), and for an empty or
over-long alias (24 characters) or body (500); with `app_disabled` when Dark
Chat is switched off; and with `rate_limited` past 30 calls a minute from your
resource. A replaced code stops working here as it does for players. The line
expires with the channel's other messages.

**`AddMedia` is how anything but a photo gets in.** The camera only ever
produces a `photo`, so the other six kinds — `video`, `audio`, `gif`, `sticker`,
`file`, `link` — exist only through this export. Pass either `url` (http(s)
only) or `data` (base64); a `video` also wants a `thumbnail`, since micaOS draws
the poster frame rather than playing the clip. Media bytes are stored as ASCII
(MICA-431), so `data` or a `data:` URI with non-ASCII bytes, such as a UTF-8
SVG, is refused; base64 it. `addForPlayer` has the same rule.

**Reception is one primitive with a precedence order**, not two. A blackout is a
global level, a jammer is a zone, and the lowest applicable value wins — so they
cannot disagree. A per-player `SetSignal` beats both, in either direction, which
is what makes it possible to give somebody bars _inside_ a blackout. It belongs
to the character it was set on: a disconnect or a switch to another character
clears it, so a script that wants it on the next character sets it again. It
survives a logout and a relog of the _same_ character, so a jail script's dead
zone cannot be escaped by going to character select and back.

Bars are evaluated on each player's own client against the rules the server
pushes, because the server does not know where anybody is standing and asking
every player every tick is the cost this design avoids. A modified client can
therefore lie about its own bars — deliberately fine, since signal gates
presentation and never authority.

**A phone number can belong to a script rather than to a character.**
`RegisterNumber` claims one for your resource, and a call placed to it reaches
your handler instead of failing as unreachable — a taxi dispatcher, a pizza
line, a 911 desk.

```lua
local result = exports['mica']:RegisterNumber('5559999', {
    onCall = function(call)
        -- call.from is the caller's number, call.source their server id,
        -- call.callId this call.
        if not dispatcherOnDuty() then
            return { action = 'reject' }
        end
        return { action = 'forward', source = nearestDispatcher() }
    end,
    blockable = false,               -- optional; defaults to true
    label = 'Downtown Cab Co.',      -- optional; what the Jobs app shows for it
    job = 'taxi'                     -- optional; which job's players see it
})

if not result.ok then
    print(('mica refused: %s (%s)'):format(result.message, result.reason))
end

exports['mica']:UnregisterNumber('5559999')     -- when you are done with it
```

- **The number must be a string.** `'911'`, not `911`. A number literal is
  refused with `invalid_args`, because the same parser that validates a dialled
  number rejects anything that is not a string — and from Lua that mistake is
  easy to make and silent to read. It must also look like a number: digits, with
  an optional leading `+` and spaces, `-`, `.`, `(` or `)`. Letters are refused
  with `invalid_args`, so a line can never be a name, or differ from another
  only by case.
- **`onCall` is required**, and answers one of `{ action = 'accept' }`,
  `{ action = 'reject' }`, `{ action = 'forward', source = <server id> }` or
  `{ action = 'ring', sources = { <server id>, ... } }`. `accept` connects the
  caller to your script — no second player joins voice, so you are expected to
  be doing the talking some other way. `reject` fails the call exactly like a
  number nobody holds. `forward` re-dials the call at that player's own number,
  so voice, blocking and call logging behave as if the caller had dialled them
  directly; a source nobody is connected on, or one with no phone number, fails
  the call rather than dropping it. `ring` rings every listed player at once and
  the first to answer takes the call, as `mica_job_lines` does (MICA-307). List
  everyone who could take it, up to 256 server ids, duplicates ignored; a list
  with anything but positive whole numbers in it is treated as `reject`. The
  caller, anyone already on a call and anyone with no phone number are skipped
  first, and then at most `max` of the rest are rung (`max` is optional, and
  never more than 32). With nobody left the call fails as unreachable. The
  phones ringing are told which line it is (`line = { number, label }` on the
  incoming call). Once answered it is an ordinary call between two players, so
  `EndLineCall` on your line does not end it, and the other phones get no
  call-log row.
- **It may answer synchronously or return a promise, and it has five seconds.**
  A handler that throws, hangs, overruns or answers nonsense is treated as
  `reject`, so a bug in your script strands nobody's phone.
- **The line belongs to the resource that registered it**, attributed by
  `GetInvokingResource()`. Another resource cannot take it
  (`already_registered`) or give it back (`not_owner`), a number a character
  already holds cannot be claimed at all (`number_in_use`), and a character who
  is later issued that number wins from that call onwards. Everything your
  resource holds is released when it stops, and any live call on one of those
  numbers is ended — so a crashed script leaves no number swallowing calls.
- **`blockable: true` (the default) means a player can block your line's
  texts.** A player who has blocked the number gets no notification from a text
  it sends -- the text is still stored, exactly as a blocked player's is.
  `false` delivers regardless, which is right for infrastructure like a dispatch
  desk; it holds only for texts your own resource sends from the line, so
  another script putting your number in `from` cannot use it to text past
  anyone's blocklist. Calls are unaffected either way: a line never places a
  call to a player, and a call to a line is never refused by a blocklist.
- **`onMessage` is optional, and receives the texts players send your line
  (MICA-275).** It is called after the player's text is saved and delivered,
  with `{ to, from, source, citizenid, body, conversationId, messageId }`. Its
  return value is ignored, and a throw or a rejected promise is logged and never
  fails the player's send. Reply with `SendMessage`:

  ```lua
  onMessage = function(msg)
      exports['mica']:SendMessage(msg.citizenid, {
          from = { number = msg.to },
          body = 'A cab is on its way.'
      })
  end,
  ```

  A player's thread with your line and the thread your line's `SendMessage`
  writes into are the same thread, so both directions read as one conversation.
  A character who holds the number is reached instead of the line, exactly as
  for calls, and a line is never added to a group. After `UnregisterNumber` or a
  resource stop the thread stays readable and new texts are stored but reach no
  script; registering the number again reconnects it. A player who leaves a
  thread with a line deletes it for themselves, and the next text either side
  sends opens a fresh one.

- **`EndLineCall(callId)` hangs up a call your line answered.** `callId` is the
  one `onCall` received. It answers `ok` when both parties have been told,
  `not_owner` for a call on another resource's line, and `invalid_args` for an
  id no line of yours answered -- a call between players, a forwarded call, or
  one your handler has not accepted yet (answer `reject` instead).
- **`label` and `job` put the line in the Jobs app (MICA-227).** A line
  registered with `job = 'taxi'` is listed, under that job, on the phone of
  every player who holds it, with `label` as its name and a call button beside
  it. `label` is trimmed and may be up to 40 characters; `job` is the
  framework's own key for the job, lower-case. Either being malformed refuses
  the registration with `invalid_args` rather than dropping the field, and a
  line with neither is exactly what it was before.
- **`CreateCall(source, number)` places a call as that player**, which is what a
  payphone, a radio prop or a dispatch pick-up wants. It is async, so from Lua
  the outcome arrives later. It refuses a source nobody is connected on
  (`unknown_player`), a player with no phone number of their own
  (`unknown_player`) and a number it cannot parse (`invalid_args`). `ok` means
  the call is ringing or connected. A number nobody answers — one no character
  or line holds, one whose line rejected the call, or one that has blocked the
  caller — fails with `unknown_player`, deliberately the same reason for all
  three: the caller's phone shows one "Number unavailable" for them, and a
  script is told nothing more than the player sees. A caller or target already
  on a call fails with `not_ready`, which is the reason to retry on. Whatever
  the outcome, the player's own phone is told first.

**A resource can bill a player, and they pay from the phone (MICA-240).**
`SendInvoice` writes an open invoice and puts a notification in the player's
shade, online or not; the Bank app's Invoices tab is where they pay or decline
it, and the money moves through the same code a transfer uses.

```lua
local result = exports['mica']:SendInvoice(citizenid, {
    from = 'Los Santos Customs',   -- what the player reads as the biller, ≤ 64
    amount = 450,                  -- whole currency units
    memo = 'Engine rebuild',       -- optional, ≤ 140
    society = 'mechanic',          -- the job whose society account is paid …
    -- payee = otherCitizenid,     -- … or the character paid; exactly one of the two
    onPaid = function(invoice) end,        -- optional
    onDeclined = function(invoice) end     -- optional
})
-- result.value.id is the invoice id on success
```

- **Exactly one of `society` and `payee`.** A society is paid through the
  banking bridge (Renewed-Banking, qb-banking or qb-management); a character is
  paid into their bank and has to be online at the moment of payment, as a
  transfer's recipient does — the invoice stays open until they are.
- **It cannot be paid twice.** The invoice is claimed before the money moves and
  reopened if the payment does not go through, so two taps charge once.
- **Open invoices lapse** after `mica_invoice_expiry_days` (default 7) and are
  swept hourly; a lapsed one cannot be paid or declined.
- **`onPaid` and `onDeclined` are function refs and live in memory.** They do
  not survive either resource restarting and are released when yours stops. The
  invoice row itself says `paid` or `declined` and when, so a script that must
  not miss a payment reads that rather than relying on the callback.

**A Store add-on can have a server half, in its own resource (MICA-308).** A
`core: false` add-on runs in a sandboxed frame on the phone and reaches the
server only through `useService(id).call(action, input)`. Until now only a
service compiled into micaOS could answer that. `RegisterService` lets your own
resource answer it instead, with micaOS still standing in front of every call.

Declare the service once, as plain data, and use the same declaration on both
sides: your add-on's UI passes it to `useService` and gets every action and
input type-checked, and your resource hands it to `RegisterService`. In
TypeScript, `defineAddonService` from `@mica/sdk` checks it as you write it; a
Lua resource writes the same table, or reads the JSON the add-on template's
build emits next to the bundle.

```lua
local declaration = json.decode(LoadResourceFile(GetCurrentResourceName(), 'service.json'))
-- { id = 'journal', actions = { add = { input = { title = { type = 'string', max = 80 } } }, list = { input = {} } } }

local result = exports['mica']:RegisterService(declaration, {
    add = function(citizenid, input, source)
        -- input.title is already a string of at most 80 characters
        return { id = saveEntry(citizenid, input.title) }
    end,
    list = function(citizenid, input, source)
        return entriesOf(citizenid)
    end
})
```

- **micaOS guards every call the way it guards its own services.** The same rate
  and value limits apply, the payload is parsed against your declaration before
  your handler runs (and refused if it does not fit), and the player is resolved
  on the server. Your handler gets `(citizenid, input, source)`, and `citizenid`
  is the only identity micaOS vouches for. **Whose row is whose is yours to
  check:** micaOS has never seen your tables, so a handler that takes an id from
  `input` must confirm it belongs to that `citizenid` itself.
- **Field kinds:** `string` (`max` required, up to 65,535; optional `min`),
  `integer` and `number` (`min`, `max`), `boolean`, `enum` (`values`), and
  `array` (`of` a primitive field, `max` required, up to 1,000). Any of them
  takes `optional` and `nullable`. There are no nested objects yet. An unknown
  key or kind is refused, not ignored. At most 64 actions and 64 fields per
  action.
- **Answering.** Return any JSON value, or a promise of one, within five
  seconds. To refuse with a message the player sees, return
  `{ error = { message = '...' } }`; it is shown as written (collapsed and cut
  at 160 characters), since micaOS cannot translate your words. Anything else
  that goes wrong (a throw, a rejection, no answer in time, something that is
  not JSON, or more than 256 KB) is logged with your resource's name and gives
  the player a generic failure, never a stuck phone.
- **Ownership.** The id is your add-on's app id (lower_snake_case, at most 32
  characters). A built-in service or app id is refused, as is an id another
  resource holds (`already_registered`). Registering again from the same
  resource replaces your handlers. Everything you hold is released when your
  resource stops (genuinely stops: an `onResourceStop` another script fires in
  your name while you are running is ignored), and a call that arrives then
  answers at once with the generic failure. A second service of the same app is
  named `<app>_<anything>`. `mica_disabled_apps` naming the app switches off its
  server half too, every `<app>_…` id included, for calls and for `PushToApp`.
- **Limits per server start:** at most 16 service ids per resource, 128 add-on
  service ids in all, and 4,096 bound actions across them. Re-registering
  actions you already registered costs nothing. Past a limit, `RegisterService`
  answers `invalid_args` naming it, and a restart resets the count.
- **`PushToApp`** delivers an app event your add-on receives with
  `useAppEvents(id)`, to at most 256 citizens at once, with an event name of at
  most 32 characters and a payload of at most 16 KB. It answers which of them
  were online. With a `notify` (`{ message, title?, type?, avatar? }`) it also
  raises a notification, which is also kept in the shade, so an offline player
  sees it later. Only the resource holding the id may push to it.
- All three answer an outcome and never throw: `RegisterService` answers `ok`,
  `invalid_args` with the reason, or `already_registered`. `UnregisterService`
  answers `ok`, `not_owner` or `invalid_args`. `PushToApp` answers
  `ok { delivered, offline }`, `not_owner`, `app_disabled` or `invalid_args`.

Your resource keeps its own data, in its own tables, through oxmysql. Nothing of
yours enters micaOS's schema. `ensure mica` before your resource. The add-on
template in `tools/addon-template/` has a working example of both halves.

**`ext_<resource>` is reserved for you.** Notifications raised under it get
their own group in the shade, labelled with your `sourceLabel`. micaOS apps are
forbidden from taking an `ext_` id, so your group can never be silently merged
with one shipped later.

### From the client

Inventory, target, progress-bar and vehicle scripts run on the client and want
to ask the phone whether it is open, put it down while a minigame runs, or show
a toast, without a server round trip. The client publishes a small export set of
its own for that, answering the same outcome shape as the server's and never
throwing into your script. Where the same concept exists on both sides the name
is the same, and the table says which side is authoritative.

```lua
-- client script
if exports['mica']:IsPhoneOpen().value then
    exports['mica']:ClosePhone()                  -- put it down for the minigame
end
exports['mica']:Notify({ type = 'success', title = 'Lockpick', message = 'Door open' })
exports['mica']:OpenApp('contacts')               -- optional props table as the second argument
```

| Client export                       | Server counterpart                  | Does                                                                                                       |
| ----------------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `GetApiVersion()`                   | `GetApiVersion()`                   | The client API version, numbered separately from the server's                                              |
| `IsPhoneOpen(device?)`              | `IsPhoneOpen(source)`               | Whether this player's device is open. The client is the truth; the server mirrors it                       |
| `OpenPhone(device?)`                | —                                   | Opens it as the key would. `disabled` while confiscated, switched off or the item is gone                  |
| `ClosePhone(device?)`               | —                                   | Puts it down. Always allowed                                                                               |
| `TogglePhone(device?)`              | —                                   | Exactly what the key does, refusals included; answers `{ open }` afterwards                                |
| `SetPhoneEnabled(enabled, device?)` | `SetPhoneEnabled(source, enabled)`  | Confiscates or returns it. One flag, set from either side; the last word wins                              |
| `GetPhoneNumber()`                  | `GetPhoneNumber(citizenid)`         | This player's number, as the framework reports it. `not_ready` before a character loads                    |
| `OpenApp(appId, props?, device?)`   | `OpenApp(source, appId, props)`     | Force-opens the device on an app. Only the server can check the app exists                                 |
| `Notify(opts)`                      | `SendNotification(citizenid, opts)` | A toast and nothing else. The server's writes a row the player finds in the shade later                    |
| `IsPhoneEnabled(device?)`           | —                                   | Whether the device is enabled — not confiscated or switched off from either side                           |
| `IsInCall()`                        | `IsInCall(source)`                  | Whether this player is connected in a call. Dialing and ringing are `false` here; the server's counts them |

`device` is optional everywhere it appears: omit it for the phone, pass
`'tablet'` for the tablet. Anything else is refused with `invalid_args` rather
than defaulted, because a typo acting on the phone when the tablet was meant is
the kind of bug that survives a test run.

**Nothing on the client is authority.** Every one of these acts on the calling
client's own state and its NUI, which a modified client already controls
outright, so the server trusts none of it: confiscating a phone that has to
stick is the server export's job, and `SetPhoneEnabled` from either side is
client-local and not persisted -- reapply it on your own player-loaded event if
it must survive a relog, the same as you would for the server's.

---

## Repository Structure

```text
mica/
├── client/                       # Client-side systems (Animation, Battery, Camera, Call, Relay, etc.)
├── server/                       # Server-side services, FrameworkBridge, AuditLogger, & Database access
├── shared/                       # Shared types, interfaces, and constants
├── sdk/                          # @mica/sdk: the only thing an app may import — its own workspace package
├── web/                          # Svelte 5 + Vite frontend application (hand-written CSS)
│   └── src/
│       ├── apps/                 # One directory per app — the registry discovers them, nothing registers them
│       ├── host/                 # The phone's implementations of the SDK's facet contract
│       ├── shell/                # The phone around the apps: frame, launcher, navigation, state
│       └── services/             # Stores backing the SDK hooks; apps reach these through the SDK, never by path
├── docker/serve/                 # The demo image's static file server (Go, stdlib only)
├── scripts/                      # Manifest generation, SQL generation, and build automation
├── build/                        # esbuild bundle configuration
├── mica.sql                    # Generated: the whole schema (pnpm generate:sql)
└── fxmanifest.lua                # Resource manifest file
```

---

## Contributing

- [docs/writing-an-app.md](docs/writing-an-app.md) — the five-minute path to a
  working app.
- [docs.mica.gg](https://docs.mica.gg/) — the generated `@mica/sdk` API
  reference.
- [docs/phone-as-an-item.md](docs/phone-as-an-item.md) — what a phone shop, a
  robbery, a confiscation and a trade look like on top of the item model, and
  what becomes of a phone when its item is destroyed.
- [docs/demo-container.md](docs/demo-container.md) — the demo image: running it,
  and what it ships.
- [docs/addon-catalog.md](docs/addon-catalog.md) — the `CatalogEntry` shape a
  Store backend serves to describe an installable `core: false` add-on.
- [docs/decisions.md](docs/decisions.md) — choices made on purpose that could
  have gone the other way, with the date and the reasoning.
- [docs/cef-baseline.md](docs/cef-baseline.md) — every Chromium 103
  accommodation in the tree, and what to do with each one when FiveM's CEF
  finally moves.
- [docs/architecture.md](docs/architecture.md),
  [docs/schema-and-services.md](docs/schema-and-services.md),
  [docs/security.md](docs/security.md), [docs/dev-loop.md](docs/dev-loop.md) —
  why the layout looks the way it does, the service/schema layer, the security
  model, and the fast local test loop.
- [AGENTS.md](AGENTS.md) — the full engineering guide: hard constraints (§2),
  the CEF capability baseline (§6), the service layer (§10), and adding an app
  end to end (§11). Written for AI agents working in this repo, and the most
  complete description of how it fits together.

**Sending a language upstream.** Add `locales/<lang>/*.json` at the repository
root, translated from `locales/en/`, and open a PR — those files are the whole
contribution, and they ship in the release as they are. Do not edit
`locales/en/` or `locales/de/`: both are generated from the apps' own catalogs
by `pnpm generate:locales`, and `pnpm verify` fails when they drift. English and
German strings change in `web/src/apps/<id>/locales/`, `web/src/shell/locales/`
and `sdk/ui/locales/`.

Planning lives in this repo's Forgejo issues, keyed `MICA-<n>`, and nowhere else
— there is no roadmap file in this repo and re-adding one is explicitly out of
bounds (AGENTS.md §2.11). A design doc or phased plan here should name the issue
key it corresponds to (`MICA-16`) — the key, never the site URL.

`pnpm verify` is the gate for any change, and CI runs the same command.

---

## License

Copyright (C) 2026 quissicutdeus

micaOS is free software: you can redistribute it and/or modify it under the
terms of the GNU Affero General Public License as published by the Free Software
Foundation, either version 3 of the License, or (at your option) any later
version. See [LICENSE](LICENSE).

micaOS is distributed in the hope that it will be useful, but WITHOUT ANY
WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A
PARTICULAR PURPOSE.

### If you run a modified copy on your server

**AGPL section 13 requires you to offer your players the source of your modified
version.** Players interacting with micaOS over your server are remote users in
the licence's sense, which is the whole point of the Affero clause — running a
fork without publishing it is the case §13 exists to cover, and it applies
whether or not you distribute the resource to anyone else.

Settings > About > License carries the notice and the address this build says
its source lives at, with a button that copies it — a player cannot open a link
from inside the phone, because anchor navigation reloads the CEF instance and
drops everything they were doing.

By default it points at this repository, which is the true answer for a server
running an unmodified copy. **If you run a fork, set `mica_source_url` to your
own repository** — §13's obligation is yours rather than this project's, and a
phone telling your players the source is here points them at code you are not
running.

### If you are writing an add-on

**An add-on built against `@mica/sdk` is covered by the same licence, and there
is no linking exception.** This is worth stating outright because the build
makes it non-obvious: `vite.addon.config.ts` inlines the SDK, its styles and its
supporting code directly into your `<id>.js`, so what you ship contains micaOS's
own code rather than merely calling it from a distance.

What that means for the three people who actually ask:

- **Running an add-on on your own server.** Nothing is asked of you. The
  licence's obligations attach to distributing a work, not to using one.
- **Publishing an add-on for other servers.** Release its source under
  AGPL-3.0-or-later as well, and make it available to the people you distribute
  it to.
- **Selling a closed-source add-on.** This project's licensing does not
  accommodate that. Charging money for an AGPL work is expressly allowed;
  withholding the source from the people you give it to is not.

That is the project's stated position and not legal advice — nothing here has
been reviewed by a lawyer, and this paragraph cannot tell you what a court would
make of your particular case. [`LICENSE`](LICENSE) is the operative text; §0
defines a work "based on" the Program, §5 carves out aggregates, and §13 covers
use over a network. If the distinction matters to what you are building, take it
to someone qualified rather than to this file.
