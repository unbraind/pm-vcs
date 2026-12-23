import "./helpers/isolate-session.ts";
import { testDepth } from "./support/depth.ts";
import { assertCompleteCuts } from "./helpers/crash-matrix.ts";
import { lifecycleSequence } from "./helpers/lifecycle-sequences.ts";
import { expectedLifecycleModel, lifecycleCrashSteps, lifecycleParts, lifecycleRebuildSeeds, lifecycleSeedRange } from "./helpers/lifecycle-model.ts";
import { testEnvironment } from "./helpers/test-environment.ts";
/** Durable purge authority follows owned file/root lifetimes on real non-git repositories. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import fs, { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { afterEach, mock, test } from "node:test";
import { fixture, foreign, retiredPending, interruptedUnpack, cleanupFixtures } from "./helpers/lifecycle-fixtures.ts";
import { Repository } from "../engine/repo.ts";
import { accountabilityBoundary, accountErasureStorage, erasurePurge, type ErasurePurgeEntry } from "../engine/erasure-accountability.ts";
import { erasureScanBoundary, ErasureStorageRefusal } from "../engine/erasure-scan.ts";
import { objectFiles } from "../engine/object-files.ts";
import { packageRoot } from "./helpers/tmp.ts";
import { discardChildCoverage } from "./helpers/sandbox.ts";

const empty = { forbiddenIds: new Set<string>(), forbiddenPayloads: new Set<string>() };
afterEach(() => { mock.restoreAll(); syncBuiltinESMExports(); accountabilityBoundary.visit = () => {}; erasureScanBoundary.visit = () => {}; cleanupFixtures(); assert.equal(objectFiles.active.size, 0); });
test("review: a purged dormant instance can be unlinked, removed and pruned before another obliteration", async () => {
  const f = await fixture(); const path = join(f.dir.root, "secondary"); f.repo.linkInstance("secondary", path);
  foreign(join(path, ".pmvcs/objects")); const first = f.repo.obliterate(f.id, "erase-fixture", "incident", new Date(1), { purgeUnaccounted: true }); assert.equal(first.purge.deleted, 1);
  const journal = join(f.repo.controlDirectory, "erasure-purge.json"); const before = JSON.parse(readFileSync(journal, "utf8")) as { operations: Record<string, ErasurePurgeEntry[]> };
  f.repo.unlinkInstance("secondary"); rmSync(path, { recursive: true, force: true }); f.repo.pruneRetiredInstance(relative(f.repo.root, path), "erase-fixture", "removed", new Date(1));
  const result = f.repo.obliterate("second", "erase-fixture", "incident", new Date(1)); assert.equal(result.storage.accountable, true);
  assert.deepEqual((JSON.parse(readFileSync(journal, "utf8")) as typeof before).operations[f.id], before.operations[f.id], "completed receipts remain unchanged historical audit facts");
  assert.equal(f.repo.obliterate(f.id, "erase-fixture", "incident", new Date(1)).purge.deleted, 1);
});

test("pending authority is cancelled for retired, missing or replaced roots without following their pathnames", async () => {
  const f = await fixture(); const control = f.repo.controlDirectory; const roots = [join(f.dir.root, "dormant/objects")]; const cut = new ErasureStorageRefusal("unverifiable", "temporary-storage");
  for (const mode of ["root_retired", "root_missing", "root_replaced", "legacy_authorization"] as const) {
    mkdirSync(roots[0], { recursive: true }); const file = foreign(roots[0]); const id = createHash("sha256").update(mode).digest("hex").slice(0, 32);
    accountabilityBoundary.visit = step => { if (step === "purge-planned") throw cut; };
    assert.throws(() => f.repo.objects.withWriteLock(() => { const purge = erasurePurge(control, id, roots, true); accountErasureStorage(roots, { ...empty, purge: purge.purge }); }), error => error === cut); accountabilityBoundary.visit = () => {};
    const journal = join(control, "erasure-purge.json");
    if (mode === "legacy_authorization") { const data = JSON.parse(readFileSync(journal, "utf8")) as { operations: Record<string, ErasurePurgeEntry[]> }; delete (data.operations[id][0] as { root?: string }).root; delete (data.operations[id][0] as { rootIdentity?: string }).rootIdentity; writeFileSync(journal, JSON.stringify(data)); }
    if (mode === "root_missing") rmSync(roots[0], { recursive: true, force: true });
    if (mode === "root_replaced") { renameSync(roots[0], `${roots[0]}-old`); mkdirSync(roots[0]); foreign(roots[0]); }
    const scope = mode === "root_retired" ? [] : roots;
    const receipt = f.repo.objects.withWriteLock(() => erasurePurge(control, id, scope, false).receipt());
    assert.equal(receipt.cancelled, 1); assert.equal(receipt.files[0].reason, mode); assert.equal(receipt.deleted, 0);
    if (mode !== "root_missing") assert.ok(existsSync(file));
    rmSync(roots[0], { recursive: true, force: true });
  }
});

test("a pending file cannot transfer deletion authority to a replacement root even when its inode is retained", async () => {
  const f = await fixture(); const root = join(f.dir.root, "replace-root/objects"); const file = foreign(root); const cut = new ErasureStorageRefusal("unverifiable", "temporary-storage");
  accountabilityBoundary.visit = step => { if (step === "purge-planned") throw cut; };
  assert.throws(() => f.repo.objects.withWriteLock(() => { const purge = erasurePurge(f.repo.controlDirectory, f.id, [root], true); accountErasureStorage(root, { ...empty, purge: purge.purge }); }), failure => failure === cut);
  let moved = false;
  accountabilityBoundary.visit = step => { if (step === "purge-planned" && !moved) { moved = true; renameSync(root, `${root}-retired`); mkdirSync(root); linkSync(join(`${root}-retired`, "foreign"), file); } };
  assert.throws(() => f.repo.objects.withWriteLock(() => { const purge = erasurePurge(f.repo.controlDirectory, f.id, [root], false); accountErasureStorage(root, { ...empty, purge: purge.purge }); }), { code: "unverifiable" });
  accountabilityBoundary.visit = () => {}; assert.ok(moved); assert.ok(existsSync(file));
  const receipt = f.repo.objects.withWriteLock(() => erasurePurge(f.repo.controlDirectory, f.id, [root], false).receipt()); assert.equal(receipt.cancelled, 1); assert.equal(receipt.files[0].reason, "root_replaced");
  rmSync(file); assert.equal(accountErasureStorage(root, empty).accountable, true);
});

test("root-bound journals retain strict validation and do not read historical paths or authorize outside roots", async () => {
  const f = await fixture(); const root = join(f.dir.root, "scope/objects"); foreign(root);
  const original = f.repo.objects.withWriteLock(() => { const purge = erasurePurge(f.repo.controlDirectory, f.id, [root], true); accountErasureStorage(root, { ...empty, purge: purge.purge }); return purge.receipt(); }); assert.equal(original.deleted, 1);
  const path = join(f.repo.controlDirectory, "erasure-purge.json"); const journal = JSON.parse(readFileSync(path, "utf8")) as { operations: Record<string, Record<string, unknown>[]> }; const base = journal.operations[f.id][0];
  for (const patch of [{ file: "" }, { file: "a/../b" }, { file: "bad\0name" }, { root: "" }, { root: null }, { rootIdentity: null }, { rootIdentity: "invalid" }, { root: "other-root" }, { status: "cancelled" }, { reason: "root_missing" }, { status: "cancelled", reason: "foreign" }]) {
    journal.operations[f.id] = [{ ...base, ...patch }]; writeFileSync(path, JSON.stringify(journal)); assert.throws(() => erasurePurge(f.repo.controlDirectory, f.id, [root], true), { code: "unverifiable" });
  }
  journal.operations[f.id] = [base]; writeFileSync(path, JSON.stringify(journal));
  const stat = fs.lstatSync; mock.method(fs, "lstatSync", (...args: Parameters<typeof fs.lstatSync>) => { if (String(args[0]).startsWith(root)) throw new Error("a historical path was inspected"); return stat(...args); }); syncBuiltinESMExports();
  const audit = erasurePurge(f.repo.controlDirectory, f.id, [], false); assert.equal(audit.receipt().deleted, 1); mock.restoreAll(); syncBuiltinESMExports();
  assert.equal(audit.purge({ path: join(f.dir.root, "outside"), fileClass: "foreign-directory", identity: "1:2:3:4", sha256: "a".repeat(64), bytes: 3 }, () => assert.fail("outside removal")), false);
  const missing = erasurePurge(f.repo.controlDirectory, f.id, [root], true); let once = false; let checks = 0;
  mock.method(fs, "lstatSync", (...args: Parameters<typeof fs.lstatSync>) => { if (String(args[0]) === root && ++checks === 3) { once = true; return undefined; } return stat(...args); }); syncBuiltinESMExports();
  foreign(root); f.repo.objects.withWriteLock(() => accountErasureStorage(root, { ...empty, purge: missing.purge })); assert.ok(once); mock.restoreAll(); syncBuiltinESMExports();
  foreign(root); const cut = new ErasureStorageRefusal("unverifiable", "temporary-storage"); accountabilityBoundary.visit = step => { if (step === "purge-planned") throw cut; };
  assert.throws(() => f.repo.objects.withWriteLock(() => { const purge = erasurePurge(f.repo.controlDirectory, f.id, [root], true); accountErasureStorage(root, { ...empty, purge: purge.purge }); }), failure => failure === cut); accountabilityBoundary.visit = () => {};
  rmSync(root, { recursive: true, force: true }); writeFileSync(root, "foreign regular root"); assert.throws(() => f.repo.objects.withWriteLock(() => erasurePurge(f.repo.controlDirectory, f.id, [root], false)), { code: "unverifiable" });
  rmSync(root); mkdirSync(root); const repaired = f.repo.objects.withWriteLock(() => erasurePurge(f.repo.controlDirectory, f.id, [root], false).receipt()); assert.equal(repaired.cancelled, 1); assert.equal(repaired.files.at(-1)!.reason, "root_replaced");
});

test("crash matrix completeness guard rejects a removed boundary", () => {
  const steps = ["journal:openSync:before", "journal:openSync:after", "journal:fsyncSync:before"];
  assertCompleteCuts(steps, [1, 2, 3]);
  assert.throws(() => assertCompleteCuts(steps, [1, 3]), /enumerated cuts must equal every recorded syscall boundary exactly once/);
});

test("a competing process at both retirement boundaries is excluded until the owning erasure releases last", async t => {
  const f = await retiredPending(); let attempts = 0;
  /** The child reports either the actual held lease or the real idempotent completion receipt. */
  const run = (mode: string) => spawnSync(process.execPath, ["--import", new URL("./helpers/forbid-git.ts", import.meta.url).href, join(packageRoot, "test/helpers/erasure-peer.ts"), f.repo.root, f.second, mode], { env: { ...testEnvironment(), ...discardChildCoverage() }, encoding: "utf8", timeout: 30_000 });
  accountabilityBoundary.visit = step => { if (step.startsWith("purge-lifecycle-")) { const peer = run("blocked"); assert.equal(peer.status, 0, peer.stderr); assert.equal(peer.stdout.trim(), "store_locked"); attempts++; } };
  const receipt = f.repo.obliterate(f.second, "erase-fixture", "incident", new Date(1)); accountabilityBoundary.visit = () => {}; assert.equal(attempts, 2);
  const peer = run("complete"); assert.equal(peer.status, 0, peer.stderr); assert.equal((JSON.parse(peer.stdout) as { tombstone: string }).tombstone, receipt.tombstone); assert.equal(f.repo.operations.read().filter(entry => entry.command === "obliterate").length, 1);
  t.diagnostic("2 real-process lifecycle interleavings on one non-git tracker; peer success is the same durable receipt");
});

test("lifecycle generator explores every instance and payload pair across 512 reproducible histories", () => {
 const pairs = new Set<number>();
 for (let seed = 1; seed <= testDepth(512, 25); seed++) for (const { op, index, noise } of lifecycleSequence(seed)) if (op === 6) pairs.add(index * 2 + noise! % 2);
 assert.deepEqual([...pairs].sort(), [0, 1, 2, 3]);
});

test("lifecycle parts cover the configured seed range exactly once at rebuild boundaries and reproduce the whole-range counters", () => {
  assert.equal(lifecycleParts, 4);
  const present = readdirSync(join(packageRoot, "test")).filter(name => /^erasure-lifecycle-part\d+\.test\.ts$/.test(name)).sort();
  assert.deepEqual(present, Array.from({ length: lifecycleParts }, (_, part) => `erasure-lifecycle-part${part + 1}.test.ts`), "every lifecycle part file exists");
  for (const depth of [25, 512]) {
    const ranges = Array.from({ length: lifecycleParts }, (_, part) => lifecycleSeedRange(part, depth));
    let next = 1;
    for (const { first, last } of ranges) {
      assert.equal(first, next, "no gap or overlap between lifecycle parts");
      assert.ok(last < first || (first - 1) % lifecycleRebuildSeeds === 0, "a nonempty part starts at a repository rebuild");
      next = last + 1;
    }
    assert.equal(next, depth + 1, "every seed through the configured depth runs once");
    const whole = expectedLifecycleModel(1, depth);
    const parts = ranges.map(({ first, last }) => expectedLifecycleModel(first, last));
    for (const counter of ["seeds", "operations", "verdicts", "crashes"] as const) {
      assert.equal(parts.reduce((sum, part) => sum + part[counter], 0), whole[counter], `${counter} sum to the whole range`);
    }
    assert.deepEqual([...new Set(parts.flatMap(part => part.boundaries))].sort(), [...lifecycleCrashSteps].sort());
    assert.deepEqual([...new Set(parts.flatMap(part => part.pairs))].sort(), [0, 1, 2, 3]);
    if (depth === 512) assert.deepEqual([whole.operations, whole.verdicts, whole.crashes], [6144, 2038, 759]);
  }
});
