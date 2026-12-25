import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const enabled = process.env.PI_DIALECTIC_RUN_E2E === "1";

test(
  "real Pi RPC acceptance demo: two independently audited goals with interruption recovery",
  { skip: enabled ? false : "set PI_DIALECTIC_RUN_E2E=1 to run the real two-goal Pi RPC acceptance demo (consumes model tokens)" },
  () => {
    const before = new Set(
      fs.existsSync(path.join(repoRoot, "evidence")) ? fs.readdirSync(path.join(repoRoot, "evidence")) : [],
    );
    const result = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, "scripts", "e2e-demo.mjs"),
        "--crash-point",
        process.env.PI_DIALECTIC_E2E_CRASH_POINT || "after-spawn",
        "--timeout-ms",
        process.env.PI_DIALECTIC_DEMO_TIMEOUT_MS || String(15 * 60 * 1000),
      ],
      {
        cwd: repoRoot,
        env: { ...process.env, PI_DIALECTIC_RUN_E2E: "1" },
        encoding: "utf8",
        timeout: Number(process.env.PI_DIALECTIC_E2E_HARNESS_TIMEOUT_MS || String(20 * 60 * 1000)),
      },
    );
    assert.equal(result.status, 0, `e2e demo failed:\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`);
    const evidenceRoot = path.join(repoRoot, "evidence");
    const created = fs
      .readdirSync(evidenceRoot)
      .filter((name) => !before.has(name))
      .map((name) => path.join(evidenceRoot, name, "verification.json"))
      .filter((file) => fs.existsSync(file));
    assert.ok(created.length >= 1, "evidence verification.json should be written");
    const verification = JSON.parse(fs.readFileSync(created[created.length - 1]!, "utf8"));
    assert.deepEqual(verification.failedChecks, []);
    assert.equal(verification.finalRun.status, "complete");
    assert.equal(verification.finalRun.stages.length, 2);
    assert.ok(verification.finalRun.recovery.count >= 1);
  },
);
