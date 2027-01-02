import "./helpers/isolate-session.ts";
/** Exercise the real grouped publication protocol in an SDK-initialized repository. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { dirname, join, sep } from "node:path";
import { test } from "node:test";
import { PmClient } from "@unbrained/pm-cli/sdk";
import { nativeOutputs, outputBirth } from "../engine/native-outputs.ts";
import { durability } from "../engine/durability.ts";
import { writeCommit } from "../engine/model.ts";
import { WorktreeMutation } from "../engine/worktree-mutation.ts";
import { buildTree } from "../engine/worktree.ts";
import { Repository } from "../engine/repo.ts";
import { erasureFixtureBase } from "./helpers/erasure-fixture-base.ts";
import { makeTempDir, packageRoot } from "./helpers/tmp.ts";
import { testEnvironment } from "./helpers/test-environment.ts";

const author = { name: "Fixture", email: "fixture@example.invalid", timestamp: 1, timezoneOffsetMinutes: 0 };
const files = ["src/one", "src/two", "src/three", "nested/four", "nested/five", "new/six"];
const selected = [...files, "gone"];

/** Compare user-visible content, execute permissions, exact index fields and registered inode ownership. */
function state(repo: Repository) {
  const outputs = nativeOutputs(repo.controlDirectory);
  return {
    entries: repo.readIndex().map(({ stat: _stat, ...entry }) => entry),
    files: files.map(path => [fs.readFileSync(join(repo.root, path), "utf8"), fs.statSync(join(repo.root, path)).mode & 0o111]),
    outputs: outputs.map(({ birth, ...row }) => {
      assert.equal(birth, outputBirth(fs.statSync(join(repo.root, row.path), { bigint: true })));
      return row;
    }),
    removed: !fs.existsSync(join(repo.root, "gone")),
    bystander: fs.readFileSync(join(repo.root, "untracked"), "utf8"),
  };
}

test("mixed restore publishes the group's durable identities and completions once and recovers at each cut", async () => {
  const dir = makeTempDir();
  try {
    const base = join(dir.root, "base");
    fs.mkdirSync(base);
    await new PmClient({ cwd: base, pmRoot: join(base, ".agents/pm"), noExtensions: true }).init("group", { defaults: true, author: "fixture" });
    const repo = Repository.init(base);
    for (const path of files) {
      fs.mkdirSync(dirname(join(base, path)), { recursive: true });
      fs.writeFileSync(join(base, path), "revision payload " + path, { mode: path === files[2] ? 0o755 : 0o644 });
    }
    repo.stage(files);
    const revision = repo.commit({ message: "target", author }, new Date(0));
    fs.rmSync(join(base, "new"), { recursive: true });
    fs.unlinkSync(join(base, files[3]));
    fs.writeFileSync(join(base, "gone"), "removed by restore");
    repo.stage([files[3], files[5], "gone"]);
    repo.commit({ message: "current", author }, new Date(1));
    fs.writeFileSync(join(base, "untracked"), "preserve");
    const progress = files.flatMap((_, index) => {
      const active = 2 * index + 1;
      const finished = active + 1;
      return [`written-${active}`, `progress-${active}`, ...(index === 1 ? ["partial-payload"] : []), `written-${finished}`, `progress-${finished}`];
    });
    const phases = ["before-identities", "after-identities", ...progress, "before-completion", "after-completion"];
    const reference = join(dir.root, "reference");
    fs.cpSync(base, reference, { recursive: true });
    const run = (root: string, cut: string, failure: string) => spawnSync(process.execPath, [
      join(packageRoot, "test/helpers/worktree-group-worker.ts"), root, revision, cut, failure, JSON.stringify(selected),
    ], { env: testEnvironment(), encoding: "utf8" });
    const probe = run(reference, "", "");
    assert.equal(probe.status, 0, probe.stderr);
    assert.deepEqual(JSON.parse(probe.stdout), phases);
    const expected = state(Repository.open(reference));
    assert.deepEqual(expected.files.map(([content]) => content), files.map(path => "revision payload " + path));
    if (process.platform !== "win32") assert.deepEqual(expected.files.map(([, mode]) => mode), files.map(path => path === files[2] ? 0o111 : 0));
    assert.ok(expected.removed);
    assert.equal(expected.outputs.length, files.length);
    for (const cut of phases) for (const failure of ["throw", "kill"]) {
      const root = join(dir.root, cut + "-" + failure);
      fs.cpSync(base, root, { recursive: true });
      const result = run(root, cut, failure);
      const recovered = Repository.open(root);
      if (failure === "kill") {
        assert.deepEqual(JSON.parse(result.stdout), phases.slice(0, phases.indexOf(cut) + 1));
        if (process.platform === "win32") {
          assert.ok(result.status !== null && result.status !== 0, result.stderr);
          assert.doesNotMatch(result.stderr, /(?:Error|AssertionError)(?: \[.*\])?:/);
        } else assert.equal(result.signal, "SIGKILL", result.stderr);
        recovered.objects.recoverWriterLock();
      } else {
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), phases.slice(0, phases.indexOf(cut) + 1));
      }
      if (cut === "partial-payload") {
        const row = nativeOutputs(recovered.controlDirectory).find(row => row.path === files[1])!;
        assert.equal(row.complete, false);
        assert.equal(row.birth, outputBirth(fs.statSync(join(root, row.path), { bigint: true })));
        assert.equal(fs.readFileSync(join(root, row.path), "utf8"), "rev");
      }
      recovered.restore(selected, revision);
      assert.deepEqual(state(recovered), expected);
    }
  } finally { dir.cleanup(); }
});

test("200 replaced working files share output registry plans and bound total disk syncs", async t => {
  const dir = makeTempDir();
  try {
    await new PmClient({ cwd: dir.root, pmRoot: join(dir.root, ".agents/pm"), noExtensions: true }).init("sync-count", { defaults: true, author: "fixture" });
    const repo = Repository.init(dir.root);
    const id = repo.objects.write("blob", Buffer.from("target payload\n"));
    const entries = Array.from({ length: 200 }, (_, index) => ({ path: `file-${index}`, id, mode: "100644" as const }));
    const tree = buildTree(repo.objects, new Map(entries.map(entry => [entry.path, entry])));
    const revision = writeCommit(repo.objects, { tree, parents: [], message: "restore", author, committer: author });
    repo.writeIndex(entries);
    for (const { path } of entries) fs.writeFileSync(join(dir.root, path), "changed");
    let publications = 0;
    const rename = durability.rename;
    t.mock.method(durability, "rename", (...args: Parameters<typeof rename>) => {
      if (args[1] === join(repo.controlDirectory, "outputs.json")) publications++;
      return rename(...args);
    });
    let calls = 0;
    let seamCalls = 0;
    const flush = durability.file;
    t.mock.method(durability, "file", (fd: number) => { seamCalls++; flush(fd); });
    const sync = fs.fsyncSync;
    t.mock.method(fs, "fsyncSync", (fd: number) => { calls++; sync(fd); });
    assert.equal(repo.restore(entries.map(entry => entry.path), revision).length, entries.length);
    t.diagnostic(`${calls} total fsyncs for 200 replacements, including ${seamCalls} through the durability seam`);
    assert.ok(publications <= 8, "at most two publications per group of 64 small outputs");
    assert.equal(nativeOutputs(repo.controlDirectory).filter(row => row.complete).length, entries.length);
    // Each legacy per-leaf retirement still includes complete ancestry barriers. Account for the runner's temp root depth.
    const ceiling = 200 * (60 + 32 * dir.root.split(sep).length);
    assert.ok(seamCalls >= 200 && seamCalls <= ceiling, `durability syncs: ${seamCalls}`);
    assert.ok(calls <= ceiling, `total fsyncs: ${calls}`);
  } finally { dir.cleanup(); }
});

test("a grouped write refuses a newly edited or hardlinked empty inode before publishing bytes", () => {
  const dir = makeTempDir();
  try {
    for (const race of ["edit", "link"]) {
      const mutation = new WorktreeMutation(dir.root, ".pmvcs");
      const leaf = join(dir.root, race);
      try {
        assert.throws(() => mutation.writeGroup(write => {
          write(race, Buffer.from("target"), 0o644);
          if (race === "edit") fs.writeFileSync(leaf, "keep");
          else fs.linkSync(leaf, join(dir.root, "alias"));
        }), { code: "worktree_path_changed" });
        assert.equal(fs.readFileSync(leaf, "utf8"), race === "edit" ? "keep" : "");
      } finally { mutation.close(); }
    }
  } finally { dir.cleanup(); }
});

test("large writes release the preceding group's descriptors before opening another file", () => {
  const dir = makeTempDir();
  try {
    const mutation = new WorktreeMutation(dir.root, ".pmvcs");
    try {
      mutation.writeGroup(write => {
        write("large", Buffer.alloc(8 * 1024 * 1024), 0o600);
        write("small", Buffer.from("second"), 0o600);
        assert.equal(fs.statSync(join(dir.root, "large")).size, 8 * 1024 * 1024);
        assert.equal(fs.statSync(join(dir.root, "small")).size, 0);
      });
      assert.equal(fs.readFileSync(join(dir.root, "small"), "utf8"), "second");
    } finally { mutation.close(); }
  } finally { dir.cleanup(); }
});

test("obliterate selects only the interrupted group's registered outputs derived from the erased FileId", async t => {
  const dir = makeTempDir();
  try {
    const repo = await erasureFixtureBase(dir.root, "group-erasure");
    fs.writeFileSync(join(dir.root, "source"), "selected private source bytes 123456");
    fs.writeFileSync(join(dir.root, "other"), "independent retained bytes 789012");
    repo.stage(["source", "other"]);
    repo.commit({ message: "provenance", author }, new Date(0));
    const [other, selected] = repo.readIndex();
    const paths = ["first", "second", "partial", "unwritten", "independent"];
    const content = Buffer.from("separately rendered selected output");
    const write = fs.writeFileSync;
    const fault = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
      if (typeof args[0] === "number" && Buffer.isBuffer(args[1]) && args[1].equals(content)) {
        write(args[0], content.subarray(0, 7));
        throw new Error("partial write");
      }
      return write(...args);
    });
    const mutation = new WorktreeMutation(dir.root, ".pmvcs", repo.objects);
    try {
      assert.throws(() => mutation.writeGroup(add => {
        for (const path of paths) {
          const entry = path === "independent" ? other : selected;
          add(path, path === "partial" ? content : Buffer.from("derived bytes for " + path), 0o644, { objects: [entry.id], fileId: entry.fileId });
        }
      }), /partial write/);
    } finally { fault.mock.restore(); mutation.close(); }
    assert.equal(nativeOutputs(repo.controlDirectory).length, paths.length);
    assert.equal(fs.readFileSync(join(dir.root, "partial"), "utf8"), "separat");
    for (const path of ["first", "unwritten"]) {
      const absolute = join(dir.root, path);
      const original = fs.readFileSync(absolute);
      fs.writeFileSync(absolute, "independent user edit");
      assert.throws(() => repo.obliterate(selected.fileId!, "erase-fixture", "group-provenance", new Date(1)), { code: "worktree_path_changed" });
      assert.equal(fs.readFileSync(absolute, "utf8"), "independent user edit");
      fs.writeFileSync(absolute, original);
    }
    repo.obliterate(selected.fileId!, "erase-fixture", "group-provenance", new Date(1));
    for (const path of paths) assert.equal(fs.existsSync(join(dir.root, path)), path === "independent");
    assert.equal(fs.readFileSync(join(dir.root, "other"), "utf8"), "independent retained bytes 789012");
    assert.deepEqual(nativeOutputs(repo.controlDirectory).map(row => row.path), ["independent"]);
  } finally { dir.cleanup(); }
});

test("a descriptor close failure releases the rest of the group", t => {
  const dir = makeTempDir();
  const mutation = new WorktreeMutation(dir.root, ".pmvcs");
  const descriptors = new Set<number>();
  const open = fs.openSync;
  const close = fs.closeSync;
  try {
    t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
      const fd = open(...args);
      if (typeof args[1] === "number" && (args[1] & fs.constants.O_EXCL) !== 0) descriptors.add(fd);
      return fd;
    });
    t.mock.method(fs, "closeSync", (fd: number) => {
      close(fd);
      if (descriptors.delete(fd) && descriptors.size === 1) throw new Error("close failed");
    });
    assert.throws(() => mutation.writeGroup(write => {
      write("a", Buffer.from("a"), 0o600);
      write("b", Buffer.from("b"), 0o600);
    }), /close failed/);
    assert.equal(descriptors.size, 0);
  } finally { mutation.close(); dir.cleanup(); }
});

test("erasure before a queued identity publication prevents its first content byte", async () => {
  const dir = makeTempDir();
  try {
    const repo = await erasureFixtureBase(dir.root, "group-denial");
    fs.writeFileSync(join(dir.root, "source"), "selected private source bytes 123456");
    repo.stage(["source"]);
    repo.commit({ message: "source", author }, new Date(0));
    const [entry] = repo.readIndex();
    const mutation = new WorktreeMutation(dir.root, ".pmvcs", repo.objects);
    try {
      assert.throws(() => mutation.writeGroup(add => {
        add("pending", Buffer.from("derived uncommitted payload"), 0o644, { objects: [entry.id], fileId: entry.fileId });
        repo.obliterate(entry.fileId!, "erase-fixture", "group-denial", new Date(1));
      }), { code: "object_obliterated" });
    } finally { mutation.close(); }
    assert.equal(fs.statSync(join(dir.root, "pending")).size, 0);
    assert.deepEqual(nativeOutputs(repo.controlDirectory), []);
  } finally { dir.cleanup(); }
});

test("switch, merge, view widening and private layer changes each share their output publications", async t => {
  const dir = makeTempDir();
  try {
    const repo = await erasureFixtureBase(dir.root, "group-callers");
    const names = ["keep", "tool", "data"];
    for (const path of names) fs.writeFileSync(join(dir.root, path), "first " + path, { mode: path === "tool" ? 0o755 : 0o644 });
    repo.stage(names);
    const first = repo.commit({ message: "first", author }, new Date(0));
    for (const path of names) fs.writeFileSync(join(dir.root, path), "second " + path);
    repo.stage(names);
    const second = repo.commit({ message: "second", author }, new Date(1));
    let count = 0;
    const rename = durability.rename;
    t.mock.method(durability, "rename", (...args: Parameters<typeof rename>) => {
      if (args[1] === join(repo.controlDirectory, "outputs.json")) count++;
      return rename(...args);
    });
    const check = (operation: () => unknown): void => {
      count = 0;
      operation();
      assert.equal(count, 2);
    };
    check(() => repo.switchTo(first, new Date(2)));
    check(() => repo.merge(second, { message: "forward", author }, new Date(3)));
    repo.setView(["keep"]);
    check(() => repo.setView(null));
    const layer = new Map(repo.readIndex().map(entry => [entry.path, { content: Buffer.from("overlay " + entry.path), executable: false, source: entry.id }]));
    check(() => repo.addLayer("local", layer));
    check(() => repo.removeLayer("local"));
    for (const path of names) assert.equal(fs.readFileSync(join(dir.root, path), "utf8"), "second " + path);
    if (process.platform !== "win32") assert.equal(fs.statSync(join(dir.root, "tool")).mode & 0o111, 0o111);
  } finally { dir.cleanup(); }
});

test("failure to identify a group's second exclusive file closes both descriptors", t => {
  const dir = makeTempDir();
  const mutation = new WorktreeMutation(dir.root, ".pmvcs");
  const descriptors: number[] = [];
  try {
    const open = fs.openSync;
    t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
      const fd = open(...args);
      if (typeof args[1] === "number" && (args[1] & fs.constants.O_EXCL) !== 0) descriptors.push(fd);
      return fd;
    });
    const fstat = fs.fstatSync;
    t.mock.method(fs, "fstatSync", (...args: Parameters<typeof fstat>) => {
      if (descriptors.length === 2 && args[0] === descriptors[1]) throw new Error("identity unavailable");
      return fstat(...args);
    });
    assert.throws(() => mutation.writeGroup(add => {
      add("one", Buffer.from("one"), 0o644);
      add("two", Buffer.from("two"), 0o644);
    }), /identity unavailable/);
    assert.equal(descriptors.length, 2);
    for (const fd of descriptors) assert.throws(() => fstat(fd), { code: "EBADF" });
  } finally { mutation.close(); dir.cleanup(); }
});

test("group progress refuses changed registry ownership, framing and incomplete descriptor I/O", async t => {
  const dir = makeTempDir();
  try {
    const repo = await erasureFixtureBase(dir.root, "group-progress-faults");
    const id = repo.objects.write("blob", Buffer.from("source"));
    const registry = join(repo.controlDirectory, "outputs.json");
    for (const fault of ["unlinked", "hardlink", "renamed", "shorter", "changed", "short-read", "missing-digit", "wrong-digit", "short-write"]) {
      await t.test(fault, t => {
        let published = false;
        const rename = durability.rename;
        t.mock.method(durability, "rename", (...args: Parameters<typeof rename>) => {
          const receipt = rename(...args);
          if (args[1] !== registry || published) return receipt;
          published = true;
          if (fault === "unlinked") fs.unlinkSync(registry);
          if (fault === "hardlink") fs.linkSync(registry, join(dir.root, "alias"));
          if (fault === "renamed") { fs.unlinkSync(registry); fs.writeFileSync(registry, "foreign"); }
          if (fault === "shorter") fs.truncateSync(registry, 2);
          if (fault === "changed") {
            const bytes = fs.readFileSync(registry);
            bytes[1] = 32;
            fs.writeFileSync(registry, bytes);
          }
          return receipt;
        });
        const read = fs.readSync;
        t.mock.method(fs, "readSync", (...args: Parameters<typeof read>) => {
          if (published && (fault === "short-read" || fault === "missing-digit" && args[1].byteLength === 1)) return 0;
          const count = read(...args);
          if (published && fault === "wrong-digit" && args[1].byteLength === 1) (args[1] as Buffer)[0] = 57;
          return count;
        });
        const write = fs.writeSync;
        t.mock.method(fs, "writeSync", (...args: Parameters<typeof write>) =>
          published && fault === "short-write" && Buffer.isBuffer(args[1]) && args[1].length === 1 ? 0 : write(...args));
        const mutation = new WorktreeMutation(dir.root, ".pmvcs", repo.objects);
        try {
          assert.throws(() => mutation.writeGroup(add => {
            add("α", Buffer.from("first"), 0o600, { objects: [id] });
            add("β", Buffer.from("second"), 0o600, { objects: [id] });
          }), { code: "worktree_path_changed" });
          assert.equal(fs.statSync(join(dir.root, "α")).size, 0);
          if (fault === "renamed") assert.equal(fs.readFileSync(registry, "utf8"), "foreign");
        } finally {
          mutation.close();
          t.mock.restoreAll();
          fs.rmSync(registry, { force: true });
        }
      });
    }
  } finally { dir.cleanup(); }
});

test("guards existing refusal of unknown native output metadata, including conflicting progress", async () => {
  const dir = makeTempDir();
  try {
    const repo = await erasureFixtureBase(dir.root, "group-progress-format");
    const id = repo.objects.write("blob", Buffer.from("source"));
    const row = { path: "file", birth: "1:2:3", id, objects: [id] };
    for (const fields of [{ phase: 3, complete: false }, { phase: 0, complete: true }]) {
      fs.writeFileSync(join(repo.controlDirectory, "outputs.json"), JSON.stringify([{ ...row, ...fields }]));
      assert.throws(() => nativeOutputs(repo.controlDirectory), { code: "unsupported_erasure_storage" });
    }
  } finally { dir.cleanup(); }
});

test("an unsuccessful later open completes the accepted prefix and a repeated path publishes its last write", async () => {
  const dir = makeTempDir();
  try {
    const repo = await erasureFixtureBase(dir.root, "group-prefix");
    const id = repo.objects.write("blob", Buffer.from("source"));
    const mutation = new WorktreeMutation(dir.root, ".pmvcs", repo.objects);
    try {
      fs.mkdirSync(join(dir.root, "directory"));
      assert.throws(() => mutation.writeGroup(add => {
        add("member", Buffer.from("first"), 0o644, { objects: [id] });
        add("member", Buffer.from("second"), 0o644, { objects: [id] });
        add("local", Buffer.from("private overlay"), 0o644);
        add("another", Buffer.from("third"), 0o755, { objects: [id] });
        add("directory", Buffer.from("refused"), 0o644, { objects: [id] });
      }), { code: "worktree_path_changed" });
      assert.equal(fs.readFileSync(join(dir.root, "member"), "utf8"), "second");
      assert.equal(fs.readFileSync(join(dir.root, "local"), "utf8"), "private overlay");
      assert.deepEqual(nativeOutputs(repo.controlDirectory).map(row => [row.path, row.complete]), [["member", true], ["another", true]]);
    } finally { mutation.close(); }
  } finally { dir.cleanup(); }
});

test("obliterate preserves an in-place edit refused during activation", async t => {
  const dir = makeTempDir();
  try {
    const repo = await erasureFixtureBase(dir.root, "activation-refusal");
    fs.writeFileSync(join(dir.root, "source"), "selected private source bytes 123456");
    repo.stage(["source"]);
    repo.commit({ message: "source", author }, new Date(0));
    const [entry] = repo.readIndex();
    const registry = join(repo.controlDirectory, "outputs.json");
    const leaf = join(dir.root, "first");
    let edited = false;
    const sync = durability.file;
    t.mock.method(durability, "file", (fd: number) => {
      sync(fd);
      if (edited || !fs.existsSync(registry) || fs.fstatSync(fd).ino !== fs.statSync(registry).ino) return;
      if (JSON.parse(fs.readFileSync(registry, "utf8"))[0].phase === 1) {
        edited = true;
        fs.writeFileSync(leaf, "independent user edit");
      }
    });
    const mutation = new WorktreeMutation(dir.root, ".pmvcs", repo.objects);
    try {
      assert.throws(() => mutation.writeGroup(add => {
        for (const name of ["first", "second"]) add(name, Buffer.from(name), 0o644, { objects: [entry.id], fileId: entry.fileId });
      }), { code: "worktree_path_changed" });
    } finally { mutation.close(); }
    assert.equal(nativeOutputs(repo.controlDirectory)[0].phase, 0);
    assert.throws(() => repo.obliterate(entry.fileId!, "erase-fixture", "group-refusal", new Date(1)), { code: "worktree_path_changed" });
    assert.equal(fs.readFileSync(leaf, "utf8"), "independent user edit");
  } finally { dir.cleanup(); }
});
