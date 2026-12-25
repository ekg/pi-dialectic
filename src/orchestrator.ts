import { randomBytes } from "node:crypto";
import type {
  AuditResultRecord,
  CreateGoalResult,
  DerivationModelCall,
  DialecticRun,
  DialecticSettings,
  DialecticianConfig,
  DiscoveryBundle,
  GoalBridge,
  GoalBridgeSnapshot,
  GoalEventRecord,
  GoalFileInfo,
  MarkerBinding,
  StageRecord,
} from "./types.ts";
import { RunStore } from "./journal.ts";
import { DEFAULT_SETTINGS, loadDialecticSettings, resolveRunSettings, toRunConfig } from "./config.ts";
import {
  eventsForGoal,
  findGoalByMarker,
  findGoalFileById,
  latestCompletionAudit,
  readGoalEvents,
} from "./goal-ledger.ts";
import { extractDiscoveries, renderDiscoveryBundle } from "./discoveries.ts";
import { deriveNextObjective } from "./derive.ts";
import {
  buildGoalObjective,
  buildStageMarker,
  normalizeObjectiveForCompare,
  parseStageMarker,
  stripDialecticMarkers,
  titleFromObjective,
} from "./objective.ts";
import {
  derivationJsonRelPath,
  discoveryArtifactRelPath,
  discoveryJsonRelPath,
  discoveryMarkdownRelPath,
  objectiveMarkdownRelPath,
} from "./paths.ts";
import type { CompletionAuditInfo } from "./types.ts";
import { buildRunReport, formatRunList, formatRunStatus } from "./report.ts";

export type CrashPoint = "after-stage-complete" | "after-derived" | "after-spawn";

export interface OrchestratorDeps {
  cwd: string;
  store: RunStore;
  bridge: GoalBridge;
  getModel?: () => DerivationModelCall | undefined;
  notify?: (message: string, level?: "info" | "warning" | "error") => void;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  crashHook?: (point: CrashPoint) => void;
  logger?: (line: string) => void;
  initialSettings?: DialecticSettings;
}

export interface StartRunInput {
  seedObjective: string;
  title?: string;
  maxStages?: number;
  /** Per-run dialectician override merged over file settings. */
  dialectician?: DialecticianConfig;
}

interface SpawnOutcome {
  goalId?: string;
  error?: string;
}

const TERMINAL_STATUSES = new Set(["complete", "halted", "failed"]);

function isTerminalStatus(status: string | undefined): boolean {
  return status !== undefined && TERMINAL_STATUSES.has(status);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function auditDiffers(a: AuditResultRecord | undefined, b: AuditResultRecord | undefined): boolean {
  if (!a && !b) return false;
  if (!a || !b) return true;
  return (
    a.verdict !== b.verdict ||
    a.report !== b.report ||
    a.at !== b.at ||
    a.auditId !== b.auditId ||
    a.provider !== b.provider ||
    a.model !== b.model
  );
}

function objectiveFromEvent(event: GoalEventRecord): string | undefined {
  return typeof event.objective === "string" ? event.objective : undefined;
}

export class DialecticOrchestrator {
  private readonly deps: OrchestratorDeps;
  private readonly store: RunStore;
  private readonly cwd: string;
  private chain: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(deps: OrchestratorDeps) {
    this.deps = deps;
    this.store = deps.store;
    this.cwd = deps.cwd;
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  private async sleep(ms: number): Promise<void> {
    if (this.deps.sleep) return this.deps.sleep(ms);
    if (ms <= 0) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
    });
  }

  private log(line: string): void {
    this.deps.logger?.(line);
  }

  private notify(message: string, level: "info" | "warning" | "error" = "info"): void {
    try {
      this.deps.notify?.(message, level);
    } catch {
      /* Notifications must never break orchestration. */
    }
  }

  private appendEvent(
    runId: string,
    event: { type: string; stage?: number; goalId?: string; message?: string; data?: Record<string, unknown> },
  ): void {
    try {
      this.store.appendEvent(runId, { ...event, at: this.nowIso() });
    } catch (error) {
      this.log(`failed to append run event ${event.type}: ${errorMessage(error)}`);
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task);
    this.chain = run.then(
      () => undefined,
      (error) => {
        this.log(`orchestrator task failed: ${errorMessage(error)}`);
      },
    );
    return run;
  }

  async waitForIdle(): Promise<void> {
    // Drain tasks that are enqueued while earlier tasks are running (for example
    // a goal_created event emitted synchronously during an RPC create call).
    while (true) {
      const current = this.chain;
      await current;
      if (this.chain === current) return;
    }
  }

  dispose(): void {
    this.disposed = true;
  }

  private async recordRecovery(runId: string, note: string): Promise<void> {
    try {
      const run = await this.store.updateRun(runId, (draft) => {
        draft.recovery.count += 1;
        draft.recovery.lastAt = this.nowIso();
        draft.recovery.notes.push(note);
        if (draft.recovery.notes.length > 100) draft.recovery.notes = draft.recovery.notes.slice(-100);
      });
      this.appendEvent(runId, { type: "recovery", message: note });
      this.store.writeArtifact(
        runId,
        "recovery.md",
        [
          `# Recovery Log: ${run.title}`,
          "",
          ...run.recovery.notes.map((entry, index) => `- ${index + 1}. ${entry}`),
          "",
        ].join("\n"),
      );
    } catch (error) {
      this.log(`failed to record recovery for ${runId}: ${errorMessage(error)}`);
    }
  }

  private async safeSnapshot(): Promise<GoalBridgeSnapshot | null> {
    try {
      const snap = await this.deps.bridge.snapshot();
      return snap && typeof snap === "object" ? snap : null;
    } catch (error) {
      this.log(`snapshot unavailable: ${errorMessage(error)}`);
      return null;
    }
  }

  private snapshotGoalMatches(snapshot: GoalBridgeSnapshot | null, marker: string, runId: string, stage: number): string | null {
    const goal = snapshot?.goal;
    if (!goal || typeof goal.objective !== "string" || !goal.objective.includes(marker)) return null;
    const parsed = parseStageMarker(goal.objective);
    if (parsed && parsed.runId === runId && parsed.stage === stage) return goal.id;
    return null;
  }

  private safeFindGoalFile(goalId: string): GoalFileInfo | null {
    try {
      return findGoalFileById(this.cwd, goalId);
    } catch (error) {
      this.log(`goal file lookup failed for ${goalId}: ${errorMessage(error)}`);
      return null;
    }
  }

  private safeFindByMarker(marker: string): MarkerBinding | null {
    try {
      return findGoalByMarker(this.cwd, marker);
    } catch (error) {
      this.log(`marker lookup failed: ${errorMessage(error)}`);
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Public operations
  // -------------------------------------------------------------------------

  start(input: StartRunInput): Promise<DialecticRun> {
    return this.enqueue(async () => {
      const seed = stripDialecticMarkers(String(input.seedObjective ?? "")).trim();
      if (!seed) throw new Error("A non-empty seed objective is required.");
      const activeId = this.store.getActiveRunId();
      const openRun = this.store.listRuns().find((candidate) => !isTerminalStatus(candidate.status));
      const active = activeId ? this.store.loadRun(activeId) : null;
      const blocking = openRun ?? (active && !isTerminalStatus(active.status) ? active : null);
      if (blocking) {
        throw new Error(`A dialectic run is already active (${blocking.runId}). Stop it with /dialectic-stop or let it finish.`);
      }
      if (activeId) this.store.setActiveRunId(null);
      const loaded = this.deps.initialSettings ?? loadDialecticSettings(this.cwd).settings;
      const settings: DialecticSettings = {
        ...loaded,
        dialectician: { ...loaded.dialectician },
      };
      if (input.dialectician) {
        const override = input.dialectician;
        if (typeof override.provider === "string" && override.provider.trim()) settings.dialectician.provider = override.provider.trim();
        if (typeof override.model === "string" && override.model.trim()) {
          settings.dialectician.model = override.model.trim();
          // Selecting a bare model without a provider replaces the previous provider.
          if (typeof override.provider !== "string" || !override.provider.trim()) delete settings.dialectician.provider;
        }
        if (override.thinkingLevel !== undefined) settings.dialectician.thinkingLevel = override.thinkingLevel;
      }
      if (input.maxStages !== undefined) {
        if (!Number.isInteger(input.maxStages) || input.maxStages < 1 || input.maxStages > 10) {
          throw new Error("maxStages must be an integer between 1 and 10.");
        }
        settings.maxStages = input.maxStages;
      }
      const runId = this.newRunId();
      const baseObjective = seed;
      const goalObjective = buildGoalObjective({
        runId,
        stage: 1,
        baseObjective,
        discoveryProtocol: settings.discoveryProtocol,
      });
      const createdAt = this.nowIso();
      const stage: StageRecord = {
        index: 1,
        baseObjective,
        goalObjective,
        marker: buildStageMarker(runId, 1),
        phase: "derived",
        spawnAttempts: 0,
      };
      const run: DialecticRun = {
        version: 1,
        runId,
        title: (input.title?.trim() || titleFromObjective(baseObjective, 80)).slice(0, 120),
        createdAt,
        updatedAt: createdAt,
        revision: 0,
        seedObjective: baseObjective,
        maxStages: settings.maxStages,
        requireAudit: settings.requireAudit,
        settings: toRunConfig(settings),
        status: "starting",
        activeStage: 1,
        stages: [stage],
        recovery: { count: 0, notes: [] },
      };
      this.store.createRun(run);
      this.store.setActiveRunId(runId);
      this.safeEnsureDiscoveryTemplate(runId, 1);
      this.appendEvent(runId, { type: "run_started", stage: 1, message: `Orchestration started with ${settings.maxStages} stage(s)` });
      this.notify(`Dialectic started: ${run.title} (${runId}, ${settings.maxStages} stage${settings.maxStages === 1 ? "" : "s"})`);
      const updated = await this.reconcileInternal(runId, "start");
      return updated ?? run;
    });
  }

  reconcileRun(runId: string, reason = "reconcile"): Promise<DialecticRun | null> {
    return this.enqueue(() => this.reconcileInternal(runId, reason));
  }

  recoverAll(reason = "recover"): Promise<DialecticRun[]> {
    return this.enqueue(async () => {
      if (this.disposed) return [];
      const results: DialecticRun[] = [];
      for (const runId of this.store.listRunIds()) {
        const run = this.store.loadRun(runId);
        if (!run) continue;
        if (isTerminalStatus(run.status)) {
          await this.repairTerminalRun(run);
          continue;
        }
        const updated = await this.reconcileInternal(runId, reason);
        if (updated) results.push(updated);
      }
      return results;
    });
  }

  stop(runId?: string, reason = "stopped by user"): Promise<DialecticRun | null> {
    return this.enqueue(async () => {
      const targetId = runId ?? this.store.getActiveRunId() ?? this.activeRun()?.runId;
      if (!targetId) return null;
      const existing = this.store.loadRun(targetId);
      if (!existing) return null;
      if (isTerminalStatus(existing.status)) {
        await this.repairTerminalRun(existing);
        return this.store.loadRun(targetId);
      }
      const latest = await this.setTerminalInternal(targetId, "halted", { haltReason: reason });
      if (!latest) return null;
      this.appendEvent(targetId, { type: "run_stopped", message: reason });
      this.notify(`Dialectic stopped: ${latest.runId} (${reason})`, "warning");
      return latest;
    });
  }

  onGoalEvent(rawEvent: GoalEventRecord | { v?: number; event?: GoalEventRecord }): void {
    const event = (rawEvent as { event?: GoalEventRecord })?.event ?? (rawEvent as GoalEventRecord);
    if (!event || typeof event !== "object" || typeof event.type !== "string") return;
    const relevant = new Set([
      "goal_created",
      "audit_result",
      "audit_skipped",
      "goal_completed",
      "goal_archived",
      "goal_paused",
      "goal_blocked",
      "goal_aborted",
      "goal_resumed",
    ]);
    if (!relevant.has(event.type)) return;
    void this.enqueue(async () => {
      if (this.disposed) return;
      const run = this.findRunForEvent(event);
      if (!run) return;
      if (event.type === "goal_completed" || event.type === "goal_archived") {
        const settings = resolveRunSettings(run, this.deps.initialSettings ?? DEFAULT_SETTINGS);
        await this.sleep(settings.transitionDelayMs ?? 75);
      }
      await this.reconcileInternal(run.runId, `event:${event.type}`);
    }).catch((error) => {
      this.log(`goal event handling failed: ${errorMessage(error)}`);
    });
  }

  /** Async variant for callers that need to await event processing. */
  async handleGoalEvent(rawEvent: GoalEventRecord): Promise<void> {
    this.onGoalEvent(rawEvent);
    await this.waitForIdle();
  }

  activeRun(): DialecticRun | null {
    const activeId = this.store.getActiveRunId();
    if (activeId) {
      const active = this.store.loadRun(activeId);
      if (active && !isTerminalStatus(active.status)) return active;
    }
    const runs = this.store.listRuns();
    return runs.find((run) => !isTerminalStatus(run.status)) ?? null;
  }

  recentRuns(limit = 10): DialecticRun[] {
    return this.store.listRuns().slice(0, limit);
  }

  hasActiveRun(): boolean {
    return this.activeRun() !== null;
  }

  statusText(): string {
    const active = this.activeRun();
    if (active) return formatRunStatus(active);
    const recent = this.recentRuns(1)[0];
    if (!recent) return "No dialectic runs.";
    return `No active dialectic run. Most recent:\n${formatRunStatus(recent)}`;
  }

  listText(): string {
    return formatRunList(this.recentRuns(50));
  }

  reportText(runId?: string): string | null {
    const run = runId ? this.store.loadRun(runId) : (this.activeRun() ?? this.recentRuns(1)[0] ?? null);
    if (!run) return null;
    const saved = this.store.readArtifact(run.runId, "report.md");
    if (saved && saved.trim()) return saved;
    return buildRunReport(run);
  }

  // -------------------------------------------------------------------------
  // Event routing and reconciliation
  // -------------------------------------------------------------------------

  private findRunForEvent(event: GoalEventRecord): DialecticRun | null {
    if (event.goalId) {
      for (const run of this.store.listRuns()) {
        if (isTerminalStatus(run.status)) continue;
        if (run.stages.some((stage) => stage.goalId === event.goalId)) return run;
      }
    }
    if (event.type === "goal_created") {
      const marker = parseStageMarker(objectiveFromEvent(event));
      if (marker) {
        const run = this.store.loadRun(marker.runId);
        if (run && !isTerminalStatus(run.status)) return run;
      }
    }
    return null;
  }

  private async reconcileInternal(runId: string, reason: string): Promise<DialecticRun | null> {
    if (this.disposed) return this.store.loadRun(runId);
    let run = this.store.loadRun(runId);
    if (!run) return null;
    if (isTerminalStatus(run.status)) {
      await this.repairTerminalRun(run);
      return this.store.loadRun(runId) ?? run;
    }

    const settings = resolveRunSettings(run, this.deps.initialSettings ?? DEFAULT_SETTINGS);
    const recoveryPass = reason === "startup" || reason === "resume" || reason === "recover";
    if (recoveryPass) {
      await this.recordRecovery(runId, `${reason}: reconciling durable state`);
      run = this.store.loadRun(runId) ?? run;
    }

    // 1. Bind any unbound stage by marker scans (goal files, ledger, snapshot).
    for (const candidate of [...run.stages]) {
      if (candidate.goalId) continue;
      const binding = this.safeFindByMarker(candidate.marker);
      let goalId = binding?.goalId;
      if (!goalId) {
        const snap = await this.safeSnapshot();
        const found = this.snapshotGoalMatches(snap, candidate.marker, runId, candidate.index);
        if (found) goalId = found;
      }
      if (!goalId) continue;
      const existing = this.store.loadRun(runId);
      if (!existing) return null;
      run = await this.store.updateRun(runId, (draft) => {
        const stage = draft.stages[candidate.index - 1];
        if (!stage || stage.goalId) return;
        stage.goalId = goalId;
        if (stage.phase === "derived" || stage.phase === "spawn_requested") stage.phase = "active";
        stage.goalCreatedAt ??= binding?.info?.createdAt ?? this.nowIso();
        if (binding?.info) stage.goalTitle = titleFromObjective(binding.info.objective);
        delete stage.lastSpawnError;
        if (draft.activeStage < candidate.index) draft.activeStage = candidate.index;
        if (draft.status === "starting" || draft.status === "transitioning") draft.status = "running";
      });
      this.appendEvent(runId, {
        type: "goal_bound",
        stage: candidate.index,
        goalId,
        message: `Adopted existing goal via ${binding?.source ?? "snapshot"} marker scan`,
      });
      await this.recordRecovery(runId, `adopted existing stage ${candidate.index} goal ${goalId} by marker`);
      this.notify(`Dialectic recovered stage ${candidate.index}: adopted goal ${goalId} without duplicating it.`, "info");
    }

    // 2. Refresh ledger/goal-file facts and detect completed goals.
    let snapshot = await this.safeSnapshot();

    for (const original of [...run.stages].sort((a, b) => a.index - b.index)) {
      let stage = run.stages[original.index - 1];
      if (!stage || !stage.goalId) continue;
      const goalId = stage.goalId;
      // Re-read the ledger inside the loop: awaits above (snapshot, locks) may
      // have let newer goal events land while this reconciliation was in flight.
      const events = readGoalEvents(this.cwd);
      const info = this.safeFindGoalFile(goalId);
      const goalEvents = eventsForGoal(events, goalId);
      const completion = latestCompletionAudit(events, goalId);
      const aborted = [...goalEvents].reverse().find((event) => event.type === "goal_aborted");
      const goalComplete = completion.completed || info?.status === "complete";

      const nextAudit = completion.audit ?? stage.audit;
      // Latest completion attempt owns the skip state; an older skip must not
      // poison a later independently approved completion.
      const nextAuditSkipped = completion.auditSkipped === true;
      const auditChanged = auditDiffers(stage.audit, nextAudit) || (stage.auditSkipped === true) !== nextAuditSkipped;
      const needsCompleteTransition =
        goalComplete && ["derived", "spawn_requested", "active"].includes(stage.phase);

      if (auditChanged || needsCompleteTransition) {
        run = await this.store.updateRun(runId, (draft) => {
          const target = draft.stages[original.index - 1];
          if (!target) return;
          if (nextAudit) target.audit = nextAudit;
          if (nextAuditSkipped) target.auditSkipped = true;
          else delete target.auditSkipped;
          if (goalComplete && ["derived", "spawn_requested", "active"].includes(target.phase)) {
            target.phase = "completed";
            target.goalCompletedAt = completion.completedAt ?? target.goalCompletedAt ?? this.nowIso();
            target.goalTitle ??= info ? titleFromObjective(info.objective) : undefined;
          }
          if (draft.activeStage < original.index) draft.activeStage = original.index;
        });
        if (auditChanged && nextAudit) {
          this.appendEvent(runId, {
            type: "audit_recorded",
            stage: original.index,
            goalId,
            message: `audit ${nextAudit.verdict}${nextAudit.provider ? ` (${nextAudit.provider}${nextAudit.model ? `/${nextAudit.model}` : ""})` : ""}`,
          });
        }
        if (needsCompleteTransition) {
          this.appendEvent(runId, {
            type: "stage_goal_completed",
            stage: original.index,
            goalId,
            message: completion.completedAt ?? targetCompletedAt(info) ?? this.nowIso(),
          });
          this.deps.crashHook?.("after-stage-complete");
        }
        stage = run.stages[original.index - 1]!;
      }

      if (aborted && !goalComplete && !["done", "completed", "transitioning"].includes(stage.phase)) {
        await this.failInternal(runId, `stage ${stage.index} goal was aborted: ${String(aborted.reason ?? "no reason given")}`);
        return this.store.loadRun(runId);
      }

      if (stage.phase === "completed" || stage.phase === "transitioning") {
        if (!this.auditGatePasses(stage, completion, settings)) {
          await this.haltInternal(runId, this.gateFailureReason(stage, completion, settings));
          return this.store.loadRun(runId);
        }
        if (stage.index >= run.maxStages) {
          await this.finalizeInternal(runId);
          return this.store.loadRun(runId);
        }
        await this.advanceTransition(runId, stage.index, settings, reason);
        return this.store.loadRun(runId);
      }
    }

    // 3. Handle the newest stage if it still needs spawning or focus/resume.
    run = this.store.loadRun(runId) ?? run;
    if (isTerminalStatus(run.status)) return run;
    const last = run.stages[run.stages.length - 1];
    if (!last) return run;

    if (!last.goalId && (last.phase === "derived" || last.phase === "spawn_requested")) {
      if (last.phase === "spawn_requested" && last.lastSpawnError) {
        if (reason === "watchdog" && last.lastSpawnAt && this.now().getTime() - Date.parse(last.lastSpawnAt) < 4000) {
          return run;
        }
        if (last.spawnAttempts >= 5) {
          await this.failInternal(runId, `could not create stage ${last.index} goal after ${last.spawnAttempts} attempts: ${last.lastSpawnError}`);
          return this.store.loadRun(runId);
        }
      }
      await this.spawnStageInternal(runId, last.index, settings, reason);
      return this.store.loadRun(runId);
    }

    if (last.goalId && (last.phase === "active" || last.phase === "spawn_requested" || last.phase === "derived")) {
      if (last.phase !== "active") {
        run = await this.store.updateRun(runId, (draft) => {
          const target = draft.stages[last.index - 1];
          if (target && target.goalId) target.phase = "active";
        });
      }
      await this.ensureActiveGoalHealthy(runId, last.index, snapshot, settings, reason);
      return this.store.loadRun(runId);
    }

    return run;
  }

  private auditGatePasses(_stage: StageRecord, completion: CompletionAuditInfo, settings: DialecticSettings): boolean {
    if (!settings.requireAudit) return true;
    if (completion.auditSkipped) return false;
    // Only the audit eligible for the latest completion request counts; an
    // older stage.audit (or an older audit_skipped) must never satisfy a newer attempt.
    const audit = completion.audit;
    if (!audit) return false;
    if (audit.verdict !== "approved") return false;
    if (audit.provider === "module") return false;
    return true;
  }

  private gateFailureReason(_stage: StageRecord, completion: CompletionAuditInfo, settings: DialecticSettings): string {
    if (!settings.requireAudit) return "unexpected audit gate failure";
    if (completion.auditSkipped) return "unaudited completion: audit was skipped; independent audit is required";
    const audit = completion.audit;
    if (!audit) return "unaudited completion: no eligible independent audit result was recorded";
    if (audit.provider === "module") return "unaudited completion: module bypass does not satisfy independent model audit requirement";
    return `completion audit did not approve (verdict: ${audit.verdict})`;
  }

  private async ensureActiveGoalHealthy(
    runId: string,
    stageIndex: number,
    cachedSnapshot: GoalBridgeSnapshot | null,
    settings: DialecticSettings,
    reason: string,
  ): Promise<void> {
    let run = this.store.loadRun(runId);
    const stage = run?.stages[stageIndex - 1];
    if (!run || !stage?.goalId) return;
    const goalId = stage.goalId;
    const info = this.safeFindGoalFile(goalId);
    const snapshot = cachedSnapshot ?? (await this.safeSnapshot());

    if (info?.status === "complete") {
      // Completion appeared after our main scan; run reconciliation again next tick.
      return;
    }

    const events = readGoalEvents(this.cwd);
    const goalEvents = eventsForGoal(events, goalId);
    const interruptedPause = isInterruptedPause(info, goalEvents);

    if (interruptedPause) {
      const focused = snapshot?.goal?.id === goalId;
      try {
        if (!focused) {
          await this.deps.bridge.focusGoal(goalId);
          this.appendEvent(runId, { type: "focus_restored", stage: stageIndex, goalId, message: "restored focus to dialectic goal" });
        }
        await this.deps.bridge.resumeGoal();
        await this.recordRecovery(runId, `resumed stage ${stageIndex} goal ${goalId} after interrupted dispatch`);
        this.appendEvent(runId, { type: "goal_resumed_after_interrupt", stage: stageIndex, goalId });
        this.notify(`Dialectic resumed stage ${stageIndex} goal ${goalId} after interruption.`, "info");
      } catch (error) {
        this.log(`failed to resume interrupted goal ${goalId}: ${errorMessage(error)}`);
      }
      return;
    }

    if (!snapshot) return;
    const open = snapshot.openGoals.some((goal) => goal.id === goalId) || snapshot.goal?.id === goalId;
    if (!open) {
      // If the file still exists as paused/active but the snapshot is stale, don't fail immediately.
      if (info && (info.status === "active" || info.status === "paused")) return;
      const completion = latestCompletionAudit(events, goalId);
      if (!completion.completed) {
        await this.failInternal(runId, `stage ${stageIndex} goal ${goalId} disappeared without completing or aborting`);
      }
      return;
    }

    const openEntry = snapshot.openGoals.find((goal) => goal.id === goalId);
    const snapshotPaused =
      (snapshot.goal?.id === goalId && snapshot.goal.statusCode === "paused") || openEntry?.status === "paused";
    const userPaused = info?.status === "paused" && info.stopReason === "user";
    // Never override an explicit user pause or a non-interruption pause.
    if (userPaused || (snapshotPaused && !interruptedPause)) return;

    if (snapshot.goal?.id !== goalId && openEntry) {
      try {
        await this.deps.bridge.focusGoal(goalId);
        this.appendEvent(runId, { type: "focus_restored", stage: stageIndex, goalId, message: "restored focus to open dialectic goal" });
        // The RPC `focus` action does not arm continuation; resume() renews the
        // allowance and schedules the focused active goal.
        if (info?.status !== "paused") {
          await this.deps.bridge.resumeGoal();
        }
        await this.recordRecovery(runId, `restored focus and continuation for stage ${stageIndex} goal ${goalId}`);
      } catch (error) {
        this.log(`failed to focus goal ${goalId}: ${errorMessage(error)}`);
      }
    } else if (run.status !== "running" && run.status !== "transitioning") {
      await this.store.updateRun(runId, (draft) => {
        draft.status = "running";
        draft.activeStage = stageIndex;
      });
    }
  }

  private async spawnStageInternal(
    runId: string,
    stageIndex: number,
    settings: DialecticSettings,
    reason: string,
  ): Promise<SpawnOutcome> {
    try {
      // Serialize scan -> reserve -> create -> bind across processes/sessions.
      return await this.store.withSpawnLock(runId, stageIndex, () =>
        this.spawnStageLocked(runId, stageIndex, settings, reason),
      );
    } catch (error) {
      const message = errorMessage(error);
      this.appendEvent(runId, { type: "goal_spawn_lock_failed", stage: stageIndex, message });
      this.log(`spawn lock error for ${runId} stage ${stageIndex}: ${message}`);
      return { error: message };
    }
  }

  private async spawnStageLocked(
    runId: string,
    stageIndex: number,
    settings: DialecticSettings,
    reason: string,
  ): Promise<SpawnOutcome> {
    void reason;
    let run = this.store.loadRun(runId);
    let stage = run?.stages[stageIndex - 1];
    if (!run || !stage) return { error: "stage not found" };
    if (stage.goalId) return { goalId: stage.goalId };

    // Re-check after acquiring the cross-process spawn lock; another instance
    // may have created and bound this stage while we waited.
    let binding = this.safeFindByMarker(stage.marker);
    let snapshot = await this.safeSnapshot();
    if (!binding) {
      const snapGoalId = this.snapshotGoalMatches(snapshot, stage.marker, runId, stageIndex);
      if (snapGoalId) binding = { goalId: snapGoalId, source: "snapshot" };
    }
    if (binding) {
      await this.bindExistingGoal(runId, stageIndex, binding, settings);
      await this.recordRecovery(runId, `adopted stage ${stageIndex} goal ${binding.goalId} before creating a duplicate`);
      return { goalId: binding.goalId };
    }

    run = await this.store.updateRun(runId, (draft) => {
      const target = draft.stages[stageIndex - 1];
      if (!target) return;
      target.phase = "spawn_requested";
      target.spawnAttempts += 1;
      target.lastSpawnAt = this.nowIso();
      delete target.lastSpawnError;
      draft.activeStage = stageIndex;
      draft.status = stageIndex === 1 ? "starting" : "transitioning";
    });
    stage = run.stages[stageIndex - 1]!;
    this.appendEvent(runId, {
      type: "goal_spawn_requested",
      stage: stageIndex,
      message: `create attempt ${stage.spawnAttempts}`,
    });

    let result: CreateGoalResult | undefined;
    try {
      result = await this.deps.bridge.createGoal(stage.goalObjective);
    } catch (error) {
      const message = errorMessage(error);
      // A timeout is an unknown outcome: scan markers before declaring failure.
      const adopted = await this.tryAdoptByMarker(runId, stageIndex, settings);
      if (adopted) {
        await this.recordRecovery(runId, `stage ${stageIndex} goal appeared after create error: ${message}`);
        return { goalId: adopted };
      }
      await this.store.updateRun(runId, (draft) => {
        const target = draft.stages[stageIndex - 1];
        if (target) {
          target.phase = "spawn_requested";
          target.lastSpawnError = message;
        }
      });
      this.appendEvent(runId, { type: "goal_spawn_failed", stage: stageIndex, message });
      this.notify(`Dialectic could not create stage ${stageIndex} goal yet: ${message}. Recovery will retry.`, "warning");
      return { error: message };
    }

    // Fault-injection point for transitions: the next goal now exists in pi-goal-x,
    // journal still says spawn_requested. (Initial stage creation is not a transition.)
    if (stageIndex > 1) this.deps.crashHook?.("after-spawn");

    let goalId: string | undefined;
    if (result?.goalId) {
      const snapGoal = result.snapshot?.goal;
      const parsed = snapGoal ? parseStageMarker(snapGoal.objective) : null;
      if (
        snapGoal?.id === result.goalId &&
        snapGoal.objective.includes(stage.marker) &&
        parsed &&
        parsed.runId === runId &&
        parsed.stage === stageIndex
      ) {
        goalId = result.goalId;
      }
    }
    if (!goalId) {
      goalId = (await this.tryAdoptByMarker(runId, stageIndex, settings)) ?? undefined;
    }
    if (!goalId) {
      const message = "goal-direct succeeded but no marker-matching goal id was observed; recovery will reconcile by marker";
      await this.store.updateRun(runId, (draft) => {
        const target = draft.stages[stageIndex - 1];
        if (target) target.lastSpawnError = message;
      });
      this.appendEvent(runId, { type: "goal_spawn_unconfirmed", stage: stageIndex, message });
      return { error: message };
    }

    await this.bindExistingGoal(runId, stageIndex, { goalId, source: "rpc" }, settings);
    const bound = this.store.loadRun(runId);
    const boundStage = bound?.stages[stageIndex - 1];
    this.appendEvent(runId, {
      type: "goal_spawned",
      stage: stageIndex,
      goalId,
      message: `attempt ${boundStage?.spawnAttempts ?? stage.spawnAttempts}`,
    });
    this.notify(`Dialectic stage ${stageIndex} started as goal ${goalId}.`, "info");
    return { goalId };
  }

  private async tryAdoptByMarker(runId: string, stageIndex: number, settings: DialecticSettings): Promise<string | null> {
    const run = this.store.loadRun(runId);
    const stage = run?.stages[stageIndex - 1];
    if (!stage) return null;
    let binding = this.safeFindByMarker(stage.marker);
    if (!binding) {
      const snapshot = await this.safeSnapshot();
      const goalId = this.snapshotGoalMatches(snapshot, stage.marker, runId, stageIndex);
      if (goalId) binding = { goalId, source: "snapshot" };
    }
    if (!binding) return null;
    await this.bindExistingGoal(runId, stageIndex, binding, settings);
    return binding.goalId;
  }

  private async bindExistingGoal(
    runId: string,
    stageIndex: number,
    binding: MarkerBinding,
    settings: DialecticSettings,
  ): Promise<void> {
    const info = binding.info ?? this.safeFindGoalFile(binding.goalId);
    await this.store.updateRun(runId, (draft) => {
      const target = draft.stages[stageIndex - 1];
      if (!target) return;
      target.goalId = binding.goalId;
      target.phase = "active";
      target.goalCreatedAt ??= info?.createdAt ?? this.nowIso();
      target.goalTitle ??= info ? titleFromObjective(info.objective) : undefined;
      delete target.lastSpawnError;
      draft.activeStage = stageIndex;
      draft.status = "running";
    });
    this.safeEnsureDiscoveryTemplate(runId, stageIndex);
    void settings;
  }

  private async captureDiscoveries(
    runId: string,
    stageIndex: number,
  ): Promise<{ ok: true; bundle: DiscoveryBundle } | { ok: false; error: string }> {
    try {
      const run = this.store.loadRun(runId);
      const stage = run?.stages[stageIndex - 1];
      if (!run || !stage) return { ok: false, error: "stage not found" };
      const goalInfo = stage.goalId ? this.safeFindGoalFile(stage.goalId) : null;
      const events = stage.goalId ? eventsForGoal(readGoalEvents(this.cwd), stage.goalId) : [];
      const discoveryMarkdown = this.store.readArtifact(runId, discoveryArtifactRelPath(stageIndex));
      const bundle: DiscoveryBundle = extractDiscoveries({
        stage,
        goalInfo,
        goalEvents: events,
        discoveryMarkdown,
        now: this.nowIso(),
      });
      this.store.writeArtifact(runId, discoveryJsonRelPath(stageIndex), `${JSON.stringify(bundle, null, 2)}\n`);
      this.store.writeArtifact(
        runId,
        discoveryMarkdownRelPath(stageIndex),
        renderDiscoveryBundle(bundle, { maxChars: 30000 }),
      );
      return { ok: true, bundle };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  }

  private async advanceTransition(
    runId: string,
    fromStageIndex: number,
    settings: DialecticSettings,
    reason: string,
  ): Promise<void> {
    let run = this.store.loadRun(runId);
    if (!run) return;
    let fromStage = run.stages[fromStageIndex - 1];
    if (!fromStage) return;
    const nextIndex = fromStageIndex + 1;
    let nextStage = run.stages[nextIndex - 1];

    if (!nextStage) {
      // Capture discoveries once.
      if (!fromStage.discoveries) {
        const captured = await this.captureDiscoveries(runId, fromStageIndex);
        if (!captured.ok) {
          await this.failInternal(runId, `discovery capture for stage ${fromStageIndex} failed: ${captured.error}`);
          return;
        }
        const bundle = captured.bundle;
        run = await this.store.updateRun(runId, (draft) => {
          const target = draft.stages[fromStageIndex - 1];
          if (!target) return;
          target.discoveries = bundle;
          target.phase = "transitioning";
          draft.status = "transitioning";
          draft.activeStage = nextIndex;
        });
        this.appendEvent(runId, {
          type: "discoveries_captured",
          stage: fromStageIndex,
          goalId: fromStage.goalId,
          message: `fromDiscoveryFile=${bundle.fromDiscoveryFile} findings=${bundle.findings.length} questions=${bundle.openQuestions.length} evidence=${bundle.taskEvidence.length}`,
        });
        fromStage = run.stages[fromStageIndex - 1]!;
      } else if (fromStage.phase !== "transitioning" || run.status !== "transitioning" || run.activeStage !== nextIndex) {
        run = await this.store.updateRun(runId, (draft) => {
          const target = draft.stages[fromStageIndex - 1];
          if (!target) return;
          target.phase = "transitioning";
          draft.status = "transitioning";
          draft.activeStage = nextIndex;
        });
        fromStage = run.stages[fromStageIndex - 1]!;
      }

      const goalInfo = this.safeFindGoalFile(fromStage.goalId ?? "");
      let outcome;
      try {
        outcome = await deriveNextObjective({
          run,
          fromStage,
          nextStageIndex: nextIndex,
          discoveries: fromStage.discoveries!,
          goalInfo,
          model: this.deps.getModel?.(),
          allowFallback: settings.allowDeterministicFallback,
          maxAttempts: settings.maxDerivationAttempts,
          now: this.nowIso(),
        });
      } catch (error) {
        await this.failInternal(runId, `derivation for stage ${nextIndex} failed: ${errorMessage(error)}`);
        return;
      }
      if (this.disposed) return;
      const derivation = outcome.derivation;
      const baseObjective = stripDialecticMarkers(derivation.nextObjective).trim();
      if (normalizeObjectiveForCompare(baseObjective) === normalizeObjectiveForCompare(fromStage.baseObjective)) {
        await this.failInternal(runId, `derivation for stage ${nextIndex} repeated the previous objective`);
        return;
      }
      const goalObjective = buildGoalObjective({
        runId,
        stage: nextIndex,
        baseObjective,
        discoveryProtocol: settings.discoveryProtocol,
      });
      const marker = buildStageMarker(runId, nextIndex);
      try {
        this.store.writeArtifact(runId, derivationJsonRelPath(fromStageIndex), `${JSON.stringify(derivation, null, 2)}\n`);
        this.store.writeArtifact(runId, objectiveMarkdownRelPath(nextIndex), `${goalObjective}\n`);
      } catch (error) {
        await this.failInternal(runId, `failed to persist derivation artifacts for stage ${nextIndex}: ${errorMessage(error)}`);
        return;
      }

      run = await this.store.updateRun(runId, (draft) => {
        const previous = draft.stages[fromStageIndex - 1];
        if (previous) previous.phase = "done";
        const stage: StageRecord = {
          index: nextIndex,
          baseObjective,
          goalObjective,
          marker,
          phase: "derived",
          spawnAttempts: 0,
          derivation,
        };
        if (draft.stages.length < nextIndex) draft.stages.push(stage);
        else draft.stages[nextIndex - 1] = stage;
        draft.status = "transitioning";
        draft.activeStage = nextIndex;
      });
      this.safeEnsureDiscoveryTemplate(runId, nextIndex);
      this.appendEvent(runId, {
        type: "derivation_completed",
        stage: nextIndex,
        message: `method=${derivation.method} attempts=${derivation.attempts} title=${derivation.title}`,
      });
      this.notify(
        `Dialectic derivation complete (${derivation.method}): stage ${nextIndex} — ${derivation.title}`,
        "info",
      );
      this.deps.crashHook?.("after-derived");
      nextStage = run.stages[nextIndex - 1];
    }

    if (nextStage && !nextStage.goalId && (nextStage.phase === "derived" || nextStage.phase === "spawn_requested")) {
      // If spawn_requested already failed once, allow recovery to retry unless attempts exhausted.
      if (nextStage.phase === "spawn_requested" && nextStage.spawnAttempts >= 5 && nextStage.lastSpawnError) {
        await this.failInternal(
          runId,
          `could not create stage ${nextIndex} goal after ${nextStage.spawnAttempts} attempts: ${nextStage.lastSpawnError}`,
        );
        return;
      }
      await this.spawnStageInternal(runId, nextIndex, settings, reason);
    }
  }

  private async finalizeInternal(runId: string): Promise<void> {
    let run = this.store.loadRun(runId);
    if (!run) return;
    const lastIndex = run.stages.length;
    const lastStage = run.stages[lastIndex - 1];
    if (lastStage && !lastStage.discoveries) {
      const captured = await this.captureDiscoveries(runId, lastIndex);
      if (!captured.ok) {
        await this.failInternal(runId, `final stage discovery capture failed: ${captured.error}`);
        return;
      }
      run = await this.store.updateRun(runId, (draft) => {
        const target = draft.stages[lastIndex - 1];
        if (target) target.discoveries = captured.bundle;
      });
    }
    const latest = await this.setTerminalInternal(runId, "complete", {
      mutate: (draft) => {
        const last = draft.stages[draft.stages.length - 1];
        if (last) last.phase = "done";
        draft.activeStage = draft.stages.length;
        draft.haltReason = undefined;
      },
    });
    if (!latest) return;
    this.appendEvent(runId, { type: "run_completed", message: `completed ${latest.stages.length} stage(s)` });
    this.notify(`Dialectic complete: ${latest.title} (${latest.runId})`, "info");
  }

  private async haltInternal(runId: string, reason: string): Promise<void> {
    const updated = await this.setTerminalInternal(runId, "halted", { haltReason: reason });
    if (!updated) return;
    this.appendEvent(runId, { type: "run_halted", message: reason });
    this.notify(`Dialectic halted: ${updated.title} — ${reason}`, "warning");
  }

  private async failInternal(runId: string, reason: string): Promise<void> {
    const updated = await this.setTerminalInternal(runId, "failed", { haltReason: reason });
    if (!updated) return;
    this.appendEvent(runId, { type: "run_failed", message: reason });
    this.notify(`Dialectic failed: ${updated.title} — ${reason}`, "error");
  }

  /**
   * Write the report for the projected terminal state, then atomically persist
   * the terminal status plus reportPath, then clear the active run. A crash
   * between any two steps is repaired by repairTerminalRun on the next
   * startup/recovery pass.
   */
  private async setTerminalInternal(
    runId: string,
    status: "complete" | "halted" | "failed",
    opts: { haltReason?: string; mutate?: (draft: DialecticRun) => void } = {},
  ): Promise<DialecticRun | null> {
    const current = this.store.loadRun(runId);
    if (!current) return null;
    if (isTerminalStatus(current.status)) {
      await this.repairTerminalRun(current);
      return this.store.loadRun(runId) ?? current;
    }
    const reportRel = `.pi/dialectic/runs/${runId}/report.md`;
    const projected = structuredClone(current);
    opts.mutate?.(projected);
    projected.revision = current.revision + 1;
    projected.updatedAt = this.nowIso();
    projected.status = status;
    if (opts.haltReason !== undefined) projected.haltReason = opts.haltReason;
    projected.reportPath = reportRel;
    try {
      this.store.writeArtifact(runId, "report.md", buildRunReport(projected));
    } catch (error) {
      this.log(`failed to write report for ${runId}: ${errorMessage(error)}`);
    }
    const updated = await this.store.updateRun(runId, (draft) => {
      opts.mutate?.(draft);
      draft.status = status;
      if (opts.haltReason !== undefined) draft.haltReason = opts.haltReason;
      draft.reportPath = reportRel;
    });
    this.clearActiveIfMatch(runId);
    return updated;
  }

  /** Repair terminal runs left by a crash before report/active-state cleanup. */
  private async repairTerminalRun(run: DialecticRun): Promise<void> {
    if (!isTerminalStatus(run.status)) return;
    const reportRel = `.pi/dialectic/runs/${run.runId}/report.md`;
    let reportMissing = false;
    try {
      reportMissing = this.store.readArtifact(run.runId, "report.md") === null;
    } catch {
      reportMissing = true;
    }
    if (reportMissing) {
      try {
        this.store.writeArtifact(run.runId, "report.md", buildRunReport(run));
      } catch (error) {
        this.log(`terminal repair failed to write report for ${run.runId}: ${errorMessage(error)}`);
      }
    }
    if (run.reportPath !== reportRel) {
      try {
        await this.store.updateRun(run.runId, (draft) => {
          draft.reportPath = reportRel;
        });
      } catch (error) {
        this.log(`terminal repair failed to update reportPath for ${run.runId}: ${errorMessage(error)}`);
      }
    }
    this.clearActiveIfMatch(run.runId);
  }

  private safeEnsureDiscoveryTemplate(runId: string, stage: number): void {
    try {
      this.store.ensureDiscoveryTemplate(runId, stage);
    } catch (error) {
      this.log(`failed to ensure discovery template for stage ${stage}: ${errorMessage(error)}`);
    }
  }

  private clearActiveIfMatch(runId: string): void {
    try {
      if (this.store.getActiveRunId() === runId) this.store.setActiveRunId(null);
    } catch (error) {
      this.log(`failed to clear active run id: ${errorMessage(error)}`);
    }
  }

  private newRunId(): string {
    const date = this.now();
    const pad = (value: number, width = 2) => String(value).padStart(width, "0");
    const stamp = `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
    return `d-${stamp}-${randomBytes(4).toString("hex")}`;
  }
}

function targetCompletedAt(info: GoalFileInfo | null): string | undefined {
  return info?.updatedAt;
}

function isInterruptedPause(info: GoalFileInfo | null, goalEvents: GoalEventRecord[]): boolean {
  if (info?.status === "paused") {
    const reason = info.pauseReason ?? "";
    if (info.stopReason === "agent" && /previous autonomous execution was interrupted/i.test(reason)) return true;
    if (info.stopReason === "user") return false;
  }
  let pausedInterrupted = false;
  for (const event of goalEvents) {
    if (event.type === "goal_paused") {
      const reason = typeof event.reason === "string" ? event.reason : "";
      if (/previous autonomous execution was interrupted/i.test(reason)) pausedInterrupted = true;
    } else if (event.type === "goal_resumed" || event.type === "goal_completed" || event.type === "goal_aborted") {
      pausedInterrupted = false;
    }
  }
  return pausedInterrupted;
}
