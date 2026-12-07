import { durability } from "./durability.ts";
// Fragment and range storage for large files.
//
// A file must never have to be resident in memory to be stored, read, or
// served. This module splits content into content-addressed fragments stored as
// ordinary blobs in the existing object store, and writes a manifest that
// orders them. Readers can request a byte range and receive only the fragments
// covering it. Storing the same content twice stores the fragments once,
// because fragments are content-addressed blobs and the store already skips
// writes whose content is present.
//
// The write path is genuinely streaming: `writeFragmentedFile` reads the source
// through a pinned descriptor at an explicit offset. Checksum-only temporary
// metadata binds bounded source blocks to the identity checked before publication;
// memory does not grow with the descriptor input length. Buffer convenience APIs
// take a private snapshot before hashing and publication. The read path is
// equally incremental: `readFragmentedToFile` reads one fragment at a time and
// writes it to the destination, so a multi-gigabyte file is restored within a
// fixed memory ceiling. Range reads skip fragments that do not overlap the
// requested range entirely — the non-overlapping fragments are never read from
// disk.

import {
  closeSync,
  openSync,
  mkdtempSync,
  readSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { objectFiles } from "./object-files.ts";
import { provenanceLimits } from "./derivations.ts";
import { assertVerificationBound } from "./object-error.ts";
import { NonRegularFileError, openRegularFile, regularDescriptorStat } from "./regular-file.ts";
import type { IndexStat } from "./worktree.ts";

import {
  hashObject,
  type ObjectId,
  ObjectStoreError,
  type ObjectStore,
} from "./objects.ts";
import type { CdcParams, FileId, FragmentEntry, FragmentManifest, FragmentWriteResult } from "./model.ts";

import { ManifestWriter, manifestFragments, manifestHeader } from "./manifest-pages.ts";

/** A directly supplied source may use a symlink. A staged observation pins the original leaf. */
function openFragmentSource(path: string, observed?: IndexStat): ReturnType<typeof openRegularFile> {
  try {
    const source = openRegularFile(observed === undefined ? realpathSync(path) : path, observed);
    if (observed !== undefined && (source.stat.size !== observed.size || source.stat.mtimeNs !== observed.mtimeNs || source.stat.ctimeNs !== observed.ctimeNs)) {
      closeSync(source.fd);
      throw new ObjectStoreError("worktree_path_changed", "Fragment source changed after it was selected.");
    }
    return source;
  } catch (error) {
    if (error instanceof NonRegularFileError) throw new ObjectStoreError("worktree_path_changed", "Fragment source must be a regular file.");
    throw error;
  }
}

/** Refuse a known whole-content identity before publishing any partial derived representation. */
function assertWholeContent(store: ObjectStore, id: ObjectId, digest: string): void {
  const denials = store.denials();
  if (denials.some(denial => denial.pending)) throw new ObjectStoreError("erasure_incomplete", "Finish authorized cleanup before writing fragments.");
  if (denials.some(denial => denial.tombstone.objects.includes(id) || denial.tombstone.payloads.includes(digest))) throw new ObjectStoreError("object_obliterated", "Fragment source is permanently denied native content.");
}

/** Validate the shared fixed/CDC descriptor length before taking a publication lease. */
function assertSourceLength(length: number): void {
  if (!Number.isInteger(length) || length < 0) throw new ObjectStoreError("invalid_total_length", `Total length ${length} is not a non-negative integer.`);
}

/** A source cursor is explicit and private; caller descriptor offsets never determine certified bytes. */
type SourceRead = (buffer: Buffer, offset: number, length: number, position: number) => number;
/** Fill a bounded pinned range without advancing any descriptor cursor. */
function sourceRange(fd: number, bytes: Buffer, position: number): void {
  let filled = 0;
  while (filled < bytes.length) {
    const count = readSync(fd, bytes, filled, bytes.length - filled, position + filled);
    if (count === 0) throw new ObjectStoreError("short_read", "Fragment source or proof was truncated.");
    filled += count;
  }
}

/** Hash source blocks once, retaining only checksum metadata on disk, then verify each stored block before use. */
function descriptorContent<T>(store: ObjectStore, fd: number, length: number, identified: ((id: ObjectId) => void) | undefined, fileId: FileId | undefined, startOffset: number, action: (read: SourceRead) => T): T {
  assertSourceLength(length);
  if (!Number.isSafeInteger(startOffset) || startOffset < 0 || !Number.isSafeInteger(startOffset + length)) throw new ObjectStoreError("invalid_source_offset", "Fragment input requires a safe non-negative explicit byte range.");
  regularDescriptorStat(fd);
  return store.withWriteLock(() => {
    const started = performance.now();
    /** Source commitment work observes the same primary deadline and publication lease as provenance. */
    const check = (): void => { store.assertWriteLease(); assertVerificationBound("provenance", "time_ms", performance.now() - started, provenanceLimits.timeMs); };
    check();
    const directory = mkdtempSync(join(tmpdir(), "pm-vcs-source-proof-")); let proof: ReturnType<typeof objectFiles.open> | undefined; let result!: T; let failure: { error: unknown } | undefined;
    try {
      proof = objectFiles.open(join(directory, "checksums"), "wx+");
      const blockSize = 32_768; const source = Buffer.alloc(Math.min(blockSize, length)); const framed = createHash("sha256").update(`blob ${length}\0`); const digest = createHash("sha256");
      for (let position = 0; position < length; position += blockSize) {
        check(); const bytes = source.subarray(0, Math.min(blockSize, length - position)); sourceRange(fd, bytes, startOffset + position); framed.update(bytes); digest.update(bytes);
        const checksum = createHash("sha256").update(bytes).digest(); let written = 0;
        while (written < checksum.length) { const count = writeSync(proof.fd, checksum, written, checksum.length - written); if (count === 0) throw new ObjectStoreError("source_proof_failed", "Fragment source checksum metadata was not written."); written += count; }
      }
      const whole = framed.digest("hex"); assertWholeContent(store, whole, digest.digest("hex")); identified?.(whole);
      let cachedStart = -1; let cached = Buffer.alloc(0);
      /** Only bytes matching the preflight commitment enter a fragment buffer or native publication. */
      const verified: SourceRead = (buffer, offset, size, position) => {
        check(); let copied = 0;
        while (copied < size) {
          const start = Math.floor((position + copied) / blockSize) * blockSize;
          if (cachedStart !== start) {
            check(); const bytes = source.subarray(0, Math.min(blockSize, length - start)); sourceRange(fd, bytes, startOffset + start);
            const checksum = Buffer.alloc(32); sourceRange(proof!.fd, checksum, start / blockSize * 32);
            if (!createHash("sha256").update(bytes).digest().equals(checksum)) throw new ObjectStoreError("source_changed", "Fragment input changed after certification; unverified bytes were not published.");
            cached = bytes; cachedStart = start;
          }
          const within = position + copied - start; const count = Math.min(size - copied, cached.length - within); cached.copy(buffer, offset + copied, within, within + count); copied += count;
        }
        return copied;
      };
      result = store.withWholeContent(whole, () => action(verified), fileId);
    } catch (error) { failure = { error }; }
    try { proof?.close(); } catch (error) { failure ??= { error }; }
    try { durability.discardTemporary(directory, true); } catch (error) { failure ??= { error }; }
    if (failure !== undefined) throw failure.error;
    return result;
  });
}

/** Snapshot caller-owned buffers before hashing; publication consumes only this private byte snapshot. */
function bufferContent<T>(store: ObjectStore, content: Buffer, fileId: FileId | undefined, action: (whole: ObjectId, bytes: Buffer) => T): T {
  const bytes = Buffer.from(content); const whole = hashObject("blob", bytes);
  if (store.denials().length > 0) assertWholeContent(store, whole, createHash("sha256").update(bytes).digest("hex"));
  return store.withWholeContent(whole, () => action(whole, bytes), fileId);
}

/** Finalize the producer's known whole identity after bounded manifest construction, before releasing the lease. */
function finishContent(store: ObjectStore, writer: ManifestWriter, whole: ObjectId, fileId?: FileId): FragmentWriteResult {
  const result = writer.finish(); store.recordWholeContent(result.manifestId, whole, fileId); return result;
}

/** Share one descriptor lifetime and identity observation across fixed and CDC file producers. */
function manifestFile(store: ObjectStore, sourcePath: string, fileId: FileId | undefined, mode: "fixed" | "cdc", produce: (fd: number, length: number, accept: (entry: FragmentEntry) => void, identified: (id: ObjectId) => void) => void, observed?: IndexStat): FragmentWriteResult {
  const { fd, stat } = openFragmentSource(sourcePath, observed);
  try {
    const length = Number(stat.size); const writer = new ManifestWriter(store, fileId, mode); let whole: ObjectId | undefined;
    produce(fd, length, entry => writer.add(entry), id => { whole = id; });
    return finishContent(store, writer, whole!, fileId);
  } finally { closeSync(fd); }
}

/** Default fragment size: 1 MiB. Large enough to amortise per-fragment overhead, small enough to bound memory. */
export const DEFAULT_FRAGMENT_SIZE = 1 << 20;

/** Ordinary regular files at least 1 MiB use bounded default CDC storage. */
export const CDC_STAGING_THRESHOLD = 1 << 20;

/** Coarser native staging chunks bound loose-object overhead: 64 KiB minimum, 1 MiB maximum, 18-bit Gear mask. */
export const STAGING_CDC_PARAMS: CdcParams = { minChunkSize: 65_536, maxChunkSize: 1_048_576, mask: 0x3ffff };

/** Hash a file as one legacy blob using bounded reads, refusing a truncated descriptor. */
export function blobFileContentId(sourcePath: string, observed?: IndexStat): ObjectId {
  const { fd, stat } = openFragmentSource(sourcePath, observed);
  try {
    let remaining = Number(stat.size);
    const digest = createHash("sha256").update(`blob ${remaining}\0`);
    const buffer = Buffer.allocUnsafe(65_536);
    while (remaining > 0) {
      const count = readSync(fd, buffer, 0, Math.min(remaining, buffer.length), null);
      if (count === 0) throw new ObjectStoreError("short_read", "Working file was truncated during blob comparison; retry add.");
      digest.update(buffer.subarray(0, count));
      remaining -= count;
    }
    return digest.digest("hex");
  } finally { closeSync(fd); }
}

/** Compare a working descriptor to any manifest layout using bounded raw-byte hashing, without reading blob payloads. */
export function matchesFragmentedFile(store: ObjectStore, id: ObjectId, sourcePath: string, observed?: IndexStat): boolean {
  const { fd, stat } = openFragmentSource(sourcePath, observed);
  try {
    const manifest = manifestHeader(store, id);
    if (stat.size !== BigInt(manifest.totalLength)) return false;
    const buffer = Buffer.allocUnsafe(65_536);
    for (const { fragment } of manifestFragments(store, id, 0, manifest.totalLength, manifest)) {
      const digest = createHash("sha256").update(`blob ${fragment.length}\0`);
      let remaining = fragment.length;
      while (remaining > 0) {
        const count = readSync(fd, buffer, 0, Math.min(remaining, buffer.length), null);
        if (count === 0) return false;
        digest.update(buffer.subarray(0, count));
        remaining -= count;
      }
      if (digest.digest("hex") !== fragment.id) return false;
    }
    return true;
  } finally { closeSync(fd); }
}

/**
 * Validates that a fragment size is a positive integer.
 *
 * @param fragmentSize - Candidate fragment size in bytes.
 * @param code - Stable error code raised on rejection.
 * @throws ObjectStoreError When the size is not a positive integer.
 */
function assertFragmentSize(fragmentSize: number, code: string): void {
  if (!Number.isInteger(fragmentSize) || fragmentSize <= 0) {
    throw new ObjectStoreError(code, `Fragment size ${fragmentSize} is not a positive integer.`);
  }
}

/** Yield fixed-size views without allocating or changing the caller's buffer. */
function* fixedChunks(content: Buffer, fragmentSize: number): IterableIterator<Buffer> {
  for (let offset = 0; offset < content.length; offset += fragmentSize) {
    yield content.subarray(offset, Math.min(offset + fragmentSize, content.length));
  }
}

/**
 * Reads content from an open file descriptor in fixed-size chunks and writes each
 * chunk as a content-addressed blob.
 *
 * The buffer is allocated once and reused for every chunk, so peak additional
 * heap is bounded by `fragmentSize` regardless of `totalLength`. Extracted from
 * {@link writeFragmentedFile} so the short-read path can be exercised directly
 * with a file descriptor that has fewer bytes than the declared total length.
 *
 * @param store - Destination object store.
 * @param fd - Open file descriptor to read from.
 * @param totalLength - Expected total content length in bytes.
 * @param fragmentSize - Maximum bytes per fragment.
 * @param sourcePath - Source path, used in error messages.
 * @param fileId - Owning stable identity for every fragment; optional before
 *   erasure, required after it. Store denial and byte inspection remain active.
 * @param accept - Optional incremental sink; when present no full entry list is retained.
 * @param startOffset - Explicit starting byte offset, default zero; the caller cursor is never consumed.
 * @returns The ordered fragment entries, or an empty list when an incremental sink is supplied.
 * @throws ObjectStoreError When `readSync` returns fewer bytes than requested.
 */
export function writeFragmentsFromFd(
  store: ObjectStore,
  fd: number,
  totalLength: number,
  fragmentSize: number,
  _sourcePath: string,
  fileId?: FileId,
  accept?: (entry: FragmentEntry) => void,
  identified?: (id: ObjectId) => void,
  startOffset = 0,
): FragmentEntry[] {
  // This helper is exported, so its callers are not only the two in this module
  // that validate first. A fragmentSize of 0 makes `toRead` 0, the inner read
  // loop exit immediately, and `remaining` never decrease — an infinite loop
  // writing empty blobs, which is a worse failure than a rejected argument. A
  // negative or non-integer totalLength is equally not a length.
  assertFragmentSize(fragmentSize, "invalid_fragment_size");
  return descriptorContent(store, fd, totalLength, identified, fileId, startOffset, read => {
    const fragments: FragmentEntry[] = [];
    const buffer = Buffer.allocUnsafe(fragmentSize);
    let remaining = totalLength;
    while (remaining > 0) {
      const toRead = Math.min(fragmentSize, remaining);
      // The private commitment reader fills this range completely or throws short_read.
      // Native partial reads and EOF are handled once by sourceRange, before publication.
      read(buffer, 0, toRead, totalLength - remaining);
      const chunk = buffer.subarray(0, toRead);
      const id = store.write("blob", chunk, fileId);
      if (accept === undefined) fragments.push({ id, length: toRead });
      else accept({ id, length: toRead });
      remaining -= toRead;
    }
    return fragments;
  });
}

/**
 * Splits a buffer into fixed-size fragments and writes a manifest.
 *
 * This is the convenience path for content already in memory. The streaming
 * path for large files is {@link writeFragmentedFile}, which never holds more
 * than one fragment in memory at a time.
 *
 * @param store - Destination object store.
 * @param content - The content to fragment and store.
 * @param fragmentSize - Maximum bytes per fragment. Defaults to 1 MiB.
 * @param fileId - Owning stable identity for every fragment and the manifest;
 *   optional before erasure, required after it. Never inferred from content.
 * @returns The manifest id and bounded root descriptor; interior roots have pages and an empty fragments list.
 * @throws ObjectStoreError When the fragment size is not a positive integer.
 */
export function writeFragmented(
  store: ObjectStore,
  content: Buffer,
  fragmentSize: number = DEFAULT_FRAGMENT_SIZE,
  fileId?: FileId,
): FragmentWriteResult {
  assertFragmentSize(fragmentSize, "invalid_fragment_size");
  return store.withWriteLock(/** Publish all fixed fragments and their manifest under one reentrant lease. */ () => {
    return bufferContent(store, content, fileId, (whole, bytes) => {
    const writer = new ManifestWriter(store, fileId);
    for (const chunk of fixedChunks(bytes, fragmentSize)) {
      writer.add({ id: store.write("blob", chunk, fileId), length: chunk.length });
    }
    return finishContent(store, writer, whole, fileId);
    });
  });
}

/**
 * Streams a file from disk into content-addressed fragments and writes a manifest.
 *
 * The source file is read through a file descriptor in fixed-size chunks — each
 * chunk is at most `fragmentSize` bytes — and written as a blob immediately.
 * The buffer is allocated once and reused for every chunk, so peak additional
 * heap is bounded by `fragmentSize` plus at most 128 entries at each of seven bounded manifest levels, regardless of
 * how large the source file is. A multi-gigabyte file is therefore stored
 * within a fixed memory ceiling.
 *
 * @param store - Destination object store.
 * @param sourcePath - Absolute path to the file to read and fragment.
 * @param fragmentSize - Maximum bytes per fragment. Defaults to 1 MiB.
 * @param fileId - Owning stable identity for every fragment and the manifest;
 *   optional before erasure, required after it. Never inferred from the path.
 * @returns The manifest id and bounded root descriptor; interior roots have pages and an empty fragments list.
 * @throws ObjectStoreError When the fragment size is not a positive integer, or
 *   a short read is encountered on the source file.
 */
export function writeFragmentedFile(
  store: ObjectStore,
  sourcePath: string,
  fragmentSize: number = DEFAULT_FRAGMENT_SIZE,
  fileId?: FileId,
): FragmentWriteResult {
  assertFragmentSize(fragmentSize, "invalid_fragment_size");
  return store.withWriteLock(/** Keep source descriptor ownership, every fragment and the manifest in one lease. */ () => {
    return manifestFile(store, sourcePath, fileId, "fixed", (fd, length, accept, identified) => { writeFragmentsFromFd(store, fd, length, fragmentSize, sourcePath, fileId, accept, identified); });
  });
}

/**
 * Read one fragment's blob, proving its length matches what the manifest claims.
 *
 * A manifest records each fragment's id **and** its length, and the two are
 * stored separately. A manifest that names a real blob of a different size is
 * therefore representable, and every read path derives its arithmetic from the
 * recorded length: `readFragmented` concatenates to `totalLength`,
 * `readFragmentedToFile` writes whatever bytes it gets, and `readFragmentRange`
 * slices with `Math.min(fragment.length, ...)`. Left unchecked, a mismatch
 * silently truncates, zero-fills, or returns bytes from the wrong offset —
 * corruption that reads as success. Checking here makes it a typed error at the
 * one place every path already goes through.
 *
 * @param store - Source object store.
 * @param fragment - The manifest entry naming the blob and its expected length.
 * @returns The blob's bytes.
 * @throws ObjectStoreError When the stored blob's length differs from the manifest's.
 */
export function readFragmentBlob(store: ObjectStore, fragment: FragmentEntry): Buffer {
  const data = store.readTyped(fragment.id, "blob");
  if (data.length !== fragment.length) {
    throw new ObjectStoreError(
      "fragment_length_mismatch",
      `fragment ${fragment.id} stores ${data.length} byte(s) but its manifest entry declares ${fragment.length}`,
    );
  }
  return data;
}

/**
 * Reads the full content of a fragmented file into a single buffer.
 *
 * This convenience path allocates the complete result while retaining bounded
 * manifest metadata and one fragment payload. The streaming path for large
 * files is {@link readFragmentedToFile}, which never holds more than one
 * fragment in memory at a time.
 *
 * @param store - Source object store.
 * @param id - The manifest id.
 * @returns The reassembled content.
 * @throws ObjectStoreError When the manifest is absent, corrupt, or a fragment is missing.
 */
export function readFragmented(store: ObjectStore, id: ObjectId): Buffer {
  const manifest = manifestHeader(store, id);
  const content = Buffer.allocUnsafe(manifest.totalLength);
  for (const { fragment, offset } of manifestFragments(store, id, 0, manifest.totalLength, manifest)) {
    readFragmentBlob(store, fragment).copy(content, offset);
  }
  return content;
}

/**
 * Streams the full content of a fragmented file to a destination path.
 *
 * Each fragment is read from the store and written to the destination file
 * through a bounded output buffer, retaining at most one fragment payload
 * and one metadata page at each of the eight bounded hierarchy levels. Large
 * legacy v1 metadata uses a backpressured verified decompression stream. The destination
 * is fsynced before the file descriptor is closed, so a crash after the
 * function returns leaves a complete file on disk.
 *
 * @param store - Source object store.
 * @param id - The manifest id.
 * @param destinationPath - Absolute path to write the reassembled content to.
 *   The file must not already exist.
 * @throws ObjectStoreError When the manifest is absent, corrupt, or a fragment is missing.
 */
export function readFragmentedToFile(
  store: ObjectStore,
  id: ObjectId,
  destinationPath: string,
): void {
  return store.withWriteLock(/** Keep native reads and their resulting publication inside the shared erasure lease. */ () => {
    const manifest = manifestHeader(store, id);
    const fd = openSync(destinationPath, "wx");
    let complete = false;
    let previous: { fragment: FragmentEntry; data: Buffer } | undefined;
    const buffer = Buffer.allocUnsafe(32_768);
    let filled = 0;
    /** Transfer a bounded buffer completely, including real short writes. */
    const write = (data: Buffer): void => {
      let written = 0;
      while (written < data.length) written += writeSync(fd, data, written, data.length - written);
    };
    try {
      for (const { fragment } of manifestFragments(store, id, 0, manifest.totalLength, manifest)) {
        const data = previous?.fragment.id === fragment.id && previous.fragment.length === fragment.length
          ? previous.data : readFragmentBlob(store, fragment);
        previous = { fragment, data };
        // writeSync returns the bytes actually written and is not guaranteed to
        // transfer the whole buffer in one call. Ignoring the return value
        // truncates the output on a short write while reporting success, which
        // for a restore path means silent corruption of the restored file.
        if (data.length > buffer.length) {
          write(buffer.subarray(0, filled));
          filled = 0;
          write(data);
        } else {
          if (filled + data.length > buffer.length) {
            write(buffer.subarray(0, filled));
            filled = 0;
          }
          data.copy(buffer, filled);
          filled += data.length;
        }
      }
      write(buffer.subarray(0, filled));
      durability.file(fd);
      complete = true;
    } finally {
      closeSync(fd);
      // A fragment read can throw partway through - a missing blob, or one whose
      // length disagrees with its manifest entry - and the bytes written before
      // that point are already on disk. Leaving them behind is worse than the
      // failure itself: the file looks like a restore, and a caller retrying
      // meets EEXIST from the exclusive open rather than a clean second attempt.
      // The destination only survives a run that completed.
      if (!complete) durability.discardTemporary(destinationPath, true);
    }
  });
}

/**
 * Reads a byte range [start, end) from a fragmented file.
 *
 * Only the fragments whose byte ranges overlap [start, end) are read from
 * the store; non-overlapping fragments are never touched. Each overlapping
 * fragment is copied into the requested result buffer. Metadata stays bounded
 * independently of the number of overlapping fragments. Large legacy v1
 * metadata is scanned and verified completely; paged manifests seek through
 * only overlapping subtrees. The returned bytes occupy O(end - start) memory.
 *
 * @param store - Source object store.
 * @param id - The manifest id.
 * @param start - Inclusive start offset (zero-based).
 * @param end - Exclusive end offset.
 * @returns The bytes in [start, end).
 * @throws ObjectStoreError When the range is out of bounds (negative, inverted,
 *   or beyond the content length) or a fragment is missing.
 */
export function readFragmentRange(
  store: ObjectStore,
  id: ObjectId,
  start: number,
  end: number,
): Buffer {
  const manifest = manifestHeader(store, id);
  if (!Number.isInteger(start) || !Number.isInteger(end)) {
    throw new ObjectStoreError(
      "range_out_of_bounds",
      `Range [${start}, ${end}) is not a pair of integers.`,
    );
  }
  if (start < 0 || end < 0) {
    throw new ObjectStoreError(
      "range_out_of_bounds",
      `Range [${start}, ${end}) has a negative boundary.`,
    );
  }
  if (start > end) {
    throw new ObjectStoreError(
      "range_out_of_bounds",
      `Range [${start}, ${end}) is inverted: start exceeds end.`,
    );
  }
  if (start > manifest.totalLength || end > manifest.totalLength) {
    throw new ObjectStoreError(
      "range_out_of_bounds",
      `Range [${start}, ${end}) extends beyond the content length ${manifest.totalLength}.`,
    );
  }
  const overlapping = manifestFragments(store, id, start, end, manifest);
  const result = Buffer.allocUnsafe(end - start);
  for (const { fragment, offset } of overlapping) {
    const data = readFragmentBlob(store, fragment);
    const sliceStart = Math.max(0, start - offset);
    const sliceEnd = Math.min(fragment.length, end - offset);
    data.copy(result, Math.max(0, offset - start), sliceStart, sliceEnd);
  }
  return result;
}

/**
 * Computes the id a manifest would have for content split at a given fragment size,
 * without writing anything.
 *
 * @param content - The content that would be fragmented.
 * @param fragmentSize - Maximum bytes per fragment. Defaults to 1 MiB.
 * @returns The manifest id the content would be stored under.
 * @throws ObjectStoreError When the fragment size is not a positive integer.
 */
export function fragmentedContentId(
  content: Buffer,
  fragmentSize: number = DEFAULT_FRAGMENT_SIZE,
): ObjectId {
  assertFragmentSize(fragmentSize, "invalid_fragment_size");
  const writer = new ManifestWriter();
  for (const chunk of fixedChunks(content, fragmentSize)) {
    writer.add({ id: hashObject("blob", chunk), length: chunk.length });
  }
  return writer.finish().manifestId;
}

// ─── Content-defined chunking ──────────────────────────────────────────────
//
// Fixed-size chunking has the boundary-shift problem: insert one byte at the
// front and every subsequent fixed-size chunk changes, so a one-byte edit
// rewrites the whole object. Content-defined chunking (CDC) picks boundaries
// from a rolling hash of the content, so an insertion perturbs only the chunks
// around it. The rest of the fragments are byte-identical to the original and
// are deduplicated automatically by the content-addressed store.
//
// Both modes coexist: fixed-size chunks make a byte-range read cheap because
// the fragment covering an offset is computable, while CDC chunks make an edit
// cheap because unaffected fragments are reused. The mode is recorded in the
// manifest so a reader does not have to infer it.

/**
 * Deterministic Gear hash table for content-defined chunking.
 *
 * A Gear hash (as used in FastCDC) updates a single 32-bit state per byte:
 * `hash = (hash << 1) + GEAR[byte]`. The table has 256 entries, one per byte
 * value, and must be the same on every machine for chunk boundaries to be
 * reproducible. It is generated from a fixed seed by a simple linear
 * congruential generator — no crypto, just spread — so the table is deterministic
 * across processes and the chunking of the same bytes always produces
 * byte-identical boundaries.
 */
const GEAR_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  let state = 0x243f6a88;
  for (let i = 0; i < 256; i++) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    table[i] = state;
  }
  return table;
})();

/**
 * Default CDC parameters, justified by scripts/cdc-benchmark.ts.
 *
 * The benchmark measures reuse fraction under front/middle/end insertion,
 * store size, and write throughput across candidate parameters on a
 * reproducible 256 KiB corpus of pseudo-random bytes with a 64-byte edit.
 *
 * Results (reuse = fraction of original fragment ids present in the edited
 * manifest):
 * - 11-bit mask (112 fragments, ~2.3 KiB avg): 99.1% reuse, max 11 KiB
 * - 12-bit mask (50 fragments, ~5.2 KiB avg): 98.0% reuse, max 14 KiB
 * - 13-bit mask (20 fragments, ~13 KiB avg): 95.0% reuse, max 55 KiB
 * - 14-bit mask (11 fragments, ~24 KiB avg): 90.9% reuse, max 55 KiB
 *
 * Fixed-size control at 4 KiB: 0% reuse on front insertion (all fragments shift).
 *
 * The 13-bit mask gives the best reuse-vs-fragment-count tradeoff: 95% reuse
 * with only 20 fragments, vs 98% at 50 fragments (12-bit) - the extra 3% reuse
 * is not worth 2.5x the manifest entries. The 14-bit mask drops to 91% with
 * only 11 fragments, so the reuse loss is too steep.
 *
 * - minChunkSize = 512: prevents tiny fragments from inflating the manifest.
 *   Below 512, the 11-bit benchmark shows 112 fragments for 256 KiB - one entry
 *   per 2.3 KiB, which is excessive for a multi-gigabyte file.
 * - maxChunkSize = 65536 (64 KiB): bounds memory at one chunk per stream.
 *   The benchmark shows the largest chunk at 54661 bytes (under the cap),
 *   confirming the cap binds without being reached on normal content.
 * - mask = 0x1fff (13 bits): average chunk ~8 KiB, which gives ~20 fragments
 *   for 256 KiB and ~95% reuse on a front insertion.
 *
 * Run npm run benchmark:cdc to reproduce these numbers.
 */
export const DEFAULT_CDC_PARAMS: CdcParams = {
  minChunkSize: 512,
  maxChunkSize: 65536,
  mask: 0x1fff,
};

/**
 * Validates that CDC parameters are positive integers with min ≤ max and a
 * non-negative mask.
 *
 * @param params - Candidate CDC parameters.
 * @param code - Stable error code raised on rejection.
 * @throws ObjectStoreError When any parameter is not a positive integer, min
 *   exceeds max, or the mask is negative.
 */
function assertCdcParams(params: CdcParams, code: string): void {
  const { minChunkSize, maxChunkSize, mask } = params;
  if (!Number.isInteger(minChunkSize) || minChunkSize <= 0) {
    throw new ObjectStoreError(code, `CDC minChunkSize ${minChunkSize} is not a positive integer.`);
  }
  if (!Number.isInteger(maxChunkSize) || maxChunkSize <= 0) {
    throw new ObjectStoreError(code, `CDC maxChunkSize ${maxChunkSize} is not a positive integer.`);
  }
  if (minChunkSize > maxChunkSize) {
    throw new ObjectStoreError(code, `CDC minChunkSize ${minChunkSize} exceeds maxChunkSize ${maxChunkSize}.`);
  }
  if (!Number.isInteger(mask) || mask < 0) {
    throw new ObjectStoreError(code, `CDC mask ${mask} is not a non-negative integer.`);
  }
}

/**
 * Computes content-defined chunk boundaries for a buffer and emits each entry
 * to the required incremental sink.
 *
 * Extracted from {@link writeCdcFragmented} so the CDC write path from a file
 * descriptor can share the boundary logic and so the pure computation can be
 * tested without a store. The `writeChunk` callback lets the caller choose
 * whether to write the blob to a store (for {@link writeCdcFragmented}) or only
 * compute its hash (for {@link cdcFragmentedContentId}).
 *
 * @param content - The content to chunk.
 * @param params - CDC parameters.
 * @param writeChunk - Called for each chunk; returns the blob id.
 * @param accept - Required incremental sink; no full entry list is retained.
 */
function cdcBoundaries(
  content: Buffer,
  params: CdcParams,
  writeChunk: (chunk: Buffer) => ObjectId,
  accept: (entry: FragmentEntry) => void,
): void {
  const { minChunkSize, maxChunkSize, mask } = params;
  let chunkStart = 0;
  let hash = 0;
  for (let i = 0; i < content.length; i++) {
    hash = ((hash << 1) + GEAR_TABLE[content[i]!]!) | 0;
    const chunkLen = i - chunkStart + 1;
    if (chunkLen >= maxChunkSize || (chunkLen >= minChunkSize && (hash & mask) === 0)) {
      const chunk = content.subarray(chunkStart, i + 1);
      const id = writeChunk(chunk);
      accept({ id, length: chunkLen });
      chunkStart = i + 1;
      hash = 0;
    }
  }
  if (chunkStart < content.length) {
    const chunk = content.subarray(chunkStart);
    const id = writeChunk(chunk);
    accept({ id, length: content.length - chunkStart });
  }
}

/**
 * Reads content from an open file descriptor through a rolling hash and writes
 * content-defined chunks as content-addressed blobs.
 *
 * The read buffer is allocated once and reused; the chunk accumulator is at
 * most `maxChunkSize` bytes. Peak additional heap is bounded by `maxChunkSize`
 * plus the read buffer, regardless of `totalLength`. Extracted from
 * {@link writeCdcFragmentedFile} so the short-read path can be exercised
 * directly with a file descriptor that has fewer bytes than declared.
 *
 * @param store - Destination object store.
 * @param fd - Open file descriptor to read from.
 * @param totalLength - Expected total content length in bytes.
 * @param params - CDC parameters.
 * @param sourcePath - Source path, used in error messages.
 * @param fileId - Owning stable identity for every fragment; optional before
 *   erasure, required after it. Store denial and byte inspection remain active.
 * @param accept - Optional incremental sink; when present no full entry list is retained.
 * @param startOffset - Explicit starting byte offset, default zero; the caller cursor is never consumed.
 * @returns The ordered fragment entries, or an empty list when an incremental sink is supplied.
 * @throws ObjectStoreError When CDC parameters are invalid, or a short read is
 *   encountered on the source file.
 */
export function writeCdcFragmentsFromFd(
  store: ObjectStore,
  fd: number,
  totalLength: number,
  params: CdcParams,
  sourcePath: string,
  fileId?: FileId,
  accept?: (entry: FragmentEntry) => void,
  identified?: (id: ObjectId) => void,
  startOffset = 0,
): FragmentEntry[] {
  assertCdcParams(params, "invalid_cdc_params");
  return descriptorContent(store, fd, totalLength, identified, fileId, startOffset, read => {
    const fragments: FragmentEntry[] = [];
    streamCdcChunks(fd, totalLength, params, sourcePath, /** Publish a bounded chunk before retiring its metadata. */ (chunk) => {
      const entry = { id: store.write("blob", chunk, fileId), length: chunk.length };
      if (accept === undefined) fragments.push(entry);
      else accept(entry);
    }, read);
    return fragments;
  });
}

/** Consume descriptor bytes in bounded CDC chunks shared by pure identification and publication. */
function streamCdcChunks(fd: number, totalLength: number, params: CdcParams, sourcePath: string, consume: (chunk: Buffer) => void, read: SourceRead = (buffer, offset, length, position) => readSync(fd, buffer, offset, length, position)): void {
  const { minChunkSize, maxChunkSize, mask } = params;
  const readSize = Math.min(8192, maxChunkSize);
  const readBuf = Buffer.allocUnsafe(readSize);
  const chunkBuf = Buffer.allocUnsafe(maxChunkSize);
  /** Publish the current CDC chunk and immediately retire its metadata. */
  const emit = (length: number): void => {
    consume(chunkBuf.subarray(0, length));
  };
  let chunkLen = 0;
  let hash = 0;
  let remaining = totalLength;

  while (remaining > 0) {
    const toRead = Math.min(readSize, remaining);
    let filled = 0;
    while (filled < toRead) {
      const bytesRead = read(readBuf, filled, toRead - filled, totalLength - remaining + filled);
      if (bytesRead === 0) {
        throw new ObjectStoreError(
          "short_read",
          `Short read on ${sourcePath}: expected ${toRead} bytes, got ${filled}.`,
        );
      }
      filled += bytesRead;
    }

    for (let i = 0; i < filled; i++) {
      chunkBuf[chunkLen] = readBuf[i]!;
      chunkLen++;
      hash = ((hash << 1) + GEAR_TABLE[readBuf[i]!]!) | 0;
      if (chunkLen >= maxChunkSize || (chunkLen >= minChunkSize && (hash & mask) === 0)) {
        emit(chunkLen);
        chunkLen = 0;
        hash = 0;
      }
    }
    remaining -= filled;
  }

  if (chunkLen > 0) emit(chunkLen);
}

/** Name a file's CDC representation without allocating its contents or publishing objects. */
export function cdcFragmentedFileContentId(sourcePath: string, params: CdcParams = DEFAULT_CDC_PARAMS, observed?: IndexStat): ObjectId {
  assertCdcParams(params, "invalid_cdc_params");
  const { fd, stat } = openFragmentSource(sourcePath, observed);
  try {
    const writer = new ManifestWriter(undefined, undefined, "cdc");
    streamCdcChunks(fd, Number(stat.size), params, sourcePath, /** Hash uncompressed bytes independently of the storage codec. */ (chunk) => {
      writer.add({ id: hashObject("blob", chunk), length: chunk.length });
    });
    return writer.finish().manifestId;
  } finally { closeSync(fd); }
}

/**
 * Splits a buffer into content-defined fragments and writes a manifest.
 *
 * This is the convenience path for content already in memory. The streaming
 * path for large files is {@link writeCdcFragmentedFile}, which never holds more
 * than one chunk in memory at a time.
 *
 * @param store - Destination object store.
 * @param content - The content to chunk and store.
 * @param params - CDC parameters. Defaults to {@link DEFAULT_CDC_PARAMS}.
 * @param fileId - Owning stable identity for every fragment and the manifest;
 *   optional before erasure, required after it. Denied encodings still refuse.
 * @returns The manifest id and bounded root descriptor; interior roots have pages and an empty fragments list.
 * @throws ObjectStoreError When CDC parameters are invalid.
 */
export function writeCdcFragmented(
  store: ObjectStore,
  content: Buffer,
  params: CdcParams = DEFAULT_CDC_PARAMS,
  fileId?: FileId,
): FragmentWriteResult {
  assertCdcParams(params, "invalid_cdc_params");
  return store.withWriteLock(/** Publish all content-defined fragments and their manifest in one lease. */ () => {
    return bufferContent(store, content, fileId, (whole, bytes) => {
    const writer = new ManifestWriter(store, fileId, "cdc");
    cdcBoundaries(bytes, params, /** Store each CDC payload before referring to it. */ (chunk) => store.write("blob", chunk, fileId),
      /** Retain only the partial bounded node. */ (entry) => writer.add(entry));
    return finishContent(store, writer, whole, fileId);
    });
  });
}

/**
 * Streams a file from disk into content-defined fragments and writes a manifest.
 *
 * The source file is read through a file descriptor in small chunks, a rolling
 * hash determines content-defined boundaries, and each chunk is written as a
 * blob immediately. The chunk accumulator is at most `maxChunkSize` bytes, so
 * peak additional heap is bounded regardless of the source file size.
 *
 * @param store - Destination object store.
 * @param sourcePath - Absolute path to the file to read and chunk.
 * @param params - CDC parameters. Defaults to {@link DEFAULT_CDC_PARAMS}.
 * @param fileId - Owning stable identity for every fragment and the manifest;
 *   optional before erasure, required after it. Denied encodings still refuse.
 * @param observed - Prior working-file observation, when staging an identified leaf.
 * @returns The manifest id and bounded root descriptor; interior roots have pages and an empty fragments list.
 * @throws ObjectStoreError When CDC parameters are invalid, or a short read is
 *   encountered on the source file.
 */
export function writeCdcFragmentedFile(
  store: ObjectStore,
  sourcePath: string,
  params: CdcParams = DEFAULT_CDC_PARAMS,
  fileId?: FileId,
  observed?: IndexStat,
): FragmentWriteResult {
  assertCdcParams(params, "invalid_cdc_params");
  return store.withWriteLock(/** Keep the streaming descriptor and complete CDC publication under one lease. */ () => {
    return manifestFile(store, sourcePath, fileId, "cdc", (fd, length, accept, identified) => { writeCdcFragmentsFromFd(store, fd, length, params, sourcePath, fileId, accept, identified); }, observed);
  });
}

/**
 * Computes the id a content-defined manifest would have for content chunked
 * with the given parameters, without writing anything.
 *
 * @param content - The content that would be chunked.
 * @param params - CDC parameters. Defaults to {@link DEFAULT_CDC_PARAMS}.
 * @returns The manifest id the content would be stored under.
 * @throws ObjectStoreError When CDC parameters are invalid.
 */
export function cdcFragmentedContentId(
  content: Buffer,
  params: CdcParams = DEFAULT_CDC_PARAMS,
): ObjectId {
  assertCdcParams(params, "invalid_cdc_params");
  const writer = new ManifestWriter(undefined, undefined, "cdc");
  cdcBoundaries(content, params, /** Address CDC payloads without retaining bytes. */ (chunk) => hashObject("blob", chunk),
    /** Retire fragment metadata into the bounded hashing hierarchy. */ (entry) => writer.add(entry));
  return writer.finish().manifestId;
}
