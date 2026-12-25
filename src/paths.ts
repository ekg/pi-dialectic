import * as path from "node:path";

/** Workspace-relative dialectic storage root. */
export const DIALECTIC_DIR = ".pi/dialectic";

export function dialecticRoot(cwd: string): string {
  return path.resolve(cwd, DIALECTIC_DIR);
}

export function runsDir(cwd: string): string {
  return path.join(dialecticRoot(cwd), "runs");
}

export function runDir(cwd: string, runId: string): string {
  if (!isSafeId(runId)) throw new Error(`Invalid dialectic run id: ${runId}`);
  return path.join(runsDir(cwd), runId);
}

export function runJsonPath(cwd: string, runId: string): string {
  return path.join(runDir(cwd, runId), "run.json");
}

export function runEventsPath(cwd: string, runId: string): string {
  return path.join(runDir(cwd, runId), "events.jsonl");
}

export function statePath(cwd: string): string {
  return path.join(dialecticRoot(cwd), "state.json");
}

export function locksDir(cwd: string): string {
  return path.join(dialecticRoot(cwd), ".locks");
}

export function lockPath(cwd: string, runId: string): string {
  if (!isSafeId(runId)) throw new Error(`Invalid dialectic run id: ${runId}`);
  return path.join(locksDir(cwd), `${runId}.lock`);
}

/** Workspace-relative path written into the goal discovery protocol. */
export function discoveryRelPath(stage: number): string {
  if (!Number.isInteger(stage) || stage < 1) throw new Error(`Invalid stage: ${stage}`);
  return `${DIALECTIC_DIR}/runs/__RUN_ID__/discoveries/stage-${stage}.md`;
}

export function discoveryArtifactRelPath(stage: number): string {
  if (!Number.isInteger(stage) || stage < 1) throw new Error(`Invalid stage: ${stage}`);
  return `discoveries/stage-${stage}.md`;
}

export function discoveryJsonRelPath(stage: number): string {
  if (!Number.isInteger(stage) || stage < 1) throw new Error(`Invalid stage: ${stage}`);
  return `stage-${stage}-discoveries.json`;
}

export function discoveryMarkdownRelPath(stage: number): string {
  if (!Number.isInteger(stage) || stage < 1) throw new Error(`Invalid stage: ${stage}`);
  return `stage-${stage}-discoveries.md`;
}

export function derivationJsonRelPath(stage: number): string {
  if (!Number.isInteger(stage) || stage < 1) throw new Error(`Invalid stage: ${stage}`);
  return `stage-${stage}-derivation.json`;
}

export function objectiveMarkdownRelPath(stage: number): string {
  if (!Number.isInteger(stage) || stage < 1) throw new Error(`Invalid stage: ${stage}`);
  return `stage-${stage}-objective.md`;
}

export function isSafeId(value: string): boolean {
  return /^[A-Za-z0-9._:-]{1,128}$/.test(value) && value !== "." && value !== "..";
}

/**
 * Resolve a workspace-relative artifact path inside a base directory.
 * Rejects absolute paths, NUL bytes, traversal, and paths outside base.
 */
export function resolveInside(baseDir: string, relPath: string): string {
  if (typeof relPath !== "string" || relPath.length === 0) throw new Error("Artifact path is empty.");
  if (relPath.includes("\0")) throw new Error("Artifact path contains a NUL byte.");
  if (path.isAbsolute(relPath)) throw new Error(`Artifact path must be relative: ${relPath}`);
  const normalized = path.normalize(relPath).replace(/\\/g, "/");
  if (normalized === ".." || normalized.startsWith("../")) throw new Error(`Artifact path escapes its root: ${relPath}`);
  const absolute = path.resolve(baseDir, normalized);
  const rel = path.relative(baseDir, absolute);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Artifact path escapes its root: ${relPath}`);
  }
  return absolute;
}
