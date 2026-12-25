import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");
const required = [
  "package.json",
  "pi-dialectic.md",
  "README.md",
  "LICENSE",
  "src/index.ts",
  "src/orchestrator.ts",
  "src/journal.ts",
  "src/fs-atomic.ts",
  "src/config.ts",
  "src/goal-ledger.ts",
  "src/goal-bridge.ts",
  "src/objective.ts",
  "src/discoveries.ts",
  "src/derive.ts",
  "src/report.ts",
  "src/paths.ts",
  "src/types.ts",
  "docs/settings.schema.json",
];

let failed = false;
for (const rel of required) {
  const full = path.join(root, rel);
  if (!fs.existsSync(full)) {
    console.error(`missing required file: ${rel}`);
    failed = true;
  }
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
if (pkg.name !== "pi-dialectic") {
  console.error("package.json name must be pi-dialectic");
  failed = true;
}
if (!pkg.pi?.extensions?.includes("./src/index.ts")) {
  console.error("package.json pi.extensions must include ./src/index.ts");
  failed = true;
}
if (!pkg.keywords?.includes("pi-package")) {
  console.error("package.json keywords must include pi-package");
  failed = true;
}
if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
  console.error("pi-dialectic should not declare runtime dependencies (host-provided peer deps only)");
  failed = true;
}
JSON.parse(fs.readFileSync(path.join(root, "docs/settings.schema.json"), "utf8"));

try {
  execFileSync(process.execPath, ["--experimental-strip-types", "--test", ...fs.readdirSync(path.join(root, "tests")).filter((name) => name.endsWith(".test.ts")).map((name) => path.join("tests", name))], {
    cwd: root,
    stdio: "inherit",
  });
} catch {
  failed = true;
}

if (failed) process.exit(1);
console.log("check passed");
