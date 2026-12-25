# pi-dialectic Specification

## 1. Purpose

`pi-dialectic` is a Pi package that orchestrates an autonomous dialectical chain of
independently audited `pi-goal-x` goals.

A dialectic run starts from a seed objective. The first stage is executed as a
normal `pi-goal-x` goal. When that goal completes and its independent completion
auditor approves the completion, `pi-dialectic` extracts the discoveries produced
by the goal, derives a second objective from those discoveries, and creates a
second `pi-goal-x` goal without human intervention. The second goal is also
independently audited before the run can be considered complete.

The chain is configurable (`maxStages`, default `2`). Every transition is
durable, idempotent, and recoverable after a process crash, reload, or session
resume. Interruption during a transition must never duplicate a goal or require
the user to manually create the next goal.

The package is a standalone, installable Pi package. It has no runtime
dependency on private `pi-goal-x` modules: it integrates through `pi-goal-x`'s
documented event bus, host RPC, ledger JSONL, goal-file format, and persisted
state.

## 2. Non-goals

- Reimplementing goal execution, goal state, or the completion auditor. Those
  belong to `pi-goal-x`.
- Editing or bypassing `pi-goal-x` storage. Goal creation and focus changes go
  through `pi-goal-x`'s host RPC and therefore through its own validation and
  mutation boundary.
- Granting new permissions to the executing agent or its auditor.
- Hiding the fact that a goal was machine-created. Stage objectives contain an
  explicit, machine-readable dialectic marker and a discovery protocol.

## 3. Acceptance criterion

The decisive acceptance test is a real, non-mocked run in a Pi process:

1. A seed goal is created and executed by `pi-goal-x`.
2. The first goal is completed and approved by a real independent
   `pi-goal-x` audit (`audit_started` + `audit_result` with verdict `approved`,
   not `audit_skipped`).
3. The process is interrupted during the transition from the first goal to the
   second (after derivation is persisted or after the next goal is created but
   before the transition is marked complete).
4. The Pi process is restarted/resumed without a human creating the second goal
   or supplying a new objective.
5. `pi-dialectic` recovers the transition, creates or adopts the second goal
   exactly once, and the second goal runs to completion.
6. The second goal is independently audited and approved, and its objective is
   demonstrably derived from the discoveries of the first goal.
7. The run reaches `complete`, with durable artifacts recording the derivation,
   both attempts, and the recovery.

Unit and integration tests may use fakes for speed, but must not replace this
real end-to-end demonstration in the repository evidence.

## 4. Core concepts

### 4.1 Run

A `DialecticRun` is one dialectical chain stored at
`.pi/dialectic/runs/<runId>/run.json`.

Required fields:

- `version`: `1`
- `runId`: filesystem-safe unique id
- `title`: short label derived from the seed objective
- `createdAt`, `updatedAt`: ISO timestamps
- `revision`: monotonically increasing integer, bumped on every save
- `seedObjective`: user-provided seed objective
- `maxStages`: number of stages in the chain (`1..10`, default `2`)
- `requireAudit`: default `true`
- `settings`: snapshot of effective settings for the run
- `status`: `starting | running | transitioning | complete | halted | failed`
- `activeStage`: 1-based index of the current stage
- `stages`: array of `StageRecord`
- `recovery`: `{ count, lastAt?, notes: string[] }`
- `haltReason?`: human-readable reason for `halted`/`failed`
- `reportPath?`: workspace-relative path to the final report once complete

At most one run is active per project at a time. `state.json` stores
`{ activeRunId, updatedAt }`. Historical runs remain readable.

### 4.2 Stage

A `StageRecord` represents one `pi-goal-x` goal:

- `index`: 1-based stage number
- `baseObjective`: objective without the dialectic envelope
- `goalObjective`: full objective passed to `pi-goal-x` (marker + base objective
  + discovery protocol)
- `marker`: `<!-- pi-dialectic run=<runId> stage=<index> -->`
- `phase`: `derived | spawn_requested | active | completed | transitioning | done`
- `goalId?`: `pi-goal-x` goal id once bound
- `goalTitle?`, `goalCreatedAt?`, `goalCompletedAt?`
- `spawnAttempts`, `lastSpawnAt?`, `lastSpawnError?`
- `audit?`: latest settled audit result (`verdict`, `report`, `at`, ids)
- `auditSkipped?`: true when an `audit_skipped` event was observed
- `derivation?`: for stage N > 1, the derivation that created this stage
- `discoveries?`: discovery bundle captured when the stage completed
- `error?`: stage-local error

Stage phase semantics:

- `derived`: objective exists, not spawned yet.
- `spawn_requested`: a create request was attempted; outcome may be unknown due
  to interruption. Recovery must scan for an existing goal by marker before
  retrying.
- `active`: bound to an existing open goal.
- `completed`: the goal completed and passed the audit gate; waiting for
  transition/finalization.
- `transitioning`: derivation for the next stage is in progress.
- `done`: this stage is finished and, if not last, the next stage exists.

### 4.3 Dialectic marker and envelope

Every goal objective created by this package begins with a marker on its own
line:

```text
<!-- pi-dialectic run=<runId> stage=<index> -->
```

The marker enables idempotent reconciliation by scanning:

1. `pi-goal:event:v1` `goal_created` events,
2. active and archived goal files under the goals root,
3. the `pi-goal:rpc:v1` `snapshot` when available.

Because the marker is at the start, it survives the RPC snapshot's objective
truncation and is easy to find in ledger rows and goal files.

Unless disabled by configuration, the objective appends a discovery protocol:

```text
## Dialectic discovery protocol
Before requesting completion, write a concise discoveries note to:
`.pi/dialectic/runs/<runId>/discoveries/stage-<n>.md`

Use these headings:
## Findings
## Surprises
## Open questions

Record concrete facts, files, measurements, failures, and unresolved questions.
Cite that note in task evidence or the completion claim. Do not edit other
files under `.pi/dialectic/`.
```

The protocol must not contain `pi-goal-x` control phrases such as
`Verification contract:` or `Verify command:`, nor goal prompt markers.

### 4.4 Discovery bundle

When a stage completes, `pi-dialectic` captures a `DiscoveryBundle`:

- parsed sections from the stage discovery note (`findings`, `surprises`,
  `openQuestions`),
- completed task evidence and skipped-task reasons from the goal file,
- task completion evidence from the ledger,
- the latest audit report and verdict,
- counts and goal metadata.

If the agent omitted the discovery note, extraction falls back to task
evidence, audit report, and ledger events. The bundle is persisted as
`stage-<n>-discoveries.json` and rendered to `stage-<n>-discoveries.md`.

### 4.5 Derivation

Derivation turns a completed stage and its discovery bundle into the next
objective. The primary method is a model call using a dedicated "dialectician"
system prompt and structured JSON response:

- `title`: short stage title
- `thesis`: summary of what the completed stage established
- `discoveries`: concrete findings carried forward
- `tensions`: contradictions, limitations, surprises, or unresolved questions
- `synthesis`: how the next inquiry advances from the tensions
- `nextObjective`: a self-contained objective for the next goal (1-3 paragraphs,
  concrete deliverables, acceptance criteria)
- `rationale`: why the next objective follows from the discoveries

Validation requirements:

- `nextObjective` is non-empty, at least 80 characters, and not a normalized
  duplicate of the previous base objective.
- Model output cannot inject a dialectic marker; any `pi-dialectic` HTML
  comment is rejected or stripped.
- Lengths are bounded (objective ≤ 8,000 chars; other fields ≤ 4,000 chars).
- Malformed JSON is retried up to `maxDerivationAttempts` with a repair prompt.

If model derivation is unavailable or fails and
`allowDeterministicFallback` is `true`, a deterministic derivation is built from
the discovery bundle (findings + tensions + open questions). The derivation
record always states `method: "model" | "deterministic"` and preserves error
attempts. With fallback disabled, derivation failure marks the run `failed`
with a clear reason.

The derivation input digest (SHA-256 of canonical inputs) is stored for audit.

### 4.6 Goal bridge

`pi-dialectic` talks to `pi-goal-x` through the documented host RPC:

- Request channel: `pi-goal:rpc:v1:request`
- Reply channel: `pi-goal:rpc:v1:reply:<requestId>`
- Request shape: `{ v: 1, requestId, sessionId, method, params }`

Methods used:

- `snapshot`: read focused goal, open goals, auditor status, and session id.
- `action` `{ name: "command", id: "goal-direct", args: goalObjective }`: create
  and focus a goal, start its autonomous continuation, and return the new
  snapshot.
- `action` `{ name: "focus", goalId }`: restore focus during recovery when the
  goal is open but unfocused.
- `action` `{ name: "resume" }`: only when recovery policy explicitly resumes
  an active goal (not used to override a user pause by default).

Goal events are consumed from `pi-goal:event:v1`:
`{ v: 1, event }`, emitted by `pi-goal-x` for every ledger event.

The bridge must correlate replies by unique request id, enforce a timeout
(default 10 seconds), reject malformed replies, and never trust a reply from a
different session id. A timed-out create is treated as **unknown**, not failed;
recovery scans by marker before any retry.

### 4.7 Audit gate

A stage is eligible for transition only when:

- the ledger contains a `goal_completed` event for the stage goal, or the goal
  file/record is complete and archived, AND
- when `requireAudit` is true:
  - the latest settled completion audit is `audit_result` with
    `verdict: "approved"`,
  - there is no `audit_skipped` after the completion request, and
  - the approval is not from a module-approved bypass (provider `module`).
    Only an independent model audit satisfies the gate.

If a goal completed without a qualifying audit, the run halts with
`haltReason: "unaudited completion"` (or `"audit disapproved"`/missing). No next
goal is created. Disapproved audits leave the goal open in `pi-goal-x` and
`pi-dialectic` simply waits for a later approved completion.

### 4.8 Transition state machine

For a completed stage `N < maxStages`:

1. Capture discoveries and persist them.
2. Call the dialectician model (or deterministic fallback).
3. Persist derivation (`stage-N-derivation.json`, `stage-N+1-objective.md`),
   create stage `N+1` in phase `derived` with the next objective and marker,
   and mark stage `N` phase `done`. This is one atomic `run.json` save.
4. Record phase `spawn_requested` and increment `spawnAttempts` before calling
   `goal-direct`.
5. Call `goal-direct` with the stage objective.
6. Bind the resulting `goalId` (from RPC snapshot, event, or marker scan), set
   phase `active`, clear `transitioning` status, and persist.

Crash points:

- After step 3 (objective derived, no goal): recovery sees stage `N+1` phase
  `derived` and spawns it.
- After step 4 (spawn requested, no goal): recovery scans by marker, finds no
  goal, retries create once with the same persisted objective.
- After step 5 (goal exists, journal still `spawn_requested`): recovery scans by
  marker, adopts the existing goal without creating a duplicate.

All saves are atomic (temp file + fsync + rename). Critical mutations are
serialized with a per-run lock.

### 4.9 Recovery

Recovery runs automatically on `session_start` (asynchronously after handlers
return, with retry until the `pi-goal-x` RPC is available), after
`agent_settled`, when goal events indicate completion/archive, via a low-cost
watchdog while a transition is pending, and on `/dialectic-resume`.

For every non-terminal run:

1. Reload `run.json` and the current ledger.
2. Refresh audit/completion fields for each bound stage from the ledger and
   goal files.
3. Bind unbound stages by scanning markers in ledger, goal files, and snapshot.
4. If the active goal is open but unfocused, restore focus; do not override an
   explicit user pause without opt-in.
5. If a stage completed and satisfies the audit gate, advance the transition.
6. If the stage goal vanished without completion/abort, mark the run failed
   rather than silently spawning a duplicate.
7. If an unbound stage was already spawned, adopt it; otherwise continue from
   its persisted phase.
8. Increment `recovery.count`, record a note, and append a run event.

Recovery must be idempotent: running it repeatedly produces the same state and
never creates a second goal for the same stage.

### 4.10 Completion and report

When the final stage completes and passes the audit gate, the run becomes
`complete`, `activeRunId` is cleared, and `report.md` is written containing:

- run title, id, timestamps, status,
- the chain of stages with base objectives, goal ids, audit verdicts/reports,
- derivation summaries and rationales,
- recovery events,
- links to artifacts.

A `/dialectic-report [runId]` command prints this report.

## 5. Settings

Settings files (project overrides global, one leaf at a time):

- Global: `<pi agent dir>/pi-dialectic-settings.json` (default
  `~/.pi/agent/pi-dialectic-settings.json`)
- Project: `.pi/pi-dialectic-settings.json`

Schema:

```json
{
  "$schema": "./docs/settings.schema.json",
  "maxStages": 2,
  "requireAudit": true,
  "discoveryProtocol": true,
  "allowDeterministicFallback": true,
  "maxDerivationAttempts": 2,
  "transitionDelayMs": 75,
  "dialectician": {
    "provider": "lunaroute",
    "model": "glm-5.3",
    "thinkingLevel": "high"
  }
}
```

- `maxStages`: integer 1..10, default 2.
- `requireAudit`: boolean, default true.
- `discoveryProtocol`: boolean, default true.
- `allowDeterministicFallback`: boolean, default true.
- `maxDerivationAttempts`: integer 1..4, default 2.
- `transitionDelayMs`: integer 0..5000, default 75.
- `dialectician.provider/model/thinkingLevel`: optional explicit model choice.
  If omitted, the active session model is used. If only a model is given, it
  must resolve unambiguously. Selection is also available per session via
  `/dialectic-model`, per run via `/dialectic --model ...`, and via the agent
  tools `dialectic_configure` / `dialectic_start`.
- Environment overrides for automation:
  `PI_DIALECTIC_MAX_STAGES`, `PI_DIALECTIC_REQUIRE_AUDIT`,
  `PI_DIALECTIC_ALLOW_DETERMINISTIC_FALLBACK`,
  `PI_DIALECTIC_DIALECTICIAN_PROVIDER`, `PI_DIALECTIC_DIALECTICIAN_MODEL`,
  `PI_DIALECTIC_DIALECTICIAN_THINKING`.

Invalid values are ignored with a warning diagnostic; the rest of the file
still applies. Settings are snapshotted into each run at creation.

`goalsRoot` discovery for ledger/goal-file scanning: `PI_GOAL_ROOT` env, then
`pi-goal-x-settings.json` `goalsRoot` (project then global), then
`<cwd>/.pi/goals`.

## 6. Commands

- `/dialectic <objective>` (alias of `/dialectic-start`): start a dialectic run.
  Supports optional leading `--stages N`, `--model provider/model[:thinking]`,
  `--provider P`, `--thinking LEVEL`, `--worker provider/model[:thinking]`, and
  `--auditor provider/model[:thinking]` flags. Refuses if an active run exists.
- `/dialectic-start <objective>`: start a run (same flags as `/dialectic`).
- `/dialectic-model [provider/model[:thinking]]`: show or set the dialectician
  model for the current session; `--project` or `--global` persists to settings
  files, `--thinking LEVEL` overrides thinking, and `--reset` clears.
- `/dialectic-worker [provider/model[:thinking]]`: show or set the active Pi
  session (worker/executor) model.
- `/dialectic-auditor [provider/model[:thinking]]`: show or set the independent
  pi-goal-x auditor model (project pi-goal-x settings by default; `--global`
  optional; `--reset` clears the auditor model keys).
- `/dialectic-status`: show active and recent run status, stage phases, goal
  ids, audit verdicts, and recovery counts.
- `/dialectic-list`: list runs.
- `/dialectic-resume [runId]`: run recovery immediately.
- `/dialectic-stop [runId]`: halt orchestration without deleting or archiving
  the underlying goal.
- `/dialectic-report [runId]`: print the run report.

Commands never block waiting for the underlying goal to finish.

## 7. Persistence layout

```text
.pi/dialectic/
├── state.json                         # { activeRunId, updatedAt }
├── .locks/<runId>.lock                # short-lived per-run lock
└── runs/<runId>/
    ├── run.json                       # authoritative run state
    ├── events.jsonl                   # append-only run event log
    ├── discoveries/
    │   └── stage-<n>.md               # agent-authored discovery note
    ├── stage-<n>-discoveries.json
    ├── stage-<n>-discoveries.md
    ├── stage-<n>-derivation.json
    ├── stage-<n>-objective.md
    ├── report.md
    └── recovery.md
```

The run directory is created before goal creation so the agent's discovery note
path always exists and is writable.

## 8. Security and safety

- The package runs with the same permissions as Pi, like every extension.
- It does not sandbox the agent or auditor; `pi-goal-x`'s auditor is separate
  but not a sandbox.
- Artifact paths are validated to stay inside the run directory; traversal and
  symlink escapes are rejected.
- Model-produced objectives are treated as untrusted text: marker injection is
  rejected/stripped, length is bounded, and `pi-goal-x` control phrases are not
  added by `pi-dialectic`.
- The audit gate fails closed: unaudited, skipped, module-bypassed, or rejected
  completions never trigger an automatic next goal.
- `/dialectic-stop` records intent durably; a stopped run is not resumed by
  recovery.

## 9. Testing

- Unit tests cover settings, atomic writes, run store locking/torn files, goal
  ledger/file parsing, marker parsing, discovery extraction, derivation parsing
  and fallback, RPC correlation/timeouts, orchestrator state transitions, and
  recovery from every crash point.
- The real end-to-end test runs a Pi process in RPC mode with the
  `pi-dialectic` extension and global `pi-goal-x`, uses a real model for both
  goals and both independent audits, kills the process at a transition crash
  point, restarts it, and verifies:
  - two distinct goal ids exist,
  - both have independent `audit_result approved`,
  - the second objective is derived from stage-1 discoveries,
  - exactly one goal exists per stage (no duplicate spawn),
  - recovery count is at least 1,
  - final run status is `complete`.

The evidence for the real acceptance run is stored under `evidence/` with the
ledger, goal files, run state, discovery notes, derivations, and logs.

The real demo uses a test-only extension fault-injection environment variable,
`PI_DIALECTIC_TEST_CRASH_AFTER=<after-derive|after-spawn|after-stage-complete>`,
which sends `SIGKILL` to the Pi process at the selected transition point. It is
never set in normal operation. `PI_DIALECTIC_MODEL_TIMEOUT_MS` (default 180000)
optionally bounds a dialectician model call.
