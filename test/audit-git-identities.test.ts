import "./helpers/isolate-session.ts";
import { testEnvironment } from "./helpers/test-environment.ts";
import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, test } from "node:test";
import { pathToFileURL } from "node:url";

import {
  auditGitIdentities,
  collectGitIdentities,
  GitObjectInventory,
  IdentityBatchParser,
  isMainInvocation,
  main,
  streamProcess,
  type GitObject,
} from "../scripts/audit-git-identities.ts";
import { makeTempDir } from "./helpers/tmp.ts";
import { ModuleMocks } from "./helpers/self-host-mocks.ts";

/**
 * The suite builds real repositories, real allowlists and real subprocesses,
 * so the README's no-mocks rule holds for everything under test. One
 * documented exception: launch and stream-outcome failures (EMFILE/ENFILE, a
 * broken pipe paired with a chosen exit) cannot be produced deterministically
 * by a real child, so those tests substitute a controlled child at the
 * `child_process` boundary — the transport under test stays the production
 * code path, and every observable outcome it reports is asserted.
 */

/**
 * The maintainer's approved public authoring identity, as checked in.
 *
 * The fixtures below build throwaway allowlists, so on their own they would
 * still pass if the production entry were deleted or misspelled. Using the real
 * address here — and asserting the checked-in file carries it, in
 * `the checked-in allowlist carries the approved public authoring identity` —
 * ties those fixtures to the file the release gate actually reads.
 */
const APPROVED_AUTHORING_IDENTITY = "stefan@preu.at";

/** Repository-relative path of the allowlist the release gate reads. */
const CHECKED_IN_ALLOWLIST = resolve(
  import.meta.dirname,
  "..",
  ".github",
  "approved-git-identities.txt",
);

let dir: { root: string; cleanup(): void } | null = null;

afterEach(() => {
  dir?.cleanup();
  dir = null;
});

/** Runs Git in a disposable real repository and returns trimmed output. */
function git(root: string, arguments_: readonly string[], input?: string): string {
  const result = spawnSync("git", arguments_, { env: testEnvironment(), cwd: root, encoding: "utf8", input });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/** Creates a repository with one public commit and its matching allowlist. */
function repository(): { root: string; allowlist: string; first: string } {
  dir = makeTempDir();
  const root = dir.root;
  git(root, ["init", "-q"]);
  git(root, ["config", "user.name", "Public"]);
  git(root, ["config", "user.email", "public@example.test"]);
  writeFileSync(join(root, "file"), "first");
  git(root, ["add", "file"]);
  git(root, ["commit", "-qm", "first"]);
  const allowlist = join(root, "approved.txt");
  writeFileSync(allowlist, "public@example.test\n");
  return { root, allowlist, first: git(root, ["rev-parse", "HEAD"]) };
}

/** Encodes one raw object using Git's batch-response protocol. */
function batch(object: GitObject, body: string, separator = "\n"): Buffer {
  return Buffer.from(`${object.id} ${object.type} ${Buffer.byteLength(body)}\n${body}${separator}`);
}

test("identity audit accepts an allowlisted reachable history", async () => {
  const { root, allowlist } = repository();
  await assert.doesNotReject(auditGitIdentities(root, allowlist));
});

test("identity audit fails closed on an unapproved identity even when an approved authoring identity is allowlisted", async () => {
  // An allowlist that carries an approved public authoring identity must not
  // become a rubber stamp: any address absent from the file is still rejected.
  const { root } = repository();
  const allowlist = join(root, "approved.txt");
  writeFileSync(
    allowlist,
    [
      "# approved public authoring identity",
      "public@example.test",
      APPROVED_AUTHORING_IDENTITY,
    ].join("\n"),
  );
  git(root, ["config", "user.email", "unapproved@example.test"]);
  writeFileSync(join(root, "file"), "second");
  git(root, ["commit", "-qam", "second"]);
  await assert.rejects(
    auditGitIdentities(root, allowlist),
    /rejected 1 non-public address/,
  );
});

test("the checked-in allowlist carries the approved public authoring identity", () => {
  // The fixtures above write throwaway allowlists, so they cannot notice the
  // production file losing its entry. This one reads the file the release gate
  // reads, so deleting or misspelling that line fails the suite.
  const lines = readFileSync(CHECKED_IN_ALLOWLIST, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
  assert.ok(
    lines.includes(APPROVED_AUTHORING_IDENTITY),
    `${CHECKED_IN_ALLOWLIST} must list ${APPROVED_AUTHORING_IDENTITY} as an approved authoring identity`,
  );
});

test("identity audit accepts an initialized repository with no commits", async () => {
  dir = makeTempDir();
  git(dir.root, ["init", "-q"]);
  const allowlist = join(dir.root, "approved.txt");
  writeFileSync(allowlist, "public@example.test\n");
  await assert.doesNotReject(auditGitIdentities(dir!.root, allowlist));
});

test("identity audit finds unreachable ancestors and ignores replacement refs", async () => {
  const { root, allowlist, first } = repository();
  git(root, ["config", "user.email", "private@example.test"]);
  writeFileSync(join(root, "file"), "private");
  git(root, ["commit", "-qam", "private"]);
  const privateCommit = git(root, ["rev-parse", "HEAD"]);
  git(root, ["config", "user.email", "public@example.test"]);
  writeFileSync(join(root, "file"), "public child");
  git(root, ["commit", "-qam", "public child"]);
  git(root, ["replace", privateCommit, first]);
  git(root, ["reset", "--hard", "-q", first]);
  await assert.rejects(
    auditGitIdentities(root, allowlist),
    /rejected 1 non-public address/,
  );
});

test("identity inventory refuses malformed commits and unusable repositories", async () => {
  const { root } = repository();
  git(root, ["hash-object", "--literally", "-w", "-t", "commit", "--stdin"], "malformed\n");
  await assert.rejects(collectGitIdentities(root), /exactly one well-formed author identity/);
  await assert.rejects(collectGitIdentities(join(root, "missing")), /git .*cat-file.*failed/);
});

test("identity inventory rejects a multi-angle commit identity", async () => {
  const { root } = repository();
  const tree = git(root, ["rev-parse", "HEAD^{tree}"]);
  const timestamp = "0 +0000";
  git(root, ["hash-object", "--literally", "-w", "-t", "commit", "--stdin"], [
    `tree ${tree}`,
    `author Public <private@example.test> <public@example.test> ${timestamp}`,
    `committer Public <public@example.test> ${timestamp}`,
    "",
    "message",
    "",
  ].join("\n"));
  await assert.rejects(collectGitIdentities(root), /exactly one well-formed author identity/);
});

test("identity inventory rejects duplicate commit identity headers", async () => {
  const { root } = repository();
  const tree = git(root, ["rev-parse", "HEAD^{tree}"]);
  const timestamp = "0 +0000";
  git(root, ["hash-object", "--literally", "-w", "-t", "commit", "--stdin"], [
    `tree ${tree}`,
    `author Public <public@example.test> ${timestamp}`,
    `author Duplicate <public@example.test> ${timestamp}`,
    `committer Public <public@example.test> ${timestamp}`,
    "",
    "message",
    "",
  ].join("\n"));
  await assert.rejects(collectGitIdentities(root), /exactly one well-formed author identity/);
});

test("identity inventory ignores identity-shaped commit message lines", async () => {
  const { root } = repository();
  const tree = git(root, ["rev-parse", "HEAD^{tree}"]);
  const timestamp = "0 +0000";
  git(root, ["hash-object", "--literally", "-w", "-t", "commit", "--stdin"], [
    `tree ${tree}`,
    `author Public <public@example.test> ${timestamp}`,
    `committer Public <public@example.test> ${timestamp}`,
    "",
    `author Impostor <message@example.test> ${timestamp}`,
    `committer Impostor <message@example.test> ${timestamp}`,
    "",
  ].join("\n"));
  assert.deepEqual(await collectGitIdentities(root), new Set(["public@example.test"]));
});

test("identity inventory streams a large commit message after parsing its header", async () => {
  const { root } = repository();
  const tree = git(root, ["rev-parse", "HEAD^{tree}"]);
  const timestamp = "0 +0000";
  git(root, ["hash-object", "--literally", "-w", "-t", "commit", "--stdin"], [
    `tree ${tree}`,
    `author Public <public@example.test> ${timestamp}`,
    `committer Public <public@example.test> ${timestamp}`,
    "",
    "x".repeat(2 * 1024 * 1024),
    "",
  ].join("\n"));
  assert.deepEqual(await collectGitIdentities(root), new Set(["public@example.test"]));
});

test("identity inventory rejects an oversized unterminated identity header", async () => {
  const { root } = repository();
  git(
    root,
    ["hash-object", "--literally", "-w", "-t", "commit", "--stdin"],
    `author ${"x".repeat(1024 * 1024)}\n`,
  );
  await assert.rejects(collectGitIdentities(root), /has an oversized identity header/);
});

test("identity inventory includes annotated taggers", async () => {
  const { root, allowlist } = repository();
  git(root, ["config", "user.email", "tagger-private@example.test"]);
  git(root, ["tag", "-am", "release", "v1"]);
  await assert.rejects(auditGitIdentities(root, allowlist), /rejected 1 non-public address/);
});

test("object inventory incrementally accepts commits and tags and ignores other objects", () => {
  const inventory = new GitObjectInventory();
  inventory.consume(Buffer.from("a".repeat(40)));
  inventory.consume(Buffer.from(` commit\n${"b".repeat(40)} blob\n${"c".repeat(40)} tag\n${"d".repeat(40)} tree\n`));
  assert.deepEqual(inventory.finish(), [
    { id: "a".repeat(40), type: "commit" },
    { id: "c".repeat(40), type: "tag" },
  ]);
});

test("object inventory refuses malformed complete records", () => {
  const inventory = new GitObjectInventory();
  assert.throws(
    () => inventory.consume(Buffer.from(`${"a".repeat(40)} unknown\n`)),
    /invalid object inventory record/,
  );
});

test("object inventory refuses a truncated final record", () => {
  const inventory = new GitObjectInventory();
  inventory.consume(Buffer.from(`${"a".repeat(40)} commit`));
  assert.throws(() => inventory.finish(), /truncated object inventory/);
});

test("batch parser validates chunked commits and annotated tags", () => {
  const commit = { id: "a".repeat(40), type: "commit" } as const;
  const tag = { id: "b".repeat(40), type: "tag" } as const;
  const bytes = Buffer.concat([
    batch(commit, "author Public <public@example.test> 0 +0000\ncommitter Public <public@example.test> 0 +0000\n\nmessage"),
    batch(tag, "object deadbeef\ntype commit\ntag release\ntagger Tagger <tagger@example.test> 0 +0000\n\nmessage"),
  ]);
  const parser = new IdentityBatchParser([commit, tag]);
  for (const byte of bytes) parser.consume(Buffer.of(byte));
  assert.deepEqual(parser.finish(), new Set(["public@example.test", "tagger@example.test"]));
});

test("batch parser rejects malformed protocol headers", () => {
  const object = { id: "a".repeat(40), type: "commit" } as const;
  for (const header of [
    "not-a-header\n",
    `${"b".repeat(40)} commit 1\n`,
    `${object.id} tag 1\n`,
  ]) {
    const parser = new IdentityBatchParser([object]);
    assert.throws(() => parser.consume(Buffer.from(header)), /invalid header/);
  }
  const unsafe = new IdentityBatchParser([object]);
  assert.throws(
    () => unsafe.consume(Buffer.from(`${object.id} commit 999999999999999999999\n`)),
    /invalid size/,
  );
});

test("identity batch parser rejects zero-padded sizes with complete payloads", () => {
  const entries = [
    { id: "a".repeat(40), type: "commit", body: "author A <a@example.test> 0 +0000\ncommitter A <a@example.test> 0 +0000\n\nmessage" },
    { id: "b".repeat(40), type: "tag", body: "tagger A <a@example.test> 0 +0000\n\nmessage" },
  ] as const;
  for (const object of entries) {
    const parser = new IdentityBatchParser([object]);
    parser.consume(Buffer.from(`${object.id} ${object.type} 0`));
    assert.throws(
      () => parser.consume(Buffer.from(`${Buffer.byteLength(object.body)}\n${object.body}\n`)),
      /invalid header/,
    );
  }
});

test("batch parser rejects malformed tag identities and oversized tag headers", () => {
  const object = { id: "b".repeat(40), type: "tag" } as const;
  const malformed = new IdentityBatchParser([object]);
  assert.throws(() => malformed.consume(batch(object, "object deadbeef\n")), /well-formed tagger identity/);
  const oversized = new IdentityBatchParser([object]);
  assert.throws(
    () => oversized.consume(batch(object, `tagger ${"x".repeat(1024 * 1024)}`, "")),
    /Tag .* oversized identity header/,
  );
  const terminatedOversized = new IdentityBatchParser([object]);
  assert.throws(
    () => terminatedOversized.consume(batch(object, `tagger ${"x".repeat(1024 * 1024)}\n\nmessage`)),
    /Tag .* oversized identity header/,
  );
  const commit = { id: "a".repeat(40), type: "commit" } as const;
  const terminatedOversizedCommit = new IdentityBatchParser([commit]);
  assert.throws(
    () => terminatedOversizedCommit.consume(batch(commit, `author ${"x".repeat(1024 * 1024)}\n\nmessage`)),
    /Commit .* oversized identity header/,
  );
});

test("batch parser refuses missing separators, partial objects, and surplus bytes", () => {
  const object = { id: "a".repeat(40), type: "commit" } as const;
  const body = "author Public <public@example.test> 0 +0000\ncommitter Public <public@example.test> 0 +0000\n\nmessage";
  const missingSeparator = new IdentityBatchParser([object]);
  assert.throws(() => missingSeparator.consume(batch(object, body, "x")), /omitted the separator/);

  const missingObject = new IdentityBatchParser([object]);
  assert.throws(() => missingObject.finish(), /truncated or unrequested/);

  const partialObject = new IdentityBatchParser([object]);
  partialObject.consume(Buffer.from(`${object.id} commit ${Buffer.byteLength(body)}\npartial`));
  assert.throws(() => partialObject.finish(), /truncated or unrequested/);

  const surplus = new IdentityBatchParser([object]);
  surplus.consume(Buffer.concat([batch(object, body), Buffer.from("surplus")]));
  assert.throws(() => surplus.finish(), /truncated or unrequested/);
});

test("stream transport reports real spawn, exit, signal, consumer, and timeout failures", async () => {
  dir = makeTempDir();
  // Startup watchdog; the intentional 20ms timeout below remains unchanged.
  const options = { cwd: dir.root, timeoutMs: 30_000 };
  await assert.rejects(
    streamProcess(join(dir.root, "missing-command"), [], options, () => {}),
    /failed: spawn .* ENOENT/,
  );
  await assert.rejects(
    streamProcess(process.execPath, ["-e", "console.error('detail'); process.exit(2)"], options, () => {}),
    /failed: detail/,
  );
  await assert.rejects(
    streamProcess(process.execPath, ["-e", "process.exit(2)"], options, () => {}),
    /failed\.$/,
  );
  await assert.rejects(
    streamProcess(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"], options, () => {}),
    /with SIGTERM/,
  );
  await assert.rejects(
    streamProcess(process.execPath, ["-e", "process.stdout.write('x')"], options, () => { throw "not-an-error"; }),
    /output consumer failed/,
  );
  await assert.rejects(
    streamProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { ...options, timeoutMs: 20 }, () => {}),
    /timed out after 20ms/,
  );
});

test("stream transport preserves a real early Git refusal with a full stdin pipe", async () => {
  dir = makeTempDir();
  const args = ["--no-replace-objects", "cat-file", "--batch"];
  const env = testEnvironment({ LC_ALL: "C", GIT_CEILING_DIRECTORIES: resolve(dir.root, "..") });
  const control = spawnSync("git", args, { cwd: dir.root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.ifError(control.error);
  assert.equal(control.status, 128);
  assert.match(control.stderr, /not a git repository/);
  await assert.rejects(
    streamProcess("git", args, { cwd: dir.root, env, input: `${"0".repeat(40)}\n`.repeat(100_000), timeoutMs: 30_000 },
      () => assert.fail("refused Git command must not emit stdout")),
    { message: `git ${args.join(" ")} failed: ${control.stderr.trim()}` },
  );
});

test("stream transport reports a real broken stdin pipe", async () => {
  dir = makeTempDir();
  await assert.rejects(
    streamProcess(
      process.execPath,
      ["-e", "process.stdin.destroy(); setTimeout(() => {}, 100)"],
      { cwd: dir.root, input: "x".repeat(16 * 1024 * 1024), timeoutMs: 30_000 },
      () => {},
    ),
    /stdin failed/,
  );
});

test("stream transport preserves a launch error when spawn returns without pipes", async () => {
  dir = makeTempDir();
  const mocks = new ModuleMocks();
  for (const code of ["EMFILE", "ENFILE"]) {
    const child = Object.assign(new EventEmitter(), { stdin: null, stdout: null, stderr: null, kill: () => false });
    mocks.method(childProcess, "spawn", () => {
      process.nextTick(() => child.emit("error", Object.assign(new Error(`spawn ${code}`), { code })));
      return child;
    });
    try {
      await assert.rejects(streamProcess("git", ["cat-file", "--batch"], {
        cwd: dir.root,
        input: "object-id\n",
        timeoutMs: 1000,
      }, () => assert.fail("a failed launch emits no output")), new RegExp(`could not run git .*launch failed: spawn ${code}`));
    } finally {
      mocks.restoreAll();
    }
  }
});

test("stream transport refuses other stdin errors without waiting for the child deadline", async () => {
  dir = makeTempDir();
  const spawn = childProcess.spawn;
  const mocks = new ModuleMocks();
  mocks.method(childProcess, "spawn", (...args: Parameters<typeof spawn>) => {
    const child = spawn(...args);
    child.once("spawn", () => { child.stdin!.emit("error", Object.assign(new Error("input I/O failure"), { code: "EIO" })); });
    return child;
  });
  try {
    await assert.rejects(
      streamProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: dir.root, input: "x", timeoutMs: 30_000 }, () => {}),
      /stdin failed: input I\/O failure/u,
    );
  } finally { mocks.restoreAll(); }
});

test("main invocation detection resolves matching, different, and absent scripts", () => {
  const script = resolve(import.meta.dirname, "../scripts/audit-git-identities.ts");
  const url = pathToFileURL(script).href;
  assert.equal(isMainInvocation(["node", script], url), true);
  assert.equal(isMainInvocation(["node", import.meta.filename], url), false);
  assert.equal(isMainInvocation(["node"], url), false);
});

test("command main succeeds for a public repository and marks a refusal", async () => {
  const { root, allowlist } = repository();
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  await main(root, allowlist);
  assert.equal(process.exitCode, undefined);
  await main(root, join(root, "missing-allowlist"));
  assert.equal(process.exitCode, 1);
  process.exitCode = previousExitCode;
});
