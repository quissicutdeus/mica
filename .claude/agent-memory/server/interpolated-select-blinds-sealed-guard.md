---
name: interpolated-select-blinds-sealed-guard
description:
  Replacing a literal `SELECT *` over a sealed table with `${helper()}` hides
  the statement from encryptedColumns.test's MICA-165 guard; keep the `*`
  literal
metadata:
  type: project
---

# An interpolated select list blinds the sealed-column guard

`encryptedColumns.test.ts` finds a sealed read by the text `SELECT *` / `m.*`
next to a literal table. MICA-512 first wrote Mail's read as
`SELECT ${this.selectList()} FROM mica_mail`: every suite stayed green except
the guard's "stale allowlist" check, because the statement had gone invisible,
not because it was fixed.

**How to apply:** over a literal table, keep the star in the text and add after
it (`SELECT *, ${instantAs('created_at')}, …`). Use an interpolated helper only
where the table is already interpolated (`${this.tableName}`), which the guard
never saw anyway. See [[oxmysql-timestamps-are-epoch-ms]].
