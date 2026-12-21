---
name: linked-template-hides-node-modules-traps
description:
  A template build against a symlinked sdk/ hides what only a real install hits;
  the packed build found Node refusing to type-strip under node_modules
  (MICA-461)
metadata:
  type: project
---

# A linked template hides what a real install hits

`web/src/lib/addonTemplate.test.ts` links `node_modules/@mica/sdk` to this tree.
Node follows the link to a realpath outside `node_modules`, so everything works.
MICA-461's `sdk/packedTemplate.test.ts` unpacks `pnpm pack`'s tarball into a
real `node_modules` instead. Its first run (2026-12-20) showed the template's
`loadPermissionScan` loading `permissions.ts` with Node's native `import()`,
which fails with "Stripping types is currently unsupported for files under
node_modules". So every out-of-tree author's `vite build` was broken, and no
suite could see it. The template now loads both files through Vite's
`runnerImport`, the same call it uses for `catalog.ts`, and the packed test
guards it.

**Why:** "works against the tree" is not "works installed". The difference is
the path, not the files.

**How to apply:** for anything an author's toolchain reads at build or config
time, prove it from the packed test, not the linked one.
`sdk/lib/permissionScan.test.ts` imports from the tree, so it can't see this.
Related: [[tooling-an-addon-runs]], [[adding-an-sdk-subpath]].
