/** What a user can do after a writer was interrupted: release its locks, restore the files, and go on. */
import "./helpers/isolate-session.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Repository } from "../engine/repo.ts";
import { makeTempDir } from "./helpers/tmp.ts";
import { testEnvironment } from "./helpers/test-environment.ts";

const author = { name: "Fixture", email: "fixture@example.invalid", timestamp: 1, timezoneOffsetMinutes: 0 };

/** A repository with two branches. The second one has another text in a file, and one file more. */
function branches(t: TestContext): Repository {
  const dir = makeTempDir();
  t.after(() => dir.cleanup());
  const repo = Repository.init(dir.root);
  fs.mkdirSync(join(dir.root, "src"));
  for (const name of ["one", "two"]) {
    fs.writeFileSync(join(dir.root, "src/file"), `text of ${name}`);
    if (name === "two") fs.writeFileSync(join(dir.root, "src/new"), "new of two");
    repo.stage(["src"]);
    repo.commit({ message: name, author }, new Date(1));
    repo.createBranch(name, "HEAD", new Date(1));
  }
  repo.switchTo("two", new Date(2));
  return repo;
}

/** Create the process number of a process that is gone. */
function deadProcess(): string {
  const { stdout, status } = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { env: testEnvironment(), encoding: "utf8" });
  assert.equal(status, 0);
  return stdout;
}

/** Run work on the repository in a process of its own, which kills itself where the code calls `die`. */
function killed(repo: Repository, work: string): void {
  const engine = (name: string): string => JSON.stringify(new URL(`../engine/${name}.ts`, import.meta.url).href);
  const worker = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const { destructionBoundary } = await import(${engine("destruction")});
    const { Repository } = await import(${engine("repo")});
    const repo = Repository.open(process.argv[1]), write = fs.writeFileSync;
    const die = () => process.kill(process.pid, "SIGKILL");
    /** Replace the function that writes whole files. */
    const onWrite = (replacement) => { fs.writeFileSync = replacement; syncBuiltinESMExports(); };
    ${work}
  `, repo.root], { env: testEnvironment(), encoding: "utf8" });
  assert.notEqual(worker.status, 0, "the process was killed");
  assert.equal(worker.stderr.replace(/^.*Warning.*$|^\(Use .*$/gm, "").trim(), "");
}

test("a restored file is replaced although a killed writer left the removal of the file before it open", t => {
  const repo = branches(t), file = join(repo.root, "src/file");
  killed(repo, `destructionBoundary.visit = (step, path) => { if (step === "deleted" && path.endsWith("file")) die(); }; repo.switchTo("one", new Date(3));`);
  assert.equal(fs.existsSync(file), false, "the switch was killed between removing and writing");
  repo.recoverLocks();
  // The switch had moved HEAD already, so restoring the folder completes it.
  repo.restore(["src"]);
  assert.equal(fs.readFileSync(file, "utf8"), "text of one");
  assert.deepEqual([repo.status().staged, repo.status().unstaged], [[], []]);
  repo.switchTo("two", new Date(4));
  assert.equal(fs.readFileSync(file, "utf8"), "text of two");
});

for (const [name, written] of [["empty", ""], ["partly written", "new o"]] as const) test(`restoring a folder completes a new file that a killed switch left ${name}`, t => {
  const repo = branches(t), created = join(repo.root, "src/new");
  repo.switchTo("one", new Date(3));
  killed(repo, `onWrite((target, data, ...rest) => {
    if (typeof target !== "number" || String(data) !== "new of two") return write(target, data, ...rest);
    fs.writeSync(target, ${JSON.stringify(written)}); die();
  }); repo.switchTo("two", new Date(4));`);
  assert.equal(fs.readFileSync(created, "utf8"), written);
  repo.recoverLocks();
  repo.restore(["src"]);
  assert.equal(fs.readFileSync(created, "utf8"), "new of two");
  assert.deepEqual([repo.status().staged, repo.status().unstaged, repo.status().untracked], [[], [], []]);
});

test("text of a user in an unfinished file stays, also when it is the beginning of the file", t => {
  const repo = branches(t), created = join(repo.root, "src/new");
  repo.switchTo("one", new Date(3));
  killed(repo, `onWrite((target, data, ...rest) => { if (typeof target === "number" && String(data) === "new of two") die(); return write(target, data, ...rest); }); repo.switchTo("two", new Date(4));`);
  repo.recoverLocks();
  fs.writeFileSync(created, "my own text");
  assert.throws(() => repo.restore(["src"]), { code: "restore_would_overwrite_untracked" });
  // Another file at this path was never started by the killed writer.
  fs.rmSync(created);
  fs.writeFileSync(join(repo.root, "src/mine"), "new");
  fs.renameSync(join(repo.root, "src/mine"), created);
  assert.throws(() => repo.restore(["src"]), { code: "restore_would_overwrite_untracked" });
  assert.equal(fs.readFileSync(created, "utf8"), "new");
});

test("recover-lock removes the index that a killed writer did not finish", t => {
  const repo = branches(t), left = (): string[] => fs.readdirSync(repo.controlDirectory).filter(name => /\.tmp$|\.lock$/.test(name));
  fs.writeFileSync(join(repo.root, "src/file"), "changed");
  killed(repo, `onWrite((target, ...rest) => { write(target, ...rest); if (/index\\.[0-9]+\\..*tmp$/.test(String(target))) die(); }); repo.stage(["src/file"]);`);
  assert.equal(left().filter(name => name.startsWith("index.")).length, 2, left().join());
  repo.recoverLocks();
  assert.deepEqual(left(), []);
  assert.deepEqual(repo.stage(["src/file"]), ["src/file"]);
});

test("recover-lock releases the index of an interrupted writer, and keeps the one of a running writer", t => {
  const repo = branches(t), lock = join(repo.controlDirectory, "index.lock");
  fs.writeFileSync(join(repo.root, "src/file"), "changed");
  for (const [owner, released] of [[String(process.pid), false], ["unknown", false], ["", false], [deadProcess(), true]] as const) {
    fs.writeFileSync(lock, owner);
    assert.throws(() => repo.stage(["src/file"]), (error: { code?: string; message: string }) => error.code === "index_locked" && /recover-lock/.test(error.message));
    if (released) repo.recoverLocks();
    else assert.throws(() => repo.recoverLocks(), { code: "index_locked" });
    assert.equal(fs.existsSync(lock), !released);
  }
  // An older version left an empty file. After a minute nobody can be between creating and filling it.
  fs.writeFileSync(lock, "");
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(lock, old, old);
  repo.recoverLocks();
  assert.deepEqual(repo.stage(["src/file"]), ["src/file"]);
  assert.equal(fs.existsSync(lock), false);
});

for (const [file, work] of [
  ["credentials.json", `const { writeRemoteMap } = await import(engine + "credentials.ts"); writeRemoteMap(target, { origin: "a token" }, true);`],
  ["BISECT_STATE", `const { writeBisectSession } = await import(engine + "bisect.ts"); writeBisectSession(repo, { version: 1, id: "session" });`],
  ["dirty.json", `const { writeHints } = await import(engine + "instances.ts"); writeHints(repo.controlDirectory, ["src/file"]);`],
  ["MERGE_STATE", `repo.merge("other", { message: "merge", author: ${JSON.stringify(author)} }, new Date(4));`],
] as const) test(`recover-lock settles ${file} after its writer was killed`, t => {
  const repo = branches(t), target = join(repo.controlDirectory, file);
  const left = (): string[] => fs.readdirSync(repo.controlDirectory).filter(name => name.startsWith(`${file}.`));
  fs.writeFileSync(join(repo.root, "src/file"), "text of other");
  repo.stage(["src/file"]);
  repo.commit({ message: "other", author }, new Date(3));
  repo.createBranch("other", "HEAD", new Date(3));
  repo.switchTo("one", new Date(3));
  fs.writeFileSync(join(repo.root, "src/file"), "own text");
  repo.stage(["src/file"]);
  repo.commit({ message: "own", author }, new Date(3));
  const start = `const engine = ${JSON.stringify(new URL("../engine/", import.meta.url).href)}, target = ${JSON.stringify(target)};`;
  const begun = (name: string): string => `String(${name}).startsWith(target + ".") && String(${name}).endsWith(".tmp")`;
  const read = (): string | undefined => fs.existsSync(target) ? fs.readFileSync(target, "utf8") : undefined, before = read();
  // Killed before the file had its place: the file is removed.
  killed(repo, `${start} onWrite((path, ...rest) => { write(path, ...rest); if (${begun("path")}) die(); }); ${work}`);
  assert.equal(left().length, 1);
  const unfinished = left()[0]!;
  // The file of a process that still runs stays.
  const running = unfinished.replace(/\.[0-9]+\.([0-9a-f]{12}\.tmp)$/, `.${process.pid}.$1`);
  fs.writeFileSync(join(repo.controlDirectory, running), "in use");
  repo.recoverLocks();
  assert.deepEqual(left(), [running]);
  assert.equal(read(), before);
  fs.rmSync(join(repo.controlDirectory, running));
  repo.restore(["src"]);
  // Killed while the file moved to its place: the move is completed.
  killed(repo, `${start} let move = false; onWrite((path, ...rest) => { write(path, ...rest); move ||= ${begun("path")}; });
    destructionBoundary.visit = (step) => { if (move && step === "intent-persisted") die(); }; ${work}`);
  assert.equal(left().length, 1);
  const contents = fs.readFileSync(join(repo.controlDirectory, left()[0]!), "utf8");
  repo.recoverLocks();
  assert.deepEqual(left(), []);
  assert.equal(read(), contents);
});

test("obliterate names the command that removes the unfinished file of a killed writer, and works after it", t => {
  const repo = branches(t), fileId = repo.readIndex().find(({ path }) => path === "src/new")!.fileId!;
  repo.setAuthority("fixture", "read-fixture", "erase-fixture");
  killed(repo, `const { writeRemoteMap } = await import(${JSON.stringify(new URL("../engine/credentials.ts", import.meta.url).href)});
    onWrite((path, ...rest) => { write(path, ...rest); if (String(path).endsWith(".tmp")) die(); });
    writeRemoteMap(${JSON.stringify(join(repo.controlDirectory, "credentials.json"))}, { origin: "a token" }, true);`);
  const erase = () => repo.obliterate(fileId, "erase-fixture", "incident", new Date(5), { purgeUnaccounted: true });
  assert.throws(erase, { code: "unsupported_erasure_storage", message: /^"credentials\.json\.\S+\.tmp" is the unfinished file of an interrupted command\. Run pm vcs recover-lock/ });
  repo.recoverLocks();
  assert.equal(erase().storage.accountable, true);
});
