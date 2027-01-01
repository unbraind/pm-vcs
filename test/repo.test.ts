import "./helpers/isolate-session.ts";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { afterEach, test } from "node:test";
import { parseItemDocument, serializeItemDocument, type ItemDocument } from "@unbrained/pm-cli/sdk";

import { type ObjectId, ObjectStoreError } from "../engine/objects.ts";
import { CONTROL_DIRECTORY, type MergeReport, REPOSITORY_FORMAT, Repository } from "../engine/repo.ts";
import { type RepositoryConfig } from "../engine/config.ts";
import { type Commit, type Signature, readCommit, writeCommit } from "../engine/model.ts";
import { buildTree, flattenTree, readWorkingFile, RACY_WINDOW_NS } from "../engine/worktree.ts";
import { makeTempDir } from "./helpers/tmp.ts";

let dir: { root: string; cleanup(): void } | null = null;

/**
 * Creates a fresh empty directory and returns its path.
 *
 * @returns The directory handle.
 */
function freshDir(): { root: string } {
  dir = makeTempDir();
  return { root: dir.root };
}

afterEach(() => {
  dir?.cleanup();
  dir = null;
});

const author: Signature = { name: "Repo", email: "repo@local", timestamp: 1_000, timezoneOffsetMinutes: 0 };

/**
 * Stages and commits one file with the given content.
 *
 * @param repo - The repository.
 * @param path - Path to write and stage.
 * @param content - File content.
 * @param message - Commit message.
 * @param now - Timestamp.
 * @returns The new commit id.
 */
function commitFile(repo: Repository, path: string, content: string, message: string, now: Date): ObjectId {
  writeFileSync(join(repo.root, path), content);
  repo.stage([path]);
  return repo.commit({ message: `${message}\n`, author }, now);
}

test("init creates a repository and refuses to initialise twice", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  assert.equal(repo.refs.readHead().kind, "branch");
  assert.equal(readFileSync(join(root, CONTROL_DIRECTORY, "format"), "utf8").trim(), REPOSITORY_FORMAT);

  assert.throws(
    () => Repository.init(root),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "already_initialised",
  );
});

test("open refuses a missing or wrong-format repository", () => {
  const { root } = freshDir();
  assert.throws(
    () => Repository.open(root),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "not_a_repository",
  );

  Repository.init(root);
  // Corrupt the format marker to something this build does not write.
  writeFileSync(join(root, CONTROL_DIRECTORY, "format"), "pmvcs-99\n");
  assert.throws(
    () => Repository.open(root),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "unsupported_format",
  );
});

test("commit refuses an empty commit unless allowed, and records the first commit on an unborn branch", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);

  assert.throws(() => repo.commit({ message: "empty first commit", author }, now), { code: "empty_commit" });
  assert.equal(repo.refs.resolveHead(), null);
  const first = commitFile(repo, "a.txt", "a", "first", now);
  assert.equal(repo.refs.resolveHead(), first);

  // A second commit with nothing staged is refused.
  assert.throws(
    () => repo.commit({ message: "empty\n", author }, new Date(1)),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "empty_commit",
  );
  // allowEmpty records one anyway.
  const empty = repo.commit({ message: "empty\n", author, allowEmpty: true }, new Date(2));
  assert.notEqual(empty, first);
});

test("switch refuses to overwrite an uncommitted change and leaves the file alone", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "shared.txt", "base", "base", now);

  repo.createBranch("other", "HEAD", new Date(1));
  // On `other`, change the file and commit.
  repo.switchTo("other", new Date(2));
  commitFile(repo, "shared.txt", "other-side", "other change", new Date(3));

  // Back on main, make an uncommitted change to the same file.
  repo.switchTo("main", new Date(4));
  writeFileSync(join(root, "shared.txt"), "uncommitted");
  repo.stage(["shared.txt"]);

  // Switching to `other` would overwrite the uncommitted edit; it must refuse
  // before writing, and the working file must be untouched.
  assert.throws(
    () => repo.switchTo("other", new Date(5)),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "switch_would_overwrite",
  );
  assert.equal(readFileSync(join(root, "shared.txt"), "utf8"), "uncommitted");
});

test("a clean switch materialises the target tree and removes the absent file", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  // Start from an empty-tree commit, then branch feature from it BEFORE main adds
  // only-on-main.txt, so feature's tree genuinely lacks that file.
  repo.stage([]);
  const base = repo.commit({ message: "empty base\n", author, allowEmpty: true }, now);
  repo.createBranch("feature", base, new Date(1));
  commitFile(repo, "only-on-main.txt", "x", "main only", new Date(2));
  mkdirSync(join(root, "untracked"));
  writeFileSync(join(root, "untracked", "keep.txt"), "not staged");

  repo.switchTo("feature", new Date(3));
  // On feature, the only-on-main file is gone (the target tree lacks it).
  assert.throws(() => readFileSync(join(root, "only-on-main.txt"), "utf8"));
  assert.equal(readFileSync(join(root, "untracked", "keep.txt"), "utf8"), "not staged");
  // And creating a feature-only file then switching back removes it.
  commitFile(repo, "only-on-feature.txt", "y", "feature only", new Date(4));
  repo.switchTo("main", new Date(5));
  assert.throws(() => readFileSync(join(root, "only-on-feature.txt"), "utf8"));
  assert.equal(readFileSync(join(root, "only-on-main.txt"), "utf8"), "x");
});

test("resolve accepts a remote-tracking shorthand, and a local branch outranks it", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const first = commitFile(repo, "a.txt", "a", "first", new Date(0));
  const second = commitFile(repo, "a.txt", "b", "second", new Date(1));

  // What a fetch writes: the remote's `main`, under the tracking namespace.
  repo.refs.compareAndSwap("refs/remotes/origin/main", null, first);
  assert.equal(repo.resolve("origin/main"), first);
  assert.equal(repo.resolve("refs/remotes/origin/main"), first);

  // A local branch literally named `origin/main` is legal, and it has to win:
  // the shorthand is being added to repositories that may already contain one,
  // and changing what an existing name resolves to would silently retarget
  // whatever already refers to it.
  repo.createBranch("origin/main", second, new Date(2));
  assert.equal(repo.resolve("origin/main"), second);
  // The tracking ref is still reachable by its full name.
  assert.equal(repo.resolve("refs/remotes/origin/main"), first);

  // A local *tag* outranks it for the same reason — the tracking namespace is
  // searched last, after both local namespaces, not merely after branches.
  repo.refs.compareAndSwap("refs/tags/origin/release", null, second);
  repo.refs.compareAndSwap("refs/remotes/origin/release", null, first);
  assert.equal(repo.resolve("origin/release"), second);
});

test("resolve accepts HEAD, a branch, a tag and a commit id, and rejects the unknown", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  const tip = commitFile(repo, "a.txt", "a", "first", now);
  repo.createBranch("feature", "HEAD", new Date(1));
  repo.refs.compareAndSwap("refs/tags/v1", null, tip);

  assert.equal(repo.resolve("HEAD"), tip);
  assert.equal(repo.resolve("main"), tip);
  assert.equal(repo.resolve("feature"), tip);
  assert.equal(repo.resolve("v1"), tip);
  assert.equal(repo.resolve(tip), tip);

  // An unknown revision is refused, and the diagnostic names every namespace
  // that was searched — a caller told only "commit, branch or tag" has no reason
  // to try the remote-tracking shorthand that would have worked.
  assert.throws(
    () => repo.resolve("nope"),
    (error: unknown) => error instanceof ObjectStoreError
      && error.code === "unknown_revision"
      && /remote-tracking branch/.test(error.message),
  );
  // A name with an invalid ref character exercises the per-candidate catch and
  // still resolves to unknown_revision.
  assert.throws(
    () => repo.resolve("bad:name"),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "unknown_revision",
  );
  // Resolving HEAD before any commit reports an unborn head.
  const { root: emptyRoot } = freshDir();
  Repository.init(emptyRoot);
  assert.throws(
    () => Repository.open(emptyRoot).resolve("HEAD"),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "unborn_head",
  );
});

test("createBranch refuses a duplicate and deleteBranch refuses the unknown and the current", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "a.txt", "a", "first", now);
  repo.createBranch("feature", "HEAD", new Date(1));

  // A duplicate branch fails the compare-and-swap (expected null, found set).
  assert.throws(
    () => repo.createBranch("feature", "HEAD", new Date(2)),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "ref_changed",
  );
  // Deleting an unknown branch is refused.
  assert.throws(
    () => repo.deleteBranch("ghost", new Date(3)),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "unknown_branch",
  );
  // Deleting the branch HEAD is on is refused.
  assert.throws(
    () => repo.deleteBranch("main", new Date(4)),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "branch_checked_out",
  );
  // Switching away first lets the delete succeed.
  repo.switchTo("feature", new Date(5));
  repo.deleteBranch("main", new Date(6));
  assert.equal(repo.refs.read("refs/heads/main"), null);
});

test("log walks first-parent history and diff shows changed lines", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  const first = commitFile(repo, "a.txt", "line1\n", "first", now);
  commitFile(repo, "a.txt", "line1\nline2\n", "second", new Date(1));

  const log = repo.log("HEAD");
  assert.equal(log.length, 2);
  assert.equal(log[1].id, first);
  assert.equal(log[1].commit.parents.length, 0);

  // The diff between the first and second commits includes the inserted line.
  const diff = repo.diff(first, "HEAD");
  assert.match(diff, /\+line2/);
});

test("diff reports mode-only and combined content-and-mode changes", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  writeFileSync(join(root, "tool.sh"), "echo one\n");
  repo.stage(["tool.sh"]);
  const regular = repo.commit({ message: "regular\n", author }, new Date(0));

  chmodSync(join(root, "tool.sh"), 0o755);
  repo.stage(["tool.sh"]);
  const executable = repo.commit({ message: "executable\n", author }, new Date(1));
  assert.equal(repo.diff(regular, executable), "old mode 100644\nnew mode 100755\n");

  writeFileSync(join(root, "tool.sh"), "echo two\n");
  chmodSync(join(root, "tool.sh"), 0o644);
  repo.stage(["tool.sh"]);
  const changed = repo.commit({ message: "changed\n", author }, new Date(2));
  const combined = repo.diff(executable, changed);
  assert.match(combined, /^old mode 100755\nnew mode 100644\n/);
  assert.match(combined, /-echo one/);
  assert.match(combined, /\+echo two/);
});

test("stage stages all, stages a deletion, and refuses an explicitly-named ignored path", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  writeFileSync(join(root, "a.txt"), "a");
  repo.stage([]); // stage everything
  assert.deepEqual(repo.stage([]), []); // nothing new to stage

  // An explicitly named ignored path is refused, not silently skipped.
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(join(root, ".git", "config"), "x");
  assert.throws(
    () => repo.stage([".git/config"]),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "path_ignored",
  );

  // Staging a deleted file records the deletion.
  commitFile(repo, "b.txt", "b", "add b", now);
  repo.stage(["b.txt"]);
  // Now delete it and stage the deletion.
  removeFile(join(root, "b.txt"));
  assert.deepEqual(repo.stage(["b.txt"]), ["b.txt"]);
});

test("stage expands a folder with nested files, indexed deletions, and bulk exclusions", t => {
  const { root } = freshDir();
  const outside = makeTempDir();
  t.after(() => outside.cleanup());
  const repo = Repository.init(root);
  mkdirSync(join(root, "src", "nested"), { recursive: true });
  mkdirSync(join(root, "src2"));
  commitFile(repo, "src/deleted.txt", "base", "track a file", new Date(0));
  rmSync(join(root, "src", "deleted.txt"));
  writeFileSync(join(root, ".pmvcsignore"), "src/ignored.txt\n");
  writeFileSync(join(root, "src", "ignored.txt"), "ignored");
  writeFileSync(join(root, "src", "nested", "new.txt"), "nested");
  writeFileSync(join(root, "src2", "file.txt"), "sibling");
  writeFileSync(join(outside.root, "external.txt"), "outside");
  symlinkSync(outside.root, join(root, "src", "external"), "junction");
  repo.addLayer("local", new Map([["src/private.txt", { content: Buffer.from("private"), executable: false }]]));
  assert.deepEqual(repo.stage(["src"]), ["src/deleted.txt", "src/nested/new.txt"]);
  assert.deepEqual(repo.readIndex().map(entry => entry.path), ["src/nested/new.txt"]);
  for (const [path, code] of [["src/ignored.txt", "path_ignored"], ["src/external", "path_ignored"], ["src/external/external.txt", "path_ignored"], ["src/private.txt", "layer_excluded"]]) {
    assert.throws(() => repo.stage(["src", path]), { code });
  }
});

test("stage accepts root, trailing separators, absolute folders and mixed selectors", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  mkdirSync(join(root, "src", "nested"), { recursive: true });
  mkdirSync(join(root, "empty"));
  writeFileSync(join(root, "src", "nested", "child"), "nested");
  writeFileSync(join(root, "standalone"), "standalone");
  assert.deepEqual(repo.stage([join("src", "nested") + sep, "standalone"]), ["src/nested/child", "standalone"]);
  writeFileSync(join(root, "src", "next"), "next");
  assert.deepEqual(repo.stage([join(root, "src")]), ["src/next"]);
  writeFileSync(join(root, "last"), "last");
  assert.deepEqual(repo.stage(["."]), ["last"]);
  assert.deepEqual(repo.stage([root, "empty"]), []);
});

test("stage refuses a directly named ignored or protected folder", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "src", "ignored"), { recursive: true });
  mkdirSync(join(root, "src", "children"));
  mkdirSync(join(root, ".agents", "pm", "runtime"), { recursive: true });
  writeFileSync(join(root, ".pmvcsignore"), "src/ignored/\nsrc/children/*\n");
  writeFileSync(join(root, "src", "ignored", "leaf"), "ignored");
  writeFileSync(join(root, "src", "children", "leaf"), "ignored child");
  for (const selector of [".git", ".pmvcs", "src/ignored", ".agents/pm/runtime"]) {
    assert.throws(() => repo.stage(["src", selector]), { code: "path_ignored" });
    assert.deepEqual(repo.readIndex(), []);
  }
  assert.deepEqual(repo.stage(["src", "src/children"]), []);
});

test("stage uses the walk's ignore exceptions for a named folder", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  mkdirSync(join(root, "src/generated"), { recursive: true });
  writeFileSync(join(root, ".pmvcsignore"), "src/generated/\n!src/generated/keep.txt\n");
  writeFileSync(join(root, "src/generated/keep.txt"), "keep");
  writeFileSync(join(root, "src/generated/drop.txt"), "drop");
  assert.deepEqual(repo.stage(["src/generated"]), ["src/generated/keep.txt"]);
});

test("stage refuses named tool folders at any depth", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  for (const path of ["deep/.git", "deep/node_modules"]) {
    mkdirSync(join(root, path), { recursive: true });
    assert.throws(() => repo.stage([path]), { code: "path_ignored" });
  }
});

test("stage a missing indexed folder leaves its regular file ancestor alone", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  mkdirSync(join(root, "a", "b"), { recursive: true });
  writeFileSync(join(root, "a", "b", "leaf"), "indexed");
  repo.stage(["a"]);
  rmSync(join(root, "a"), { recursive: true });
  writeFileSync(join(root, "a"), "replacement outside the selector");
  assert.deepEqual(repo.stage(["a/b"]), ["a/b/leaf"]);
  assert.deepEqual(repo.readIndex(), []);
});

test("stage preflights every selector before reading or publishing a working file", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "file"), "not staged");
  const readUnexpectedly = (): never => { throw new Error("read before path preflight"); };
  assert.throws(() => repo.stage(["src", "typo"], readUnexpectedly), {
    code: "path_not_found", message: /"typo".*pm vcs status/,
  });
  assert.throws(() => repo.stage(["src", "../outside"], readUnexpectedly), { code: "path_outside_repo" });
  assert.throws(() => repo.stage([""], readUnexpectedly), { code: "path_outside_repo" });
  assert.throws(() => repo.stage(["src"], readUnexpectedly, [{ path: "src", fileId: "a".repeat(32) }]), { code: "invalid_move_intent" });
  assert.deepEqual(repo.readIndex(), []);
});

test("stage expands a missing indexed folder while preserving unrelated and out-of-view paths", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  for (const folder of ["src", "src2", "removed"]) mkdirSync(join(root, folder));
  for (const path of ["src/gone", "src/hidden", "src2/gone", "src2/present", "removed/last"]) writeFileSync(join(root, path), path);
  repo.stage([]);
  repo.commit({ message: "base", author }, new Date(0));
  // Give the new files fresh inodes before unlinking the indexed sources.
  writeFileSync(join(root, "src", "new"), "src2/gone");
  writeFileSync(join(root, "src", "copy"), "src2/present");
  repo.setView(["src/gone", "src/new", "src/copy", "src2/**", "removed/**"]);
  rmSync(join(root, "src", "gone"));
  rmSync(join(root, "src2", "gone"));
  rmSync(join(root, "removed"), { recursive: true });
  writeFileSync(join(root, "src", "hidden"), "private working bytes");
  assert.deepEqual(repo.stage(["src", "removed"]), ["removed/last", "src/copy", "src/gone", "src/new"]);
  const index = repo.readIndex();
  assert.deepEqual(index.map(entry => [entry.path, entry.sparse === true]), [
    ["src/copy", false], ["src/hidden", true], ["src/new", false], ["src2/gone", false], ["src2/present", false],
  ]);
  assert.equal(index[0].copiedFrom, index.at(-1)?.fileId);
});

test("folder staging leaves an inferred move's source outside the selection", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  mkdirSync(join(root, "src"));
  commitFile(repo, "old", "move", "base", new Date(0));
  const original = repo.readIndex()[0];
  renameSync(join(root, "old"), join(root, "src/moved"));
  assert.deepEqual(repo.stage(["src", "src/moved"]), ["src/moved"]);
  const [outside, added] = repo.readIndex();
  assert.deepEqual(outside, original);
  assert.notEqual(added.fileId, original.fileId);
});

test("staging a folder with 2,000 files captures each file once", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  mkdirSync(join(root, "src"));
  for (let index = 0; index < 2_000; index++) writeFileSync(join(root, "src", String(index)), String(index));
  const reads = new Set<string>();
  const staged = repo.stage(["src", "src/0"], (workingRoot, path, now, expected) => {
    assert.equal(reads.has(path), false, path);
    reads.add(path);
    return readWorkingFile(workingRoot, path, now, expected);
  });
  assert.equal(reads.size, 2_000);
  assert.deepEqual(staged, [...reads].sort());
});

test("stage replaces an indexed file with its directory's child", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const path = join(root, "a");
  writeFileSync(path, "old file");
  repo.stage([]);

  rmSync(path);
  mkdirSync(path);
  writeFileSync(join(path, "b"), "new child");

  assert.deepEqual(repo.stage([]), ["a", "a/b"]);
  const entries = repo.readIndex();
  assert.deepEqual(entries.map(entry => entry.path), ["a/b"]);
  assert.deepEqual(repo.objects.read(entries[0].id).payload, Buffer.from("new child"));
});

test("stage replaces the children of a directory with the file that took its place", () => {
  for (const selection of [[], ["."], ["a"]]) {
    const { root } = freshDir();
    const repo = Repository.init(root);
    const path = join(root, "a");
    mkdirSync(path);
    writeFileSync(join(path, "b"), "old child");
    repo.stage([]);

    rmSync(path, { recursive: true });
    writeFileSync(path, "new file");
    writeFileSync(join(root, "other"), "unrelated edit");

    assert.deepEqual(repo.stage(selection).sort(), ["a", "a/b", ...(selection[0] === "a" ? [] : ["other"])]);
    const revision = repo.commit({ message: "Replace the directory", author }, new Date(0));
    const tree = flattenTree(repo.objects, readCommit(repo.objects, revision).tree);
    assert.deepEqual([...tree.keys()].sort(), selection[0] === "a" ? ["a"] : ["a", "other"]);
  }
});

test("a child that the view hides behind a file is not the source of a move", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  mkdirSync(join(root, "a"));
  const revision = commitFile(repo, "a/old", "same bytes", "Track child", new Date(0));
  const entry = flattenTree(repo.objects, readCommit(repo.objects, revision).tree).get("a/old");
  repo.setView(["a/old"]);
  rmSync(join(root, "a"), { recursive: true });
  writeFileSync(join(root, "a"), "file outside the view");
  writeFileSync(join(root, "copy"), "same bytes");

  assert.deepEqual(repo.stage([".", "copy"]), ["copy"]);
  const next = repo.commit({ message: "Add a copy", author }, new Date(0));
  const tree = flattenTree(repo.objects, readCommit(repo.objects, next).tree);
  assert.deepEqual([...tree.keys()].sort(), ["a/old", "copy"]);
  assert.deepEqual(tree.get("a/old"), entry);
  assert.notEqual(tree.get("copy")?.fileId, entry?.fileId);
});

test("named add replaces an indexed file with its directory's child", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const path = join(root, "a");
  writeFileSync(path, "old file");
  repo.stage([]);

  rmSync(path);
  mkdirSync(path);
  writeFileSync(join(path, "b"), "new child");

  assert.deepEqual(repo.stage(["a"]), ["a", "a/b"]);
  const entries = repo.readIndex();
  assert.deepEqual(entries.map(entry => entry.path), ["a/b"]);
  assert.deepEqual(repo.objects.read(entries[0].id).payload, Buffer.from("new child"));
});

test("named add replaces indexed directory descendants with a regular file", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const path = join(root, "a");
  mkdirSync(path);
  writeFileSync(join(path, "b"), "old child");
  repo.stage([]);
  const before = repo.readIndex()[0];

  rmSync(path, { recursive: true });
  writeFileSync(path, "old child");

  assert.deepEqual(repo.stage(["a"]), ["a", "a/b"]);
  const entries = repo.readIndex();
  assert.deepEqual(entries.map(entry => entry.path), ["a"]);
  assert.equal(entries[0].fileId, before.fileId);
});

test("named add replaces a legacy tracker directory and commits its ignored deletions", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const folder = ".agents/pm";
  const runtime = `${folder}/runtime/context-usage.jsonl`;
  const item = `${folder}/tasks/old.toon`;
  mkdirSync(join(root, folder), { recursive: true });
  const id = repo.objects.write("blob", Buffer.from("legacy bytes"));
  repo.writeIndex([runtime, item].map(path => ({ path, id, mode: "100644" })));
  repo.commit({ message: "Legacy tracker directory", author }, new Date(0));
  rmSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, folder), "replacement");
  assert.deepEqual(repo.stage([folder]), [folder, runtime, item]);
  assert.deepEqual(repo.readIndex().map(entry => entry.path), [folder]);
  repo.commit({ message: "Replace tracker directory", author }, new Date(1000));
  assert.equal(repo.verify().verification.status, "verified");
});

for (const protection of ["sparse", "layer", "denied"] as const) {
  test(`folder staging preserves a ${protection} descendant even when a file replaces its folder`, () => {
    const { root } = freshDir();
    const repo = Repository.init(root);
    const now = new Date(0);
    const hidden = "a/hidden";
    mkdirSync(join(root, "a"));
    const base = commitFile(repo, hidden, "hidden base", "Track hidden path", now);
    const expected = flattenTree(repo.objects, readCommit(repo.objects, base).tree).get(hidden);
    if (protection === "sparse") repo.setView(["a", "a/visible", "source"]);
    else if (protection === "layer") repo.addLayer("local", new Map([[hidden, { content: Buffer.from("private overlay"), executable: false }]]));
    else {
      repo.setAuthority("fixture", "read-fixture", "erase-fixture");
      repo.obliterate(hidden, "erase-fixture", "fixture-erasure", now);
      assert.throws(() => repo.stage([hidden]), { code: "file_obliterated" });
    }

    mkdirSync(join(root, "a"), { recursive: true });
    writeFileSync(join(root, "a/visible"), "visible change");
    assert.deepEqual(repo.stage(["a"]), ["a/visible"]);
    const edited = repo.commit({ message: "Stage visible change", author }, now);
    assert.deepEqual(flattenTree(repo.objects, readCommit(repo.objects, edited).tree).get(hidden), expected);

    rmSync(join(root, "a"), { recursive: true });
    writeFileSync(join(root, "a"), "replacement leaf");
    writeFileSync(join(root, "source"), "independent change");
    if (protection === "denied") {
      const id = repo.readIndex().find(entry => entry.path === "a/visible")!.id;
      repo.writeIndex([...repo.readIndex(), { path: "source", id, mode: "100644" }]);
    }
    const before = repo.readIndex();
    if (protection === "sparse") {
      writeFileSync(join(root, ".pmvcsignore"), "a\n");
      assert.throws(() => repo.stage(["a"]), { code: "path_ignored" });
      assert.deepEqual(repo.readIndex(), before);
      rmSync(join(root, ".pmvcsignore"));
    }
    for (const paths of [["source", "a"], ["."]]) {
      assert.throws(() => repo.stage(paths, () => { throw new Error("read before replacement preflight"); }), {
        code: "replacement_blocked", message: /"a\/hidden".*Select a different destination/,
      });
      assert.deepEqual(repo.readIndex(), before);
    }
    repo.stage(["source"]);
    const next = repo.commit({ message: "Commit independent change", author }, now);
    assert.deepEqual(flattenTree(repo.objects, readCommit(repo.objects, next).tree).get(hidden), expected);
    assert.equal(repo.verify().verification.status, "verified");
    if (protection === "sparse") {
      repo.setView(["a/visible", "source"]);
      writeFileSync(join(root, "a"), "out-of-view replacement");
      assert.deepEqual(repo.stage(["."]), []);
    }
  });
}

test("stage infers a move into a selected folder from a replaced directory", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  mkdirSync(join(root, "a"));
  mkdirSync(join(root, "b"));
  commitFile(repo, "a/old", "move me", "Track source", new Date(0));
  const original = repo.readIndex()[0];
  renameSync(join(root, "a/old"), join(root, "b/old"));
  rmSync(join(root, "a"), { recursive: true });
  writeFileSync(join(root, "a"), "new file");
  assert.deepEqual(repo.stage(["a", "b"]), ["a", "a/old", "b/old"]);
  assert.equal(repo.readIndex().find(entry => entry.path === "b/old")?.fileId, original.fileId);
});

test("stage refuses nested files when the indexed ancestor is outside the view", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  commitFile(repo, "a", "indexed ancestor", "Track ancestor", new Date(0));
  repo.setView(["a/visible"]);
  mkdirSync(join(root, "a"));
  writeFileSync(join(root, "a/visible"), "visible child");
  const before = repo.readIndex();
  assert.throws(() => repo.stage(["a"]), { code: "replacement_blocked", message: /"a\/visible".*"a"/ });
  assert.deepEqual(repo.readIndex(), before);
});

test("named add stages an existing out-of-view file that folder and whole-tree adds skip", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  mkdirSync(join(root, "visible"));
  mkdirSync(join(root, "outside"));
  commitFile(repo, "visible/base", "visible", "Track visible", new Date(0));
  const base = commitFile(repo, "outside/tracked", "tracked", "Track outside", new Date(0));
  const outsideEntry = flattenTree(repo.objects, readCommit(repo.objects, base).tree).get("outside/tracked");
  repo.setView(["visible/**"]);

  mkdirSync(join(root, "outside"));
  writeFileSync(join(root, "outside/new"), "outside view");
  assert.deepEqual(repo.stage([]), []);
  assert.deepEqual(repo.stage(["outside"]), []);
  assert.deepEqual(repo.stage(["outside/tracked"]), []);
  assert.deepEqual(repo.stage(["outside/new"]), ["outside/new"]);
  const revision = repo.commit({ message: "Stage the named outside file", author }, new Date(0));
  const entries = flattenTree(repo.objects, readCommit(repo.objects, revision).tree);
  assert.deepEqual(entries.get("outside/tracked"), outsideEntry);
  assert.ok(entries.has("outside/new"));
});

test("stage replaces a file with symlink target text and preserves its FileId", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const path = join(root, "a");
  writeFileSync(path, "old file");
  repo.stage([]);
  const previous = repo.readIndex()[0];

  rmSync(path);
  symlinkSync("absent-target", path);

  assert.deepEqual(repo.stage([]), ["a"]);
  const entries = repo.readIndex();
  assert.deepEqual(entries.map(entry => entry.path), ["a"]);
  assert.equal(entries[0].fileId, previous.fileId);
  assert.equal(entries[0].mode, "100644");
  assert.deepEqual(repo.objects.read(entries[0].id).payload, Buffer.from("absent-target"));
});

test("stage skips content work for a stable cached index entry", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  writeFileSync(join(root, "stable.txt"), "stable\n");
  assert.deepEqual(repo.stage(["stable.txt"]), ["stable.txt"]);
  const cached = repo.readIndex()[0];
  assert.ok(cached?.stat);
  const newest = cached.stat.ctimeNs > cached.stat.mtimeNs ? cached.stat.ctimeNs : cached.stat.mtimeNs;
  repo.writeIndex([{ ...cached, stat: { ...cached.stat, observedAtNs: newest + RACY_WINDOW_NS } }]);
  const actualNow = Date.now;
  Date.now = () => actualNow() + Number((RACY_WINDOW_NS * 2n) / 1_000_000n) + 1_000;
  try {
    assert.deepEqual(repo.stage(["stable.txt"], () => {
      throw new Error("content reader must not run for a stable cache hit");
    }), []);
  } finally {
    Date.now = actualNow;
  }

  writeFileSync(join(root, "changing.txt"), "changing");
  assert.deepEqual(repo.stage(["changing.txt"], () => ({
    content: Buffer.from("changing"),
    executable: false,
  })), ["changing.txt"]);
  assert.equal(repo.readIndex().find((entry) => entry.path === "changing.txt")?.stat, undefined);
});

test("status safely warms a materialized cache and never overwrites a concurrent stage", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  writeFileSync(join(root, "large.bin"), "base");
  writeFileSync(join(root, "stable.txt"), "stable");
  repo.stage([]);
  const base = repo.commit({ message: "base\n", author }, new Date(0));
  repo.createBranch("base", base, new Date(1));
  commitFile(repo, "large.bin", "main", "main", new Date(2));
  repo.switchTo("base", new Date(3));
  assert.equal(repo.readIndex().find((entry) => entry.path === "large.bin")?.stat, undefined);

  const file = statSync(join(root, "large.bin"), { bigint: true });
  const newest = file.ctimeNs > file.mtimeNs ? file.ctimeNs : file.mtimeNs;
  const stableFile = statSync(join(root, "stable.txt"), { bigint: true });
  const stableNewest = stableFile.ctimeNs > stableFile.mtimeNs ? stableFile.ctimeNs : stableFile.mtimeNs;
  const stableObservedAt = stableNewest + RACY_WINDOW_NS;
  repo.writeIndex(repo.readIndex().map((entry) => entry.path === "stable.txt"
    ? { ...entry, stat: {
        size: stableFile.size,
        mtimeNs: stableFile.mtimeNs,
        ctimeNs: stableFile.ctimeNs,
        dev: stableFile.dev,
        ino: stableFile.ino,
        observedAtNs: stableObservedAt,
      } }
    : entry));
  const verifiedAt = (newest > stableObservedAt ? newest : stableObservedAt) + RACY_WINDOW_NS;
  let reads = 0;
  const actualNow = Date.now;
  Date.now = () => Number(verifiedAt / 1_000_000n) + 1;
  try {
    assert.equal(repo.status((workingRoot, path) => {
      reads += 1;
      return readWorkingFile(workingRoot, path, () => verifiedAt);
    }).clean, true);
  } finally {
    Date.now = actualNow;
  }
  assert.equal(reads, 1);
  assert.equal(repo.readIndex().find((entry) => entry.path === "large.bin")?.stat?.observedAtNs, verifiedAt);

  Date.now = () => Number((verifiedAt + RACY_WINDOW_NS) / 1_000_000n) + 1;
  try {
    assert.equal(repo.status(() => {
      throw new Error("content reader must not run after a verified cache refresh");
    }).clean, true);
  } finally {
    Date.now = actualNow;
  }

  repo.switchTo("main", new Date(4));
  repo.switchTo("base", new Date(5));
  const beforeRace = repo.readIndex().find((entry) => entry.path === "large.bin");
  assert.ok(beforeRace);
  assert.equal(beforeRace.stat, undefined);
  let raced = false;
  repo.status((workingRoot, path) => {
    const observed = readWorkingFile(workingRoot, path, () => verifiedAt + RACY_WINDOW_NS * 2n);
    if (!raced) {
      raced = true;
      writeFileSync(join(root, "large.bin"), "concurrent stage");
      repo.stage(["large.bin"]);
    }
    return observed;
  });
  const afterRace = repo.readIndex().find((entry) => entry.path === "large.bin");
  assert.ok(afterRace);
  assert.notEqual(afterRace.id, beforeRace.id);
  assert.equal(readFileSync(join(root, "large.bin"), "utf8"), "concurrent stage");
});

test("index replacement respects the shared exclusive lock", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const lockPath = join(root, CONTROL_DIRECTORY, "index.lock");
  writeFileSync(lockPath, "held");
  assert.throws(
    () => repo.writeIndex([]),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "index_locked",
  );
  rmSync(lockPath);
  repo.writeIndex([]);

  writeFileSync(join(root, "cacheable.txt"), "cacheable");
  repo.stage(["cacheable.txt"]);
  const entry = repo.readIndex()[0];
  assert.ok(entry);
  repo.writeIndex([{ ...entry, stat: undefined }]);
  const file = statSync(join(root, "cacheable.txt"), { bigint: true });
  const newest = file.ctimeNs > file.mtimeNs ? file.ctimeNs : file.mtimeNs;
  writeFileSync(lockPath, "concurrent writer");
  assert.doesNotThrow(() => repo.status((workingRoot, path) => readWorkingFile(
    workingRoot,
    path,
    () => newest + RACY_WINDOW_NS,
  )));
  rmSync(lockPath);
  assert.equal(repo.readIndex()[0]?.stat, undefined);

  const indexPath = join(root, CONTROL_DIRECTORY, "index");
  rmSync(indexPath);
  mkdirSync(indexPath);
  assert.throws(() => repo.writeIndex([]));
  assert.deepEqual(readdirSync(join(root, CONTROL_DIRECTORY)).filter((name) => name.endsWith(".tmp")), []);

  rmSync(join(root, CONTROL_DIRECTORY), { recursive: true });
  writeFileSync(join(root, CONTROL_DIRECTORY), "not a directory");
  assert.throws(
    () => repo.writeIndex([]),
    (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOTDIR",
  );
});

test("status reports a clean tree after committing everything", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "a.txt", "a", "first", now);
  repo.stage([]);
  assert.equal(repo.status().clean, true);
});

test("merge reports up_to_date when the target is already an ancestor", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "a.txt", "a", "first", now);
  repo.createBranch("behind", "HEAD", new Date(1));
  // main advances; merging behind into main is up-to-date.
  commitFile(repo, "a.txt", "a2", "advance main", new Date(2));
  const report = repo.merge("behind", { message: "merge\n", author }, new Date(3));
  assert.equal(report.kind, "up_to_date");
});

test("merge fast-forwards when HEAD is an ancestor of the target", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "a.txt", "a", "first", now);
  repo.createBranch("ahead", "HEAD", new Date(1));
  repo.switchTo("ahead", new Date(2));
  const tip = commitFile(repo, "a.txt", "a2", "advance", new Date(3));
  repo.switchTo("main", new Date(4));
  const report = repo.merge("ahead", { message: "merge\n", author }, new Date(5));
  assert.equal(report.kind, "fast_forward");
  assert.equal(report.head, tip);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "a2");
});

test("merge combines disjoint line edits cleanly", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "a.txt", "line1\nline2\nline3\nline4\n", "base", now);

  repo.createBranch("feature", "HEAD", new Date(1));
  repo.switchTo("feature", new Date(2));
  commitFile(repo, "a.txt", "LINE1\nline2\nline3\nline4\n", "edit top", new Date(3));

  repo.switchTo("main", new Date(4));
  commitFile(repo, "a.txt", "line1\nline2\nline3\nLINE4\n", "edit bottom", new Date(5));

  const report = repo.merge("feature", { message: "merge\n", author }, new Date(6));
  assert.equal(report.kind, "merged");
  assert.equal(report.clean, true);
  assert.deepEqual(
    readFileSync(join(root, "a.txt"), "utf8"),
    "LINE1\nline2\nline3\nLINE4\n",
  );
});

test("merge records a content conflict with both sides preserved in the file", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "a.txt", "line1\nline2\n", "base", now);

  repo.createBranch("feature", "HEAD", new Date(1));
  repo.switchTo("feature", new Date(2));
  commitFile(repo, "a.txt", "OURS\nline2\n", "ours edit", new Date(3));

  repo.switchTo("main", new Date(4));
  commitFile(repo, "a.txt", "THEIRS\nline2\n", "theirs edit", new Date(5));

  const report = repo.merge("feature", { message: "merge\n", author }, new Date(6));
  assert.equal(report.clean, false);
  assert.equal(report.conflicts.length, 1);
  assert.equal(report.conflicts[0].reason, "content");
  const merged = readFileSync(join(root, "a.txt"), "utf8");
  assert.ok(merged.includes("<<<<<<<"));
  assert.ok(merged.includes("OURS"));
  assert.ok(merged.includes("======="));
  assert.ok(merged.includes("THEIRS"));
});

test("merge records a mode conflict and a delete/modify conflict", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "a.txt", "base", "base", now);

  // Mode conflict: one side makes it executable, the other edits the content.
  repo.createBranch("exec", "HEAD", new Date(1));
  repo.switchTo("exec", new Date(2));
  // chmod is required: writeFileSync applies its mode only on creation, not on
  // an existing file, so an in-place rewrite would leave the executable bit clear.
  chmodSync(join(root, "a.txt"), 0o755);
  repo.stage(["a.txt"]);
  repo.commit({ message: "make executable\n", author }, new Date(3));

  repo.switchTo("main", new Date(4));
  commitFile(repo, "a.txt", "edited", "edit content", new Date(5));

  const modeReport = repo.merge("exec", { message: "merge\n", author }, new Date(6));
  assert.equal(modeReport.clean, false);
  assert.ok(modeReport.conflicts.some((c) => c.reason === "mode"));

  // Reset and set up a delete/modify: one side deletes, the other edits.
  const { root: root2 } = freshDir();
  const repo2 = Repository.init(root2);
  commitFile(repo2, "a.txt", "base", "base", now);
  repo2.createBranch("del", "HEAD", new Date(1));
  repo2.switchTo("del", new Date(2));
  removeFile(join(root2, "a.txt"));
  repo2.stage(["a.txt"]);
  repo2.commit({ message: "delete\n", author }, new Date(3));
  repo2.switchTo("main", new Date(4));
  commitFile(repo2, "a.txt", "edited", "edit", new Date(5));
  const dmReport = repo2.merge("del", { message: "merge\n", author }, new Date(6));
  assert.equal(dmReport.clean, false);
  assert.ok(dmReport.conflicts.some((c) => c.reason === "content"));
});

test("merge reports independently added identities without aborting", () => {
  // Both branches add the same path with identical content but independent file
  // ids, so the only disagreement is identity — an advisory conflict that keeps
  // one side's content and does not put conflict markers into the tree. A merge
  // whose only conflicts are advisory completes and records the merge commit;
  // only a merge that leaves diff3 markers in a blob stops (see the regression
  // tests for issue #26). Using identical content here isolates the identity
  // case from the marker case so this test keeps exercising what its name says.
  const { root } = freshDir();
  const repo = Repository.init(root);
  repo.commit({ message: "empty base\n", author, allowEmpty: true }, new Date(0));
  repo.createBranch("feature", "HEAD", new Date(1));
  repo.switchTo("feature", new Date(2));
  commitFile(repo, "same.txt", "same content", "feature add", new Date(3));
  repo.switchTo("main", new Date(4));
  commitFile(repo, "same.txt", "same content", "main add", new Date(5));
  const added = repo.merge("feature", { message: "merge additions\n", author }, new Date(6));
  assert.equal(added.kind, "merged");
  assert.ok(added.conflicts.some((conflict) => conflict.reason === "identity"));
});

test("merge reports divergent renames and preserves unique identities", () => {
  const { root: renameRoot } = freshDir();
  const renamed = Repository.init(renameRoot);
  commitFile(renamed, "source.txt", "source", "base", new Date(0));
  const originalId = renamed.readIndex()[0]?.fileId;
  renamed.createBranch("feature", "HEAD", new Date(1));
  renamed.switchTo("feature", new Date(2));
  renameSync(join(renameRoot, "source.txt"), join(renameRoot, "feature.txt"));
  renamed.stage([]);
  renamed.commit({ message: "feature rename\n", author }, new Date(3));
  renamed.switchTo("main", new Date(4));
  renameSync(join(renameRoot, "source.txt"), join(renameRoot, "main.txt"));
  renamed.stage([]);
  renamed.commit({ message: "main rename\n", author }, new Date(5));
  const divergent = renamed.merge("feature", { message: "merge renames\n", author }, new Date(6));
  assert.equal(divergent.kind, "merged");
  assert.ok(divergent.conflicts.some((conflict) => conflict.reason === "identity"));
  const identities = renamed.readIndex().map((entry) => entry.fileId);
  assert.equal(new Set(identities).size, identities.length);
  assert.ok(renamed.readIndex().some((entry) => entry.copiedFrom === originalId));
});

test("two agents doing identical work converge on one commit, with nothing to merge", () => {
  // Content addressing taken to its conclusion. Both branches make the same edit
  // to the same file from the same parent, with the same message and author — so
  // the two commits are byte-identical and hash to ONE id. The branches are not
  // two commits that need reconciling; they are the same commit, and the merge
  // correctly reports that rather than inventing a merge node.
  //
  // This is the strongest form of the property the whole system is built for: two
  // agents that reach the same conclusion independently produce the same history,
  // not a conflict and not a duplicate.
  const { root } = freshDir();
  const repo = Repository.init(root);
  commitFile(repo, "a.txt", "base", "base", new Date(0));

  repo.createBranch("feature", "HEAD", new Date(1));
  repo.switchTo("feature", new Date(2));
  const onFeature = commitFile(repo, "a.txt", "same change", "identical edit", new Date(3));

  repo.switchTo("main", new Date(4));
  const onMain = commitFile(repo, "a.txt", "same change", "identical edit", new Date(5));

  assert.equal(onFeature, onMain, "identical content, parent, message and author must hash to one commit");
  const report = repo.merge("feature", { message: "merge\n", author }, new Date(6));
  assert.equal(report.kind, "up_to_date");
  assert.equal(report.clean, true);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "same change");
});

test("merge takes either side when both made the identical change in distinct commits", () => {
  // The same edit, but genuinely divergent commits — different messages, so
  // different ids. At the tree level the blob ids still match, so the merge is
  // agreement rather than a conflict and no content merge runs.
  const { root } = freshDir();
  const repo = Repository.init(root);
  commitFile(repo, "a.txt", "base", "base", new Date(0));

  repo.createBranch("feature", "HEAD", new Date(1));
  repo.switchTo("feature", new Date(2));
  const onFeature = commitFile(repo, "a.txt", "same change", "edit, described one way", new Date(3));

  repo.switchTo("main", new Date(4));
  const onMain = commitFile(repo, "a.txt", "same change", "edit, described another way", new Date(5));

  assert.notEqual(onFeature, onMain);
  const report = repo.merge("feature", { message: "merge\n", author }, new Date(6));
  assert.equal(report.kind, "merged");
  assert.equal(report.clean, true);
  assert.deepEqual(report.conflicts, []);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "same change");
});

test("merge refuses unrelated histories and an unborn or dirty tree", () => {
  // Two repositories with no shared history.
  const { root: aRoot } = freshDir();
  const a = Repository.init(aRoot);
  const { root: bRoot } = freshDir();
  const b = Repository.init(bRoot);
  const now = new Date(0);
  const aCommit = commitFile(a, "a.txt", "a", "a", now);
  const bCommit = commitFile(b, "b.txt", "b", "b", now);
  // Bring b's commit into a's store by writing it directly, then point a branch at it.
  for (const entry of b.objects.inventory()) a.objects.write(entry.object.type, entry.object.payload);
  a.refs.compareAndSwap("refs/heads/foreign", null, bCommit);

  assert.throws(
    () => a.merge("foreign", { message: "merge\n", author }, new Date(1)),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "unrelated_histories",
  );

  // Unborn head cannot merge.
  const { root: emptyRoot } = freshDir();
  const empty = Repository.init(emptyRoot);
  assert.throws(
    () => empty.merge("anything", { message: "m\n", author }, new Date(1)),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "unborn_head",
  );

  // A dirty worktree cannot merge.
  const { root: dirtyRoot } = freshDir();
  const dirty = Repository.init(dirtyRoot);
  commitFile(dirty, "a.txt", "a", "a", now);
  dirty.createBranch("other", "HEAD", new Date(1));
  dirty.switchTo("other", new Date(2));
  commitFile(dirty, "a.txt", "b", "b", new Date(3));
  dirty.switchTo("main", new Date(4));
  writeFileSync(join(dirtyRoot, "a.txt"), "uncommitted");
  assert.throws(
    () => dirty.merge("other", { message: "m\n", author }, new Date(5)),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "dirty_worktree",
  );
});

test("merge runs with untracked files present, and refuses only when one would be overwritten", () => {
  // Found by driving the engine end to end rather than through its tests. In a
  // real project `vcs merge` refused with `dirty_worktree` while `vcs status`
  // reported staged 0, unstaged 0, untracked 682 - every one of them a pm
  // extension artifact or schema file the repository had never tracked, none of
  // which any merge could mix into anything.
  //
  // The cause was one definition: `clean` folds untracked into cleanliness,
  // which is right for "is this tree fully captured" and wrong as a merge
  // precondition. The consequence is that merge is unusable in any real project,
  // because every working tree carries build output, dependencies or editor
  // state. Git draws the line where this now does: run with untracked files
  // present, refuse only when the incoming tree names one of them.
  const now = new Date(0);
  const { root } = freshDir();
  const repo = Repository.init(root);
  commitFile(repo, "base.txt", "base", "base", now);
  repo.createBranch("other", "HEAD", new Date(1));
  repo.switchTo("other", new Date(2));
  commitFile(repo, "theirs.txt", "theirs", "theirs", new Date(3));
  repo.switchTo("main", new Date(4));
  commitFile(repo, "ours.txt", "ours", "ours", new Date(5));

  // An untracked file the incoming tree does NOT name must not block anything.
  writeFileSync(join(root, "build.log"), "untracked build output");
  const merged = repo.merge("other", { message: "m\n", author }, new Date(6));
  assert.equal(merged.kind, "merged");
  assert.equal(merged.clean, true);
  assert.equal(readFileSync(join(root, "theirs.txt"), "utf8"), "theirs");
  // The untracked file survives the merge untouched.
  assert.equal(readFileSync(join(root, "build.log"), "utf8"), "untracked build output");
});

test("merge refuses when the incoming tree would overwrite an untracked path, and names it", () => {
  const now = new Date(0);
  const { root } = freshDir();
  const repo = Repository.init(root);
  commitFile(repo, "base.txt", "base", "base", now);
  repo.createBranch("other", "HEAD", new Date(1));
  repo.switchTo("other", new Date(2));
  commitFile(repo, "collides.txt", "from the branch", "adds a file", new Date(3));
  repo.switchTo("main", new Date(4));
  commitFile(repo, "ours.txt", "ours", "ours", new Date(5));

  // The same path exists untracked here. Materializing the merge would destroy
  // content no commit records, which is the one case that must still refuse.
  writeFileSync(join(root, "collides.txt"), "unversioned work");
  assert.throws(
    () => repo.merge("other", { message: "m\n", author }, new Date(6)),
    (error: unknown) =>
      error instanceof ObjectStoreError
      && error.code === "untracked_would_be_overwritten"
      // The message must name the path; a generic dirty-tree report sends the
      // reader looking for uncommitted work that does not exist.
      && error.message.includes("collides.txt"),
  );
  // The refusal left the unversioned content alone.
  assert.equal(readFileSync(join(root, "collides.txt"), "utf8"), "unversioned work");
});

test("the overwrite refusal bounds how many colliding paths it lists", () => {
  // A wholly untracked checkout of the incoming tree would otherwise produce an
  // error naming every file in it. Listing them all is unreadable; listing only
  // the first hides how much has to be cleared, so the count is stated and the
  // list is capped.
  const now = new Date(0);
  const { root } = freshDir();
  const repo = Repository.init(root);
  commitFile(repo, "base.txt", "base", "base", now);
  repo.createBranch("other", "HEAD", new Date(1));
  repo.switchTo("other", new Date(2));
  for (let index = 0; index < 12; index += 1) {
    commitFile(repo, `f${index}.txt`, `content ${index}`, `add f${index}`, new Date(3 + index));
  }
  repo.switchTo("main", new Date(20));
  commitFile(repo, "ours.txt", "ours", "ours", new Date(21));
  for (let index = 0; index < 12; index += 1) {
    writeFileSync(join(root, `f${index}.txt`), "unversioned");
  }
  assert.throws(
    () => repo.merge("other", { message: "m\n", author }, new Date(22)),
    (error: unknown) =>
      error instanceof ObjectStoreError
      && error.code === "untracked_would_be_overwritten"
      && error.message.includes("12 untracked path(s)")
      && error.message.includes("(and 2 more)"),
  );
});

test("a directory/file collision with an untracked path refuses before the ref advances", () => {
  // Reported by CodeRabbit as critical, and it was. The first version of the
  // overwrite guard compared exact paths only, so an untracked `dir/local.txt`
  // against an incoming file named `dir` slipped through. `advanceHead` runs
  // before `materializeTree`, so the write then failed with ENOTDIR *after* the
  // ref had moved - leaving HEAD naming a tree the index and working tree do
  // not hold, which is the one state this engine promises never to produce.
  const now = new Date(0);
  const { root } = freshDir();
  const repo = Repository.init(root);
  commitFile(repo, "base.txt", "base", "base", now);
  repo.createBranch("other", "HEAD", new Date(1));
  repo.switchTo("other", new Date(2));
  commitFile(repo, "dir", "incoming holds dir as a FILE", "add dir as a file", new Date(3));
  repo.switchTo("main", new Date(4));
  commitFile(repo, "ours.txt", "ours", "ours", new Date(5));

  mkdirSync(join(root, "dir"), { recursive: true });
  writeFileSync(join(root, "dir", "local.txt"), "unversioned work under a directory");
  const before = repo.refs.resolveHead();
  assert.throws(
    () => repo.merge("other", { message: "m\n", author }, new Date(6)),
    (error: unknown) =>
      error instanceof ObjectStoreError
      && error.code === "untracked_would_be_overwritten"
      && error.message.includes("dir/local.txt"),
  );
  // The ref did not move and the unversioned content is intact.
  assert.equal(repo.refs.resolveHead(), before);
  assert.equal(readFileSync(join(root, "dir", "local.txt"), "utf8"), "unversioned work under a directory");
});

test("a file/directory collision in the other direction refuses too", () => {
  // The mirror of the case above: the working tree holds `dir` as an untracked
  // FILE while the incoming tree holds `dir/nested.txt`. materializeTree would
  // fail with EISDIR rather than ENOTDIR, and after the ref advanced.
  const now = new Date(0);
  const { root } = freshDir();
  const repo = Repository.init(root);
  commitFile(repo, "base.txt", "base", "base", now);
  repo.createBranch("other", "HEAD", new Date(1));
  repo.switchTo("other", new Date(2));
  mkdirSync(join(root, "dir"), { recursive: true });
  commitFile(repo, "dir/nested.txt", "incoming holds dir as a DIRECTORY", "add nested", new Date(3));
  repo.switchTo("main", new Date(4));
  commitFile(repo, "ours.txt", "ours", "ours", new Date(5));

  // Switching back removed dir/nested.txt; the empty directory must go too, so
  // an untracked FILE can take that name.
  rmSync(join(root, "dir"), { recursive: true, force: true });
  writeFileSync(join(root, "dir"), "unversioned file where a directory must go");
  assert.throws(
    () => repo.merge("other", { message: "m\n", author }, new Date(6)),
    (error: unknown) =>
      error instanceof ObjectStoreError
      && error.code === "untracked_would_be_overwritten"
      && error.message.includes("dir"),
  );
  assert.equal(readFileSync(join(root, "dir"), "utf8"), "unversioned file where a directory must go");
});

test("cherry-pick and revert refuse an untracked collision before advancing the ref", () => {
  // Reported by CodeRabbit. Relaxing assertCleanWorktree to ignore untracked
  // paths made merge usable, and left these two commands - which advance the
  // ref BEFORE materializing - able to overwrite an untracked file. The guard
  // has to run between planning and advanceHead, which is why it is a separate
  // check rather than part of the clean-worktree assertion.
  const now = new Date(0);
  const { root } = freshDir();
  const repo = Repository.init(root);
  commitFile(repo, "base.txt", "base", "base", now);
  repo.createBranch("other", "HEAD", new Date(1));
  repo.switchTo("other", new Date(2));
  const picked = commitFile(repo, "picked.txt", "from the branch", "add picked", new Date(3));
  repo.switchTo("main", new Date(4));
  commitFile(repo, "ours.txt", "ours", "ours", new Date(5));

  writeFileSync(join(root, "picked.txt"), "unversioned work");
  const before = repo.refs.resolveHead();
  assert.throws(
    () => repo.cherryPick(picked, author, new Date(6)),
    (error: unknown) =>
      error instanceof ObjectStoreError
      && error.code === "untracked_would_be_overwritten"
      && error.message.includes("picked.txt"),
  );
  assert.equal(repo.refs.resolveHead(), before, "the ref must not have advanced");
  assert.equal(readFileSync(join(root, "picked.txt"), "utf8"), "unversioned work");

  // revert takes the same path: it plans, then advances, then materializes.
  const ourCommit = repo.refs.resolveHead();
  assert.ok(ourCommit !== null);
  rmSync(join(root, "picked.txt"));
  writeFileSync(join(root, "ours.txt.untracked"), "x");
  writeFileSync(join(root, "base.txt.keep"), "y");
  // Reverting our own commit rewrites ours.txt, so make that path untracked-in-conflict.
  rmSync(join(root, "ours.txt"));
  writeFileSync(join(root, "ours.txt"), "unversioned replacement");
  assert.throws(
    () => repo.revert(ourCommit, "revert\n", author, new Date(7)),
    (error: unknown) => error instanceof ObjectStoreError,
  );
});

test("merge still refuses when a tracked file has uncommitted changes", () => {
  const now = new Date(0);
  const { root } = freshDir();
  const repo = Repository.init(root);
  commitFile(repo, "a.txt", "a", "a", now);
  repo.createBranch("other", "HEAD", new Date(1));
  repo.switchTo("other", new Date(2));
  commitFile(repo, "a.txt", "b", "b", new Date(3));
  repo.switchTo("main", new Date(4));
  writeFileSync(join(root, "a.txt"), "uncommitted");
  assert.throws(
    () => repo.merge("other", { message: "m\n", author }, new Date(5)),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "dirty_worktree",
  );
});

test("merge resolves record fields independently when record paths are configured", () => {
  const config: RepositoryConfig = { recordPaths: ["item.toon"], recordPolicy: { fields: { priority: "scalar", tags: "set" } } };
  const { root } = freshDir();
  const repo = Repository.init(root, "main", config);
  const now = new Date(0);
  const write = (doc: object): void => writeFileSync(join(root, "item.toon"), `${JSON.stringify(doc, null, 2)}\n`);

  write({ title: "x", priority: 1, tags: ["a"] });
  repo.stage(["item.toon"]);
  repo.commit({ message: "base\n", author }, now);

  repo.createBranch("feature", "HEAD", new Date(1));
  repo.switchTo("feature", new Date(2));
  write({ title: "x", priority: 1, tags: ["a", "b"] });
  repo.stage(["item.toon"]);
  repo.commit({ message: "add tag b\n", author }, new Date(3));

  repo.switchTo("main", new Date(4));
  write({ title: "renamed", priority: 5, tags: ["a"] });
  repo.stage(["item.toon"]);
  repo.commit({ message: "retile and priority\n", author }, new Date(5));

  // Disjoint field changes (title+priority on main, tags on feature) merge clean.
  const report = repo.merge("feature", { message: "merge\n", author }, new Date(6));
  assert.equal(report.clean, true, JSON.stringify(report.conflicts));
  const merged = JSON.parse(readFileSync(join(root, "item.toon"), "utf8"));
  assert.equal(merged.title, "renamed");
  assert.equal(merged.priority, 5);
  assert.deepEqual(merged.tags, ["a", "b"].sort());
});

test("native PM TOON items stage, materialize and merge per field", () => {
  const config: RepositoryConfig = {
    recordPaths: [".agents/pm/**/*.toon"],
    recordPolicy: { fields: { tags: "set", notes: "sequence", updated_at: "timestamp" } },
  };
  const { root } = freshDir();
  const itemPath = join(root, ".agents", "pm", "tasks", "native-1.toon");
  mkdirSync(dirname(itemPath), { recursive: true });
  const repo = Repository.init(root, "main", config);
  const base: ItemDocument = {
    metadata: {
      id: "native-1",
      title: "Native item",
      description: "A real PM document",
      type: "Task",
      status: "open",
      priority: 2,
      tags: ["base"],
      created_at: "2026-08-01T00:00:00.000Z",
      updated_at: "2026-08-01T00:00:00.000Z",
      author: "acceptance",
    },
    body: "Base body\n",
  };
  const write = (document: ItemDocument): void => {
    writeFileSync(itemPath, serializeItemDocument(document, { format: "toon" }));
  };

  write(base);
  repo.stage([".agents/pm/tasks/native-1.toon"]);
  repo.commit({ message: "base\n", author }, new Date(0));
  repo.createBranch("feature", "HEAD", new Date(1));
  repo.switchTo("feature", new Date(2));
  write({
    ...base,
    metadata: { ...base.metadata, tags: ["base", "feature"], updated_at: "2026-08-01T01:00:00.000Z" },
  });
  repo.stage([".agents/pm/tasks/native-1.toon"]);
  repo.commit({ message: "feature\n", author }, new Date(3));
  repo.switchTo("main", new Date(4));
  write({
    ...base,
    metadata: { ...base.metadata, priority: 1, updated_at: "2026-08-01T02:00:00.000Z" },
  });
  repo.stage([".agents/pm/tasks/native-1.toon"]);
  repo.commit({ message: "main\n", author }, new Date(5));

  const report = repo.merge("feature", { message: "merge\n", author }, new Date(6));
  assert.equal(report.clean, true, JSON.stringify(report.conflicts));
  const merged = parseItemDocument(readFileSync(itemPath, "utf8"), { format: "toon" });
  assert.equal(merged.metadata.priority, 1);
  assert.deepEqual(merged.metadata.tags, ["base", "feature"]);
  assert.equal(merged.metadata.updated_at, "2026-08-01T02:00:00.000Z");
  assert.equal(merged.body, "Base body");
  assert.equal(repo.status().clean, true);
});

test("merge conflicts on a single record field while others still merge", () => {
  const config: RepositoryConfig = { recordPaths: ["item.toon"], recordPolicy: { fields: { priority: "scalar" } } };
  const { root } = freshDir();
  const repo = Repository.init(root, "main", config);
  const now = new Date(0);
  const write = (doc: object): void => writeFileSync(join(root, "item.toon"), `${JSON.stringify(doc, null, 2)}\n`);

  write({ title: "x", priority: 1 });
  repo.stage(["item.toon"]);
  repo.commit({ message: "base\n", author }, now);

  repo.createBranch("feature", "HEAD", new Date(1));
  repo.switchTo("feature", new Date(2));
  // Feature changes only priority, so title can merge clean on the other side.
  write({ title: "x", priority: 9 });
  repo.stage(["item.toon"]);
  repo.commit({ message: "feature\n", author }, new Date(3));

  repo.switchTo("main", new Date(4));
  write({ title: "main-title", priority: 7 });
  repo.stage(["item.toon"]);
  repo.commit({ message: "main\n", author }, new Date(5));

  const report = repo.merge("feature", { message: "merge\n", author }, new Date(6));
  assert.equal(report.clean, false);
  assert.equal(report.conflicts.length, 1);
  assert.equal(report.conflicts[0].reason, "record");
  assert.deepEqual(report.conflicts[0].fields, ["priority"]);
});

test("staging a non-JSON file at a configured record path is refused", () => {
  const config: RepositoryConfig = { recordPaths: ["item.toon"], recordPolicy: {} };
  const { root } = freshDir();
  const repo = Repository.init(root, "main", config);
  writeFileSync(join(root, "item.toon"), "this is not json");
  assert.throws(
    () => repo.stage(["item.toon"]),
    (error: unknown) => error instanceof ObjectStoreError
      && error.code === "malformed_object"
      && error.message.includes("Native item parser: Invalid item metadata"),
  );
});

test("a criss-cross merge builds a virtual base rather than picking one arbitrarily", () => {
  // Build a genuine criss-cross by hand: two merges with swapped parents, so
  // mergeBases returns two minimal bases and repo.merge must recurse to build a
  // virtual base rather than silently picking one.
  const { root } = freshDir();
  const repo = Repository.init(root);
  const store = repo.objects;
  const now = new Date(0);

  const blob = (text: string): ObjectId => store.write("blob", Buffer.from(text));
  const tree = (files: Record<string, string>): ObjectId => {
    const map = new Map<string, { id: ObjectId; mode: "100644" }>();
    for (const [name, content] of Object.entries(files)) map.set(name, { id: blob(content), mode: "100644" });
    return buildTree(store, map);
  };
  const make = (treeId: ObjectId, parents: readonly ObjectId[], message: string): ObjectId => {
    const commit: Commit = { tree: treeId, parents, author, committer: author, message: `${message}\n` };
    return writeCommit(store, commit);
  };

  const rootCommit = make(tree({ "base.txt": "base" }), [], "root");
  const a1 = make(tree({ "base.txt": "base", "a-only.txt": "a" }), [rootCommit], "a1");
  const b1 = make(tree({ "base.txt": "base", "b-only.txt": "b" }), [rootCommit], "b1");
  // Two merges with swapped parents: neither is an ancestor of the other.
  const mA = make(tree({ "base.txt": "base", "a-only.txt": "a", "b-only.txt": "b" }), [a1, b1], "mergeA");
  const mB = make(tree({ "base.txt": "base", "a-only.txt": "a", "b-only.txt": "b", "c-extra.txt": "c" }), [b1, a1], "mergeB");
  // Each side then adds the same file with different content.
  const ours = make(tree({ "base.txt": "base", "a-only.txt": "a", "b-only.txt": "b", "shared.txt": "ours" }), [mA], "ours");
  const theirs = make(tree({ "base.txt": "base", "a-only.txt": "a", "b-only.txt": "b", "c-extra.txt": "c", "shared.txt": "theirs" }), [mB], "theirs");

  // Point HEAD/main at ours, and a feature branch at theirs, then materialise.
  repo.refs.setHeadToRef("refs/heads/main");
  repo.refs.compareAndSwap("refs/heads/main", null, ours);
  repo.refs.compareAndSwap("refs/heads/feature", null, theirs);
  repo.switchTo("main", new Date(1));

  const report: MergeReport = repo.merge("feature", { message: "final merge\n", author }, new Date(2));
  // Two minimal bases were found and combined into a virtual base; the same file
  // added with different content is a genuine conflict.
  assert.ok(report.bases.length >= 2, `expected >=2 bases, got ${report.bases.length}`);
  assert.equal(report.clean, false);
});

test("undo restores the ref and re-materialises the tree", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  const first = commitFile(repo, "a.txt", "a", "first", now);
  const second = commitFile(repo, "a.txt", "ab", "second", new Date(1));

  // Undo the most recent commit: HEAD returns to first and the file reverts.
  repo.undo(null, new Date(2));
  assert.equal(repo.refs.resolveHead(), first);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "a");

  // Redo by undoing the undo: the ref moves forward again (objects are never
  // removed, so the second commit is still reachable).
  repo.undo(null, new Date(3));
  assert.equal(repo.refs.resolveHead(), second);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "ab");
});

test("allReachable lists every commit reachable from any branch or tag", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  const a = commitFile(repo, "a.txt", "a", "a", now);
  repo.createBranch("other", "HEAD", new Date(1));
  repo.switchTo("other", new Date(2));
  const b = commitFile(repo, "b.txt", "b", "b", new Date(3));
  repo.refs.compareAndSwap("refs/tags/v1", null, a);
  assert.deepEqual(repo.allReachable(), [a, b].sort());
});

test("readIndex returns [] for a missing index and throws on a corrupt one", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  // Missing index file: readIndex tolerates it and returns an empty list.
  removeFile(join(root, CONTROL_DIRECTORY, "index"));
  assert.deepEqual(repo.readIndex(), []);

  // A corrupt index line surfaces the corrupt_index error rather than being
  // silently treated as empty.
  writeFileSync(join(root, CONTROL_DIRECTORY, "index"), "garbage line\n");
  assert.throws(
    () => repo.readIndex(),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "corrupt_index",
  );

  rmSync(join(root, CONTROL_DIRECTORY, "index"));
  mkdirSync(join(root, CONTROL_DIRECTORY, "index"));
  assert.throws(
    () => repo.readIndex(),
    (error: unknown) => (error as NodeJS.ErrnoException).code === "EISDIR",
  );
});

test("a commit made on a detached HEAD advances HEAD itself, not a branch", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  const tip = commitFile(repo, "a.txt", "a", "first", now);
  // Switch to a bare commit id detaches HEAD.
  repo.switchTo(tip, new Date(1));
  assert.equal(repo.refs.readHead().kind, "detached");
  const detached = commitFile(repo, "a.txt", "ab", "detached commit", new Date(2));
  // HEAD now points at the new commit directly.
  assert.equal(repo.refs.resolveHead(), detached);
  // Undo restores HEAD to the detached commit's previous value.
  repo.undo(null, new Date(3));
  assert.equal(repo.refs.resolveHead(), tip);
});

test("switch refuses when a dirty file exists only in the current tree and not the target", () => {
  // This exercises the `?.id ?? null` fallback in switchTo's overwrite check:
  // a path present in the current tree but absent from the target tree produces
  // `null` on one side of the comparison rather than a valid object id.
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  // First commit: a.txt only.
  commitFile(repo, "a.txt", "a", "first", now);

  // Create feature branch before b.txt exists on main.
  repo.createBranch("feature", "HEAD", new Date(1));
  // Add b.txt on main: it exists in HEAD's tree but not in feature's tree.
  commitFile(repo, "b.txt", "b", "second", new Date(2));

  // Make b.txt dirty without staging it, so the switch is refused.
  writeFileSync(join(repo.root, "b.txt"), "dirty");

  assert.throws(
    () => repo.switchTo("feature", new Date(3)),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "switch_would_overwrite",
  );
});

/**
 * Removes a file, swallowing missing-file errors.
 *
 * @param path - The file to remove.
 */
function removeFile(path: string): void {
  rmSync(path, { force: true });
}
