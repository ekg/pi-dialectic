import * as fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import * as path from "node:path";
import {
  atomicWriteJsonSync,
  atomicWriteFileSync,
  ensureDirSync,
  readFileIfExistsSync,
  readJsonFileSync,
  sleep,
} from "./fs-atomic.ts";
import {
  dialecticRoot,
  discoveryArtifactRelPath,
  isSafeId,
  lockPath,
  locksDir as locksDirPath,
  resolveInside,
  runDir,
  runEventsPath,
  runJsonPath,
  runsDir as runsDirPath,
  statePath,
} from "./paths.ts";
import { DIALECTIC_SCHEMA_VERSION } from "./types.ts";
import type { DialecticRun, DialecticStateFile, RunEvent } from "./types.ts";

export type RunEventInput = Omit<RunEvent, "v" | "runId" | "at"> & { at?: string };

function errnoCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? (error as { code?: unknown }).code as string | undefined
    : undefined;
}

const RUN_STATUSES = new Set(["starting", "running", "transitioning", "complete", "halted", "failed"]);

function isRunLike(value: unknown): value is DialecticRun {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.version !== 1) return false;
  if (typeof record.runId !== "string" || !isSafeId(record.runId)) return false;
  if (typeof record.title !== "string") return false;
  if (typeof record.createdAt !== "string" || typeof record.updatedAt !== "string") return false;
  if (typeof record.revision !== "number" || !Number.isFinite(record.revision)) return false;
  if (typeof record.seedObjective !== "string") return false;
  if (typeof record.maxStages !== "number" || !Number.isInteger(record.maxStages) || record.maxStages < 1 || record.maxStages > 10) return false;
  if (typeof record.requireAudit !== "boolean") return false;
  if (typeof record.status !== "string" || !RUN_STATUSES.has(record.status)) return false;
  if (typeof record.activeStage !== "number" || !Number.isInteger(record.activeStage) || record.activeStage < 0) return false;
  if (!Array.isArray(record.stages)) return false;
  if (typeof record.settings !== "object" || record.settings === null || Array.isArray(record.settings)) return false;
  const recovery = record.recovery;
  if (typeof recovery !== "object" || recovery === null || Array.isArray(recovery)) return false;
  const rec = recovery as Record<string, unknown>;
  if (typeof rec.count !== "number" || !Number.isFinite(rec.count)) return false;
  if (!Array.isArray(rec.notes)) return false;
  return true;
}

function renderDiscoveryTemplate(stage: number): string {
  return [
    `# Stage ${stage} Discoveries`,
    "",
    "<!-- Replace this comment with concrete notes: facts, files, measurements, failures, and unresolved questions. -->",
    "",
    "## Findings",
    "",
    "## Surprises",
    "",
    "## Open questions",
    "",
  ].join("\n");
}

/**
 * Check the run directory and every existing path segment beneath it for
 * symlinks. Missing trailing segments stop the walk because nothing below them
 * can exist yet.
 */
function assertNoSymlinkInArtifactPath(baseDir: string, target: string): void {
  const relative = path.relative(baseDir, target);
  const segments = relative === "" ? [] : relative.split(path.sep);
  let current = baseDir;
  for (let index = -1; index < segments.length; index += 1) {
    if (index >= 0) current = path.join(current, segments[index]!);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      const code = errnoCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") break;
      throw error;
    }
    if (stat.isSymbolicLink()) throw new Error(`Artifact path traverses symlink: ${current}`);
  }
}

export class RunStore {
  readonly cwd: string;

  constructor(cwd: string) {
    this.cwd = path.resolve(cwd);
  }

  get root(): string {
    return dialecticRoot(this.cwd);
  }

  get runsDir(): string {
    return runsDirPath(this.cwd);
  }

  listRunIds(): string[] {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.runsDir, { withFileTypes: true });
    } catch (error) {
      const code = errnoCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") return [];
      throw error;
    }
    const ids: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!isSafeId(entry.name)) continue;
      ids.push(entry.name);
    }
    return ids.sort();
  }

  listRuns(): DialecticRun[] {
    const runs: DialecticRun[] = [];
    for (const runId of this.listRunIds()) {
      const run = this.loadRun(runId);
      if (run) runs.push(run);
    }
    runs.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
    return runs;
  }

  loadRun(runId: string): DialecticRun | null {
    if (!isSafeId(runId)) return null;
    const value = readJsonFileSync<unknown>(runJsonPath(this.cwd, runId));
    if (!isRunLike(value)) return null;
    return value;
  }

  createRun(run: DialecticRun): DialecticRun {
    const runFile = runJsonPath(this.cwd, run.runId);
    let exists = false;
    try {
      fs.lstatSync(runFile);
      exists = true;
    } catch (error) {
      const code = errnoCode(error);
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
    if (exists) throw new Error(`Dialectic run already exists: ${run.runId}`);

    const dir = runDir(this.cwd, run.runId);
    ensureDirSync(dir);
    ensureDirSync(path.join(dir, "discoveries"));
    atomicWriteJsonSync(runFile, run);
    this.appendEvent(run.runId, { type: "run_created" });
    if (this.getActiveRunId() === null) this.setActiveRunId(run.runId);
    return run;
  }

  saveRun(run: DialecticRun): DialecticRun {
    const runFile = runJsonPath(this.cwd, run.runId);
    ensureDirSync(path.dirname(runFile));
    atomicWriteJsonSync(runFile, run);
    return run;
  }

  async updateRun(runId: string, mutator: (draft: DialecticRun) => void | Promise<void>): Promise<DialecticRun> {
    return this.withLock(runId, async () => {
      const latest = this.loadRun(runId);
      if (!latest) throw new Error(`Dialectic run not found: ${runId}`);
      const draft = structuredClone(latest);
      await mutator(draft);
      draft.revision = latest.revision + 1;
      draft.updatedAt = new Date().toISOString();
      this.saveRun(draft);
      return draft;
    });
  }

  getActiveRunId(): string | null {
    const state = readJsonFileSync<Partial<DialecticStateFile>>(statePath(this.cwd));
    if (!state || typeof state !== "object") return null;
    const active = state.activeRunId;
    if (typeof active !== "string" || !isSafeId(active)) return null;
    return active;
  }

  setActiveRunId(runId: string | null): void {
    if (runId !== null && !isSafeId(runId)) {
      throw new Error(`Invalid dialectic run id: ${runId}`);
    }
    const state: DialecticStateFile = {
      version: DIALECTIC_SCHEMA_VERSION,
      activeRunId: runId,
      updatedAt: new Date().toISOString(),
    };
    atomicWriteJsonSync(statePath(this.cwd), state);
  }

  appendEvent(runId: string, event: RunEventInput): RunEvent {
    const eventsFile = runEventsPath(this.cwd, runId);
    ensureDirSync(path.dirname(eventsFile));
    const safeEventsFile = this.artifactPath(runId, "events.jsonl");
    const { at: atOverride, ...rest } = event;
    const record: RunEvent = {
      v: 1,
      runId,
      at: atOverride ?? new Date().toISOString(),
      ...rest,
    };
    fs.appendFileSync(safeEventsFile, `${JSON.stringify(record)}\n`, "utf8");
    return record;
  }

  readEvents(runId: string): RunEvent[] {
    const eventsFile = this.artifactPath(runId, "events.jsonl");
    const text = readFileIfExistsSync(eventsFile);
    if (text === null) return [];
    const events: RunEvent[] = [];
    for (const rawLine of text.split("\n")) {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.trim().length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
      const record = parsed as Record<string, unknown>;
      if (typeof record.type !== "string") continue;
      events.push(record as unknown as RunEvent);
    }
    return events;
  }

  artifactPath(runId: string, relPath: string): string {
    const baseDir = runDir(this.cwd, runId);
    const absolute = resolveInside(baseDir, relPath);
    assertNoSymlinkInArtifactPath(baseDir, absolute);
    return absolute;
  }

  writeArtifact(runId: string, relPath: string, content: string): string {
    const absolute = this.artifactPath(runId, relPath);
    ensureDirSync(path.dirname(absolute));
    this.artifactPath(runId, relPath);
    atomicWriteFileSync(absolute, content);
    return absolute;
  }

  readArtifact(runId: string, relPath: string): string | null {
    const absolute = this.artifactPath(runId, relPath);
    return readFileIfExistsSync(absolute);
  }

  ensureDiscoveryTemplate(runId: string, stage: number): string {
    const relPath = discoveryArtifactRelPath(stage);
    const absolute = this.artifactPath(runId, relPath);
    let exists = false;
    try {
      fs.lstatSync(absolute);
      exists = true;
    } catch (error) {
      const code = errnoCode(error);
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
    if (exists) return absolute;
    return this.writeArtifact(runId, relPath, renderDiscoveryTemplate(stage));
  }

  writeReport(runId: string, content: string): string {
    return this.writeArtifact(runId, "report.md", content);
  }

  async withSpawnLock<T>(
    runId: string,
    stage: number,
    fn: () => T | Promise<T>,
    opts?: { timeoutMs?: number; staleMs?: number },
  ): Promise<T> {
    return this.withLock(`${runId}.spawn-${stage}`, fn, {
      timeoutMs: opts?.timeoutMs ?? 15_000,
      staleMs: opts?.staleMs ?? 15_000,
    });
  }

  async withLock<T>(
    runId: string,
    fn: () => T | Promise<T>,
    opts?: { timeoutMs?: number; staleMs?: number },
  ): Promise<T> {
    const lockFile = lockPath(this.cwd, runId);
    const timeoutMs = opts?.timeoutMs ?? 5000;
    const staleMs = opts?.staleMs ?? 60000;
    ensureDirSync(locksDirPath(this.cwd));
    const deadline = Date.now() + Math.max(0, timeoutMs);
    let attempt = 0;

    for (;;) {
      let handle: FileHandle | undefined;
      try {
        handle = await fs.promises.open(lockFile, "wx");
      } catch (error) {
        const code = errnoCode(error);
        if (code !== "EEXIST") throw error;

        let stale = false;
        try {
          const stat = await fs.promises.stat(lockFile);
          if (stat.mtimeMs < Date.now() - staleMs) stale = true;
          if (!stale) {
            try {
              const content = await fs.promises.readFile(lockFile, "utf8");
              const pid = Number.parseInt(content.split(/\r?\n/)[0] ?? "", 10);
              if (Number.isInteger(pid) && pid > 0) {
                try {
                  process.kill(pid, 0);
                } catch (killError) {
                  if (errnoCode(killError) === "ESRCH") stale = true;
                }
              }
            } catch {
              // Unreadable/partially written lock content: keep waiting.
            }
          }
        } catch (statError) {
          const statCode = errnoCode(statError);
          if (statCode === "ENOENT") continue;
          throw statError;
        }
        if (stale) {
          try {
            await fs.promises.unlink(lockFile);
          } catch (unlinkError) {
            const unlinkCode = errnoCode(unlinkError);
            if (unlinkCode !== "ENOENT") throw unlinkError;
          }
          continue;
        }

        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error(`Timed out waiting for dialectic lock: ${runId}`);
        const backoff = Math.min(100, 10 * 2 ** Math.min(attempt, 4));
        attempt += 1;
        await sleep(Math.min(backoff, remaining));
        if (Date.now() >= deadline) throw new Error(`Timed out waiting for dialectic lock: ${runId}`);
        continue;
      }

      try {
        await handle.writeFile(`${process.pid}\n${new Date().toISOString()}\n`, "utf8");
        return await fn();
      } finally {
        try {
          await handle.close();
        } catch {
          // best effort
        }
        try {
          await fs.promises.unlink(lockFile);
        } catch {
          // best effort
        }
      }
    }
  }
}
