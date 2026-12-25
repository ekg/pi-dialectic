import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RunStore } from "../src/journal.ts";
import { DialecticOrchestrator, type CrashPoint } from "../src/orchestrator.ts";
import type { DerivationModelCall, DialecticSettings, GoalEventRecord } from "../src/types.ts";
import { appendLedgerEvent } from "./test-fixtures.ts";
import { FakeGoalBridge } from "./fake-bridge.ts";

interface SetupOptions {
  maxStages?: number;
  crashAt?: CrashPoint | null;
  model?: DerivationModelCall;
}

async function setup(opts: SetupOptions = {}) {
  const cwd = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-dialectic-orch-"));
  const store = new RunStore(cwd);
  const bridge = new FakeGoalBridge(cwd);
  const modelCalls: Array<{ systemPrompt: string; userPrompt: string }> = [];
  const notifications: Array<{ message: string; level?: string }> = [];
  let crashAt = opts.crashAt ?? null;
  const model: DerivationModelCall =
    opts.model ??
    (async (request) => {
      modelCalls.push({ systemPrompt: request.systemPrompt, userPrompt: request.userPrompt });
      const finding = /## Findings\s*\n(?:- ([^\n]+))?/i.exec(request.userPrompt)?.[1]?.trim() || "the previous discovery";
      const question = /## Open questions\s*\n(?:- ([^\n]+))?/i.exec(request.userPrompt)?.[1]?.trim() || "the open question";
      return {
        text: JSON.stringify({
          title: "Resolve the open question",
          thesis: `The previous stage established: ${finding}`,
          discoveries: [finding],
          tensions: [question],
          synthesis: `Use the finding to investigate: ${question}`,
          nextObjective:
            `Investigate and operationalize ${finding}. Resolve the open question "${question}" by producing a rigorous analysis, an executable change, and verifiable evidence with acceptance criteria that demonstrate the resolution.`,
          rationale: `Follows directly from the discovery "${finding}" and unresolved question "${question}".`,
        }),
        provider: "test-provider",
        model: "test-model",
      };
    });
  const settings: DialecticSettings = {
    maxStages: opts.maxStages ?? 2,
    requireAudit: true,
    discoveryProtocol: true,
    allowDeterministicFallback: true,
    maxDerivationAttempts: 2,
    transitionDelayMs: 0,
    dialectician: {},
  };
  const orchestrator = new DialecticOrchestrator({
    cwd,
    store,
    bridge,
    initialSettings: settings,
    getModel: () => model,
    notify: (message, level) => notifications.push({ message, level }),
    sleep: async () => {},
    crashHook: (point) => {
      if (crashAt && crashAt === point) {
        crashAt = null;
        throw new Error(`simulated crash at ${point}`);
      }
    },
  });
  const off = bridge.onGoalEvent((event) => orchestrator.onGoalEvent(event));
  return {
    cwd,
    store,
    bridge,
    orchestrator,
    settings,
    modelCalls,
    notifications,
    cleanup: async () => {
      off();
      orchestrator.dispose();
      await fs.promises.rm(cwd, { recursive: true, force: true });
    },
  };
}

function approvedAudit(model = "auditor"): {
  verdict: "approved";
  report: string;
  at: string;
  provider: string;
  model: string;
} {
  return {
    verdict: "approved",
    report: "The auditor inspected the workspace and verified the artifacts.",
    at: new Date().toISOString(),
    provider: "test-provider",
    model,
  };
}

function writeStageDiscovery(store: RunStore, runId: string, stage: number, text: string): void {
  store.writeArtifact(runId, `discoveries/stage-${stage}.md`, text);
}

async function startAndSettle(s: Awaited<ReturnType<typeof setup>>, input: Parameters<DialecticOrchestrator["start"]>[0]) {
  const run = await s.orchestrator.start(input);
  await s.orchestrator.waitForIdle();
  return run;
}

test("start creates a stage-1 goal with marker and protocol, refuses concurrent starts", async () => {
  const s = await setup();
  try {
    const run = await startAndSettle(s, { seedObjective: "Discover why cache entries collided." });
    assert.equal(run.status, "running");
    assert.equal(run.stages.length, 1);
    const stage = run.stages[0]!;
    assert.equal(stage.goalId, "goal-1");
    assert.equal(stage.phase, "active");
    assert.equal(stage.spawnAttempts, 1);
    assert.match(stage.marker, /<!-- pi-dialectic run=.* stage=1 -->/);
    assert.ok(stage.goalObjective.includes("Discover why cache entries collided."));
    assert.ok(stage.goalObjective.includes("discoveries/stage-1.md"));
    assert.equal(s.bridge.createCalls, 1);
    assert.equal(s.store.getActiveRunId(), run.runId);
    assert.ok(s.store.readArtifact(run.runId, "discoveries/stage-1.md")?.includes("# Stage 1 Discoveries"));
    await assert.rejects(() => s.orchestrator.start({ seedObjective: "Another" }), /already active/);
    assert.equal(s.bridge.createCalls, 1);
  } finally {
    await s.cleanup();
  }
});

test("approved audited stage 1 transitions into a derived stage 2, then completes after stage 2 audit", async () => {
  const s = await setup();
  try {
    const started = await startAndSettle(s, { seedObjective: "Discover why cache entries collided." });
    const runId = started.runId;
    writeStageDiscovery(
      s.store,
      runId,
      1,
      [
        "# Stage 1 Discoveries",
        "",
        "## Findings",
        "- The cache key omitted the tenant id, causing cross-tenant collisions.",
        "",
        "## Surprises",
        "- Collisions only appeared under concurrency.",
        "",
        "## Open questions",
        "- Should cache keys include schema version?",
        "",
      ].join("\n"),
    );
    s.bridge.completeGoal("goal-1", {
      audit: approvedAudit(),
      taskEvidence: [{ id: "t1", title: "Inspect cache key", evidence: "Reproduced collision with two tenant ids." }],
    });
    await s.orchestrator.waitForIdle();

    const mid = s.store.loadRun(runId)!;
    assert.equal(mid.status, "running");
    assert.equal(mid.stages.length, 2);
    assert.equal(mid.stages[0]!.phase, "done");
    assert.equal(mid.stages[0]!.audit?.verdict, "approved");
    assert.equal(mid.stages[0]!.discoveries?.fromDiscoveryFile, true);
    assert.ok(mid.stages[0]!.discoveries?.generatedAt && !Number.isNaN(Date.parse(mid.stages[0]!.discoveries.generatedAt)));
    assert.deepEqual(mid.stages[0]!.discoveries?.findings, [
      "The cache key omitted the tenant id, causing cross-tenant collisions.",
    ]);
    const stage2 = mid.stages[1]!;
    assert.equal(stage2.phase, "active");
    assert.equal(stage2.goalId, "goal-2");
    assert.equal(stage2.derivation?.method, "model");
    assert.ok(stage2.derivation?.generatedAt && !Number.isNaN(Date.parse(stage2.derivation.generatedAt)));
    assert.doesNotMatch(s.store.readArtifact(runId, "report.md") ?? "", /Generated: undefined/);
    assert.notEqual(stage2.baseObjective, mid.stages[0]!.baseObjective);
    assert.match(stage2.baseObjective, /tenant id/i);
    assert.ok(stage2.goalObjective.startsWith("<!-- pi-dialectic"));
    assert.ok(stage2.goalObjective.includes("stage=2"));
    assert.equal(s.bridge.createCalls, 2);
    assert.equal(s.modelCalls.length, 1);
    assert.match(s.modelCalls[0]!.userPrompt, /cache key omitted the tenant id/);
    assert.match(s.modelCalls[0]!.userPrompt, /Should cache keys include schema version\?/);
    assert.ok(s.store.readArtifact(runId, "stage-1-derivation.json"));
    assert.ok(s.store.readArtifact(runId, "stage-2-objective.md"));
    assert.ok(s.store.readArtifact(runId, "discoveries/stage-2.md")?.includes("# Stage 2 Discoveries"));

    s.bridge.completeGoal("goal-2", {
      audit: approvedAudit("auditor-2"),
      taskEvidence: [{ id: "t2", title: "Resolve question", evidence: "Schema-versioned keys are collision free." }],
    });
    await s.orchestrator.waitForIdle();

    const done = s.store.loadRun(runId)!;
    assert.equal(done.status, "complete");
    assert.equal(done.activeStage, 2);
    assert.equal(done.stages.length, 2);
    assert.equal(done.stages[1]!.phase, "done");
    assert.equal(done.stages[1]!.audit?.verdict, "approved");
    assert.equal(s.store.getActiveRunId(), null);
    const report = s.store.readArtifact(runId, "report.md");
    assert.ok(report);
    assert.match(report, /goal-1/);
    assert.match(report, /goal-2/);
    assert.match(report, /Derivation/);
    assert.match(report, /auditor-2/);
    assert.ok(done.stages[1]!.discoveries, "final stage discoveries are captured");
    assert.ok(s.store.readArtifact(runId, "stage-2-discoveries.json"));
    assert.match(s.orchestrator.statusText(), /No active dialectic run/);
    assert.match(s.orchestrator.listText(), /complete/);
  } finally {
    await s.cleanup();
  }
});

test("disapproved audit does not transition and a later approved completion does", async () => {
  const s = await setup();
  try {
    const started = await startAndSettle(s, { seedObjective: "Investigate slow builds." });
    const runId = started.runId;
    appendLedgerEvent(s.cwd, { type: "completion_requested", goalId: "goal-1", at: new Date().toISOString() });
    appendLedgerEvent(s.cwd, {
      type: "audit_result",
      goalId: "goal-1",
      verdict: "disapproved",
      report: "No test evidence.",
      provider: "test-provider",
      model: "auditor",
      at: new Date().toISOString(),
    });
    s.bridge.emit({ type: "audit_result", goalId: "goal-1", verdict: "disapproved", report: "No test evidence." });
    await s.orchestrator.waitForIdle();
    let run = s.store.loadRun(runId)!;
    assert.equal(run.status, "running");
    assert.equal(run.stages.length, 1);
    assert.equal(run.stages[0]!.phase, "active");
    assert.equal(run.stages[0]!.audit?.verdict, "disapproved");
    assert.equal(s.bridge.createCalls, 1);

    s.bridge.completeGoal("goal-1", { audit: approvedAudit() });
    await s.orchestrator.waitForIdle();
    run = s.store.loadRun(runId)!;
    assert.equal(run.stages.length, 2);
    assert.equal(run.stages[1]!.phase, "active");
    assert.equal(s.bridge.createCalls, 2);
  } finally {
    await s.cleanup();
  }
});

test("unaudited completions halt instead of creating a second goal", async () => {
  for (const audit of ["skipped", null] as const) {
    const s = await setup();
    try {
      const started = await startAndSettle(s, { seedObjective: "Ship a feature without review." });
      s.bridge.completeGoal("goal-1", { audit });
      await s.orchestrator.waitForIdle();
      const run = s.store.loadRun(started.runId)!;
      assert.equal(run.status, "halted");
      assert.match(run.haltReason ?? "", /unaudited|audit/i);
      assert.equal(run.stages.length, 1);
      assert.equal(s.bridge.createCalls, 1);
      assert.equal(s.store.getActiveRunId(), null);
      assert.ok(s.store.readArtifact(started.runId, "report.md"));
    } finally {
      await s.cleanup();
    }
  }
});

test("module-approved audit bypass is rejected when independent audit is required", async () => {
  const s = await setup();
  try {
    const started = await startAndSettle(s, { seedObjective: "Bypass the model auditor." });
    s.bridge.completeGoal("goal-1", { audit: { ...approvedAudit(), provider: "module", model: "my-module" } });
    await s.orchestrator.waitForIdle();
    const run = s.store.loadRun(started.runId)!;
    assert.equal(run.status, "halted");
    assert.match(run.haltReason ?? "", /module bypass|independent/i);
    assert.equal(s.bridge.createCalls, 1);
  } finally {
    await s.cleanup();
  }
});

test("recovery after derived crash spawns stage 2 once without duplicating goals", async () => {
  const s = await setup({ crashAt: "after-derived" });
  try {
    const started = await startAndSettle(s, { seedObjective: "Find a flaky test." });
    // Simulate process death: no further queued in-process events after the crash hook throws.
    s.bridge.suppressEvents = new Set(["audit_result", "goal_created", "goal_archived"]);
    const runId = started.runId;
    writeStageDiscovery(s.store, runId, 1, "# Stage 1\n\n## Findings\n- Race in fixture cleanup.\n\n## Open questions\n- Does ordering stabilise it?\n");
    s.bridge.completeGoal("goal-1", { audit: approvedAudit() });
    await s.orchestrator.waitForIdle();

    let interrupted = s.store.loadRun(runId)!;
    assert.equal(interrupted.stages.length, 2);
    assert.equal(interrupted.stages[0]!.phase, "done");
    assert.equal(interrupted.stages[1]!.phase, "derived");
    assert.equal(interrupted.stages[1]!.goalId, undefined);
    assert.equal(s.bridge.createCalls, 1);

    const recovered = await s.orchestrator.recoverAll("recover");
    assert.equal(recovered.length, 1);
    interrupted = s.store.loadRun(runId)!;
    assert.equal(interrupted.stages[1]!.phase, "active");
    assert.equal(interrupted.stages[1]!.goalId, "goal-2");
    assert.equal(s.bridge.createCalls, 2);
    assert.ok(interrupted.recovery.count >= 1);
    assert.ok(s.store.readArtifact(runId, "recovery.md")?.includes("recover:"));

    // Idempotence: another recovery pass must not create another goal.
    await s.orchestrator.recoverAll("recover");
    assert.equal(s.bridge.createCalls, 2);

    s.bridge.completeGoal("goal-2", { audit: approvedAudit() });
    await s.orchestrator.waitForIdle();
    assert.equal(s.store.loadRun(runId)!.status, "complete");
  } finally {
    await s.cleanup();
  }
});

test("recovery after-spawn crash adopts the already-created goal by marker", async () => {
  const s = await setup({ crashAt: "after-spawn" });
  try {
    const started = await startAndSettle(s, { seedObjective: "Measure memory growth." });
    // Simulate process death: no further queued in-process events after the crash hook throws.
    s.bridge.suppressEvents = new Set(["audit_result", "goal_created", "goal_archived"]);
    const runId = started.runId;
    writeStageDiscovery(s.store, runId, 1, "# Stage 1\n\n## Findings\n- Leak in worker pool.\n\n## Open questions\n- Which allocation path leaks?\n");
    s.bridge.completeGoal("goal-1", { audit: approvedAudit() });
    await s.orchestrator.waitForIdle();

    let interrupted = s.store.loadRun(runId)!;
    assert.equal(interrupted.stages[1]!.phase, "spawn_requested");
    assert.equal(interrupted.stages[1]!.goalId, undefined);
    assert.equal(s.bridge.createCalls, 2);
    assert.equal(s.bridge.goals.size, 2);

    await s.orchestrator.recoverAll("recover");
    interrupted = s.store.loadRun(runId)!;
    assert.equal(interrupted.stages[1]!.phase, "active");
    assert.equal(interrupted.stages[1]!.goalId, "goal-2");
    assert.equal(s.bridge.createCalls, 2, "recovery must adopt, not create a duplicate");
    assert.ok(interrupted.recovery.notes.some((note) => /adopted existing stage 2 goal goal-2/.test(note)));

    s.bridge.completeGoal("goal-2", { audit: approvedAudit() });
    await s.orchestrator.waitForIdle();
    assert.equal(s.store.loadRun(runId)!.status, "complete");
  } finally {
    await s.cleanup();
  }
});

test("unknown create timeout adopts the goal created before the error", async () => {
  const s = await setup();
  try {
    await startAndSettle(s, { seedObjective: "Test timeout adoption." });
    s.bridge.createErrorAfter = new Error("rpc timeout");
    const runId = s.store.getActiveRunId()!;
    s.store.writeArtifact(
      runId,
      "discoveries/stage-1.md",
      "# Stage 1\n\n## Findings\n- Timeout happened after create.\n\n## Open questions\n- Is adoption idempotent?\n",
    );
    s.bridge.completeGoal("goal-1", { audit: approvedAudit() });
    await s.orchestrator.waitForIdle();
    const run = s.store.loadRun(runId)!;
    assert.equal(run.status, "running");
    assert.equal(run.stages.length, 2);
    assert.equal(run.stages[1]!.phase, "active");
    assert.equal(run.stages[1]!.goalId, "goal-2");
    assert.equal(s.bridge.createCalls, 2);
    assert.equal(s.bridge.goals.size, 2);
  } finally {
    await s.cleanup();
  }
});

test("recovery resumes a goal paused by pi-goal-x after an interrupted dispatch, but not a user pause", async () => {
  const s = await setup();
  try {
    const started = await startAndSettle(s, { seedObjective: "Recover an interrupted run." });
    s.bridge.setPausedInterrupted("goal-1");
    await s.orchestrator.recoverAll("recover");
    assert.equal(s.bridge.resumeCalls, 1);
    assert.equal(s.bridge.goals.get("goal-1")!.status, "active");
    assert.equal(s.store.loadRun(started.runId)!.status, "running");

    s.bridge.goals.get("goal-1")!.status = "paused";
    s.bridge.goals.get("goal-1")!.stopReason = "user";
    s.bridge.goals.get("goal-1")!.pauseReason = undefined;
    s.bridge.rewriteGoal(s.bridge.goals.get("goal-1")!);
    const before = s.bridge.resumeCalls;
    await s.orchestrator.recoverAll("recover");
    assert.equal(s.bridge.resumeCalls, before, "user pause must not be auto-resumed");
  } finally {
    await s.cleanup();
  }
});

test("stop halts orchestration without deleting the underlying goal", async () => {
  const s = await setup();
  try {
    const started = await startAndSettle(s, { seedObjective: "Stop me." });
    const stopped = await s.orchestrator.stop(started.runId, "stopped by test");
    assert.equal(stopped?.status, "halted");
    assert.equal(stopped?.haltReason, "stopped by test");
    assert.equal(s.bridge.goals.size, 1);
    assert.equal(s.bridge.goals.get("goal-1")?.status, "active");
    assert.equal(s.store.getActiveRunId(), null);
    await s.orchestrator.recoverAll("recover");
    assert.equal(s.store.loadRun(started.runId)!.status, "halted");
  } finally {
    await s.cleanup();
  }
});

test("recovery focuses and resumes an unfocused active dialectic goal", async () => {
  const s = await setup();
  try {
    const started = await startAndSettle(s, { seedObjective: "Restore focus and continuation." });
    s.bridge.focusedId = null;
    const beforeFocus = s.bridge.focusCalls;
    const beforeResume = s.bridge.resumeCalls;
    await s.orchestrator.recoverAll("recover");
    assert.equal(s.bridge.focusCalls, beforeFocus + 1);
    assert.equal(s.bridge.resumeCalls, beforeResume + 1);
    assert.equal(s.bridge.focusedId, "goal-1");
    const run = s.store.loadRun(started.runId)!;
    assert.equal(run.status, "running");
    assert.ok(run.recovery.notes.some((note) => /restored focus and continuation/.test(note)));
  } finally {
    await s.cleanup();
  }
});

test("maxStages=1 completes after one approved audited stage without derivation", async () => {
  const s = await setup({ maxStages: 1 });
  try {
    const started = await startAndSettle(s, { seedObjective: "Single stage only." });
    s.bridge.completeGoal("goal-1", { audit: approvedAudit() });
    await s.orchestrator.waitForIdle();
    const run = s.store.loadRun(started.runId)!;
    assert.equal(run.status, "complete");
    assert.equal(run.stages.length, 1);
    assert.equal(run.stages[0]!.phase, "done");
    assert.equal(s.modelCalls.length, 0);
    assert.equal(s.bridge.createCalls, 1);
  } finally {
    await s.cleanup();
  }
});

test("three-stage run derives and audits every stage", async () => {
  let call = 0;
  const model: DerivationModelCall = async () => {
    call += 1;
    return {
      text: JSON.stringify({
        title: `Follow-up ${call}`,
        thesis: `Stage ${call} thesis`,
        discoveries: [`Stage ${call} discovery`],
        tensions: [`Stage ${call} question`],
        synthesis: `Stage ${call} synthesis`,
        nextObjective: `Execute follow-up stage ${call + 1} with a concrete deliverable, measurable verification evidence, and acceptance criteria derived from discovery ${call}. This is a distinct objective long enough to satisfy validation requirements.`,
        rationale: `Because stage ${call} produced specific unresolved questions.`,
      }),
      provider: "test-provider",
      model: "test-model",
    };
  };
  const s = await setup({ maxStages: 3, model });
  try {
    const started = await startAndSettle(s, { seedObjective: "Stage one seed objective." });
    const runId = started.runId;
    for (let stage = 1; stage <= 3; stage++) {
      s.bridge.completeGoal(`goal-${stage}`, {
        audit: approvedAudit(`auditor-${stage}`),
        taskEvidence: [{ id: `t${stage}`, title: `Work ${stage}`, evidence: `Evidence for stage ${stage}.` }],
      });
      await s.orchestrator.waitForIdle();
    }
    const run = s.store.loadRun(runId)!;
    assert.equal(run.status, "complete");
    assert.equal(run.stages.length, 3);
    assert.equal(s.bridge.createCalls, 3);
    assert.equal(call, 2);
    assert.equal(new Set(run.stages.map((st) => st.baseObjective)).size, 3);
    assert.ok(run.stages[2]!.derivation);
    assert.equal(run.stages[2]!.audit?.model, "auditor-3");
  } finally {
    await s.cleanup();
  }
});

test("recovery after-stage-complete crash advances a completed audited stage", async () => {
  const s = await setup({ crashAt: "after-stage-complete" });
  try {
    const started = await startAndSettle(s, { seedObjective: "Crash right after audit completion is recorded." });
    s.bridge.suppressEvents = new Set(["audit_result", "goal_created", "goal_archived"]);
    s.bridge.completeGoal("goal-1", { audit: approvedAudit() });
    await s.orchestrator.waitForIdle();
    let run = s.store.loadRun(started.runId)!;
    assert.equal(run.stages.length, 1);
    assert.equal(run.stages[0]!.phase, "completed");
    assert.equal(run.stages[0]!.audit?.verdict, "approved");
    await s.orchestrator.recoverAll("recover");
    run = s.store.loadRun(started.runId)!;
    assert.equal(run.stages.length, 2);
    assert.equal(run.stages[1]!.phase, "active");
    assert.equal(s.bridge.createCalls, 2);
  } finally {
    await s.cleanup();
  }
});

test("a skipped audited attempt does not poison a later independently approved completion", async () => {
  const s = await setup();
  try {
    const started = await startAndSettle(s, { seedObjective: "Recover from an uncommitted skipped audit." });
    writeStageDiscovery(s.store, started.runId, 1, "# Stage 1\n\n## Findings\n- Real finding survives.\n\n## Open questions\n- Still unresolved.\n");
    appendLedgerEvent(s.cwd, { type: "completion_requested", goalId: "goal-1", at: new Date().toISOString() });
    appendLedgerEvent(s.cwd, { type: "audit_skipped", goalId: "goal-1", reason: "user_aborted", at: new Date().toISOString() });
    s.bridge.emit({ type: "audit_skipped", goalId: "goal-1", reason: "user_aborted" });
    await s.orchestrator.waitForIdle();
    let run = s.store.loadRun(started.runId)!;
    assert.equal(run.status, "running");
    assert.equal(run.stages[0]!.auditSkipped, true);

    s.bridge.completeGoal("goal-1", { audit: approvedAudit("later-auditor") });
    await s.orchestrator.waitForIdle();
    run = s.store.loadRun(started.runId)!;
    assert.equal(run.status, "running");
    assert.equal(run.stages.length, 2);
    assert.equal(run.stages[0]!.phase, "done");
    assert.equal(run.stages[0]!.auditSkipped, undefined);
    assert.equal(run.stages[1]!.phase, "active");
    assert.equal(s.bridge.createCalls, 2);
  } finally {
    await s.cleanup();
  }
});

test("two orchestrator instances recovering the same derived stage create exactly one goal", async () => {
  const s = await setup({ crashAt: "after-derived" });
  try {
    const started = await startAndSettle(s, { seedObjective: "Concurrent recovery must be idempotent." });
    s.bridge.suppressEvents = new Set(["audit_result", "goal_created", "goal_archived"]);
    writeStageDiscovery(s.store, started.runId, 1, "# Stage 1\n\n## Findings\n- Finding for concurrency.\n\n## Open questions\n- Race question?\n");
    s.bridge.completeGoal("goal-1", { audit: approvedAudit() });
    await s.orchestrator.waitForIdle();
    let run = s.store.loadRun(started.runId)!;
    assert.equal(run.stages[1]!.phase, "derived");
    assert.equal(s.bridge.createCalls, 1);

    const makeOrch = () =>
      new DialecticOrchestrator({
        cwd: s.cwd,
        store: new RunStore(s.cwd),
        bridge: s.bridge,
        initialSettings: s.settings,
        getModel: async () => ({ text: "{}" }),
        sleep: async () => {},
      });
    const o1 = makeOrch();
    const o2 = makeOrch();
    try {
      await Promise.all([o1.recoverAll("recover"), o2.recoverAll("recover")]);
    } finally {
      o1.dispose();
      o2.dispose();
    }
    run = s.store.loadRun(started.runId)!;
    assert.equal(run.stages[1]!.phase, "active");
    assert.equal(s.bridge.createCalls, 2, "only one goal create should happen across concurrent recoveries");
    assert.equal(s.bridge.goals.size, 2);
    const ledger = fs.readFileSync(path.join(s.cwd, ".pi", "goals", "goal_events.jsonl"), "utf8");
    const created = ledger
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((event) => event.type === "goal_created" && typeof event.objective === "string" && event.objective.includes(run.stages[1]!.marker));
    assert.equal(created.length, 1);
  } finally {
    await s.cleanup();
  }
});

test("discovery artifact symlink failure fails the run instead of wedging it", async () => {
  const s = await setup();
  try {
    const started = await startAndSettle(s, { seedObjective: "Fail cleanly on unsafe artifact." });
    const discoveryPath = path.join(s.cwd, ".pi", "dialectic", "runs", started.runId, "discoveries", "stage-1.md");
    fs.rmSync(discoveryPath, { force: true });
    const outside = path.join(s.cwd, "outside-target.md");
    fs.writeFileSync(outside, "outside\n");
    fs.symlinkSync(outside, discoveryPath);
    s.bridge.completeGoal("goal-1", { audit: approvedAudit() });
    await s.orchestrator.waitForIdle();
    const run = s.store.loadRun(started.runId)!;
    assert.equal(run.status, "failed");
    assert.match(run.haltReason ?? "", /discovery capture|symlink/i);
    assert.equal(s.bridge.createCalls, 1);
  } finally {
    await s.cleanup();
  }
});

test("recovery repairs a terminal run missing its report and stale active id", async () => {
  const s = await setup();
  try {
    const started = await startAndSettle(s, { seedObjective: "Repair terminal state." });
    const run = s.store.loadRun(started.runId)!;
    await s.store.updateRun(started.runId, (draft) => {
      draft.status = "complete";
      draft.reportPath = undefined;
    });
    fs.rmSync(path.join(s.cwd, ".pi", "dialectic", "runs", started.runId, "report.md"), { force: true });
    s.store.setActiveRunId(started.runId);
    await s.orchestrator.recoverAll("recover");
    const repaired = s.store.loadRun(started.runId)!;
    assert.equal(repaired.status, "complete");
    assert.ok(repaired.reportPath);
    assert.ok(s.store.readArtifact(started.runId, "report.md")?.includes("Dialectic Run Report"));
    assert.equal(s.store.getActiveRunId(), null);
  } finally {
    await s.cleanup();
  }
});
