# Changelog

## 0.3.0 - 2026-12-25

- Add independent worker/executor and pi-goal-x auditor model selection.
- Opening-prompt flags: `--worker provider/model[:thinking]` and
  `--auditor provider/model[:thinking]`.
- Commands: `/dialectic-worker` (session model) and `/dialectic-auditor`
  (project/global pi-goal-x settings).
- Agent tools: `dialectic_configure` supports `role: dialectician|auditor|worker`;
  `dialectic_start` supports `worker` and `auditor` per request.
- Added config/parser tests for pi-goal-x auditor settings and worker/auditor
  prompt parsing.

## 0.2.0 - 2026-12-25

- Dialectician model can be selected in the opening prompt
  (`/dialectic --model provider/model[:thinking] ...`), via the
  `/dialectic-model` command (session override, `--project`, `--global`,
  `--reset`), by settings files, or by agent tools (`dialectic_configure`,
  `dialectic_start`).
- Per-run dialectician selection is snapshotted into `run.json` and shown in
  `/dialectic-status`; bare model selections clear stale provider overrides.
- Added command/parser/config tests for dialectician selection.

## 0.1.0 - 2026-12-25

- Initial implementation of `pi-dialectic` as an installable Pi package.
- Autonomous multi-stage dialectic runs built on `pi-goal-x` host RPC and events.
- Marker-based idempotent goal creation and durable atomic run journal.
- Independent audit gate (approved model audit required by default).
- Discovery protocol and extraction from goal artifacts, task evidence, and audit report.
- Model-based dialectical derivation with validated JSON output and deterministic fallback.
- Crash-safe transition recovery, interrupted-dispatch resume, watchdog, and run report.
- Commands `/dialectic`, `/dialectic-status`, `/dialectic-list`, `/dialectic-resume`,
  `/dialectic-stop`, `/dialectic-report`.
- Unit/integration test suite and real Pi RPC acceptance demo.
