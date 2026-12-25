import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

function errnoCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? (error as { code?: unknown }).code as string | undefined
    : undefined;
}

function assertNotSymlinkTarget(filePath: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return;
    throw error;
  }
  if (stat.isSymbolicLink()) throw new Error(`Refusing to write through symlink: ${filePath}`);
}

/**
 * Directory creation that refuses to operate on a symlinked target directory.
 * Missing parents are created recursively.
 */
export function ensureDirSync(dir: string): void {
  const target = path.resolve(dir);
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    const code = errnoCode(error);
    if (code !== "ENOENT") throw error;
  }
  if (stat) {
    if (stat.isSymbolicLink()) throw new Error(`Refusing to use symlinked directory: ${target}`);
    if (!stat.isDirectory()) throw new Error(`Path is not a directory: ${target}`);
    return;
  }
  fs.mkdirSync(target, { recursive: true });
  const created = fs.lstatSync(target);
  if (created.isSymbolicLink()) throw new Error(`Refusing to use symlinked directory: ${target}`);
  if (!created.isDirectory()) throw new Error(`Path is not a directory: ${target}`);
}

/**
 * Replace a file atomically: write a unique sibling temp file, fsync it, rename
 * over the target, then best-effort fsync the parent directory.
 */
export function atomicWriteFileSync(
  filePath: string,
  content: string | Uint8Array,
  opts?: { mode?: number },
): void {
  const target = path.resolve(filePath);
  const dir = path.dirname(target);
  ensureDirSync(dir);
  assertNotSymlinkTarget(target);

  const tempPath = path.join(
    dir,
    `.${path.basename(target)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const mode = opts?.mode ?? 0o666;
  let fd: number | undefined;
  try {
    fd = fs.openSync(tempPath, "wx", mode);
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tempPath, target);
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // best effort
      }
    }
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // best effort; temp may not exist
    }
    throw error;
  }

  try {
    const dirFd = fs.openSync(dir, "r");
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch {
    // best-effort directory durability
  }
}

export function atomicWriteJsonSync(filePath: string, value: unknown): void {
  atomicWriteFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export function readFileIfExistsSync(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return null;
    throw error;
  }
}

export function readJsonFileSync<T>(filePath: string): T | null {
  const text = readFileIfExistsSync(filePath);
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

export function sleep(ms: number): Promise<void> {
  const delay = Number.isFinite(ms) && ms > 0 ? ms : 0;
  return new Promise((resolve) => {
    setTimeout(resolve, delay);
  });
}
