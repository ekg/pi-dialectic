import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { sleep } from "../src/fs-atomic.ts";
import { RunStore } from "../src/journal.ts";
import { lockPath, runDir, runEventsPath, runJsonPath, statePath } from "../src/paths.ts";
import type { DialecticRun } from "../src/types.ts";

function makeTempWorkspace(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dialectic-journal-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeRun(runId: string, overrides: Partial<DialecticRun> = {}): DialecticRun {
  return {
    version: 1,
    runId,
    title: `Run ${runId}`,
    createdAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-01T00:00:00.000Z",
    revision: 1,
    seedObjective: "seed objective",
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
    status: "starting",
    activeStage: 1,
    stages: [],
    recovery: { count: 0, notes: [] },
    ...overrides,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await sleep(5);
  }
}

test("RunStore exposes workspace-resolved root and runsDir", (t) => {
  const cwd = makeTempWorkspace(t);
  const store = new RunStore(cwd);
  assert.equal(store.root, path.resolve(cwd, ".pi", "dialectic"));
  assert.equal(store.runsDir, path.join(store.root, "runs"));
});

test("createRun layouts directories, writes run.json, logs run_created, and sets active run once", (t) => {
  const cwd = makeTempWorkspace(t);
  const store = new RunStore(cwd);
  const runA = makeRun("run-a", { title: "Original A" });

  const created = store.createRun(runA);
  assert.equal(created, runA);
  assert.ok(fs.statSync(runJsonPath(cwd, "run-a")).isFile());
  assert.ok(fs.statSync(path.join(runDir(cwd, "run-a"), "discoveries")).isDirectory());
  assert.equal(store.getActiveRunId(), "run-a");

  const events = store.readEvents("run-a");
  assert.equal(events.length, 1);
  assert.equal(events[0]!.type, "run_created");
  assert.equal(events[0]!.v, 1);
  assert.equal(events[0]!.runId, "run-a");
  assert.ok(!Number.isNaN(Date.parse(events[0]!.at)));

  assert.deepEqual(store.loadRun("run-a"), runA);

  assert.throws(() => store.createRun(makeRun("run-a", { title: "Duplicate A" })), /already exists/i);
  assert.equal(store.loadRun("run-a")!.title, "Original A");
  assert.equal(store.readEvents("run-a").length, 1);

  store.createRun(makeRun("run-b"));
  assert.equal(store.getActiveRunId(), "run-a");
});

test("loadRun, listRunIds, and listRuns skip corrupt and invalid entries", (t) => {
  const cwd = makeTempWorkspace(t);
  const store = new RunStore(cwd);
  store.createRun(makeRun("run-old", { createdAt: "2025-01-01T00:00:00.000Z" }));
  store.createRun(makeRun("run-new", { createdAt: "2025-06-01T00:00:00.000Z" }));

  fs.mkdirSync(path.join(store.runsDir, "invalid id!"), { recursive: true });
  fs.writeFileSync(path.join(store.runsDir, "not-a-dir.txt"), "x", "utf8");
  fs.mkdirSync(path.join(store.runsDir, "corrupt-run"), { recursive: true });
  fs.writeFileSync(path.join(store.runsDir, "corrupt-run", "run.json"), "{ broken", "utf8");
  fs.mkdirSync(path.join(store.runsDir, "garbage-run"), { recursive: true });
  fs.writeFileSync(path.join(store.runsDir, "garbage-run", "run.json"), JSON.stringify({ foo: 1 }), "utf8");

  assert.equal(store.loadRun("missing-run"), null);
  assert.equal(store.loadRun("../escape"), null);
  assert.equal(store.loadRun("corrupt-run"), null);
  assert.equal(store.loadRun("garbage-run"), null);

  assert.deepEqual(store.listRunIds(), ["corrupt-run", "garbage-run", "run-new", "run-old"]);
  assert.deepEqual(
    store.listRuns().map((run) => run.runId),
    ["run-new", "run-old"],
  );
});

test("saveRun writes the run exactly as given without mutating it", (t) => {
  const cwd = makeTempWorkspace(t);
  const store = new RunStore(cwd);
  const run = makeRun("manual-run", {
    revision: 7,
    updatedAt: "2024-05-05T05:05:05.000Z",
    status: "running",
  });
  const snapshot = structuredClone(run);

  const saved = store.saveRun(run);
  assert.equal(saved, run);
  assert.deepEqual(run, snapshot);
  assert.deepEqual(store.loadRun("manual-run"), snapshot);
  assert.ok(fs.statSync(runDir(cwd, "manual-run")).isDirectory());
});

test("updateRun bumps revision and updatedAt and returns the mutated draft", async (t) => {
  const cwd = makeTempWorkspace(t);
  const store = new RunStore(cwd);
  const original = makeRun("update-run", { revision: 3, updatedAt: "2020-01-01T00:00:00.000Z" });
  store.createRun(original);

  const updated = await store.updateRun("update-run", (draft) => {
    draft.title = "Changed title";
    draft.status = "running";
    draft.recovery.count += 1;
  });

  assert.equal(updated.revision, 4);
  assert.notEqual(updated.updatedAt, original.updatedAt);
  assert.ok(!Number.isNaN(Date.parse(updated.updatedAt)));
  assert.equal(updated.title, "Changed title");
  assert.equal(updated.status, "running");
  assert.equal(updated.recovery.count, 1);
  assert.deepEqual(store.loadRun("update-run"), updated);
  assert.equal(store.loadRun("update-run")!.revision, 4);
  assert.equal(fs.existsSync(lockPath(cwd, "update-run")), false);
});

test("updateRun throws for missing runs and releases the lock", async (t) => {
  const cwd = makeTempWorkspace(t);
  const store = new RunStore(cwd);

  await assert.rejects(store.updateRun("missing-run", () => {}), /not found/i);
  assert.equal(fs.existsSync(runJsonPath(cwd, "missing-run")), false);
  assert.equal(fs.existsSync(lockPath(cwd, "missing-run")), false);
});

test("updateRun releases the lock when the mutator throws", async (t) => {
  const cwd = makeTempWorkspace(t);
  const store = new RunStore(cwd);
  store.createRun(makeRun("throw-run"));

  await assert.rejects(
    store.updateRun("throw-run", () => {
      throw new Error("mutator boom");
    }),
    /mutator boom/,
  );
  assert.equal(store.loadRun("throw-run")!.revision, 1);
  assert.equal(fs.existsSync(lockPath(cwd, "throw-run")), false);

  const recovered = await store.updateRun("throw-run", (draft) => {
    draft.title = "after failure";
  });
  assert.equal(recovered.revision, 2);
});

test("updateRun serializes concurrent mutations under the per-run lock", async (t) => {
  const cwd = makeTempWorkspace(t);
  const store = new RunStore(cwd);
  store.createRun(makeRun("concurrent-run"));

  let active = 0;
  let maxActive = 0;
  const bump = () =>
    store.updateRun("concurrent-run", async (draft) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await sleep(20);
      draft.recovery.count += 1;
      active -= 1;
    });

  await Promise.all([bump(), bump(), bump()]);

  const final = store.loadRun("concurrent-run")!;
  assert.equal(maxActive, 1);
  assert.equal(final.recovery.count, 3);
  assert.equal(final.revision, 4);
  assert.equal(fs.existsSync(lockPath(cwd, "concurrent-run")), false);
});

test("activeRunId state persists atomically and tolerates malformed state", (t) => {
  const cwd = makeTempWorkspace(t);
  const store = new RunStore(cwd);

  assert.equal(store.getActiveRunId(), null);

  store.setActiveRunId("run-a");
  assert.equal(store.getActiveRunId(), "run-a");
  const state = JSON.parse(fs.readFileSync(statePath(cwd), "utf8"));
  assert.equal(state.version, 1);
  assert.equal(state.activeRunId, "run-a");
  assert.ok(!Number.isNaN(Date.parse(state.updatedAt)));

  store.setActiveRunId(null);
  assert.equal(store.getActiveRunId(), null);
  assert.equal(JSON.parse(fs.readFileSync(statePath(cwd), "utf8")).activeRunId, null);

  assert.throws(() => store.setActiveRunId("../bad"), /invalid dialectic run id/i);

  fs.writeFileSync(statePath(cwd), "{ malformed", "utf8");
  assert.equal(store.getActiveRunId(), null);
});

test("appendEvent writes JSONL with overridable timestamps and readEvents tolerates torn lines", (t) => {
  const cwd = makeTempWorkspace(t);
  const store = new RunStore(cwd);

  const first = store.appendEvent("event-run", { type: "run_created" });
  assert.equal(first.v, 1);
  assert.equal(first.runId, "event-run");
  assert.ok(!Number.isNaN(Date.parse(first.at)));

  const second = store.appendEvent("event-run", {
    type: "stage_spawned",
    at: "2020-01-02T03:04:05.000Z",
    stage: 2,
    goalId: "goal-1",
    message: "spawned",
    data: { attempts: 1 },
  });
  assert.equal(second.at, "2020-01-02T03:04:05.000Z");

  fs.appendFileSync(
    runEventsPath(cwd, "event-run"),
    [
      "",
      '{"v":1,"runId":"event-run","at":"2020-01-02T03:04:06.000Z","type":"complete-line"}',
      '{"v":1,"runId":"event-run"',
      "not json at all",
      "[1,2,3]",
      '{"v":1,"runId":"event-run","at":"2020-01-02T03:04:07.000Z"}',
      '{"v":1,"runId":"event-run","at":"2020-01-02T03:04:08.000Z","type":"windows-line"}\r',
      "",
    ].join("\n"),
    "utf8",
  );

  const events = store.readEvents("event-run");
  assert.deepEqual(
    events.map((event) => event.type),
    ["run_created", "stage_spawned", "complete-line", "windows-line"],
  );
  assert.equal(events[1]!.stage, 2);
  assert.equal(events[1]!.goalId, "goal-1");
  assert.deepEqual(events[1]!.data, { attempts: 1 });
  assert.equal(events[3]!.at, "2020-01-02T03:04:08.000Z");

  assert.deepEqual(store.readEvents("no-events-run"), []);
});

test("artifactPath rejects traversal and absolute paths", (t) => {
  const cwd = makeTempWorkspace(t);
  const store = new RunStore(cwd);
  store.createRun(makeRun("artifact-run"));

  const resolved = store.artifactPath("artifact-run", "discoveries/stage-1.md");
  assert.equal(resolved, path.join(runDir(cwd, "artifact-run"), "discoveries", "stage-1.md"));

  assert.throws(() => store.artifactPath("artifact-run", "../escape.md"), /escapes its root/i);
  assert.throws(() => store.artifactPath("artifact-run", "a/../../escape.md"), /escapes its root/i);
  assert.throws(() => store.artifactPath("artifact-run", "/tmp/absolute.md"), /must be relative/i);
  assert.throws(() => store.artifactPath("artifact-run", ""), /empty/i);
  assert.throws(() => store.artifactPath("artifact-run", "bad\0name.md"), /NUL/i);
});

test("writeArtifact and readArtifact create nested files and read them back", (t) => {
  const cwd = makeTempWorkspace(t);
  const store = new RunStore(cwd);
  store.createRun(makeRun("artifact-run"));

  const abs = store.writeArtifact("artifact-run", "nested/dir/note.md", "# Note\n");
  assert.equal(abs, path.join(runDir(cwd, "artifact-run"), "nested", "dir", "note.md"));
  assert.equal(fs.readFileSync(abs, "utf8"), "# Note\n");
  assert.equal(store.readArtifact("artifact-run", "nested/dir/note.md"), "# Note\n");
  assert.equal(store.readArtifact("artifact-run", "nested/dir/missing.md"), null);
});

test("artifactPath, writeArtifact, and readArtifact reject symlink targets and ancestors", (t) => {
  const cwd = makeTempWorkspace(t);
  const store = new RunStore(cwd);
  store.createRun(makeRun("link-run"));
  const base = runDir(cwd, "link-run");

  const outsideFile = path.join(cwd, "outside.txt");
  fs.writeFileSync(outsideFile, "outside original", "utf8");
  const targetLink = path.join(base, "target-link.txt");
  fs.symlinkSync(outsideFile, targetLink);

  assert.throws(() => store.artifactPath("link-run", "target-link.txt"), /symlink/i);
  assert.throws(() => store.writeArtifact("link-run", "target-link.txt", "overwrite"), /symlink/i);
  assert.throws(() => store.readArtifact("link-run", "target-link.txt"), /symlink/i);
  assert.equal(fs.readFileSync(outsideFile, "utf8"), "outside original");

  const outsideDir = path.join(cwd, "outside-dir");
  fs.mkdirSync(outsideDir);
  const dirLink = path.join(base, "dir-link");
  fs.symlinkSync(outsideDir, dirLink);

  assert.throws(() => store.artifactPath("link-run", "dir-link/secret.txt"), /symlink/i);
  assert.throws(() => store.writeArtifact("link-run", "dir-link/secret.txt", "secret"), /symlink/i);
  assert.equal(fs.existsSync(path.join(outsideDir, "secret.txt")), false);

  const linkedRunDir = path.join(store.runsDir, "linked-run");
  fs.symlinkSync(outsideDir, linkedRunDir);
  assert.throws(() => store.artifactPath("linked-run", "file.txt"), /symlink/i);
});

test("ensureDiscoveryTemplate writes the contract template once and is idempotent", (t) => {
  const cwd = makeTempWorkspace(t);
  const store = new RunStore(cwd);
  store.createRun(makeRun("template-run"));

  const abs = store.ensureDiscoveryTemplate("template-run", 1);
  assert.equal(abs, path.join(runDir(cwd, "template-run"), "discoveries", "stage-1.md"));
  const content = fs.readFileSync(abs, "utf8");
  assert.ok(content.startsWith("# Stage 1 Discoveries\n"));
  assert.match(content, /<!--[\s\S]*concrete notes[\s\S]*-->/);
  assert.ok(content.includes("## Findings"));
  assert.ok(content.includes("## Surprises"));
  assert.ok(content.includes("## Open questions"));
  assert.ok(!/^\s*[-*]\s+/m.test(content));
  assert.ok(content.includes("## Findings\n\n## Surprises"));
  assert.ok(content.includes("## Surprises\n\n## Open questions"));

  store.writeArtifact("template-run", "discoveries/stage-1.md", "# Custom notes\n");
  const again = store.ensureDiscoveryTemplate("template-run", 1);
  assert.equal(again, abs);
  assert.equal(fs.readFileSync(abs, "utf8"), "# Custom notes\n");

  assert.throws(() => store.ensureDiscoveryTemplate("template-run", 0), /invalid stage/i);
  const secondStage = store.ensureDiscoveryTemplate("template-run", 2);
  assert.equal(secondStage, path.join(runDir(cwd, "template-run"), "discoveries", "stage-2.md"));
  assert.ok(fs.statSync(secondStage).isFile());
});

test("writeReport writes report.md inside the run directory", (t) => {
  const cwd = makeTempWorkspace(t);
  const store = new RunStore(cwd);
  store.createRun(makeRun("report-run"));

  const abs = store.writeReport("report-run", "# Report\n");
  assert.equal(abs, path.join(runDir(cwd, "report-run"), "report.md"));
  assert.equal(store.readArtifact("report-run", "report.md"), "# Report\n");
});

test("withLock serializes holders, records pid and timestamp, and releases the lock", async (t) => {
  const cwd = makeTempWorkspace(t);
  const store = new RunStore(cwd);
  store.createRun(makeRun("lock-run"));
  const lockFile = lockPath(cwd, "lock-run");
  const log: string[] = [];

  const first = store.withLock("lock-run", async () => {
    const contents = fs.readFileSync(lockFile, "utf8");
    assert.ok(contents.includes(String(process.pid)));
    assert.match(contents, /\d{4}-\d{2}-\d{2}T/);
    log.push("first-start");
    await sleep(40);
    log.push("first-end");
    return "first";
  });
  await waitFor(() => fs.existsSync(lockFile));

  const second = store.withLock("lock-run", async () => {
    log.push("second-start");
    await sleep(5);
    log.push("second-end");
    return "second";
  });

  assert.equal(await first, "first");
  assert.equal(await second, "second");
  assert.deepEqual(log, ["first-start", "first-end", "second-start", "second-end"]);
  assert.equal(fs.existsSync(lockFile), false);
});

test("withLock releases on throw and times out while another holder runs", async (t) => {
  const cwd = makeTempWorkspace(t);
  const store = new RunStore(cwd);
  store.createRun(makeRun("lock-run"));
  const lockFile = lockPath(cwd, "lock-run");

  await assert.rejects(
    store.withLock("lock-run", async () => {
      throw new Error("inside lock");
    }),
    /inside lock/,
  );
  assert.equal(fs.existsSync(lockFile), false);

  const holder = store.withLock("lock-run", async () => {
    await sleep(200);
    return "held";
  });
  await waitFor(() => fs.existsSync(lockFile));

  await assert.rejects(
    store.withLock("lock-run", () => "never", { timeoutMs: 40 }),
    /Timed out waiting for dialectic lock/,
  );
  assert.equal(await holder, "held");
  assert.equal(fs.existsSync(lockFile), false);
});

test("withLock removes a stale lock and retries", async (t) => {
  const cwd = makeTempWorkspace(t);
  const store = new RunStore(cwd);
  store.createRun(makeRun("stale-run"));
  const lockFile = lockPath(cwd, "stale-run");
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, "999999\n2020-01-01T00:00:00.000Z\n", "utf8");
  const oldTime = Date.now() / 1000 - 120;
  fs.utimesSync(lockFile, oldTime, oldTime);

  const result = await store.withLock("stale-run", () => "recovered", { staleMs: 1000, timeoutMs: 500 });
  assert.equal(result, "recovered");
  assert.equal(fs.existsSync(lockFile), false);
});
