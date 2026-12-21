---
name: contract-output-is-an-intersection
description:
  A real-schema contract output prints as ObjectOutput/MicaSchema internals in a
  facet signature and is never strictly Equal to a flat literal; alias it and
  pin with mutual assignability (MICA-521)
metadata:
  type: project
---

# A contract output is an intersection, so pin it by assignability

`ActionOutput<typeof contract, 'x'>` reads cleanly only for a
`responseType<T>()` output, as reports' `loadReportVersions` does. For a real
`s.union`/`s.object` output (MICA-521's `buy`), the type is
`ObjectOutput<{ ok: MicaSchema<false>; ... }>`. That text lands in
`BASELINE_SIGNATURES` and in an author's hover, and it would read as "signature
changed" whenever `shared/schema.ts` is refactored.

- **Write the outcome out** in `sdk/vocabulary/<facet>.ts`, the way
  `SendMoneyOutcome` is, and use that alias in `facets.ts`. Re-export it from a
  barrel only if an add-on can reach the member. Re-exporting it is a new type
  export, and that is a one-way door.
- **Pin it to the contract with mutual assignability**:
  `[A] extends [B] ? ([B] extends [A] ? true : false) : false`. The strict
  `<T>() => T extends A` Equal is always false here, because `ObjectOutput` is
  an intersection (required keys `&` optional keys). It failed `typecheck:sdk`
  at the assertion, which at least shows the line is checked.

Related: [[signature-arm-sees-return-members]],
[[add-on-hook-types-are-narrower]].
