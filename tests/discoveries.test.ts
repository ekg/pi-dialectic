import test from "node:test";
import assert from "node:assert/strict";
import {
  discoveryBundleHasSignal,
  discoveryRelativePath,
  extractDiscoveries,
  parseDiscoveryMarkdown,
  renderDiscoveryBundle,
  renderDiscoveryTemplate,
} from "../src/discoveries.ts";
import type { DiscoveryBundle, GoalEventRecord, GoalFileInfo } from "../src/types.ts";

function emptyBundle(overrides: Partial<DiscoveryBundle> = {}): DiscoveryBundle {
  return {
    fromDiscoveryFile: false,
    findings: [],
    surprises: [],
    openQuestions: [],
    taskEvidence: [],
    skippedTasks: [],
    completedTaskCount: 0,
    totalTaskCount: 0,
    generatedAt: "2025-01-01T00:00:00.000Z",
    ...overrides,
  };
}

test("discoveryRelativePath maps stages into the run discoveries directory", () => {
  assert.equal(discoveryRelativePath(1), "discoveries/stage-1.md");
  assert.equal(discoveryRelativePath(3), "discoveries/stage-3.md");
  assert.throws(() => discoveryRelativePath(0), /Invalid stage/);
  assert.throws(() => discoveryRelativePath(1.5), /Invalid stage/);
});

test("renderDiscoveryTemplate includes title, comment, and empty protocol headings", () => {
  const template = renderDiscoveryTemplate(2);
  assert.match(template, /^# Stage 2 Discoveries\n/);
  assert.match(template, /<!--[\s\S]+-->/);
  const headings = template.split("\n").filter((line) => line.startsWith("## "));
  assert.deepEqual(headings, ["## Findings", "## Surprises", "## Open questions"]);
  assert.equal(
    template.split("\n").some((line) => /^\s*[-*+]\s+/.test(line)),
    false,
    "template must not contain placeholder bullets",
  );
  assert.throws(() => renderDiscoveryTemplate(-1), /Invalid stage/);
});

test("parseDiscoveryMarkdown parses case-insensitive headings and bullet styles", () => {
  const md = [
    "# Stage 1 Discoveries",
    "",
    "<!-- replace with notes, and - hidden bullet -->",
    "",
    "- bullet before any heading is ignored",
    "",
    "## findings",
    "- concrete fact",
    "* star fact",
    "1. numbered fact",
    "-   ",
    "",
    "prose under findings is ignored",
    "",
    "## Surprises",
    "- surprising thing",
    "",
    "## Unresolved questions",
    "- question one?",
    "",
    "## Notes",
    "- unrelated section bullet",
  ].join("\n");

  const parsed = parseDiscoveryMarkdown(md);
  assert.deepEqual(parsed.findings, ["concrete fact", "star fact", "numbered fact"]);
  assert.deepEqual(parsed.surprises, ["surprising thing"]);
  assert.deepEqual(parsed.openQuestions, ["question one?"]);
  assert.equal(parsed.raw, md.trim());
});

test("parseDiscoveryMarkdown accepts Open Questions alias and returns empty structure for blank input", () => {
  const parsed = parseDiscoveryMarkdown("## Open Questions\n2. second question");
  assert.deepEqual(parsed.openQuestions, ["second question"]);

  const blank = parseDiscoveryMarkdown("   \n\t");
  assert.deepEqual(blank, { findings: [], surprises: [], openQuestions: [], raw: "" });
});

test("parseDiscoveryMarkdown caps item count, item length, and raw length", () => {
  const bullets = Array.from({ length: 60 }, (_, index) => `- item ${index + 1}`).join("\n");
  const longItem = `- ${"x".repeat(2500)}`;
  const md = `## Findings\n${bullets}\n${longItem}\n\n## Surprises\n- ${"y".repeat(40000)}`;
  const parsed = parseDiscoveryMarkdown(md);

  assert.equal(parsed.findings.length, 50);
  assert.equal(parsed.findings[49], "item 50");
  assert.equal(parsed.surprises[0]!.length, 2000);
  assert.ok(parsed.surprises[0]!.endsWith("…"));
  assert.equal(parsed.raw.length, 30000);
});

test("extractDiscoveries combines discovery note, goal tasks, ledger events, and audit", () => {
  const discoveryMarkdown = [
    "# Stage 1 Discoveries",
    "",
    "## Findings",
    "- Parser handles torn lines",
    "",
    "## Surprises",
    "- Fixture coverage is thin",
    "",
    "## Open questions",
    "- Which ledger events are mandatory?",
  ].join("\n");

  const goalInfo: GoalFileInfo = {
    id: "goal-1",
    objective: "Build the ledger parser",
    archived: true,
    path: "/tmp/goal_1.md",
    taskList: {
      blockCompletion: true,
      tasks: [
        { id: "t1", title: "Task One", status: "complete", evidence: "goal evidence 1" },
        { id: "t2", title: "Task Two", status: "skipped", skipReason: "blocked by dependency" },
        { id: "t3", title: "Task Three", status: "complete", evidence: "" },
      ],
    },
  };

  const goalEvents: GoalEventRecord[] = [
    { type: "goal_created", goalId: "goal-1", objective: "Build the ledger parser", at: "2025-01-01T00:00:00.000Z" },
    { type: "task_complete", goalId: "goal-1", taskId: "t1", evidence: "ledger evidence 1", at: "2025-01-01T00:01:00.000Z" },
    { type: "task_complete", goalId: "other-goal", taskId: "t1", evidence: "wrong goal evidence", at: "2025-01-01T00:01:30.000Z" },
    { type: "task_complete", goalId: "goal-1", taskId: "t3", evidence: "ledger evidence 3a", at: "2025-01-01T00:02:00.000Z" },
    { type: "task_complete", goalId: "goal-1", taskId: "t3", evidence: "ledger evidence 3b", at: "2025-01-01T00:03:00.000Z" },
    { type: "task_complete", goalId: "goal-1", taskId: "t4", evidence: "ledger only evidence", at: "2025-01-01T00:04:00.000Z" },
    { type: "task_skipped", goalId: "goal-1", taskId: "t5", reason: "skipped in ledger", at: "2025-01-01T00:05:00.000Z" },
    {
      type: "audit_result",
      goalId: "goal-1",
      verdict: "approved",
      report: "looks good",
      auditId: "audit-1",
      provider: "test-provider",
      model: "test-model",
      at: "2025-01-01T00:06:00.000Z",
    },
  ];

  const bundle = extractDiscoveries({
    stage: { index: 1, goalId: "goal-1", goalTitle: "Stage one" },
    goalInfo,
    goalEvents,
    discoveryMarkdown,
    now: "2025-01-02T00:00:00.000Z",
  });

  assert.equal(bundle.fromDiscoveryFile, true);
  assert.equal(bundle.rawDiscoveryNote, discoveryMarkdown.trim());
  assert.deepEqual(bundle.findings, ["Parser handles torn lines"]);
  assert.deepEqual(bundle.surprises, ["Fixture coverage is thin"]);
  assert.deepEqual(bundle.openQuestions, ["Which ledger events are mandatory?"]);

  assert.deepEqual(bundle.taskEvidence, [
    { taskId: "t1", title: "Task One", evidence: "goal evidence 1" },
    { taskId: "t3", title: "Task Three", evidence: "ledger evidence 3b" },
    { taskId: "t4", evidence: "ledger only evidence" },
  ]);
  assert.deepEqual(bundle.skippedTasks, [
    { taskId: "t2", title: "Task Two", reason: "blocked by dependency" },
    { taskId: "t5", reason: "skipped in ledger" },
  ]);
  assert.equal(bundle.completedTaskCount, 3);
  assert.equal(bundle.totalTaskCount, 5);
  assert.equal(bundle.auditVerdict, "approved");
  assert.equal(bundle.auditReport, "looks good");
  assert.equal(bundle.goalId, "goal-1");
  assert.equal(bundle.goalTitle, "Stage one");
  assert.equal(bundle.generatedAt, "2025-01-02T00:00:00.000Z");
});

test("extractDiscoveries prefers stage.audit over ledger audit events", () => {
  const bundle = extractDiscoveries({
    stage: {
      index: 1,
      goalId: "goal-1",
      audit: { verdict: "disapproved", report: "stage audit report", at: "2025-01-01T00:00:00.000Z" },
    },
    goalEvents: [
      { type: "audit_result", goalId: "goal-1", verdict: "approved", report: "ledger audit report", at: "2025-01-01T00:01:00.000Z" },
    ],
  });
  assert.equal(bundle.auditVerdict, "disapproved");
  assert.equal(bundle.auditReport, "stage audit report");
});

test("extractDiscoveries falls back when the discovery note is omitted or has no bullets", () => {
  const omitted = extractDiscoveries({
    stage: { index: 1, goalId: "goal-1" },
    goalInfo: {
      id: "goal-1",
      objective: "Build parser",
      archived: true,
      path: "/tmp/goal_1.md",
      taskList: {
        blockCompletion: false,
        tasks: [{ id: "t1", title: "Task One", status: "complete", evidence: "done" }],
      },
    },
    goalEvents: [{ type: "task_complete", goalId: "goal-1", taskId: "t1", evidence: "done", at: "2025-01-01T00:00:00.000Z" }],
    now: "2025-01-02T00:00:00.000Z",
  });
  assert.equal(omitted.fromDiscoveryFile, false);
  assert.equal("rawDiscoveryNote" in omitted, false);
  assert.deepEqual(omitted.findings, []);
  assert.equal(omitted.taskEvidence.length, 1);
  assert.equal(omitted.completedTaskCount, 1);
  assert.equal(omitted.totalTaskCount, 1);
  assert.equal(omitted.goalTitle, "Build parser"); // goalInfo objective fallback
  assert.equal(discoveryBundleHasSignal(omitted), true);

  const noBullets = extractDiscoveries({
    stage: { index: 1, goalId: "goal-1" },
    discoveryMarkdown: "# Stage 1\n\n## Findings\n\nOnly prose, no bullets.\n",
    now: "2025-01-02T00:00:00.000Z",
  });
  assert.equal(noBullets.fromDiscoveryFile, false);
  assert.equal(noBullets.rawDiscoveryNote, "# Stage 1\n\n## Findings\n\nOnly prose, no bullets.");
  assert.match(renderDiscoveryBundle(noBullets), /### Discovery note excerpt/);
  assert.equal(noBullets.generatedAt, "2025-01-02T00:00:00.000Z");
});

test("extractDiscoveries derives goal id and title from events when stage metadata is absent", () => {
  const bundle = extractDiscoveries({
    stage: { index: 1 },
    goalEvents: [
      {
        type: "goal_created",
        goalId: "goal-9",
        objective: "<!-- pi-dialectic run=run-1 stage=1 -->\n\nAudit the transition recovery path",
        at: "2025-01-01T00:00:00.000Z",
      },
    ],
  });
  assert.equal(bundle.goalId, "goal-9");
  assert.equal(bundle.goalTitle, "Audit the transition recovery path");
});

test("extractDiscoveries honors task_list_set counts, reopen events, and pending file state", () => {
  const fromLedger = extractDiscoveries({
    stage: { index: 1, goalId: "goal-1" },
    goalEvents: [
      { type: "task_list_set", goalId: "goal-1", taskCount: 4, blockCompletion: false, at: "2025-01-01T00:00:00.000Z" },
      { type: "task_complete", goalId: "goal-1", taskId: "a", evidence: "a done", at: "2025-01-01T00:01:00.000Z" },
      { type: "task_complete", goalId: "goal-1", taskId: "b", evidence: "b done", at: "2025-01-01T00:02:00.000Z" },
      { type: "task_reopened", goalId: "goal-1", taskId: "b", at: "2025-01-01T00:03:00.000Z" },
    ],
  });
  assert.equal(fromLedger.completedTaskCount, 1);
  assert.equal(fromLedger.totalTaskCount, 4);
  assert.deepEqual(fromLedger.taskEvidence, [{ taskId: "a", evidence: "a done" }]);

  const pendingInFile = extractDiscoveries({
    stage: { index: 1, goalId: "goal-1" },
    goalInfo: {
      id: "goal-1",
      objective: "x",
      archived: false,
      path: "/tmp/active_goal_1.md",
      taskList: { blockCompletion: false, tasks: [{ id: "a", title: "A", status: "pending", evidence: "stale" }] },
    },
    goalEvents: [
      { type: "task_complete", goalId: "goal-1", taskId: "a", evidence: "a done", at: "2025-01-01T00:01:00.000Z" },
    ],
  });
  assert.equal(pendingInFile.completedTaskCount, 0);
  assert.deepEqual(pendingInFile.taskEvidence, []);
});

test("renderDiscoveryBundle includes all sections and audit details", () => {
  const bundle = emptyBundle({
    fromDiscoveryFile: true,
    findings: ["finding one"],
    surprises: ["surprise one"],
    openQuestions: ["question one"],
    taskEvidence: [{ taskId: "t1", title: "First", evidence: "ran tests" }],
    skippedTasks: [{ taskId: "t2", title: "Second", reason: "blocked" }],
    completedTaskCount: 1,
    totalTaskCount: 2,
    auditVerdict: "approved",
    auditReport: "Independent audit approved.",
  });
  const rendered = renderDiscoveryBundle(bundle);
  assert.match(rendered, /stage discovery note/);
  assert.match(rendered, /### Findings\n- finding one/);
  assert.match(rendered, /### Surprises\n- surprise one/);
  assert.match(rendered, /### Open questions\n- question one/);
  assert.match(rendered, /### Task evidence\n- Completed tasks: 1\/2\n- t1 \(First\): ran tests/);
  assert.match(rendered, /### Skipped tasks\n- t2 \(Second\): blocked/);
  assert.match(rendered, /### Audit\n- Verdict: approved/);
  assert.match(rendered, /Independent audit approved\./);
});

test("renderDiscoveryBundle handles empty bundles and respects maxChars", () => {
  assert.equal(renderDiscoveryBundle(emptyBundle()), "No discoveries captured.");
  assert.equal(renderDiscoveryBundle(emptyBundle(), { maxChars: 0 }), "");

  const bigBundle = emptyBundle({
    fromDiscoveryFile: true,
    findings: Array.from({ length: 50 }, (_, index) => `finding ${index} ${"x".repeat(1500)}`),
    auditVerdict: "approved",
    auditReport: "A".repeat(5000),
  });

  const bounded = renderDiscoveryBundle(bigBundle, { maxChars: 4000 });
  assert.ok(bounded.length <= 4000, `expected <= 4000 chars, got ${bounded.length}`);
  assert.match(bounded, /### Findings/);
  assert.match(bounded, /### Audit/);
  assert.match(bounded, /Verdict: approved/);
  assert.ok(bounded.includes("…"), "truncation marker expected");

  const tiny = renderDiscoveryBundle(bigBundle, { maxChars: 40 });
  assert.ok(tiny.length <= 40, `expected <= 40 chars, got ${tiny.length}`);

  const full = renderDiscoveryBundle(bigBundle);
  assert.ok(full.length <= 24000, `default render must be bounded, got ${full.length}`);
});

test("discoveryBundleHasSignal detects each signal source", () => {
  assert.equal(discoveryBundleHasSignal(emptyBundle()), false);
  assert.equal(discoveryBundleHasSignal(emptyBundle({ findings: ["  "] })), false);
  assert.equal(discoveryBundleHasSignal(emptyBundle({ findings: ["fact"] })), true);
  assert.equal(discoveryBundleHasSignal(emptyBundle({ surprises: ["odd"] })), true);
  assert.equal(discoveryBundleHasSignal(emptyBundle({ openQuestions: ["why?"] })), true);
  assert.equal(discoveryBundleHasSignal(emptyBundle({ taskEvidence: [{ taskId: "t1", evidence: "done" }] })), true);
  assert.equal(discoveryBundleHasSignal(emptyBundle({ skippedTasks: [{ taskId: "t1", reason: "nope" }] })), true);
  assert.equal(discoveryBundleHasSignal(emptyBundle({ auditVerdict: "approved" })), true);
  assert.equal(discoveryBundleHasSignal(emptyBundle({ auditReport: "report text" })), true);
  assert.equal(discoveryBundleHasSignal(emptyBundle({ rawDiscoveryNote: "freeform note" })), true);
});
