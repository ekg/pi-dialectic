# Upstream contract notes (pi-goal-x 0.39.4, Pi 1.11.0)

Read-only audit of the installed upstream sources for `pi-dialectic`. No source files changed.
Version pins (local): `[goal-x]` = `/home/erikg/.pi/agent/npm/node_modules/pi-goal-x`
(`package.json:3` = `0.39.4`); `[pi]` = `/home/erikg/.pi/agent/install/releases/1.11.0/node_modules/@earendil-works/pi-coding-agent`
(`package.json:3` = `1.11.0`); `[pi-ai]` is sibling `@earendil-works/pi-ai`. Citations below
are relative to those roots. The repo's `.pi/goals/active_goal_*.md` is a live example.

## 1. Host RPC transport (`pi-goal:rpc:v1:*`)

- Channels: request `pi-goal:rpc:v1:request`, reply prefix `pi-goal:rpc:v1:reply:`
  (`[goal-x]/extensions/goal-startup.ts:174-185`). `goal-rpc.ts` loads on first request (`187-196`).
- Request `{v:1, requestId, sessionId, method:"snapshot"|"settings"|"action", params?}`
  (`goal-startup.ts:177-185`); reply `{v:1, requestId, ok, data?|error:{code,message}}`
  (`goal-rpc.ts:36-42,229-231`). Codes: `invalid_request`, `session_mismatch`, `unavailable`,
  `unknown_method`, `unknown_action`, `not_focused`, `not_found`, `not_active`, `rejected`,
  `failed` (`goal-rpc.ts:33-34`).
- Ownership is re-read per request; missing session/mismatch refuses `unavailable` /
  `session_mismatch` (`goal-rpc.ts:258-263`). A request without string `requestId` is dropped
  silently (`251-255`), so the bridge must enforce its own timeout.
- `snapshot` (`82-149`): `focused` is true only when a focused goal matches `goalForDisplay()`
  (`84-86,111`); `goal` is null with no focus. `objective` and `auditResult.report` are cut at
  12,000 chars (`26,118,145`); `openGoals` excludes complete goals (`goal-pool.ts:11-18`);
  `auditor.enabled` is false with no focused goal even when auditor is enabled (`100-104,137`).
- `action` list/dispatch: `goal-rpc.ts:30,165-227`. Successful actions reply
  `{ok:true,data:{ok:true,snapshot}}` (`242-244`). **`ok:true` means only that the command
  handler returned**: `goal-direct` refuses an empty objective with a notification
  (`goal-commands.ts:231-249`), and `goal-resume` can return early or fail `scheduler.resume()`
  without throwing (`392-414`). Verify effects via snapshot + marker/ledger.
- `command` maps `id` through `GOAL_COMMANDS`, passes `args` (`goal-rpc.ts:193-200`).
  `goal-direct` runs `handleDirectGoalSet`: trims objective, runs `extractVerificationContract`
  (removing any `^Verification contract:` line; `goal-contract.ts:7,21-43`), creates with
  `autoContinue:true` and `startNow` (`goal-commands.ts:231-249`; `goal-lifecycle.ts:67-99`).
  `goal-direct` does not enforce `objectiveMaxChars`.
- `focus` action (`goal-rpc.ts:187-192`) requires the goal open in this session
  (`goalsById.has`), else `not_found`; it calls `focus.setFocus` (`goal-focus.ts:56-82`), records
  `goal_focused`, but **does not arm continuation** (contrast `/goal-focus` at `goal-commands.ts:178-201`).
- `pause`/`resume`/`refresh` call the slash-command handlers (`goal-rpc.ts:170-175`).
  `goal-resume` can call `pickWhenUnfocused`/`chooseOpenGoal`, which uses `ctx.ui.select` when
  there are multiple open goals and no focus (`goal-commands.ts:148-176`). In RPC mode
  `ctx.hasUI` is `true` (`[pi]/docs/extensions.md:3305-3312`;
  `[pi]/dist/core/extensions/types.d.ts:238-245`), so that dialog emits `extension_ui_request`
  and waits for `extension_ui_response` (`[pi]/docs/rpc-extension-ui.md:1-35`). Avoid it or answer it. `ctx.ui.custom` returns `undefined` in RPC mode (`[pi]/dist/modes/rpc/rpc-mode.js:157-160`),
  so custom dialogs (e.g. audit Escape) fall back to "continue working" instead of hanging.

## 2. Goal events, bus emission, and ledger durability

- Catalog/fields: `[goal-x]/extensions/goal-ledger-events.ts:2-34`; validation
  `goal-ledger-validate.ts:18-49,59-70`. `audit_result` has only
  `{goalId, auditId?, verdict, report, at}` (`goal-ledger-events.ts:12`); only `audit_started`
  and `audit_skipped` carry `provider?/model?/thinkingLevel?` (`11,13`). `goal_completed` and
  `goal_archived` are separate (`14-15`); `goal_paused` has optional `source:"user"|"agent"`
  (`6`); `goal_created` carries the full objective (`goal-lifecycle.ts:77-85`).
- Bus forwarding: `startSession` installs `onGoalLedgerEvents` and emits
  `pi-goal:event:v1` `{v:1, event:Object.freeze(structuredClone(event))}` (`goal-events.ts:464-469`).
  No replay of past events, so recovery must scan ledger/files.
- The bus is a hint, not durability: listeners run **before** ledger append and even if append
  fails (`goal-ledger-sink.ts:22-44`). The authoritative goal-file/archive write precedes the
  best-effort ledger append (`goal-service.ts:48-65,315-321`; `docs/architecture.md:211-229`).
- `EventBus` handlers are wrapped/logged and `on` returns unsubscribe
  (`[pi]/dist/core/event-bus.js:2-24`; `dist/core/event-bus.d.ts:1-4`).

## 3. Audit, completion, and archive semantics

- Completion flow (`[goal-x]/extensions/goal-completion.ts`): append `completion_requested`
  (`116`), then cancel previous active audit (`117`, which may append a **previous attempt's**
  `audit_result error` after the new `completion_requested`), verify commands (`119-147`),
  module `beforeComplete` hooks (`149-159`).
- Module approval is not a model audit: appends `audit_started {provider:"module", model:<module basename>}`
  (no thinkingLevel) then `audit_result approved` (`160-167`). `audit_result` has no provider
  field, so bypass detection **must join by `auditId` to `audit_started.provider==="module"`**.
  Normal audits using session defaults may omit provider/model in JSON (`undefined` dropped);
  only `provider:"module"` marks a bypass (`201-204`).
- Skip path: `skipAuditor` or settings `disabled` writes `audit_skipped {reason:"disabled"}`
  (`169-173`). Normal audit writes `audit_started` with UUID `auditId` (`111,201-204`). User
  Escape can write `audit_skipped {reason:"user_aborted"}` (`236-247`) or `audit_result error`
  (`249`). `showEscapeDialog` defaults to `continue_working` when custom UI is unavailable
  (`goal-escape-dialog.ts:24-26`; `choice-dialog.ts:32-40`).
- Final verdict: module `onAuditResult` may add notes or only tighten approval (`253-261`);
  `audit_result` gets `approved|disapproved|error` (`262-264`). Disapproved/error returns
  without completion (`266-269`); approved calls `commitCompletion` (`272`), mutating status
  `complete` (`65-69`) with `terminate:true` (`77`).
- `goal_completed` is written at `turn_end` when focused goal is `complete` and not archived
  (`goal-events.ts:385-391`); `archiveCompletedGoal` writes archived file in a transaction with
  `goal_completed` (`121-150`), then best-effort `goal_archived` (`146-150`); see
  `docs/agent-flow-design.md:125-146`.
- Therefore **never transition on `audit_result approved` alone**: there is a crash window
  before `turn_end` flush/archive, and `audit_result` may be stale from the previous attempt
  (including the cancellation error). Require `goal_completed` or archived/complete goal file,
  plus a qualifying approved audit for the latest attempt and no later `audit_skipped`.
  Correlate by `auditId` as upstream `auditApplies` does (`goal-ledger-index.ts:5-7`,
  `goal-ledger-queries.ts:5-27`); RPC snapshot `latestAuditResult` does not (`goal-rpc.ts:74-80`)
  and may be stale.
- Auditor config/isolation: `goal-auditor.ts:140-163` refuses provider-only config, requires
  explicit provider+model or an unambiguous bare model, else uses `ctx.model`. Auditor is a
  separate in-memory `AgentSession` with tools `read,grep,find,ls,bash` (`325-334`), project
  resources off by default, and must end with exactly `<approved/>`/`<disapproved/>` on the
  final non-empty line (`69-76`). Not a sandbox (`docs/agent-flow-design.md:136-142`). These are
  pi-goal-x settings, independent of `pi-dialectic` settings.

## 4. Storage and goal-file format

- Ledger constant is logical `.pi/goals/goal_events.jsonl` (`goal-ledger.ts:33`), actual path
  via `goalStoragePath` (`44-46`). Goals root: `PI_GOAL_ROOT` > profile > project > global >
  default (`settings/resolve.ts:4-6,35,48-56,140`); default `path.resolve(cwd, ".pi/goals")`
  (`storage/goal-root.ts:16-35`). `~`/`~/` expands; configured root must be absolute/no NUL
  (`35-39`); invalid configured root **throws** rather than falling back (`38`); symlinked
  roots/metadata rejected (`41-46`). `goalStoragePath` maps logical `.pi/goals/...` onto the
  resolved root (`57-65`); stored `activePath`/`archivePath` remain logical
  (`goal-paths.ts:76-85`), so remap before opening, especially with external `goalsRoot`.
- Active files: `active_goal_*.md` directly under root; archived: `goal_*.md` under `archived/`
  (`goal-startup.ts:56-61`; `goal-paths.ts:12-17`). Scans skip symlinks/malformed files
  (`storage/goal-files.ts:132-151,228-250`). Archive writes archived file then unlinks active
  (`167-178`); pool scans exclude `complete` (`215-218`).
- Goal-file format: JSON header (`version:3` + record) followed by markdown; objective under
  `# Goal Prompt` up to `## Progress` (`storage/goal-file-format.ts:23-53`). Parser brace-matches
  leading JSON respecting strings/escapes and prefers the body objective over `raw.objective`
  (`56-120`). Tasks exist in JSON `taskList` (full evidence/skipReason/subtasks) and markdown
  bullets (`9-21,30-37`); parse JSON for evidence. Goal ids are random base36
  (`goal-record.ts:161-163`), sanitized to `[A-Za-z0-9_-]` (`157-159`; `goal-ledger.ts:196-200`).

## 5. Session lifecycle, focus, scheduler

- `session_start` tears down prior owner, reinstalls RPC/ledger subscriptions, loads pool/focus,
  calls `scheduler.restore` (`goal-events.ts:444-521`); `session_shutdown` tears down
  (`711-725`). Pi reasons: session_start `startup|reload|new|resume|fork`
  (`[pi]/dist/core/extensions/types.d.ts:623-628`); shutdown `quit|reload|new|resume|fork`
  (`685-690`). Bus survives reload; stale listeners could answer `unavailable`
  (`goal-events.ts:433-436`), so make pi-dialectic listeners idempotent.
- Focus is session/branch-local (`docs/architecture.md:231-247`). Default
  `autoSelectSingleGoal` is false, so a restarted session can have an open goal with
  `focused=false` (`goal-pool.ts:32-58`); `scheduler.restore` schedules only a focused active
  auto-continue goal (`goal-scheduler.ts:157-174`).
- **Interrupted-run auto-pause:** restored phase `claimed|running|interrupted` calls `pause()`
  with "Previous autonomous execution was interrupted. Use /goal-resume; its dispatch will not
  be replayed." (`goal-scheduler.ts:168-170`); ledger `goal_paused` gets `source:"agent"`
  (`71-81,102-112`), while lifecycle user pause omits `source` (`goal-lifecycle.ts:141-148`).
  Recovery can use this to distinguish auto-interruption from explicit user pause.
- RPC `focus` does not schedule work; after restart an open goal may need `focus` then `resume`
  (subject to no-override-user-pause policy). `resume` refuses `maxAutonomousRuns===0` or
  complete/budget-limited goals (`goal-scheduler.ts:192-210`). `goal_resumed` records
  `reason:"user"` even via RPC (`goal-commands.ts:392-414`).
- `goal-direct` kickoff/`schedule` requires `!inRun`, not denied/held, no draft, active
  autoContinue, allowance (`goal-scheduler.ts:212-224,400-449`). Continuation queues at delay 0
  only when idle (`goal-runtime.ts:89-103`); next RPC output is a hidden checkpoint message,
  not a response. `agent_end` is not final idle; use `agent_settled`
  (`[pi]/docs/extensions.md:336`; `goal-events.ts:653-709`). Any `pi-goal:busy` count holds
  continuation (1h fallback; `goal-startup.ts:48`; `goal-scheduler.ts:139-155,436-443`), so
  pi-dialectic must not emit it while deriving/waiting.

## 6. Model-call semantics

- Use `ctx.modelRegistry` (`[pi]/dist/core/extensions/types.d.ts:250-260`): `find(provider,id)`
  (`model-registry.d.ts:29`), `getAvailable()`, `hasConfiguredAuth()`,
  `complete(model, context, opts)` for API-specific options (`40`), `streamSimple` for
  provider-neutral options (`39`). Do not import `pi-ai/compat`; it cannot see extension
  providers (`[pi]/docs/extensions.md:1222-1228`).
- `Context` is `{systemPrompt?, messages, tools?}` (`[pi-ai]/dist/types.d.ts:584-588`);
  `systemPrompt` folds into a leading system message (`[pi-ai]/dist/utils/transcript.js:23-27`).
  User messages need `{role:"user", content:[{type:"text",text}], timestamp}` (`396-400`).
  `AssistantMessage` (`401-432`) has `content` parts, `stopReason`, `errorMessage?`,
  `provider`, `model`, `thinkingLevel?`, `usage`. Extract only `type==="text"` and fail closed
  on non-`stop` stopReason or empty text.
- `streamSimple` has `reasoning?: ThinkingLevel` (`253-263`), but pi-ai `ThinkingLevel` excludes
  `"off"` (`[pi-ai]/dist/providers/model-schema.js:3-9`), while Pi/agent session levels include
  `"off"` (`[pi]/dist/core/extensions/types.d.ts:259-260`; pi-agent `types.d.ts:306`). Map
  configured `"off"` to omitting `reasoning`/`undefined`; some adapters treat `"off"` as truthy.
  `complete()` has no generic reasoning option (`[pi]/examples/extensions/summarize.ts:181-189`).
- `ModelRuntime` uses `lazyStream`; setup errors (unknown provider/missing auth) and stream
  errors become error `AssistantMessage` results, not throws (`model-runtime.js:498-572`;
  `[pi-ai]/dist/utils/event-stream.js:78-107`). Still try/catch and inspect `errorMessage`.
  `ctx.signal` is usually undefined in idle/session/command contexts
  (`[pi]/docs/extensions.md:1230-1240`); recovery/transition model calls need their own timeout.

## 7. Corrections / risks for pi-dialectic

1. **Join audit events by `auditId`.** `audit_result` never has provider/model/thinkingLevel;
   populate `AuditResultRecord` extras from matching `audit_started`, and exclude
   `audit_started.provider==="module"`.
2. **Avoid naive "latest audit after completion_requested".** A new completion request can be
   followed by the previous attempt's cancellation `audit_result error`
   (`goal-completion.ts:116-117,181`). Track the newest `audit_started` auditId after the newest
   `completion_requested`; require its settled `audit_result` with no later `audit_skipped`.
3. **Gate on `goal_completed` or archived/complete goal file, not approval alone.** Approval
   precedes `turn_end` archive/flush; ledger append is best-effort after the file write
   (`goal-service.ts:48-65`), so either direction can be missing after a crash.
4. **Goals-root divergence from assignment B.** Upstream adds a `profile` layer between env and
   project (`settings/resolve.ts:4-6,48-56`) and honors `PI_GOAL_SETTINGS_FILE` /
   `PI_GOAL_GLOBAL_SETTINGS_FILE` (`goal-startup.ts:211-245`). Upstream throws on relative
   configured root (`storage/goal-root.ts:38`); assignment B falls back to default. Fallback is
   defensible but log it; never crash; remap logical `.pi/goals/...` paths.
5. **Marker scanning/order.** Prefer immutable ledger + active/archived scans; use `goal_created`
   objective as fallback. Users may edit `# Goal Prompt` (`goal-files.ts:180-196`), files move
   to `archived/`, and snapshot truncates objective at 12k (`goal-rpc.ts:26,118`). Marker at
   byte 0 survives truncation, but use full ledger/file objective where available.
6. **Never trust `action` `ok:true`.** Verify snapshot id + marker/ledger; retry
   idempotently. `focus` requires open-in-session goal and does not arm continuation; `resume`
   can silently no-op; multiple open goals can trigger an RPC UI dialog.
7. **Objective hardening.** Beyond HTML markers and `Verification contract:`/`Verify command:`,
   reject/strip `[PI GOAL`, `<approved/>`, `<disapproved/>`, `</untrusted_objective>` in model
   output (`goal-contract.ts:45-48`; `settings/schema.ts:253,598`). `objectiveContainsProtocolPhrase`
   only checks line-start phrases; upstream also recognizes inline backticked
   ``verify command:`...` `` (`goal-contract.ts:37-38`).
8. **Shared `types.ts` gaps (report, do not edit here):** `GoalFileInfo` lacks `stopReason`,
   `pauseReason`, `scheduler`, `skipAuditor`, `revision`, nested `subtasks`; recovery needs
   pause/scheduler state (or ledger `goal_paused.source`) to distinguish auto-interruption from
   user pause. Wire snapshot uses nested `status:{code,label,...}`; `auditResult` is only
   `{verdict,report,at}` (`goal-rpc.ts:63,74-80,145`).

## 8. RPC-mode acceptance-test guidance

- **Isolation/setup:** use a dedicated temp workspace/cwd and `.pi/goals` (or absolute
  `PI_GOAL_ROOT` under it) plus `--session-dir <tmp>`; the repo `.pi/goals` has an active goal.
  Use fixed `--session-id <id>` so `get_state.sessionId` is stable across restart; avoid
  `--no-session` when testing resume/focus. Load locally with `pi -e /home/erikg/pi-dialectic`
  (directory follows package discovery; `[pi]/docs/packages.md`); global `npm:pi-goal-x` and
  `~/.pi/agent` auth/models remain available. Choose a real model with `--provider`/`--model`/
  `--thinking` (e.g. `lunaroute/glm-5.3:high`). Ensure pi-goal-x settings have no
  `disabled:true`, `module`, or per-goal `skipAuditor`; default auditor uses `ctx.model`
  (`goal-auditor.ts:140-163`). Keep `maxAutonomousRuns` unlimited and audit timeout generous.
- **Driving:** extension commands sent through RPC `prompt` return disposition `"handled"` and
  start no run (`[pi]/docs/rpc-commands.md:1-65`). Send `/dialectic <seed>` while idle, then
  observe `run.json`, ledger, artifacts, and stdout events. `RpcClient`
  (`[pi]/dist/modes/rpc/rpc-client.d.ts:35-253`) is useful for `getState()`/events but has no
  typed `extension_ui_response` sender; it simply forwards `extension_ui_request`
  (`rpc-client.js:412-430`). Use a raw JSONL client (LF framing only; do not use Node
  `readline`, which splits on U+2028/U+2029) or fail fast on unexpected dialogs; answer them
  with `{type:"extension_ui_response", id, cancelled:true}`. Never use `/goal-clear`,
  `/goal-tweak`, or resume with multiple open goals; avoid aborting an audit.
- **Waiting:** wait for durable completion transitions and `agent_settled` when needed, not
  `agent_end`; an autonomous goal queues another continuation after settlement, so one idle
  event is not run completion (`[pi]/docs/rpc.md:70-98`; `goal-events.ts:653-709`). Watch
  ledger `audit_started` + `audit_result approved`, not snapshot `auditResult`.
- **Crash point/restart:** poll `run.json`/artifacts every few ms; for a deterministic kill,
  kill `SIGKILL` when `stage-1-derivation.json` or `stage-2-objective.md` appears (the spec's
  "after derivation persisted" crash point), or poll `spawn_requested` for step 4/5 (widen
  `transitionDelayMs` up to 5000 via project settings if needed). Do not use orderly stdin
  close/SIGTERM for the crash. Restart a fresh `pi --mode rpc` with same cwd, goal root,
  `--session-id` (or `--session <file>`), model/auth, and `-e` package. pi-goal-x skips resume
  dialogs outside TUI (`goal-events.ts:486-488`), but restarted sessions can be unfocused and
  interrupted goals auto-paused (`goal-scheduler.ts:157-174`); recovery must retry until RPC
  answers and then focus/resume per policy. The external harness cannot emit goal RPC on the
  in-process bus, so assert from files/ledger/stdout events.
- Final assertions: `run.json.status==="complete"` and `activeRunId===null`; exactly two
  distinct stage goal ids and exactly one `goal_created` per stage marker; both stages have
  independent `audit_started` + `audit_result approved` (provider not `"module"`, no
  `audit_skipped`); second objective reflects stage-1 findings/tensions/synthesis in persisted
  derivation/discovery artifacts; `recovery.count>=1` with recovery notes; completed goals
  archived and `report.md` written; save ledger, goal files, run state, notes, derivations,
  and logs under `evidence/` per spec §9.
