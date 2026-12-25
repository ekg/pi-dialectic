# Architecture

`pi-dialectic` is a Pi extension plus a set of dependency-free TypeScript
modules. It couples to `pi-goal-x` only through documented, persisted
interfaces, so it stays testable without a model or a live goal session.

## Modules

| File | Responsibility |
| --- | --- |
| `src/index.ts` | Pi extension factory: commands, session lifecycle, model adapter, event subscription, startup recovery and watchdog. |
| `src/orchestrator.ts` | Durable state machine: start, reconcile, derivation, spawn, audit gate, completion, halt/fail, recovery. |
| `src/journal.ts` | `RunStore`: atomic `run.json`, `state.json`, append-only events, artifacts, atomic JSON writes, per-run file locks. |
| `src/fs-atomic.ts` | Atomic file replacement with fsync and safe JSON reads. |
| `src/config.ts` | Global/project settings merge, environment overrides, validation, run-config snapshotting. |
| `src/goal-ledger.ts` | Read-only parsing of `pi-goal-x` ledger JSONL, goal files, marker lookup, completion/audit ordering. |
| `src/goal-bridge.ts` | Host RPC client over `pi.events`: snapshot, goal-direct, focus, resume, goal event validation. |
| `src/objective.ts` | Dialectic marker format, goal objective envelope, discovery protocol, title/comparison helpers. |
| `src/discoveries.ts` | Discovery note parsing, fallback extraction from tasks/ledger/audit, prompt rendering. |
| `src/derive.ts` | Dialectician prompt, JSON parsing/validation, digest, model retries, deterministic fallback. |
| `src/report.ts` | Status, list, and markdown report formatting. |
| `src/paths.ts` | Storage path helpers and path-inside-root validation. |
| `src/types.ts` | Shared interfaces and schemas. |

## Data flow

```text
/dialectic <seed>
   -> Orchestrator.start
      -> RunStore.createRun (atomic run.json, activeRunId)
      -> goal bridge: action command goal-direct <marked objective with protocol>
      -> pi-goal-x creates goal, focuses it, kicks off continuation
      -> agent works; writes discoveries/stage-N.md
      -> agent calls update_goal(complete)
      -> pi-goal-x auditor runs in a separate session
      -> audit_result(approved) + goal_completed events/ledger
   -> Orchestrator handles goal_completed
      -> audit gate (approved, after completion_requested, not skipped, not module)
      -> extract discovery bundle from file + task evidence + audit + ledger
      -> derive next objective via dialectician model (or deterministic fallback)
      -> persist derivation and stage N+1 as `derived` (atomic)
      -> mark spawn_requested, call goal-direct
      -> bind goal id via RPC reply/event/marker scan -> `active`
      -> repeat until final stage -> complete + report.md
```

## State machine

Stage phases:

```text
derived -> spawn_requested -> active -> completed -> transitioning -> done
                 ^                              |
                 |                              +--> (last stage) complete
                 +-- recovery retries if no goal exists
```

A transition between stages is only attempted when the previous stage is
`completed`/`transitioning` and passes the audit gate. Intermediate derivation
is stored on the *next* stage record (`derivation`) and the *current* stage
record (`discoveries`); the journal never stores a half-written next objective.

## Concurrency

- A single async queue serializes orchestrator work (events, start, recovery,
  stop) within one extension instance so transitions cannot race.
- `RunStore.updateRun` holds a per-run file lock and performs a
  load-clone-mutate-atomic-save cycle with a monotonically increasing revision.
- `spawnStageInternal` holds a per-stage spawn lock across marker scan →
  `spawn_requested` reservation → `goal-direct` → binding, re-checking state
  after acquiring it. This makes creation idempotent across crashes, timeouts,
  and concurrent Pi sessions/processes in one workspace. Dead-pid lock files
  are reclaimed immediately.
- Terminal transitions write the report before atomically saving terminal
  status + `reportPath`; startup recovery repairs terminal runs missing a
  report or leaving a stale active id.
- The orchestrator never holds a lock across a model call.

## Compatibility boundary

`pi-dialectic` imports no private `pi-goal-x` modules. It relies on:

- `pi-goal:event:v1` emitted ledger events (frozen clones).
- `pi-goal:rpc:v1:request` / reply channels, with session-id verification.
- goal file JSON header + `# Goal Prompt` markdown format, active/archived
  naming, and `goal_events.jsonl`.
- `PI_GOAL_ROOT` / `pi-goal-x-settings.json` `goalsRoot`.
- marker substring matching in objective text.

This keeps the package installable independently and resilient to internal
`pi-goal-x` refactors as long as its documented host contract is preserved.
