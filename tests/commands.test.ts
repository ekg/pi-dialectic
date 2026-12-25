import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  describeDialectician,
  mergeDialecticianOverride,
  parseModelCommand,
  parseModelSpec,
  parseStartArgs,
} from "../src/index.ts";
import { loadDialecticSettings, loadGoalAuditorConfig, saveDialecticianConfig, saveGoalAuditorConfig, settingsPaths } from "../src/config.ts";
import { RunStore } from "../src/journal.ts";
import { DialecticOrchestrator } from "../src/orchestrator.ts";
import { FakeGoalBridge } from "./fake-bridge.ts";

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dialectic-commands-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("parseModelSpec parses provider/model, bare model, thinking suffix, and slashed model ids", () => {
  assert.deepEqual(parseModelSpec("lunaroute/deepseek-4.1-flash-1214:high"), {
    provider: "lunaroute",
    model: "deepseek-4.1-flash-1214",
    thinkingLevel: "high",
  });
  assert.deepEqual(parseModelSpec("glm-5.3"), { model: "glm-5.3" });
  assert.deepEqual(parseModelSpec("glm-5.3:low"), { model: "glm-5.3", thinkingLevel: "low" });
  assert.deepEqual(parseModelSpec("openrouter/anthropic/claude-sonnet:max"), {
    provider: "openrouter",
    model: "anthropic/claude-sonnet",
    thinkingLevel: "max",
  });
  assert.deepEqual(parseModelSpec("model:not-a-level"), { model: "model:not-a-level" });
});

test("parseStartArgs accepts model flags in any order and preserves explicit thinking precedence", () => {
  const parsed = parseStartArgs(
    "--stages 3 --thinking low --model lunaroute/glm-5.3:high Investigate the cache bug",
  );
  assert.ok(!("error" in parsed));
  assert.equal(parsed.objective, "Investigate the cache bug");
  assert.equal(parsed.maxStages, 3);
  assert.deepEqual(parsed.dialectician, {
    provider: "lunaroute",
    model: "glm-5.3",
    thinkingLevel: "low",
  });

  const bare = parseStartArgs("--model glm-5.3:high Fix flaky tests");
  assert.ok(!("error" in bare));
  assert.deepEqual(bare.dialectician, { model: "glm-5.3", thinkingLevel: "high" });

  const providerFlag = parseStartArgs("--provider lunaroute --model deepseek-4.1-flash-1214 Do work");
  assert.ok(!("error" in providerFlag));
  assert.deepEqual(providerFlag.dialectician, {
    provider: "lunaroute",
    model: "deepseek-4.1-flash-1214",
  });

  const roles = parseStartArgs("--worker lunaroute/deepseek-4.1-flash-1214:high --auditor lunaroute/glm-5.3:low --model lunaroute/glm-5.3:max Do work");
  assert.ok(!("error" in roles));
  assert.deepEqual(roles.worker, { provider: "lunaroute", model: "deepseek-4.1-flash-1214", thinkingLevel: "high" });
  assert.deepEqual(roles.auditor, { provider: "lunaroute", model: "glm-5.3", thinkingLevel: "low" });
  assert.deepEqual(roles.dialectician, { provider: "lunaroute", model: "glm-5.3", thinkingLevel: "max" });
  assert.equal(roles.objective, "Do work");

  assert.ok("error" in parseStartArgs("--stages 2"));
  assert.ok("error" in parseStartArgs("--unknown x objective"));
  assert.ok("error" in parseStartArgs("--thinking turbo objective"));
  assert.ok("error" in parseStartArgs("--stages 11 objective"));
});

test("parseModelCommand parses session/project/global, reset, show, and thinking overrides", () => {
  assert.deepEqual(parseModelCommand(""), { target: "session", reset: false, show: true });
  assert.deepEqual(parseModelCommand("lunaroute/glm-5.3:high"), {
    target: "session",
    reset: false,
    show: false,
    dialectician: { provider: "lunaroute", model: "glm-5.3", thinkingLevel: "high" },
  });
  assert.deepEqual(parseModelCommand("--project --thinking low lunaroute/deepseek-4.1-flash-1214"), {
    target: "project",
    reset: false,
    show: false,
    dialectician: { provider: "lunaroute", model: "deepseek-4.1-flash-1214", thinkingLevel: "low" },
  });
  assert.deepEqual(parseModelCommand("--global lunaroute glm-5.3"), {
    target: "global",
    reset: false,
    show: false,
    dialectician: { provider: "lunaroute", model: "glm-5.3" },
  });
  assert.deepEqual(parseModelCommand("--reset"), { target: "session", reset: true, show: false });
  assert.ok("error" in parseModelCommand("--thinking nope glm-5.3"));
  assert.ok("error" in parseModelCommand("--reset lunaroute/glm-5.3"));
});

test("mergeDialecticianOverride replaces provider on bare model and describeDialectician is readable", () => {
  assert.deepEqual(
    mergeDialecticianOverride(
      { provider: "old", model: "old-model", thinkingLevel: "low" },
      { model: "new-model", thinkingLevel: "high" },
    ),
    { model: "new-model", thinkingLevel: "high" },
  );
  assert.deepEqual(
    mergeDialecticianOverride({ provider: "p", model: "m" }, { thinkingLevel: "max" }),
    { provider: "p", model: "m", thinkingLevel: "max" },
  );
  assert.equal(describeDialectician({ provider: "lunaroute", model: "glm-5.3", thinkingLevel: "high" }), "lunaroute/glm-5.3 (thinking high)");
  assert.equal(describeDialectician({}), "active session model");
});

test("saveDialecticianConfig merges leaves, clears provider on bare model, preserves other settings, and can clear", (t) => {
  const cwd = tempDir(t);
  const agentDir = path.join(cwd, "agent");
  const opts = { env: {}, homeDir: cwd, agentDir };
  const projectFile = settingsPaths(cwd, opts).project;
  fs.mkdirSync(path.dirname(projectFile), { recursive: true });
  fs.writeFileSync(projectFile, JSON.stringify({ maxStages: 4, dialectician: { provider: "old", model: "old-model", thinkingLevel: "low" } }));

  let saved = saveDialecticianConfig(cwd, "project", { thinkingLevel: "high" }, opts);
  assert.equal(saved.file, projectFile);
  assert.deepEqual(loadDialecticSettings(cwd, opts).settings.dialectician, {
    provider: "old",
    model: "old-model",
    thinkingLevel: "high",
  });
  assert.equal(loadDialecticSettings(cwd, opts).settings.maxStages, 4);

  saved = saveDialecticianConfig(cwd, "project", { model: "new-model" }, opts);
  assert.deepEqual(loadDialecticSettings(cwd, opts).settings.dialectician, {
    model: "new-model",
    thinkingLevel: "high",
  });
  assert.equal(saved.dialectician?.provider, undefined);

  const globalSaved = saveDialecticianConfig(cwd, "global", { provider: "lunaroute", model: "glm-5.3" }, opts);
  assert.equal(globalSaved.file, settingsPaths(cwd, opts).global);
  // Project leaves still override global leaves (project model/thinking win).
  assert.deepEqual(loadDialecticSettings(cwd, opts).settings.dialectician, {
    provider: "lunaroute",
    model: "new-model",
    thinkingLevel: "high",
  });

  saveDialecticianConfig(cwd, "global", null, opts);
  assert.deepEqual(loadDialecticSettings(cwd, opts).settings.dialectician, {
    model: "new-model",
    thinkingLevel: "high",
  });
  saveDialecticianConfig(cwd, "project", null, opts);
  assert.deepEqual(loadDialecticSettings(cwd, opts).settings.dialectician, {});
  assert.equal(loadDialecticSettings(cwd, opts).settings.maxStages, 4);
});

test("orchestrator start snapshots per-run dialectician override over settings", async (t) => {
  const cwd = tempDir(t);
  const store = new RunStore(cwd);
  const bridge = new FakeGoalBridge(cwd);
  const settings = {
    maxStages: 2,
    requireAudit: true,
    discoveryProtocol: true,
    allowDeterministicFallback: true,
    maxDerivationAttempts: 2,
    transitionDelayMs: 0,
    dialectician: { provider: "file-provider", model: "file-model", thinkingLevel: "low" as const },
  };
  const orchestrator = new DialecticOrchestrator({
    cwd,
    store,
    bridge,
    initialSettings: settings,
    sleep: async () => {},
    notify: () => {},
  });
  t.after(() => {
    orchestrator.dispose();
    bridge.dispose();
  });
  const run = await orchestrator.start({
    seedObjective: "Choose the dialectician model.",
    dialectician: { provider: "override-provider", model: "override-model", thinkingLevel: "high" },
  });
  assert.deepEqual(run.settings.dialectician, {
    provider: "override-provider",
    model: "override-model",
    thinkingLevel: "high",
  });

  // A second run with a bare model override clears the file provider, while preserving thinking from override.
  await orchestrator.stop(run.runId, "test");
  const run2 = await orchestrator.start({
    seedObjective: "Bare model override.",
    dialectician: { model: "bare-model" },
  });
  assert.deepEqual(run2.settings.dialectician, {
    model: "bare-model",
    thinkingLevel: "low",
  });
});

test("saveGoalAuditorConfig merges pi-goal-x auditor keys, preserves other settings, and can clear", (t) => {
  const cwd = tempDir(t);
  const opts = { env: {}, homeDir: cwd, agentDir: path.join(cwd, "agent") };
  const files = {
    project: path.join(cwd, ".pi", "pi-goal-x-settings.json"),
    global: path.join(opts.agentDir, "pi-goal-x-settings.json"),
  };
  fs.mkdirSync(path.dirname(files.project), { recursive: true });
  fs.writeFileSync(files.project, JSON.stringify({ maxAutonomousRuns: 7, dashboard: { mode: "line" } }));

  let saved = saveGoalAuditorConfig(cwd, "project", { provider: "lunaroute", model: "deepseek-4.1-flash-1214", thinkingLevel: "medium" }, opts);
  assert.equal(saved.file, files.project);
  assert.deepEqual(loadGoalAuditorConfig(cwd, opts).config, {
    provider: "lunaroute",
    model: "deepseek-4.1-flash-1214",
    thinkingLevel: "medium",
  });
  const projectJson = JSON.parse(fs.readFileSync(files.project, "utf8"));
  assert.equal(projectJson.maxAutonomousRuns, 7);
  assert.deepEqual(projectJson.dashboard, { mode: "line" });

  saveGoalAuditorConfig(cwd, "project", { thinkingLevel: "high" }, opts);
  assert.deepEqual(loadGoalAuditorConfig(cwd, opts).config, {
    provider: "lunaroute",
    model: "deepseek-4.1-flash-1214",
    thinkingLevel: "high",
  });

  saveGoalAuditorConfig(cwd, "project", { model: "glm-5.3" }, opts);
  assert.deepEqual(loadGoalAuditorConfig(cwd, opts).config, {
    model: "glm-5.3",
    thinkingLevel: "high",
  });

  saveGoalAuditorConfig(cwd, "global", { provider: "lunaroute", model: "glm-5.3" }, opts);
  assert.equal(loadGoalAuditorConfig(cwd, opts).global.model, "glm-5.3");
  assert.equal(loadGoalAuditorConfig(cwd, opts).config.model, "glm-5.3");

  saveGoalAuditorConfig(cwd, "project", null, opts);
  assert.deepEqual(loadGoalAuditorConfig(cwd, opts).config, { provider: "lunaroute", model: "glm-5.3" });
  assert.equal(JSON.parse(fs.readFileSync(files.project, "utf8")).maxAutonomousRuns, 7);
  saveGoalAuditorConfig(cwd, "global", null, opts);
  assert.deepEqual(loadGoalAuditorConfig(cwd, opts).config, {});
});
