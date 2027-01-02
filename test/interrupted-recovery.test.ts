/** What a user can do after a writer was interrupted: release its locks, restore the files, and go on. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Repository } from "../engine/repo.ts";
import { makeTempDir } from "./helpers/tmp.ts";
import { testEnvironment } from "./helpers/test-environment.ts";

const author = { name: "Fixture", email: "fixture@example.invalid", timestamp: 1, timezoneOffsetMinutes: 0 };

/** A repository with two branches that differ in one file. */
function branches(t: TestContext): Repository {
  const dir = makeTempDir();
  t.after(() => dir.cleanup());
  const repo = Repository.init(dir.root);
  for (const name of ["one", "two"]) {
    fs.writeFileSync(join(dir.root, "file"), `text of ${name}`);
    repo.stage(["file"]);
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

test("a restored file is replaced although a killed writer left the removal of the file before it open", t => {
  const repo = branches(t), file = join(repo.root, "file");
  // The old file is gone, and its plan is still open: this is where the writer dies.
  const worker = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const { destructionBoundary } = await import(${JSON.stringify(new URL("../engine/destruction.ts", import.meta.url).href)});
    const { Repository } = await import(${JSON.stringify(new URL("../engine/repo.ts", import.meta.url).href)});
    const repo = Repository.open(process.argv[1]);
    destructionBoundary.visit = (step, path) => { if (step === "deleted" && path.endsWith("file")) process.kill(process.pid, "SIGKILL"); };
    repo.switchTo("one", new Date(3));
  `, repo.root], { env: testEnvironment(), encoding: "utf8" });
  assert.notEqual(worker.status, 0);
  assert.equal(fs.existsSync(file), false, `the switch was interrupted between removing and writing ${worker.stderr}`);
  repo.recoverLocks();
  // The switch had moved HEAD already, so restoring the files completes it.
  repo.restore(["file"]);
  assert.equal(fs.readFileSync(file, "utf8"), "text of one");
  assert.deepEqual([repo.status().staged, repo.status().unstaged], [[], []]);
  repo.switchTo("two", new Date(4));
  assert.equal(fs.readFileSync(file, "utf8"), "text of two");
});

test("recover-lock releases the index of an interrupted writer, and keeps the one of a running writer", t => {
  const repo = branches(t), lock = join(repo.controlDirectory, "index.lock");
  fs.writeFileSync(join(repo.root, "file"), "changed");
  for (const [owner, released] of [[String(process.pid), false], ["unknown", false], ["", false], [deadProcess(), true]] as const) {
    fs.writeFileSync(lock, owner);
    assert.throws(() => repo.stage(["file"]), (error: { code?: string; message: string }) => error.code === "index_locked" && /recover-lock/.test(error.message));
    if (released) repo.recoverLocks();
    else assert.throws(() => repo.recoverLocks(), { code: "index_locked" });
    assert.equal(fs.existsSync(lock), !released);
  }
  // An older version left an empty file. After a minute nobody can be between creating and filling it.
  fs.writeFileSync(lock, "");
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(lock, old, old);
  repo.recoverLocks();
  assert.deepEqual(repo.stage(["file"]), ["file"]);
  assert.equal(fs.existsSync(lock), false);
});
