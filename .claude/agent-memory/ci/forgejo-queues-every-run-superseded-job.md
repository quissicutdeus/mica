# Forgejo queues every run, so build-test.yml cancels the old push itself

Forgejo's `cancel-in-progress` does not stop queued runs (kiddle measured: of
three, the second still ran). build-test.yml therefore has a `supersede` job
(`scripts/superseded.sh`, copied from kiddle's superseded action) that every
other job `needs`; it cancels the run only when a newer push run of the same
workflow exists on the same branch (dev or main).

The older run never reaches a deploy, because the cancel happens before any
other job starts. The job has no job-level `if`, since a needed skipped job
skips every dependent; the steps carry the `if` instead.

A new job in build-test.yml must `needs: supersede`
(`server/__tests__/superseded.test.ts` checks it). The check runs once, at run
start: a run already going when a newer push lands is not stopped. Only provable
live, by two quick pushes to dev; the run list's `workflow_id` is the file name
and `prettyref` the branch.

`github.run_id` is empty when Forgejo works out a `concurrency` group, so a
group built on it is one shared group and every run in it waits its turn (every
push and manual run did, until 2026-12-27). Build it from the event, the pull
request number or `github.sha`.
