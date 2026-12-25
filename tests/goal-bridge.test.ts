import assert from "node:assert/strict";
import test from "node:test";
import {
  EventBusGoalBridge,
  GOAL_EVENT_CHANNEL,
  GOAL_RPC_REPLY_PREFIX,
  GOAL_RPC_REQUEST,
  GoalRpcError,
} from "../src/goal-bridge.ts";
import type { GoalEventBusLike } from "../src/goal-bridge.ts";
import type { GoalEventRecord } from "../src/types.ts";

type EventHandler = (data: unknown) => void;

/** In-memory EventBus with channel-scoped multiple handlers, like Pi's. */
class FakeEventBus implements GoalEventBusLike {
  handlers = new Map<string, Set<EventHandler>>();
  emitted: Array<{ channel: string; data: unknown }> = [];
  emitError: Error | null = null;

  emit(channel: string, data: unknown): void {
    this.emitted.push({ channel, data });
    if (this.emitError) throw this.emitError;
    this.deliver(channel, data);
  }

  on(channel: string, handler: EventHandler): () => void {
    let set = this.handlers.get(channel);
    if (!set) {
      set = new Set();
      this.handlers.set(channel, set);
    }
    set.add(handler);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = this.handlers.get(channel);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) this.handlers.delete(channel);
    };
  }

  /** Simulates an emit from another extension without recording it as ours. */
  deliver(channel: string, data: unknown): void {
    for (const handler of [...(this.handlers.get(channel) ?? [])]) handler(data);
  }

  handlerCount(channel: string): number {
    return this.handlers.get(channel)?.size ?? 0;
  }

  totalHandlerCount(): number {
    let total = 0;
    for (const set of this.handlers.values()) total += set.size;
    return total;
  }

  requests(): Array<Record<string, unknown>> {
    return this.emitted
      .filter((entry) => entry.channel === GOAL_RPC_REQUEST)
      .map((entry) => entry.data as Record<string, unknown>);
  }
}

interface FakeTimer {
  id: number;
  ms: number;
  callback: () => void;
}

class FakeTimers {
  nextId = 1;
  active = new Map<number, FakeTimer>();
  created: FakeTimer[] = [];
  cleared: number[] = [];

  setTimeoutFn = (callback: () => void, ms: number): number => {
    const id = this.nextId++;
    const timer: FakeTimer = { id, ms, callback };
    this.active.set(id, timer);
    this.created.push(timer);
    return id;
  };

  clearTimeoutFn = (handle: unknown): void => {
    const id = handle as number;
    this.cleared.push(id);
    this.active.delete(id);
  };

  fire(id: number): void {
    const timer = this.active.get(id);
    if (!timer) throw new Error(`No active fake timer with id ${id}`);
    this.active.delete(id);
    timer.callback();
  }

  get activeIds(): number[] {
    return [...this.active.keys()];
  }
}

interface CreateBridgeOptions {
  bus?: FakeEventBus;
  sessionId?: string | null | (() => string | null | undefined);
  timers?: FakeTimers;
  requestTimeoutMs?: number;
  randomId?: () => string;
  onHandlerError?: (error: unknown) => void;
}

function createBridge(options: CreateBridgeOptions = {}): {
  bridge: EventBusGoalBridge;
  bus: FakeEventBus;
  timers: FakeTimers;
} {
  const bus = options.bus ?? new FakeEventBus();
  const timers = options.timers ?? new FakeTimers();
  const sessionId = options.sessionId;
  const getSessionId = typeof sessionId === "function"
    ? sessionId
    : () => (sessionId === undefined ? "session-1" : sessionId);
  const bridge = new EventBusGoalBridge({
    events: bus,
    getSessionId,
    requestTimeoutMs: options.requestTimeoutMs ?? 1000,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    randomId: options.randomId,
    onHandlerError: options.onHandlerError,
  });
  return { bridge, bus, timers };
}

function sequentialIds(prefix = "req"): () => string {
  let count = 0;
  return () => `${prefix}-${++count}`;
}

function lastRequest(bus: FakeEventBus): Record<string, unknown> {
  const requests = bus.requests();
  assert.ok(requests.length > 0, "expected at least one goal RPC request");
  return requests[requests.length - 1]!;
}

function replyChannelFor(request: Record<string, unknown>): string {
  return `${GOAL_RPC_REPLY_PREFIX}${String(request.requestId)}`;
}

function replyTo(request: Record<string, unknown>, body: Record<string, unknown>): Record<string, unknown> {
  return { v: 1, requestId: request.requestId, ...body };
}

/** Mirrors the `GoalRpcSnapshot` shape pi-goal-x sends on the host RPC. */
function upstreamSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    sessionId: "session-1",
    at: "2025-01-02T03:04:05.000Z",
    focused: true,
    otherOpenGoals: 0,
    tasksEnabled: true,
    expanded: false,
    goal: {
      id: "goal-1",
      title: "Investigate widget pipeline",
      objective: "<!-- pi-dialectic run=run-1 stage=1 -->\n\nInvestigate widget pipeline",
      status: { code: "running", label: "Running", footerLabel: "running", reason: "active", suggestedAction: "none" },
      usage: { activeSeconds: 12, tokens: 345, footerBits: [] },
      taskTree: [],
      scheduling: [],
      filePath: "/tmp/.pi/goals/active_goal_goal-1.md",
    },
    openGoals: [
      { id: "goal-1", title: "Investigate widget pipeline", status: "active", tokens: 345 },
    ],
    auditor: { enabled: true, mode: "on", reason: "enabled", settingsEnabled: true, provider: "lunaroute", model: "glm-5.3" },
    auditResult: { verdict: "approved", report: "All good", at: "2025-01-02T03:00:00.000Z" },
    recentActivity: [],
    settings: { idleContinuationBackoff: false },
    ...overrides,
  };
}

test("exports the pi-goal-x host RPC channel names", () => {
  assert.equal(GOAL_RPC_REQUEST, "pi-goal:rpc:v1:request");
  assert.equal(GOAL_RPC_REPLY_PREFIX, "pi-goal:rpc:v1:reply:");
  assert.equal(GOAL_EVENT_CHANNEL, "pi-goal:event:v1");
});

test("snapshot normalizes the upstream goal-x snapshot reply and drops unknown fields", async () => {
  const { bridge, bus, timers } = createBridge({ randomId: () => "req-snapshot" });
  const pending = bridge.snapshot();
  const request = lastRequest(bus);
  assert.deepEqual(request, {
    v: 1,
    requestId: "req-snapshot",
    sessionId: "session-1",
    method: "snapshot",
  });
  assert.equal(bus.handlerCount(replyChannelFor(request)), 1);
  assert.equal(timers.activeIds.length, 1);

  bus.deliver(replyChannelFor(request), replyTo(request, { ok: true, data: upstreamSnapshot() }));
  const snapshot = await pending;

  assert.deepEqual(snapshot, {
    v: 1,
    sessionId: "session-1",
    at: "2025-01-02T03:04:05.000Z",
    focused: true,
    goal: {
      id: "goal-1",
      objective: "<!-- pi-dialectic run=run-1 stage=1 -->\n\nInvestigate widget pipeline",
      title: "Investigate widget pipeline",
      statusCode: "running",
      statusLabel: "Running",
      filePath: "/tmp/.pi/goals/active_goal_goal-1.md",
    },
    openGoals: [{ id: "goal-1", title: "Investigate widget pipeline", status: "active", tokens: 345 }],
    auditor: { enabled: true, mode: "on", reason: "enabled" },
    auditResult: { verdict: "approved", report: "All good", at: "2025-01-02T03:00:00.000Z" },
  });
  assert.equal(bus.handlerCount(replyChannelFor(request)), 0);
  assert.deepEqual(timers.activeIds, []);
  assert.deepEqual(timers.cleared, [1]);
  bridge.dispose();
});

test("snapshot falls back to the current session id and derivation defaults when fields are absent", async () => {
  const { bridge, bus } = createBridge({ sessionId: "session-fallback" });
  const pending = bridge.snapshot();
  const request = lastRequest(bus);
  bus.deliver(replyChannelFor(request), replyTo(request, {
    ok: true,
    data: { focused: false, goal: null, openGoals: [] },
  }));
  const snapshot = await pending;

  assert.equal(snapshot.sessionId, "session-fallback");
  assert.equal(snapshot.focused, false);
  assert.equal(snapshot.goal, null);
  assert.deepEqual(snapshot.openGoals, []);
  assert.equal(snapshot.auditor, null);
  assert.equal(snapshot.auditResult, null);
  assert.equal(snapshot.at, undefined);
});

test("snapshot derives focused from the goal and tolerates missing optional goal fields", async () => {
  const { bridge, bus } = createBridge();
  const pending = bridge.snapshot();
  const request = lastRequest(bus);
  bus.deliver(replyChannelFor(request), replyTo(request, {
    ok: true,
    data: { goal: { id: "goal-min", objective: "Objective only" }, openGoals: [{ id: "goal-min" }] },
  }));
  const snapshot = await pending;

  assert.equal(snapshot.focused, true);
  assert.deepEqual(snapshot.goal, { id: "goal-min", objective: "Objective only" });
  assert.deepEqual(snapshot.openGoals, [{ id: "goal-min" }]);
  assert.equal(snapshot.auditor, null);
  assert.equal(snapshot.auditResult, null);
});

test("reads the session id fresh for every request", async () => {
  const ids = ["session-first", "session-second"];
  let index = 0;
  const { bridge, bus } = createBridge({ sessionId: () => ids[Math.min(index++, ids.length - 1)] });

  const firstPending = bridge.snapshot();
  const firstRequest = lastRequest(bus);
  assert.equal(firstRequest.sessionId, "session-first");
  bus.deliver(replyChannelFor(firstRequest), replyTo(firstRequest, { ok: true, data: upstreamSnapshot({ sessionId: "session-first" }) }));
  await firstPending;

  const secondPending = bridge.snapshot();
  const secondRequest = lastRequest(bus);
  assert.equal(secondRequest.sessionId, "session-second");
  bus.deliver(replyChannelFor(secondRequest), replyTo(secondRequest, { ok: true, data: upstreamSnapshot({ sessionId: "session-second" }) }));
  await secondPending;
});

test("requests fail with unavailable when the session id is empty or unreadable", async () => {
  const empty = createBridge({ sessionId: "" });
  await assert.rejects(empty.bridge.snapshot(), (error: unknown) => {
    assert.ok(error instanceof GoalRpcError);
    assert.equal(error.name, "GoalRpcError");
    assert.equal(error.code, "unavailable");
    assert.match(error.message, /session/i);
    return true;
  });
  assert.equal(empty.bus.emitted.length, 0);
  assert.equal(empty.bus.totalHandlerCount(), 0);

  const missing = createBridge({ sessionId: null });
  await assert.rejects(missing.bridge.focusGoal("goal-1"), (error: unknown) => {
    assert.ok(error instanceof GoalRpcError);
    assert.equal(error.code, "unavailable");
    return true;
  });

  const throwing = createBridge({
    sessionId: () => {
      throw new Error("stale context");
    },
  });
  await assert.rejects(throwing.bridge.snapshot(), (error: unknown) => {
    assert.ok(error instanceof GoalRpcError);
    assert.equal(error.code, "unavailable");
    return true;
  });
  assert.equal(throwing.bus.emitted.length, 0);
});

test("createGoal sends the goal-direct command action and returns the created goal id", async () => {
  const { bridge, bus } = createBridge({ randomId: () => "req-create" });
  const objective = "<!-- pi-dialectic run=run-1 stage=1 -->\n\nDo the thing";
  const pending = bridge.createGoal(objective);
  const request = lastRequest(bus);
  assert.deepEqual(request, {
    v: 1,
    requestId: "req-create",
    sessionId: "session-1",
    method: "action",
    params: { name: "command", id: "goal-direct", args: objective },
  });

  const createdSnapshot = upstreamSnapshot({
    goal: {
      id: "goal-created",
      title: "Do the thing",
      objective,
      status: { code: "running", label: "Running" },
      filePath: "/tmp/.pi/goals/active_goal_goal-created.md",
    },
  });
  bus.deliver(replyChannelFor(request), replyTo(request, { ok: true, data: { ok: true, snapshot: createdSnapshot } }));
  const result = await pending;

  assert.equal(result.goalId, "goal-created");
  assert.equal(result.snapshot?.goal?.id, "goal-created");
  assert.equal(result.snapshot?.goal?.objective, objective);
  assert.equal(result.snapshot?.goal?.statusCode, "running");
  assert.equal(result.snapshot?.goal?.statusLabel, "Running");
});

test("createGoal returns no goal id when the action reply has no snapshot", async () => {
  const { bridge, bus } = createBridge();
  const pending = bridge.createGoal("objective text");
  const request = lastRequest(bus);
  bus.deliver(replyChannelFor(request), replyTo(request, { ok: true, data: { ok: true } }));
  const result = await pending;
  assert.deepEqual(result, { goalId: undefined, snapshot: undefined });
});

test("createGoal returns no goal id when the snapshot has no focused goal", async () => {
  const { bridge, bus } = createBridge();
  const pending = bridge.createGoal("objective text");
  const request = lastRequest(bus);
  bus.deliver(replyChannelFor(request), replyTo(request, {
    ok: true,
    data: { ok: true, snapshot: upstreamSnapshot({ focused: false, goal: null }) },
  }));
  const result = await pending;
  assert.equal(result.goalId, undefined);
  assert.equal(result.snapshot?.goal, null);
  assert.equal(result.snapshot?.focused, false);
});

test("focusGoal, resumeGoal, and pauseGoal send their actions and resolve on ok", async () => {
  const { bridge, bus } = createBridge({ randomId: sequentialIds() });

  const focusPending = bridge.focusGoal("goal-7");
  const focusRequest = lastRequest(bus);
  assert.deepEqual(focusRequest.params, { name: "focus", goalId: "goal-7" });
  bus.deliver(replyChannelFor(focusRequest), replyTo(focusRequest, { ok: true, data: { ok: true, snapshot: upstreamSnapshot() } }));
  await focusPending;

  const resumePending = bridge.resumeGoal();
  const resumeRequest = lastRequest(bus);
  assert.deepEqual(resumeRequest.params, { name: "resume" });
  bus.deliver(replyChannelFor(resumeRequest), replyTo(resumeRequest, { ok: true, data: { ok: true, snapshot: upstreamSnapshot() } }));
  await resumePending;

  const pausePending = bridge.pauseGoal();
  const pauseRequest = lastRequest(bus);
  assert.deepEqual(pauseRequest.params, { name: "pause" });
  bus.deliver(replyChannelFor(pauseRequest), replyTo(pauseRequest, { ok: true, data: { ok: true } }));
  await pausePending;
});

test("upstream error replies carry their code and message", async () => {
  const { bridge, bus } = createBridge();
  const pending = bridge.focusGoal("goal-missing");
  const request = lastRequest(bus);
  bus.deliver(replyChannelFor(request), replyTo(request, {
    ok: false,
    error: { code: "not_found", message: "That goal is not open in this session." },
  }));
  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof GoalRpcError);
    assert.equal(error.code, "not_found");
    assert.equal(error.message, "That goal is not open in this session.");
    return true;
  });
});

test("error replies without a code or message fall back to failed", async () => {
  const noError = createBridge();
  const first = noError.bridge.snapshot();
  const firstRequest = lastRequest(noError.bus);
  noError.bus.deliver(replyChannelFor(firstRequest), replyTo(firstRequest, { ok: false }));
  await assert.rejects(first, (error: unknown) => {
    assert.ok(error instanceof GoalRpcError);
    assert.equal(error.code, "failed");
    assert.match(error.message, /snapshot/);
    return true;
  });

  const messageOnly = createBridge();
  const second = messageOnly.bridge.snapshot();
  const secondRequest = lastRequest(messageOnly.bus);
  messageOnly.bus.deliver(replyChannelFor(secondRequest), replyTo(secondRequest, { ok: false, error: { message: "boom" } }));
  await assert.rejects(second, (error: unknown) => {
    assert.ok(error instanceof GoalRpcError);
    assert.equal(error.code, "failed");
    assert.equal(error.message, "boom");
    return true;
  });
});

test("malformed replies reject with invalid_reply and clean up", async () => {
  const cases: Array<{ name: string; makeReply: (request: Record<string, unknown>) => unknown }> = [
    { name: "non-object reply", makeReply: () => "nope" },
    { name: "null reply", makeReply: () => null },
    { name: "wrong version", makeReply: (request) => ({ v: 2, requestId: request.requestId, ok: true, data: upstreamSnapshot() }) },
    { name: "mismatched request id", makeReply: () => ({ v: 1, requestId: "other-request", ok: true, data: upstreamSnapshot() }) },
    { name: "missing ok flag", makeReply: (request) => ({ v: 1, requestId: request.requestId, data: upstreamSnapshot() }) },
    { name: "non-object snapshot data", makeReply: (request) => replyTo(request, { ok: true, data: "not-a-snapshot" }) },
    { name: "snapshot data null", makeReply: (request) => replyTo(request, { ok: true, data: null }) },
    { name: "goal without an id", makeReply: (request) => replyTo(request, { ok: true, data: { focused: true, goal: { objective: "x" }, openGoals: [] } }) },
    { name: "goal not an object", makeReply: (request) => replyTo(request, { ok: true, data: { focused: true, goal: "g1", openGoals: [] } }) },
    { name: "goal status not an object", makeReply: (request) => replyTo(request, { ok: true, data: { focused: true, goal: { id: "g1", objective: "x", status: "running" }, openGoals: [] } }) },
    { name: "openGoals not an array", makeReply: (request) => replyTo(request, { ok: true, data: { focused: false, goal: null, openGoals: "none" } }) },
    { name: "openGoals entry without id", makeReply: (request) => replyTo(request, { ok: true, data: { focused: false, goal: null, openGoals: [{ title: "x" }] } }) },
    { name: "auditor not an object", makeReply: (request) => replyTo(request, { ok: true, data: { focused: false, goal: null, openGoals: [], auditor: "on" } }) },
    { name: "partial auditResult", makeReply: (request) => replyTo(request, { ok: true, data: { focused: false, goal: null, openGoals: [], auditResult: { verdict: "approved" } } }) },
  ];

  for (const testCase of cases) {
    const { bridge, bus, timers } = createBridge();
    const pending = bridge.snapshot();
    const request = lastRequest(bus);
    bus.deliver(replyChannelFor(request), testCase.makeReply(request));
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof GoalRpcError, testCase.name);
      assert.equal(error.code, "invalid_reply", testCase.name);
      return true;
    });
    assert.equal(bus.handlerCount(replyChannelFor(request)), 0, testCase.name);
    assert.deepEqual(timers.activeIds, [], testCase.name);
  }
});

test("createGoal maps nested action errors and rejects malformed action data", async () => {
  const { bridge, bus } = createBridge();

  const rejected = bridge.createGoal("objective");
  const rejectedRequest = lastRequest(bus);
  bus.deliver(replyChannelFor(rejectedRequest), replyTo(rejectedRequest, {
    ok: true,
    data: { ok: false, error: { code: "rejected", message: "Objective was refused." } },
  }));
  await assert.rejects(rejected, (error: unknown) => {
    assert.ok(error instanceof GoalRpcError);
    assert.equal(error.code, "rejected");
    assert.equal(error.message, "Objective was refused.");
    return true;
  });

  const nonObject = bridge.createGoal("objective");
  const nonObjectRequest = lastRequest(bus);
  bus.deliver(replyChannelFor(nonObjectRequest), replyTo(nonObjectRequest, { ok: true, data: "accepted" }));
  await assert.rejects(nonObject, (error: unknown) => {
    assert.ok(error instanceof GoalRpcError);
    assert.equal(error.code, "invalid_reply");
    return true;
  });

  const missingOk = bridge.createGoal("objective");
  const missingOkRequest = lastRequest(bus);
  bus.deliver(replyChannelFor(missingOkRequest), replyTo(missingOkRequest, { ok: true, data: { snapshot: upstreamSnapshot() } }));
  await assert.rejects(missingOk, (error: unknown) => {
    assert.ok(error instanceof GoalRpcError);
    assert.equal(error.code, "invalid_reply");
    return true;
  });

  const badSnapshot = bridge.createGoal("objective");
  const badSnapshotRequest = lastRequest(bus);
  bus.deliver(replyChannelFor(badSnapshotRequest), replyTo(badSnapshotRequest, { ok: true, data: { ok: true, snapshot: { goal: {} } } }));
  await assert.rejects(badSnapshot, (error: unknown) => {
    assert.ok(error instanceof GoalRpcError);
    assert.equal(error.code, "invalid_reply");
    return true;
  });
});

test("requests time out with a timeout error and release their reply subscription", async () => {
  const timers = new FakeTimers();
  const { bridge, bus } = createBridge({ timers, requestTimeoutMs: 25 });
  const pending = bridge.snapshot();
  const request = lastRequest(bus);
  assert.equal(timers.created.length, 1);
  assert.equal(timers.created[0]!.ms, 25);
  assert.equal(bus.handlerCount(replyChannelFor(request)), 1);

  timers.fire(timers.created[0]!.id);
  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof GoalRpcError);
    assert.equal(error.code, "timeout");
    assert.match(error.message, /timed out/);
    assert.match(error.message, /25ms/);
    return true;
  });
  assert.equal(bus.handlerCount(replyChannelFor(request)), 0);
  assert.deepEqual(timers.activeIds, []);

  // A late reply after the timeout is ignored rather than unhandled.
  bus.deliver(replyChannelFor(request), replyTo(request, { ok: true, data: upstreamSnapshot() }));
});

test("defaults to a 10 second request timeout and clears the timer on success", async () => {
  const timers = new FakeTimers();
  const bus = new FakeEventBus();
  const bridge = new EventBusGoalBridge({
    events: bus,
    getSessionId: () => "session-1",
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });
  const pending = bridge.snapshot();
  assert.equal(timers.created.length, 1);
  assert.equal(timers.created[0]!.ms, 10_000);
  const request = lastRequest(bus);
  bus.deliver(replyChannelFor(request), replyTo(request, { ok: true, data: upstreamSnapshot() }));
  await pending;
  assert.deepEqual(timers.cleared, [timers.created[0]!.id]);
  assert.deepEqual(timers.activeIds, []);
  bridge.dispose();
});

test("emit failures reject with failed and clean up", async () => {
  const { bridge, bus, timers } = createBridge();
  bus.emitError = new Error("bus is down");
  await assert.rejects(bridge.snapshot(), (error: unknown) => {
    assert.ok(error instanceof GoalRpcError);
    assert.equal(error.code, "failed");
    assert.match(error.message, /bus is down/);
    return true;
  });
  assert.equal(bus.totalHandlerCount(), 0);
  assert.deepEqual(timers.activeIds, []);
});

test("correlates concurrent requests by unique request id and settles a request once", async () => {
  const { bridge, bus } = createBridge({ randomId: sequentialIds() });
  const firstPending = bridge.snapshot();
  const secondPending = bridge.createGoal("second objective");
  const requests = bus.requests();
  assert.equal(requests.length, 2);
  const firstRequest = requests[0]!;
  const secondRequest = requests[1]!;
  assert.equal(firstRequest.requestId, "req-1");
  assert.equal(secondRequest.requestId, "req-2");
  assert.notEqual(replyChannelFor(firstRequest), replyChannelFor(secondRequest));
  assert.equal(bus.totalHandlerCount(), 2);

  bus.deliver(replyChannelFor(secondRequest), replyTo(secondRequest, {
    ok: true,
    data: { ok: true, snapshot: upstreamSnapshot({ goal: { id: "goal-2", objective: "second objective" } }) },
  }));
  const created = await secondPending;
  assert.equal(created.goalId, "goal-2");
  assert.equal(bus.handlerCount(replyChannelFor(firstRequest)), 1);
  assert.equal(bus.handlerCount(replyChannelFor(secondRequest)), 0);

  bus.deliver(replyChannelFor(firstRequest), replyTo(firstRequest, { ok: true, data: upstreamSnapshot() }));
  bus.deliver(replyChannelFor(firstRequest), replyTo(firstRequest, { ok: false, error: { code: "failed", message: "late" } }));
  const snapshot = await firstPending;
  assert.equal(snapshot.goal?.id, "goal-1");
  assert.equal(bus.totalHandlerCount(), 0);
});

test("a reply emitted synchronously from the request handler resolves the request", async () => {
  const timers = new FakeTimers();
  const bus = new FakeEventBus();
  bus.on(GOAL_RPC_REQUEST, (raw) => {
    const request = raw as Record<string, unknown>;
    bus.deliver(replyChannelFor(request), replyTo(request, { ok: true, data: upstreamSnapshot() }));
  });
  const bridge = new EventBusGoalBridge({
    events: bus,
    getSessionId: () => "session-1",
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });
  const snapshot = await bridge.snapshot();
  assert.equal(snapshot.goal?.id, "goal-1");
  assert.equal(bus.handlerCount(replyChannelFor(lastRequest(bus))), 0);
  assert.deepEqual(timers.activeIds, []);
  assert.equal(timers.cleared.length, 1);
  bridge.dispose();
});

test("onGoalEvent delivers valid envelopes and ignores malformed ones", () => {
  const { bridge, bus } = createBridge();
  const events: GoalEventRecord[] = [];
  const unsubscribe = bridge.onGoalEvent((event) => events.push(event));
  assert.equal(bus.handlerCount(GOAL_EVENT_CHANNEL), 1);

  bus.emit(GOAL_EVENT_CHANNEL, { v: 1, event: { type: "goal_created", goalId: "goal-1", objective: "obj" } });
  bus.emit(GOAL_EVENT_CHANNEL, { v: 1, event: { type: "audit_result", goalId: "goal-1", verdict: "approved", report: "ok" } });
  assert.equal(events.length, 2);
  assert.deepEqual(events[1], { type: "audit_result", goalId: "goal-1", verdict: "approved", report: "ok" });

  const malformed: unknown[] = [
    null,
    "goal_created",
    { v: 2, event: { type: "goal_created" } },
    { v: 1 },
    { v: 1, event: "goal_created" },
    { v: 1, event: null },
    { v: 1, event: [] },
    { v: 1, event: { goalId: "goal-1" } },
    { v: 1, event: { type: 42 } },
    { v: 1, event: { type: "" } },
  ];
  for (const payload of malformed) bus.emit(GOAL_EVENT_CHANNEL, payload);
  assert.equal(events.length, 2);

  unsubscribe();
  unsubscribe();
  assert.equal(bus.handlerCount(GOAL_EVENT_CHANNEL), 0);
  bus.emit(GOAL_EVENT_CHANNEL, { v: 1, event: { type: "goal_completed", goalId: "goal-1" } });
  assert.equal(events.length, 2);
  bridge.dispose();
});

test("handler failures are reported through onHandlerError without blocking other handlers", () => {
  const failures: unknown[] = [];
  const { bridge, bus } = createBridge({ onHandlerError: (error) => failures.push(error) });
  const seen: GoalEventRecord[] = [];
  bridge.onGoalEvent(() => {
    throw new Error("handler exploded");
  });
  const unsubscribeSecond = bridge.onGoalEvent((event) => seen.push(event));
  assert.equal(bus.handlerCount(GOAL_EVENT_CHANNEL), 2);

  bus.emit(GOAL_EVENT_CHANNEL, { v: 1, event: { type: "task_complete", goalId: "goal-1", taskId: "t1" } });
  assert.equal(failures.length, 1);
  assert.equal((failures[0] as Error).message, "handler exploded");
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.type, "task_complete");

  unsubscribeSecond();
  assert.equal(bus.handlerCount(GOAL_EVENT_CHANNEL), 1);
  bridge.dispose();
  assert.equal(bus.handlerCount(GOAL_EVENT_CHANNEL), 0);
});

test("dispose rejects pending requests, unsubscribes every handler, and rejects later requests", async () => {
  const { bridge, bus, timers } = createBridge({ randomId: sequentialIds() });
  const received: GoalEventRecord[] = [];
  bridge.onGoalEvent((event) => received.push(event));
  bus.emit(GOAL_EVENT_CHANNEL, { v: 1, event: { type: "goal_created", goalId: "goal-1" } });
  assert.equal(received.length, 1);

  const pending = bridge.snapshot();
  const request = lastRequest(bus);
  assert.equal(bus.handlerCount(replyChannelFor(request)), 1);
  assert.equal(timers.activeIds.length, 1);

  bridge.dispose();
  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof GoalRpcError);
    assert.equal(error.code, "disposed");
    return true;
  });
  assert.equal(bus.handlerCount(replyChannelFor(request)), 0);
  assert.deepEqual(timers.activeIds, []);
  assert.equal(bus.handlerCount(GOAL_EVENT_CHANNEL), 0);

  bus.deliver(GOAL_EVENT_CHANNEL, { v: 1, event: { type: "goal_completed", goalId: "goal-1" } });
  assert.equal(received.length, 1);

  await assert.rejects(bridge.snapshot(), (error: unknown) => {
    assert.ok(error instanceof GoalRpcError);
    assert.equal(error.code, "disposed");
    return true;
  });
  await assert.rejects(bridge.createGoal("objective"), (error: unknown) => {
    assert.ok(error instanceof GoalRpcError);
    assert.equal(error.code, "disposed");
    return true;
  });
  assert.equal(bus.requests().length, 1);

  const unsubscribeAfterDispose = bridge.onGoalEvent(() => {});
  unsubscribeAfterDispose();
  assert.equal(bus.handlerCount(GOAL_EVENT_CHANNEL), 0);

  bridge.dispose();
});
