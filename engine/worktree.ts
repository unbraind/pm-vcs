// The index, the working tree, and the difference between them.
//
// Paths are held in one canonical form throughout: slash-separated, relative to
// the repository root, never starting with `./` and never containing `..`. Every
// path that enters from outside goes through `normalizeRepoPath`, which is the
// single place that can refuse one — a path that escapes the repository root must
// never reach a filesystem call, and one boundary is easier to keep correct than
// a check at each call site.

import fs, {
  type BigIntStats,
  type Dirent,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { type IgnoreRules, isControlPath, isIgnored, isInstallationRuntimePath, isRuntimeIgnored, isPrunableDirectory } from "./ignore.ts";
import { validConflictIds, compareByteOrder, type FileId, type FileMode, isFileId, type TreeEntry, encodeTree, readTree, writeTree } from "./model.ts";
import { hashObject, isObjectId, type ObjectId, type ObjectStore, ObjectStoreError, type StoredObject } from "./objects.ts";

import type { ConflictSummary } from "./conflicts.ts";
import { WorktreeMutation } from "./worktree-mutation.ts";
import { RACY_WINDOW_NS } from "./stat-cache.ts";
import { readRegularFile, sameFileStamp } from "./regular-file.ts";

export { RACY_WINDOW_NS };

const INDEX_HEADER = "pm-vcs-index 4";

/**
 * Whether a stored path is already in canonical repository-relative form.
 *
 * @param path - Stored slash-separated path.
 * @param nativeSeparator - Host path separator; injectable for cross-platform safety tests.
 */
export function isCanonicalRepoPath(path: string, nativeSeparator: string = sep): boolean {
  return path.length > 0
    && !path.startsWith("/")
    && !path.includes("\0")
    && (nativeSeparator !== "\\" || !path.includes("\\"))
    && path.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

/** Refuses an index whose one-path/one-entry invariant is ambiguous. */
function assertUniqueIndexPaths(entries: readonly IndexEntry[]): void {
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.path)) {
      throw new ObjectStoreError("corrupt_index", `Index contains duplicate path "${entry.path}".`);
    }
    seen.add(entry.path);
  }
}

/** Filesystem identity recorded with an index entry to avoid re-reading unchanged content. */
export interface IndexStat {
  /** File size in bytes. */
  readonly size: bigint;
  /** Last-content-modification timestamp at the filesystem's native precision. */
  readonly mtimeNs: bigint;
  /** Metadata-change timestamp, which catches same-size writes whose mtime is restored. */
  readonly ctimeNs: bigint;
  /** Device identity, so replacing a mount cannot reuse another file's cache entry. */
  readonly dev: bigint;
  /** Inode identity, so an atomic same-metadata replacement is still re-read. */
  readonly ino: bigint;
  /** Wall-clock observation time used to age the cache beyond a coarse timestamp tick. */
  readonly observedAtNs: bigint;
}

/** One staged path: what content and mode the next commit should record for it. */
export interface IndexEntry {
  /** Canonical repository-relative path. */
  readonly path: string;
  /** Blob holding the staged content. */
  readonly id: ObjectId;
  /** Whether the staged file is executable. */
  readonly mode: Extract<FileMode, "100644" | "100755">;
  /** Stable logical file identity, absent only in indexes written before version 3. */
  readonly fileId?: FileId;
  /** Source identity when this entry was created as a copy. */
  readonly copiedFrom?: FileId;
  /** Unresolved content-addressed units retained by the next commit. */
  readonly conflicts?: readonly ObjectId[];
  /** Filesystem identity observed while the staged content was read. */
  readonly stat?: IndexStat;
  /**
   * True when this path belongs to the committed tree but sits outside this
   * working tree's sparse view, so it is intentionally absent from disk while
   * its committed content stays staged. Sparse entries are what keep a view
   * from changing tree identity: a commit built from the index records them
   * exactly as they are in HEAD, so a full checkout and a sparse one holding
   * the same edits produce byte-identical trees. Absent in versions before 4.
   */
  readonly sparse?: boolean;
}

/** How a path differs across HEAD, the index and the working tree. */
export type ChangeKind = "added" | "modified" | "deleted";

/** One difference between two of the three states. */
export interface Change {
  readonly path: string;
  readonly kind: ChangeKind;
}

/** The full picture of what is staged, what is not, and what is untracked. */
export interface StatusReport {
  /** Recorded conflicts do not make an otherwise unchanged worktree dirty. */
  readonly conflicts?: readonly ConflictSummary[];
  /** Private layer exclusions are visible without exposing their payloads. */
  readonly excludedLayers?: readonly { readonly name: string; readonly paths: readonly string[] }[];
  /** Intentional erasure is distinct from ordinary working-tree deletion. */
  readonly obliterated?: readonly { readonly path: string; readonly tombstone: string }[];
  /** Differences between HEAD and the index. */
  readonly staged: readonly Change[];
  /** Differences between the index and the working tree. */
  readonly unstaged: readonly Change[];
  /** Paths in the working tree that the index does not carry. */
  readonly untracked: readonly string[];
  /** True when all three states agree and no merge is awaiting resolution. */
  readonly clean: boolean;
  /**
   * In-progress merge state, present only when a merge stopped with conflict
   * markers and has not been completed or aborted. The conflicted paths are the
   * signal that survives the merge command's own return value, so a downstream
   * agent that only reads `status` can see a resolution is owed.
   */
  readonly merge?: {
    /** The revision argument the caller passed to `merge`. */
    readonly revision: string;
    /** The commit being merged in (the would-be second parent). */
    readonly theirs: ObjectId;
    /** Paths left with conflict markers. */
    readonly conflicts: readonly string[];
  };
}

/**
 * Converts any incoming path to the canonical repository-relative form.
 *
 * @param root - Absolute repository root.
 * @param candidate - A path, absolute or relative to the root.
 * @returns The canonical slash-separated repository-relative path.
 * @param allowRoot - Represent the repository root as an empty folder prefix.
 * @throws ObjectStoreError When the path resolves outside the repository, or
 *   names the root when a file path is required.
 */
export function normalizeRepoPath(root: string, candidate: string, allowRoot = false): string {
  const portableCandidate = candidate.split(sep).join("/");
  const absolute = resolve(root, portableCandidate);
  const rooted = relative(root, absolute);
  if (rooted.length === 0) {
    if (allowRoot && candidate.length > 0) return "";
    throw new ObjectStoreError("path_outside_repo", `"${candidate}" is the repository root, not a path inside it.`);
  }
  if (rooted === ".." || rooted.startsWith(`..${sep}`)) {
    throw new ObjectStoreError("path_outside_repo", `"${candidate}" resolves outside the repository.`);
  }
  const normalized = rooted.split(sep).join("/");
  if (!isCanonicalRepoPath(normalized)) {
    throw new ObjectStoreError("path_outside_repo", `"${candidate}" cannot be represented as a canonical path.`);
  }
  return normalized;
}

/** Expand canonical file and folder selectors against known leaves, indexing each prefix once. */
export function* expandPathSelectors(root: string, paths: readonly string[], known: ReadonlySet<string>) {
  const below = new Map<string, string[]>();
  for (const leaf of known) {
    for (let slash = leaf.indexOf("/"); slash !== -1; slash = leaf.indexOf("/", slash + 1)) {
      const prefix = leaf.slice(0, slash);
      const children = below.get(prefix);
      if (children === undefined) below.set(prefix, [leaf]);
      else children.push(leaf);
    }
  }
  const seen = new Set<string>();
  for (const candidate of paths) {
    const path = normalizeRepoPath(root, candidate, true);
    if (seen.has(path)) continue;
    seen.add(path);
    const stat = path === "" ? undefined : lstatWorkingPath(root, path);
    const children = path === "" ? known : below.get(path);
    yield { candidate, path, stat, children, folder: path === "" || stat?.isDirectory() === true || (stat === undefined && children !== undefined) };
  }
}

/** Project ignore patterns on a folder can be overridden by an eligible child. */
export function ignoredFolder(root: string, path: string, rules: IgnoreRules, hasEligibleChild: () => boolean): boolean {
  return path !== "" && (path.split("/").some(isPrunableDirectory) || isProtectedWorktreePath(root, path, true)
    || (isIgnored(path, rules, true) && !hasEligibleChild()));
}

/** An indexed leaf beneath a replacement file has no working stat. */
export function lstatIfPresent(path: string): ReturnType<typeof lstatSync> | undefined {
  try { return lstatSync(path, { throwIfNoEntry: false }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
    return undefined;
  }
}

/** Classify a named path without traversing any ancestor symlink. */
export function lstatWorkingPath(root: string, path: string): ReturnType<typeof lstatSync> | undefined {
  const segments = path.split("/");
  const leaf = segments.pop()!;
  let directory = root;
  for (const segment of segments) {
    directory = join(directory, segment);
    if (!lstatIfPresent(directory)?.isDirectory()) return undefined;
  }
  return lstatIfPresent(join(directory, leaf));
}

/**
 * Fence control paths and filesystem aliases before reading, removing or writing content.
 *
 * Ancestor symlinks are never traversed. Writes also protect leaf symlinks so a
 * stored tree cannot overwrite a linked control file. Staging may retain a leaf
 * link's target text only when its target stays within the canonical root, names
 * no control segment and traverses no further symlink; this also fences dangling
 * control aliases and link chains.
 * Missing prefixes are safe to create; other filesystem errors propagate.
 *
 * @param root - Repository root, which may be reached through a symlinked parent.
 * @param path - Canonical relative path to inspect without reading file bytes.
 * @param allowLeafLink - Whether a direct ordinary leaf link may be represented as text.
 * @returns True when the path must remain outside the working-tree operation.
 */
export function isProtectedWorktreePath(root: string, path: string, allowLeafLink = false): boolean {
  if (isControlPath(path)) return true;
  const segments = path.split("/");
  let absolute = root;
  for (const [index, segment] of segments.entries()) {
    absolute = join(absolute, segment);
    const stat = lstatIfPresent(absolute);
    if (stat === undefined) return false;
    if (!stat.isSymbolicLink()) continue;
    if (!allowLeafLink || index !== segments.length - 1) return true;
    const canonicalRoot = realpathSync(root);
    const target = resolve(canonicalRoot, ...segments.slice(0, -1), readlinkSync(absolute));
    const inside = relative(canonicalRoot, target);
    if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return true;
    return isProtectedWorktreePath(canonicalRoot, inside.split(sep).join("/"));
  }
  return false;
}

/**
 * Serializes the index.
 *
 * A version header is followed by one JSON tuple per entry, sorted by path, so
 * the file is diffable and its bytes are a function of its content alone. JSON
 * preserves paths containing spaces without making the stat fields ambiguous.
 *
 * @param entries - The staged entries in any order.
 * @returns The index file's contents.
 */
export function encodeIndex(entries: readonly IndexEntry[]): string {
  assertUniqueIndexPaths(entries);
  const conflicted = entries.some((entry) => entry.conflicts !== undefined);
  const lines = [...entries]
    .sort((left, right) => compareByteOrder(left.path, right.path))
    .map((entry) => {
      if (!isCanonicalRepoPath(entry.path)) {
        throw new ObjectStoreError("corrupt_index", `Index path "${entry.path}" is not canonical.`);
      }
      if (entry.copiedFrom !== undefined
        && (entry.fileId === undefined || entry.copiedFrom === entry.fileId)) {
        throw new ObjectStoreError("corrupt_index", `Index path "${entry.path}" has invalid copy provenance.`);
      }
      return JSON.stringify([
        entry.mode,
        entry.id,
        entry.path,
        entry.fileId ?? null,
        entry.copiedFrom ?? null,
        entry.stat === undefined
          ? null
          : [
              entry.stat.size.toString(),
              entry.stat.mtimeNs.toString(),
              entry.stat.ctimeNs.toString(),
              entry.stat.dev.toString(),
              entry.stat.ino.toString(),
              entry.stat.observedAtNs.toString(),
            ],
        entry.sparse === true,
        ...(conflicted ? [entry.conflicts === undefined ? null : [...entry.conflicts].sort(compareByteOrder)] : []),
      ]);
    });
  return [conflicted ? "pm-vcs-index 5" : INDEX_HEADER, ...lines].join("\n");
}

/**
 * Parses the index.
 *
 * @param contents - The index file's contents, or the empty string.
 * Legacy version 2 and version 3 lines remain readable and are upgraded by the
 * next write; version 4 adds the sparse flag a linked instance's view needs.
 * A newer version is refused rather than guessed at.
 *
 * @returns The staged entries.
 * @throws ObjectStoreError When a line is malformed or the version is newer
 *   than this build supports.
 */
export function decodeIndex(contents: string): IndexEntry[] {
  if (contents.length === 0) return [];
  const lines = contents.split("\n");
  if (lines[0]?.startsWith("pm-vcs-index ")) {
    if (lines[0] !== INDEX_HEADER && lines[0] !== "pm-vcs-index 3" && lines[0] !== "pm-vcs-index 2" && lines[0] !== "pm-vcs-index 5") {
      throw new ObjectStoreError(
        "unsupported_index_version",
        `Index version ${lines[0].slice("pm-vcs-index ".length)} is newer than the supported version 5.`,
      );
    }
    const entries: IndexEntry[] = [];
    for (const line of lines.slice(1)) {
      if (line.length === 0) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        throw new ObjectStoreError("corrupt_index", `Index line "${line}" is not valid JSON.`);
      }
      const versionTwo = lines[0] === "pm-vcs-index 2";
      const versionFive = lines[0] === "pm-vcs-index 5";
      const versionFour = lines[0] === INDEX_HEADER || versionFive;
      if (!Array.isArray(value) || value.length !== (versionTwo ? 4 : versionFive ? 8 : versionFour ? 7 : 6)) {
        throw new ObjectStoreError("corrupt_index", `Index line "${line}" has the wrong field count.`);
      }
      const [mode, id, path, encodedFileId, encodedCopiedFrom, encodedStat, encodedSparse, conflicts] = versionTwo
        ? [value[0], value[1], value[2], null, null, value[3], false]
        : value;
      if ((mode !== "100644" && mode !== "100755") || typeof id !== "string" || !isObjectId(id)
        || typeof path !== "string" || !isCanonicalRepoPath(path)
        || (versionFour && typeof encodedSparse !== "boolean")
        || (!versionTwo && (encodedFileId !== null && (typeof encodedFileId !== "string" || !isFileId(encodedFileId))
          || (encodedCopiedFrom !== null && (typeof encodedCopiedFrom !== "string" || !isFileId(encodedCopiedFrom)
            || encodedFileId === null || encodedCopiedFrom === encodedFileId))))) {
        throw new ObjectStoreError("corrupt_index", `Index line "${line}" has an invalid mode, object id, or path.`);
      }
      if (versionFive && conflicts !== null && !validConflictIds(conflicts)) throw new ObjectStoreError("corrupt_index", "Index has invalid conflict addresses.");
      const entry: IndexEntry = { mode, id, path,
        ...(versionFive && conflicts !== null ? { conflicts } : {}),
        ...(typeof encodedFileId === "string" ? { fileId: encodedFileId } : {}),
        ...(typeof encodedCopiedFrom === "string" ? { copiedFrom: encodedCopiedFrom } : {}),
        ...(encodedSparse === true ? { sparse: true } : {}) };
      if (encodedStat === null) {
        entries.push(entry);
        continue;
      }
      const statPatterns = [/^\d+$/, /^-?\d+$/, /^-?\d+$/, /^\d+$/, /^\d+$/, /^\d+$/] as const;
      if (!Array.isArray(encodedStat) || encodedStat.length !== 6
        || !encodedStat.every((field, position) => typeof field === "string"
          && statPatterns[position]?.test(field) === true)) {
        throw new ObjectStoreError("corrupt_index", `Index line "${line}" has invalid cached file metadata.`);
      }
      entries.push({
        ...entry,
        stat: {
          size: BigInt(encodedStat[0]),
          mtimeNs: BigInt(encodedStat[1]),
          ctimeNs: BigInt(encodedStat[2]),
          dev: BigInt(encodedStat[3]),
          ino: BigInt(encodedStat[4]),
          observedAtNs: BigInt(encodedStat[5]),
        },
      });
    }
    assertUniqueIndexPaths(entries);
    return entries;
  }
  const entries: IndexEntry[] = [];
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const match = /^(100644|100755) ([0-9a-f]{64}) (.+)$/.exec(line);
    if (!match) {
      throw new ObjectStoreError("corrupt_index", `Index line "${line}" is not well-formed.`);
    }
    if (!isCanonicalRepoPath(match[3])) {
      throw new ObjectStoreError("corrupt_index", `Index line "${line}" has a non-canonical path.`);
    }
    entries.push({ mode: match[1] as IndexEntry["mode"], id: match[2], path: match[3] });
  }
  assertUniqueIndexPaths(entries);
  return entries;
}

/**
 * Lists every file in the working tree, excluding the control directory.
 *
 * Symlinks are reported by the path they occupy rather than followed. Following
 * them would let a link into a parent directory pull arbitrary host files into a
 * commit, and would make a link cycle an infinite walk.
 *
 * @param root - Absolute repository root.
 * @param controlDirectory - Name of the control directory to skip.
 * @param rules - Ignore rules excluding further paths.
 * @param inspectLeafLinks - Include ordinary leaf links for no-follow erasure inspection, regardless of their target.
 * @param readDirectory - Directory-entry reader; injectable for deterministic child-disappearance regressions.
 * @param folders - Optional folder prefixes to visit, with an empty prefix selecting the whole tree.
 * @returns Canonical repository-relative paths, sorted; vanished children are omitted, while root and unexpected errors propagate.
 */
export function listWorkingTree(root: string, controlDirectory: string, rules: IgnoreRules, inspectLeafLinks = false,
  readDirectory: (directory: string) => Dirent[] = directory => readdirSync(directory, { withFileTypes: true }),
  folders: ReadonlySet<string> = new Set([""])): string[] {
  const found: string[] = [];
  const scopes = folders.has("") ? undefined : [...folders];
  /** Root reads remain outside child guards, so an unavailable root never looks like an empty working tree. */
  const walk = (directory: string): void => {
    for (const entry of readDirectory(directory)) {
      if (entry.name.toLowerCase() === controlDirectory.toLowerCase()) continue;
      const absolute = join(directory, entry.name);
      const path = relative(root, absolute).split(sep).join("/");
      if (scopes !== undefined && !scopes.some(folder => path === folder || path.startsWith(`${folder}/`)
        || (entry.isDirectory() && folder.startsWith(`${path}/`)))) continue;
      // Only immutable tool-owned fences can prune a directory: project patterns can be negated.
      if (entry.isDirectory() && (isPrunableDirectory(entry.name) || isInstallationRuntimePath(path))) continue;
      try {
        if (entry.isDirectory()) {
          walk(absolute);
          continue;
        }
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        if (isIgnored(path, rules) || (!(inspectLeafLinks && entry.isSymbolicLink()) && isProtectedWorktreePath(root, path, true))) continue;
        const stat = lstatSync(absolute);
        // A leaf replaced after readdir must not bypass the earlier no-follow checks.
        if ((!stat.isFile() && !stat.isSymbolicLink()) || stat.isSymbolicLink() !== entry.isSymbolicLink()) continue;
        found.push(path);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      }
    }
  };
  walk(root);
  return found.sort(compareByteOrder);
}

/**
 * Reads a working-tree path as the bytes a blob would hold.
 *
 * A symlink contributes its target text rather than the linked file's content,
 * which is what makes it representable without following it.
 *
 * @param root - Absolute repository root.
 * @param path - Canonical repository-relative path.
 * @param expected - Earlier staging or status observation used to select this path.
 * @returns The content, the leaf type observed when that content was selected
 *   (`symbolicLink` comes from the same pre-read stat that chose between
 *   reading link text and file bytes, so a caller can classify the captured
 *   bytes without reading the path again), the executable state, and a stable
 *   stat observation when the file did not change during the read.
 */
export function readWorkingFile(
  root: string,
  path: string,
  now: () => bigint = () => BigInt(Date.now()) * 1_000_000n,
  expected?: IndexStat,
): { readonly content: Buffer; readonly symbolicLink?: boolean; readonly executable: boolean; readonly stat?: IndexStat } {
  const absolute = join(root, ...path.split("/"));
  const leaf = fs.lstatSync(absolute, { bigint: true });
  const before = workingStat(leaf, now());
  if (expected !== undefined && !sameFileIdentity(expected, before.stat)) {
    throw new ObjectStoreError("worktree_path_changed", "Working file changed after it was selected.");
  }
  const observed = before.symbolicLink
    ? { content: readlinkSync(absolute, { encoding: "buffer" }), stat: leaf }
    : readRegularFile(absolute, leaf, expected);
  const captured = workingStat(observed.stat, before.stat.observedAtNs);
  const after = readWorkingStat(root, path, now);
  // The owner-execute bit alone decides, so a file's mode does not change with
  // the umask of whichever agent happened to create it.
  return {
    content: observed.content,
    symbolicLink: captured.symbolicLink,
    executable: captured.executable,
    ...(sameFileIdentity(before.stat, captured.stat) && sameFileIdentity(captured.stat, after.stat) ? { stat: after.stat } : {}),
  };
}

/** Filesystem identity and executable state for a working-tree path, without reading its content. */
export function readWorkingStat(
  root: string,
  path: string,
  now: () => bigint = () => BigInt(Date.now()) * 1_000_000n,
): { readonly stat: IndexStat; readonly executable: boolean; readonly symbolicLink: boolean; readonly directory: boolean } {
  const stats = fs.lstatSync(join(root, ...path.split("/")), { bigint: true, throwIfNoEntry: true });
  return workingStat(stats, now());
}

/** Build cache metadata and classify the exact leaf described by the stat. */
function workingStat(stats: BigIntStats, observedAtNs: bigint): ReturnType<typeof readWorkingStat> {
  const symbolicLink = stats.isSymbolicLink();
  return {
    stat: {
      size: stats.size,
      mtimeNs: stats.mtimeNs,
      ctimeNs: stats.ctimeNs,
      dev: stats.dev,
      ino: stats.ino,
      observedAtNs,
    },
    executable: !symbolicLink && (stats.mode & 0o100n) !== 0n,
    symbolicLink,
    directory: stats.isDirectory(),
  };
}

/** Whether two observations carry the same filesystem identity fields. */
export function sameFileIdentity(left: IndexStat, right: IndexStat): boolean {
  return sameFileStamp(left, right);
}

/**
 * Whether two cache observations identify the same non-racy filesystem state.
 *
 * An observation made less than one timestamp tick after mtime or ctime is
 * deliberately never trusted. On a coarse filesystem, another same-size write
 * in that tick can preserve every visible stat field; re-reading is the only
 * lossless answer. A later stage refreshes the entry after the tick and makes
 * subsequent status calls metadata-only.
 *
 * @param left - Metadata stored in the index.
 * @param right - Current working-tree metadata.
 * @returns True only when content hashing can safely be skipped.
 */
export function sameIndexStat(left: IndexStat | undefined, right: IndexStat): boolean {
  return left !== undefined
    && isCacheableStat(left)
    && right.observedAtNs - left.observedAtNs >= RACY_WINDOW_NS
    && sameFileIdentity(left, right);
}

/** Whether an observation is older than the filesystem timestamp race window. */
function isCacheableStat(stat: IndexStat): boolean {
  return stat.observedAtNs - (stat.ctimeNs > stat.mtimeNs ? stat.ctimeNs : stat.mtimeNs) >= RACY_WINDOW_NS;
}

/**
 * Flattens a tree, recursively, into path-to-entry pairs.
 *
 * @param store - Object store holding the trees.
 * @param treeIdentifier - Root tree to walk, or null for an empty tree.
 * @param prefix - Path prefix accumulated so far.
 * @returns Every file path in the tree with its blob id and mode.
 */
export function flattenTree(
  store: ObjectStore,
  treeIdentifier: ObjectId | null,
  prefix = "",
): Map<string, { id: ObjectId; mode: FileMode; fileId?: FileId; copiedFrom?: FileId; conflicts?: readonly ObjectId[] }> {
  const flat = new Map<string, { id: ObjectId; mode: FileMode; fileId?: FileId; copiedFrom?: FileId; conflicts?: readonly ObjectId[] }>();
  if (treeIdentifier === null) return flat;
  for (const entry of readTree(store, treeIdentifier)) {
    const path = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
    if (entry.mode === "40000") {
      for (const [nested, value] of flattenTree(store, entry.id, path)) flat.set(nested, value);
      continue;
    }
    const { name: _name, ...file } = entry;
    flat.set(path, file);
  }
  return flat;
}

/**
 * Builds the nested trees a flat path map implies and returns the root tree id.
 *
 * @param store - Destination object store.
 * @param files - Path-to-blob map using canonical paths.
 * @param publish - False computes the identical tree identity without storing any objects.
 * @returns The root tree's id.
 */
export function buildTree(
  store: ObjectStore,
  files: ReadonlyMap<string, { id: ObjectId; mode: FileMode; fileId?: FileId; copiedFrom?: FileId; conflicts?: readonly ObjectId[] }>,
  publish = true,
): ObjectId {
  // Group by first segment: names with no further segment become file entries,
  // the rest recurse into a subtree built from their remaining path.
  const directChildren = new Map<string, { id: ObjectId; mode: FileMode; fileId?: FileId; copiedFrom?: FileId; conflicts?: readonly ObjectId[] }>();
  const subdirectories = new Map<string, Map<string, { id: ObjectId; mode: FileMode; fileId?: FileId; copiedFrom?: FileId; conflicts?: readonly ObjectId[] }>>();
  for (const [path, value] of files) {
    const slash = path.indexOf("/");
    if (slash === -1) {
      directChildren.set(path, value);
      continue;
    }
    const head = path.slice(0, slash);
    const rest = path.slice(slash + 1);
    const nested = subdirectories.get(head) ?? new Map();
    nested.set(rest, value);
    subdirectories.set(head, nested);
  }
  const entries: TreeEntry[] = [
    ...[...directChildren].map(([name, value]) => ({ ...value, name })),
    ...[...subdirectories].map(([name, nested]) => ({
      name,
      mode: "40000" as FileMode,
      id: buildTree(store, nested, publish),
    })),
  ];
  return publish ? writeTree(store, entries) : hashObject("tree", encodeTree(entries));
}

/**
 * Writes a tree's content onto disk and removes anything it does not carry.
 *
 * Removal is what makes switching branches correct rather than additive: a file
 * that exists only on the branch being left has to disappear, or the working tree
 * silently accumulates every file every branch ever had.
 *
 * @param store - Object store holding the tree and its blobs.
 * @param root - Absolute repository root.
 * @param treeIdentifier - Tree to materialize, or null for an empty tree.
 * @param controlDirectory - Control directory name, never touched.
 * @param rules - Ignore rules. A tree entry matching one is skipped rather than
 *   written, so a commit that recorded an ignored path before the rules existed
 *   still cannot overwrite it.
 * @param render - Converts a stored object to its path-specific working-tree bytes.
 * @param removablePaths - Paths owned by the current index. Untracked paths are
 *   never removed merely because the target tree does not carry them. A sparse
 *   working tree passes only its non-sparse entries, so a view can never cause
 *   the removal of a path it never materialized.
 * @param visible - Which tree paths belong to this working tree's view. Paths
 *   outside it are neither written nor read — their blobs are fetched lazily,
 *   only when the view widens to include them.
 * @returns The index entries describing what was written.
 */
export function materializeTree(
  store: ObjectStore,
  root: string,
  treeIdentifier: ObjectId | null,
  controlDirectory: string,
  rules: IgnoreRules,
  render: (path: string, object: StoredObject) => Buffer = (_path, object) => object.payload,
  removablePaths: ReadonlySet<string> = new Set(),
  visible: (path: string) => boolean = () => true,
): IndexEntry[] {
  return store.withWriteLock(/** Keep native reads and materialization inside the shared erasure lease. */ () => {
    const target = new Map(
      [...flattenTree(store, treeIdentifier)].filter(([path]) => visible(path) && !isIgnored(path, rules)
        && !isProtectedWorktreePath(root, path)),
    );
    const mutation = new WorktreeMutation(root, controlDirectory, store);
    try {
      for (const existing of listWorkingTree(root, controlDirectory, rules)) {
        if (!target.has(existing) && removablePaths.has(existing) && !isProtectedWorktreePath(root, existing)) {
          mutation.remove(existing);
        }
      }
      const entries: IndexEntry[] = [];
      mutation.writeGroup(write => {
        for (const [path, value] of target) {
          const content = render(path, store.read(value.id));
          write(path, content, value.mode === "100755" ? 0o755 : 0o644, { objects: [value.id], fileId: value.fileId });
          const mode = value.mode === "100755" ? "100755" : "100644";
          // A concurrent writer can race the write and chmod above. Do not pair the
          // expected object id with metadata from bytes that were never verified.
          entries.push({ ...value, path, mode });
        }
      });
      // Directories left empty by the removals above are pruned, so switching away
      // from a branch that introduced a directory does not leave its skeleton.
      mutation.prune();
      return entries;
    } finally {
      mutation.close();
    }
  });
}

/**
 * Removes directories that contain no files, deepest first.
 *
 * @param root - Absolute repository root, never itself removed.
 * @param directory - Directory to consider.
 * @param controlDirectory - Control directory name, never descended into.
 * @returns True when the directory is now empty of tracked content.
 */
export function pruneEmptyDirectories(root: string, directory: string, controlDirectory: string): boolean {
  const mutation = new WorktreeMutation(root, controlDirectory);
  try {
    return mutation.prune(relative(root, directory).split(sep).join("/"));
  } finally {
    mutation.close();
  }
}

/**
 * Compares HEAD, the index and the working tree.
 *
 * @param store - Object store holding HEAD's tree.
 * @param root - Absolute repository root.
 * @param headTree - HEAD's root tree, or null on an unborn branch.
 * @param index - The staged entries.
 * @param controlDirectory - Control directory name, excluded from the walk.
 * @param rules - Ignore rules excluding paths from the walk.
 * @param identify - Names a working file's content as the object kind the
 *   repository would store it under. Defaults to hashing it as a blob; a
 *   repository with record paths supplies one that canonicalises those, so a
 *   reformatted record does not read as modified.
 * @param read - Reads bytes plus a before-and-after filesystem observation.
 * @param onVerified - Receives aged metadata only after the bytes and mode have
 *   matched the index, so a caller may safely cache the observation.
 * @param forceContent - Paths whose content must be compared even when cached
 *   metadata says nothing changed. Dirty hints may only ever ADD paths here:
 *   a hint can force extra verification, never suppress it, which is what
 *   keeps a lying hint from hiding a real change.
 * @param matchesFile - Optional bounded comparison for manifest-backed regular files;
 *   undefined selects the ordinary working-file reader.
 * @returns What is staged, what is not, and what is untracked.
 */
export function computeStatus(
  store: ObjectStore,
  root: string,
  headTree: ObjectId | null,
  index: readonly IndexEntry[],
  controlDirectory: string,
  rules: IgnoreRules,
  identify: (path: string, content: Buffer) => ObjectId = (_path, content) => hashObject("blob", content),
  read: typeof readWorkingFile = readWorkingFile,
  onVerified?: (path: string, stat: IndexStat) => void,
  forceContent: ReadonlySet<string> = new Set(),
  excluded: ReadonlySet<string> = new Set(),
  matchesFile?: (entry: IndexEntry, observed: IndexStat) => boolean | undefined,
): StatusReport {
  const committed = flattenTree(store, headTree);
  const staged = new Map(index.map((entry) => [entry.path, entry]));

  const stagedChanges: Change[] = [];
  for (const path of new Set([...committed.keys(), ...staged.keys()])) {
    if (isRuntimeIgnored(path, rules) || isProtectedWorktreePath(root, path, true)) continue;
    const before = committed.get(path);
    const after = staged.get(path);
    if (!before && after) stagedChanges.push({ path, kind: "added" });
    else if (before && !after) stagedChanges.push({ path, kind: "deleted" });
    else if (before && after && (before.id !== after.id || before.mode !== after.mode || JSON.stringify(before.conflicts) !== JSON.stringify(after.conflicts))) {
      stagedChanges.push({ path, kind: "modified" });
    }
  }

  const present = new Set(listWorkingTree(root, controlDirectory, rules));
  const unstagedChanges: Change[] = [];
  for (const entry of index) {
    if (excluded.has(entry.path) || isRuntimeIgnored(entry.path, rules) || isProtectedWorktreePath(root, entry.path, true)) continue;
    // A sparse entry's path is intentionally absent from this working tree — it
    // is outside the view — so absence is not a deletion. When the path *does*
    // hold a file, the entry compares like any other, because a file that exists
    // where the tree says nothing should be must never be invisible.
    if (entry.sparse === true && !present.has(entry.path)) continue;
    if (!present.has(entry.path)) {
      unstagedChanges.push({ path: entry.path, kind: "deleted" });
      continue;
    }
    const observed = readWorkingStat(root, entry.path);
    const expectedMode = observed.executable ? "100755" : "100644";
    if (expectedMode === entry.mode && sameIndexStat(entry.stat, observed.stat) && !forceContent.has(entry.path)) continue;
    const matches = observed.symbolicLink ? undefined : matchesFile?.(entry, observed.stat);
    let equal: boolean;
    let stat: IndexStat | undefined;
    let mode = expectedMode;
    if (matches === undefined) {
      const working = read(root, entry.path, undefined, observed.stat);
      equal = identify(entry.path, working.content) === entry.id;
      mode = working.executable ? "100755" : "100644";
      stat = working.stat;
    } else {
      equal = matches;
      if (sameFileIdentity(observed.stat, readWorkingStat(root, entry.path).stat)) stat = observed.stat;
    }
    if (mode !== entry.mode || !equal) {
      unstagedChanges.push({ path: entry.path, kind: "modified" });
    } else if (stat !== undefined && isCacheableStat(stat)) {
      onVerified?.(entry.path, stat);
    }
  }

  const untracked = [...present].filter((path) => !staged.has(path) && !excluded.has(path)).sort(compareByteOrder);
  return {
    staged: stagedChanges.sort((left, right) => compareByteOrder(left.path, right.path)),
    unstaged: unstagedChanges.sort((left, right) => compareByteOrder(left.path, right.path)),
    untracked,
    clean: stagedChanges.length === 0 && unstagedChanges.length === 0 && untracked.length === 0,
  };
}
