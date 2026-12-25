# Changelog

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
