# verify's real-MariaDB gates: timings and flags

Measured 2026-12-26 on the desktop, warm `mariadb:11` image: `test:schema` 9s,
`test:endpoints` 16s, `test:migrations` 30s, all three at once 41s. The database
is in memory (`--tmpfs`) in both harnesses and in CI: on a disk, migrations took
300s here and 580s in CI, all of it InnoDB syncing tables. `pnpm verify` runs
the first two when Docker answers (or `MICA_DB_*` is set) and prints NOT RUN
otherwise; migrations needs `--migrations`. CI's `verify` job passes `--no-db`
because its `schema` and `endpoints` jobs already run them.

**How to apply:** a new real-DB gate goes in `DB_GATES` in
`scripts/lib/db-gates.js`, and `server/__tests__/verifyDbGates.test.ts` holds
the wiring. Re-measure before moving migrations out of opt-in.
