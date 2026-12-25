import test from "node:test";
import assert from "node:assert/strict";
import {
  buildDiscoveryProtocol,
  buildGoalObjective,
  buildStageMarker,
  normalizeObjectiveForCompare,
  parseStageMarker,
  stripDialecticMarkers,
  titleFromObjective,
} from "../src/objective.ts";

test("stage markers round-trip and enforce safe ids", () => {
  const marker = buildStageMarker("d-20260101T010203-deadbeef", 2);
  assert.equal(marker, "<!-- pi-dialectic run=d-20260101T010203-deadbeef stage=2 -->");
  assert.deepEqual(parseStageMarker(`intro\n${marker}\nbody`), {
    runId: "d-20260101T010203-deadbeef",
    stage: 2,
  });
  assert.equal(parseStageMarker("no marker"), null);
  assert.throws(() => buildStageMarker("../bad", 1));
  assert.throws(() => buildStageMarker("ok", 0));
  assert.equal(parseStageMarker("<!-- pi-dialectic run=../bad stage=1 -->"), null);
});

test("goal objective places marker first and appends protocol without pi-goal control lines", () => {
  const objective = buildGoalObjective({
    runId: "d-run-1",
    stage: 1,
    baseObjective: "Investigate the build cache anomaly.",
    discoveryProtocol: true,
  });
  assert.ok(objective.startsWith("<!-- pi-dialectic run=d-run-1 stage=1 -->\n\n"));
  assert.match(objective, /Investigate the build cache anomaly\./);
  assert.match(objective, /\.pi\/dialectic\/runs\/d-run-1\/discoveries\/stage-1\.md/);
  assert.doesNotMatch(objective, /Verification contract:/);
  assert.doesNotMatch(objective, /Verify command:/);
  const stripped = stripDialecticMarkers(objective);
  assert.doesNotMatch(stripped, /<!-- pi-dialectic/);
  assert.deepEqual(parseStageMarker(objective), { runId: "d-run-1", stage: 1 });
});

test("discovery protocol can be disabled", () => {
  const objective = buildGoalObjective({
    runId: "d-run-2",
    stage: 3,
    baseObjective: "Third stage.",
    discoveryProtocol: false,
  });
  assert.equal(objective, "<!-- pi-dialectic run=d-run-2 stage=3 -->\n\nThird stage.");
  assert.equal(buildDiscoveryProtocol({ runId: "d-run-2", stage: 3, discoveryProtocol: false }), "");
});

test("titles and normalized comparison ignore markers and whitespace", () => {
  assert.equal(titleFromObjective("<!-- pi-dialectic run=x stage=1 -->\n\n  First line  \nSecond"), "First line");
  const long = "x".repeat(100);
  assert.equal(titleFromObjective(long, 20).length, 20);
  assert.ok(titleFromObjective(long, 20).endsWith("…"));
  assert.equal(
    normalizeObjectiveForCompare("<!-- pi-dialectic run=x stage=1 -->\n\nA  Goal\nHere"),
    "a goal here",
  );
});
