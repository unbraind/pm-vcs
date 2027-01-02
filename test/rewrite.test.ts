import "./helpers/isolate-session.ts";
// History rewriting: change identities, descendant replay, and the transactional
// and per-field-merge properties the engine exists to provide.
//
// Every fixture here builds a real repository through the real engine and asserts
// on the objects, refs and working-tree files it leaves behind. Two properties
// are pinned explicitly because they are the reason this slab exists: that two
// agents editing different fields of one record converge across a rebase with no
// conflict and no line merge, and that a rewrite that discovers a conflict
// halfway through changes no ref and no file.

import assert from "node:assert/strict";
import { nativeOutputs } from "../engine/native-outputs.ts";
import { sameUntracked } from "../engine/worktree-mutation.ts";
import { execFileSync } from "node:child_process";
import { testEnvironment } from "./helpers/test-environment.ts";
import { chmodSync, closeSync, copyFileSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { expandPathSelectors } from "../engine/worktree.ts";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { type ObjectId, ObjectStoreError } from "../engine/objects.ts";
import { type Signature, effectiveChangeId, readCommit, writeCommit, writeTree } from "../engine/model.ts";
import { type RepositoryConfig } from "../engine/config.ts";
import { BRANCH_PREFIX } from "../engine/refs.ts";
import { CONTROL_DIRECTORY, Repository, type ResetMode } from "../engine/repo.ts";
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

const author: Signature = { name: "Author", email: "author@local", timestamp: 1_000, timezoneOffsetMinutes: 0 };
const committer: Signature = { name: "Committer", email: "committer@local", timestamp: 9_000, timezoneOffsetMinutes: 0 };

/** Record configuration used by the per-field merge fixtures. */
const recordConfig: RepositoryConfig = {
  recordPaths: ["item.toon"],
  recordPolicy: { fields: { status: "scalar", priority: "scalar", tags: "set" } },
};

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

/**
 * Writes a record file's canonical content.
 *
 * @param root - Repository root.
 * @param doc - The record document.
 */
function writeRecord(root: string, doc: object): void {
  writeFileSync(join(root, "item.toon"), JSON.stringify(doc, null, 2));
}

/**
 * Reads the record file back as parsed JSON.
 *
 * @param root - Repository root.
 * @returns The parsed record.
 */
function readRecord(root: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(root, "item.toon"), "utf8")) as Record<string, unknown>;
}

test("describe preserves the change id, moves the commit, and re-materialises the tree", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "a.txt", "a", "first", now);
  commitFile(repo, "a.txt", "ab", "second", new Date(1));
  const before = repo.log("HEAD")[0];
  const beforeChange = before.changeId;

  repo.describe("HEAD", "reworded\n", committer, new Date(2));

  const after = repo.log("HEAD")[0];
  assert.notEqual(after.id, before.id, "the commit id changes because the message did");
  assert.equal(after.changeId, beforeChange, "the change id is preserved across a describe");
  assert.equal(after.commit.message, "reworded\n");
  assert.equal(after.commit.committer.name, "Committer", "the committer is fresh");
  assert.equal(after.commit.author.name, "Author", "the author is preserved");
  // The working tree re-materialised to the rewritten commit's content.
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "ab");
});

test("describe rewrites an ancestor and moves every descendant branch to its counterpart", () => {
  // Descendant rewriting is the hard part: describing a commit deep in history
  // must replay every descendant so no branch is left pointing at a commit whose
  // ancestry no longer leads to it.
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  const first = commitFile(repo, "a.txt", "a", "first", now);
  commitFile(repo, "a.txt", "ab", "second", new Date(1));
  repo.createBranch("feature", "HEAD", new Date(2));
  commitFile(repo, "a.txt", "abc", "third on main", new Date(3));

  const mainBefore = repo.refs.read("refs/heads/main");
  const featureBefore = repo.refs.read("refs/heads/feature");

  // Describe the oldest commit: every later commit on both branches is replayed.
  repo.describe(first, "reworded root\n", committer, new Date(4));

  const mainAfter = repo.refs.read("refs/heads/main");
  const featureAfter = repo.refs.read("refs/heads/feature");
  assert.notEqual(mainAfter, mainBefore, "main moved to its rewritten tip");
  assert.notEqual(featureAfter, featureBefore, "feature moved to its rewritten tip");
  // first's own change id is preserved on its rewritten counterpart.
  assert.equal(effectiveChangeId(first, readCommit(repo.objects, first)), repo.log("main").at(-1)?.changeId);
  // The rewritten history is still connected: walking from main reaches the
  // rewritten root, not the original one.
  assert.ok(repo.log("main").some((entry) => entry.commit.message === "reworded root\n"));
});

test("rebase replays a range onto a new base, preserving change ids and the author", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "base.txt", "base", "base", now);
  repo.createBranch("feature", "HEAD", new Date(1));
  repo.switchTo("feature", new Date(2));
  const replayed = commitFile(repo, "feat.txt", "feat", "feature work", new Date(3));
  repo.switchTo("main", new Date(4));
  commitFile(repo, "main.txt", "main", "main work", new Date(5));

  repo.rebase("feature", "main", committer, new Date(6));

  repo.switchTo("feature", new Date(7));
  const log = repo.log("HEAD");
  // The replayed commit lands on top of main, keeping both files.
  assert.ok(log.some((entry) => entry.commit.message === "feature work\n"));
  assert.ok(log.some((entry) => entry.commit.message === "main work\n"));
  const replayedEntry = log.find((entry) => entry.commit.message === "feature work\n");
  assert.equal(replayedEntry?.changeId, effectiveChangeId(replayed, readCommit(repo.objects, replayed)));
  assert.equal(replayedEntry?.commit.author.name, "Author");
  assert.equal(replayedEntry?.commit.committer.name, "Committer");
  assert.ok(readFileSync(join(root, "feat.txt"), "utf8") === "feat");
  assert.ok(readFileSync(join(root, "main.txt"), "utf8") === "main");
});

test("rebase onto an already-contained tip is a no-op", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "a.txt", "a", "first", now);
  repo.createBranch("feature", "HEAD", new Date(1));
  commitFile(repo, "a.txt", "ab", "main advance", new Date(2));
  // feature is within main, so there is nothing to replay.
  const mainBefore = repo.refs.read("refs/heads/main");
  repo.rebase("feature", "main", committer, new Date(3));
  assert.equal(repo.refs.read("refs/heads/main"), mainBefore);
});

test("rebase preserves a merge commit's rewritten parent topology", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const base = commitFile(repo, "base.txt", "base", "base", new Date(0));
  repo.createBranch("feature", base, new Date(1));
  repo.createBranch("side", base, new Date(2));

  repo.switchTo("feature", new Date(3));
  commitFile(repo, "feature.txt", "feature", "feature", new Date(4));
  repo.switchTo("side", new Date(5));
  commitFile(repo, "side.txt", "side", "side", new Date(6));
  repo.switchTo("feature", new Date(7));
  const merged = repo.merge("side", { message: "merge side\n", author }, new Date(8));
  assert.equal(merged.kind, "merged");
  assert.equal(readCommit(repo.objects, merged.head).parents.length, 2);

  repo.switchTo("main", new Date(9));
  const mainTip = commitFile(repo, "main.txt", "main", "main", new Date(10));
  repo.rebase("feature", "main", committer, new Date(11));

  const featureTip = repo.refs.read(`${BRANCH_PREFIX}feature`) as ObjectId;
  const rewrittenMerge = readCommit(repo.objects, featureTip);
  assert.equal(rewrittenMerge.parents.length, 2, "the rebased merge keeps both rewritten parents");
  assert.ok(rewrittenMerge.parents.every((parent) => readCommit(repo.objects, parent).parents[0] === mainTip));
  const diff = repo.diff(mainTip, featureTip);
  assert.match(diff, /feature\.txt/);
  assert.match(diff, /side\.txt/);
});

test("rebase attaches an unrelated root commit directly to the new base", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const mainTip = commitFile(repo, "main.txt", "main", "main", new Date(0));
  const blob = repo.objects.write("blob", Buffer.from("root"));
  const tree = writeTree(repo.objects, [{ name: "root.txt", mode: "100644", id: blob }]);
  const unrelated = writeCommit(repo.objects, {
    tree,
    parents: [],
    author,
    committer: author,
    message: "unrelated root\n",
  });
  repo.refs.compareAndSwap(`${BRANCH_PREFIX}feature`, null, unrelated);

  repo.rebase("feature", "main", committer, new Date(1));
  const featureTip = repo.refs.read(`${BRANCH_PREFIX}feature`) as ObjectId;
  const replayed = readCommit(repo.objects, featureTip);
  assert.deepEqual(replayed.parents, [mainTip]);
  assert.match(repo.diff(mainTip, featureTip), /root\.txt/);
});

test("two agents editing different fields of one record converge across a rebase with no conflict", () => {
  // The multi-agent property: agent A and agent B branch from one record and each
  // edit a *different* scalar field. Rebased across each other, both edits survive
  // and there is no conflict — because the merge is per field, not per line.
  const { root } = freshDir();
  const repo = Repository.init(root, "main", recordConfig);
  const now = new Date(0);
  writeRecord(root, { id: "x", status: "open", priority: 1, tags: ["a"] });
  repo.stage(["item.toon"]);
  repo.commit({ message: "base\n", author }, now);

  repo.createBranch("agent-a", "HEAD", new Date(1));
  repo.switchTo("agent-a", new Date(2));
  writeRecord(root, { id: "x", status: "closed", priority: 1, tags: ["a"] });
  repo.stage(["item.toon"]);
  repo.commit({ message: "agent A closes\n", author }, new Date(3));

  repo.switchTo("main", new Date(4));
  writeRecord(root, { id: "x", status: "open", priority: 5, tags: ["a", "b"] });
  repo.stage(["item.toon"]);
  repo.commit({ message: "agent B reprioritises and tags\n", author }, new Date(5));

  // Rebase agent-a onto main: disjoint fields (status vs priority+tags) converge.
  repo.rebase("agent-a", "main", committer, new Date(6));
  repo.switchTo("agent-a", new Date(7));
  const merged = readRecord(root);
  assert.equal(merged.status, "closed", "agent A's status edit survived");
  assert.equal(merged.priority, 5, "agent B's priority edit survived");
  assert.deepEqual(merged.tags, ["a", "b"].sort(), "agent B's tag edit survived");
});

test("a genuine scalar disagreement across a rebase is refused and names the field", () => {
  // The other half of the property: when both sides move the *same* scalar to
  // different values, the rebase refuses and says which field disagreed — rather
  // than picking a side or running a line merge.
  const { root } = freshDir();
  const repo = Repository.init(root, "main", recordConfig);
  const now = new Date(0);
  writeRecord(root, { id: "x", status: "open", priority: 1 });
  repo.stage(["item.toon"]);
  repo.commit({ message: "base\n", author }, now);

  repo.createBranch("agent-a", "HEAD", new Date(1));
  repo.switchTo("agent-a", new Date(2));
  writeRecord(root, { id: "x", status: "closed", priority: 1 });
  repo.stage(["item.toon"]);
  repo.commit({ message: "agent A closes\n", author }, new Date(3));

  repo.switchTo("main", new Date(4));
  writeRecord(root, { id: "x", status: "blocked", priority: 1 });
  repo.stage(["item.toon"]);
  repo.commit({ message: "agent B blocks\n", author }, new Date(5));

  assert.throws(
    () => repo.rebase("agent-a", "main", committer, new Date(6)),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "rewrite_conflict" && /status/.test(error.message),
  );
});

test("a rewrite that conflicts changes no ref and no working-tree file", () => {
  // Transactional: force a conflict mid-rebase and assert every ref and the
  // working tree are byte-identical to before.
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "a.txt", "line\n", "base", now);
  repo.createBranch("feature", "HEAD", new Date(1));
  repo.switchTo("feature", new Date(2));
  commitFile(repo, "a.txt", "feature\n", "feature side", new Date(3));
  repo.switchTo("main", new Date(4));
  commitFile(repo, "a.txt", "main\n", "main side", new Date(5));

  const snapshot = (): { refs: Record<string, string | null>; file: string; index: string } => ({
    refs: {
      main: repo.refs.read("refs/heads/main"),
      feature: repo.refs.read("refs/heads/feature"),
    },
    file: readFileSync(join(root, "a.txt"), "utf8"),
    index: readFileSync(join(repo.controlDirectory, "index"), "utf8"),
  });
  const before = snapshot();

  // A genuine text disagreement on the same line aborts the rebase.
  assert.throws(
    () => repo.rebase("feature", "main", committer, new Date(6)),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "rewrite_conflict",
  );

  const after = snapshot();
  assert.deepEqual(after.refs, before.refs, "no ref moved");
  assert.equal(after.file, before.file, "the working file is untouched");
  assert.equal(after.index, before.index, "the index is untouched");
});

test("squash folds a commit into its first parent, joining messages and keeping the parent's change id", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  const first = commitFile(repo, "a.txt", "a", "first", now);
  const second = commitFile(repo, "b.txt", "b", "second", new Date(1));
  const parentChange = repo.log("HEAD")[1].changeId;

  repo.squash("HEAD", committer, new Date(2));

  const log = repo.log("HEAD");
  assert.equal(log.length, 1, "two commits became one");
  assert.equal(log[0].commit.message, "first\n\nsecond\n", "messages join with a blank line");
  assert.equal(log[0].changeId, parentChange, "the survivor keeps the parent's change id");
  // The survivor carries the combined tree: both files are present.
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "a");
  assert.equal(readFileSync(join(root, "b.txt"), "utf8"), "b");
});

test("squash drops the line ends of the parent's message only at its end", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  commitFile(repo, "a.txt", "a", `first\n\n\nline${"\n".repeat(50_000)}`, new Date(0));
  commitFile(repo, "b.txt", "b", "second", new Date(1));
  repo.squash("HEAD", committer, new Date(2));
  assert.equal(repo.log("HEAD")[0].commit.message, "first\n\n\nline\n\nsecond\n");
});

test("squash reparents the folded commit's descendants to the survivor", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "a.txt", "a", "first", now);
  repo.createBranch("feature", "HEAD", new Date(1));
  repo.switchTo("feature", new Date(2));
  commitFile(repo, "b.txt", "b", "second", new Date(3));
  commitFile(repo, "c.txt", "c", "third", new Date(4));
  const featureBefore = repo.refs.read("refs/heads/feature");

  // Squash the second commit (which has a descendant) into the first.
  repo.squash(repo.log("HEAD")[1].id, committer, new Date(5));

  const featureAfter = repo.refs.read("refs/heads/feature");
  assert.notEqual(featureAfter, featureBefore);
  // feature's tip is the replayed descendant, still carrying the third commit's
  // message, now parented to the survivor.
  const log = repo.log("feature");
  assert.equal(log[0].commit.message, "third\n");
  assert.equal(log.length, 2);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "a");
  assert.equal(readFileSync(join(root, "c.txt"), "utf8"), "c");
});

test("squash refuses a root commit, which has no parent to fold into", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  commitFile(repo, "a.txt", "a", "only", new Date(0));
  assert.throws(
    () => repo.squash("HEAD", committer, new Date(1)),
    (error: unknown) => error instanceof ObjectStoreError
      && error.code === "empty_squash"
      && /has no first parent/.test(error.message),
  );
});

test("split replaces one commit with two, the first keeping the change id and the second getting a fresh one", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "base.txt", "base", "base", now);
  // One commit that changes two files, so the split has something to divide.
  writeFileSync(join(root, "x.txt"), "x");
  writeFileSync(join(root, "y.txt"), "y");
  repo.stage(["x.txt", "y.txt"]);
  repo.commit({ message: "two changes\n", author }, new Date(1));
  const originalChange = repo.log("HEAD")[0].changeId;

  repo.split("HEAD", ["x.txt"], committer, new Date(2));

  const log = repo.log("HEAD");
  // base, then the two halves.
  assert.equal(log.length, 3);
  // The first half (parent of the second) keeps the original change id.
  assert.equal(log[1].changeId, originalChange);
  // The second half has a fresh change id, distinct from the original.
  assert.notEqual(log[0].changeId, originalChange);
  // The split is by path: x.txt's change and y.txt's change landed separately.
  assert.equal(readFileSync(join(root, "x.txt"), "utf8"), "x");
  assert.equal(readFileSync(join(root, "y.txt"), "utf8"), "y");
  // The second half's parent is the first half.
  assert.equal(log[0].commit.parents[0], log[1].id);
});

test("split refuses when the named paths carry none of the commit's changes", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "base.txt", "base", "base", now);
  commitFile(repo, "x.txt", "x", "x", new Date(1));
  assert.throws(
    () => repo.split("HEAD", ["nonexistent.txt"], committer, new Date(2)),
    (error: unknown) => error instanceof ObjectStoreError
      && error.code === "empty_split"
      && /would leave the first commit empty/.test(error.message)
      && /x\.txt/.test(error.message),
  );
});

test("split refuses when every change matches the named paths, leaving the remainder empty", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "base.txt", "base", "base", now);
  commitFile(repo, "x.txt", "x", "x", new Date(1));
  // Every change the commit made is to x.txt, so the second half would be empty.
  // Reported as empty_split rather than rewrite_conflict: nothing disagreed, the
  // arguments simply do not describe a split, and a conflict's remediation ("resolve
  // the listed paths") is advice nobody can act on here.
  assert.throws(
    () => repo.split("HEAD", ["x.txt"], committer, new Date(2)),
    (error: unknown) => error instanceof ObjectStoreError
      && error.code === "empty_split"
      && /every path the commit changes/.test(error.message),
  );
});

test("cherry-pick applies a change onto HEAD with a new change id and the original message", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "a.txt", "a", "base", now);
  repo.createBranch("feature", "HEAD", new Date(1));
  repo.switchTo("feature", new Date(2));
  const picked = commitFile(repo, "a.txt", "a\nfeature\n", "feature change", new Date(3));
  repo.switchTo("main", new Date(4));

  const newCommit = repo.cherryPick("feature", committer, new Date(5));

  assert.notEqual(newCommit, picked, "a cherry-pick is a distinct commit");
  assert.notEqual(effectiveChangeId(newCommit, readCommit(repo.objects, newCommit)), effectiveChangeId(picked, readCommit(repo.objects, picked)), "a new change id");
  assert.equal(repo.log("HEAD")[0].commit.message, "feature change\n", "the message is preserved");
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "a\nfeature\n");
});

test("cherry-pick refuses when the change does not apply cleanly", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "a.txt", "line\n", "base", now);
  repo.createBranch("feature", "HEAD", new Date(1));
  repo.switchTo("feature", new Date(2));
  commitFile(repo, "a.txt", "feature\n", "feature side", new Date(3));
  repo.switchTo("main", new Date(4));
  commitFile(repo, "a.txt", "main\n", "main side", new Date(5));
  assert.throws(
    () => repo.cherryPick("feature", committer, new Date(6)),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "rewrite_conflict",
  );
});

test("revert applies the inverse of a commit's change onto HEAD", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "a.txt", "a", "base", now);
  commitFile(repo, "a.txt", "ab", "extend", new Date(1));

  repo.revert("HEAD", "undo the extension\n", committer, new Date(2));

  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "a", "the change was inverted");
  assert.equal(repo.log("HEAD")[0].commit.message, "undo the extension\n");
});

test("revert refuses when the inverse does not apply cleanly", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "a.txt", "base\n", "base", now);
  repo.createBranch("feature", "HEAD", new Date(1));
  repo.switchTo("feature", new Date(2));
  commitFile(repo, "a.txt", "feature\n", "feature", new Date(3));
  repo.switchTo("main", new Date(4));
  commitFile(repo, "a.txt", "main\n", "main", new Date(5));
  // Reverting the feature commit onto main: HEAD changed the same line.
  assert.throws(
    () => repo.revert("feature", "undo\n", committer, new Date(6)),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "rewrite_conflict",
  );
});

test("reset soft moves only the branch; mixed rewrites the index; hard rewrites the tree", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  const first = commitFile(repo, "a.txt", "a", "first", now);
  commitFile(repo, "a.txt", "ab", "second", new Date(1));

  // soft: branch moves back to first; index and worktree keep "ab".
  repo.reset(first, "soft", new Date(2));
  assert.equal(repo.refs.resolveHead(), first);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "ab", "soft leaves the working tree");
  assert.equal(repo.readIndex()[0].id, repo.objects.write("blob", Buffer.from("ab")), "soft leaves the index");

  // mixed: branch moves and the index is rewritten to first's tree; worktree stays.
  commitFile(repo, "a.txt", "ab", "second again", new Date(3));
  repo.reset(first, "mixed" as ResetMode, new Date(4));
  assert.equal(repo.refs.resolveHead(), first);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "ab", "mixed leaves the working tree");
  assert.equal(repo.readIndex()[0].id, repo.objects.write("blob", Buffer.from("a")), "mixed rewrites the index");

  // hard: branch, index and worktree all move to first.
  commitFile(repo, "a.txt", "ab", "third", new Date(5));
  repo.reset(first, "hard", new Date(6));
  assert.equal(repo.refs.resolveHead(), first);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "a", "hard rewrites the working tree");
});

test("reset on an unborn head is refused", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  assert.throws(
    () => repo.reset("HEAD", "soft", new Date(0)),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "unborn_head",
  );
});

test("hard reset refuses before moving HEAD when untracked data would be lost", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const first = commitFile(repo, "tracked.txt", "one", "first", new Date(0));
  const second = commitFile(repo, "tracked.txt", "two", "second", new Date(1));
  writeFileSync(join(root, "untracked.txt"), "irreplaceable");

  assert.throws(
    () => repo.reset(first, "hard", new Date(2)),
    (error: unknown) => error instanceof ObjectStoreError
      && error.code === "reset_would_discard_untracked"
      && /untracked\.txt/.test(error.message),
  );
  assert.equal(repo.refs.resolveHead(), second);
  assert.equal(readFileSync(join(root, "tracked.txt"), "utf8"), "two");
  assert.equal(readFileSync(join(root, "untracked.txt"), "utf8"), "irreplaceable");
});

test("restore copies named paths from a revision into the index and working tree", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "a.txt", "original", "first", now);
  const first = repo.refs.resolveHead() as ObjectId;
  commitFile(repo, "a.txt", "changed", "second", new Date(1));

  const restored = repo.restore(["a.txt"], first);
  assert.deepEqual(restored, ["a.txt"]);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "original", "the working file is restored");
  assert.equal(repo.readIndex()[0].id, repo.objects.write("blob", Buffer.from("original")), "the index is restored");
});

test("restore removes a path that the revision does not carry", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "a.txt", "a", "first", now);
  const first = repo.refs.resolveHead() as ObjectId;
  commitFile(repo, "b.txt", "b", "add b", new Date(1));

  repo.restore(["b.txt"], first);
  assert.throws(() => readFileSync(join(root, "b.txt"), "utf8"), "the added file is removed");
  assert.equal(repo.readIndex().find((entry) => entry.path === "b.txt"), undefined, "and dropped from the index");
});

test("restore refuses a folder with only untracked files without deleting them", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  commitFile(repo, "tracked.txt", "tracked", "base", new Date(0));
  mkdirSync(join(root, "untracked-dir"));
  const bytes = Buffer.from([0, 255, 13, 10]);
  writeFileSync(join(root, "untracked-dir", "keep.txt"), bytes);

  assert.throws(
    () => repo.restore(["untracked-dir"], "HEAD"),
    (error: unknown) => error instanceof ObjectStoreError
      && error.code === "path_not_found",
  );
  assert.deepEqual(readFileSync(join(root, "untracked-dir", "keep.txt")), bytes);
  assert.throws(() => repo.restore(["absent.txt"], "HEAD"), { code: "path_not_found" });
});

test("restore expands a revision-only folder and removes indexed descendants absent from the source", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  mkdirSync(join(root, "docs/deep"), { recursive: true });
  const first = commitFile(repo, "docs/deep/old.txt", "old", "first", new Date(0));
  rmSync(join(root, "docs"), { recursive: true });
  repo.stage(["docs"]);
  repo.commit({ message: "remove folder", author: committer }, new Date(1));
  assert.deepEqual(repo.restore([join(root, "docs")], first), ["docs/deep/old.txt"]);
  assert.equal(readFileSync(join(root, "docs/deep/old.txt"), "utf8"), "old");
  writeFileSync(join(root, "docs/keep.txt"), "untracked");
  assert.deepEqual(repo.restore(["docs/"], "HEAD"), ["docs/deep/old.txt"]);
  assert.equal(existsSync(join(root, "docs/deep/old.txt")), false);
  assert.deepEqual(repo.readIndex(), []);
  assert.equal(readFileSync(join(root, "docs/keep.txt"), "utf8"), "untracked");
});

test("restore preflights every selector and leaves a file blocking a source folder untouched", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  commitFile(repo, "a.txt", "original", "first", new Date(0));
  mkdirSync(join(root, "docs"));
  commitFile(repo, "docs/file.txt", "original", "second", new Date(1));
  rmSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "docs"), "untracked file");
  writeFileSync(join(root, "untracked.txt"), "keep me");
  writeFileSync(join(root, "a.txt"), "working edit");
  repo.stage(["a.txt"]);
  const before = repo.readIndex();
  for (const [path, code] of [["missing", "path_not_found"], ["untracked.txt", "path_not_found"], ["docs", "worktree_path_changed"]]) {
    assert.throws(() => repo.restore(["a.txt", path], "HEAD"), { code, exitCode: 1 });
    assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "working edit");
    assert.deepEqual(repo.readIndex(), before);
  }
  assert.equal(readFileSync(join(root, "docs"), "utf8"), "untracked file");
  assert.equal(readFileSync(join(root, "untracked.txt"), "utf8"), "keep me");
});

test("restore replaces a tracked file with its earlier folder and preserves unrelated children", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  mkdirSync(join(root, "docs"));
  const first = commitFile(repo, "docs/nested", "child", "directory", new Date(0));
  rmSync(join(root, "docs"), { recursive: true });
  commitFile(repo, "docs", "replacement", "file", new Date(1));
  const replacement = repo.readIndex();

  assert.deepEqual(repo.restore(["docs"], first), ["docs", "docs/nested"]);
  assert.equal(readFileSync(join(root, "docs/nested"), "utf8"), "child");
  assert.deepEqual(repo.readIndex().map(entry => entry.path), ["docs/nested"]);

  repo.writeIndex(replacement);
  writeFileSync(join(root, "docs/keep"), "untracked");
  assert.deepEqual(repo.restore(["docs"], first), ["docs", "docs/nested"]);
  assert.equal(readFileSync(join(root, "docs/keep"), "utf8"), "untracked");
  assert.deepEqual(repo.readIndex().map(entry => entry.path), ["docs/nested"]);
});

test("restore root respects the sparse view, ignore rules and protected aliases", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  mkdirSync(join(root, "docs"));
  for (const path of ["docs/file", "docs/ignored", "docs/hidden", "docs/alias"]) writeFileSync(join(root, path), "base");
  repo.stage(["docs"]);
  repo.commit({ message: "base", author: committer }, new Date(0));
  repo.setView(["docs/file", "docs/ignored", "docs/alias"]);
  writeFileSync(join(root, ".pmvcsignore"), "docs/ignored\n");
  rmSync(join(root, "docs/alias"));
  symlinkSync("file", join(root, "docs/alias"));
  for (const path of ["docs/file", "docs/ignored", "docs/hidden"]) writeFileSync(join(root, path), "edit");
  assert.deepEqual(repo.restore(["."], "HEAD"), ["docs/file"]);
  assert.equal(readFileSync(join(root, "docs/file"), "utf8"), "base");
  assert.equal(readFileSync(join(root, "docs/ignored"), "utf8"), "edit");
  assert.equal(readFileSync(join(root, "docs/hidden"), "utf8"), "edit");
  assert.equal(readlinkSync(join(root, "docs/alias")), "file");
});

test("restore refuses a revision leaf when an unselected indexed descendant would overlap it", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const first = commitFile(repo, "docs", "file", "first", new Date(0));
  rmSync(join(root, "docs"));
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, "docs/nested"), "child");
  repo.stage(["docs"]);
  repo.commit({ message: "directory", author: committer }, new Date(1));
  repo.setView(["unrelated"]);
  assert.throws(() => repo.restore(["docs"], first), { code: "replacement_blocked" });
  repo.setView(["docs/**", "docs"]);
  rmSync(join(root, "docs"), { recursive: true });
  assert.deepEqual(repo.restore(["docs"], first), ["docs", "docs/nested"]);
  assert.equal(readFileSync(join(root, "docs"), "utf8"), "file");
  assert.deepEqual(repo.readIndex().map(entry => entry.path), ["docs"]);
});

test("a rewrite applies every affected ref atomically when a later ref is locked", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const first = commitFile(repo, "a.txt", "a", "first", new Date(0));
  commitFile(repo, "b.txt", "b", "second", new Date(1));
  repo.createBranch("a-first", "HEAD", new Date(2));
  repo.createBranch("z-locked", "HEAD", new Date(3));
  const before = new Map(repo.refs.list(BRANCH_PREFIX).map((ref) => [ref.name, ref.target]));
  const operations = repo.operations.read().length;
  writeFileSync(join(root, CONTROL_DIRECTORY, "refs", "heads", "z-locked.lock"), "held");

  assert.throws(
    () => repo.describe(first, "reworded\n", committer, new Date(4)),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "ref_locked",
  );
  assert.deepEqual(new Map(repo.refs.list(BRANCH_PREFIX).map((ref) => [ref.name, ref.target])), before);
  assert.equal(repo.operations.read().length, operations, "a failed transaction records no undo entry");
});

test("every rewrite refuses a dirty working tree before changing anything", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "a.txt", "a", "first", now);
  // Leave an uncommitted change.
  writeFileSync(join(root, "a.txt"), "dirty");
  repo.stage(["a.txt"]);

  for (const op of [
    () => repo.describe("HEAD", "x\n", committer, new Date(1)),
    () => repo.rebase("HEAD", "HEAD", committer, new Date(1)),
    () => repo.squash("HEAD", committer, new Date(1)),
    () => repo.split("HEAD", ["a.txt"], committer, new Date(1)),
    () => repo.cherryPick("HEAD", committer, new Date(1)),
    () => repo.revert("HEAD", "x\n", committer, new Date(1)),
  ]) {
    assert.throws(op, (error: unknown) => error instanceof ObjectStoreError && error.code === "dirty_worktree");
  }
});

test("cherry-pick and revert refuse an unborn head", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  assert.throws(
    () => repo.cherryPick("HEAD", committer, new Date(0)),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "unborn_head",
  );
  assert.throws(
    () => repo.revert("HEAD", "x\n", committer, new Date(0)),
    (error: unknown) => error instanceof ObjectStoreError && error.code === "unborn_head",
  );
});

test("undo reverses a rewrite, restoring the ref and re-materialising the tree", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "a.txt", "a", "first", now);
  const before = repo.refs.resolveHead();
  repo.describe("HEAD", "reworded\n", committer, new Date(1));
  assert.notEqual(repo.refs.resolveHead(), before);

  repo.undo(null, new Date(2));
  assert.equal(repo.refs.resolveHead(), before, "the rewrite's ref move is reversed");
  assert.equal(repo.log("HEAD")[0].commit.message, "first\n", "and the tree re-materialised");
});

test("a rewrite of a detached HEAD moves HEAD itself, recorded for undo", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  const tip = commitFile(repo, "a.txt", "a", "first", now);
  repo.switchTo(tip, new Date(1));
  assert.equal(repo.refs.readHead().kind, "detached");

  repo.describe("HEAD", "reworded\n", committer, new Date(2));
  const detached = repo.refs.readHead();
  assert.equal(detached.kind, "detached");
  assert.notEqual(detached.target, tip);

  // Undo reverses the HEAD move recorded under the literal name "HEAD".
  repo.undo(null, new Date(3));
  assert.equal(repo.refs.resolveHead(), tip);
});

for (const operation of ["describe", "rebase", "squash", "split"] as const) test(`${operation} replays descendants carried only by detached HEAD`, () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const base = commitFile(repo, "base.txt", "base", "base", new Date(0));
  repo.switchTo(base, new Date(1));
  writeFileSync(join(root, "x.txt"), "x");
  writeFileSync(join(root, "y.txt"), "y");
  repo.stage(["x.txt", "y.txt"]);
  const ancestor = repo.commit({ message: "ancestor\n", author }, new Date(2));
  const tip = commitFile(repo, "child.txt", "child", "child", new Date(3));
  const before = readCommit(repo.objects, tip);
  if (operation === "describe") repo.describe(ancestor, "described\n", committer, new Date(4));
  else if (operation === "rebase") repo.rebase(ancestor, base, committer, new Date(4));
  else if (operation === "squash") repo.squash(ancestor, committer, new Date(4));
  else repo.split(ancestor, ["x.txt"], committer, new Date(4));
  const head = repo.refs.readHead();
  assert.equal(head.kind, "detached");
  assert.notEqual(head.target, tip);
  const after = readCommit(repo.objects, head.target!);
  assert.equal(after.tree, before.tree);
  assert.deepEqual(after.author, before.author);
  assert.equal(after.message, before.message);
  assert.deepEqual(after.committer, committer);
  assert.equal(effectiveChangeId(head.target!, after), effectiveChangeId(tip, before));
  const history = repo.log("HEAD");
  assert.equal(history.length, operation === "split" ? 4 : operation === "squash" ? 2 : 3);
  if (operation === "describe") assert.equal(history[1].commit.message, "described\n");
  assert.equal(readFileSync(join(root, "child.txt"), "utf8"), "child");
  repo.undo(null, new Date(5));
  assert.equal(repo.refs.resolveHead(), tip);
  assert.equal(repo.refs.read("refs/heads/main"), base);
});

test("a change id stays stable across a describe and a rebase of the same change", () => {
  // The point of change ids: one stable identity for a change that has been
  // described and then rebased. Each rewrite changes the commit id but not the
  // change id, so `log` can speak of one thing across a rewrite.
  const { root } = freshDir();
  const repo = Repository.init(root);
  const now = new Date(0);
  commitFile(repo, "a.txt", "a", "base", now);
  repo.createBranch("feature", "HEAD", new Date(1));
  repo.switchTo("feature", new Date(2));
  const original = commitFile(repo, "a.txt", "ab", "the change", new Date(3));
  const identity = effectiveChangeId(original, readCommit(repo.objects, original));

  // Describe it: identity preserved.
  repo.describe("HEAD", "the change, described\n", committer, new Date(4));
  assert.equal(repo.log("HEAD")[0].changeId, identity);

  // Rebase onto main after main advances: identity still preserved.
  repo.switchTo("main", new Date(5));
  commitFile(repo, "b.txt", "b", "main advance", new Date(6));
  repo.switchTo("feature", new Date(7));
  repo.rebase("feature", "main", committer, new Date(8));
  assert.equal(repo.log("HEAD")[0].changeId, identity);
  assert.notEqual(repo.log("HEAD")[0].id, original, "the commit id moved");
});

test("record-merging helpers and the shared tree merge are reused by both merge and rebase", () => {
  // A record that conflicts under a real merge names the same field a rebase
  // would name, because both route through the same tree merge. This is the
  // "do not duplicate the records-merge logic" requirement made executable.
  const { root } = freshDir();
  const repo = Repository.init(root, "main", recordConfig);
  const now = new Date(0);
  writeRecord(root, { id: "x", status: "open", priority: 1 });
  repo.stage(["item.toon"]);
  repo.commit({ message: "base\n", author }, now);
  repo.createBranch("feature", "HEAD", new Date(1));
  repo.switchTo("feature", new Date(2));
  writeRecord(root, { id: "x", status: "closed", priority: 1 });
  repo.stage(["item.toon"]);
  repo.commit({ message: "feature\n", author }, new Date(3));
  repo.switchTo("main", new Date(4));
  writeRecord(root, { id: "x", status: "blocked", priority: 1 });
  repo.stage(["item.toon"]);
  repo.commit({ message: "main\n", author }, new Date(5));

  // merge: the conflict is reported on `status` (and left in the worktree).
  const report = repo.merge("feature", { message: "m\n", author }, new Date(6));
  assert.equal(report.clean, false);
  assert.deepEqual(report.conflicts[0].fields, ["status"]);
});

test("a rewrite spanning a diamond visits each ancestor once and orders parents first", () => {
  // The replay order comes from a depth-first walk. A diamond gives two paths to one
  // ancestor, so a walk that did not remember what it had already emitted would emit
  // that ancestor twice — and the second copy would be replayed onto commits that
  // already name the first, which is a corrupt graph rather than a slow one.
  const { root } = freshDir();
  const repo = Repository.init(root);
  const base = commitFile(repo, "base.txt", "base\n", "base", new Date(0));
  repo.createBranch("left", base, new Date(1));
  repo.createBranch("right", base, new Date(2));

  repo.switchTo("left", new Date(3));
  commitFile(repo, "left.txt", "left\n", "left", new Date(4));
  repo.switchTo("right", new Date(5));
  commitFile(repo, "right.txt", "right\n", "right", new Date(6));
  const mergeReport = repo.merge("left", { message: "merge left\n", author }, new Date(7));
  assert.equal(mergeReport.kind, "merged");

  // Rewording the shared base forces both sides and the merge to be replayed.
  const head = repo.describe(base, "reworded base\n", committer, new Date(8));
  assert.ok(head !== null);
  const tip = readCommit(repo.objects, head);
  assert.equal(tip.parents.length, 2, "the merge is still a merge after the replay");
  // Both sides survived, so neither parent was dropped and neither was replayed twice.
  assert.equal(readFileSync(join(root, "left.txt"), "utf8"), "left\n");
  assert.equal(readFileSync(join(root, "right.txt"), "utf8"), "right\n");
  // Every commit in the rewritten range appears exactly once in the new history.
  const walked = new Set<ObjectId>();
  const pending = [head];
  let visits = 0;
  while (pending.length > 0) {
    const id = pending.pop() as ObjectId;
    visits += 1;
    if (walked.has(id)) continue;
    walked.add(id);
    pending.push(...readCommit(repo.objects, id).parents);
  }
  assert.equal(walked.size, 4, "base, left, right, merge");
  assert.ok(visits > walked.size, "the diamond really is a diamond: one commit is reached twice");
});

test("split reports the paths a commit changed when the pattern set is empty", () => {
  // Reachable through the engine even though the command surface requires a pattern,
  // and the message has to name what the commit does change or the caller has nothing
  // to correct.
  const { root } = freshDir();
  const repo = Repository.init(root);
  commitFile(repo, "base.txt", "base\n", "base", new Date(0));
  commitFile(repo, "x.txt", "x\n", "x", new Date(1));
  assert.throws(
    () => repo.split("HEAD", [], committer, new Date(2)),
    (error: unknown) => error instanceof ObjectStoreError
      && error.code === "empty_split"
      && /on no patterns/.test(error.message)
      && /x\.txt/.test(error.message),
  );
});

test("split follows a mode change and a deletion, not only content", () => {
  // A commit that only flips a file's executable bit, or only removes a file, has
  // changed that path. A split that compared content alone would treat the change as
  // absent and then refuse as though the pattern matched nothing.
  const { root } = freshDir();
  const repo = Repository.init(root);
  commitFile(repo, "keep.txt", "keep\n", "keep", new Date(0));
  commitFile(repo, "gone.txt", "gone\n", "gone", new Date(1));
  writeFileSync(join(root, "script.sh"), "#!/bin/sh\n");
  chmodSync(join(root, "script.sh"), 0o755);
  rmSync(join(root, "gone.txt"));
  repo.stage(["script.sh", "gone.txt"]);
  const mixed = repo.commit({ message: "add a script and drop a file\n", author }, new Date(2));

  // Splitting on the deletion puts it alone in the first half, proving a removal counts
  // as a change to that path.
  const head = repo.split(mixed, ["gone.txt"], committer, new Date(3));
  assert.ok(head !== null);
  const second = readCommit(repo.objects, head);
  const first = readCommit(repo.objects, second.parents[0] as ObjectId);
  const firstDiff = repo.diff(first.parents[0] as ObjectId, second.parents[0] as ObjectId);
  assert.match(firstDiff, /gone\.txt/);
  assert.doesNotMatch(firstDiff, /script\.sh/);
  // The final tree is unchanged: the deletion and the new executable both survive.
  assert.equal(existsSync(join(root, "gone.txt")), false);
  assert.equal(statSync(join(root, "script.sh")).mode & 0o100, 0o100, "the executable bit survived the split");
});

test("restore puts an executable file back with its mode", () => {
  // Restoring content without the mode leaves a script that cannot run, which is a
  // failure the file's content gives no hint about.
  const { root } = freshDir();
  const repo = Repository.init(root);
  writeFileSync(join(root, "run.sh"), "#!/bin/sh\necho hi\n");
  chmodSync(join(root, "run.sh"), 0o755);
  repo.stage(["run.sh"]);
  const committed = repo.commit({ message: "add a script\n", author }, new Date(0));

  writeFileSync(join(root, "run.sh"), "mangled\n");
  chmodSync(join(root, "run.sh"), 0o644);
  const restored = repo.restore(["run.sh"], committed);
  assert.deepEqual(restored, ["run.sh"]);
  assert.equal(readFileSync(join(root, "run.sh"), "utf8"), "#!/bin/sh\necho hi\n");
  assert.equal(statSync(join(root, "run.sh")).mode & 0o100, 0o100);
});

test("splitting a root commit merges against nothing, so every path is an addition", () => {
  // A root commit has no first parent, so the replay's base is nothing at all. That is
  // the one case where "the state the change was made against" does not exist.
  const { root } = freshDir();
  const repo = Repository.init(root);
  writeFileSync(join(root, "first.txt"), "first\n");
  writeFileSync(join(root, "second.txt"), "second\n");
  repo.stage(["first.txt", "second.txt"]);
  const rootCommit = repo.commit({ message: "both files at once\n", author }, new Date(0));

  const head = repo.split(rootCommit, ["first.txt"], committer, new Date(1));
  assert.ok(head !== null);
  const second = readCommit(repo.objects, head);
  const first = readCommit(repo.objects, second.parents[0] as ObjectId);
  assert.deepEqual(first.parents, [], "the first half is still a root commit");
  // Both files survive, and the halves carry one each.
  assert.equal(readFileSync(join(root, "first.txt"), "utf8"), "first\n");
  assert.equal(readFileSync(join(root, "second.txt"), "utf8"), "second\n");
  assert.match(repo.diff(second.parents[0] as ObjectId, head), /second\.txt/);
});

test("a commit that only changes a file's mode counts as changing that path", () => {
  // Comparing content alone would treat an executable-bit flip as no change, so a
  // split naming that path would refuse as though the pattern matched nothing — and
  // the lost bit is invisible in every diff of the content.
  const { root } = freshDir();
  const repo = Repository.init(root);
  commitFile(repo, "tool.sh", "#!/bin/sh\n", "add a tool", new Date(0));
  writeFileSync(join(root, "other.txt"), "other\n");
  chmodSync(join(root, "tool.sh"), 0o755);
  repo.stage(["tool.sh", "other.txt"]);
  const mixed = repo.commit({ message: "make it executable and add a file\n", author }, new Date(1));

  // Splitting on the mode-only change succeeds, which is only possible if the mode
  // difference registered as a change.
  const head = repo.split(mixed, ["tool.sh"], committer, new Date(2));
  assert.ok(head !== null);
  assert.equal(statSync(join(root, "tool.sh")).mode & 0o100, 0o100);
  assert.equal(readFileSync(join(root, "other.txt"), "utf8"), "other\n");
  // The first half's tree differs from its parent's, which is what proves the mode
  // change landed there. It cannot be shown through `diff`: a unified diff reports
  // content, and the content is byte-identical — a gap tracked as pm-vcs-pxgl.
  const secondCommit = readCommit(repo.objects, head);
  const firstHalfId = secondCommit.parents[0] as ObjectId;
  const firstHalf = readCommit(repo.objects, firstHalfId);
  const parentTree = readCommit(repo.objects, firstHalf.parents[0] as ObjectId).tree;
  assert.notEqual(firstHalf.tree, parentTree);
  // And the second half carries the other path, so the split really did divide them.
  assert.match(repo.diff(firstHalfId, head), /other\.txt/);
});

test("a mode-only change stays in the unmatched half of a split", () => {
  // The mode comparison must run even when the path does not match the first
  // half's pattern; otherwise the executable bit disappears from the second
  // half's accounting and the split can incorrectly report it as empty.
  const { root } = freshDir();
  const repo = Repository.init(root);
  commitFile(repo, "tool.sh", "#!/bin/sh\n", "add a tool", new Date(0));
  writeFileSync(join(root, "selected.txt"), "selected\n");
  chmodSync(join(root, "tool.sh"), 0o755);
  repo.stage(["selected.txt", "tool.sh"]);
  const mixed = repo.commit({ message: "add a file and make the tool executable\n", author }, new Date(1));

  const head = repo.split(mixed, ["selected.txt"], committer, new Date(2));
  assert.ok(head !== null);
  const second = readCommit(repo.objects, head);
  const first = readCommit(repo.objects, second.parents[0] as ObjectId);
  assert.equal(statSync(join(root, "tool.sh")).mode & 0o100, 0o100);
  assert.match(repo.diff(first.parents[0] as ObjectId, second.parents[0] as ObjectId), /selected\.txt/);
  assert.notEqual(second.tree, first.tree, "the unmatched mode-only change produced the second half");
});

test("rewriting another branch while HEAD is unborn keeps the current checkout empty", () => {
  // A repository can receive a branch through import while its current branch
  // is still unborn. Rewriting that imported branch must move the branch but
  // materialise the current unborn HEAD, not the branch that was rewritten.
  const { root } = freshDir();
  const repo = Repository.init(root);
  const blob = repo.objects.write("blob", Buffer.from("subject\n"));
  const tree = writeTree(repo.objects, [{ name: "subject.txt", mode: "100644", id: blob }]);
  const subject = writeCommit(repo.objects, {
    tree,
    parents: [],
    author,
    committer: author,
    message: "subject\n",
  });
  repo.refs.compareAndSwap(`${BRANCH_PREFIX}subject`, null, subject);

  const result = repo.describe("subject", "rewritten subject\n", committer, new Date(1));
  assert.equal(result, null, "HEAD remains unborn");
  assert.equal(repo.refs.resolveHead(), null);
  assert.notEqual(repo.refs.read(`${BRANCH_PREFIX}subject`), subject, "the other branch moved");
  assert.deepEqual(repo.readIndex(), []);
  assert.equal(existsSync(join(root, "subject.txt")), false);
});

test("mixed reset records an executable target mode in the index", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  writeFileSync(join(root, "run.sh"), "#!/bin/sh\n");
  chmodSync(join(root, "run.sh"), 0o755);
  repo.stage(["run.sh"]);
  const executable = repo.commit({ message: "executable\n", author }, new Date(0));
  chmodSync(join(root, "run.sh"), 0o644);
  repo.stage(["run.sh"]);
  repo.commit({ message: "non executable\n", author }, new Date(1));

  repo.reset(executable, "mixed", new Date(2));
  assert.equal(repo.readIndex().find((entry) => entry.path === "run.sh")?.mode, "100755");
  assert.equal(statSync(join(root, "run.sh")).mode & 0o100, 0, "mixed reset leaves the working file alone");
});

test("a rebase of several commits replays them oldest first and keeps every change id", () => {
  // The range comes from a walk back from the tip, so it arrives newest-first and has
  // to be reordered before replay. A single-commit range never exercises that, which
  // is why this test exists separately: replaying a two-commit range in the wrong
  // order would build the second commit on a parent that does not exist yet.
  const { root } = freshDir();
  const repo = Repository.init(root);
  const base = commitFile(repo, "base.txt", "base\n", "base", new Date(0));
  repo.createBranch("feature", base, new Date(1));
  repo.switchTo("feature", new Date(2));
  const firstId = commitFile(repo, "one.txt", "one\n", "feature one", new Date(3));
  const secondId = commitFile(repo, "two.txt", "two\n", "feature two", new Date(4));
  const firstChange = effectiveChangeId(firstId, readCommit(repo.objects, firstId));
  const secondChange = effectiveChangeId(secondId, readCommit(repo.objects, secondId));

  // main moves on, touching a different path so nothing conflicts.
  repo.switchTo("main", new Date(5));
  const mainTip = commitFile(repo, "main.txt", "main\n", "main moves", new Date(6));

  repo.rebase("feature", "main", committer, new Date(7));
  // The rebase's return value is where HEAD lands, and HEAD is on main here, so the
  // replayed tip has to be read from the branch that moved.
  const featureTip = repo.refs.read(`${BRANCH_PREFIX}feature`) as ObjectId;
  const tip = readCommit(repo.objects, featureTip);
  const parentId = tip.parents[0] as ObjectId;
  const parent = readCommit(repo.objects, parentId);
  assert.deepEqual(parent.parents, [mainTip], "the older commit replayed onto main first");
  assert.equal(tip.message.trim(), "feature two");
  assert.equal(parent.message.trim(), "feature one");
  // Each replayed commit is still the same change it was before the replay.
  assert.equal(effectiveChangeId(featureTip, tip), secondChange);
  assert.equal(effectiveChangeId(parentId, parent), firstChange);
  // Every file is present in the replayed tip's tree, so neither replay dropped its
  // predecessor's content. Checked through the tree rather than the working tree,
  // which still holds main's checkout.
  const flat = repo.diff(mainTip, featureTip);
  assert.match(flat, /one\.txt/);
  assert.match(flat, /two\.txt/);
});

test("restore preflights all implicit untracked collisions and permits identical or explicitly named files", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  mkdirSync(join(root, "src"));
  const names = Array.from({ length: 11 }, (_, i) => `src/file-${String(i).padStart(2, "0")}`);
  for (const path of ["src/anchor", ...names]) writeFileSync(join(root, path), "original");
  repo.stage(["src"]);
  const old = repo.commit({ message: "old", author }, new Date(0));
  for (const path of names) rmSync(join(root, path));
  repo.stage(["src"]);
  repo.commit({ message: "remove eleven", author }, new Date(1));
  for (const path of ["src/anchor", ...names]) writeFileSync(join(root, path), "private bytes");
  const before = repo.readIndex();
  for (const paths of [["src"], undefined]) {
    assert.throws(() => repo.restore(paths, old), {
      code: "restore_would_overwrite_untracked",
      message: new RegExp(`11 untracked.*${names.slice(0, 10).join(", ")}\\. Name.*move`),
    });
    for (const path of ["src/anchor", ...names]) assert.equal(readFileSync(join(root, path), "utf8"), "private bytes");
    assert.deepEqual(repo.readIndex(), before);
  }
  for (const path of names.slice(1)) writeFileSync(join(root, path), "original");
  const inode = statSync(join(root, names[1])).ino;
  assert.deepEqual(repo.restore([names[0], "src", "src"], old), ["src/anchor", ...names]);
  assert.equal(statSync(join(root, names[1])).ino, inode);
  for (const path of ["src/anchor", ...names]) assert.equal(readFileSync(join(root, path), "utf8"), "original");
});

test("a folder restore keeps a file that was created again after its deletion was staged", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/edited"), "original");
  commitFile(repo, "src/again", "original", "base", new Date(0));
  repo.stage(["src"]);
  repo.commit({ message: "both", author }, new Date(1));
  rmSync(join(root, "src/again"));
  repo.stage(["src/again"]);
  writeFileSync(join(root, "src/again"), "new work");
  writeFileSync(join(root, "src/edited"), "edit");

  assert.throws(() => repo.restore(["src"]), { code: "restore_would_overwrite_untracked", message: /1 untracked file: src\/again/ });
  assert.deepEqual(["again", "edited"].map(name => readFileSync(join(root, "src", name), "utf8")), ["new work", "edit"]);
  assert.deepEqual(repo.restore(["src/again", "src"]), ["src/again", "src/edited"]);
  assert.deepEqual(["again", "edited"].map(name => readFileSync(join(root, "src", name), "utf8")), ["original", "original"]);
});

test("a folder restore writes only the files that differ", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const names = ["edited", "mode", "named", "same", "size", "staged"];
  mkdirSync(join(root, "src"));
  for (const name of names) writeFileSync(join(root, "src", name), `original ${name}`);
  repo.stage(["src"]);
  repo.commit({ message: "base", author }, new Date(0));
  const committed = repo.readIndex();
  // "staged" has another version in the index and the committed one in the working tree.
  writeFileSync(join(root, "src/staged"), "other");
  repo.stage(["src/staged"]);
  writeFileSync(join(root, "src/staged"), "original staged");
  writeFileSync(join(root, "src/edited"), "edited text!!!!");
  writeFileSync(join(root, "src/size"), "longer than the original");
  chmodSync(join(root, "src/mode"), 0o755);
  const inodes = () => Object.fromEntries(names.map(name => [name, statSync(join(root, "src", name)).ino]));
  const before = inodes();
  // An open handle keeps the old inode of a replaced file in use, so its number cannot be given to the new file.
  const handles = names.map(name => openSync(join(root, "src", name), "r"));
  try {
    assert.deepEqual(repo.restore(["src", "src/named"]), names.map(name => `src/${name}`));
    const after = inodes();
    const rewritten = names.filter(name => after[name] !== before[name]);
    assert.deepEqual(rewritten, process.platform === "win32" ? ["edited", "named", "size", "staged"] : ["edited", "mode", "named", "size", "staged"]);
  } finally { handles.forEach(closeSync); }
  for (const name of names) assert.equal(readFileSync(join(root, "src", name), "utf8"), `original ${name}`);
  if (process.platform !== "win32") assert.equal(statSync(join(root, "src/mode")).mode & 0o111, 0);
  assert.deepEqual(repo.readIndex().map(({ path, id, mode, fileId }) => ({ path, id, mode, fileId })), committed.map(({ path, id, mode, fileId }) => ({ path, id, mode, fileId })));
  assert.deepEqual(repo.status().unstaged, []);
});

test("a folder restore records the identity of the revision for a file with equal bytes", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  mkdirSync(join(root, "src"));
  const old = commitFile(repo, "src/file", "equal bytes", "first", new Date(0));
  const first = repo.readIndex()[0];
  rmSync(join(root, "src/file"));
  repo.stage(["src"]);
  repo.commit({ message: "removed", author }, new Date(1));
  commitFile(repo, "src/file", "equal bytes", "again", new Date(2));
  const second = repo.readIndex()[0];
  assert.equal(second.id, first.id);
  assert.notEqual(second.fileId, first.fileId);
  repo.restore(["src"], old);
  assert.equal(repo.readIndex()[0].fileId, first.fileId);
  assert.deepEqual(nativeOutputs(repo.controlDirectory).map(output => [output.path, output.fileId]), [["src/file", first.fileId]]);
});

test("a folder restore brings back the copy source of an unchanged file", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  mkdirSync(join(root, "src"));
  commitFile(repo, "src/original", Buffer.from([0, 1, 2]).toString("latin1"), "original", new Date(0));
  copyFileSync(join(root, "src/original"), join(root, "src/copy"));
  repo.stage(["src"]);
  repo.commit({ message: "copy", author }, new Date(1));
  const committed = repo.readIndex().map(({ stat: _stat, ...entry }) => entry);
  assert.ok(committed.some(entry => entry.copiedFrom !== undefined));
  repo.writeIndex(committed.map(({ copiedFrom: _copiedFrom, ...entry }) => entry));
  repo.restore(["src"]);
  assert.deepEqual(repo.readIndex().map(({ stat: _stat, ...entry }) => entry), committed);
});

test("a folder restore refuses an unreadable file with the error of the write", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  mkdirSync(join(root, "src"));
  commitFile(repo, "src/locked", "original", "base", new Date(0));
  const before = repo.readIndex();
  chmodSync(join(root, "src/locked"), 0);
  assert.throws(() => repo.restore(["src"]), { code: "worktree_path_changed" });
  chmodSync(join(root, "src/locked"), 0o644);
  assert.equal(readFileSync(join(root, "src/locked"), "utf8"), "original");
  assert.deepEqual(repo.readIndex(), before);
});

test("restore removes an exact HEAD-only or index-only file absent from the source", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const old = commitFile(repo, "anchor", "original", "base", new Date(0));
  commitFile(repo, "head-only", "tracked", "head", new Date(1));
  rmSync(join(root, "head-only"));
  repo.stage(["head-only"]);
  for (const path of ["head-only", "index-only"]) writeFileSync(join(root, path), path);
  repo.stage(["index-only"]);
  writeFileSync(join(root, "anchor"), "edited");
  const before = repo.readIndex();
  assert.throws(() => repo.restore(["head-only", "index-only", "nowhere"], old), { code: "path_not_found" });
  assert.deepEqual(repo.readIndex(), before);
  for (const path of ["head-only", "index-only"]) assert.equal(readFileSync(join(root, path), "utf8"), path);
  assert.deepEqual(repo.restore(["head-only", "index-only"], old), ["head-only", "index-only"]);
  for (const path of ["head-only", "index-only"]) assert.equal(existsSync(join(root, path)), false);
  assert.deepEqual(repo.readIndex().map(entry => entry.path), ["anchor"]);
  assert.equal(readFileSync(join(root, "anchor"), "utf8"), "edited");
});

test("restore expands an absent indexed file and safely replaces selected on-disk directories", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const file = commitFile(repo, "docs", "historic", "file", new Date(0));
  rmSync(join(root, "docs"));
  mkdirSync(join(root, "docs/nested"), { recursive: true });
  writeFileSync(join(root, "docs/nested/page"), "page");
  repo.stage(["docs"]);
  const folder = repo.commit({ message: "folder", author }, new Date(1));
  writeFileSync(join(root, "docs/nested/local"), "untouched");
  const before = repo.readIndex();
  assert.throws(() => repo.restore(["docs"], file), { code: "replacement_blocked", message: /docs\/nested\/local/ });
  assert.deepEqual(repo.readIndex(), before);
  assert.equal(readFileSync(join(root, "docs/nested/page"), "utf8"), "page");
  assert.equal(readFileSync(join(root, "docs/nested/local"), "utf8"), "untouched");
  rmSync(join(root, "docs/nested/local"));
  assert.deepEqual(repo.restore(["docs"], file), ["docs", "docs/nested/page"]);
  assert.equal(readFileSync(join(root, "docs"), "utf8"), "historic");
  rmSync(join(root, "docs"));
  assert.deepEqual(repo.restore(["docs"], folder), ["docs", "docs/nested/page"]);
  assert.equal(readFileSync(join(root, "docs/nested/page"), "utf8"), "page");
  assert.deepEqual(repo.readIndex().map(entry => entry.path), ["docs/nested/page"]);
});

test("restore named folders honor the same re-included children as add", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  mkdirSync(join(root, "src"));
  for (const name of ["keep", "hidden"]) writeFileSync(join(root, "src", name), "base");
  repo.stage(["src"]);
  repo.commit({ message: "base", author }, new Date(0));
  writeFileSync(join(root, ".pmvcsignore"), "src/**\n!src/keep\n");
  for (const name of ["keep", "hidden"]) writeFileSync(join(root, "src", name), "edit");
  assert.deepEqual(repo.stage(["src"]), ["src/keep"]);
  assert.deepEqual(repo.restore(["src"], "HEAD"), ["src/keep"]);
  assert.equal(readFileSync(join(root, "src/hidden"), "utf8"), "edit");
  assert.equal(readFileSync(join(root, "src/keep"), "utf8"), "base");
  writeFileSync(join(root, ".pmvcsignore"), "src/**\n");
  assert.throws(() => repo.restore(["src"], "HEAD"), { code: "path_ignored" });
  assert.equal(readFileSync(join(root, "src/hidden"), "utf8"), "edit");
});

test("restore selector expansion handles 100,000 distinct named leaves within a wide time budget", () => {
  const { root } = freshDir();
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/0"), "on disk");
  const files = Array.from({ length: 100_000 }, (_, i) => `src/${i}`);
  const start = performance.now();
  const known = new Set(files);
  const repeated = Array.from(expandPathSelectors(root, ["src", "src/", join(root, "src")], known));
  assert.equal(repeated.length, 1);
  assert.equal(Array.from(repeated[0].children ?? []).length, files.length);
  let selected = 0;
  for (const selector of expandPathSelectors(root, files, known)) {
    assert.equal(selector.folder, false);
    selected++;
  }
  assert.equal(selected, files.length);
  assert.ok(performance.now() - start < 30_000, "expanding 100,000 leaves must take less than 30 seconds");
  assert.equal(readFileSync(join(root, "src/0"), "utf8"), "on disk");
});

test("restore preflights a special file before changing an earlier working file", { skip: process.platform === "win32" }, () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  for (const path of ["a", "z"]) writeFileSync(join(root, path), "base");
  repo.stage([]);
  repo.commit({ message: "base", author }, new Date(0));
  writeFileSync(join(root, "a"), "private");
  rmSync(join(root, "z"));
  execFileSync("mkfifo", [join(root, "z")], { env: testEnvironment() });
  const before = repo.readIndex();
  assert.throws(() => repo.restore(["a", "z"]), { code: "worktree_path_changed", message: /"z"/ });
  assert.equal(readFileSync(join(root, "a"), "utf8"), "private");
  assert.ok(statSync(join(root, "z")).isFIFO());
  assert.deepEqual(repo.readIndex(), before);
});

test("restore preserves a tracked file when its replacement subtree is wholly excluded", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  mkdirSync(join(root, "docs"));
  const old = commitFile(repo, "docs/page", "page", "folder", new Date(0));
  rmSync(join(root, "docs"), { recursive: true });
  commitFile(repo, "docs", "file", "replace", new Date(1));
  writeFileSync(join(root, "docs"), "unstaged edit");
  for (const fence of ["ignore", "view"]) {
    if (fence === "view") repo.setView(["docs"]);
    writeFileSync(join(root, ".pmvcsignore"), fence === "ignore" ? "docs/page\n" : "");
    const before = repo.readIndex();
    for (const selector of ["docs", "."]) {
      assert.throws(() => repo.restore([selector], old), { code: "replacement_blocked", message: /docs\/page/ });
      assert.equal(readFileSync(join(root, "docs"), "utf8"), "unstaged edit");
      assert.deepEqual(repo.readIndex(), before);
    }
  }
});

test("restore guards the existing missing-object refusal and reads the replacement payload before deleting edited children", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const old = commitFile(repo, "docs", "historical blob", "file", new Date(0));
  const blob = repo.readIndex()[0].id;
  rmSync(join(root, "docs"));
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, "docs/page"), "page");
  repo.stage(["docs"]);
  writeFileSync(join(root, "docs/page"), "unsaved bytes");
  rmSync(join(repo.controlDirectory, "objects", blob.slice(0, 2), blob.slice(2)));
  const before = repo.readIndex();
  assert.throws(() => repo.restore(["docs"], old), { code: "object_not_found" });
  assert.equal(readFileSync(join(root, "docs/page"), "utf8"), "unsaved bytes");
  assert.deepEqual(repo.readIndex(), before);
});

test("a folder restore refuses an untracked file with equal bytes and another execute bit", { skip: process.platform === "win32" }, () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  mkdirSync(join(root, "src"));
  const path = join(root, "src/run");
  writeFileSync(path, "program", { mode: 0o755 });
  repo.stage(["src"]);
  const old = repo.commit({ message: "tool", author }, new Date(0));
  rmSync(path);
  repo.stage(["src"]);
  repo.commit({ message: "removed", author }, new Date(1));
  writeFileSync(join(root, "local"), "program", { mode: 0o600 });
  linkSync(join(root, "local"), path);
  const { ino, mode } = statSync(path);
  assert.throws(() => repo.restore(["src"], old), { code: "restore_would_overwrite_untracked", message: /src\/run/ });
  assert.deepEqual([statSync(path).ino, statSync(path).mode], [ino, mode]);

  assert.deepEqual(repo.restore(["src/run"], old), ["src/run"]);
  assert.equal(statSync(path).mode & 0o100, 0o100);
  assert.equal(statSync(join(root, "local")).mode, mode);
  assert.equal(repo.readIndex()[0].mode, "100755");
});

test("equal bytes are enough on Windows, which has no execute bit", () => {
  const bytes = Buffer.from("program");
  assert.equal(sameUntracked(bytes, false, bytes, true, "win32"), true);
  assert.equal(sameUntracked(bytes, false, bytes, true, "linux"), false);
  assert.equal(sameUntracked(bytes, true, Buffer.from("other"), true, "linux"), false);
});

test("restore refuses a file replacement over an ignored empty child directory", () => {
  const { root } = freshDir();
  const repo = Repository.init(root);
  const old = commitFile(repo, "docs", "file", "file", new Date(0));
  rmSync(join(root, "docs"));
  mkdirSync(join(root, "docs/local"), { recursive: true });
  writeFileSync(join(root, "docs/page"), "page");
  repo.stage(["docs"]);
  writeFileSync(join(root, ".pmvcsignore"), "docs/local/\n");
  writeFileSync(join(root, "docs/page"), "edit");
  const before = repo.readIndex();
  assert.throws(() => repo.restore(["docs"], old), { code: "replacement_blocked", message: /docs\/local/ });
  assert.ok(statSync(join(root, "docs/local")).isDirectory());
  assert.equal(readFileSync(join(root, "docs/page"), "utf8"), "edit");
  assert.deepEqual(repo.readIndex(), before);
});
