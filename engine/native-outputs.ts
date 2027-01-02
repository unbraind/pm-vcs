import { recordDerivation } from "./derivations.ts";
/** Durable source edges for native working-file writes, including interrupted publications. */
import fs, { type BigIntStats } from "node:fs";
import { durability } from "./durability.ts";
import { sameFileStamp } from "./regular-file.ts";
import { join } from "node:path";
import { writeAtomicBytes, writePrivateJson, assertCompositionPath } from "./composition.ts";
import { hashObject, isObjectId, ObjectStoreError, readControlJson, type ObjectId, type ObjectStore } from "./objects.ts";
import { recordPayloadOwner } from "./payload-owners.ts";

/** Sources are native identities, never inferred encodings of opaque user input. */
export interface NativeOutputSource { readonly objects: readonly ObjectId[]; readonly fileId?: string }
/** An identity-bound native output contains no content snapshot. */
export interface NativeOutput extends NativeOutputSource { readonly path: string; readonly id: ObjectId; readonly birth: string; readonly complete: boolean; readonly phase?: 0 | 1 | 2 }

/** A birth identity survives partial writes while distinguishing an unrelated replacement. */
export function outputBirth(stat: BigIntStats): string { return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`; }

/** Accept only native source records, including the previous writer's ordinary atomic stages. */
export function nativeOutputs(control: string, name = "outputs.json"): NativeOutput[] {
  const raw: unknown = readControlJson(join(control, name), "unsupported_erasure_storage", "native outputs", []);
  if (!Array.isArray(raw)) throw new ObjectStoreError("unsupported_erasure_storage", "Unknown native output registry.");
  const paths = new Set<string>();
  for (const value of raw as NativeOutput[]) {
    if (value === null || typeof value !== "object" || Object.keys(value).some(key => !["path", "id", "birth", "objects", "fileId", "complete", "phase"].includes(key))
      || value.phase !== undefined && (value.complete || ![0, 1, 2].includes(value.phase))
      || typeof value.complete !== "boolean" || typeof value.path !== "string" || !isObjectId(value.id) || typeof value.birth !== "string" || !/^\d+:\d+:\d+$/.test(value.birth)
      || !Array.isArray(value.objects) || value.objects.length === 0 || !value.objects.every(id => typeof id === "string" && isObjectId(id))
      || value.fileId !== undefined && (typeof value.fileId !== "string" || !/^[0-9a-f]{32}$/.test(value.fileId)) || paths.has(value.path)) {
      throw new ObjectStoreError("unsupported_erasure_storage", "Unknown native output provenance was preserved.");
    }
    try { assertCompositionPath(value.path); }
    catch { throw new ObjectStoreError("unsupported_erasure_storage", "Unknown native output path was preserved."); }
    paths.add(value.path);
  }
  // Once started or finished, recovery uses exactly the legacy partial or complete check.
  return (raw as NativeOutput[]).map(row => {
    if (row.phase === undefined || row.phase === 0) return row;
    const { phase, ...output } = row;
    return { ...output, complete: phase === 2 };
  });
}

/** An untouched member only authorizes its empty inode; an active writer may have left any prefix. */
export function interruptedOutput(output: NativeOutput, stat: BigIntStats): boolean {
  return !output.complete && output.birth === outputBirth(stat) && (output.phase !== 0 || stat.size === 0n);
}

/** Validate source and FileId denials before any destructive step or provenance publication. */
function checkSource(store: ObjectStore, path: string, source: NativeOutputSource): void {
  assertCompositionPath(path);
  if (source.fileId !== undefined && (typeof source.fileId !== "string" || !/^[0-9a-f]{32}$/.test(source.fileId))) throw new ObjectStoreError("invalid_file_id", "Native output requires a canonical FileId.");
  if (!Array.isArray(source.objects) || source.objects.length === 0 || !source.objects.every(id => typeof id === "string" && isObjectId(id))) throw new ObjectStoreError("unsupported_erasure_storage", "Native outputs require canonical source identities.");
  for (const id of source.objects) if (store.denial(id) !== undefined) throw new ObjectStoreError("object_obliterated", "Native output source is permanently denied.");
  if (source.fileId !== undefined && store.denials().some(denial => denial.tombstone.fileId === source.fileId)) throw new ObjectStoreError("file_obliterated", "This native output FileId is permanently denied.");
}

/** Check the proposed bytes before replacing an existing working file. */
export function preflightNativeOutput(store: ObjectStore, path: string, content: Buffer, source: NativeOutputSource): void {
  checkSource(store, path, source);
  store.preflight([{ id: hashObject("blob", content), type: "blob", payload: content }], true);
}

/** Persist the individual ownership edges and bind the proposed content to the opened inode. */
export function bindNativeOutput(store: ObjectStore, path: string, content: Buffer, source: NativeOutputSource, stat: BigIntStats): NativeOutput {
  checkSource(store, path, source);
  const id = hashObject("blob", content);
  if (source.fileId !== undefined) for (const object of source.objects) recordPayloadOwner(join(store.storageRoot(), ".."), object, source.fileId);
  store.withWriteLock(() => recordDerivation(join(store.storageRoot(), ".."), id, source.objects, source.fileId, store.has(id), false, input => store.has(input) ? store.read(input) : undefined, () => store.assertWriteLease()));
  return { path, id, birth: outputBirth(stat), complete: false, objects: [...source.objects], ...(source.fileId === undefined ? {} : { fileId: source.fileId }) };
}

/** Only a multi-file group needs to distinguish untouched, actively written and completed members during recovery. */
export type WriteOutputGroup = (advance?: (row: NativeOutput, phase: 0 | 1 | 2) => void) => void;

/** Atomically replace just the selected rows, retaining unrelated native outputs in their original order. */
export function publishNativeOutputs(control: string, store: ObjectStore, outputs: readonly NativeOutput[], complete: boolean, write?: WriteOutputGroup): void {
  if (outputs.length === 0) { write?.(); return; }
  for (const output of outputs) checkSource(store, output.path, output);
  const paths = new Set(outputs.map(output => output.path));
  const records = nativeOutputs(control).filter(record => !paths.has(record.path));
  for (const output of outputs) records.push(!complete && outputs.length > 1 ? { ...output, phase: 0 } : { ...output, complete });
  const path = join(control, "outputs.json");
  if (write !== undefined && outputs.length > 1) {
    const bytes = Buffer.from(JSON.stringify(records));
    writeAtomicBytes(path, bytes, 0o600, fd => withOutputProgress(path, fd, records, bytes, write));
  } else {
    writePrivateJson(path, records);
    write?.();
  }
}

/** Pin the atomically published registry while advancing only the single-digit progress fields of this group. */
function withOutputProgress(path: string, fd: number, records: NativeOutput[], bytes: Buffer, write: WriteOutputGroup): void {
  const changed = (): never => { throw new ObjectStoreError("worktree_path_changed", "Native output progress changed; retry the interrupted operation."); };
  let stamp = fs.fstatSync(fd, { bigint: true });
  const check = (): void => {
    const current = fs.lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (current === undefined || current.nlink !== 1n || !sameFileStamp(stamp, current)) changed();
  };
  check();
  const actual = Buffer.alloc(bytes.length);
  if (stamp.size !== BigInt(bytes.length) || fs.readSync(fd, actual, 0, actual.length, 0) !== actual.length || !actual.equals(bytes)) changed();
  const offsets = new Map<string, number>();
  let start = 1; // Opening array bracket; subsequent records follow a comma.
  for (const row of records) {
    const end = start + Buffer.byteLength(JSON.stringify(row));
    if (row.phase === 0) offsets.set(row.path, end - 2); // The writer appends phase as the last member.
    start = end + 1;
  }
  write((row, phase) => {
    check();
    const position = offsets.get(row.path)!;
    const byte = Buffer.alloc(1);
    const zero = "0".charCodeAt(0);
    const previous = phase === 1 ? 0 : 1;
    if (fs.readSync(fd, byte, 0, 1, position) !== 1 || byte[0] !== zero + previous) changed();
    byte[0] = zero + phase;
    if (fs.writeSync(fd, byte, 0, 1, position) !== 1) changed();
    durability.file(fd);
    stamp = fs.fstatSync(fd, { bigint: true });
    check();
  });
}

/** Record one native output for callers publishing an already identified inode. */
export function recordNativeOutput(control: string, store: ObjectStore, path: string, content: Buffer, source: NativeOutputSource, stat?: BigIntStats, complete = false): void {
  if (stat === undefined) preflightNativeOutput(store, path, content, source);
  else publishNativeOutputs(control, store, [bindNativeOutput(store, path, content, source, stat)], complete);
}
