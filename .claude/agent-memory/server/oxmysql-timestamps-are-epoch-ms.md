---
name: oxmysql-timestamps-are-epoch-ms
description:
  oxmysql's typeCast answers every timestamp/datetime as epoch milliseconds of
  the session wall time parsed in the FXServer zone; fixtures with strings or
  Dates hid that the inbox cursor never paged in game (MICA-489)
metadata:
  type: project
---

# oxmysql answers a timestamp as a number, and the number is zone-skewed

`vendor/oxmysql/src/utils/typeCast.ts` (v2.14.3) turns DATETIME/TIMESTAMP into
`new Date(field.string()).getTime()`: epoch ms of the **session's** wall time
parsed in the **process's** zone. Never a string, never a `Date`, whatever
`dateStrings` says. `scripts/lib/oxmysql-shim.js` does the same.

`toSqlDateTime` read only strings and Dates, so the inbox `nextCursor` was null
on every real server — no inbox paged past page one (found 2026-12-20; the
ticket only suspected a zone drift). Every unit fixture fed strings or Dates.

**How to apply:** a fixture standing in for an oxmysql row gives timestamps as
numbers. A keyset or comparison on a time is done by the database on
`UNIX_TIMESTAMP(<timestamp column>)` (the stored instant, no zone applied — take
it per column, before any `COALESCE`) and bound as epoch seconds; never round-
trip a column's wall time through JS. Prove it on a throwaway MariaDB with the
session and `TZ` both off UTC, including a DST fall-back hour
([[replay-captured-sql-on-mariadb]], [[iso-cutoff-fails-only-in-strict-mode]]).

**Since MICA-512 (2026-12-21)** every read takes the instant:
`instantAs`/`columnList`/ `allColumns` in `server/lib/instants.ts`,
`Repository.selectList`, and the guard `server/__tests__/instants.test.ts`.
`SELECT *, <instant> AS created_at` works because real mysql2 keeps the
**later** same-named key (proved with oxmysql's `supportBigNumbers` options,
text and prepared; still a JS `number`). Time columns are found **by
declaration**, never by name: `mica_notifications.read_at` is a varchar. Don't
"fix" a read whose value is bound back as a `Date` (the importer) or
byte-compared (`versions.ts`) on its own: there the raw skew cancels, or the
compare breaks. `FROM_UNIXTIME(?/1000)` into a timestamp keeps the exact instant
through both DST edges (12.3).
