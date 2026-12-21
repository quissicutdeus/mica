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
