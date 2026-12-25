import * as fs from "node:fs";
import * as path from "node:path";
import type {
  AuditResultRecord,
  CreateGoalResult,
  GoalBridge,
  GoalBridgeSnapshot,
  GoalEventRecord,
  GoalFileInfo,
} from "../src/types.ts";
import { appendLedgerEvent, writeGoalFile } from "./test-fixtures.ts";

interface FakeGoal {
  id: string;
  objective: string;
  status: string;
  stopReason?: string;
  pauseReason?: string;
  schedulerPhase?: string;
  filePath: string;
  taskEvidence?: Array<{ id: string; title: string; evidence: string }>;
}

export class FakeGoalBridge implements GoalBridge {
  readonly cwd: string;
  readonly goals = new Map<string, FakeGoal>();
  readonly listeners = new Set<(event: GoalEventRecord) => void>();
  readonly calls: Array<{ method: string; args: unknown }> = [];
  createCalls = 0;
  focusCalls = 0;
  resumeCalls = 0;
  pauseCalls = 0;
  snapshotCalls = 0;
  focusedId: string | null = null;
  suppressEvents: Set<string> = new Set();
  snapshotError: Error | null = null;
  createErrorBefore: Error | null = null;
  createErrorAfter: Error | null = null;
  private nextGoal = 1;

  constructor(cwd: string) {
    this.cwd = cwd;
  }

  private writeGoal(goal: FakeGoal): void {
    writeGoalFile(this.cwd, {
      id: goal.id,
      objective: goal.objective,
      status: goal.status,
      stopReason: goal.stopReason,
      pauseReason: goal.pauseReason,
      schedulerPhase: goal.schedulerPhase,
      tasks: goal.taskEvidence?.map((task) => ({
        id: task.id,
        title: task.title,
        status: "complete",
        evidence: task.evidence,
      })),
    });
  }

  private snapshotGoal(goal: FakeGoal): NonNullable<GoalBridgeSnapshot["goal"]> {
    return {
      id: goal.id,
      objective: goal.objective,
      title: goal.objective.split("\n")[0] ?? goal.id,
      statusCode: goal.status === "active" ? "running" : goal.status,
      statusLabel: goal.status,
      filePath: goal.filePath,
    };
  }

  async snapshot(): Promise<GoalBridgeSnapshot> {
    this.snapshotCalls += 1;
    if (this.snapshotError) throw this.snapshotError;
    const focused = this.focusedId ? this.goals.get(this.focusedId) ?? null : null;
    return {
      v: 1,
      sessionId: "fake-session",
      focused: focused !== null,
      goal: focused ? this.snapshotGoal(focused) : null,
      openGoals: [...this.goals.values()].map((goal) => ({
        id: goal.id,
        title: goal.objective.split("\n")[0] ?? goal.id,
        status: goal.status,
      })),
      auditor: { enabled: true, mode: "on", reason: "enabled" },
      auditResult: null,
    };
  }

  async createGoal(objective: string): Promise<CreateGoalResult> {
    this.createCalls += 1;
    this.calls.push({ method: "createGoal", args: objective });
    if (this.createErrorBefore) throw this.createErrorBefore;
    const id = `goal-${this.nextGoal++}`;
    const filePath = writeGoalFile(this.cwd, {
      id,
      objective,
      status: "active",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const goal: FakeGoal = { id, objective, status: "active", filePath };
    this.goals.set(id, goal);
    this.focusedId = id;
    appendLedgerEvent(this.cwd, {
      type: "goal_created",
      goalId: id,
      objective,
      sisyphus: false,
      autoContinue: true,
      at: new Date().toISOString(),
    });
    this.emit({ type: "goal_created", goalId: id, objective, at: new Date().toISOString() });
    if (this.createErrorAfter) throw this.createErrorAfter;
    return { goalId: id, snapshot: await this.snapshot() };
  }

  async focusGoal(goalId: string): Promise<void> {
    this.focusCalls += 1;
    this.calls.push({ method: "focusGoal", args: goalId });
    if (!this.goals.has(goalId)) throw new Error(`unknown goal ${goalId}`);
    this.focusedId = goalId;
  }

  async resumeGoal(): Promise<void> {
    this.resumeCalls += 1;
    this.calls.push({ method: "resumeGoal", args: null });
    const goal = this.focusedId ? this.goals.get(this.focusedId) : undefined;
    if (goal) {
      goal.status = "active";
      goal.stopReason = undefined;
      goal.pauseReason = undefined;
      goal.schedulerPhase = "ready";
      this.writeGoal(goal);
      appendLedgerEvent(this.cwd, {
        type: "goal_resumed",
        goalId: goal.id,
        reason: "user",
        at: new Date().toISOString(),
      });
    }
  }

  async pauseGoal(): Promise<void> {
    this.pauseCalls += 1;
    this.calls.push({ method: "pauseGoal", args: null });
    const goal = this.focusedId ? this.goals.get(this.focusedId) : undefined;
    if (goal) {
      goal.status = "paused";
      goal.stopReason = "user";
      this.writeGoal(goal);
    }
  }

  onGoalEvent(handler: (event: GoalEventRecord) => void): () => void {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }

  dispose(): void {
    this.listeners.clear();
  }

  emit(event: GoalEventRecord): void {
    if (this.suppressEvents.has(event.type)) return;
    for (const listener of [...this.listeners]) listener(event);
  }

  completeGoal(
    goalId: string,
    opts: {
      audit?: AuditResultRecord | "skipped" | null;
      archive?: boolean;
      taskEvidence?: Array<{ id: string; title: string; evidence: string }>;
      writeFile?: boolean;
    } = {},
  ): void {
    const goal = this.goals.get(goalId);
    if (!goal) throw new Error(`unknown goal ${goalId}`);
    const at = new Date().toISOString();
    if (opts.taskEvidence) {
      goal.taskEvidence = opts.taskEvidence;
      this.writeGoal(goal);
    }
    appendLedgerEvent(this.cwd, { type: "completion_requested", goalId, at });
    if (opts.audit === "skipped") {
      appendLedgerEvent(this.cwd, { type: "audit_skipped", goalId, reason: "disabled", at });
    } else if (opts.audit) {
      appendLedgerEvent(this.cwd, {
        type: "audit_result",
        goalId,
        verdict: opts.audit.verdict,
        report: opts.audit.report,
        auditId: opts.audit.auditId,
        provider: opts.audit.provider,
        model: opts.audit.model,
        at: opts.audit.at ?? at,
      });
      this.emit({ type: "audit_result", goalId, verdict: opts.audit.verdict, report: opts.audit.report, at: opts.audit.at ?? at });
    }
    // `audit` may be an audit result, "skipped", or null/undefined for an
    // unaudited completion. All three still mark the goal complete.
    goal.status = "complete";
    if (opts.writeFile !== false) this.writeGoal(goal);
    appendLedgerEvent(this.cwd, { type: "goal_completed", goalId, at });
    if (this.focusedId === goalId) this.focusedId = null;
    this.emit({ type: "goal_completed", goalId, at });
    if (opts.archive !== false) this.emit({ type: "goal_archived", goalId, at });
  }

  setPausedInterrupted(goalId: string): void {
    const goal = this.goals.get(goalId);
    if (!goal) throw new Error(`unknown goal ${goalId}`);
    goal.status = "paused";
    goal.stopReason = "agent";
    goal.pauseReason = "Previous autonomous execution was interrupted. Use /goal-resume; its dispatch will not be replayed.";
    goal.schedulerPhase = "idle";
    this.writeGoal(goal);
  }

  rewriteGoal(goal: FakeGoal): GoalFileInfo {
    this.writeGoal(goal);
    return { id: goal.id, objective: goal.objective, status: goal.status, archived: false, path: goal.filePath };
  }

  hasDiscoveryTemplate(runId: string, stage: number): boolean {
    return fs.existsSync(path.join(this.cwd, ".pi", "dialectic", "runs", runId, "discoveries", `stage-${stage}.md`));
  }
}
