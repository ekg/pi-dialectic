# Module implementation assignments

All modules are TypeScript for Node >= 22.19 run natively by Node 26 (`node --test`).
Use `.ts` import extensions, erasable TypeScript only (no enums, no parameter
properties, no namespaces), and Node built-ins only. Do not edit files outside
your ownership. If shared types seem wrong, report it instead of changing them.

## A. journal-store (owns `src/fs-atomic.ts`, `src/journal.ts`, `tests/fs-atomic.test.ts`, `tests/journal.test.ts`)

### `src/fs-atomic.ts`
- `atomicWriteFileSync(filePath, content, opts?: {mode?: number}): void` — mkdir parent
  recursively, write unique temp file in same dir, fsync file, rename over target,
  best-effort fsync parent dir, clean temp on failure. If target exists and is a symlink,
  throw.
- `atomicWriteJsonSync(filePath, value): void` — pretty JSON (`JSON.stringify(value, null, 2) + "\n"`).
- `readJsonFileSync<T>(filePath): T | null` — null on ENOENT or malformed JSON.
- `readFileIfExistsSync(filePath): string | null`.
- `ensureDirSync(dir): void` — mkdir recursive, reject if dir itself is symlink.
- `sleep(ms): Promise<void>`.

### `src/journal.ts` — `RunStore`
Constructor `(cwd: string)`, uses `paths.ts`.
- getters/properties `root`, `runsDir`.
- `listRunIds(): string[]` sorted, ignore invalid ids.
- `listRuns(): DialecticRun[]` sorted by createdAt descending, skip corrupt.
- `loadRun(runId): DialecticRun | null`.
- `createRun(run): DialecticRun` — create run dir and discoveries dir, fail if run.json exists,
  atomic write run.json, append event `run_created`, and set activeRunId if currently null.
  Return run. Throw duplicate.
- `saveRun(run): DialecticRun` — atomic rewrite of run.json exactly as given (caller manages
  revision/updatedAt). Do not modify passed run. Ensure run dir exists.
- `updateRun(runId, mutator): Promise<DialecticRun>` — under per-run lock: load latest,
  structuredClone, await mutator(draft), set revision = latest.revision + 1, updatedAt = now ISO,
  atomic write, return draft. Throw if missing.
- `getActiveRunId(): string | null`, `setActiveRunId(runId: string | null): void` — atomic
  state.json `{version:1, activeRunId, updatedAt}`.
- `appendEvent(runId, event): RunEvent` — append JSONL with `{v:1, runId, at, ...event}` (event.at
  optional override). Ensure dirs. Throw on write failure. Return event.
- `readEvents(runId): RunEvent[]` — robust JSONL parse, skip malformed/torn lines.
- `artifactPath(runId, relPath): string` — `resolveInside(runDir, relPath)`, reject symlink
  target or symlink ancestor inside runDir.
- `writeArtifact(runId, relPath, content): string` — ensure dirs, atomic write, return abs path.
- `readArtifact(runId, relPath): string | null`.
- `ensureDiscoveryTemplate(runId, stage): string` — write `discoveries/stage-N.md` only if absent.
  Template: `# Stage N Discoveries`, an HTML comment saying to replace it with concrete notes,
  then blank-line-separated headings `## Findings`, `## Surprises`, `## Open questions` with no
  placeholder bullets. Return abs path.
- `writeReport(runId, content): string` — writes `report.md` artifact.
- `withLock<T>(runId, fn, opts?: {timeoutMs?: number; staleMs?: number}): Promise<T>` — file lock
  using `fs.promises.open(lockPath(cwd, runId), "wx")`, write pid+ISO timestamp, release
  close+unlink in finally. Retry with backoff until timeoutMs (default 5000). If lock mtime older
  than staleMs (default 60000), remove and retry. Ensure lock dir. `updateRun` calls `withLock`;
  mutators must not call `updateRun`.

Tests: mkdtemp temp dirs; cover atomic replace, no temp leftovers, malformed JSON null, symlink
target rejection, create/load/update revision bump, duplicate create failure, activeRunId,
event append/torn lines, artifact traversal rejection, discovery template idempotence, lock
serialization and stale lock recovery.

## B. goal-ledger-parser (owns `src/goal-ledger.ts`, `tests/goal-ledger.test.ts`)

Read installed upstream: `/home/erikg/.pi/agent/npm/node_modules/pi-goal-x/extensions/`.

Exports:
- `resolveGoalsRoot(cwd, opts?: {env?; agentDir?}): string` — `PI_GOAL_ROOT` env if absolute or
  `~`-prefixed (expand `~`), else project `.pi/pi-goal-x-settings.json` `goalsRoot`, else global
  `<agentDir>/pi-goal-x-settings.json` (default `~/.pi/agent` or `PI_CODING_AGENT_DIR`) `goalsRoot`,
  else `<cwd>/.pi/goals`. Invalid relative goalsRoot -> default. Return absolute normalized.
- `goalLedgerPath(cwd, opts?): string` — `<root>/goal_events.jsonl`.
- `readGoalEvents(cwd, opts?): GoalEventRecord[]` — parse JSONL, skip blank/malformed lines and
  objects without string `type`; preserve all fields.
- `eventsForGoal(events, goalId)`.
- `latestAuditResult(events, goalId): AuditResultRecord | null` — latest `audit_result` event
  including auditId/provider/model/thinkingLevel.
- `latestCompletionAudit(events, goalId): CompletionAuditInfo` — an eligible audit must occur
  after the latest `completion_requested` (or after `goal_created` if none). If `audit_skipped`
  occurred after that completion request, set `auditSkipped=true` and include its event. `completed`
  true if `goal_completed` exists, `completedAt` from it, include `completionEvent`. Use latest
  `audit_result` after completion_requested even if disapproved/error. Include `latestAuditEvent`.
- `readGoalFile(filePath): GoalFileInfo | null` — parse pi-goal-x goal file: leading JSON object
  followed by markdown; brace-matched JSON parse respecting strings/escapes; extract id, objective
  (prefer `# Goal Prompt` body up to `## Progress`, else raw.objective), status, taskList.tasks
  (`id`, `title`, `status`, `evidence`, `skipReason`, `verificationContract`), archived based on
  path containing `/archived/` or `goal_*.md` filename, createdAt/updatedAt/usage. Safe null on
  malformed.
- `scanGoalFiles(cwd, opts?): GoalFileInfo[]` — active `active_goal_*.md` directly under goals
  root, archived `goal_*.md` under `archived/`; ignore symlinks/invalid.
- `findGoalFileById(cwd, goalId, opts?): GoalFileInfo | null`.
- `findGoalByMarker(cwd, marker, opts?): MarkerBinding | null` — exact marker substring in goal
  file objective (prefer active then archived) then ledger `goal_created` objective. Return
  `{goalId, source:'active'|'archived'|'ledger', info?, event?}`.
- `objectiveFromGoalEvent(event): string | undefined`.

Semantics: `goal_completed` is emitted when archive completes at turn_end; `audit_result`
approved arrives earlier. Completion gate requires approved audit_result after
completion_requested and no audit_skipped after it. `provider: "module"` is a bypass; expose it
so orchestrator enforces independent model audit.

Tests: fixtures matching upstream format; JSONL malformed/torn; audit ordering eligibility
(before/after completion_requested, audit_skipped); approved/disapproved/error/provider module;
goal file parse with braces/escapes + markdown objective; active/archived scan ignoring symlinks;
marker in file vs ledger; goalsRoot resolution env/project/global.

## C. goal-bridge-rpc (owns `src/goal-bridge.ts`, `tests/goal-bridge.test.ts`)

Inspect upstream `extensions/goal-rpc.ts`, `goal-startup.ts`, `docs/host-rpc.md`, and Pi
`EventBus` d.ts at `/home/erikg/.pi/agent/install/releases/1.11.0/node_modules/@earendil-works/pi-coding-agent/dist/core/event-bus.d.ts`.

Exports:
- constants `GOAL_RPC_REQUEST = "pi-goal:rpc:v1:request"`,
  `GOAL_RPC_REPLY_PREFIX = "pi-goal:rpc:v1:reply:"`, `GOAL_EVENT_CHANNEL = "pi-goal:event:v1"`.
- interface `GoalEventBusLike { emit(channel, data): void; on(channel, handler): () => void }`.
- `class GoalRpcError extends Error { code: string }`.
- interface `EventBusGoalBridgeOptions { events; getSessionId; requestTimeoutMs?; setTimeoutFn?;
  clearTimeoutFn?; randomId?; onHandlerError? }`.
- `class EventBusGoalBridge implements GoalBridge`:
  - private `request(method, params)`: unique requestId, subscribe reply channel via `events.on`,
    emit `{v:1, requestId, sessionId, method, params}`. Read sessionId fresh; if empty reject
    `GoalRpcError("unavailable", ...)`. Reply validation: object, `v===1`, matching requestId;
    `ok:false` -> throw `GoalRpcError(error.code || "failed", error.message)`; `ok:true` -> resolve
    data. Timeout -> `GoalRpcError("timeout", ...)`. Always unsubscribe + clear timer. Wrap emit
    throws. Resolve/reject once.
  - `snapshot()`: method `snapshot`, normalize to `GoalBridgeSnapshot` (goal id/objective/title/
    status.code->statusCode/status.label->statusLabel/filePath; openGoals; auditor; auditResult;
    focused; sessionId fallback current). Throw `GoalRpcError("invalid_reply")` on malformed.
  - `createGoal(objective)`: action `{name:"command", id:"goal-direct", args: objective}`; expect
    data `{ok:true, snapshot?}`; normalize snapshot if present; return `{goalId: snapshot?.goal?.id, snapshot}`.
  - `focusGoal(goalId)`: action `{name:"focus", goalId}`.
  - `resumeGoal()`: action `{name:"resume"}`.
  - `pauseGoal()`: action `{name:"pause"}`.
  - `onGoalEvent(handler)`: subscribe `pi-goal:event:v1`; validate `{v:1, event}` with object event
    having string `type`; call handler; ignore malformed; catch handler errors via `onHandlerError`;
    return unsubscribe.
  - `dispose()`: unsubscribe goal event subs and pending reply subs/timers; mark disposed; future
    requests reject `GoalRpcError("disposed")`.

Tests: fake in-memory EventBus with multiple handlers; simulate async goal-x replies; cover
snapshot normalization, createGoal with snapshot goalId, error codes/messages, malformed replies,
timeout, unavailable session id, emit throw, concurrent correlation, dispose cleanup, goal event
filtering/unsubscribe.

## D. discoveries-derive (owns `src/discoveries.ts`, `src/derive.ts`, `tests/discoveries.test.ts`, `tests/derive.test.ts`)

### `src/discoveries.ts`
- `discoveryRelativePath(stage): string` -> `discoveries/stage-N.md` (use `paths.ts`).
- `renderDiscoveryTemplate(stage): string`.
- `parseDiscoveryMarkdown(md): {findings, surprises, openQuestions, raw}` — bullet lines under
  headings (case-insensitive; allow `-`, `*`, numbered `1.`); ignore HTML comments/empty; cap 50
  items each <=2000 chars; recognize `Open questions`/`Open Questions`/`Unresolved questions`;
  raw trimmed capped 30000.
- `extractDiscoveries({stage, goalInfo?, goalEvents?, discoveryMarkdown?, now?}): DiscoveryBundle`
  — combine parsed note, completed task evidence, skipped reasons, ledger `task_complete`/
  `task_skipped`, latest `audit_result` (prefer `stage.audit`); dedup task evidence by taskId
  (prefer goalInfo title + latest evidence); counts; goalId/goalTitle/title fallback; generatedAt;
  `fromDiscoveryFile` true if at least one parsed bullet; rawDiscoveryNote if non-empty.
- `renderDiscoveryBundle(bundle, opts?: {maxChars?: number}): string` — prompt-friendly markdown
  sections Findings, Surprises, Open questions, Task evidence, Skipped tasks, Audit report/verdict,
  bounded default 24000 with graceful truncation.
- `discoveryBundleHasSignal(bundle): boolean`.

### `src/derive.ts`
- `DERIVATION_SYSTEM_PROMPT` — dialectician instructions; output ONLY JSON object keys `title`,
  `thesis`, `discoveries` (string[]), `tensions` (string[]), `synthesis`, `nextObjective`,
  `rationale`; next goal must be derived from discoveries, actionable, self-contained, with
  deliverables and acceptance criteria; no HTML comments/markers; never include `Verification
  contract:`/`Verify command:` lines.
- `buildDerivationPrompt({run, fromStage, nextStageIndex, discoveries, goalInfo?})` ->
  `{systemPrompt, userPrompt}` — include run id/title, stage index, baseObjective, audit
  verdict/report, rendered discovery bundle, task summary, JSON request, note nextObjective >=80
  chars and must differ; bound userPrompt ~32000 chars.
- `parseDerivationResponse(text)` -> object — strip fences, find first balanced JSON object
  respecting string escapes, parse, validate types, coerce string arrays, trim, strip dialectic
  HTML markers, strip/neutralize lines starting `Verification contract:` or `Verify command:`,
  nextObjective 80..8000 chars, other strings <=4000, arrays <=20 items each <=1000; throw clear
  Error.
- `digestDerivationInput(input): string` — stable SHA-256 hex of canonical JSON
  `{runId, stage, baseObjective, discoveries}` with sorted keys.
- `deriveNextObjective({run, fromStage, nextStageIndex, discoveries, goalInfo?, model?,
  allowFallback, maxAttempts, signal?, now?})` -> `{derivation, errors}` — model retries up to
  maxAttempts with repair note on retry; success method `"model"` with provider/model, attempts,
  errors, generatedAt, inputDigest. If no model or all fail: if allowFallback, deterministic
  derivation method `"deterministic"`, attempts attempted, errors; else throw Error summarizing.
  Deterministic fallback: >=100 chars, sections `## Context from previous discoveries`,
  `## Objective`, `## Required deliverables`, `## Acceptance criteria`, grounded in
  findings/tensions/open questions, no markers/control phrases.

Tests: markdown parsing; extraction precedence/fallbacks; render bounding; prompt content; fenced
JSON/braces in strings/malformed/too short/strip markers/control lines/bounds; digest stability;
derive success; retry success (2 calls + repair prompt); malformed->fallback; fallback disabled
throws; deterministic objective properties.

## E. config-schema (owns `src/config.ts`, `tests/config.test.ts`, `docs/settings.schema.json`)

Exports:
- `DEFAULT_SETTINGS: DialecticSettings` = `{maxStages:2, requireAudit:true, discoveryProtocol:true,
  allowDeterministicFallback:true, maxDerivationAttempts:2, transitionDelayMs:75, dialectician:{}}`.
- interface `SettingsLoadResult { settings; sources: Record<string,string>; warnings: string[];
  files:{project:string;global:string}; layers:{project:unknown;global:unknown} }`.
- `getAgentDir(opts?)` — `PI_CODING_AGENT_DIR` env else `<home>/.pi/agent`.
- `settingsPaths(cwd, opts?)` -> `{project: <cwd>/.pi/pi-dialectic-settings.json, global: <agentDir>/pi-dialectic-settings.json}`.
- `parseSettingsObject(raw, sourceLabel, warnings): Partial<DialecticSettings>` — validate types
  and ranges; invalid values ignored with warning including source+key; unknown keys ignored
  silently; maxStages int 1..10; maxDerivationAttempts 1..4; transitionDelayMs 0..5000; booleans
  strict boolean; thinkingLevel in off/minimal/low/medium/high/xhigh/max; dialectician strings.
- `loadDialecticSettings(cwd, opts?)` — read global then project; merge leaves (project overrides
  global; dialectician merges per leaf); apply env overrides `PI_DIALECTIC_MAX_STAGES`,
  `PI_DIALECTIC_REQUIRE_AUDIT`, `PI_DIALECTIC_ALLOW_DETERMINISTIC_FALLBACK`,
  `PI_DIALECTIC_DIALECTICIAN_PROVIDER`, `PI_DIALECTIC_DIALECTICIAN_MODEL`,
  `PI_DIALECTIC_DIALECTICIAN_THINKING` with validation+warnings; track sources per top-level key
  and dialectician leaves (default/global/project/env); malformed JSON warning and ignore layer;
  missing files no warnings.
- `toRunConfig(settings): DialecticRunConfig` deep copy.
- `settingsSummary(settings): string`.
- `resolveRunSettings(run, fallback?): DialecticRunConfig`.
- `docs/settings.schema.json` valid draft 2020-12 schema with descriptions, ranges,
  `additionalProperties: true`.

Tests: defaults; project overrides global leaf-wise incl. dialectician; env overrides; invalid
JSON/values/ranges ignored with warnings; missing files; deep copy; settingsPaths; summary;
schema JSON.parse/valid shape.

## F. upstream-contract-audit (owns `docs/upstream-notes.md`, read-only otherwise)

Document exact event/RPC/audit/storage/lifecycle/model-call semantics from installed upstream
sources with file/line citations, risks/corrections, and RPC-mode acceptance-test guidance.
Target 150-250 lines. Report key findings to the lead.
