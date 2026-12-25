#!/usr/bin/env node
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const options = {
    crashPoint: process.env.PI_DIALECTIC_DEMO_CRASH_POINT || "after-spawn",
    timeoutMs: Number(process.env.PI_DIALECTIC_DEMO_TIMEOUT_MS || String(15 * 60 * 1000)),
    model: process.env.PI_DIALECTIC_DEMO_MODEL || "lunaroute/glm-5.3",
    auditorModel: process.env.PI_DIALECTIC_DEMO_AUDITOR_MODEL || "lunaroute/deepseek-4.1-flash-1214",
    dialecticianModel: process.env.PI_DIALECTIC_DEMO_DIALECTICIAN_MODEL || "lunaroute/deepseek-4.1-flash-1214",
    seed: process.env.PI_DIALECTIC_DEMO_SEED || "",
    keepWorkdir: false,
    evidenceName: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--crash-point") options.crashPoint = argv[++i];
    else if (arg === "--timeout-ms") options.timeoutMs = Number(argv[++i]);
    else if (arg === "--model") options.model = argv[++i];
    else if (arg === "--auditor-model") options.auditorModel = argv[++i];
    else if (arg === "--dialectician-model") options.dialecticianModel = argv[++i];
    else if (arg === "--seed") options.seed = argv[++i];
    else if (arg === "--evidence-name") options.evidenceName = argv[++i];
    else if (arg === "--keep-workdir") options.keepWorkdir = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/e2e-demo.mjs [--crash-point after-derived|after-spawn|after-stage-complete] [--timeout-ms N] [--model provider/id] [--auditor-model provider/id] [--dialectician-model provider/id] [--seed text] [--keep-workdir]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!["after-derived", "after-spawn", "after-stage-complete"].includes(options.crashPoint)) {
    throw new Error(`Invalid crash point: ${options.crashPoint}`);
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
const stamp = new Date().toISOString().replace(/[-:.]/g, "").slice(0, 15);
const workdir = process.env.PI_DIALECTIC_DEMO_WORKDIR || fs.mkdtempSync(path.join(os.tmpdir(), "pi-dialectic-demo-"));
const evidenceDir = path.join(repoRoot, "evidence", options.evidenceName || `acceptance-${stamp}`);
const sessionDir = path.join(workdir, ".pi", "sessions");
const sessionId = `dialectic-demo-${stamp}`;
const harnessLogLines = [];
const log = (message) => {
  const line = `[${new Date().toISOString()}] ${message}`;
  harnessLogLines.push(line);
  console.log(line);
};

const seedObjective =
  options.seed ||
  "Read input.txt. Compute the greatest common divisor and least common multiple of the first two numbers (84 and 36), then compute the sum of all four numbers. Write the results with the arithmetic shown into answer1.txt, read answer1.txt back to verify it, and then request completion of this goal.";

fs.mkdirSync(workdir, { recursive: true });
fs.mkdirSync(path.join(workdir, ".pi"), { recursive: true });
fs.mkdirSync(sessionDir, { recursive: true });
fs.mkdirSync(evidenceDir, { recursive: true });

fs.writeFileSync(path.join(workdir, "README.md"), `# pi-dialectic acceptance demo workspace\n\nWorkdir: ${workdir}\nCreated: ${new Date().toISOString()}\n`);
fs.writeFileSync(path.join(workdir, "input.txt"), "84 36 17 29\n");

const piGoalSettings = {
  provider: options.auditorModel.split("/")[0],
  model: options.auditorModel.split("/").slice(1).join("/"),
  thinkingLevel: "medium",
};
const dialecticSettings = {
  maxStages: 2,
  requireAudit: true,
  discoveryProtocol: true,
  allowDeterministicFallback: true,
  maxDerivationAttempts: 2,
  transitionDelayMs: 75,
  dialectician: {
    provider: options.dialecticianModel.split("/")[0],
    model: options.dialecticianModel.split("/").slice(1).join("/"),
    thinkingLevel: "high",
  },
};
fs.writeFileSync(path.join(workdir, ".pi", "pi-goal-x-settings.json"), `${JSON.stringify(piGoalSettings, null, 2)}\n`);
fs.writeFileSync(path.join(workdir, ".pi", "pi-dialectic-settings.json"), `${JSON.stringify(dialecticSettings, null, 2)}\n`);

function createRpcProcess(label, extraEnv = {}) {
  const eventLog = [];
  const args = [
    "--mode",
    "rpc",
    "--approve",
    "--session-dir",
    sessionDir,
    "--session-id",
    sessionId,
    "--model",
    options.model,
    "--thinking",
    "medium",
    "--no-skills",
    "--no-prompt-templates",
    "--no-mcp",
    "--extension",
    path.join(repoRoot, "src", "index.ts"),
  ];
  const child = spawn("pi", args, {
    cwd: workdir,
    env: { ...process.env, ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let nextId = 1;
  const pending = new Map();
  const exitPromise = new Promise((resolve) => {
    child.on("exit", (code, signal) => resolve({ code, signal }));
  });
  let buffer = "";
  let resolveExit;
  exitPromise.then((result) => resolveExit?.(result));
  const pushEvent = (entry) => {
    eventLog.push(entry);
    if (eventLog.length > 5000) eventLog.splice(0, eventLog.length - 5000);
  };
  const handleRecord = (record) => {
    if (record.type === "response") {
      const waiting = pending.get(record.id);
      if (waiting) {
        pending.delete(record.id);
        waiting.resolve(record);
      }
      pushEvent({ at: new Date().toISOString(), type: "response", command: record.command, success: record.success, data: record.id ? summarizeResponse(record) : undefined });
      return;
    }
    if (record.type === "extension_ui_request") {
      pushEvent({ at: new Date().toISOString(), type: "extension_ui_request", method: record.method, message: record.message, title: record.title, notifyType: record.notifyType });
      if (["select", "confirm", "input", "editor"].includes(record.method)) {
        // No dialog is expected in the autonomous demo. Cancel instead of hanging.
        child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: record.id, cancelled: true })}\n`);
      }
      return;
    }
    const summary = { at: new Date().toISOString(), type: record.type };
    if (record.type === "tool_execution_start") summary.tool = record.toolName;
    if (record.type === "tool_execution_end") summary.tool = record.toolName;
    if (record.type === "message_end") {
      const message = record.message;
      if (message?.role === "assistant") {
        summary.role = "assistant";
        summary.text = (message.content ?? [])
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n")
          .slice(0, 800);
      } else if (message?.role === "user") {
        summary.role = "user";
        summary.text = String(message.content ?? "").slice(0, 400);
      } else {
        summary.role = message?.role;
      }
    }
    if (record.type === "agent_start" || record.type === "agent_end" || record.type === "agent_settled") {
      pushEvent(summary);
      return;
    }
    if (record.type === "extension_ui_request" || record.type === "tool_execution_start" || record.type === "tool_execution_end" || record.type === "message_end" || record.type === "session_start" || record.type === "session_shutdown" || record.type === "turn_end") {
      pushEvent(summary);
    }
  };
  const summarizeResponse = (record) => {
    if (record.command === "get_commands") {
      return { count: record.data?.commands?.length, hasDialectic: record.data?.commands?.some((c) => c.name === "dialectic") };
    }
    if (record.command === "get_state") {
      return { sessionId: record.data?.sessionId, sessionFile: record.data?.sessionFile, isStreaming: record.data?.isStreaming };
    }
    return record.data;
  };
  const onStdout = (chunk) => {
    buffer += chunk;
    while (true) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      let line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        log(`[${label}] non-JSON stdout line: ${line.slice(0, 200)}`);
        continue;
      }
      handleRecord(record);
    }
  };
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", onStdout);
  let stderrBuffer = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderrBuffer += chunk;
    if (stderrBuffer.length > 20000) stderrBuffer = stderrBuffer.slice(-20000);
  });
  child.on("exit", (code, signal) => {
    log(`[${label}] pi exited code=${code} signal=${signal}`);
    for (const [, waiting] of pending) waiting.reject(new Error(`pi exited before response (code=${code}, signal=${signal})`));
    pending.clear();
  });

  const send = (command, timeoutMs = 30000) => {
    const id = command.id ?? `${label}-${nextId++}`;
    const record = { ...command, id };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC command ${command.type} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      child.stdin.write(`${JSON.stringify(record)}\n`);
    });
  };

  return {
    child,
    send,
    exitPromise,
    eventLog,
    stderrTail: () => stderrBuffer,
    async waitForReady() {
      const deadline = Date.now() + 60000;
      let lastError;
      while (Date.now() < deadline) {
        try {
          const response = await send({ type: "get_commands" }, 10000);
          if (response.success && response.data?.commands?.some((c) => c.name === "dialectic")) {
            const state = await send({ type: "get_state" }, 10000);
            pushEvent({ at: new Date().toISOString(), type: "ready", sessionId: state.data?.sessionId, sessionFile: state.data?.sessionFile });
            return state.data;
          }
          lastError = new Error("dialectic command not registered yet");
        } catch (error) {
          lastError = error;
        }
        await sleep(500);
      }
      throw new Error(`Pi did not become ready: ${lastError?.message ?? "unknown"}`);
    },
    async stopGracefully() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        child.stdin.end();
      } catch {
        /* ignore */
      }
      const result = await Promise.race([exitPromise, sleep(10000).then(() => null)]);
      if (result) return;
      child.kill("SIGTERM");
      const second = await Promise.race([exitPromise, sleep(5000).then(() => null)]);
      if (!second) child.kill("SIGKILL");
    },
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function listRuns() {
  const runsRoot = path.join(workdir, ".pi", "dialectic", "runs");
  if (!fs.existsSync(runsRoot)) return [];
  return fs
    .readdirSync(runsRoot)
    .map((name) => readJson(path.join(runsRoot, name, "run.json")))
    .filter(Boolean);
}

function latestRun() {
  const runs = listRuns();
  runs.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return runs[0] ?? null;
}

function describeRun(run) {
  if (!run) return "no run";
  return `${run.runId} status=${run.status} activeStage=${run.activeStage} stages=${run.stages
    .map((stage) => `${stage.index}:${stage.phase}${stage.goalId ? `(${stage.goalId})` : ""}${stage.audit ? `/${stage.audit.verdict}` : ""}`)
    .join(",")} recovery=${run.recovery.count}`;
}

function monitorRunChanges(label, onTerminal) {
  let last = "";
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped) return;
    const run = latestRun();
    const description = describeRun(run);
    if (description !== last) {
      last = description;
      log(`[${label}] ${description}`);
    }
    if (run && onTerminal && onTerminal(run)) {
      stopped = true;
      clearInterval(timer);
    }
  }, 1500);
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

function copyDir(src, dest) {
  if (!fs.existsSync(src)) return;
  fs.cpSync(src, dest, { recursive: true });
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

async function main() {
  log(`Workspace: ${workdir}`);
  log(`Evidence: ${evidenceDir}`);
  log(`Crash point: ${options.crashPoint}`);
  log(`Model: ${options.model}; auditor: ${options.auditorModel}; dialectician: ${options.dialecticianModel}`);

  let overallDeadline = Date.now() + options.timeoutMs;
  const proc1 = createRpcProcess("run1", { PI_DIALECTIC_TEST_CRASH_AFTER: options.crashPoint });
  const stopMonitor1 = monitorRunChanges("run1");
  const state1 = await proc1.waitForReady();
  log(`[run1] ready sessionId=${state1?.sessionId} sessionFile=${state1?.sessionFile}`);
  const promptResponse = await proc1.send({ type: "prompt", message: `/dialectic --stages 2 ${seedObjective}` }, 30000);
  log(`[run1] prompt response success=${promptResponse.success} disposition=${promptResponse.data?.disposition}`);
  if (!promptResponse.success || promptResponse.data?.disposition !== "handled") {
    throw new Error(`Dialectic command was not handled: ${JSON.stringify(promptResponse)}`);
  }

  const exit1 = await Promise.race([
    proc1.exitPromise,
    sleep(Math.max(1000, overallDeadline - Date.now())).then(() => {
      throw new Error("Timed out waiting for process 1 to reach the crash point");
    }),
  ]);
  stopMonitor1();
  if (exit1.signal !== "SIGKILL" && exit1.code !== 137) {
    throw new Error(
      `Process 1 exited without the expected crash hook (code=${exit1.code}, signal=${exit1.signal}). stderr tail:\n${proc1.stderrTail().slice(-4000)}`,
    );
  }
  const interruptedRun = latestRun();
  if (!interruptedRun) throw new Error("No run.json found after crash");
  const runId = interruptedRun.runId;
  log(`[run1] crashed at crash point; persisted state: ${describeRun(interruptedRun)}`);

  // Snapshot the interrupted state into evidence before resuming.
  const preRestartDir = path.join(evidenceDir, "interrupted-state");
  copyDir(path.join(workdir, ".pi", "dialectic", "runs", runId), path.join(preRestartDir, "run"));
  copyDir(path.join(workdir, ".pi", "goals"), path.join(preRestartDir, "goals"));
  copyDir(path.join(workdir, ".pi", "sessions"), path.join(preRestartDir, "sessions"));
  writeJson(path.join(preRestartDir, "run1-events.json"), proc1.eventLog);

  // Restart with no new prompt. Recovery happens from session_start.
  const proc2 = createRpcProcess("run2");
  const stopMonitor2 = monitorRunChanges("run2");
  const state2 = await proc2.waitForReady();
  log(`[run2] ready sessionId=${state2?.sessionId} sessionFile=${state2?.sessionFile}`);

  let terminalRun = null;
  const deadline = overallDeadline;
  while (Date.now() < deadline) {
    if (proc2.child.exitCode !== null || proc2.child.signalCode !== null) {
      const run = latestRun();
      throw new Error(`Process 2 exited unexpectedly before completion. State: ${describeRun(run)}. stderr tail:\n${proc2.stderrTail().slice(-4000)}`);
    }
    const run = latestRun();
    if (run && run.runId === runId && ["complete", "failed", "halted"].includes(run.status)) {
      terminalRun = run;
      break;
    }
    await sleep(1500);
  }
  stopMonitor2();
  if (!terminalRun) {
    const run = latestRun();
    await proc2.stopGracefully();
    throw new Error(`Timed out waiting for run completion. State: ${describeRun(run)}`);
  }
  log(`[run2] terminal state reached: ${describeRun(terminalRun)}`);
  if (terminalRun.status !== "complete") {
    await proc2.stopGracefully();
    throw new Error(`Run ended in ${terminalRun.status}: ${terminalRun.haltReason}`);
  }

  await proc2.stopGracefully();
  await sleep(300);

  // ---------------------------------------------------------------------------
  // Verify the acceptance criterion from durable artifacts.
  // ---------------------------------------------------------------------------
  const ledgerPath = path.join(workdir, ".pi", "goals", "goal_events.jsonl");
  const ledger = fs
    .readFileSync(ledgerPath, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const finalRun = readJson(path.join(workdir, ".pi", "dialectic", "runs", runId, "run.json"));
  const goalFiles = [];
  const goalsDir = path.join(workdir, ".pi", "goals");
  for (const [dir, archived] of [
    [goalsDir, false],
    [path.join(goalsDir, "archived"), true],
  ]) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".md")) continue;
      const text = fs.readFileSync(path.join(dir, name), "utf8");
      let meta = null;
      try {
        const end = text.indexOf("\n\n# Goal Prompt");
        meta = JSON.parse(text.slice(0, end > 0 ? end : undefined));
      } catch {
        /* ignore */
      }
      goalFiles.push({ name, archived, text, meta, path: path.join(dir, name) });
    }
  }

  function eventsFor(goalId) {
    return ledger.filter((event) => event.goalId === goalId);
  }
  function auditSummary(goalId) {
    const events = eventsFor(goalId);
    let lastCompletionRequestIndex = -1;
    for (let i = 0; i < events.length; i++) if (events[i].type === "completion_requested") lastCompletionRequestIndex = i;
    const after = lastCompletionRequestIndex >= 0 ? events.slice(lastCompletionRequestIndex + 1) : events;
    const auditStarted = after.filter((e) => e.type === "audit_started" && e.provider !== "module");
    const auditResults = after.filter((e) => e.type === "audit_result");
    const lastAuditResult = auditResults[auditResults.length - 1] ?? null;
    const auditSkipped = after.filter((e) => e.type === "audit_skipped");
    const completed = events.filter((e) => e.type === "goal_completed");
    return {
      auditStarted,
      lastAuditResult,
      auditSkipped,
      completed,
      approved:
        !!lastAuditResult &&
        lastAuditResult.verdict === "approved" &&
        auditSkipped.length === 0 &&
        auditStarted.length > 0,
      independentAuditStarted: auditStarted.some((e) => e.provider && e.provider !== "module"),
    };
  }

  const markers = finalRun.stages.map((stage) => ({ stage: stage.index, marker: stage.marker, goalId: stage.goalId }));
  const createdEvents = ledger.filter((event) => event.type === "goal_created");
  const createdByStage = {};
  for (const { stage, marker } of markers) {
    createdByStage[stage] = createdEvents.filter((event) => typeof event.objective === "string" && event.objective.includes(marker));
  }
  const goalFilesByStage = {};
  for (const { stage, marker } of markers) {
    goalFilesByStage[stage] = goalFiles.filter((file) => file.text.includes(marker));
  }
  const stageAudits = {};
  for (const stage of finalRun.stages) stageAudits[stage.index] = auditSummary(stage.goalId);

  const stage1 = finalRun.stages[0];
  const stage2 = finalRun.stages[1];
  const stopWords = new Set(
    "the a an and or of to in on for with from that this is are was were be been by as at into over under after before while which what when where who it its their our your they them we you i not no do does did can could should would may might must will just also then than so if but about more most some any all each every".split(
      " ",
    ),
  );
  function tokens(text) {
    return new Set(
      String(text ?? "")
        .toLowerCase()
        .match(/[a-z0-9]{4,}/g)
        ?.filter((token) => !stopWords.has(token)) ?? [],
    );
  }
  const sourceTokens = tokens(
    [
      stage1?.discoveries?.findings?.join(" "),
      stage1?.discoveries?.surprises?.join(" "),
      stage1?.discoveries?.openQuestions?.join(" "),
      stage1?.discoveries?.rawDiscoveryNote,
    ].join(" "),
  );
  const derivedText = [
    stage2?.baseObjective,
    stage2?.derivation?.thesis,
    stage2?.derivation?.synthesis,
    stage2?.derivation?.rationale,
    stage2?.derivation?.discoveries?.join(" "),
    stage2?.derivation?.tensions?.join(" "),
  ].join(" ");
  const derivedTokens = tokens(derivedText);
  const sharedTokens = [...sourceTokens].filter((token) => derivedTokens.has(token));

  const checks = {
    run_complete: finalRun?.status === "complete",
    two_stages: finalRun?.stages?.length === 2,
    distinct_bound_goals:
      !!stage1?.goalId && !!stage2?.goalId && stage1.goalId !== stage2.goalId,
    exactly_one_goal_created_per_stage:
      createdByStage[1]?.length === 1 && createdByStage[2]?.length === 1,
    exactly_one_goal_file_per_stage:
      goalFilesByStage[1]?.length === 1 && goalFilesByStage[2]?.length === 1,
    stage1_independently_audited_approved:
      stageAudits[1]?.approved === true && stageAudits[1]?.independentAuditStarted === true,
    stage2_independently_audited_approved:
      stageAudits[2]?.approved === true && stageAudits[2]?.independentAuditStarted === true,
    stage2_model_derived: stage2?.derivation?.method === "model",
    both_goal_completed:
      (stageAudits[1]?.completed?.length ?? 0) >= 1 && (stageAudits[2]?.completed?.length ?? 0) >= 1,
    stage1_discovery_file_captured:
      stage1?.discoveries?.fromDiscoveryFile === true && (stage1?.discoveries?.findings?.length ?? 0) > 0,
    stage2_objective_derived_from_stage1_discoveries: sharedTokens.length > 0,
    stage2_objective_differs_from_stage1:
      !!stage2?.baseObjective && stage2.baseObjective.trim() !== stage1?.baseObjective?.trim(),
    recovery_recorded:
      (finalRun?.recovery?.count ?? 0) >= 1 &&
      (finalRun?.recovery?.notes?.length ?? 0) >= 1 &&
      ((options.crashPoint !== "after-spawn") ||
        finalRun.recovery.notes.some((note) => /adopted existing.*goal|adopted.*stage 2/i.test(note))),
    interrupted_before_resume:
      ["spawn_requested", "derived", "completed", "transitioning"].includes(interruptedRun.stages[interruptedRun.stages.length - 1]?.phase) ||
      interruptedRun.stages.length === 1,
  };
  const failedChecks = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name);

  const verification = {
    at: new Date().toISOString(),
    crashPoint: options.crashPoint,
    workdir,
    runId,
    model: options.model,
    auditorModel: options.auditorModel,
    dialecticianModel: options.dialecticianModel,
    checks,
    failedChecks,
    interruptedRun: {
      status: interruptedRun.status,
      stages: interruptedRun.stages.map((s) => ({ index: s.index, phase: s.phase, goalId: s.goalId ?? null })),
    },
    finalRun: {
      status: finalRun.status,
      stages: finalRun.stages.map((s) => ({
        index: s.index,
        phase: s.phase,
        goalId: s.goalId,
        baseObjective: s.baseObjective,
        audit: s.audit,
        derivation: s.derivation,
        discoveries: s.discoveries,
      })),
      recovery: finalRun.recovery,
    },
    createdByStage: Object.fromEntries(
      Object.entries(createdByStage).map(([stage, events]) => [stage, events.map((e) => e.goalId)]),
    ),
    goalFilesByStage: Object.fromEntries(
      Object.entries(goalFilesByStage).map(([stage, files]) => [stage, files.map((f) => f.path)]),
    ),
    stageAudits,
    sharedTokens,
    ledgerPath,
  };
  writeJson(path.join(evidenceDir, "verification.json"), verification);

  // Copy durable artifacts.
  copyDir(path.join(workdir, ".pi", "dialectic", "runs", runId), path.join(evidenceDir, "run"));
  copyDir(path.join(workdir, ".pi", "goals"), path.join(evidenceDir, "goals"));
  copyDir(path.join(workdir, ".pi", "sessions"), path.join(evidenceDir, "sessions"));
  copyDir(path.join(workdir, ".pi"), path.join(evidenceDir, "workspace-pi"));
  if (fs.existsSync(path.join(workdir, "answer1.txt"))) {
    fs.copyFileSync(path.join(workdir, "answer1.txt"), path.join(evidenceDir, "answer1.txt"));
  }
  writeJson(path.join(evidenceDir, "run1-events.json"), proc1.eventLog);
  writeJson(path.join(evidenceDir, "run2-events.json"), proc2.eventLog);
  fs.writeFileSync(path.join(evidenceDir, "harness.log"), `${harnessLogLines.join("\n")}\n`);

  const summary = [
    `# pi-dialectic acceptance evidence`,
    "",
    `- Run id: \`${runId}\``,
    `- Crash point: \`${options.crashPoint}\``,
    `- Workdir: \`${workdir}\``,
    `- Executor model: \`${options.model}\``,
    `- Auditor model: \`${options.auditorModel}\``,
    `- Dialectician model: \`${options.dialecticianModel}\``,
    `- Final status: **${finalRun.status}**`,
    `- Recovery count: ${finalRun.recovery.count}`,
    `- Stage 1 goal: \`${stage1.goalId}\` (audit ${stage1.audit?.verdict})`,
    `- Stage 2 goal: \`${stage2.goalId}\` (audit ${stage2.audit?.verdict})`,
    `- Stage 2 derivation: method=${stage2.derivation?.method}, provider=${stage2.derivation?.provider}, model=${stage2.derivation?.model}`,
    `- Shared discovery tokens carried into derivation: ${sharedTokens.slice(0, 20).join(", ")}`,
    `- Checks: ${failedChecks.length === 0 ? "ALL PASS" : `FAILED: ${failedChecks.join(", ")}`}`,
    "",
    "## Checks",
    "",
    ...Object.entries(checks).map(([name, ok]) => `- ${ok ? "PASS" : "FAIL"} — ${name}`),
    "",
    "## Recovery notes",
    "",
    ...finalRun.recovery.notes.map((note) => `- ${note}`),
    "",
    "## Stage objectives",
    "",
    `### Stage 1`,
    "",
    stage1.baseObjective,
    "",
    `### Stage 2 (derived)`,
    "",
    stage2.baseObjective,
    "",
  ].join("\n");
  fs.writeFileSync(path.join(evidenceDir, "summary.md"), summary);

  log(`Verification: ${failedChecks.length === 0 ? "ALL PASS" : `FAILED: ${failedChecks.join(", ")}`}`);
  log(`Evidence written to ${evidenceDir}`);

  if (!options.keepWorkdir) {
    try {
      fs.rmSync(workdir, { recursive: true, force: true });
    } catch {
      /* keep on failure */
    }
  } else {
    log(`Keeping workdir: ${workdir}`);
  }
  if (failedChecks.length > 0) process.exit(1);
}

main().catch((error) => {
  log(`E2E demo failed: ${error instanceof Error ? error.stack || error.message : String(error)}`);
  const failureDir = path.join(evidenceDir, "failure");
  try {
    fs.mkdirSync(failureDir, { recursive: true });
    writeJson(path.join(failureDir, "error.json"), { error: String(error?.stack || error), workdir, options });
    fs.writeFileSync(path.join(failureDir, "harness.log"), `${harnessLogLines.join("\n")}\n`);
    if (fs.existsSync(workdir)) copyDir(path.join(workdir, ".pi"), path.join(failureDir, "workspace-pi"));
  } catch {
    /* ignore */
  }
  process.exit(1);
});
