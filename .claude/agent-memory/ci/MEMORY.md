# ci agent memory

One file per finding; this index is what loads. Read the file before relying on
its one-line summary. A runner, cache or host that behaved differently from what
its workflow file says goes in its own file and gets a line here. A lesson every
lane needs goes to `lane-protocol` instead.

- [Playwright 1.64 breaks cef-floor](playwright-1-64-breaks-cef-floor.md) — stay
  on 1.63.x until the floor Chromium is 105 or newer
- [mariadb init server answers the socket](mariadb-image-init-server-answers-the-socket.md)
  — probe DB readiness over TCP; the socket passes ~35 ms, then a 1–2 s gap
- [A plain-string Quadlet HealthCmd needs a shell](podman-healthcmd-string-needs-a-shell.md)
  — the scratch demo image never turns healthy; use the JSON exec form
- [Splitting a test file hides typos](splitting-a-test-file-trap-list.md) —
  oxlint misses undefined names, a failed beforeAll reads as skipped, and the
  lane Bash guard's limits
- [verify DB gate timings](verify-db-gate-timings.md)
- [Forgejo queues every run](forgejo-queues-every-run-superseded-job.md) —
  build-test.yml `supersede` job cancels older push runs; new jobs must need it
- [A superseded run, as the API shows it](superseded-run-shape.md) — job ends
  cancelled; proof is the job log; hand-cancelled 1871/1878 have no such job
- [A Renovate package-name rule also holds npm aliases](renovate-package-rule-holds-npm-aliases.md)
- [An overrides edit makes an offline pnpm install fail](pnpm-overrides-edit-defeats-offline-install.md)
- [svelte-check --tsgo needs a content mapper and caches in .svelte-check](svelte-check-tsgo-needs-a-content-mapper.md)
- [A hook payload names the agent](hook-payload-names-the-agent.md) — lead vs
  teammate vs subagent fields; settings.local hooks hot-reload; a headless probe
  hits permissions first
