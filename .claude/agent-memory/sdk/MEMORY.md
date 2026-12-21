# sdk agent memory

One file per finding; this index is what loads. Read the file before relying on
its one-line summary. A change to the public surface that broke something no
suite here builds, or a permission row that disclosed more than its name, goes
in its own file and gets a line here.

- [Overloads and generic types](overloads-and-generic-types.md) — put the
  general overload last; a type-argument type has no shape (MICA-308)
- [Adding a published subpath](adding-an-sdk-subpath.md) — five places in
  publicSurface; in-tree aliases bypass `exports`; test via offline build
- [shared/ compiles under client and server](shared-compiles-under-client-and-server.md)
  — no `URL` there; `../sdk` filter runs shared tests twice
- [Typed store front doors](typed-store-front-doors.md) — loosest impl
  signature, conditional params still infer, TS 6/7 overload errors, strict
  add-on input
- [Tooling an add-on runs](tooling-an-addon-runs.md) — `checks/` is JS (no type
  stripping in node_modules); spread, not extend; stylelint misses `color-mix()`
- [Errors across the iframe wall](errors-across-the-iframe-wall.md) — encode in
  `fail`, rebuild in `remoteCall`, mirror in devMock; `crossWall` is the e2e
  test
- [Removing from index.ts is not a bump](index-barrel-removal-is-not-a-bump.md)
  — shell barrel is unpublished; edit the baseline with a comment, guard with
  `NEVER_EXPORTED`
- [A facet store's methods vanish in a frame](facet-store-methods-vanish-in-a-frame.md)
  — twin stores are bare `Readable`; feature-test, fall back to an answered
  member
- [Waiting on a first push](waiting-on-a-first-push.md) — a refused subscribe
  never replies; seed `undefined`, bound the wait; device switch rebuilds the
  frame
- [Adding a host facet](adding-a-facet.md) — eleven places; the
  `APP_SCOPED_FACETS` pin fails open if forgotten, so name it in a test
- [Props baseline misread inline types](props-baseline-misreads-inline-types.md)
  — fixed MICA-395; a new props form fails loud, add a fixture, never a row
- [A contract bump has runtime reach](contract-bump-has-runtime-reach.md) — old
  `sdkContract` refused, catalog URL moves, CHANGELOG `v<n>` needed
- [A string store's name is a label](string-store-name-is-a-label.md) — frame
  check is `origin === 'null'`, not `window.parent`; `service` not defaulted
- [Add-on hook types are narrower](add-on-hook-types-are-narrower.md) — rows are
  the wire not the surface; named export beats `export *`; own baseline arm
- [`$props<T>()` is not Svelte 5](props-type-argument-is-not-svelte-5.md) —
  4.7.7 rejects it and callers cascade; typecheck:sdk also checks web apps
- [axe visible text is text nodes](axe-visible-text-is-text-nodes.md) —
  aria-hidden, role=img, SVG text still count; `::before` content does not
  (MICA-404)
- [Gating a parent control from inside](gate-a-parent-control-from-inside.md) —
  capture listener on the `closest()` control; never gate a native button's
  keydown (MICA-405)
- [axe heading-order is relative](axe-heading-order-is-relative.md) — first
  heading always passes; a dialog title under a screen h1 is h2, not h3
  (MICA-406)
- [Relative time is a catalog](relative-time-is-a-catalog.md) — CEF 103 Intl
  narrow differs from Node's; `ui` locale edits dirty root `locales/` (MICA-412)
- [Twin `fn`'s `any` is load-bearing](twin-fn-any-is-load-bearing.md) —
  `never[]` breaks void members; the disable stays with its reason (MICA-420)
- [Gating an implicit hook](gating-an-implicit-hook.md) — in-tree add-on
  callers, three Store entries, changelog gate passes by accident (MICA-433)
- [A `Pick` parameter rejects an inline literal](narrowing-a-parameter-trips-excess-property.md)
- [Checker union order is not stable text](checker-union-order-is-not-stable.md)
- [Timing classes sort after `.transition*`](duration-utilities-lose-to-transition.md)
  — MICA-509; JS fallback timers in web/src are coupled to the durations
- [Minifier keeps the last of a prefix pair](minifier-keeps-last-of-a-prefix-pair.md)
  — prefixed first; only a build shows it; lightningcss via vite (MICA-510)
- [Signature arm sees return members](signature-arm-sees-return-members.md) —
  BASELINE_SIGNATURES caught a dropped `error` as "signature changed" (MICA-400)
- [The dev mock missed the NUI seam](dev-mock-missed-the-nui-seam.md) —
  createCrudStore bypasses the service facet; a stand-in must cover both
  (MICA-398)
- [Red proofs belong in a worktree](red-proof-in-shared-checkout.md) — an
  in-place break fails teammates' concurrent suite runs (MICA-445)
- [A schema contract output is an intersection](contract-output-is-an-intersection.md)
  — alias it readably, pin with mutual assignability, not Equal (MICA-521)
- [A linked template hides node_modules traps](linked-template-hides-node-modules-traps.md)
  — only the packed build sees Node refuse type stripping (MICA-461)
