# Acceptance Evidence

This directory contains the durable evidence for the decisive acceptance run of
`pi-dialectic`: a real autonomous transition between two independently audited
`pi-goal-x` goals, including recovery from a process interruption during the
transition.

## Run: `acceptance-20261225T220550`

- Crash point: `after-spawn` — the stage-2 `pi-goal-x` goal was created by
  `goal-direct`, then the Pi process sent itself `SIGKILL` before the journal
  recorded the goal binding.
- Executor model: `lunaroute/glm-5.3`
- Independent auditor model (both goals): `lunaroute/deepseek-4.1-flash-1214`
- Dialectician model: `lunaroute/deepseek-4.1-flash-1214`
- Result: `complete` — all checks in `summary.md` / `verification.json` pass.
- Recovery: on restart with no new prompt, `pi-dialectic` adopted the existing
  stage-2 goal by its marker (no duplicate goal), resumed/let it run
  autonomously, and both goals were independently approved by `pi-goal-x`'s
  auditor.

Files:

| Path | Contents |
| --- | --- |
| `acceptance-.../summary.md` | Human-readable acceptance summary and checks |
| `acceptance-.../verification.json` | Machine-readable checks, audit events, stages, derivations, shared tokens |
| `acceptance-.../harness.log` | Timestamped harness log (prompt once, crash, restart, terminal state) |
| `acceptance-.../run1-events.json` | Summarized RPC/agent events from the interrupted process |
| `acceptance-.../run2-events.json` | Summarized RPC/agent events from the resumed process |
| `acceptance-.../interrupted-state/` | Snapshot at the crash point (`run.json`, goals, sessions) |
| `acceptance-.../run/` | Final `.pi/dialectic/runs/<runId>` artifacts (`run.json`, events, discoveries, derivations, report, recovery log) |
| `acceptance-.../goals/` | Final `pi-goal-x` ledger plus active and archived goal files |
| `acceptance-.../sessions/` | Pi session JSONL file |
| `acceptance-.../workspace-pi/` | Project settings and `.pi` state |
| `acceptance-.../answer1.txt` | Workspace artifact produced by stage 1 |

Reproduce with:

```bash
npm run demo
```

or choose `after-derived` / `after-stage-complete`:

```bash
node scripts/e2e-demo.mjs --crash-point after-derived
```

The harness uses real models and real `pi-goal-x` auditors, consumes model
tokens, and requires a configured Pi provider plus the globally installed
`pi-goal-x` package.
