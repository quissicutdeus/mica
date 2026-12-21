# A run the supersede check cancelled, as Forgejo's API shows it

Found 2026-12-20, writing the supersede handling in `scripts/watch-ci.sh`.

A run that `scripts/superseded.sh` cancels ends `cancelled`, and so does its
`Supersede check` job: the script cancels its own run from inside the job and
then sleeps, so the job never reaches `success`. Do not require the job to have
succeeded.

The proof is the job's log: `GET repos/<o>/<r>/actions/jobs/<job id>/logs` (the
`runs/<id>/jobs/<id>/logs` form is a 404). Lines keep the workflow command
verbatim after a timestamp, e.g.
`<ts> ::notice::Superseded by run #804 (50a57d6), ...` — `#N` is
`index_in_repo`, not the run id. Job ids come from
`GET repos/<o>/<r>/actions/runs/<run id>/jobs` (a bare array, `name` is the
job's display name).

**Trap:** runs cancelled by hand before 6a6a2edb (e.g. 1871, 1878 on dev) have
no `Supersede check` job at all, yet a newer push run on dev exists for each.
"No such job" must not fall back to "a newer push exists": that fallback called
both superseded on the first live run of the new `watch-ci.sh`. Fall back only
when a request fails.

**How to apply:** when touching `scripts/watch-ci.sh` or anything that reads a
cancelled run, test against runs 1871/1878 live — they are the hand-cancel case.
