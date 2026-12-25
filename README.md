# pi-dialectic

Autonomous dialectical chains of independently audited [`pi-goal-x`](https://pi.dev/packages/pi-goal-x) goals.

`pi-dialectic` starts a seed goal as a normal `pi-goal-x` goal. When that goal
completes and its independent completion auditor approves it, `pi-dialectic`
extracts the goal's discoveries, derives the next objective from them, and
creates the next `pi-goal-x` goal without human intervention. The next goal is
also independently audited. The transition is durable and recovers from process
crashes, reloads, and session resumes without duplicating goals.

The complete design and acceptance contract is in [`pi-dialectic.md`](./pi-dialectic.md).

## Requirements

- Pi `>= 1.11` (the extension uses documented host RPC and events).
- `pi-goal-x` installed and enabled (global `pi install npm:pi-goal-x` is the
  usual setup).
- Node `>= 22.19` (Node 26 runs the TypeScript sources directly).

## Install

From GitHub:

```bash
pi install git:github.com/ekg/pi-dialectic
```

From npm (when published):

```bash
pi install npm:pi-dialectic
```

From a local checkout:

```bash
pi install ./pi-dialectic
```

For a one-off test without changing settings:

```bash
pi -e ./src/index.ts
```

Verify that both packages are configured:

```bash
pi list
```

## Quick start

In a trusted Pi session with `pi-goal-x` loaded:

```text
/dialectic Discover why the cache produces cross-tenant collisions and fix the cause.
```

Or choose a chain length and dialectician model in the opening prompt:

```text
/dialectic --stages 3 --worker lunaroute/glm-5.3 --model lunaroute/deepseek-4.1-flash-1214:high --auditor lunaroute/glm-5.3:medium Investigate the flaky test, resolve its root cause, and harden the suite.
```

You can also choose models with:

- `/dialectic-model <provider/model[:thinking]>` — session override for subsequent runs
- `/dialectic-model --project <provider/model[:thinking]>` — save to project settings
- `/dialectic-model --global <provider/model[:thinking]>` — save to global settings
- `/dialectic-model --reset` (or `--project --reset` / `--global --reset`) — clear
- `/dialectic-worker <provider/model[:thinking]>` — switch the active Pi session (worker) model
- `/dialectic-auditor <provider/model[:thinking]>` — set the independent pi-goal-x auditor model (project by default, `--global` optional, `--reset` to clear)
- Agent tools `dialectic_configure` (roles: `dialectician`, `auditor`, `worker`) and `dialectic_start` (optional `worker`, dialectician, and `auditor` models) — when you ask the agent to choose models or start a dialectic

What happens next:

1. `pi-dialectic` creates a `pi-goal-x` goal for stage 1 with a dialectic marker
   and a short discovery protocol in its objective.
2. The agent works; `pi-goal-x` auto-continues as usual.
3. When the agent claims completion, `pi-goal-x`'s independent auditor inspects
   the workspace and approves or rejects the claim.
4. On an approved completion, `pi-dialectic` captures the stage's discoveries
   (from `.pi/dialectic/runs/<runId>/discoveries/stage-<n>.md`, task evidence,
   ledger events, and the audit report), asks a dialectician model for the next
   objective, persists the derivation, and calls `goal-direct` via `pi-goal-x`
   host RPC to create and start stage 2.
5. Stage 2 is audited the same way. When the last stage passes its audit, the
   run is marked `complete` and a report is written.

If the completion was unaudited, skipped, module-bypassed, or rejected, no next
goal is created. The run halts on an ineligible completion and waits for a
later approved completion on a rejection.

## Commands

| Command | Purpose |
| --- | --- |
| `/dialectic <objective>` | Start a run (`--stages N` optional, default 2). |
| `/dialectic-start <objective>` | Same as `/dialectic`. |
| `/dialectic-model [provider/model[:thinking]]` | Show/set the dialectician model for this session; add `--project`/`--global` to persist, `--reset` to clear. |
| `/dialectic-worker [provider/model[:thinking]]` | Show/set the worker/executor model (active Pi session model). |
| `/dialectic-auditor [provider/model[:thinking]]` | Show/set the independent pi-goal-x auditor model (project default; `--global`, `--reset`). |
| `/dialectic-status` | Show active run, dialectician, stage phases, goal ids, audit verdicts, recoveries. |
| `/dialectic-list` | List runs in this workspace. |
| `/dialectic-resume [runId]` | Run durable recovery immediately. |
| `/dialectic-stop [runId]` | Stop orchestration without deleting the underlying goal. |
| `/dialectic-report [runId]` | Print the final or current run report. |

## Recovery and interruption

Every state change is written atomically to
`.pi/dialectic/runs/<runId>/run.json` (temp file + fsync + rename) and guarded
by a per-run file lock. Before creating a goal, the objective is persisted in
the run state together with a marker:

```html
<!-- pi-dialectic run=<runId> stage=<n> -->
```

The marker lets recovery find an already-created goal in:

- active and archived `pi-goal-x` goal files,
- the append-only goal ledger (`goal_events.jsonl`),
- the `pi-goal-x` host RPC snapshot.

Recovery runs automatically on `session_start` (twice shortly after startup so
`pi-goal-x`'s own session restoration has settled), after `agent_settled`, on
goal lifecycle events, and through a low-cost watchdog while a run is active.

Crash scenarios covered:

- **After derivation, before goal creation:** the next stage is persisted as
  `derived`; recovery creates it exactly once.
- **After goal creation, before the journal is updated:** recovery scans the
  marker, adopts the existing goal, and does not create a duplicate.
- **Create RPC timeout / unknown outcome:** recovery scans markers before any
  retry.
- **Goal paused by `pi-goal-x` because a dispatch was interrupted:** recovery
  focuses and resumes the dialectic goal (only when the pause reason is the
  interrupted-dispatch reason, never a user pause).
- **Goal disappeared without completion/abort:** the run fails instead of
  silently creating duplicates.

The recovery history is recorded in `run.json`, `events.jsonl`, and
`recovery.md`.

## Independent audit gate

`requireAudit` defaults to `true`. In that mode a stage can advance only when
the latest completion audit is an `audit_result` with `verdict: "approved"`,
recorded after the latest `completion_requested`, with no later
`audit_skipped`, and not a `provider: "module"` bypass. That ensures the next
objective is derived only from work that passed a real independent model audit.

## Settings

Project settings in `.pi/pi-dialectic-settings.json` override global settings in
`~/.pi/agent/pi-dialectic-settings.json` leaf by leaf.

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

Without `dialectician` settings, the session's active model is used. Invalid
values are ignored with a warning; missing files mean defaults.

The dialectician model can be selected in four ways, with later sources
overriding earlier leaves for a run:

1. settings files (`dialectician` block)
2. `/dialectic-model` session override
3. `/dialectic-model --project|--global` persistence
4. per-run opening-prompt flags (`--model provider/model[:thinking]`,
   `--provider`, `--thinking`, `--worker`, `--auditor`) or agent tools
   `dialectic_start` / `dialectic_configure`

Three independent roles:

- **Worker/executor** — active Pi session model; select with `/model` or
  `/dialectic-worker`, or `--worker` / `dialectic_start.worker`.
- **Dialectician** — derives the next objective; select with
  `/dialectic-model`, `--model`, or `dialectic_configure` / `dialectic_start`.
- **Auditor** — `pi-goal-x`'s independent reviewer; select with
  `/dialectic-auditor`, `--auditor`, or `dialectic_configure role=auditor` /
  `dialectic_start.auditor`; stored in pi-goal-x settings (`provider`,
  `model`, `thinkingLevel`).

## Artifacts

```text
.pi/dialectic/
├── state.json                         # active run id
└── runs/<runId>/
    ├── run.json                       # durable run state
    ├── events.jsonl                   # append-only run event log
    ├── discoveries/stage-<n>.md       # agent-authored discovery note
    ├── stage-<n>-discoveries.json|md
    ├── stage-<n>-derivation.json
    ├── stage-<n>-objective.md
    ├── recovery.md
    └── report.md
```

## Testing

```bash
npm test
npm run check
```

The decisive acceptance test runs a real Pi RPC session with `pi-goal-x` and
`pi-dialectic`, uses real model calls for both goals and both independent
audits, kills the process during the transition, restarts it, and verifies that
stage 2 is derived, created exactly once, audited, and completed. See
[`docs/testing.md`](./docs/testing.md) and
[`evidence/README.md`](./evidence/README.md).

Run it with:

```bash
npm run demo
```

## Security

Like every Pi extension, `pi-dialectic` runs with the permissions of the Pi
process. It does not sandbox agents or auditors. Artifact writes are constrained
to the run directory; model-generated objectives are stripped of dialectic
markers and bounded in length. The audit gate fails closed and stops the chain
on unaudited or bypassed completions.

## License

MIT
