---
name: iso-cutoff-fails-only-in-strict-mode
description:
  A toISOString() value bound against a timestamp column errors only under
  MariaDB strict mode; the real-DB prune check ran non-strict, so the bug passed
  every suite
metadata:
  type: project
---

# An ISO cutoff against a timestamp fails only in strict mode

Binding `new Date().toISOString()` (`2026-11-02T07:28:13.162Z`) against a
`timestamp`/`DATETIME` column is ERROR 1292 in an `UPDATE`/`INSERT` under
MariaDB 11's default sql_mode (`STRICT_TRANS_TABLES`). Under `sql_mode=''` it is
only a warning, and a `SELECT` only warns in either mode.
`NotificationsRepository.pruneStale` did this, so on a live server it never
expired anything (found 2026-12-02, fixed to
`created_at < NOW() - INTERVAL ? DAY`).

**Why it survived:** `test:endpoints` logged the failure from the catch in
`onResourceStart` and still passed; `test:migrations`' prune scenario sets
`sql_mode = ''` for its "held before apply" case, where the ISO string goes
through.

**How to apply:** a datetime cutoff is the database's clock —
`NOW() - INTERVAL ? DAY` with the count bound, as `contentRetention.ts` does —
never a JS-built string (TZ also differs between FXServer and the session).
Prove a new datetime bind by replaying the captured SQL on a throwaway MariaDB
in its default strict mode ([[replay-captured-sql-on-mariadb]]). Varchar
`read_at`/`cleared_at` holding ISO strings are fine.
