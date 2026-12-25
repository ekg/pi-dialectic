# Recovery Design and Failure Points

## Durable invariants

1. `run.json` is the single source of truth for a run. It is written atomically
   (unique temp file in the same directory, file fsync, rename, parent fsync)
   on every state change.
2. A goal for stage `n` is created only after its objective, marker, and
   derivation are durably persisted in `run.json`.
3. Every created goal objective begins with
   `<!-- pi-dialectic run=<runId> stage=<n> -->`. Recovery searches for this
   exact marker in active goal files, archived goal files, the goal ledger, and
   the `pi-goal-x` host snapshot before retrying any create.
4. The audit gate fails closed: a completion that is unaudited, skipped,
   module-approved, or disapproved never causes an automatic next goal.
5. A stopped (`halted`) or failed run is terminal and is never auto-resumed.
6. Goal creation is serialized by a per-stage spawn lock
   (`.pi/dialectic/.locks/<runId>.spawn-<stage>.lock`) held across
   marker scan, reservation, `goal-direct`, and binding. A waiting instance
   re-checks `run.json` and markers after acquiring the lock, so two Pi
   sessions/processes in one workspace cannot create two goals for one stage.
   Locks whose holder pid is dead are reclaimed immediately on recovery.
7. Terminal transitions write `report.md` for the projected terminal state
   before atomically saving terminal status + `reportPath`, then clear the
   active run id. Startup/recovery repairs terminal runs left with a missing
   report or stale active id.

## Crash points

### 1. After derivation, before create (`stage N+1` phase `derived`)

`advanceTransition` atomically saves the next stage as `derived`, writes
`stage-N-derivation.json` and `stage-N+1-objective.md`, and only then calls
`goal-direct`. If the process dies before the RPC call, recovery sees the last
stage as `derived`, finds no marker match, and creates the goal once.

### 2. Create request in flight (`stage N+1` phase `spawn_requested`)

The attempt counter and phase are saved *before* the RPC request. On recovery:

1. scan for the marker in files/ledger/snapshot;
2. if found, adopt that goal id in place;
3. if not found, retry create (until a bounded attempt limit), always scanning
   again before each attempt.

A timeout is an unknown outcome, not a failure: the bridge error path also
scans for the marker before recording an error. All of this runs under the
per-stage spawn lock so concurrent sessions in the same workspace cannot both
create a goal for the same stage.

### 3. Goal created, journal not yet updated (`spawn_requested`, goal exists)

This is the fault-injection point `after-spawn`. Recovery finds the marker in
the goal file/ledger and calls `bindExistingGoal`, which sets the goal id,
`active`, `running`, and creates the next stage discovery template. The create
call count stays at one per stage.

### 4. Goal completed, journal not yet transitioned

On `session_start`, `agent_settled`, lifecycle events, and watchdog passes,
recovery refreshes each bound stage from the ledger and goal file:
`latestCompletionAudit` finds the eligible audit after the latest
`completion_requested`, and `goal_completed` or a complete goal file marks the
stage `completed`. The normal audit gate and transition then run.

### 5. Interrupted dispatch paused the goal

`pi-goal-x` pauses a goal on restore when the previous scheduler phase was
`claimed`, `running`, or `interrupted`, with `stopReason: "agent"` and
`pauseReason` containing "Previous autonomous execution was interrupted".
`pi-dialectic` detects that exact condition from the goal file or ledger, only
when the goal belongs to an active dialectic stage. If the goal is unfocused it
calls the `focus` RPC action, then `resume` (`goal-resume`) to renew the
allowance and continue autonomously.

A normal user pause (`stopReason: "user"`, no interrupted pause reason) is
never auto-resumed.

### 6. Goal disappeared or was aborted

If the goal file is gone, no completion exists, and the ledger contains
`goal_aborted`, the run becomes `failed` with the abort reason. If a bound goal
disappears with no completion and no abort, the run also fails rather than
spawning a duplicate objective.

## Idempotence

Recovery can run repeatedly. Marker adoption is unique per run/stage marker;
a stage that is already bound is skipped; terminal runs are ignored; and
`spawnStageInternal` checks for an existing marker match before every create.

## Evidence

Run-level evidence is stored in:

- `run.json`: stage phases, goal ids, derivations, discoveries (including the
  final stage's), recovery count and notes, halt reason, report path.
- `events.jsonl`: semantic events such as `run_created`,
  `goal_spawn_requested`, `goal_spawned`, `stage_goal_completed`,
  `audit_recorded`, `discoveries_captured`, `derivation_completed`,
  `recovery`, `run_completed`, `run_halted`, `run_failed`, `run_stopped`.
- `recovery.md`: human-readable numbered recovery notes.
- `report.md`: final report with stage objectives, audits, derivations, and
  artifact links.

## Testing crash recovery

Unit tests inject a `crashHook` that throws at `after-derived` or `after-spawn`
to leave the journal in the exact pre/post state without killing the test
runner. The real acceptance demo sets `PI_DIALECTIC_TEST_CRASH_AFTER=after-derived`
(or `after-spawn`) on the first Pi process, which causes the extension to send
itself `SIGKILL` at that point. The harness then restarts Pi on the same
session with no new prompt; `session_start` recovery finishes the transition.
