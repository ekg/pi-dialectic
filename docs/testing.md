# Testing and Acceptance Evidence

## Unit tests

```bash
npm test
```

Node's built-in test runner executes `tests/*.test.ts` directly (Node 26 runs
TypeScript natively; `.ts` imports are used throughout).

Coverage:

- `tests/fs-atomic.test.ts`, `tests/journal.test.ts`: atomic writes, fsync/rename
  behavior, malformed JSON, symlink safety, run create/save/update revisioning,
  active run state, append-only events, path traversal rejection, discovery
  templates, per-run locking and stale-lock recovery.
- `tests/goal-ledger.test.ts`: upstream ledger JSONL parsing, malformed/torn
  lines, audit ordering after `completion_requested`, `audit_skipped`, module
  bypass provider correlation, goal file format parsing (JSON header + markdown
  objective), active/archived scanning, marker lookup, `goalsRoot` resolution.
- `tests/goal-bridge.test.ts`: host RPC correlation, session-id checks, reply
  normalization, errors/timeouts, concurrent requests, disposal, goal-event
  filtering and unsubscribe.
- `tests/discoveries.test.ts`, `tests/derive.test.ts`: discovery markdown
  parsing, fallback extraction from tasks/ledger/audit, bounded rendering,
  dialectician prompt content, JSON extraction/validation, marker and
  control-line stripping, retry/repair prompt, deterministic fallback.
- `tests/config.test.ts`: global/project leaf merge, environment overrides,
  validation warnings, run config snapshot deep-copy, schema JSON validity.
- `tests/objective.test.ts`, `tests/report.test.ts`: marker round-trip,
  objective envelope, protocol safety, titles/comparison, status/list/report
  formatting.
- `tests/orchestrator.test.ts`: full two-stage lifecycle with fake model and
  fake goal bridge; audit gate failures (skipped, missing, module bypass,
  disapproved); crash recovery at `after-derived`, `after-spawn`, and
  `after-stage-complete`; unknown create timeout adoption; interrupted-dispatch
  resume vs user pause; stop semantics; concurrency refusal; skipped→approved
  recovery; two-orchestrator concurrent recovery idempotence; artifact symlink
  failure handling; terminal report/active-id repair; three-stage and
  single-stage chains.
- `tests/adversarial.test.ts`: 29 adversarial cases for torn/corrupt run/state
  files, symlinked artifacts/events, marker injection and duplicates, CRLF/
  unicode goal files, audit cancellation ordering and provenance fail-closed
  behavior, derivation injection/length limits, bridge session mismatch/
  malformed replies/timeouts/dispose, and config/environment edge cases.
- `tests/integration/e2e-demo.test.ts`: runs `scripts/e2e-demo.mjs` when a live
  Pi + `pi-goal-x` + provider auth are available (opt-in through
  `PI_DIALECTIC_RUN_E2E=1`); otherwise it is skipped with a clear message.

`npm run check` verifies package metadata, required files, schema parsing, and
runs the unit test suite.

## Real acceptance demo

```bash
npm run demo
```

`scripts/e2e-demo.mjs` creates an isolated workspace, writes project settings
selecting a distinct auditor model and dialectician model, and starts a real Pi
RPC process with the `pi-dialectic` extension and the installed global
`pi-goal-x`.

Pass 1:

1. Wait for the extension command and `pi-goal-x` to be ready (`get_commands`).
2. Send `/dialectic --stages 2 <seed>` as an RPC prompt.
3. Let the real model execute stage 1 and `pi-goal-x`'s real auditor review it.
4. Fault injection: `PI_DIALECTIC_TEST_CRASH_AFTER=after-spawn` (default) makes
   the extension send `SIGKILL` to its own process immediately after the stage 2
   goal is created by `goal-direct`, before the journal records the binding.
   `after-derived` and `after-stage-complete` are also supported.
5. The harness snapshots the interrupted workspace state into evidence.

Pass 2:

1. Restart Pi on the same session with no new prompt.
2. `pi-dialectic`'s `session_start` recovery reconciles the journal, goals,
   ledger, and RPC snapshot.
3. For `after-spawn`, it finds stage 2 by its marker, adopts it without creating
   a duplicate, resumes it if `pi-goal-x` paused it due to interrupted dispatch,
   and lets it run to an independently audited completion.
4. The run reaches `complete`.

The harness then verifies from durable artifacts:

- final run status `complete` with two stages and two distinct bound goal ids;
- exactly one `goal_created` event and one goal file per stage marker (no
  duplicate goal on recovery);
- both goals have a `completion_requested`, an independent `audit_started`
  (provider not `module`), an `audit_result` approved after the completion
  request, no `audit_skipped`, and `goal_completed`;
- stage 2's derivation method is `model` and its objective/rationale/tensions
  share substantive tokens with stage 1's captured discoveries;
- stage 1's discovery note was captured (`fromDiscoveryFile` with findings);
- recovery count is at least 1 and, for `after-spawn`, the recovery notes record
  adoption of the existing stage 2 goal;
- the interrupted state was non-terminal before restart.

Evidence is copied to `evidence/acceptance-<timestamp>/`:

```text
summary.md                # human-readable acceptance summary and checks
verification.json         # machine-readable checks, audit events, objectives, discoveries
harness.log               # timestamped harness log
run1-events.json          # summarized RPC/agent events from the interrupted process
run2-events.json          # summarized RPC/agent events from the resumed process
interrupted-state/        # run.json, goals, sessions snapshot at the crash point
run/                      # final .pi/dialectic/runs/<runId> artifacts
goals/                    # final ledger, active and archived goal files
sessions/                 # Pi session file(s)
workspace-pi/             # project settings and .pi state
answer1.txt               # stage 1 workspace artifact
```

## Manual RPC run outline

The harness uses the raw Pi RPC JSONL protocol (`pi --mode rpc`):

- Start with `--approve --session-dir <dir> --session-id <id> --extension <repo>/src/index.ts`.
- Read stdout continuously; correlate `response` records by `id`; ignore or log
  `extension_ui_request` notify records; cancel any unexpected dialog.
- Send GET-like commands (`get_commands`, `get_state`) only for readiness and
  introspection.
- Send the command through `prompt` (`{"type":"prompt","message":"/dialectic ..."}`).
- Wait for process exit (`SIGKILL` at the injected crash point).
- Restart with the same `--session-dir` and `--session-id` (no prompt).
- Poll `.pi/dialectic/runs/<runId>/run.json` until `complete`/`failed`/`halted`.
- Close stdin for orderly shutdown.

## Environment variables for the demo

- `PI_DIALECTIC_DEMO_CRASH_POINT`: `after-spawn` (default), `after-derived`, or
  `after-stage-complete`.
- `PI_DIALECTIC_DEMO_TIMEOUT_MS`: overall wall-clock timeout (default 15 min).
- `PI_DIALECTIC_DEMO_MODEL`: executor model (`provider/id`, default
  `lunaroute/glm-5.3`).
- `PI_DIALECTIC_DEMO_AUDITOR_MODEL`: auditor model (default
  `lunaroute/deepseek-4.1-flash-1214`).
- `PI_DIALECTIC_DEMO_DIALECTICIAN_MODEL`: derivation model (default
  `lunaroute/deepseek-4.1-flash-1214`).
- `PI_DIALECTIC_DEMO_WORKDIR`: reuse a specific workspace directory.
- `PI_DIALECTIC_TEST_CRASH_AFTER`: extension-side fault injection used by the
  harness; never set this in normal use.
