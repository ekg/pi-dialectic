import test from "node:test";
import assert from "node:assert/strict";
import { buildRunReport, formatRunList, formatRunStatus } from "../src/report.ts";
import type { DialecticRun } from "../src/types.ts";

function sampleRun(): DialecticRun {
  return {
    version: 1,
    runId: "d-20260101T000000-abc12345",
    title: "Test run",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:05:00.000Z",
    revision: 4,
    seedObjective: "Find the root cause.",
    maxStages: 2,
    requireAudit: true,
    settings: {
      maxStages: 2,
      requireAudit: true,
      discoveryProtocol: true,
      allowDeterministicFallback: true,
      maxDerivationAttempts: 2,
      transitionDelayMs: 75,
      dialectician: {},
    },
    status: "complete",
    activeStage: 2,
    stages: [
      {
        index: 1,
        baseObjective: "Find the root cause.",
        goalObjective: "<!-- pi-dialectic run=d-20260101T000000-abc12345 stage=1 -->\n\nFind the root cause.",
        marker: "<!-- pi-dialectic run=d-20260101T000000-abc12345 stage=1 -->",
        phase: "done",
        goalId: "goal-1",
        spawnAttempts: 1,
        audit: { verdict: "approved", report: "Looks good.", at: "2026-01-01T00:01:00.000Z", provider: "p", model: "m" },
        discoveries: {
          fromDiscoveryFile: true,
          findings: ["Found X"],
          surprises: [],
          openQuestions: ["Why Y?"],
          taskEvidence: [],
          skippedTasks: [],
          auditReport: "Looks good.",
          auditVerdict: "approved",
          completedTaskCount: 1,
          totalTaskCount: 1,
          generatedAt: "2026-01-01T00:01:01.000Z",
        },
      },
      {
        index: 2,
        baseObjective: "Investigate why Y.",
        goalObjective: "<!-- pi-dialectic run=d-20260101T000000-abc12345 stage=2 -->\n\nInvestigate why Y.",
        marker: "<!-- pi-dialectic run=d-20260101T000000-abc12345 stage=2 -->",
        phase: "done",
        goalId: "goal-2",
        spawnAttempts: 1,
        audit: { verdict: "approved", report: "Confirmed.", at: "2026-01-01T00:04:00.000Z" },
        derivation: {
          method: "model",
          generatedAt: "2026-01-01T00:02:00.000Z",
          inputDigest: "abc123",
          title: "Investigate Y",
          thesis: "X exists",
          discoveries: ["Found X"],
          tensions: ["Why Y?"],
          synthesis: "Test Y",
          nextObjective: "Investigate why Y.",
          rationale: "Because Y was unresolved.",
          provider: "p",
          model: "m",
          attempts: 1,
        },
      },
    ],
    recovery: { count: 1, lastAt: "2026-01-01T00:02:00.000Z", notes: ["startup: recovered transition"] },
    reportPath: ".pi/dialectic/runs/d-20260101T000000-abc12345/report.md",
  };
}

test("status and list formatting include stage, audit, and recovery facts", () => {
  const run = sampleRun();
  const status = formatRunStatus(run);
  assert.match(status, /\[complete\]/);
  assert.match(status, /stages: 2\/2/);
  assert.match(status, /recovery runs: 1/);
  assert.match(status, /goal goal-1/);
  assert.match(status, /audit approved/);
  const list = formatRunList([run]);
  assert.match(list, /1:done\/approved/);
  assert.match(list, /recoveries 1/);
});

test("report includes derivation, audit, discoveries, and recovery history", () => {
  const report = buildRunReport(sampleRun());
  assert.match(report, /# Dialectic Run Report: Test run/);
  assert.match(report, /Seed objective/);
  assert.match(report, /### Stage 1/);
  assert.match(report, /### Stage 2/);
  assert.match(report, /#### Derivation/);
  assert.match(report, /Because Y was unresolved\./);
  assert.match(report, /startup: recovered transition/);
  assert.match(report, /\/report\.md/);
});
