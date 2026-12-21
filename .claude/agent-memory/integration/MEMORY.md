# integration agent memory

One file per finding; this index is what loads. A trap a harness met that passed
every suite, or a stand-in that answered differently from the real thing, goes
in its own file and gets one line here: the link, its title stating the trap.
The detail lives in the file, so read it before relying on the title. No summary
after the link — `lane-protocol` has why. The `server` agent's index holds the
server traps these harnesses judge; read it too.

- [micaOS's own start-up passes race in-server scenarios](boot-passes-race-in-server-scenarios.md)
- [A test-schema variant is one long scope](test-schema-variants-are-one-scope.md)
- [A whole-database diff flakes on second-resolution timestamps](whole-db-diff-flakes-on-timestamps.md)
- [The endpoint harness runs every server timer on the wall clock](harness-timers-are-wall-clock.md)
- [Stand-in diagnostics printed to the console break captured-line checks](diagnostics-go-to-a-file-not-the-console.md)
- [Breaking one predicate of a refusal can leave the matrix green](break-every-predicate-the-refusal-rests-on.md)
- [A red-proof break in the shared tree runs under every lane, and pkill reaches theirs](shared-tree-breaks-hit-other-lanes.md)
- [A worktree copied from the shared tree catches other lanes mid-edit](worktree-snapshots-catch-lanes-mid-edit.md)
- [An EXPECTED_FAILURE_LINES entry also moves the pin in logGate.test.ts](expected-failure-lines-are-pinned.md)
- [A claim taken and handed back leaves only updated_at](a-claim-handed-back-leaves-only-updated-at.md)
