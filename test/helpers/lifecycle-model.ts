/** The independent accountability model behind the seeded lifecycle sequences, shared by the parallel part files. */
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, relative } from "node:path";
import { afterEach, mock, test } from "node:test";
import { cleanupFixtures, fixture, foreign } from "./lifecycle-fixtures.ts";
import { lifecycleSequence } from "./lifecycle-sequences.ts";
import { accountabilityBoundary } from "../../engine/erasure-accountability.ts";
import { erasureScanBoundary, ErasureStorageRefusal } from "../../engine/erasure-scan.ts";
import { Repository } from "../../engine/repo.ts";
import { objectFiles } from "../../engine/object-files.ts";
import { testDepth } from "../support/depth.ts";

/** Publication boundaries at which a modeled crash interrupts one obliteration. */
export const lifecycleCrashSteps = ["purge-planned", "purge-check", "purge-deleted", "purge-recorded", "pending", "storage-verified", "completed", "receipt"] as const;
/** Number of part files that run the seed range in parallel on separate cores. */
export const lifecycleParts = 4;
/** Seeds per repository copy: the model rebuilds the repository at every multiple of this many seeds, so parts may only be cut here. */
export const lifecycleRebuildSeeds = 16;
const seedsPerPart = 128;

/** The seeds one part runs: contiguous parts cut only at rebuild boundaries, so together they cover 1..depth exactly once; a part beyond the configured depth starts just past the depth and runs no seed (last is then first - 1). */
export function lifecycleSeedRange(part: number, depth = testDepth(512, 25)): { first: number; last: number } {
  assert.ok(Number.isInteger(part) && part >= 0 && part < lifecycleParts, "a lifecycle part index selects one of the parallel part files");
  const first = Math.min(part * seedsPerPart + 1, depth + 1);
  return { first, last: Math.min(depth, (part + 1) * seedsPerPart) };
}

/** Counters the model observes for a seed range; each is also predictable from the generator alone. */
export interface LifecycleModelCounts {
  readonly seeds: number; readonly first: number; readonly last: number;
  readonly operations: number; readonly verdicts: number; readonly crashes: number; readonly boundaries: readonly string[]; readonly pairs: readonly number[];
}

/** Predict the counters of a seed range from the generator alone, so the whole range is proved without running it. */
export function expectedLifecycleModel(first: number, last: number): LifecycleModelCounts {
  const boundaries = new Set<string>(); const pairs = new Set<number>(); let operations = 0; let verdicts = 0; let crashes = 0;
  for (let seed = first; seed <= last; seed++) {
    const sequence = lifecycleSequence(seed); operations += sequence.length; verdicts++;
    for (const { op, index, noise } of sequence) {
      if (op === 4 || op === 5) verdicts++;
      if (op === 6) pairs.add(index * 2 + noise! % 2);
      if (op === 7) { crashes++; boundaries.add(lifecycleCrashSteps[(seed - 1) % lifecycleCrashSteps.length]); }
    }
  }
  return { seeds: last - first + 1, first, last, operations, verdicts, crashes, boundaries: [...boundaries].sort(), pairs: [...pairs].sort() };
}

/** Run the real public operations for seeds first..last against the independent model and return what was observed. */
export async function runLifecycleModel(first: number, last: number): Promise<LifecycleModelCounts & { refusedLinks: number }> {
  assert.ok(last < first || (first - 1) % lifecycleRebuildSeeds === 0, "a non-empty part starts on a repository rebuild boundary"); assert.ok(last >= first - 1, "a part's seeds precede the next part's first seed");
  const f = await fixture(); let repo = f.repo; repo.obliterate(f.id, "erase-fixture", "model_cleanup", new Date(1));
  type Slot = { path: string; state: "active" | "retired" | "absent"; present: boolean; epoch: number };
  const slots: Slot[] = [0, 1].map(index => ({ path: join(f.dir.root, `instance-${index}`), state: "absent", present: false, epoch: 0 }));
  const files = new Map<string, { root: number; epoch: number; revision: number }>(); const plans = new Map<string, { root: number; epoch: number; revision: number }>();
  let serial = 0; let cuts = 0; let verdicts = 0; let operations = 0; let blockedLinks = 0; const cutSteps = new Set<string>(); const injectedPairs = new Set<number>();
  const crashSteps: readonly string[] = lifecycleCrashSteps;
  /** The model knows instance lifecycle and file generations, without reading the production purge journal. */
  const scoped = (root: number): boolean => root < 0 || slots[root].state !== "absent";
  /** Explicit root removal destroys exactly this model root's bytes. */
  const remove = (index: number): void => {
    const slot = slots[index]; if (slot.state === "active") repo.unlinkInstance(`slot-${index}`);
    if (slot.state !== "absent") slot.state = "retired";
    rmSync(slot.path, { recursive: true, force: true }); slot.present = false;
    for (const [path, file] of files) if (file.root === index) files.delete(path);
  };
  /** Scope reduction is an explicit native administrative operation; historical receipt entries are not edited. */
  const prune = (index: number): void => { const slot = slots[index]; if (slot.state === "retired") { remove(index); repo.pruneRetiredInstance(relative(repo.root, slot.path), "erase-fixture", "model_prune", new Date(1)); slot.state = "absent"; slot.epoch++; } };
  /** Reusing the same instance name creates a new root generation. */
  const add = (index: number): void => {
    remove(index); prune(index); const slot = slots[index];
    try { repo.linkInstance(`slot-${index}`, slot.path, { branch: "main" }); }
    catch (failure) {
      assert.ok(failure instanceof Error && "code" in failure && failure.code === "erasure_incomplete");
      assert.ok(repo.objects.denials().some(denial => denial.pending)); assert.equal(existsSync(slot.path), false); assert.equal(repo.listInstances().some(instance => instance.name === `slot-${index}`), false); blockedLinks++; return;
    }
    slot.state = "active"; slot.present = true; slot.epoch++;
  };
  /** Inject arbitrary raw or truncated encoded foreign bytes, with and without the selected payload. */
  const inject = (index: number, seed: number): void => {
    const root = index < 0 ? repo.objects.storageRoot() : join(slots[index].path, ".pmvcs/objects"); const path = foreign(root, `foreign-${serial++}`);
    writeFileSync(path, Buffer.concat([Buffer.alloc(seed % 23, seed % 255), Buffer.from(seed % 2 ? "selected first lifecycle payload 783629" : "unrelated foreign bytes")]));
    files.set(path, { root: index, epoch: index < 0 ? 0 : slots[index].epoch, revision: serial });
  };
  /** Reference verdict: complete instance scope and every unaccounted file either absent or exactly authorized. */
  const expected = (purge: boolean): boolean => !slots.some(slot => slot.state !== "absent" && !slot.present) && [...files].every(([path, file]) => !scoped(file.root) || purge || JSON.stringify(plans.get(path)) === JSON.stringify(file));
  /** Observe actual completed unlink boundaries to update the independent physical model, including interrupted writes. */
  const observe = (step: string, path: string): void => { if (["purge-planned", "purge-set-persisted"].includes(step) && files.has(path)) plans.set(path, { ...files.get(path)! }); if (step === "purge-deleted") files.delete(path); };
  /** Execute the real public SDK operation; a model crash reconstructs the repository before the next operation. */
  const obliterate = (purge: boolean, crash?: string): void => {
    const verdict = expected(purge); const error = new ErasureStorageRefusal("unverifiable", "temporary-storage"); let actual = true;
    accountabilityBoundary.visit = (step, path) => { observe(step, path); if (step === crash) { cutSteps.add(step); throw error; } };
    erasureScanBoundary.visit = step => { if (step === crash) { cutSteps.add(step); throw error; } };
    try { repo.obliterate(f.id, "erase-fixture", "model_cleanup", new Date(1), { purgeUnaccounted: purge }); }
    catch (failure) { if (failure === error) { cuts++; repo = Repository.open(repo.root); return; } assert.ok(failure instanceof Error && "code" in failure && ["unverifiable", "unbound_instance"].includes(String(failure.code)), String(failure)); actual = false; }
    finally { accountabilityBoundary.visit = () => {}; erasureScanBoundary.visit = () => {}; }
    assert.equal(actual, verdict, `model verdict at operation ${operations}: ${JSON.stringify({ purge, slots: slots.map(({state,present,epoch})=>({state,present,epoch})), files: [...files].map(([path,file])=>({name:relative(repo.root,path), ...file, planned:plans.get(path)})) })}`); verdicts++;
  };
  for (let seed = first; seed <= last; seed++) {
    if ((seed - 1) % lifecycleRebuildSeeds === 0) {
      const root = join(f.dir.root, `model-${(seed - 1) / lifecycleRebuildSeeds}`); mkdirSync(root); cpSync(join(f.repo.root, ".pmvcs"), join(root, ".pmvcs"), { recursive: true }); cpSync(join(f.repo.root, "second"), join(root, "second")); repo = Repository.open(root);
    }
    for (const { op, index, noise } of lifecycleSequence(seed)) {
      operations++;
      if (op === 0 || op === 3) add(index);
      if (op === 1) remove(index);
      if (op === 2) prune(index);
      if (op === 4) obliterate(true);
      if (op === 5) obliterate(false);
      if (op === 6) { const payloadSeed = noise!; injectedPairs.add(index * 2 + payloadSeed % 2); inject(slots[index].present ? index : -1, payloadSeed); }
      if (op === 7) { for (let slot = 0; slot < slots.length; slot++) if (!slots[slot].present) prune(slot); inject(-1, noise!); obliterate(true, crashSteps[(seed - 1) % crashSteps.length]); }
    }
    for (let index = 0; index < slots.length; index++) { remove(index); prune(index); }
    for (const [path] of files) { rmSync(path, { force: true }); files.delete(path); }
    assert.equal(expected(false), true); obliterate(false);
    assert.equal(repo.objects.denials().find(entry => entry.tombstone.fileId === f.id)!.pending, false);
  }
  assert.equal(repo.operations.read().filter(entry => entry.command === "obliterate").length, 1);
  return { seeds: last - first + 1, first, last, operations, verdicts, crashes: cuts, boundaries: [...cutSteps].sort(), pairs: [...injectedPairs].sort(), refusedLinks: blockedLinks };
}

/** Assert that a part's observed counters equal the generator's prediction for exactly its seed range. */
export function registerLifecyclePart(url: string): void {
  const match = /\/erasure-lifecycle-part([1-4])\.test\.ts$/.exec(url);
  assert.ok(match, "the file name selects one lifecycle part");
  const part = Number(match[1]) - 1;
  afterEach(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
    accountabilityBoundary.visit = () => {};
    erasureScanBoundary.visit = () => {};
    cleanupFixtures();
    assert.equal(objectFiles.active.size, 0);
  });
  test(`seeded lifecycle sequences part ${part + 1} of ${lifecycleParts} always match an independent accountability model and converge when clean`, async t => {
    const { first, last } = lifecycleSeedRange(part);
    const { refusedLinks, ...observed } = first <= last ? await runLifecycleModel(first, last) : { ...expectedLifecycleModel(first, last), refusedLinks: 0 };
    assert.deepEqual(observed, expectedLifecycleModel(first, last), "observed model counters equal the generator's prediction for this seed range");
    t.diagnostic(`seeds ${first}..${last}: ${observed.seeds} seeds, ${observed.operations} model operations, ${observed.verdicts} checked verdicts, ${observed.crashes} crashes across ${observed.boundaries.length} publication boundaries, ${refusedLinks} refused payload-materializing links`);
  });
}
