import "./helpers/isolate-session.ts";
import { testTime } from "./support/depth.ts";
import { testEnvironment } from "./helpers/test-environment.ts";
/** Native fixture cleanup waits for its owners and retries transient nonempty directories. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, watch, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, mock, test } from "node:test";
import { makeManagedTempDir } from "./helpers/managed-temp.ts";

afterEach(() => { mock.restoreAll(); syncBuiltinESMExports(); });

test("fixture cleanup retries an injected transient ENOTEMPTY without hiding persistent failures", async () => {
  const fixture = makeManagedTempDir(); mkdirSync(join(fixture.root, ".pm-cli/locks"), { recursive: true }); writeFileSync(join(fixture.root, ".pm-cli/locks/owned"), "complete");
  const original = fs.rmdir; const fault = { remaining: 4, persistent: "" }; let injected = 0;
  mock.method(fs, "rmdir", (...args: Parameters<typeof fs.rmdir>) => {
    if (fault.remaining > 0 && (String(args[0]).endsWith("locks") || String(args[0]) === fault.persistent)) { fault.remaining--; injected++; const callback = args.at(-1) as (error: NodeJS.ErrnoException) => void; queueMicrotask(() => callback(Object.assign(new Error("transient nonempty"), { code: "ENOTEMPTY" }))); return; }
    return original(...args);
  });
  await fixture.cleanup(); assert.equal(injected, 4); assert.equal(existsSync(fixture.root), false);
  const failed = makeManagedTempDir(); fault.persistent = failed.root; fault.remaining = Infinity;
  await assert.rejects(failed.cleanup(), (error: unknown) => error instanceof AggregateError && error.errors.some((entry: NodeJS.ErrnoException) => entry.code === "ENOTEMPTY")); assert.ok(existsSync(failed.root));
  fault.remaining = 0; await failed.cleanup(); assert.equal(existsSync(failed.root), false);
});

test("annotation teardown retains a persistent PM lock failure and still disposes its other fixture", async () => {
  const fixture = makeManagedTempDir();
  const witness = join(fixture.root, "teardown-events");
  const preload = join(fixture.root, "annotation-teardown-fault.mjs");
  writeFileSync(preload, `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const roots = [];
    const witness = ${JSON.stringify(witness)};
    const create = fs.mkdtempSync;
    fs.mkdtempSync = (prefix, ...args) => {
      const root = create(prefix, ...args);
      if (prefix.endsWith("pm-vcs-eng-")) roots.push(fs.realpathSync(root));
      return root;
    };
    const remove = fs.rmdir;
    fs.rmdir = (path, callback) => {
      if (String(path) === roots[0]) {
        fs.appendFileSync(witness, "lock refused\\n");
        queueMicrotask(() => callback(Object.assign(new Error("injected PM lock ENOTEMPTY"), { code: "ENOTEMPTY" })));
        return;
      }
      remove(path, error => {
        if (String(path) === roots[1] && !error) fs.appendFileSync(witness, "second fixture removed\\n");
        callback(error);
      });
    };
    syncBuiltinESMExports();
  `);
  try {
    const result = spawnSync(process.execPath, ["--import", preload, "--test", "--test-reporter=tap",
      "--test-name-pattern=^--at accepts stable change identities", fileURLToPath(new URL("./annotate.test.ts", import.meta.url))], {
      env: testEnvironment({ TMPDIR: fixture.root, TMP: fixture.root, TEMP: fixture.root, NODE_V8_COVERAGE: "",
        PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1" }), encoding: "utf8", timeout: 120_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /failureType: 'hookFailed'/u);
    assert.match(result.stdout, /Fixture teardown failed after settling owned resources/u);
    const events = readFileSync(witness, "utf8");
    assert.match(events, /lock refused\nlock refused/u);
    assert.match(events, /^second fixture removed$/mu);
  } finally { await fixture.cleanup(); }
});

for (const finish of [true, false]) test(`fixture teardown joins child close, stops watchers and drains queued writers before removal (${finish ? "exit" : "termination"})`, async () => {
  const fixture = makeManagedTempDir(); let closed = false;
  const watcher = fixture.watcher(watch(fixture.root)).once("close", () => { closed = true; });
  const child = fixture.child(spawn(process.execPath, ["-e", "process.send('ready');process.on('message',message=>{if(message!=='finish')return;require('node:fs').mkdirSync(process.argv[1]+'/.pm-cli/locks',{recursive:true});process.exit(0)})", fixture.root], { env: testEnvironment(), stdio: ["ignore", "ignore", "ignore", "ipc"] }));
  await once(child, "message");
  const childClosed = once(child, "close");
  let childDidClose = false; child.once("close", () => { childDidClose = true; });
  fixture.task(once(watcher, "close").then(() => { writeFileSync(join(fixture.root, "pending"), "settled"); }));
  child.send(finish ? "finish" : "hold");
  try {
    await fixture.cleanup();
    assert.ok(childDidClose, "Cleanup must join child close, including pipe closure");
    assert.ok(child.exitCode === 0 || child.signalCode === "SIGTERM" || child.signalCode === "SIGKILL", "Cleanup may stop a child that has not exited within its grace period");
    if (!finish) assert.equal(child.exitCode, null, "The held child must be terminated by cleanup");
    assert.ok(closed); assert.equal(existsSync(fixture.root), false);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await childClosed; await fixture.cleanup(); }
});

test("fixture teardown surfaces task failures after closing all other owners and removing its directory", async () => {
  const fixture = makeManagedTempDir(); const error = new Error("owned task failed"); fixture.task(Promise.reject(error));
  await new Promise<void>(resolve => { setImmediate(resolve); });
  let closed = false; fixture.watcher(watch(fixture.root)).once("close", () => { closed = true; });
  await assert.rejects(fixture.cleanup(), (failure: unknown) => failure instanceof AggregateError && failure.errors.includes(error)); assert.ok(closed); assert.equal(existsSync(fixture.root), false);
});


test("fixture cleanup actively stops a registered live child before removing its root", async () => {
  // Managed cleanup can take 1000 ms to escalate to SIGKILL, even on a scaled run.
  const teardownBudget = 1500;
  const timeout = Math.max(teardownBudget, testTime(teardownBudget));
  const fixture = makeManagedTempDir(); const child = fixture.child(spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { env: testEnvironment(), stdio: "ignore" }));
  const cleanup = fixture.cleanup(); let timer: ReturnType<typeof setTimeout> | undefined;
  try { const completed = await Promise.race([cleanup.then(() => true), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeout); })]); assert.equal(completed, true, "Cleanup must stop its live child"); assert.equal(existsSync(fixture.root), false); }
  finally { clearTimeout(timer); if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await cleanup; }
});

const liveChildTestArgs = ["--test", "--test-name-pattern=^fixture cleanup actively stops", fileURLToPath(import.meta.url)];

test("the cleanup watchdog allows fixed teardown delays at scale 0.1", () => {
  const result = spawnSync(process.execPath, liveChildTestArgs, {
    env: testEnvironment({ PM_TEST_TIME_SCALE: "0.1", NODE_V8_COVERAGE: "" }), encoding: "utf8", timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /fixture cleanup actively stops a registered live child/u);
});


test("path-identity fixture cleanup still runs when its handle invariant fails", async () => {
 const fixture = makeManagedTempDir();
 const preload = join(fixture.root, "leak-probe.mjs");
 const source = `import fs from "node:fs"; import {syncBuiltinESMExports} from "node:module"; import {join} from "node:path"; import {objectFiles} from ${JSON.stringify(new URL("../engine/object-files.ts", import.meta.url).href)}; const create=fs.mkdtempSync; let leaked=false; fs.mkdtempSync=(...args)=>{const root=create(...args); if(!leaked&&String(args[0]).endsWith("pm-vcs-eng-")){leaked=true;process.stdout.write("FIXTURE_ROOT:"+root+"\\n");objectFiles.open(join(root,"held-probe"),"wx");}return root;};syncBuiltinESMExports();`;
 writeFileSync(preload, source);
 try {
  const child = spawnSync(process.execPath, ["--import", preload, "--test", "--test-concurrency=1", "--test-name-pattern=^documented relative ObjectStore", fileURLToPath(new URL("./path-identity.test.ts", import.meta.url))], { env: testEnvironment({ TMPDIR: fixture.root, TMP: fixture.root, TEMP: fixture.root, NODE_V8_COVERAGE: "" }), encoding: "utf8", timeout: 30_000 });
  assert.equal(child.status, 1, child.stdout + child.stderr); assert.match(child.stdout + child.stderr, /AssertionError|ERR_ASSERTION/u);
  const roots = [...child.stdout.matchAll(/FIXTURE_ROOT:([^\r\n]+)/gu)].map(match => match[1]); assert.equal(roots.length, 1, child.stdout);
  assert.equal(existsSync(roots[0]), false, "A failed descriptor invariant must not bypass fixture removal");
 } finally { await fixture.cleanup(); }
});


test("ordinary workers share recovery storage and parent cleanup removes normal and killed child artifacts", async () => {
  const fixture = makeManagedTempDir(); const artifacts: string[] = [];
  const source = `import {makeTempDir} from ${JSON.stringify(new URL("./helpers/tmp.ts", import.meta.url).href)}; import {ObjectStore} from ${JSON.stringify(new URL("../engine/objects.ts", import.meta.url).href)}; import {tmpdir} from "node:os"; import {join} from "node:path"; import {readdirSync,writeSync} from "node:fs"; const dir=makeTempDir(); new ObjectStore(join(dir.root,"objects")).write("blob",Buffer.from("owned worker cleanup fixture")); const ledgers=readdirSync(tmpdir()).filter(name=>/^pm-vcs-namespace-[0-9a-f]{64}$/.test(name)); writeSync(1,JSON.stringify({scope:tmpdir(),root:dir.root,ledgers})); if(process.argv[1]==="kill")process.kill(process.pid,"SIGKILL");`;
  try {
    for (const mode of ["exit", "kill"]) {
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", source, mode], { env: testEnvironment({ TMPDIR: fixture.root, TMP: fixture.root, TEMP: fixture.root, NODE_V8_COVERAGE: "" }), encoding: "utf8", timeout: 30_000 });
      if (mode === "kill") assert.equal(child.signal, "SIGKILL", child.stderr); else assert.equal(child.status, 0, child.stderr);
      const owned = JSON.parse(child.stdout) as { scope: string; root: string; ledgers: string[] };
      assert.equal(owned.scope, fixture.root, "workers must use the same recovery namespace as their parent");
      assert.ok(relative(fixture.root, owned.root).startsWith("pm-vcs-eng-")); assert.ok(existsSync(owned.root)); assert.ok(owned.ledgers.length > 0, "real native writes must create external recovery ledgers");
      artifacts.push(owned.root, ...owned.ledgers.map(name => join(owned.scope, name)));
    }
  } finally { await fixture.cleanup(); }
  for (const path of artifacts) assert.equal(existsSync(path), false, "parent cleanup removes both fixture data and sibling native ledgers");
});


test("invalid watchdog scale refuses before starting the cleanup fixture child", async () => {
  const fixture = makeManagedTempDir();
  const marker = join(fixture.root, "spawned");
  const preload = join(fixture.root, "spawn-witness.mjs");
  writeFileSync(preload, `import cp from "node:child_process"; import {writeFileSync} from "node:fs"; import {syncBuiltinESMExports} from "node:module";
if (process.argv[1]?.endsWith("fixture-lifetime.test.ts")) { const spawn = cp.spawn; cp.spawn = (...args) => { writeFileSync(${JSON.stringify(marker)}, "started"); return spawn(...args); }; syncBuiltinESMExports(); }
`);
  try {
    const result = spawnSync(process.execPath, ["--import", preload, ...liveChildTestArgs], {
      env: testEnvironment({ PM_TEST_TIME_SCALE: "0", NODE_V8_COVERAGE: "" }), encoding: "utf8", timeout: 30_000,
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /PM_TEST_TIME_SCALE/u);
    assert.equal(existsSync(marker), false, "invalid scale must refuse before a fixture process exists");
  } finally { await fixture.cleanup(); }
});

test("tracker admission teardown reports a persistent fixture error and removes its sibling", async () => {
  const parent = makeManagedTempDir();
  const witness = join(parent.root, "tracker-teardown-events");
  const preload = join(parent.root, "tracker-teardown-fault.mjs");
  writeFileSync(preload, `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const roots = [];
    const witness = ${JSON.stringify(witness)};
    const create = fs.mkdtempSync;
    fs.mkdtempSync = (prefix, ...args) => {
      const root = create(prefix, ...args);
      if (prefix.endsWith("pm-vcs-eng-")) roots.push(fs.realpathSync(root));
      return root;
    };
    const refusal = () => Object.assign(new Error("injected fixture lock failure"), { code: "ENOTEMPTY" });
    const removeSync = fs.rmSync;
    fs.rmSync = (path, ...args) => {
      if (String(path) === roots[0]) throw refusal();
      return removeSync(path, ...args);
    };
    const remove = fs.rmdir;
    fs.rmdir = (path, callback) => {
      if (String(path) === roots[0]) {
        fs.appendFileSync(witness, "first fixture refused\\n");
        queueMicrotask(() => callback(refusal()));
        return;
      }
      remove(path, error => {
        if (String(path) === roots[1] && !error) fs.appendFileSync(witness, "sibling removed\\n");
        callback(error);
      });
    };
    syncBuiltinESMExports();
  `);
  try {
    const child = spawnSync(process.execPath, ["--import", preload, "--test", "--test-reporter=tap",
      "--test-name-pattern=^relative selection files", fileURLToPath(new URL("./tracker-admission.test.ts", import.meta.url))], {
      env: testEnvironment({ TMPDIR: parent.root, TMP: parent.root, TEMP: parent.root, PM_VCS_CRASH_TMPDIR: parent.root, NODE_V8_COVERAGE: "" }),
      encoding: "utf8", timeout: 120_000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 1, child.stdout + child.stderr);
    assert.match(child.stdout, /failureType: 'hookFailed'/u);
    assert.match(child.stdout, /Fixture teardown failed after settling owned resources/u);
    const events = readFileSync(witness, "utf8");
    assert.ok(events.match(/^first fixture refused$/gmu)!.length > 1, "persistent errors get bounded retries");
    assert.match(events, /^sibling removed$/mu);
    assert.equal(readdirSync(parent.root).filter(name => /^pm-vcs-(?:eng|suite)-/u.test(name)).length, 0,
      "the worker namespace removes even the root whose per-test cleanup failed");
  } finally { await parent.cleanup(); }
});

test("temporary root and process namespace request bounded synchronous removal retries", async () => {
  const parent = makeManagedTempDir();
  const worker = join(parent.root, "scope-probe.test.ts");
  const witness = join(parent.root, "rm-options");
  writeFileSync(worker, `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const remove = fs.rmSync;
    fs.rmSync = (path, options) => {
      fs.appendFileSync(${JSON.stringify(witness)}, JSON.stringify({ path, options }) + "\\n");
      return remove(path, options);
    };
    syncBuiltinESMExports();
    const { makeTempDir } = await import(${JSON.stringify(new URL("./helpers/tmp.ts", import.meta.url).href)});
    const root = makeTempDir();
    root.cleanup();
  `);
  try {
    const child = spawnSync(process.execPath, [worker], {
      env: testEnvironment({ TMPDIR: parent.root, TMP: parent.root, TEMP: parent.root, NODE_V8_COVERAGE: "" }),
      encoding: "utf8", timeout: 30_000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    const removal = readFileSync(witness, "utf8").trim().split("\n").map(line =>
      JSON.parse(line) as { path: string; options: { maxRetries: number; retryDelay: number } });
    assert.deepEqual(removal.map(row => basename(row.path).replace(/-[^-]+$/u, "")), ["pm-vcs-eng", "pm-vcs-suite"]);
    for (const { path, options } of removal) {
      assert.ok(options.maxRetries > 0 && options.maxRetries <= 10 && options.retryDelay > 0);
      assert.equal(existsSync(path), false);
    }
  } finally { await parent.cleanup(); }
});
