/** What a user can do after a writer was interrupted: release its locks, restore the files, and go on. */
import "./helpers/isolate-session.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { basename, dirname, join } from "node:path";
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

const ENGINE = new URL("../engine/", import.meta.url).href;

/** Run work on the repository in a process of its own, which kills itself where the code calls `die`. */
function killed(repo: Repository, work: string, target = "", place = ""): void {
  const worker = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const [root, engine, target, place] = process.argv.slice(1);
    const { destructionBoundary } = await import(engine + "destruction.ts");
    const { Repository } = await import(engine + "repo.ts");
    const repo = Repository.open(root), write = fs.writeFileSync, author = { name: "Fixture", email: "fixture@example.invalid", timestamp: 1, timezoneOffsetMinutes: 0 };
    const die = () => process.kill(process.pid, "SIGKILL");
    /** Whether this is a file that a writer begins beside the target. */
    const begun = (path) => String(path).startsWith(target + ".") && String(path).endsWith(".tmp");
    /** Replace the function that writes whole files. */
    const onWrite = (replacement) => { fs.writeFileSync = replacement; syncBuiltinESMExports(); };
    ${work}
  `, repo.root, ENGINE, target, place], { env: testEnvironment(), encoding: "utf8" });
  assert.notEqual(worker.status, 0, "the process was killed");
  assert.equal(worker.stderr.replace(/^.*Warning.*$|^\(Use .*$/gm, "").trim(), "");
}

/** Kill the writer of a control file before the file has its place, or while it moves there. */
const BEFORE = "onWrite((path, ...rest) => { write(path, ...rest); if (begun(path)) die(); });";
const MOVING = `let move = false; onWrite((path, ...rest) => { write(path, ...rest); move ||= begun(path); });
  destructionBoundary.visit = (step) => { if (move && step === "intent-persisted") die(); };`;
const CREDENTIALS = `const { writeRemoteMap } = await import(engine + "credentials.ts"); writeRemoteMap(target, { origin: "a token" }, true);`;

/** The unfinished files beside a control file. */
const unfinished = (target: string): string[] => fs.readdirSync(dirname(target)).filter(name => name.startsWith(`${basename(target)}.`) && name.endsWith(".tmp"));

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

for (const linked of [false, true]) for (const [file, work] of [
  ["credentials.json", CREDENTIALS],
  ["BISECT_STATE", `const { writeBisectSession } = await import(engine + "bisect.ts"); writeBisectSession(repo, { version: 1, id: "session" });`],
  ["view.json", `repo.setView(["src/file"]);`],
  ["MERGE_STATE", `repo.merge("other", { message: "merge", author }, new Date(4));`],
] as const) test(`recover-lock settles the ${file} of a killed writer${linked ? " in a linked instance" : ""}, and the command works again`, t => {
  const hub = branches(t), place = makeTempDir();
  t.after(() => place.cleanup());
  fs.writeFileSync(join(hub.root, "src/file"), "text of other");
  hub.stage(["src/file"]);
  hub.commit({ message: "other", author }, new Date(3));
  hub.createBranch("other", "HEAD", new Date(3));
  hub.switchTo("one", new Date(3));
  if (linked) hub.linkInstance("own", join(place.root, "linked"));
  else hub.createBranch("own", "HEAD", new Date(3));
  const repo = linked ? Repository.open(join(place.root, "linked")) : hub;
  if (!linked) repo.switchTo("own", new Date(3));
  // The tokens belong to the hub, the other files to the working tree.
  const control = file === "credentials.json" ? hub.controlDirectory : repo.controlDirectory, target = join(control, file);
  fs.writeFileSync(join(repo.root, "src/file"), "own text");
  repo.stage(["src/file"]);
  repo.commit({ message: "own", author }, new Date(3));
  const read = (): string | undefined => fs.existsSync(target) ? fs.readFileSync(target, "utf8") : undefined, before = read();
  for (const moment of [BEFORE, MOVING]) {
    killed(repo, `${moment} ${work}`, target);
    const [left, ...more] = unfinished(target);
    assert.ok(left);
    assert.deepEqual(more, []);
    const contents = fs.readFileSync(join(control, left), "utf8");
    // The file of a process that still runs stays.
    const running = left.replace(/\.[0-9]+\.([0-9a-f]{12}\.tmp)$/, `.${process.pid}.$1`);
    fs.writeFileSync(join(control, running), "in use");
    repo.recoverLocks();
    assert.deepEqual(unfinished(target), [running]);
    fs.rmSync(join(control, running));
    // What was planned is completed. A view and a bisect session are not, because the rest of their work is missing.
    assert.equal(read(), moment === MOVING && !["view.json", "BISECT_STATE"].includes(file) ? contents : before);
    if (moment === MOVING && file === "MERGE_STATE") repo.mergeAbort(new Date(5));
    repo.restore(["src"]);
    assert.deepEqual([repo.status().staged, repo.status().unstaged, repo.status().untracked], [[], [], []]);
  }
  killed(repo, `${work} process.exit(3);`, target);
  assert.notEqual(read(), before);
  assert.deepEqual(unfinished(target), []);
});

test("recover-lock completes the planned registration of a linked instance, which restore then fills", t => {
  const repo = branches(t), place = makeTempDir(), path = join(place.root, "linked");
  t.after(() => place.cleanup());
  killed(repo, `${MOVING} repo.linkInstance("linked", place);`, join(repo.controlDirectory, "instances.json"), path);
  repo.recoverLocks();
  // Registered, so that obliterate accounts for it.
  assert.deepEqual(repo.listInstances().map(({ name }) => name).filter(name => name === "linked"), ["linked"]);
  const linked = Repository.open(path);
  linked.restore(["src"]);
  assert.equal(fs.readFileSync(join(path, "src/file"), "utf8"), "text of two");
  assert.deepEqual([linked.status().staged, linked.status().unstaged], [[], []]);
});

test("a linked instance does not complete the interrupted view of its hub", t => {
  const repo = branches(t), place = makeTempDir(), target = join(repo.controlDirectory, "view.json");
  t.after(() => place.cleanup());
  repo.linkInstance("linked", join(place.root, "linked"));
  killed(repo, `${MOVING} repo.setView(["src/file"]);`, target);
  Repository.open(join(place.root, "linked")).recoverLocks();
  assert.deepEqual([unfinished(target), fs.existsSync(target)], [[], false]);
  repo.restore(["src"]);
  assert.deepEqual([fs.readFileSync(join(repo.root, "src/new"), "utf8"), repo.status().staged, repo.status().unstaged], ["new of two", [], []]);
});

test("obliterate says what to do about an interrupted command, also for the shared files of a linked instance", t => {
  const repo = branches(t), target = join(repo.controlDirectory, "credentials.json"), place = makeTempDir();
  t.after(() => place.cleanup());
  const fileId = repo.readIndex().find(({ path }) => path === "src/new")!.fileId!;
  repo.setAuthority("fixture", "read-fixture", "erase-fixture");
  repo.linkInstance("linked", join(place.root, "linked"));
  const linked = Repository.open(join(place.root, "linked"));
  const erase = () => repo.obliterate(fileId, "erase-fixture", "incident", new Date(5), { purgeUnaccounted: true });
  killed(repo, `${BEFORE} ${CREDENTIALS}`, target);
  assert.throws(erase, { code: "unsupported_erasure_storage", message: /credentials\.json\.\S+\.tmp" is the unfinished file of an interrupted command\. Run pm vcs recover-lock in that working tree/ });
  linked.recoverLocks();
  assert.deepEqual(unfinished(target), []);
  const session = join(repo.controlDirectory, "BISECT_STATE");
  fs.writeFileSync(session, "{}");
  assert.throws(erase, { message: /A bisect session is open\. Run pm vcs bisect reset/ });
  fs.rmSync(session);
  assert.equal(erase().storage.accountable, true);
});

test("a view that was killed while it widened can be widened again", t => {
  const repo = branches(t), target = join(repo.controlDirectory, "view.json");
  repo.setView(["src/file"]);
  for (const moment of [BEFORE, MOVING]) {
    killed(repo, `${moment} repo.setView(["src/file", "src/new"]);`, target);
    repo.recoverLocks();
    assert.deepEqual(unfinished(target), []);
    repo.setView(["src/file", "src/new"]);
    assert.equal(fs.readFileSync(join(repo.root, "src/new"), "utf8"), "new of two");
    assert.deepEqual([repo.status().staged, repo.status().unstaged, repo.status().untracked], [[], [], []]);
    repo.setView(["src/file"]);
  }
});

test("widening a view refuses every file that it did not write, before it changes anything", t => {
  const repo = branches(t), created = join(repo.root, "src/new"), file = join(repo.root, "src/file");
  repo.setView(["src/file"]);
  // One file leaves the view and the other one comes back, so that a late refusal would show.
  const refuse = (): void => {
    assert.throws(() => repo.setView(["src/new"]), { code: "view_would_overwrite_untracked" });
    assert.equal(fs.readFileSync(file, "utf8"), "text of two");
  };
  fs.writeFileSync(created, "my own text");
  refuse();
  fs.writeFileSync(join(repo.root, ".pmvcsignore"), "src/new\n");
  refuse();
  assert.equal(fs.readFileSync(created, "utf8"), "my own text");
  fs.truncateSync(created, 3 * 1024 ** 3);
  refuse();
  fs.rmSync(created);
  fs.symlinkSync("new of two", created);
  refuse();
  assert.equal(fs.readlinkSync(created), "new of two");
  fs.rmSync(created);
  repo.setView(["src/new"]);
  assert.deepEqual([fs.readFileSync(created, "utf8"), fs.existsSync(file)], ["new of two", false]);
});

test("a tracked symbolic link keeps its place in the index when the view changes", t => {
  const repo = branches(t), link = join(repo.root, "src/link"), paths = (): string[] => repo.readIndex().map(({ path }) => path);
  fs.symlinkSync("file", link);
  repo.stage(["src/link"]);
  repo.commit({ message: "link", author }, new Date(3));
  repo.setView(["src/file", "src/link"]);
  assert.deepEqual(paths(), ["src/file", "src/link", "src/new"]);
  assert.throws(() => repo.setView(["src/file"]), { code: "narrow_path_is_link" });
  repo.setView(null);
  assert.deepEqual([paths(), fs.readlinkSync(link), repo.status().staged], [["src/file", "src/link", "src/new"], "file", []]);
});
