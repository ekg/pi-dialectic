import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  eventsForGoal,
  findGoalByMarker,
  findGoalFileById,
  goalLedgerPath,
  latestAuditResult,
  latestCompletionAudit,
  objectiveFromGoalEvent,
  readGoalEvents,
  readGoalFile,
  resolveGoalsRoot,
  scanGoalFiles,
  type GoalLedgerOptions,
} from "../src/goal-ledger.ts";
import type { GoalEventRecord } from "../src/types.ts";

interface TempContext {
  after(fn: () => void): void;
}

function tempDir(t: TempContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dialectic-goal-ledger-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function optionsFor(cwd: string): GoalLedgerOptions {
  return { env: {}, agentDir: path.join(cwd, "agent") };
}

function writeText(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function writeJson(filePath: string, value: unknown): void {
  writeText(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function projectSettingsPath(cwd: string): string {
  return path.join(cwd, ".pi", "pi-goal-x-settings.json");
}

function globalSettingsPath(agentDir: string): string {
  return path.join(agentDir, "pi-goal-x-settings.json");
}

function goalFileContent(meta: Record<string, unknown>, body: string): string {
  return `${JSON.stringify(meta, null, 2)}\n\n${body}`;
}

function goalMarkdown(objective: string, progress = "- Status: Active\n- Auto-continue: on"): string {
  return `# Goal Prompt\n\n${objective}\n\n## Progress\n\n${progress}\n`;
}

function goalMeta(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 3,
    id,
    objective: `header objective for ${id}`,
    status: "active",
    autoContinue: true,
    sisyphus: false,
    usage: { tokensUsed: 0, activeSeconds: 0 },
    createdAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function writeGoalFile(filePath: string, meta: Record<string, unknown>, objective: string): void {
  writeText(filePath, goalFileContent(meta, goalMarkdown(objective)));
}

function writeLedgerLines(cwd: string, lines: string[], opts: GoalLedgerOptions = optionsFor(cwd)): string {
  const ledgerPath = goalLedgerPath(cwd, opts);
  writeText(ledgerPath, lines.join("\n"));
  return ledgerPath;
}

// ---------- goalsRoot resolution ----------

test("resolveGoalsRoot defaults to <cwd>/.pi/goals", (t) => {
  const cwd = tempDir(t);
  const root = resolveGoalsRoot(cwd, optionsFor(cwd));
  assert.equal(root, path.resolve(cwd, ".pi", "goals"));
});

test("resolveGoalsRoot uses absolute PI_GOAL_ROOT and expands ~", (t) => {
  const cwd = tempDir(t);
  const agentDir = path.join(cwd, "agent");
  const target = path.join(cwd, "external-goals");

  assert.equal(
    resolveGoalsRoot(cwd, { env: { PI_GOAL_ROOT: target }, agentDir }),
    path.normalize(target),
  );
  assert.equal(
    resolveGoalsRoot(cwd, { env: { PI_GOAL_ROOT: "~/dialectic-goals-test" }, agentDir }),
    path.join(os.homedir(), "dialectic-goals-test"),
  );
});

test("resolveGoalsRoot prefers project settings over global settings", (t) => {
  const cwd = tempDir(t);
  const agentDir = path.join(cwd, "agent");
  const projectRoot = path.join(cwd, "project-goals");
  const globalRoot = path.join(cwd, "global-goals");
  writeJson(projectSettingsPath(cwd), { goalsRoot: projectRoot });
  writeJson(globalSettingsPath(agentDir), { goalsRoot: globalRoot });

  assert.equal(resolveGoalsRoot(cwd, { env: {}, agentDir }), path.normalize(projectRoot));
});

test("resolveGoalsRoot reads global settings from agentDir and PI_CODING_AGENT_DIR", (t) => {
  const cwd = tempDir(t);
  const agentDir = path.join(cwd, "agent");
  const globalRoot = path.join(cwd, "global-goals");
  writeJson(globalSettingsPath(agentDir), { goalsRoot: globalRoot });

  assert.equal(
    resolveGoalsRoot(cwd, { env: {}, agentDir }),
    path.normalize(globalRoot),
  );
  assert.equal(
    resolveGoalsRoot(cwd, { env: { PI_CODING_AGENT_DIR: agentDir } }),
    path.normalize(globalRoot),
  );
});

test("resolveGoalsRoot expands ~ in settings goalsRoot", (t) => {
  const cwd = tempDir(t);
  const agentDir = path.join(cwd, "agent");
  writeJson(projectSettingsPath(cwd), { goalsRoot: "~/dialectic-project-goals-test" });

  assert.equal(
    resolveGoalsRoot(cwd, { env: {}, agentDir }),
    path.join(os.homedir(), "dialectic-project-goals-test"),
  );
});

test("resolveGoalsRoot rejects relative goalsRoot values", (t) => {
  const cwd = tempDir(t);
  const agentDir = path.join(cwd, "agent");
  const defaultRoot = path.resolve(cwd, ".pi", "goals");
  const globalRoot = path.join(cwd, "global-goals");
  writeJson(globalSettingsPath(agentDir), { goalsRoot: globalRoot });
  writeJson(projectSettingsPath(cwd), { goalsRoot: "relative/goals" });

  assert.equal(resolveGoalsRoot(cwd, { env: {}, agentDir }), defaultRoot);
});

test("resolveGoalsRoot ignores a relative PI_GOAL_ROOT and falls through to project settings", (t) => {
  const cwd = tempDir(t);
  const agentDir = path.join(cwd, "agent");
  const projectRoot = path.join(cwd, "project-goals");
  writeJson(projectSettingsPath(cwd), { goalsRoot: projectRoot });

  assert.equal(
    resolveGoalsRoot(cwd, { env: { PI_GOAL_ROOT: "relative/env-goals" }, agentDir }),
    path.normalize(projectRoot),
  );
});

test("resolveGoalsRoot ignores malformed or unrelated project settings", (t) => {
  const cwd = tempDir(t);
  const agentDir = path.join(cwd, "agent");
  const globalRoot = path.join(cwd, "global-goals");
  writeJson(globalSettingsPath(agentDir), { goalsRoot: globalRoot });

  writeText(projectSettingsPath(cwd), "{not valid json");
  assert.equal(resolveGoalsRoot(cwd, { env: {}, agentDir }), path.normalize(globalRoot));

  writeJson(projectSettingsPath(cwd), { locale: "en" });
  assert.equal(resolveGoalsRoot(cwd, { env: {}, agentDir }), path.normalize(globalRoot));
});

test("goalLedgerPath is <goalsRoot>/goal_events.jsonl", (t) => {
  const cwd = tempDir(t);
  const agentDir = path.join(cwd, "agent");
  assert.equal(
    goalLedgerPath(cwd, { env: {}, agentDir }),
    path.join(path.resolve(cwd, ".pi", "goals"), "goal_events.jsonl"),
  );

  const projectRoot = path.join(cwd, "project-goals");
  writeJson(projectSettingsPath(cwd), { goalsRoot: projectRoot });
  assert.equal(
    goalLedgerPath(cwd, { env: {}, agentDir }),
    path.join(path.normalize(projectRoot), "goal_events.jsonl"),
  );
});

// ---------- ledger parsing ----------

test("readGoalEvents returns [] for a missing ledger", (t) => {
  const cwd = tempDir(t);
  assert.deepEqual(readGoalEvents(cwd, optionsFor(cwd)), []);
});

test("readGoalEvents skips blank, malformed, torn, and type-less lines while preserving fields", (t) => {
  const cwd = tempDir(t);
  const created = {
    type: "goal_created",
    goalId: "goal-1",
    objective: "Build the thing",
    sisyphus: false,
    autoContinue: true,
    at: "2025-01-01T00:00:00.000Z",
    customField: { nested: true },
  };
  const result = {
    type: "audit_result",
    goalId: "goal-1",
    verdict: "approved",
    report: "looks good",
    at: "2025-01-01T00:00:02.000Z",
  };
  writeLedgerLines(cwd, [
    "",
    "   ",
    JSON.stringify(created),
    "{not json",
    JSON.stringify({ type: 42 }),
    "[]",
    "null",
    JSON.stringify(result),
    "{\"type\":\"goal_comp",
  ]);

  const events = readGoalEvents(cwd, optionsFor(cwd));
  assert.equal(events.length, 2);
  assert.deepEqual(events[0], created);
  assert.deepEqual(events[1], result);
});

test("eventsForGoal filters by goalId and preserves order", () => {
  const events: GoalEventRecord[] = [
    { type: "goal_created", goalId: "g1", at: "t1" },
    { type: "goal_created", goalId: "g2", at: "t2" },
    { type: "goal_unfocused", reason: "user", at: "t3" },
    { type: "completion_requested", goalId: "g1", at: "t4" },
  ];
  const filtered = eventsForGoal(events, "g1");
  assert.deepEqual(
    filtered.map((event) => event.at),
    ["t1", "t4"],
  );
});

// ---------- audit queries ----------

test("latestAuditResult returns null without a matching audit_result", () => {
  assert.equal(latestAuditResult([], "g1"), null);
  const events: GoalEventRecord[] = [
    { type: "audit_started", goalId: "g1", auditId: "a1", at: "t1" },
    { type: "audit_result", goalId: "g2", verdict: "approved", report: "other", at: "t2" },
  ];
  assert.equal(latestAuditResult(events, "g1"), null);
});

test("latestAuditResult returns the latest audit_result with direct fields", () => {
  const events: GoalEventRecord[] = [
    { type: "audit_result", goalId: "g1", verdict: "disapproved", report: "first", at: "t1" },
    {
      type: "audit_result",
      goalId: "g1",
      verdict: "approved",
      report: "second",
      at: "t2",
      auditId: "a2",
      provider: "lunaroute",
      model: "glm-5.3",
      thinkingLevel: "high",
    },
  ];
  assert.deepEqual(latestAuditResult(events, "g1"), {
    verdict: "approved",
    report: "second",
    at: "t2",
    auditId: "a2",
    provider: "lunaroute",
    model: "glm-5.3",
    thinkingLevel: "high",
  });
});

test("latestAuditResult correlates provider/model/thinkingLevel from audit_started and exposes module bypasses", () => {
  const events: GoalEventRecord[] = [
    {
      type: "audit_started",
      goalId: "g1",
      auditId: "a1",
      provider: "module",
      model: "goal-hook.mjs",
      at: "t1",
    },
    {
      type: "audit_result",
      goalId: "g1",
      auditId: "a1",
      verdict: "approved",
      report: "module approval",
      at: "t2",
    },
  ];
  assert.deepEqual(latestAuditResult(events, "g1"), {
    verdict: "approved",
    report: "module approval",
    at: "t2",
    auditId: "a1",
    provider: "module",
    model: "goal-hook.mjs",
  });
});

test("latestAuditResult does not borrow audit_started from another goal", () => {
  const events: GoalEventRecord[] = [
    { type: "audit_started", goalId: "g2", auditId: "a1", provider: "module", at: "t1" },
    { type: "audit_result", goalId: "g1", auditId: "a1", verdict: "approved", report: "ok", at: "t2" },
  ];
  // Provenance cannot be verified (auditId has no matching started row for
  // this goal, and no direct provider): fail closed instead of accepting it.
  assert.equal(latestAuditResult(events, "g1"), null);
});

test("latestCompletionAudit reports completion and an eligible approved audit", () => {
  const created: GoalEventRecord = { type: "goal_created", goalId: "g1", objective: "obj", at: "t0" };
  const requested: GoalEventRecord = { type: "completion_requested", goalId: "g1", at: "t1" };
  const audit: GoalEventRecord = {
    type: "audit_result",
    goalId: "g1",
    verdict: "approved",
    report: "looks good",
    at: "t2",
  };
  const completed: GoalEventRecord = {
    type: "goal_completed",
    goalId: "g1",
    archivePath: ".pi/goals/archived/goal_x.md",
    at: "t3",
  };

  const info = latestCompletionAudit([created, requested, audit, completed], "g1");
  assert.equal(info.completed, true);
  assert.equal(info.completedAt, "t3");
  assert.deepEqual(info.completionEvent, completed);
  assert.deepEqual(info.audit, { verdict: "approved", report: "looks good", at: "t2" });
  assert.equal(info.auditSkipped, false);
  assert.equal(info.auditSkippedEvent, undefined);
  assert.deepEqual(info.latestAuditEvent, audit);
});

test("latestCompletionAudit ignores audits before the latest completion_requested", () => {
  const created: GoalEventRecord = { type: "goal_created", goalId: "g1", objective: "obj", at: "t0" };
  const earlyAudit: GoalEventRecord = {
    type: "audit_result",
    goalId: "g1",
    verdict: "approved",
    report: "stale approval",
    at: "t1",
  };
  const requested: GoalEventRecord = { type: "completion_requested", goalId: "g1", at: "t2" };
  const completed: GoalEventRecord = { type: "goal_completed", goalId: "g1", at: "t3" };

  const info = latestCompletionAudit([created, earlyAudit, requested, completed], "g1");
  assert.equal(info.completed, true);
  assert.equal(info.audit, undefined);
  assert.deepEqual(info.latestAuditEvent, earlyAudit);
});

test("latestCompletionAudit resets eligibility at each completion_requested and keeps disapproved/error verdicts", () => {
  const created: GoalEventRecord = { type: "goal_created", goalId: "g1", objective: "obj", at: "t0" };
  const firstRequest: GoalEventRecord = { type: "completion_requested", goalId: "g1", at: "t1" };
  const firstAudit: GoalEventRecord = {
    type: "audit_result",
    goalId: "g1",
    verdict: "approved",
    report: "first approval",
    at: "t2",
  };
  const secondRequest: GoalEventRecord = { type: "completion_requested", goalId: "g1", at: "t3" };
  const secondAudit: GoalEventRecord = {
    type: "audit_result",
    goalId: "g1",
    verdict: "disapproved",
    report: "still missing tests",
    at: "t4",
  };
  const completed: GoalEventRecord = { type: "goal_completed", goalId: "g1", at: "t5" };

  const info = latestCompletionAudit(
    [created, firstRequest, firstAudit, secondRequest, secondAudit, completed],
    "g1",
  );
  assert.equal(info.audit?.verdict, "disapproved");
  assert.equal(info.audit?.report, "still missing tests");
  assert.equal(info.completed, true);

  const errorAudit: GoalEventRecord = {
    type: "audit_result",
    goalId: "g1",
    verdict: "error",
    report: "auditor crashed",
    at: "t6",
  };
  const errorInfo = latestCompletionAudit(
    [created, firstRequest, firstAudit, secondRequest, errorAudit],
    "g1",
  );
  assert.equal(errorInfo.audit?.verdict, "error");
  assert.equal(errorInfo.completed, false);
});

test("latestCompletionAudit tracks audit_skipped after the completion request only", () => {
  const created: GoalEventRecord = { type: "goal_created", goalId: "g1", objective: "obj", at: "t0" };
  const skipped: GoalEventRecord = {
    type: "audit_skipped",
    goalId: "g1",
    reason: "disabled",
    at: "t1",
  };
  const requested: GoalEventRecord = { type: "completion_requested", goalId: "g1", at: "t2" };
  const approved: GoalEventRecord = {
    type: "audit_result",
    goalId: "g1",
    verdict: "approved",
    report: "ok",
    at: "t3",
  };

  const afterSkip: GoalEventRecord = { type: "audit_skipped", goalId: "g1", reason: "disabled", at: "t4" };
  const afterInfo = latestCompletionAudit([created, requested, afterSkip], "g1");
  assert.equal(afterInfo.auditSkipped, true);
  assert.deepEqual(afterInfo.auditSkippedEvent, afterSkip);
  assert.equal(afterInfo.audit, undefined);

  const beforeInfo = latestCompletionAudit([created, skipped, requested, approved], "g1");
  assert.equal(beforeInfo.auditSkipped, false);
  assert.equal(beforeInfo.auditSkippedEvent, undefined);
  assert.equal(beforeInfo.audit?.verdict, "approved");
});

test("latestCompletionAudit falls back to goal_created as the eligibility anchor", () => {
  const created: GoalEventRecord = { type: "goal_created", goalId: "g1", objective: "obj", at: "t0" };
  const audit: GoalEventRecord = {
    type: "audit_result",
    goalId: "g1",
    verdict: "approved",
    report: "ok",
    at: "t1",
  };

  const afterCreated = latestCompletionAudit([created, audit], "g1");
  assert.equal(afterCreated.audit?.verdict, "approved");

  const beforeCreated = latestCompletionAudit([audit, created], "g1");
  assert.equal(beforeCreated.audit, undefined);
});

test("latestCompletionAudit exposes module provider correlation and ignores other goals", () => {
  const events: GoalEventRecord[] = [
    { type: "goal_created", goalId: "g1", objective: "obj", at: "t0" },
    { type: "completion_requested", goalId: "g2", at: "t1" },
    { type: "completion_requested", goalId: "g1", at: "t2" },
    {
      type: "audit_started",
      goalId: "g1",
      auditId: "a1",
      provider: "module",
      model: "goal-hook.mjs",
      at: "t3",
    },
    {
      type: "audit_result",
      goalId: "g1",
      auditId: "a1",
      verdict: "approved",
      report: "module approval",
      at: "t4",
    },
    { type: "goal_completed", goalId: "g1", at: "t5" },
  ];
  const info = latestCompletionAudit(events, "g1");
  assert.equal(info.audit?.provider, "module");
  assert.equal(info.audit?.model, "goal-hook.mjs");
  assert.equal(info.completed, true);
});

test("latestCompletionAudit returns an empty non-completed result for no events", () => {
  const info = latestCompletionAudit([], "missing");
  assert.equal(info.completed, false);
  assert.equal(info.audit, undefined);
  assert.equal(info.auditSkipped, false);
  assert.equal(info.latestAuditEvent, undefined);
});

// ---------- goal file parsing ----------

test("readGoalFile parses upstream goal file format with braces/escapes and markdown objective", (t) => {
  const cwd = tempDir(t);
  const filePath = path.join(cwd, ".pi", "goals", "active_goal_2025010100000000_goal-a.md");
  const meta = goalMeta("goal-a", {
    objective: "header objective {with braces} and \"quotes\"",
    status: "complete",
    stopReason: "user",
    pauseReason: "waiting for input",
    createdAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-02T00:00:00.000Z",
    usage: { tokensUsed: 1234, activeSeconds: 56 },
    scheduler: { phase: "waiting" },
    taskList: {
      blockCompletion: true,
      tasks: [
        { id: "t1", title: "Do thing", status: "complete", evidence: "ran tests {ok}" },
        { id: "t2", title: "Skip thing", status: "skipped", skipReason: "not needed" },
        {
          id: "t3",
          title: "Pending thing",
          status: "pending",
          verificationContract: "npm test",
        },
      ],
    },
  });
  const bodyObjective = "Body objective {with braces} and \"quotes\"\nline two";
  writeGoalFile(filePath, meta, bodyObjective);

  const info = readGoalFile(filePath);
  assert.ok(info);
  assert.equal(info.id, "goal-a");
  assert.equal(info.objective, bodyObjective);
  assert.equal(info.status, "complete");
  assert.equal(info.archived, false);
  assert.equal(info.path, filePath);
  assert.equal(info.createdAt, "2025-01-01T00:00:00.000Z");
  assert.equal(info.updatedAt, "2025-01-02T00:00:00.000Z");
  assert.equal(info.stopReason, "user");
  assert.equal(info.pauseReason, "waiting for input");
  assert.equal(info.schedulerPhase, "waiting");
  assert.deepEqual(info.usage, { tokensUsed: 1234, activeSeconds: 56 });
  assert.deepEqual(info.taskList, {
    tasks: [
      { id: "t1", title: "Do thing", status: "complete", evidence: "ran tests {ok}" },
      { id: "t2", title: "Skip thing", status: "skipped", skipReason: "not needed" },
      { id: "t3", title: "Pending thing", status: "pending", verificationContract: "npm test" },
    ],
    blockCompletion: true,
  });
});

test("readGoalFile falls back to raw.objective when the markdown body has no goal prompt", (t) => {
  const cwd = tempDir(t);
  const filePath = path.join(cwd, ".pi", "goals", "active_goal_legacy.md");
  writeText(
    filePath,
    goalFileContent(goalMeta("goal-legacy", { objective: "header only objective" }), "## Progress\n\n- Status: Active\n"),
  );
  const info = readGoalFile(filePath);
  assert.ok(info);
  assert.equal(info.objective, "header only objective");
});

test("readGoalFile falls back to raw.objective when the goal prompt body is empty", (t) => {
  const cwd = tempDir(t);
  const filePath = path.join(cwd, ".pi", "goals", "active_goal_empty.md");
  writeText(
    filePath,
    goalFileContent(goalMeta("goal-empty", { objective: "header fallback" }), "# Goal Prompt\n\n## Progress\n\n- Status: Active\n"),
  );
  const info = readGoalFile(filePath);
  assert.ok(info);
  assert.equal(info.objective, "header fallback");
});

test("readGoalFile marks archived files by directory or goal_*.md filename", (t) => {
  const cwd = tempDir(t);
  const archivedPath = path.join(cwd, ".pi", "goals", "archived", "goal_2025010200000000_goal-b.md");
  writeGoalFile(archivedPath, goalMeta("goal-b"), "archived objective");
  const archivedInfo = readGoalFile(archivedPath);
  assert.ok(archivedInfo);
  assert.equal(archivedInfo.archived, true);

  const namedPath = path.join(cwd, "goal_manual.md");
  writeGoalFile(namedPath, goalMeta("goal-c"), "filename archived objective");
  const namedInfo = readGoalFile(namedPath);
  assert.ok(namedInfo);
  assert.equal(namedInfo.archived, true);

  const activePath = path.join(cwd, ".pi", "goals", "active_goal_1_goal-d.md");
  writeGoalFile(activePath, goalMeta("goal-d"), "active objective");
  const activeInfo = readGoalFile(activePath);
  assert.ok(activeInfo);
  assert.equal(activeInfo.archived, false);
});

test("readGoalFile returns null for malformed or unreadable files", (t) => {
  const cwd = tempDir(t);
  const garbage = path.join(cwd, "garbage.md");
  writeText(garbage, "not a goal file\n");
  assert.equal(readGoalFile(garbage), null);

  const unterminated = path.join(cwd, "unterminated.md");
  writeText(unterminated, "{\"id\":\"x\",\"objective\":\"y\"\n");
  assert.equal(readGoalFile(unterminated), null);

  const badJson = path.join(cwd, "bad-json.md");
  writeText(badJson, "{ id: bare }");
  assert.equal(readGoalFile(badJson), null);

  const missingId = path.join(cwd, "missing-id.md");
  writeText(missingId, goalFileContent({ objective: "no id" }, goalMarkdown("no id")));
  assert.equal(readGoalFile(missingId), null);

  assert.equal(readGoalFile(path.join(cwd, "does-not-exist.md")), null);
});

// ---------- goal file scanning and lookup ----------

test("scanGoalFiles lists active then archived files and ignores symlinks, other names, and invalid files", (t) => {
  const cwd = tempDir(t);
  const opts = optionsFor(cwd);
  const root = resolveGoalsRoot(cwd, opts);
  const activeA = path.join(root, "active_goal_2025010100000000_a.md");
  const activeB = path.join(root, "active_goal_2025010200000000_b.md");
  const archivedC = path.join(root, "archived", "goal_2025010300000000_c.md");
  writeGoalFile(activeA, goalMeta("a"), "objective a");
  writeGoalFile(activeB, goalMeta("b"), "objective b");
  writeGoalFile(archivedC, goalMeta("c"), "objective c");

  writeText(path.join(root, "notes.md"), "ignored");
  writeText(path.join(root, "archived", "notes.md"), "ignored");
  writeText(path.join(root, "active_goal_broken.md"), "not a goal file");
  fs.symlinkSync(activeA, path.join(root, "active_goal_link.md"));

  const files = scanGoalFiles(cwd, opts);
  assert.deepEqual(
    files.map((info) => ({ id: info.id, archived: info.archived })),
    [
      { id: "a", archived: false },
      { id: "b", archived: false },
      { id: "c", archived: true },
    ],
  );
});

test("findGoalFileById finds active and archived goals and returns null when missing", (t) => {
  const cwd = tempDir(t);
  const opts = optionsFor(cwd);
  const root = resolveGoalsRoot(cwd, opts);
  writeGoalFile(path.join(root, "active_goal_1_a.md"), goalMeta("a"), "objective a");
  writeGoalFile(path.join(root, "archived", "goal_1_c.md"), goalMeta("c"), "objective c");

  assert.equal(findGoalFileById(cwd, "a", opts)?.objective, "objective a");
  assert.equal(findGoalFileById(cwd, "c", opts)?.archived, true);
  assert.equal(findGoalFileById(cwd, "missing", opts), null);
  assert.equal(findGoalFileById(cwd, "", opts), null);
});

test("findGoalByMarker prefers active, then archived goal files, then ledger goal_created events", (t) => {
  const marker = "<!-- pi-dialectic run=run-abc stage=1 -->";
  const cwdActive = tempDir(t);
  const optsActive = optionsFor(cwdActive);
  const activeRoot = resolveGoalsRoot(cwdActive, optsActive);
  writeGoalFile(
    path.join(activeRoot, "active_goal_1_file.md"),
    goalMeta("goal-file"),
    `${marker}\n\nDo the work`,
  );
  writeLedgerLines(cwdActive, [
    JSON.stringify({
      type: "goal_created",
      goalId: "goal-ledger",
      objective: `${marker}\n\nLedger copy`,
      at: "t0",
    }),
  ]);
  const activeBinding = findGoalByMarker(cwdActive, marker, optsActive);
  assert.ok(activeBinding);
  assert.equal(activeBinding.source, "active");
  assert.equal(activeBinding.goalId, "goal-file");
  assert.ok(activeBinding.info);
  assert.equal(activeBinding.event, undefined);

  const cwdArchived = tempDir(t);
  const optsArchived = optionsFor(cwdArchived);
  const archivedRoot = resolveGoalsRoot(cwdArchived, optsArchived);
  writeGoalFile(
    path.join(archivedRoot, "archived", "goal_1_arch.md"),
    goalMeta("goal-arch"),
    `${marker}\n\nArchived work`,
  );
  const archivedBinding = findGoalByMarker(cwdArchived, marker, optsArchived);
  assert.ok(archivedBinding);
  assert.equal(archivedBinding.source, "archived");
  assert.equal(archivedBinding.goalId, "goal-arch");
  assert.ok(archivedBinding.info);

  const cwdLedger = tempDir(t);
  const optsLedger = optionsFor(cwdLedger);
  const ledgerEvent = {
    type: "goal_created",
    goalId: "goal-ledger-only",
    objective: `${marker}\n\nLedger only work`,
    at: "t0",
  };
  writeLedgerLines(cwdLedger, [JSON.stringify(ledgerEvent)]);
  const ledgerBinding = findGoalByMarker(cwdLedger, marker, optsLedger);
  assert.ok(ledgerBinding);
  assert.equal(ledgerBinding.source, "ledger");
  assert.equal(ledgerBinding.goalId, "goal-ledger-only");
  assert.deepEqual(ledgerBinding.event, ledgerEvent);
  assert.equal(ledgerBinding.info, undefined);

  assert.equal(
    findGoalByMarker(cwdLedger, "<!-- pi-dialectic run=other stage=1 -->", optsLedger),
    null,
  );
  assert.equal(findGoalByMarker(cwdLedger, "", optsLedger), null);
});

test("objectiveFromGoalEvent returns only non-empty string objectives", () => {
  assert.equal(
    objectiveFromGoalEvent({ type: "goal_created", goalId: "g1", objective: "Do work", at: "t0" }),
    "Do work",
  );
  assert.equal(objectiveFromGoalEvent({ type: "goal_created", goalId: "g1", objective: "   ", at: "t0" }), undefined);
  assert.equal(objectiveFromGoalEvent({ type: "goal_created", goalId: "g1", objective: 123, at: "t0" }), undefined);
  assert.equal(objectiveFromGoalEvent({ type: "goal_unfocused", reason: "user", at: "t0" }), undefined);
});

test("latestCompletionAudit ignores a cancelled previous audit result after a new completion_requested", () => {
  const at = "2025-02-01T00:00:00.000Z";
  const events: GoalEventRecord[] = [
    { type: "goal_created", goalId: "g1", objective: "x", at },
    { type: "completion_requested", goalId: "g1", at },
    { type: "audit_started", goalId: "g1", auditId: "old", provider: "p", model: "m", at },
    { type: "completion_requested", goalId: "g1", at },
    // Cancellation of the previous still-running audit lands after the new request.
    { type: "audit_result", goalId: "g1", auditId: "old", verdict: "error", report: "replaced", at },
    { type: "audit_started", goalId: "g1", auditId: "new", provider: "p2", model: "m2", at },
    { type: "audit_result", goalId: "g1", auditId: "new", verdict: "approved", report: "ok", at },
    { type: "goal_completed", goalId: "g1", at },
  ];
  const completion = latestCompletionAudit(events, "g1");
  assert.equal(completion.completed, true);
  assert.equal(completion.auditSkipped, false);
  assert.equal(completion.audit?.verdict, "approved");
  assert.equal(completion.audit?.auditId, "new");
  assert.equal(completion.audit?.provider, "p2");
  assert.equal(completion.audit?.model, "m2");

  // Without a replacement audit_started, the cancellation error remains ineligible.
  const failed = events.slice(0, 5);
  const pending = latestCompletionAudit(failed, "g1");
  assert.equal(pending.completed, false);
  assert.equal(pending.audit?.verdict, "error");
});

test("latestCompletionAudit does not accept an old auditId result after a new audit_started", () => {
  const at = "2025-02-01T00:00:00.000Z";
  const events: GoalEventRecord[] = [
    { type: "goal_created", goalId: "g1", objective: "x", at },
    { type: "completion_requested", goalId: "g1", at },
    { type: "audit_started", goalId: "g1", auditId: "new", provider: "p", model: "m", at },
    { type: "audit_result", goalId: "g1", auditId: "old", verdict: "approved", report: "stale", at },
  ];
  const completion = latestCompletionAudit(events, "g1");
  assert.equal(completion.audit, undefined);
});

test("resolveGoalsRoot honors profile goalsRoot and PI_GOAL_* settings file overrides", (t) => {
  const cwd = tempDir(t);
  const agentDir = path.join(cwd, "agent");
  const profileRoot = path.join(cwd, "profile-goals");
  writeJson(projectSettingsPath(cwd), {
    profile: "slim",
    profiles: { slim: { goalsRoot: profileRoot } },
  });
  assert.equal(resolveGoalsRoot(cwd, { env: {}, agentDir }), path.normalize(profileRoot));

  const altProject = path.join(cwd, "alt-project-settings.json");
  const overrideRoot = path.join(cwd, "override-goals");
  writeJson(altProject, { goalsRoot: overrideRoot });
  assert.equal(
    resolveGoalsRoot(cwd, { env: { PI_GOAL_SETTINGS_FILE: altProject }, agentDir }),
    path.normalize(overrideRoot),
  );
});
