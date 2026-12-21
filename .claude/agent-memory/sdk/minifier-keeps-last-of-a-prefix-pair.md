---
name: minifier-keeps-last-of-a-prefix-pair
description:
  lightningcss merges `-webkit-p`/`p` and keeps the one written last, so
  prefixed goes first; dev server does not minify, so only a build shows it
  (MICA-510)
metadata:
  type: project
---

# The minifier keeps the last of a prefix pair

Vite 8 minifies CSS with lightningcss at `chrome103`. A rule that writes both
`-webkit-backdrop-filter` and `backdrop-filter` comes out as one declaration:
whichever was written last. Unprefixed-first shipped only the `-webkit-` form,
which Chromium ignores, so no blur rendered anywhere in the built phone
(MICA-510, 2026-12-20). `pnpm dev` does not minify, so it looked right there.

**Why:** a prefix pair in its "natural" order fails silently, and only in the
built artifact. No text scan of the source catches it.

**How to apply:** write `-webkit-<p>` first and `<p>` last in any pair.
`sdk/backdropFilter.test.ts` runs all three stylesheets through the real
minifier. lightningcss does not resolve from `sdk/`: get it through
`createRequire(web/package.json).resolve('vite')`, and type the one call
locally, since `import('lightningcss')` types do not resolve from `sdk/` either.
Related: [[duration-utilities-lose-to-transition]].
