import { randomUUID } from "node:crypto";
import type {
  CreateGoalResult,
  GoalBridge,
  GoalBridgeSnapshot,
  GoalBridgeSnapshotGoal,
  GoalEventRecord,
} from "./types.ts";

/** Request channel documented by pi-goal-x `docs/host-rpc.md`. */
export const GOAL_RPC_REQUEST = "pi-goal:rpc:v1:request";
/** Replies arrive on `GOAL_RPC_REPLY_PREFIX + requestId`. */
export const GOAL_RPC_REPLY_PREFIX = "pi-goal:rpc:v1:reply:";
/** Channel where pi-goal-x publishes every ledger event as `{ v: 1, event }`. */
export const GOAL_EVENT_CHANNEL = "pi-goal:event:v1";

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export interface GoalEventBusLike {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): () => void;
}

export class GoalRpcError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "GoalRpcError";
    this.code = code;
  }
}

export type TimeoutHandle = unknown;
export type SetTimeoutFn = (callback: () => void, ms: number) => TimeoutHandle;
export type ClearTimeoutFn = (handle: TimeoutHandle) => void;

export interface EventBusGoalBridgeOptions {
  events: GoalEventBusLike;
  getSessionId: () => string | null | undefined;
  requestTimeoutMs?: number;
  setTimeoutFn?: SetTimeoutFn;
  clearTimeoutFn?: ClearTimeoutFn;
  randomId?: () => string;
  onHandlerError?: (error: unknown) => void;
}

interface PendingRequest {
  reject: (error: GoalRpcError) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function invalidReply(method: string, detail: string): GoalRpcError {
  return new GoalRpcError("invalid_reply", `Malformed goal RPC reply for ${method}: ${detail}`);
}

function parseGoalEventEnvelope(raw: unknown): GoalEventRecord | null {
  if (!isRecord(raw) || raw.v !== 1) return null;
  const event = raw.event;
  if (!isRecord(event)) return null;
  if (typeof event.type !== "string" || event.type.length === 0) return null;
  return event as GoalEventRecord;
}

function normalizeSnapshotGoal(raw: unknown, method: string): GoalBridgeSnapshotGoal | null {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw)) throw invalidReply(method, "goal must be an object or null.");
  const id = asString(raw.id);
  if (!id) throw invalidReply(method, "goal.id must be a non-empty string.");
  const goal: GoalBridgeSnapshotGoal = { id, objective: asString(raw.objective) ?? "" };
  const title = asString(raw.title);
  if (title !== undefined) goal.title = title;
  if (raw.status !== undefined && raw.status !== null) {
    if (!isRecord(raw.status)) throw invalidReply(method, "goal.status must be an object.");
    const statusCode = asString(raw.status.code);
    if (statusCode !== undefined) goal.statusCode = statusCode;
    const statusLabel = asString(raw.status.label);
    if (statusLabel !== undefined) goal.statusLabel = statusLabel;
  }
  const filePath = asString(raw.filePath);
  if (filePath !== undefined) goal.filePath = filePath;
  return goal;
}

function normalizeOpenGoal(raw: unknown, method: string): GoalBridgeSnapshot["openGoals"][number] {
  if (!isRecord(raw)) throw invalidReply(method, "openGoals entries must be objects.");
  const id = asString(raw.id);
  if (!id) throw invalidReply(method, "openGoals entries must carry a non-empty string id.");
  const entry: GoalBridgeSnapshot["openGoals"][number] = { id };
  const title = asString(raw.title);
  if (title !== undefined) entry.title = title;
  const status = asString(raw.status);
  if (status !== undefined) entry.status = status;
  const tokens = asFiniteNumber(raw.tokens);
  if (tokens !== undefined) entry.tokens = tokens;
  return entry;
}

function normalizeAuditor(raw: unknown, method: string): GoalBridgeSnapshot["auditor"] {
  if (raw === undefined || raw === null) return null;
  if (!isRecord(raw)) throw invalidReply(method, "auditor must be an object or null.");
  const auditor: NonNullable<GoalBridgeSnapshot["auditor"]> = {};
  if (typeof raw.enabled === "boolean") auditor.enabled = raw.enabled;
  const mode = asString(raw.mode);
  if (mode !== undefined) auditor.mode = mode;
  const reason = asString(raw.reason);
  if (reason !== undefined) auditor.reason = reason;
  return auditor;
}

function normalizeAuditResult(raw: unknown, method: string): GoalBridgeSnapshot["auditResult"] {
  if (raw === undefined || raw === null) return null;
  if (!isRecord(raw)) throw invalidReply(method, "auditResult must be an object or null.");
  const verdict = asString(raw.verdict);
  const report = asString(raw.report);
  const at = asString(raw.at);
  if (verdict === undefined || report === undefined || at === undefined) {
    throw invalidReply(method, "auditResult requires string verdict, report, and at.");
  }
  return { verdict, report, at };
}

/**
 * Talks to pi-goal-x over Pi's event bus only, per `docs/host-rpc.md`.
 * Every request gets a unique id and its own reply channel, and a timeout is
 * reported as `timeout` so callers treat the outcome as unknown, never failed.
 */
export class EventBusGoalBridge implements GoalBridge {
  private readonly events: GoalEventBusLike;
  private readonly getSessionId: () => string | null | undefined;
  private readonly requestTimeoutMs: number;
  private readonly setTimeoutFn: SetTimeoutFn;
  private readonly clearTimeoutFn: ClearTimeoutFn;
  private readonly randomId: () => string;
  private readonly onHandlerError: (error: unknown) => void;
  private readonly pending = new Set<PendingRequest>();
  private readonly goalEventUnsubs = new Set<() => void>();
  private disposed = false;

  constructor(options: EventBusGoalBridgeOptions) {
    this.events = options.events;
    this.getSessionId = options.getSessionId;
    const timeout = options.requestTimeoutMs;
    this.requestTimeoutMs = typeof timeout === "number" && Number.isFinite(timeout) && timeout >= 0
      ? Math.floor(timeout)
      : DEFAULT_REQUEST_TIMEOUT_MS;
    this.setTimeoutFn = options.setTimeoutFn ?? ((callback, ms) => setTimeout(callback, ms));
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.randomId = options.randomId ?? (() => randomUUID());
    this.onHandlerError = options.onHandlerError ?? ((error) => {
      console.error("[pi-dialectic] goal event handler failed:", error);
    });
  }

  async snapshot(): Promise<GoalBridgeSnapshot> {
    const reply = await this.request<unknown>("snapshot");
    return this.normalizeSnapshot(reply.data, "snapshot", reply.sessionId);
  }

  async createGoal(objective: string): Promise<CreateGoalResult> {
    return this.runAction({ name: "command", id: "goal-direct", args: objective });
  }

  async focusGoal(goalId: string): Promise<void> {
    await this.runAction({ name: "focus", goalId });
  }

  async resumeGoal(): Promise<void> {
    await this.runAction({ name: "resume" });
  }

  async pauseGoal(): Promise<void> {
    await this.runAction({ name: "pause" });
  }

  onGoalEvent(handler: (event: GoalEventRecord) => void): () => void {
    if (this.disposed) return () => {};
    let stopped = false;
    let unsubscribeChannel: (() => void) | null = null;
    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      this.goalEventUnsubs.delete(stop);
      const unsubscribe = unsubscribeChannel;
      unsubscribeChannel = null;
      if (unsubscribe) {
        try { unsubscribe(); } catch { /* The bus is best effort. */ }
      }
    };
    unsubscribeChannel = this.events.on(GOAL_EVENT_CHANNEL, (raw: unknown) => {
      if (stopped) return;
      const event = parseGoalEventEnvelope(raw);
      if (!event) return;
      try {
        handler(event);
      } catch (error) {
        try { this.onHandlerError(error); } catch { /* Ignore reporting failures. */ }
      }
    });
    this.goalEventUnsubs.add(stop);
    return stop;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const stop of [...this.goalEventUnsubs]) {
      try { stop(); } catch { /* The bus is best effort. */ }
    }
    this.goalEventUnsubs.clear();
    for (const pending of [...this.pending]) {
      pending.reject(new GoalRpcError("disposed", "Goal bridge was disposed before the reply arrived."));
    }
    this.pending.clear();
  }

  private currentSessionId(): string {
    try {
      const value = this.getSessionId();
      return typeof value === "string" ? value : "";
    } catch {
      return "";
    }
  }

  private async runAction(params: Record<string, unknown>): Promise<CreateGoalResult> {
    const label = `action:${String(params.name ?? "")}`;
    const reply = await this.request<unknown>("action", params);
    const data = reply.data;
    if (!isRecord(data)) throw invalidReply(label, "action data must be an object.");
    if (data.ok !== true) {
      const nestedError = isRecord(data.error) ? data.error : undefined;
      const code = asString(nestedError?.code);
      const message = asString(nestedError?.message);
      if (code || message) {
        throw new GoalRpcError(code && code.length > 0 ? code : "failed", message && message.length > 0 ? message : `Goal RPC ${label} failed.`);
      }
      throw invalidReply(label, "action data must include ok: true.");
    }
    const snapshot = data.snapshot === undefined || data.snapshot === null
      ? undefined
      : this.normalizeSnapshot(data.snapshot, label, reply.sessionId);
    return { goalId: snapshot?.goal?.id, snapshot };
  }

  private normalizeSnapshot(
    data: unknown,
    method: string,
    expectedSessionId: string = this.currentSessionId(),
  ): GoalBridgeSnapshot {
    if (!isRecord(data)) throw invalidReply(method, "snapshot data must be an object.");
    const goal = normalizeSnapshotGoal(data.goal, method);
    let openGoals: GoalBridgeSnapshot["openGoals"] = [];
    if (data.openGoals !== undefined && data.openGoals !== null) {
      if (!Array.isArray(data.openGoals)) throw invalidReply(method, "openGoals must be an array.");
      openGoals = data.openGoals.map((entry) => normalizeOpenGoal(entry, method));
    }
    const rawSessionId = asString(data.sessionId);
    if (rawSessionId && rawSessionId.length > 0 && expectedSessionId && rawSessionId !== expectedSessionId) {
      throw new GoalRpcError(
        "session_mismatch",
        `Goal RPC ${method} reply belongs to a different session (${rawSessionId}); expected ${expectedSessionId}.`,
      );
    }
    return {
      ...(typeof data.v === "number" ? { v: data.v } : {}),
      sessionId: rawSessionId && rawSessionId.length > 0 ? rawSessionId : expectedSessionId,
      ...(typeof data.at === "string" ? { at: data.at } : {}),
      focused: typeof data.focused === "boolean" ? data.focused : goal !== null,
      goal,
      openGoals,
      auditor: normalizeAuditor(data.auditor, method),
      auditResult: normalizeAuditResult(data.auditResult, method),
    };
  }

  private request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<{ data: T; sessionId: string }> {
    if (this.disposed) {
      return Promise.reject(new GoalRpcError("disposed", `Goal bridge is disposed; cannot send ${method}.`));
    }
    const sessionId = this.currentSessionId();
    if (sessionId.trim().length === 0) {
      return Promise.reject(new GoalRpcError("unavailable", `No active session id is available for goal RPC ${method}.`));
    }
    const requestId = this.randomId();
    const replyChannel = `${GOAL_RPC_REPLY_PREFIX}${requestId}`;
    const timeoutMs = this.requestTimeoutMs;

    return new Promise<{ data: T; sessionId: string }>((resolve, reject) => {
      let settled = false;
      let unsubscribe: (() => void) | null = null;
      let timerHandle: TimeoutHandle;
      let timerActive = false;
      let pending: PendingRequest | null = null;

      const cleanup = (): void => {
        const stop = unsubscribe;
        unsubscribe = null;
        if (stop) {
          try { stop(); } catch { /* The bus is best effort. */ }
        }
        if (timerActive) {
          timerActive = false;
          const handle = timerHandle;
          timerHandle = undefined;
          try { this.clearTimeoutFn(handle); } catch { /* Ignore cleanup failures. */ }
        }
      };

      const fail = (error: GoalRpcError): void => {
        if (settled) return;
        settled = true;
        if (pending) this.pending.delete(pending);
        cleanup();
        reject(error);
      };

      const succeed = (value: T): void => {
        if (settled) return;
        settled = true;
        if (pending) this.pending.delete(pending);
        cleanup();
        resolve({ data: value, sessionId });
      };

      const handleReply = (raw: unknown): void => {
        if (settled) return;
        if (!isRecord(raw)) { fail(invalidReply(method, "reply must be an object.")); return; }
        if (raw.v !== 1) { fail(invalidReply(method, "reply version must be 1.")); return; }
        if (raw.requestId !== requestId) { fail(invalidReply(method, "reply requestId does not match.")); return; }
        if (raw.ok === true) { succeed(raw.data as T); return; }
        if (raw.ok === false) {
          const error = isRecord(raw.error) ? raw.error : undefined;
          const code = asString(error?.code);
          const message = asString(error?.message);
          fail(new GoalRpcError(code && code.length > 0 ? code : "failed", message && message.length > 0 ? message : `Goal RPC ${method} failed.`));
          return;
        }
        fail(invalidReply(method, "reply must carry a boolean ok flag."));
      };

      pending = { reject: fail };
      this.pending.add(pending);

      try {
        unsubscribe = this.events.on(replyChannel, handleReply);
        timerHandle = this.setTimeoutFn(() => {
          fail(new GoalRpcError("timeout", `Goal RPC ${method} timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
        timerActive = true;
        const payload: Record<string, unknown> = { v: 1, requestId, sessionId, method };
        if (params !== undefined) payload.params = params;
        this.events.emit(GOAL_RPC_REQUEST, payload);
      } catch (error) {
        fail(new GoalRpcError("failed", `Goal RPC ${method} could not be sent: ${describeError(error)}`));
      }
    });
  }
}
