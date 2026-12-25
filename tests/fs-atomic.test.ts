import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import {
  atomicWriteFileSync,
  atomicWriteJsonSync,
  ensureDirSync,
  readFileIfExistsSync,
  readJsonFileSync,
  sleep,
} from "../src/fs-atomic.ts";

function makeTempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dialectic-fs-atomic-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function readdirSorted(dir: string): string[] {
  return fs.readdirSync(dir).sort();
}

test("atomicWriteFileSync creates parent directories and replaces content", (t) => {
  const root = makeTempDir(t);
  const target = path.join(root, "nested", "deeper", "state.txt");

  atomicWriteFileSync(target, "first");
  assert.equal(fs.readFileSync(target, "utf8"), "first");

  atomicWriteFileSync(target, "second");
  assert.equal(fs.readFileSync(target, "utf8"), "second");
  assert.deepEqual(readdirSorted(path.dirname(target)), ["state.txt"]);
});

test("atomicWriteFileSync applies requested mode and Uint8Array content", (t) => {
  const root = makeTempDir(t);
  const target = path.join(root, "binary.dat");

  atomicWriteFileSync(target, new Uint8Array([1, 2, 3]), { mode: 0o600 });
  assert.deepEqual([...fs.readFileSync(target)], [1, 2, 3]);
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
});

test("atomicWriteFileSync cleans up its temp file when rename fails", (t) => {
  const root = makeTempDir(t);
  const target = path.join(root, "occupied");
  fs.mkdirSync(target);

  assert.throws(() => atomicWriteFileSync(target, "data"));
  assert.deepEqual(readdirSorted(root), ["occupied"]);
  assert.ok(fs.statSync(target).isDirectory());
});

test("atomicWriteFileSync rejects a symlink target and leaves it untouched", (t) => {
  const root = makeTempDir(t);
  const outside = path.join(root, "outside.txt");
  fs.writeFileSync(outside, "original", "utf8");
  const link = path.join(root, "link.txt");
  fs.symlinkSync(outside, link);

  assert.throws(() => atomicWriteFileSync(link, "overwritten"), /symlink/i);
  assert.equal(fs.readFileSync(outside, "utf8"), "original");
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.deepEqual(readdirSorted(root), ["link.txt", "outside.txt"]);
});

test("atomicWriteFileSync rejects a dangling symlink target", (t) => {
  const root = makeTempDir(t);
  const link = path.join(root, "dangling.txt");
  fs.symlinkSync(path.join(root, "missing.txt"), link);

  assert.throws(() => atomicWriteFileSync(link, "data"), /symlink/i);
  assert.deepEqual(readdirSorted(root), ["dangling.txt"]);
});

test("atomicWriteJsonSync writes pretty JSON with trailing newline", (t) => {
  const root = makeTempDir(t);
  const target = path.join(root, "run.json");

  atomicWriteJsonSync(target, { runId: "r1", stages: [] });
  const text = fs.readFileSync(target, "utf8");
  assert.equal(text, `${JSON.stringify({ runId: "r1", stages: [] }, null, 2)}\n`);
  assert.deepEqual(readJsonFileSync(target), { runId: "r1", stages: [] });
});

test("readJsonFileSync returns null for missing or malformed files", (t) => {
  const root = makeTempDir(t);
  assert.equal(readJsonFileSync(path.join(root, "missing.json")), null);

  const malformed = path.join(root, "bad.json");
  fs.writeFileSync(malformed, "{ not json", "utf8");
  assert.equal(readJsonFileSync(malformed), null);

  const empty = path.join(root, "empty.json");
  fs.writeFileSync(empty, "", "utf8");
  assert.equal(readJsonFileSync(empty), null);
});

test("readFileIfExistsSync reads content and returns null when absent", (t) => {
  const root = makeTempDir(t);
  const file = path.join(root, "note.md");
  assert.equal(readFileIfExistsSync(file), null);
  fs.writeFileSync(file, "# Note\n", "utf8");
  assert.equal(readFileIfExistsSync(file), "# Note\n");
  assert.equal(readFileIfExistsSync(path.join(root, "missing-dir", "note.md")), null);
});

test("ensureDirSync creates nested directories and rejects symlinks and files", (t) => {
  const root = makeTempDir(t);
  const nested = path.join(root, "a", "b", "c");
  ensureDirSync(nested);
  assert.ok(fs.statSync(nested).isDirectory());
  ensureDirSync(nested);

  const realDir = path.join(root, "real");
  fs.mkdirSync(realDir);
  const link = path.join(root, "real-link");
  fs.symlinkSync(realDir, link);
  assert.throws(() => ensureDirSync(link), /symlink/i);

  const file = path.join(root, "file.txt");
  fs.writeFileSync(file, "x", "utf8");
  assert.throws(() => ensureDirSync(file), /not a directory/i);
});

test("sleep resolves after a delay and clamps non-positive values", async () => {
  const started = Date.now();
  await sleep(15);
  assert.ok(Date.now() - started >= 5);
  await sleep(0);
  await sleep(-5);
});
