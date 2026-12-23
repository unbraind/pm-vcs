import "./helpers/isolate-session.ts";
import { testKinds } from "./support/depth.ts";
import { testEnvironment } from "./helpers/test-environment.ts";
/** Differential mixed-storage, crash recovery and multi-process interleaving on real non-git trackers. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import zlib, { deflateSync } from "node:zlib";
import { syncBuiltinESMExports } from "node:module";
import { spawnSync } from "node:child_process";
import fs, { symlinkSync, mkdirSync, readdirSync, readFileSync, writeFileSync, lstatSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, mock, test } from "node:test";
import { PmClient } from "@unbrained/pm-cli/sdk";
import { createWorkspaceHarness } from "./helpers/workspace-harness.ts";
import { installPackedExtension } from "../scripts/pm-environment.ts";
import extension from "../index.ts";
import { collectGarbage } from "../engine/gc.ts";
import { destructionBoundary } from "../engine/destruction.ts";
import { ObjectStore, frameObject, hashObject } from "../engine/objects.ts";
import { objectFiles } from "../engine/object-files.ts";
import { PackStorage, PackRefusal, packBoundary } from "../engine/packs.ts";
import { Repository } from "../engine/repo.ts";
import { readFragmentRange, writeFragmented } from "../engine/fragments.ts";
import { benchmarkIndexedPacks } from "../scripts/pack-benchmark.ts";
import { makeTempDir, packageRoot } from "./helpers/tmp.ts";
import { discardChildCoverage } from "./helpers/sandbox.ts";

const temporary: ReturnType<typeof makeTempDir>[] = [];
afterEach(() => { mock.restoreAll(); syncBuiltinESMExports(); packBoundary.visit = () => {}; destructionBoundary.visit = () => {}; for (const dir of temporary.splice(0)) dir.cleanup(); });
/** Initialize a real tracker outside Git, using the pinned SDK rather than manufacturing PM records. */
async function fresh() {
  const dir = makeTempDir(); temporary.push(dir);
  await new PmClient({ cwd: dir.root, pmRoot: join(dir.root, ".agents/pm"), noExtensions: true }).init("packs", { defaults: true, author: "fixture" });
  return Repository.init(dir.root);
}
/** Deterministic pseudo-random corpus includes empty, repetitive and incompressible binary payloads. */
function corpus(repo: Repository, count = 24) {
  let seed = 1729;
  const entries = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    const bytes = Buffer.alloc(i * 79);
    for (let j = 0; j < bytes.length; j++) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; bytes[j] = seed >>> 24; }
    const payload = i % 3 === 0 ? Buffer.from("stable repeated payload".repeat(i)) : bytes;
    const id = repo.objects.write("blob", payload); entries.set(id, payload);
    repo.refs.compareAndSwap(`refs/metadata/fixture-${i}`, null, id);
  }
  return entries;
}
/** Assert logical identities and every read through a separately opened store, never cached test buffers. */
function equalReads(repo: Repository, entries: ReadonlyMap<string, Buffer>) {
  const reopened = new ObjectStore(join(repo.controlDirectory, "objects"));
  for (const [id, bytes] of entries) {
    assert.ok(reopened.has(id)); assert.deepEqual(reopened.readTyped(id, "blob"), bytes);
    assert.equal(hashObject("blob", reopened.read(id).payload), id);
  }
}
/** Run the installed engine in an independent process with Git discovery explicitly disabled. */
function worker(action: string, repo: Repository, boundary = 0) {
  return spawnSync(process.execPath, [join(packageRoot, "test/helpers/pack-worker.ts"), action, repo.root, String(boundary)], {
    env: { ...testEnvironment(), ...discardChildCoverage(), GIT_CEILING_DIRECTORIES: dirname(repo.root) }, encoding: "utf8", timeout: 30_000,
  });
}
/** Small fixture makes exhaustive boundary schedules fast while retaining both live and unreachable objects. */
function seed(repo: Repository) {
  const entries = corpus(repo, 2);
  const garbage = repo.objects.write("blob", Buffer.from("unreachable-garbage-payload"));
  return { entries, garbage };
}

/** Give each crash its own inode lifetimes and writer lease from a quiescent native fixture. */
function copyPackFixture(template: Repository): Repository {
  const dir = makeTempDir();
  temporary.push(dir);
  fs.cpSync(template.root, dir.root, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
  return Repository.open(dir.root);
}

test("random corpus reads, stable addresses and fragment ranges agree before and after compaction and GC", async () => {
  const repo = await fresh(); const entries = corpus(repo);
  const bytes = Buffer.from("binary-range-\u0000".repeat(1000));
  const fragmented = writeFragmented(repo.objects, bytes, 83); repo.refs.compareAndSwap("refs/metadata/fragmented", null, fragmented.manifestId);
  const garbage = repo.objects.write("blob", Buffer.from("collect-me"));
  equalReads(repo, entries); const result = repo.objects.compact();
  assert.ok(result.objects >= entries.size); assert.ok(result.packs > 0); assert.ok(result.packBytes > 0);
  assert.deepEqual([...repo.objects.walkLooseInventory()], []);
  equalReads(repo, entries);
  for (let i = 0; i < bytes.length; i += 379) assert.deepEqual(readFragmentRange(repo.objects, fragmented.manifestId, i, Math.min(i + 101, bytes.length)), bytes.subarray(i, i + 101));
  assert.deepEqual(collectGarbage(repo).candidates, [garbage]); collectGarbage(repo, true);
  assert.ok(!repo.objects.has(garbage)); equalReads(repo, entries);
  assert.deepEqual(readFragmentRange(repo.objects, fragmented.manifestId, 17, 2017), bytes.subarray(17, 2017));
  assert.equal(collectGarbage(repo, true).removed, 0);
  assert.equal(repo.objects.compact().objects, 0);
  const id = [...entries.keys()][1]; assert.equal(repo.objects.write("blob", entries.get(id)!), id);
  assert.deepEqual([...repo.objects.walkLooseInventory()], []);
});

for (const action of ["compact", "unpack", "gc"] as const) {
  test(`SIGKILL at every ${action} step converges without loss, duplicates or changed live reads`, async t => {
    const template = await fresh();
    const { entries, garbage } = seed(template);
    if (action !== "compact") template.objects.compact();
    const baseline = copyPackFixture(template);
    const steps: string[] = []; packBoundary.visit = (step) => steps.push(step);
    if (action === "compact") baseline.objects.compact(); else if (action === "unpack") baseline.objects.unpack(); else collectGarbage(baseline, true);
    packBoundary.visit = () => {}; assert.ok(steps.length > 0);
    const cuts = testKinds(steps.map((kind, index) => ({ kind, boundary: index + 1 })), row => row.kind);
    for (const { boundary } of cuts) {
      const repo = copyPackFixture(template);
      const crashed = worker(action, repo, boundary); assert.equal(crashed.signal, "SIGKILL", `${action} ${boundary}: ${crashed.stderr}`);
      repo.objects.recoverWriterLock();
      // All live reads remain equal even before a recovery run.
      equalReads(repo, entries);
      if (action === "compact") repo.objects.compact(); else if (action === "unpack") repo.objects.unpack(); else collectGarbage(repo, true);
      equalReads(repo, entries);
      if (action === "gc") assert.ok(!repo.objects.has(garbage));
      else assert.deepEqual(repo.objects.readTyped(garbage, "blob"), Buffer.from("unreachable-garbage-payload"));
      const ids = [...repo.objects.walkInventory()].map((item) => item.id);
      assert.equal(new Set(ids).size, ids.length, `duplicate after ${action} ${boundary}`);
      assert.equal(ids.filter(id => entries.has(id)).length, entries.size);
    }
    t.diagnostic(`${cuts.length}/${steps.length} native ${action} SIGKILL cuts recovered and verified`);
  });

  test(`a competing process cannot transition the same tracker at ANY ${action} boundary; peer reruns report success`, async () => {
    const repo = await fresh(); const { entries } = seed(repo); if (action !== "compact") repo.objects.compact();
    let boundaries = 0;
    packBoundary.visit = () => {
      boundaries++;
      const competitor = worker("contend", repo);
      assert.equal(competitor.status, 0, competitor.stderr);
    };
    if (action === "compact") repo.objects.compact(); else if (action === "unpack") repo.objects.unpack(); else collectGarbage(repo, true);
    packBoundary.visit = () => {}; assert.ok(boundaries > 0); equalReads(repo, entries);
    assert.equal(worker("compact", repo).status, 0);
    assert.equal(worker("gc", repo).status, 0); equalReads(repo, entries);
  });
}

test("pack erasure materializes survivors, permanently denies selected bytes and permits later compaction", async () => {
  const repo = await fresh(); const entries = corpus(repo, 3);
  writeFileSync(join(repo.root, "asset"), "unique-erasure-payload-734982615-long-enough"); repo.stage(["asset"]);
  const erased = repo.readIndex()[0].id;
  repo.setAuthority("fixture", "read-fixture", "erase-fixture"); repo.objects.compact();
  repo.obliterate("asset", "erase-fixture", "fixture-cleanup", new Date(1));
  assert.throws(() => repo.objects.read(erased), { code: "object_obliterated" });
  assert.ok(!repo.objects.has(erased)); equalReads(repo, entries);
  repo.objects.compact(); equalReads(repo, entries);
  const denial = repo.objects.denials()[0]; repo.objects.recordDenials([{ ...denial, pending: true }]);
  assert.throws(() => repo.objects.compact(), (error: unknown) => error instanceof PackRefusal && error.code === "pack_erasure_pending" && error.remedy.includes("obliterate"));
});

test("foreign files, incomplete foreign jobs and loose write temporaries are skipped with reasons", async () => {
  const repo = await fresh(); const entries = corpus(repo, 2);
  const directory = join(repo.controlDirectory, "objects/packs"); mkdirSync(directory);
  writeFileSync(join(directory, "foreign.json"), "{}"); mkdirSync(join(directory, `job-${"a".repeat(24)}`));
  const id = [...entries.keys()][0]; const loose = join(repo.controlDirectory, "objects", id.slice(0, 2), id.slice(2));
  writeFileSync(`${loose}.123.abcdef123456.tmp`, readFileSync(loose));
  writeFileSync(join(repo.controlDirectory, "objects/foreign.json"), "{}");
  writeFileSync(join(dirname(loose), "foreign.json"), "{}");
  const result = repo.objects.compact(); assert.equal(result.skipped.length, 5);
  assert.ok(result.skipped.every((entry) => entry.reason.length > 0));
  assert.equal(readFileSync(join(directory, "foreign.json"), "utf8"), "{}"); equalReads(repo, entries);
});

test("compaction skips zero-byte and truncated recognized loose temporaries before decoding", async () => {
  const repo = await fresh(); const entries = corpus(repo,2); const id = [...entries.keys()][0];
  const loose = join(repo.objects.storageRoot(),id.slice(0,2),id.slice(2));
  const empty = `${loose}.123.abcdef123456.tmp`; const truncated = `${loose}.456.abcdef123456.tmp`;
  writeFileSync(empty,Buffer.alloc(0)); writeFileSync(truncated,Buffer.from([0x78,0x9c]));
  const report = repo.objects.compact(); assert.equal(report.skippedCount,2);
  assert.ok(report.skipped.every((record) => record.reason.includes("temporary")));
  assert.equal(readFileSync(empty).length,0); assert.deepEqual(readFileSync(truncated),Buffer.from([0x78,0x9c])); equalReads(repo,entries);
});

test("corrupt pack fails before loose retirement or GC deletion; indexed range corruption never returns altered bytes", async () => {
  const repo = await fresh(); const entries = corpus(repo, 3); repo.objects.compact();
  const directory = join(repo.controlDirectory, "objects/packs"); const pack = join(directory, readdirSync(directory).find((name) => name.endsWith(".pack"))!);
  const original = readFileSync(pack); const damaged = Buffer.from(original); damaged[damaged.length - 1] ^= 255; writeFileSync(pack, damaged);
  const loose = repo.objects.write("blob", Buffer.from("keep loose on pack failure"));
  assert.throws(() => repo.objects.compact(), { code: "corrupt_pack" });
  assert.throws(() => collectGarbage(repo, true), { code: "corrupt_pack" }); assert.ok(repo.objects.has(loose));
  let refusals = 0; for (const id of entries.keys()) { try { repo.objects.read(id); } catch { refusals++; } } assert.ok(refusals > 0);
  writeFileSync(pack, original); equalReads(repo, entries);
  const brokenIndex = Buffer.from(original); brokenIndex.writeUInt32BE(0xffffffff, 8); writeFileSync(pack, brokenIndex);
  assert.throws(() => repo.objects.read([...entries.keys()][0]), { code: "corrupt_pack" });
});

test("bounded and streamed typed readers consume packs; compact SDK and command work without git", async () => {
  const repo = await fresh(); const id = repo.objects.write("manifest", Buffer.from("line\n"));
  const big = repo.objects.write("blob", Buffer.alloc(20_000));
  const manifest = JSON.parse(readFileSync(join(packageRoot, "manifest.json"), "utf8"));
  const harness = await createWorkspaceHarness(extension, { capabilities: manifest.capabilities });
  const result = await harness.runCommand({ command: "vcs compact", pmRoot: join(repo.root, ".agents/pm") });
  assert.equal(result.errorMessage, undefined); assert.ok(![...repo.objects.walkLooseInventory()].length);
  assert.deepEqual(repo.objects.readBoundedTyped(id, "manifest"), Buffer.from("line\n"));
  assert.deepEqual([...repo.objects.readLines(id, "manifest")], ["line"]);
  assert.ok(repo.objects.hasType(id, "manifest")); assert.ok(!repo.objects.hasType(id, "blob"));
  assert.throws(() => repo.objects.readBoundedTyped(id, "blob"), { code: "object_type_mismatch" });
  assert.throws(() => [...repo.objects.readLines(id, "blob")], { code: "object_type_mismatch" });
  assert.throws(() => repo.objects.readBoundedTyped(big, "blob"), { code: "object_payload_limit" });
  repo.objects.unpack(); assert.equal(lstatSync(join(repo.controlDirectory, "objects", id.slice(0, 2), id.slice(2))).isFile(), true);
  rmSync(join(repo.controlDirectory, "objects/packs"), { recursive: true });
});


test("shipped compact command reads and collects packs with no Git executable or subprocess", async () => {
  const repo = await fresh(); const entries = corpus(repo, 4); installPackedExtension(repo.root);
  const nodeOnly = join(repo.root, "node-only"); mkdirSync(nodeOnly); symlinkSync(process.execPath, join(nodeOnly, "node"));
  const env = { ...testEnvironment(), ...discardChildCoverage(), PATH: nodeOnly, GIT_CEILING_DIRECTORIES: dirname(repo.root),
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${new URL("./helpers/forbid-git.ts", import.meta.url).href}` };
  const cli = join(packageRoot, "node_modules/@unbrained/pm-cli/dist/cli.js");
  const json = spawnSync(process.execPath, [cli, "vcs", "compact", "--json"], { cwd: repo.root, env, encoding: "utf8" });
  assert.equal(json.status, 0, json.stderr); assert.equal(JSON.parse(json.stdout).compact.objects, 4);
  const toon = spawnSync(process.execPath, [cli, "vcs", "compact"], { cwd: repo.root, env, encoding: "utf8" });
  assert.equal(toon.status, 0, toon.stderr); assert.match(toon.stdout, /objects: 0/); equalReads(repo, entries);
});


/** Write an independently constructed physical pack, so validation tests do not mirror the writer. */
function forgedPack(repo: Repository, index: string, body: Buffer, magic = "PMVCSP1\n") {
  const directory = join(repo.controlDirectory, "objects/packs"); mkdirSync(directory, { recursive: true });
  const encoded = Buffer.from(index); const header = Buffer.alloc(12); header.write(magic); header.writeUInt32BE(encoded.length, 8);
  const bytes = Buffer.concat([header, encoded, body]); const id = createHash("sha256").update(bytes).digest("hex");
  const path = join(directory, `${id}.pack`); writeFileSync(path, bytes); return path;
}

test("malformed indexes, frames and range boundaries fail closed before modifying loose sources", async () => {
  const repo = await fresh(); const payload = Buffer.from("known member"); const id = hashObject("blob", payload);
  const body = deflateSync(frameObject("blob", payload)); const entry = [id, 0, body.length, "blob"];
  const backend = new PackStorage(join(repo.controlDirectory, "objects"));
  for (const value of ["{", "{{", "null", "[]", '["foreign"]', JSON.stringify([[id]]), JSON.stringify([[1, 0, body.length, "blob"]]),
    JSON.stringify([["invalid", 0, body.length, "blob"]]), JSON.stringify([[id, 1, body.length, "blob"]]),
    JSON.stringify([[id, 0, "length", "blob"]]), JSON.stringify([[id, 0, 0, "blob"]]), JSON.stringify([[id, 0, body.length, "unknown"]]),
    JSON.stringify([[id, 0, body.length - 1, "blob"]]), JSON.stringify([entry, entry])]) {
    const path = forgedPack(repo, value, body); assert.throws(() => backend.read(id), { code: "corrupt_pack" }); rmSync(path);
  }
  const magic = forgedPack(repo, JSON.stringify([entry]), body, "FOREIGN!"); assert.throws(() => backend.read(id), { code: "corrupt_pack" }); rmSync(magic);
  const short = forgedPack(repo, JSON.stringify([entry]), body); writeFileSync(short, Buffer.alloc(3));
  assert.throws(() => backend.read(id), { code: "corrupt_pack" }); rmSync(short);
  for (const data of [deflateSync(frameObject("record", payload)), deflateSync(frameObject("blob", Buffer.from("wrong bytes")))]) {
    const path = forgedPack(repo, JSON.stringify([[id, 0, data.length, "blob"]]), data);
    assert.throws(() => backend.read(id), { code: "corrupt_pack" }); rmSync(path);
  }
  const directory = join(repo.controlDirectory, "objects/packs"); rmSync(directory, { recursive: true }); writeFileSync(directory, "foreign storage root");
  assert.throws(() => backend.files(), { code: "corrupt_pack" }); assert.throws(() => backend.recover(), { code: "corrupt_pack" });
});

test("ownership recovery ignores foreign markers and unknown children, and resumes interrupted owned cleanup", async () => {
  const repo = await fresh(); const entries = corpus(repo, 2); const directory = join(repo.controlDirectory, "objects/packs"); mkdirSync(directory);
  for (let i = 0; i < 3; i++) {
    const name = `job-${String(i).repeat(24)}`; const job = join(directory, name); mkdirSync(job);
    writeFileSync(join(job, "owner"), i === 0 ? "foreign" : `pm-vcs-pack-1 ${name}\n`);
    if (i === 1) writeFileSync(join(job, "unowned"), "preserve");
    if (i === 2) mkdirSync(join(job, "payload"));
  }
  let visited = 0; packBoundary.visit = (step) => { if (step === "staged" && visited++ === 0) throw new Error("interrupted staging"); };
  assert.throws(() => repo.objects.compact(), /interrupted staging/);
  packBoundary.visit = (step) => { if (step === "recovered") throw new Error("interrupted cleanup"); };
  assert.throws(() => repo.objects.compact(), /interrupted cleanup/);
  packBoundary.visit = () => {}; const report = repo.objects.compact(); assert.equal(report.skipped.length, 3); equalReads(repo, entries);
});

test("bounded batches retain oversized objects loose and split larger corpora into independently readable packs", async () => {
  const repo = await fresh();
  const entries = new Map<string, Buffer>();
  for (const size of [9 * 1024 * 1024, 9 * 1024 * 1024 + 1, 16 * 1024 * 1024]) {
    const bytes = Buffer.alloc(size, size % 255); entries.set(repo.objects.write("blob", bytes), bytes);
  }
  const result = repo.objects.compact(); assert.equal(result.packs, 2); assert.equal(result.skipped.length, 1);
  assert.equal([...repo.objects.walkLooseInventory()].length, 1); equalReads(repo, entries);
});

test("publication accepts an identical peer result and refuses conflicting destinations and native link failures", async () => {
  for (const mode of ["same", "conflict", "link"] as const) {
    const repo = await fresh(); const entries = corpus(repo, 2);
    const link = fs.linkSync;
    mock.method(fs, "linkSync", (...args: Parameters<typeof fs.linkSync>) => {
      const [source, destination] = args;
      if (String(source).endsWith("payload") && String(destination).endsWith(".pack")) {
        if (mode === "link") throw Object.assign(new Error("link unavailable"), { code: "EIO" });
        writeFileSync(destination, mode === "same" ? readFileSync(source) : Buffer.from("conflicting peer"));
      }
      return link(...args);
    }); syncBuiltinESMExports();
    if (mode === "same") { assert.equal(repo.objects.compact().objects, 2); equalReads(repo, entries); }
    else {
      assert.throws(() => repo.objects.compact(), { code: mode === "link" ? "EIO" : "corrupt_pack" });
      assert.equal([...repo.objects.walkLooseInventory()].length, 2);
    }
    mock.restoreAll(); syncBuiltinESMExports();
  }
});

test("descriptor lookup tolerates pack retirement and preserves operational open failures", async () => {
  const repo = await fresh(); const entries = corpus(repo, 2); repo.objects.compact();
  const backend = new PackStorage(join(repo.controlDirectory, "objects"));
  const open = fs.openSync;
  for (const code of ["ENOENT", "EACCES"]) {
    mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
      if (String(args[0]).endsWith(".pack")) throw Object.assign(new Error("injected open failure"), { code });
      return open(...args);
    }); syncBuiltinESMExports();
    if (code === "ENOENT") assert.equal(backend.read([...entries.keys()][0]), undefined);
    else assert.throws(() => backend.read([...entries.keys()][0]), { code });
    mock.restoreAll(); syncBuiltinESMExports();
  }
});

test("public tracker benchmark measures nonempty loose and packed storage and verifies all reads after GC", () => {
  const result = benchmarkIndexedPacks(join(packageRoot, ".agents/pm"), 9);
  assert.ok(result.trackerFiles > 0); assert.ok(result.objects > 100);
  assert.equal(result.verifiedReads, result.objects * 2); assert.equal(result.gcRemoved, 0);
  assert.ok(result.loose.files > result.packed.files); assert.equal(result.loose.read.samples, 9);
  assert.ok(result.packed.read.medianMs > 0);
});


test("physical inventory names real pack files and verified compressed ranges", async () => {
  const repo = await fresh(); corpus(repo, 3); repo.objects.compact();
  for (const entry of repo.objects.inventory()) {
    assert.ok(lstatSync(entry.path).isFile()); assert.ok(entry.packed);
    assert.deepEqual(repo.objects.readInventoryObject(entry.id, entry.path), entry.object);
    assert.ok(entry.packed.offset + entry.packed.length <= lstatSync(entry.path).size);
    assert.throws(() => repo.objects.readInventoryObject("f".repeat(64), entry.path), { code: "corrupt_pack" });
  }
});

test("mixed duplicate packed and loose garbage is collected once without losing survivors", async () => {
  const repo = await fresh(); const { entries, garbage } = seed(repo); repo.objects.compact();
  const directory = join(repo.controlDirectory, "objects", garbage.slice(0, 2)); mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, garbage.slice(2)), deflateSync(frameObject("blob", Buffer.from("unreachable-garbage-payload"))));
  assert.equal(collectGarbage(repo, true).removed, 2); assert.ok(!repo.objects.has(garbage)); equalReads(repo, entries);
});

test("loose presence preserves operational errors through the common descriptor resolver", async () => {
  const repo = await fresh(); const id = hashObject("blob", Buffer.from("retry survivor"));
  const directory = join(repo.controlDirectory, "objects", id.slice(0, 2)); mkdirSync(directory, { recursive: true });
  const path = join(directory, id.slice(2)); const open = fs.openSync;
  mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    if (args[0] === path) throw Object.assign(new Error("operational open failure"), { code: "EACCES" });
    return open(...args);
  }); syncBuiltinESMExports();
  assert.throws(() => repo.objects.has(id), { code: "EACCES" }); mock.restoreAll(); syncBuiltinESMExports();
  mkdirSync(path); assert.equal(repo.objects.has(id), false);
  assert.throws(() => repo.objects.read(id), { code: "EISDIR" }); rmSync(path, { recursive: true });
});


test("agent compaction receipts bound foreign records and report exact omission counts", async () => {
  const repo = await fresh(); const directory = join(repo.controlDirectory, "objects/packs"); mkdirSync(directory);
  for (let i = 0; i < 40; i++) writeFileSync(join(directory, `foreign-${i}.json`), "{}");
  const result = repo.objects.compact(); assert.equal(result.skipped.length, 20);
  assert.equal(result.skippedCount, 40); assert.equal(result.omittedSkipped, 20);
  assert.equal(readdirSync(directory).length, 40);
});


test("maintenance rejects aliased roots before recovery can delete a different lease owner's staging", async () => {
  const repo = await fresh(); corpus(repo, 2); repo.objects.compact();
  const directory = join(repo.controlDirectory, "objects/packs"); const name = `job-${"c".repeat(24)}`;
  const job = join(directory, name); mkdirSync(job); writeFileSync(join(job, "owner"), `pm-vcs-pack-1 ${name}\n`); writeFileSync(join(job, "payload"), "owned interrupted staging");
  const alias = join(repo.root, "object-alias"); symlinkSync(join(repo.controlDirectory, "objects"), alias, "dir");
  const store = new ObjectStore(alias);
  for (const action of [() => store.compact(), () => store.unpack()]) {
    assert.throws(action, { code: "unsupported_erasure_storage" }); assert.ok(lstatSync(job).isDirectory());
  }
  const empty = new ObjectStore(join(repo.root, "empty/objects")); assert.equal(empty.compact().objects, 0);
});


test("cleanup preserves foreign additions at every staging boundary and reports them without retaining owned bytes", async () => {
  for (const boundary of ["owner", "staged", "published", "retired", "staging-payload-retired", "staging-owner-retired"]) {
    const repo = await fresh(); const entries = corpus(repo, 2); let note: string | undefined;
    packBoundary.visit = (step) => {
      if (step !== boundary || note !== undefined) return;
      const directory = join(repo.controlDirectory, "objects/packs");
      const name = readdirSync(directory).find((entry) => entry.startsWith("job-"))!;
      note = join(directory, name, "foreign.txt"); writeFileSync(note, "foreign record remains owned by its writer");
    };
    const result = repo.objects.compact(); packBoundary.visit = () => {};
    assert.ok(note); assert.equal(readFileSync(note, "utf8"), "foreign record remains owned by its writer");
    assert.equal(result.skippedCount, 1); assert.match(result.skipped[0].name, /^packs\/job-/);
    assert.equal(fs.existsSync(join(dirname(note), "payload")), false); assert.equal(fs.existsSync(join(dirname(note), "owner")), false);
    equalReads(repo, entries);
  }
});

test("authorized erasure requires explicit purge for interrupted staging and foreign records", async () => {
  const repo = await fresh(); writeFileSync(join(repo.root, "asset"), "selected-staging-payload-749681235-long-enough"); repo.stage(["asset"]);
  const selected = repo.readIndex()[0].id; repo.setAuthority("fixture", "read-fixture", "erase-fixture");
  let directory: string | undefined;
  packBoundary.visit = (step) => {
    if (step !== "staged") return;
    const packs = join(repo.controlDirectory, "objects/packs"); const name = readdirSync(packs).find((entry) => entry.startsWith("job-"))!;
    directory = join(packs, name); writeFileSync(join(directory, "foreign.txt"), "preserve unrelated writer notes");
    throw new Error("interrupted owned staging");
  };
  assert.throws(() => repo.objects.compact(), /interrupted owned staging/); packBoundary.visit = () => {}; assert.ok(directory);
  assert.throws(() => repo.obliterate("asset", "erase-fixture", "fixture-cleanup", new Date(1)), { code: "unverifiable" });
  assert.equal(readFileSync(join(directory, "foreign.txt"), "utf8"), "preserve unrelated writer notes");
  const receipt = repo.obliterate("asset", "erase-fixture", "fixture-cleanup", new Date(1), { purgeUnaccounted: true });
  assert.equal(receipt.purge.deleted, 3);
  assert.equal(fs.existsSync(join(directory, "payload")), false); assert.equal(fs.existsSync(join(directory, "owner")), false);
  assert.equal(fs.existsSync(join(directory, "foreign.txt")), false);
  assert.throws(() => repo.objects.read(selected), { code: "object_obliterated" });
});

test("cleanup preserves operational directory errors and retry keeps verified published reads", async () => {
  const repo = await fresh(); const entries = corpus(repo, 2); const remove = fs.rmdirSync;
  mock.method(fs, "rmdirSync", (...args: Parameters<typeof fs.rmdirSync>) => {
    if (String(args[0]).includes("job-")) throw Object.assign(new Error("directory unavailable"), { code: "EACCES" });
    return remove(...args);
  }); syncBuiltinESMExports();
  assert.throws(() => repo.objects.compact(), { code: "EACCES" }); mock.restoreAll(); syncBuiltinESMExports();
  equalReads(repo, entries); repo.objects.compact(); equalReads(repo, entries);
});


test("every pack data reader retains the decoded-size bound and checks the indexed kind", async () => {
  const repo = await fresh();
  for (const mode of ["oversized", "kind"] as const) {
    const payload = mode === "oversized" ? Buffer.alloc(16 * 1024 * 1024 + 1) : Buffer.from("line\n");
    const id = hashObject("blob",payload); const compressed = deflateSync(frameObject("blob",payload));
    if (mode === "oversized") { repo.objects.write("blob",payload); assert.deepEqual(repo.objects.readTyped(id,"blob"),payload); rmSync(join(repo.objects.storageRoot(),id.slice(0,2),id.slice(2))); }
    const pack = forgedPack(repo,JSON.stringify([[id,0,compressed.length,mode === "kind" ? "record" : "blob"]]),compressed);
    const inflate = zlib.inflateSync;
    mock.method(zlib,"inflateSync",(...args: Parameters<typeof zlib.inflateSync>) => {
      const decoded = inflate(...args);
      assert.ok(decoded.length <= 16 * 1024 * 1024,"a pack inflater returned an oversized allocation before rejecting it");
      return decoded;
    }); syncBuiltinESMExports();
    for (const read of [
      () => repo.objects.read(id), () => repo.objects.readTyped(id,"blob"), () => repo.objects.readIfType(id,mode === "kind" ? "record" : "blob"),
      () => repo.objects.readBoundedTyped(id,"blob",32 * 1024 * 1024), () => [...repo.objects.readChunks(id,"blob")],
      () => [...repo.objects.readLines(id,"blob")], () => repo.objects.readInventoryObject(id,pack),
      () => [...new PackStorage(repo.objects.storageRoot()).inventory()],
    ]) assert.throws(read,{code:"corrupt_pack"},mode);
    assert.deepEqual(repo.objects.state(id),{kind:"corrupt",code:"corrupt_pack"});
    mock.restoreAll(); syncBuiltinESMExports(); rmSync(pack);
  }
  const exact = repo.objects.write("blob",Buffer.from("12345678")); const extra = repo.objects.write("blob",Buffer.from("123456789"));
  for (const packed of [false,true]) {
    if (packed) repo.objects.compact();
    assert.deepEqual(repo.objects.readBoundedTyped(exact,"blob",8),Buffer.from("12345678"));
    assert.throws(() => repo.objects.readBoundedTyped(extra,"blob",8),{code:"object_payload_limit"});
  }
});


test("compaction recovery preserves a newly arrived duplicate outside its recorded set until a fresh request", async () => {
 const repo=await fresh();const first=Buffer.from("first packed live source");const firstId=repo.objects.write("blob",first);repo.objects.compact();const second=Buffer.from("interrupted compaction source");const secondId=repo.objects.write("blob",second);
 packBoundary.visit=step=>{if(step==="published")throw new Error("interrupted published compaction");};assert.throws(()=>repo.objects.compact(),/interrupted published compaction/);packBoundary.visit=()=>{};
 const path=join(repo.objects.storageRoot(),firstId.slice(0,2),firstId.slice(2));mkdirSync(dirname(path),{recursive:true});writeFileSync(path,deflateSync(frameObject("blob",first)));
 const result=repo.objects.compact();assert.ok(lstatSync(path).isFile());assert.equal(result.destruction.planned,1);equalReads(repo,new Map([[firstId,first],[secondId,second]]));
 const backend=new PackStorage(repo.objects.storageRoot());assert.deepEqual(backend.locations(new Set(backend.files())),[]);
 repo.objects.compact();assert.equal(lstatSync(path,{throwIfNoEntry:false}),undefined);equalReads(repo,new Map([[firstId,first],[secondId,second]]));
});

test("compaction preserves a peer replacement of either a duplicate or newly packed loose source", async () => {
 for(const duplicate of [false,true]){
  const repo=await fresh();const bytes=Buffer.from(`peer representation ${duplicate}`);const id=repo.objects.write("blob",bytes);if(duplicate)repo.objects.compact();const path=join(repo.objects.storageRoot(),id.slice(0,2),id.slice(2));mkdirSync(dirname(path),{recursive:true});if(duplicate)writeFileSync(path,deflateSync(frameObject("blob",bytes)));
  let changed=false;destructionBoundary.visit=(step,name)=>{if(step==="before-delete"&&name===`objects/${id.slice(0,2)}/${id.slice(2)}`&&!changed){changed=true;fs.renameSync(path,join(repo.root,"retained-original"));writeFileSync(path,deflateSync(frameObject("blob",bytes)));}};
  assert.throws(()=>repo.objects.compact(),error=>error instanceof Error&&"code"in error&&error.code==="destructive_target_changed"&&"receipt"in error&&(error.receipt as {skipped:number}).skipped===1);destructionBoundary.visit=()=>{};assert.ok(changed);assert.ok(lstatSync(path).isFile());assert.deepEqual(repo.objects.readTyped(id,"blob"),bytes);
 }
});


for (const action of ["compact", "unpack", "gc"] as const) test(`relative-root SIGKILL at EVERY ${action} boundary preserves namespace and resumes to a completed receipt`,async t=>{
 const template=await fresh();const {entries,garbage}=seed(template);if(action!=="compact")template.objects.compact();const baseline=copyPackFixture(template);const steps:string[]=[];packBoundary.visit=step=>steps.push(step);
 if(action==="compact")baseline.objects.compact();else if(action==="unpack")baseline.objects.unpack();else collectGarbage(baseline,true);packBoundary.visit=()=>{};
 for(const {boundary} of testKinds(steps.map((kind,index)=>({kind,boundary:index+1})),row=>row.kind)){
  const repo=copyPackFixture(template);const shadow=join(repo.root,"cwd-shadow");mkdirSync(shadow);writeFileSync(join(shadow,"guard"),"foreign namespace sentinel");
  const crashed=worker(`relative-${action}`,repo,boundary);assert.equal(crashed.signal,"SIGKILL",`${boundary}/${steps[boundary-1]}: ${crashed.stderr}`);repo.objects.recoverWriterLock();equalReads(repo,entries);
  for(let retry=0;retry<2;retry++){const resumed=worker(`relative-${action}`,repo);assert.equal(resumed.status,0,resumed.stderr);assert.equal((JSON.parse(resumed.stdout) as {status:string}).status,"completed");equalReads(repo,entries);}
  if(action==="gc")assert.equal(repo.objects.has(garbage),false);else assert.deepEqual(repo.objects.readTyped(garbage,"blob"),Buffer.from("unreachable-garbage-payload"));
  assert.deepEqual(readdirSync(shadow),["guard"]);assert.equal(readFileSync(join(shadow,"guard"),"utf8"),"foreign namespace sentinel");const ids=[...repo.objects.walkInventory()].map(entry=>entry.id);assert.equal(new Set(ids).size,ids.length);
 }
 assert.ok(steps.length>0);t.diagnostic(`${testKinds(steps, kind=>kind).length} native ${action} SIGKILL cuts with relative construction and cwd changes at every publication boundary; two successful replays per cut`);
});

test("owned publication aliases settle before a new compaction or unpack deletion snapshot",async()=>{
 for(const action of ["unpack","compact","gc"] as const){const repo=await fresh();const bytes=Buffer.from("retained alias recovery 639185");const id=repo.objects.write("blob",bytes);repo.refs.compareAndSwap("refs/metadata/live",null,id);if(action==="gc")repo.objects.write("blob",Buffer.from("discardable recovery alias 718239"));if(action==="compact")repo.objects.compact();let cut=false;
  packBoundary.visit=step=>{if(step==="published"&&!cut){cut=true;throw new Error("published alias interrupted");}};assert.throws(()=>action==="compact"?repo.objects.unpack():repo.objects.compact(),/published alias interrupted/);packBoundary.visit=()=>{};
  if(action==="unpack")repo.objects.unpack();else if(action==="compact")repo.objects.compact();else collectGarbage(repo,true);assert.deepEqual(repo.objects.readTyped(id,"blob"),bytes);assert.equal(readdirSync(join(repo.objects.storageRoot(),"packs")).some(name=>name.startsWith("job-")),false);
 }
});

test("public staging recovery validates its sources and holds the store lease through every cleanup boundary",async()=>{
 const repo=await fresh();const id=repo.objects.write("blob",Buffer.from("public recovery lease data 617235"));let cut=false;packBoundary.visit=step=>{if(step==="published"&&!cut){cut=true;throw new Error("owned recovery fixture");}};assert.throws(()=>repo.objects.compact(),/owned recovery fixture/);packBoundary.visit=step=>{if(step.startsWith("staging-")||step==="recovered")assert.equal(readFileSync(join(repo.controlDirectory,"objects.lock"),"utf8"),String(process.pid));};new PackStorage(repo.objects.storageRoot()).recover();packBoundary.visit=()=>{};assert.equal(lstatSync(join(repo.controlDirectory,"objects.lock"),{throwIfNoEntry:false}),undefined);assert.deepEqual(repo.objects.readTyped(id,"blob"),Buffer.from("public recovery lease data 617235"));
});

test("staging recovery preserves every peer mutation of a previously validated canonical source",async()=>{
 for(const mode of ["replace","missing","ctime","size","mtime"]){const repo=await fresh();const bytes=Buffer.from("peer recovery fences 916257");const id=repo.objects.write("blob",bytes);let published=false;packBoundary.visit=step=>{if(step==="published"&&!published){published=true;throw new Error("published recovery fixture");}};assert.throws(()=>repo.objects.compact(),/published recovery fixture/);packBoundary.visit=()=>{};const canonical=new PackStorage(repo.objects.storageRoot()).files()[0];const original=readFileSync(canonical);let changed=false;
  if(mode==="size"||mode==="mtime")destructionBoundary.visit=(step,path)=>{if(step!=="deleted"||!path.endsWith("/payload")||changed)return;changed=true;if(mode==="size")fs.appendFileSync(canonical,"foreign appended data");else fs.utimesSync(canonical,new Date(5000),new Date(5000));};
  else packBoundary.visit=step=>{if(step!=="recovered"||changed)return;changed=true;if(mode==="replace"){fs.renameSync(canonical,canonical+".retained");writeFileSync(canonical,original);}else if(mode==="missing")rmSync(canonical);else fs.chmodSync(canonical,lstatSync(canonical).mode&0o777);};
  assert.throws(()=>repo.objects.unpack(),{code:"destructive_target_changed"});packBoundary.visit=()=>{};destructionBoundary.visit=()=>{};assert.ok(changed);if(mode!=="missing")assert.ok(lstatSync(canonical).isFile());assert.equal(lstatSync(join(repo.objects.storageRoot(),id.slice(0,2),id.slice(2))).isFile(),true);
 }
});

test("a peer retiring a pinned staging alias is reported as absence and never invalidates the published pack",async()=>{
 const repo=await fresh();const bytes=Buffer.from("retained peer alias 893165");const id=repo.objects.write("blob",bytes);let published=false;let retired=false;packBoundary.visit=step=>{if(step==="published")published=true;};objectFiles.opened=(_file,path)=>{if(published&&!retired&&path.endsWith("/payload")){retired=true;rmSync(path);}};
 try{const result=repo.objects.compact();assert.equal(result.destruction.status,"completed");assert.equal(result.packs,1);assert.equal(retired,true);assert.deepEqual(repo.objects.readTyped(id,"blob"),bytes);}finally{objectFiles.opened=()=>{};packBoundary.visit=()=>{};}
});


test("pack recovery refuses a directory swapped for a foreign file after inventory validation", async () => {
 const repo=await fresh();const directory=join(repo.objects.storageRoot(),"packs");mkdirSync(directory,{recursive:true});const backup=join(repo.root,"foreign-pack-directory");const original=ObjectStore.prototype.walkLooseInventory;let swapped=false;
 mock.method(ObjectStore.prototype,"walkLooseInventory",function*(this:ObjectStore){yield*original.call(this);if(!swapped){swapped=true;fs.renameSync(directory,backup);writeFileSync(directory,"foreign replacement sentinel");}});
 assert.throws(()=>new PackStorage(repo.objects.storageRoot()).recover(),{code:"corrupt_pack"});assert.ok(swapped);assert.equal(readFileSync(directory,"utf8"),"foreign replacement sentinel");assert.ok(lstatSync(backup).isDirectory());
});
