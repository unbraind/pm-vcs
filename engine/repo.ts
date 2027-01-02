import { readRegularText } from "./regular-file.ts";
import { objectFiles, type ObjectFile } from "./object-files.ts";
import { inferMoveSource, resolveMoveIntents, type MoveIntent, type MoveCandidate } from "./moves.ts";
import { nativeOutputs, outputBirth, recordNativeOutput } from "./native-outputs.ts";
import type { BigIntStats } from "node:fs";
import { durability } from "./durability.ts";
import { withPublicationLock, publicationRootIds, validatePublicationIds } from "./publication.ts";
import type { AssuranceGateVerdict } from "@unbrained/pm-cli/sdk";
import { TrackerAdmissionRefusal } from "./tracker-admission.ts";
import { attachCheckpoint, createSemanticCheckpoint, type CheckpointRequest } from "./checkpoints.ts";
import { signChange } from "./signatures.ts";
import { inspectClosure, type ClosureReport } from "./closure.ts";
import type { HistoryMergeWarning } from "./item-history-merge.ts";
// The porcelain: init, stage, commit, branch, switch, merge, log, diff.
//
// Everything user-facing goes through this class, and it owns two invariants the
// lower layers cannot enforce on their own.
//
// First, no command mutates the working tree before it knows the operation will
// succeed. A switch that would overwrite an uncommitted edit refuses *before*
// writing anything, because a half-applied switch leaves an agent with a tree
// that matches no commit and no way to describe what it has.
//
// Second, every ref move is recorded in the operation log with its before value,
// so `undo` never has to reconstruct one.

import { closeSync, fstatSync, existsSync, mkdirSync, readSync, openSync, readdirSync, realpathSync, lstatSync, statSync, writeFileSync } from "node:fs";
import { randomBytes, type KeyObject } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  type Commit,
  type FileId,
  decodeManifest,
  decodeTree,
  type FileMode,
  type RecordDocument,
  type Signature,
  compareByteOrder,
  decodeRecord,
  effectiveChangeId,
  encodeRecord,
  identityWithoutChangeLine,
  migratedFileId,
  readCommit,
  writeCommit,
} from "./model.ts";
import { type ObjectId, type PayloadState, ObjectStore, ObjectStoreError, recoverOwnerLock, hashObject, isObjectId, assertRegistryName, readControlJson } from "./objects.ts";

import { assertCompositionPath, assertSafeFilePath, authorize, configureAuthority, decodeLink, encodeLink, pathsOverlap, readLayers, writePrivateJson, type AuthorityChangeAuthorization, type LocalLayer, type RepositoryLink } from "./composition.ts";
import { UNFINISHED_CONTROL_FILE, eraseFile, validateErasureRequest, assertErasureOptions, type ErasureReceipt, type ErasureOptions } from "./erasure.ts";
import { CDC_STAGING_THRESHOLD, STAGING_CDC_PARAMS, blobFileContentId, cdcFragmentedFileContentId, matchesFragmentedFile, readFragmented, writeCdcFragmentedFile } from "./fragments.ts";


import type { StoredObject } from "./objects.ts";
import {
  type ConflictLabels,
  isAncestor,
  mergeBases,
  reachable,
} from "./merge.ts";
import {
  DEFAULT_CONFIG,
  type RepositoryConfig,
  isRecordPath,
  readConfig,
  writeConfig,
} from "./config.ts";
import { BRANCH_PREFIX, type HeadState, RefStore, TAG_PREFIX, assertRefName } from "./refs.ts";
import { OperationLog, type Operation, type RefTransition } from "./oplog.ts";
import { REMOTE_PREFIX, RemoteStore } from "./remotes.ts";
import {
  type InstanceEntry,
  type ScanCorrection,
  type ScanReport,
  SharedObjectStore,
  VIEW_FILE,
  type ViewSpec,
  parseView,
  assertInstanceName,
  isDirectoryOccupied,
  initializeInstanceRegistry,
  readHints,
  readInstances,
  readView,
  registerInstance,
  unregisterInstance,
  viewIncludes,
  writeHints,
  writeView,
} from "./instances.ts";
import {
  type IndexEntry,
  type StatusReport,
  buildTree,
  computeStatus,
  decodeIndex,
  encodeIndex,
  expandPathSelectors,
  ignoredFolder,
  flattenTree,
  isCanonicalRepoPath,
  isProtectedWorktreePath,
  listWorkingTree,
  lstatIfPresent,
  lstatWorkingPath,
  materializeTree,
  normalizeRepoPath,
  readWorkingFile,
  readWorkingStat,
  sameIndexStat,
  type IndexStat,
  sameFileIdentity,
} from "./worktree.ts";

import { WorktreeMutation, sameUntracked, untrackedRestoreError } from "./worktree-mutation.ts";

/** A selected directory is not an indexable leaf. A directory replacing a selected leaf is a race. */
const STAGING_DESCRIPTOR_OUTCOME = {
  unselected: { missing: "remove", directory: "refuse", captured: "refuse" },
  directory: { missing: "refuse", directory: "remove", captured: "refuse" },
  leaf: { missing: "refuse", directory: "refuse", captured: "stage" },
} as const;

/**
 * Every proper directory prefix of a repository path, longest first.
 *
 * `a/b/c.txt` yields `a/b` then `a`. Used to ask whether an incoming tree holds
 * one of those as a *file*, which would make the path unwritable: the working
 * tree is a filesystem, so a file and a directory cannot share a name.
 *
 * @param path - Slash-delimited repository path.
 * @returns The proper prefixes, longest first.
 */
function prefixesOf(path: string): string[] {
  const parts = path.split("/");
  const prefixes: string[] = [];
  for (let end = parts.length - 1; end > 0; end -= 1) prefixes.push(parts.slice(0, end).join("/"));
  return prefixes;
}

import { splitLines, unifiedDiff } from "./diff.ts";
import { isControlPath, type IgnoreRules, isIgnored, isRuntimeIgnored, readIgnoreRules } from "./ignore.ts";
import { readConflict, carryConflicts, summarizeConflicts, resolvePayload, type ResolutionOptions } from "./conflicts.ts";
import { parseWorkingRecord, renderWorkingRecord } from "./record-format.ts";
import {
  type HeadSnapshot,
  type MergeConflict,
  type RefSnapshot,
  type RewriteContext,
  type RewritePlan,
  RewriteConflictError,
  mergeTrees,
  planCherryPick,
  planDescribe,
  planResolution,
  planRebase,
  planRevert,
  planSplit,
  planSquash,
  planSign,
  planCheckpoint,
} from "./rewrite.ts";

import { CONTROL_DIRECTORY, INSTANCE_LINK_FILE, resolveInstanceLink } from "./instance-link.ts";

/** Name of the control directory inside a repository root, defined below the object store. */
export { CONTROL_DIRECTORY } from "./instance-link.ts";

/** Repository format this build writes and can read. */
export const REPOSITORY_FORMAT = "pmvcs-1";

/** Branch a fresh repository starts on. */
export const DEFAULT_BRANCH = "main";

/** Bound retained staging snapshots while planning all identity refusals before publication. */
const STAGING_BUFFER_LIMIT = 4 * 1024 * 1024;

/**
 * Matches a diff3 conflict-marker line anywhere in a file.
 *
 * `m` makes `^` match the start of every line, so a single test covers a whole
 * blob. The `=======` separator is matched alone on its line (the merge engine
 * emits it with nothing after it), while the labelled markers carry the
 * caller-supplied `ours` / `base` / `theirs` text. A line of seven `=` with
 * trailing content is not a separator, so a markdown underline that happens to
 * be exactly seven equals is the one residual false positive — the same one
 * `git diff --check` has, and the price of matching the markers the engine
 * actually writes.
 */
const CONFLICT_MARKER = /^(?:<{7} |\|{7} |={7}$|>{7} )/m;

/** Merge classification, resulting tip, bases, clean paths, and unresolved conflicts returned to callers. */
export interface MergeReport {
  /**
   * What the merge did: nothing, a fast-forward, a completed merge commit, or a
   * merge that stopped with conflict markers in the working tree. The last is
   * distinct from `merged` because no commit was recorded — HEAD did not move —
   * and the repository instead carries in-progress merge state for `--continue`
   * or `--abort` to act on.
   */
  readonly kind: "up_to_date" | "fast_forward" | "merged" | "conflicted";
  /** Commit HEAD ended up at. */
  readonly head: ObjectId;
  /** Merge bases used. More than one means a virtual base was built. */
  readonly bases: readonly ObjectId[];
  /** Paths that merged without a conflict. */
  readonly merged: readonly string[];
  /** Paths left with conflicts, and what conflicted. */
  readonly conflicts: readonly MergeConflict[];
  /** True when nothing conflicted. */
  readonly clean: boolean;
  /** Item streams left on the legacy union, with a recovery command. */
  readonly history_warnings?: readonly HistoryMergeWarning[];
}

/**
 * Durable record of a merge that stopped with conflict markers in the tree.
 *
 * Written under the control directory so a later, separate command can see that
 * a resolution is owed: `status` reports it, `commit` refuses, and `merge
 * --continue` / `--abort` act on it. The fields are exactly what `--continue`
 * needs to build the merge commit the original merge refused to record — the
 * parent commits, the merge bases, the commit message and author, and which
 * paths conflicted — so completing the merge does not depend on the caller
 * passing any of that again.
 */
export interface MergeState {
  /** HEAD before the merge (the first parent of the would-be merge commit). */
  readonly ours: ObjectId;
  /** The commit being merged in (the second parent). */
  readonly theirs: ObjectId;
  /** The revision argument the caller passed, reused in messages and the oplog. */
  readonly revision: string;
  /** Merge bases the original merge computed, kept so `--continue` reports them. */
  readonly bases: readonly ObjectId[];
  /** Paths that merged cleanly before the conflict stopped the merge. */
  readonly merged: readonly string[];
  /** Paths left with conflicts, and what conflicted. */
  readonly conflicts: readonly MergeConflict[];
  /** Commit message for the would-be merge commit. */
  readonly message: string;
  /** Author signature for the would-be merge commit. */
  readonly author: Signature;
  /** Committer signature for the would-be merge commit. */
  readonly committer: Signature;
  /** Conflict-marker labels the original merge used, for consistent re-rendering. */
  readonly labels?: ConflictLabels;
  /** History fallbacks from the initial merge attempt. */
  readonly history_warnings?: readonly HistoryMergeWarning[];
}

/** One entry of `log` output. */
export interface LogEntry {
  readonly id: ObjectId;
  readonly commit: Commit;
  /** The change this commit records, stable across rewrites of this commit. */
  readonly changeId: ObjectId;
}

/** Message, signatures, emptiness policy, and PM attribution supplied when recording a commit. */
export interface CommitOptions {
  /** Record conflicts as immutable tree data when explicitly requested. */
  readonly recordConflicts?: boolean;
  readonly message: string;
  readonly author: Signature;
  /** Defaults to the author, matching the common case of committing your own work. */
  readonly committer?: Signature;
  /** Allow a commit that changes nothing. Off by default so an empty commit is deliberate. */
  readonly allowEmpty?: boolean;
  /** PM items explicitly associated with the commit. */
  readonly items?: readonly string[];
}

/** A linked instance as `instance list` reports it. */
export interface InstanceListing {
  /** Caller-chosen instance name. */
  readonly name: string;
  /** Absolute instance working-tree root. */
  readonly path: string;
  /** The commit the instance's HEAD resolves to, or null while unborn. */
  readonly head: ObjectId | null;
  /** The branch HEAD is attached to, when it is attached to one. */
  readonly branch: string | null;
  /** The instance's view include patterns; empty means the full view. */
  readonly include: readonly string[];
  /** Present when the instance directory could not be opened, with the reason. */
  readonly broken?: string;
}

/** A linked instance at creation, as `instance link` reports it. */
export interface InstanceSummary {
  /** Caller-chosen instance name. */
  readonly name: string;
  /** Absolute instance working-tree root. */
  readonly path: string;
  /** The branch HEAD is attached to. */
  readonly branch: string;
  /** The commit HEAD resolves to, or null while unborn. */
  readonly head: ObjectId | null;
  /** The instance's view include patterns; empty means the full view. */
  readonly include: readonly string[];
}

/** What one view change did: which paths became visible, which stopped being so. */
export interface ViewChange {
  /** Paths newly inside the view, materialized from the shared store on demand. */
  readonly widened: readonly string[];
  /** Paths that left the view; their working-tree files were removed while their
   * committed content stays staged as sparse index entries. */
  readonly narrowed: readonly string[];
}

/** Attach a rewrite's deduplicated item warnings only when a replay kept the legacy union. */
function rewriteWarnings(warnings: ReadonlyMap<string, HistoryMergeWarning>): { history_warnings?: HistoryMergeWarning[] } {
  return warnings.size ? { history_warnings: [...warnings.values()] } : {};
}

/**
 * One repository: object store, refs, index, working tree and operation log.
 *
 * A repository opened at a primary working tree owns everything: its control
 * directory holds the shared object store, refs, configuration, remotes and its
 * own HEAD, index, operation log and view. A repository opened at a **linked
 * instance** shares the first group with its hub and keeps the second group for
 * itself, which is the entire concurrency contract between instances: immutable
 * objects and compare-and-swap protected refs are shared, while every file that
 * describes one working tree's position or state is private to it.
 */
export class Repository {
  /** Absolute path to the working tree root. */
  readonly root: string;

  /** Absolute path to the control directory. */
  readonly controlDirectory: string;

  /** The hub this working tree is an instance of, or null when it is primary. */
  readonly instanceLink: { readonly hubRoot: string; readonly controlDirectory: string } | null;

  /** Immutable content-addressed storage shared by every repository operation. */
  readonly objects: ObjectStore;

  /** Ref storage with compare-and-swap protection for concurrent branch and tag writers. */
  readonly refs: RefStore;

  /** Append-only command receipts supporting audit and reversible ref movement. */
  readonly operations: OperationLog;

  /**
   * The other repositories this one knows how to exchange history with.
   *
   * Kept out of {@link Repository.config} deliberately: config shapes what the
   * history means and has to match in every clone, whereas the remote list is one
   * clone's local knowledge and differs between agents sharing a project.
   */
  readonly remotes: RemoteStore;

  /**
   * Which paths hold records, and how their fields merge.
   *
   * Read from the repository rather than taken per call, so every merge in one
   * repository resolves a given field the same way. A policy that varied by
   * caller would make the merge result depend on which command ran it.
   */
  readonly config: RepositoryConfig;

  /** Active SDK tracker root used only for non-negatable local runtime fences. */
  private readonly pmRoot: string | undefined;

  /**
   * @param root - Absolute path to the working tree root.
   * @param config - Settings to use. Defaults to whatever the repository stores.
   * @param pmRoot - Active SDK tracker root for this invocation's runtime fences.
   * @throws ObjectStoreError When the directory holds an instance link whose hub
   *   is missing — an instance without its shared store cannot answer anything.
   */
  constructor(root: string, config?: RepositoryConfig, pmRoot?: string) {
    this.root = resolve(root);
    this.controlDirectory = join(this.root, CONTROL_DIRECTORY);
    this.instanceLink = resolveInstanceLink(this.controlDirectory, this.root);
    const shared = this.instanceLink?.controlDirectory ?? this.controlDirectory;
    this.objects = this.instanceLink === null
      ? new ObjectStore(join(shared, "objects"))
      : new SharedObjectStore(join(shared, "objects"));
    this.refs = new RefStore(shared, this.controlDirectory);
    this.operations = new OperationLog(join(this.controlDirectory, "oplog.jsonl"), this.objects);
    this.remotes = new RemoteStore(join(shared, "remotes.json"));
    this.config = config ?? readConfig(join(shared, "config.json"));
    this.pmRoot = pmRoot;
  }

  /**
   * The working tree that owns the shared control directory.
   *
   * Every working tree of one clone reads objects, refs, config, remotes and
   * the instance registry from a single control directory: the hub's. For the
   * primary tree that is its own; for a linked instance it is the hub the link
   * file names. Commands that mutate clone-shared state must resolve it through
   * here rather than touching `controlDirectory`, which is always private.
   *
   * @returns The hub's working-tree root.
   */
  private get hubRoot(): string {
    return this.instanceLink?.hubRoot ?? this.root;
  }

  /**
   * The control directory this clone shares, as opposed to this working tree's
   * own private one.
   *
   * @returns The hub's control directory.
   */
  private get sharedControlDirectory(): string {
    return this.instanceLink?.controlDirectory ?? this.controlDirectory;
  }

  /**
   * Creates a repository, or fails if one is already there.
   *
   * @param root - Absolute path to the working tree root.
   * @param branch - Name of the initial branch.
   * @param config - Settings to store for the repository.
   * @returns The initialised repository.
   * @throws ObjectStoreError When the directory already holds a repository.
   */
  static init(root: string, branch = DEFAULT_BRANCH, config: RepositoryConfig = DEFAULT_CONFIG): Repository {
    const repository = new Repository(root, config);
    const formatPath = join(repository.controlDirectory, "format");
    if (existsSync(formatPath)) {
      throw new ObjectStoreError("already_initialised", `${root} already holds a repository.`);
    }
    mkdirSync(join(repository.controlDirectory, "objects"), { recursive: true });
    mkdirSync(join(repository.controlDirectory, "refs", "heads"), { recursive: true });
    mkdirSync(join(repository.controlDirectory, "refs", "tags"), { recursive: true });
    writeFileSync(formatPath, `${REPOSITORY_FORMAT}\n`); durability.persist(formatPath);
    writeFileSync(join(repository.controlDirectory, "index"), ""); durability.persist(join(repository.controlDirectory, "index"));
    writeConfig(join(repository.controlDirectory, "config.json"), config);
    initializeInstanceRegistry(repository.controlDirectory);
    repository.refs.setHeadToRef(`${BRANCH_PREFIX}${branch}`);
    return repository;
  }

  /**
   * Opens an existing repository.
   *
   * @param root - Absolute path to the working tree root.
   * @param pmRoot - Active SDK tracker root, independent of repository configuration.
   * @returns The opened repository.
   * @throws ObjectStoreError When there is no repository, or its format is one
   *   this build does not understand.
   */
  static open(root: string, pmRoot?: string): Repository {
    const repository = new Repository(root, undefined, pmRoot);
    let format: string;
    try {
      format = readRegularText(join(repository.controlDirectory, "format")).trim();
    } catch {
      throw new ObjectStoreError("not_a_repository", `${root} does not hold a repository. Run init first.`);
    }
    if (format !== REPOSITORY_FORMAT) {
      throw new ObjectStoreError(
        "unsupported_format",
        `Repository format "${format}" is not ${REPOSITORY_FORMAT}, which this build writes.`,
      );
    }
    return repository;
  }

  /** Absolute path to the index file. */
  private get indexPath(): string {
    return join(this.controlDirectory, "index");
  }

  /**
   * Absolute path to the in-progress merge state file.
   *
   * A merge that stops with conflict markers writes this; `--continue` and
   * `--abort` remove it. Its presence is the single durable signal that a
   * resolution is owed, so every command that would move HEAD or rewrite the
   * working tree checks it before doing anything.
   */
  private get mergeStatePath(): string {
    return join(this.controlDirectory, "MERGE_STATE");
  }

  /**
   * Reads in-progress merge state, or null when no merge is underway.
   *
   * A malformed state file is a hard failure rather than a silent "no merge":
   * the file is only ever written by this engine, so a corrupt one means the
   * control directory was damaged mid-merge, and proceeding as if nothing were
   * owed would let a broken merge commit slip into history — the exact defect
   * the state exists to prevent.
   *
   * @returns The recorded merge state, or null.
   * @throws ObjectStoreError When the state file is present but not valid JSON.
   */
  readMergeState(): MergeState | null {
    let raw: string;
    try {
      raw = readRegularText(this.mergeStatePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try {
      return JSON.parse(raw) as MergeState;
    } catch {
      throw new ObjectStoreError(
        "corrupt_merge_state",
        `The in-progress merge state at ${this.mergeStatePath} is not valid JSON. `
        + "Remove it only if you are certain no merge is being resolved, or run `pm vcs merge --abort` after inspecting it.",
      );
    }
  }

  /**
   * Records in-progress merge state atomically.
   *
   * The state is written to a temporary file in the control directory and renamed
   * over the target, so an interrupted write leaves either the previous state or
   * no state at all — never a truncated file. A truncated state is precisely
   * what `readMergeState` rejects as `corrupt_merge_state`, and the only recovery
   * path for that is `merge --abort`, so the write itself must not be able to
   * produce the unrecoverable condition.
   *
   * @param state - The merge state to persist.
   */
  private writeMergeState(state: MergeState): void {
    const temporary = `${this.mergeStatePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(state), { flag: "wx" });
      durability.rename(temporary, this.mergeStatePath);
    } finally {
      durability.remove(temporary, { force: true });
    }
  }

  /** Removes the in-progress merge state, completing or abandoning the merge. */
  private clearMergeState(): void {
    durability.remove(this.mergeStatePath, { force: true });
  }

  /**
   * Refuses any command that would move HEAD or rewrite the working tree while a
   * merge is waiting to be resolved or abandoned.
   *
   * The merge state is the one signal a downstream agent checks, so letting a
   * `commit`, `switch`, `reset` or `undo` run mid-merge would either commit the
   * markers (the original defect) or desync the working tree from the recorded
   * parents. `merge --continue` and `merge --abort` are the only ways past it.
   *
   * @throws ObjectStoreError When a merge is in progress.
   */
  private assertNoMergeInProgress(): void {
    const state = this.readMergeState();
    if (state === null) return;
    throw new ObjectStoreError(
      "merge_in_progress",
      `A merge of ${state.revision} is in progress with unresolved conflicts: ${
        state.conflicts.map((conflict) => conflict.path).join(", ")
      }. Resolve the conflicted paths and run \`pm vcs merge --continue\`, or run \`pm vcs merge --abort\` to abandon the merge.`,
    );
  }

  /**
   * Whether a stored blob carries diff3 conflict markers.
   *
   * Only blob content conflicts render markers; record, mode, identity and
   * delete/modify conflicts keep one side's content and report an advisory
   * conflict, so they do not put unbuildable bytes into a tree. This is the
   * precise distinction between a merge that must stop (markers would be
   * committed) and one that may complete (the conflict is advisory).
   *
   * @param id - Object id to inspect.
   * @returns True when the object is a blob whose text contains a marker line.
   */
  private blobHasConflictMarkers(id: ObjectId): boolean {
    if (this.objects.denial(id) !== undefined) return false;
    const object = this.objects.read(id);
    if (object.type !== "blob") return false;
    return CONFLICT_MARKER.test(object.payload.toString("utf8"));
  }

  /** Reads the exact index bytes and their decoded entries as one snapshot. */
  private readIndexSnapshot(): { readonly contents: string; readonly entries: IndexEntry[] } {
    try {
      const contents = readRegularText(this.indexPath);
      return { contents, entries: decodeIndex(contents) };
    } catch (error) {
      if (error instanceof ObjectStoreError) throw error;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { contents: "", entries: [] };
      throw error;
    }
  }

  /**
   * Reads the index.
   *
   * @returns The staged entries.
   */
  readIndex(): IndexEntry[] {
    return this.readIndexSnapshot().entries;
  }

  /** Refuse legacy or externally supplied control entries before an ordinary or merge commit writes a tree. */
  private committableIndex(): IndexEntry[] {
    const index = this.readIndex();
    const protectedPaths = index.filter((entry) => isProtectedWorktreePath(this.root, entry.path, true));
    if (protectedPaths.length > 0) {
      throw new ObjectStoreError("path_ignored",
        `Protected control or alias paths cannot be committed: ${protectedPaths.map((entry) => entry.path).join(", ")}. Run add to remove them from the index.`);
    }
    return index;
  }


  /** Build the ordinary and merge commit tree from the same validated index snapshot. */
  private indexTree(index: readonly IndexEntry[], publish = true): ObjectId {
    return buildTree(this.objects, new Map(index.map((entry) => [entry.path, {
      id: entry.id,
      mode: entry.mode as FileMode,
      fileId: entry.fileId,
      copiedFrom: entry.copiedFrom,
      conflicts: entry.conflicts,
    }])), publish);
  }

  /** Release the locks of the store and of the index that an interrupted writer left behind, and its unfinished control files. A running writer keeps both. */
  recoverLocks(): void {
    this.objects.recoverWriterLock();
    recoverOwnerLock(`${this.indexPath}.lock`, "index_locked");
    if (this.unfinishedFiles().length === 0) return;
    this.objects.withWriteLock(() => {
      // A planned move is completed: a merge, a remote and a link save their file last, or the rest comes back from
      // HEAD. A view and a bisect session are saved before the rest of their work, so they count as never changed.
      for (const { target } of this.unfinishedFiles()) if (![VIEW_FILE, "BISECT_STATE"].includes(basename(target))) durability.recoverPublication(target);
      // A file without a plan never had its place. Its command can be run again.
      for (const { path } of this.unfinishedFiles()) durability.unlink(path);
    });
  }

  /** The control files of this working tree and of its hub that a writer began, and could not finish because its process is gone. */
  private unfinishedFiles(): { path: string; target: string }[] {
    return [...new Set([this.controlDirectory, this.sharedControlDirectory])].flatMap(control => readdirSync(control).flatMap(name => {
      const match = UNFINISHED_CONTROL_FILE.exec(name);
      // The index of the hub is recovered there, together with its lock.
      if (match === null || match[1] === "index" && control !== this.controlDirectory || !processGone(Number(match[2]))) return [];
      return [{ path: join(control, name), target: join(control, match[1]!) }];
    }));
  }

  /**
   * Replaces the index atomically while holding its shared writer lock.
   *
   * @param entries - Complete next index state.
   * @param expectedContents - Exact bytes the caller planned from, or null for
   *   an unconditional writer that already owns the latest staged state.
   * @returns False only when a compare-and-swap observed a newer index.
   */
  private replaceIndex(entries: readonly IndexEntry[], expectedContents: string | null): boolean {
    return withPublicationLock(this.indexPath, () => {
    if (expectedContents !== null && readRegularText(this.indexPath) !== expectedContents) return false;
    const contents = encodeIndex(entries);
    try { validatePublicationIds(this.indexPath, publicationRootIds(this.indexPath, contents)); }
    catch (error) {
      // Status may refresh stat hints on an older index with unavailable payloads.
      // Preserve that readable state; an explicit staging write still validates.
      if (expectedContents !== null && error instanceof ObjectStoreError && error.code === "publication_unverified") return false;
      throw error;
    }
    const lockPath = `${this.indexPath}.lock`;
    let descriptor: number;
    try {
      descriptor = openSync(lockPath, "wx");
    } catch (error) {
      if (expectedContents !== null && (error as NodeJS.ErrnoException).code === "EEXIST") return false;
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      throw new ObjectStoreError(
        "index_locked",
        `The index is locked by another process (${lockPath}); retry after that pm-vcs command completes. Use vcs recover-lock only for an interrupted writer.`,
      );
    }
    let temporary: string | null = null;
    let lockOwner: BigIntStats | undefined;
    const changed = new ObjectStoreError("index_changed", "The index changed during publication recovery; re-read it and retry.");
    /** The same predicate guards initial derivation and the final namespace mutation. */
    const validate = (): void => { if (expectedContents !== null && readRegularText(this.indexPath) !== expectedContents) throw changed; };
    try {
      writeFileSync(descriptor, String(process.pid));
      lockOwner = fstatSync(descriptor, { bigint: true });
      durability.recoverPublication(this.indexPath); validate();
      temporary = `${this.indexPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      writeFileSync(temporary, contents, { flag: "wx" });
      durability.rename(temporary, this.indexPath, validate);
      temporary = null;
      return true;
    } catch (error) {
      if (error !== changed) throw error;
    } finally {
      if (temporary !== null) durability.remove(temporary, { force: true });
      durability.release(lockPath, descriptor, lockOwner);
    }
    return false;
    });
  }

  /**
   * Replaces the index.
   *
   * @param entries - The staged entries to record.
   */
  writeIndex(entries: readonly IndexEntry[]): void {
    return this.objects.withWriteLock(/** Keep the complete supported mutation inside the shared store transaction. */ () => {
      this.replaceIndex(entries, null);
    });
  }

  /**
   * Stages working-tree paths, or every tracked and untracked path.
   *
   * A path that no longer exists is removed from the index rather than failing,
   * so `add` after a delete stages the deletion — the alternative is a separate
   * remove command whose only job is to say what `add` already knows.
   *
   * @param paths - Paths to stage, or an empty array for everything.
   * @param read - Working-file reader; injectable so the cache bypass remains
   *   directly testable without relying on elapsed-time benchmarks.
   * @param moves - Explicit destination/FileId mappings; validated before any staging writes.
   * @returns The paths whose staged state changed.
   */
  stage(paths: readonly string[], read: typeof readWorkingFile = readWorkingFile, moves: readonly MoveIntent[] = []): string[] {
    return this.stageReport(paths, read, moves).staged;
  }

  /** Stage and report any protected entries still preventing the next commit. */
  stageReport(paths: readonly string[], read: typeof readWorkingFile = readWorkingFile, moves: readonly MoveIntent[] = []): {
    staged: string[]; blocked?: string[]; remedy?: string;
  } {
    return this.objects.withWriteLock(/** Hold layer masking and payload publication in one transaction. */ () => this.stageLocked(paths, read, moves));
  }

  /** Give explicit selectors the same staging refusal and remedy. */
  private ignoredStagePath(path: string, rules: IgnoreRules, directory = false): ObjectStoreError {
    return new ObjectStoreError(
      "path_ignored",
      `"${path}" is ignored, so it cannot be staged. `
      + (isRuntimeIgnored(path, rules, directory)
        ? "PM runtime state cannot be tracked. Stage item records and history instead."
        : "Control state and filesystem aliases cannot be re-included; otherwise adjust .pmvcsignore or stage an allowed path."),
    );
  }

  /** Expand folders into bulk targets while retaining the refusal rules for named files. */
  private stageTargets(paths: readonly string[], index: ReadonlyMap<string, IndexEntry>, rules: IgnoreRules, moves: readonly MoveIntent[], layers: ReadonlySet<string>, canStage: (path: string) => boolean): { targets: Map<string, boolean>; sanitizeIndex: boolean; scoped: boolean } {
    const targets = new Map<string, boolean>();
    let hasReplacement = false;
    const folders = new Set<string>();
    const indexedPaths = new Set(index.keys());
    const selectedIndex = new Set<string>();
    for (const { candidate, path, stat, children, folder } of expandPathSelectors(this.root, paths.length === 0 ? ["."] : paths, indexedPaths)) {
      if (folder) {
        if (moves.length > 0) throw new ObjectStoreError("invalid_move_intent", "A declared move requires file paths. Stage folders separately without --file-id.");
        if (indexedPaths.has(path)) selectedIndex.add(path);
        for (const child of children ?? []) selectedIndex.add(child);
        folders.add(path);
        continue;
      }
      if (children) hasReplacement = true;
      if (moves.length === 0 && stat === undefined && !index.has(path) && !layers.has(path) && !isIgnored(path, rules) && !isProtectedWorktreePath(this.root, path, true)) {
        throw new ObjectStoreError("path_not_found", `"${candidate}" matches no working file, folder or indexed path. Check the path, or run pm vcs status to list available paths.`);
      }
      targets.set(path, true);
    }
    const wholeTree = folders.has("");
    if (folders.size > 0) {
      for (const path of listWorkingTree(this.root, CONTROL_DIRECTORY, rules, false, undefined, folders)) {
        if (!targets.has(path)) targets.set(path, false);
      }
      for (const path of selectedIndex) if (!targets.has(path)) targets.set(path, false);
      for (const folder of folders) {
        if (ignoredFolder(this.root, folder, rules, () => [...targets.keys()].some(path => path.startsWith(`${folder}/`) && canStage(path)
          && !isIgnored(path, rules) && !isProtectedWorktreePath(this.root, path, true)))) throw this.ignoredStagePath(folder, rules, true);
      }
    }
    return { targets, sanitizeIndex: wholeTree || (folders.size === 0 && !hasReplacement), scoped: !wholeTree && folders.size > 0 };
  }

  /** Stage selected working paths with private layers excluded before any byte is read. */
  private stageLocked(paths: readonly string[], read: typeof readWorkingFile, moves: readonly MoveIntent[]): ReturnType<Repository["stageReport"]> {
    const originalEntries = this.readIndex();
    const index = new Map(originalEntries.map((entry) => [entry.path, entry]));
    const rules = this.ignoreRules();
    const layers = this.layerPaths();
    const outputs = new Map(nativeOutputs(this.controlDirectory).map(output => [output.path, output]));
    const denied = this.objects.denials();
    const view = this.view();
    const deniedIdentity = (entry: IndexEntry | undefined): boolean => entry !== undefined
      && denied.some(denial => denial.tombstone.fileId === (entry.fileId ?? migratedFileId(entry)));
    /** Visibility, overlay ownership, and terminal identities apply to every staging deletion. */
    const canStage = (path: string, entry = index.get(path)): boolean => entry?.sparse !== true
      && (view === null || viewIncludes(view, path)) && !layers.has(path) && !deniedIdentity(entry);
    const { targets, sanitizeIndex, scoped } = this.stageTargets(paths, index, rules, moves, layers, canStage);
    const changed: string[] = [];
    const blocked: string[] = [];
    // Control and alias entries block commits even outside the sparse view.
    // Legacy runtime entries still follow the ordinary visibility and ownership rules.
    for (const [path, entry] of index) {
      const protectedPath = isProtectedWorktreePath(this.root, path, true);
      if (protectedPath && scoped && !targets.has(path)) {
        blocked.push(path);
      } else if (protectedPath || (sanitizeIndex && canStage(path, entry) && isRuntimeIgnored(path, rules))) {
        index.delete(path);
        changed.push(path);
      }
    }
    const descendants = new Map<string, IndexEntry[]>();
    for (const entry of index.values()) {
      for (const prefix of prefixesOf(entry.path)) {
        if (!targets.has(prefix)) continue;
        const children = descendants.get(prefix);
        if (children === undefined) descendants.set(prefix, [entry]);
        else children.push(entry);
      }
    }
    const replacements = new Set<string>();
    const maskedDescendants = new Set<string>();
    for (const [path, children] of descendants) {
      if (isIgnored(path, rules) || isProtectedWorktreePath(this.root, path, true)) continue;
      const stat = lstatWorkingPath(this.root, path);
      if (stat === undefined || stat.isDirectory()) continue;
      // An excluded replacement leaf must not make its descendants look deleted.
      if (!targets.get(path) && !canStage(path)) {
        for (const entry of children) maskedDescendants.add(entry.path);
        continue;
      }
      const blocked = children.find(entry => !canStage(entry.path, entry));
      if (blocked !== undefined) {
        throw new ObjectStoreError("replacement_blocked", `Cannot stage "${path}" over "${blocked.path}", which is outside the view, owned by a private layer, or has a denied identity. Select a different destination, or widen the view or remove the layer where applicable.`);
      }
      replacements.add(path);
    }
    /** Both explicit and inferred identities must belong to the caller's visible, stageable scope. */
    const sourceAllowed = (source: IndexEntry): boolean => canStage(source.path, source) && !maskedDescendants.has(source.path)
      && !isIgnored(source.path, rules) && !isProtectedWorktreePath(this.root, source.path, true);
    const declared = resolveMoveIntents(this.root, originalEntries, [...targets.keys()], moves, (source, path) => sourceAllowed(source)
      && canStage(path) && !isIgnored(path, rules) && !isProtectedWorktreePath(this.root, path, true));
    const reserved = new Set([...declared.values()]);
    // Build this optional pool once, only when an identity actually needs inference.
    let inferenceEntries: IndexEntry[] | undefined;
    const inferred = new Map<FileId, MoveCandidate>();
    const publish: Array<() => void> = [];
    const prepare: Array<(file: ObjectFile) => void> = [];
    let snapshot: ObjectFile | undefined;
    let snapshotBytes = 0;
    let bufferedBytes = 0;
    for (const [path, explicit] of targets) {
      if (!explicit) continue;
      if (layers.has(path)) throw new ObjectStoreError("layer_excluded", "Private overlay paths cannot be staged; remove the layer first.");
      if (deniedIdentity(index.get(path))) {
        throw new ObjectStoreError("file_obliterated", "An obliterated FileId cannot be staged again.");
      }
    }
    for (const [path, named] of targets) {
      const allowed = canStage(path);
      if (!named && (!allowed || maskedDescendants.has(path))) continue;
      if (isIgnored(path, rules) || isProtectedWorktreePath(this.root, path, true)) {
        if (!named) continue;
        throw this.ignoredStagePath(path, rules);
      }
      // Store I/O faults must escape staging, never masquerade as working-file deletion.
      const explicit = declared.get(path);
      const previous = explicit ?? index.get(path);
      const isLink = previous !== undefined && this.objects.hasType(previous.id, "link");
      let content: Buffer;
      let executable: boolean;
      let stat: IndexEntry["stat"];
      let planned: IndexStat;
      let chunked = false;
      let regular = false;
      let selected: keyof typeof STAGING_DESCRIPTOR_OUTCOME = "unselected";
      try {
        const observed = readWorkingStat(this.root, path);
        planned = observed.stat;
        selected = observed.directory ? "directory" : "leaf";
        const blockedParent = prefixesOf(path).find(prefix => index.has(prefix)
          && (!targets.has(prefix) || !canStage(prefix) || isIgnored(prefix, rules) || isProtectedWorktreePath(this.root, prefix, true)));
        if (selected === "leaf" && blockedParent !== undefined) {
          throw new ObjectStoreError("replacement_blocked", `Cannot stage "${path}" under indexed file "${blockedParent}". Select the parent in a view that can stage its removal, or select a different destination.`);
        }
        if (selected === "leaf" && descendants.has(path) && !replacements.has(path)) {
          throw new ObjectStoreError("worktree_path_changed", "Working path became a replacement file after staging preflight. Retry add.");
        }
        const existing = index.get(path);
        const observedMode = observed.executable ? "100755" : "100644";
        if (selected === "leaf" && !declared.has(path) && existing?.fileId !== undefined && existing.mode === observedMode && sameIndexStat(existing.stat, observed.stat)) continue;
        regular = selected === "leaf" && !observed.symbolicLink;
        chunked = regular && observed.stat.size >= BigInt(CDC_STAGING_THRESHOLD) && !isRecordPath(path, this.config) && !isLink;
        if (chunked) { content = Buffer.alloc(0); executable = observed.executable; stat = observed.stat; }
        else {
          const captured = read(this.root, path, undefined, planned);
          ({ content, executable, stat } = captured);
          if (captured.symbolicLink !== undefined) regular = !captured.symbolicLink;
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const observed = code === "ENOENT" || code === "ENOTDIR" ? "missing" : code === "EISDIR" ? "directory" : undefined;
        if (declared.has(path) || observed === undefined || STAGING_DESCRIPTOR_OUTCOME[selected][observed] !== "remove") throw error;
        replacements.delete(path);
        // An explicitly named file can be read outside the view when present.
        // Its absence does not stage a deletion of a hidden index entry.
        const existing = index.get(path);
        if (allowed && existing !== undefined && index.delete(path)) changed.push(path);
        continue;
      }
      if (STAGING_DESCRIPTOR_OUTCOME[selected].captured !== "stage") {
        throw new ObjectStoreError("worktree_path_changed", "Working file changed after it was selected.");
      }
      const absolute = join(this.root, ...path.split("/"));
      const retainedId = regular && previous !== undefined && !isLink && !isRecordPath(path, this.config) && (this.objects.hasType(previous.id, "blob")
        ? chunked && blobFileContentId(absolute, planned) === previous.id
        : this.objects.hasType(previous.id, "manifest") && matchesFragmentedFile(this.objects, previous.id, absolute, planned)) ? previous.id : undefined;
      const id = retainedId ?? (chunked ? cdcFragmentedFileContentId(absolute, STAGING_CDC_PARAMS, planned) : this.stagingContentId(path, content, isLink, previous?.id));
      const mode = executable ? "100755" : "100644";
      const existing = index.get(path);
      const identitySource = explicit ?? existing;
      let fileId = identitySource === undefined ? undefined : identitySource.fileId ?? migratedFileId(identitySource);
      let copiedFrom = identitySource?.copiedFrom;
      let conflictSource = identitySource;
      if (explicit !== undefined && explicit.path !== path && index.delete(explicit.path)) changed.push(explicit.path);
      if (fileId === undefined) {
        inferenceEntries ??= originalEntries.filter(entry => !reserved.has(entry) && sourceAllowed(entry));
        const identityStat = stat;
        const identityMatches = identityStat === undefined ? [] : inferenceEntries.filter(entry => entry.path !== path
          && entry.stat?.dev === identityStat.dev && entry.stat.ino === identityStat.ino);
        const contentMatches = inferenceEntries.filter(entry => entry.path !== path && entry.id === id && entry.mode === mode);
        const matches = (identityMatches.length > 0 ? identityMatches : contentMatches).filter(entry =>
          (named && !scoped) || targets.has(entry.path) || prefixesOf(entry.path).some(prefix => replacements.has(prefix))
          || lstatIfPresent(join(this.root, entry.path)) !== undefined);
        const source = inferMoveSource(this.root, path, matches, inferred);
        if (source !== undefined) {
          conflictSource = source;
          const sourceFileId = source.fileId ?? migratedFileId(source);
          if (lstatIfPresent(join(this.root, source.path)) === undefined) {
            fileId = sourceFileId;
            copiedFrom = source.copiedFrom;
            if (index.delete(source.path)) changed.push(source.path);
          } else {
            fileId = randomBytes(16).toString("hex");
            copiedFrom = sourceFileId;
          }
        } else {
          fileId = randomBytes(16).toString("hex");
        }
      }
      // A denied historical projection supplies no bytes to a fresh independent working-file edit.
      if (conflictSource !== undefined && this.objects.denial(conflictSource.id) !== undefined) conflictSource = undefined;
      const sources = conflictSource === undefined ? [] : [conflictSource.id];
      const output = outputs.get(path);
      if (output?.complete === true && outputBirth(lstatSync(absolute, { bigint: true })) === output.birth
        && (chunked ? blobFileContentId(absolute, planned) : hashObject("blob", content)) === output.id) sources.push(...output.objects);
      const buffered = content.length + bufferedBytes <= STAGING_BUFFER_LIMIT ? content : undefined;
      if (buffered !== undefined) bufferedBytes += buffered.length;
      // Release an over-budget snapshot before visiting another working file.
      content = Buffer.alloc(0);
      let payloadOffset: number;
      let payloadLength: number;
      if (buffered === undefined && !chunked && retainedId === undefined) {
        prepare.push(file => {
          const current = read(this.root, path, undefined, planned);
          if (current.executable !== executable || this.stagingContentId(path, current.content, isLink, previous?.id) !== id) {
            throw new ObjectStoreError("source_changed", "Working file changed after staging identity planning; retry add.");
          }
          payloadOffset = snapshotBytes; payloadLength = current.content.length;
          writeFileSync(file.fd, current.content); snapshotBytes += payloadLength;
          stat = current.stat;
        });
      }
      publish.push(() => this.objects.withDerivation(sources, () => {
        if (chunked || retainedId !== undefined) {
          const written = retainedId ?? writeCdcFragmentedFile(this.objects, absolute, STAGING_CDC_PARAMS, fileId, planned).manifestId;
          if (written !== id || !sameFileIdentity(stat!, readWorkingStat(this.root, path).stat)) {
            throw new ObjectStoreError("source_changed", "Working file changed during streaming staging; retry add.");
          }
        } else {
          const payload = buffered ?? this.readStagingSnapshot(snapshot!.fd, payloadOffset, payloadLength);
          if (isLink) this.objects.write("link", encodeLink(decodeLink(payload)), fileId);
          else this.stageContent(path, payload, fileId, undefined, previous?.id);
        }
      }));
      publish.push(() => {
        const conflicts = conflictSource === undefined ? undefined : carryConflicts(this.objects, conflictSource.conflicts, conflictSource.id, id, fileId);
        index.set(path, { path, id, mode, fileId, ...(conflicts === undefined ? {} : { conflicts }), ...(copiedFrom === undefined ? {} : { copiedFrom }),
          ...(stat === undefined ? {} : { stat }) });
      });
      if (!existing || existing.id !== id || existing.mode !== mode || existing.fileId !== fileId) changed.push(path);
    }
    // Unlink the private snapshot before writing bytes: process death then closes its
    // only descriptor. A crash before unlink leaves only an empty, supported owner temporary.
    let temporary: string | undefined;
    try {
      if (prepare.length > 0) {
        temporary = join(this.controlDirectory, `objects.lock.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
        snapshot = objectFiles.open(temporary, "wx+", 0o600);
        if (!durability.discardUnpublished(temporary, snapshot.fd, fstatSync(snapshot.fd, { bigint: true })).released) {
          throw new ObjectStoreError("worktree_path_changed", "Private staging snapshot ownership could not be released before capture.");
        }
        for (const capture of prepare) capture(snapshot);
      }
      for (const write of publish) write();
      // An accepted replacement leaf and its former descendants cannot share a tree.
      if (replacements.size > 0) {
        const prefixes = [...replacements].map(path => `${path}/`);
        for (const path of index.keys()) {
          if (prefixes.some(prefix => path.startsWith(prefix))) { index.delete(path); changed.push(path); }
        }
      }
      this.writeIndex([...index.values()]);
    } finally {
      if (snapshot !== undefined) {
        try { durability.discardUnpublished(temporary!, snapshot.fd, fstatSync(snapshot.fd, { bigint: true })); }
        finally { snapshot.close(); }
      }
    }
    const remaining = blocked.filter(path => index.has(path));
    return {
      staged: changed.sort(compareByteOrder),
      ...(remaining.length === 0 ? {} : { blocked: remaining.sort(compareByteOrder), remedy: "pm vcs add" }),
    };
  }

  /** Read one complete private snapshot at its explicit offset without moving the shared descriptor cursor. */
  private readStagingSnapshot(fd: number, position: number, length: number): Buffer {
    const bytes = Buffer.alloc(length); let offset = 0;
    while (offset < length) {
      const count = readSync(fd, bytes, offset, length - offset, position + offset);
      if (count === 0) throw new ObjectStoreError("source_changed", "Private staging snapshot was truncated; retry add.");
      offset += count;
    }
    return bytes;
  }

  /** Hash the exact canonical bytes used by both identity planning and deferred staging reads. */
  private stagingContentId(path: string, content: Buffer, isLink: boolean, indexed?: ObjectId): ObjectId {
    if (isLink) return hashObject("link", encodeLink(decodeLink(content)));
    if (isRecordPath(path, this.config)) return hashObject("record", encodeRecord(this.workingRecord(path, content, indexed)));
    return hashObject("blob", content);
  }

  /**
   * Stores one path's working-tree bytes as the object kind its path implies.
   *
   * A configured record path is parsed and re-encoded canonically, which is what
   * makes the per-field merge possible at all: two agents whose editors disagree
   * about key order or indentation produce one object id, so the file does not
   * register as changed when only its formatting moved.
   *
   * @param path - Canonical repository-relative path.
   * @param content - The file's bytes.
   * @returns The stored object's id.
   * @throws ObjectStoreError When a configured record path does not hold a JSON
   *   object — storing it as a blob instead would silently drop it out of
   *   field-aware merging for the rest of its history.
   */
  private stageContent(path: string, content: Buffer, fileId: string, canonical?: RecordDocument, indexed?: ObjectId): ObjectId {
    if (!isRecordPath(path, this.config)) return this.objects.write("blob", content, fileId);
    return this.objects.write("record", encodeRecord(canonical ?? this.workingRecord(path, content, indexed)), fileId);
  }

  /**
   * The repository's current ignore rules.
   *
   * Read on each use rather than cached: `.pmvcsignore` is itself a tracked file,
   * so switching branches or merging can change it, and a cached copy would
   * quietly apply the previous branch's rules to the new tree.
   *
   * @returns The compiled rules.
   */
  ignoreRules(): IgnoreRules {
    return readIgnoreRules(this.root, this.config.recordPaths, this.pmRoot);
  }

  /**
   * Compares HEAD, the index and the working tree.
   *
   * When an in-progress merge is recorded, the worktree is by construction not
   * clean — a resolution is owed — and the conflicted paths are surfaced on the
   * report so a downstream agent that only reads `status` can see them. That is
   * the signal that survives the merge command's own return value, which is the
   * third defect the merge-state work fixes.
   *
   * @param read - Working-file reader; injectable for race and cache tests.
   * @param refreshCache - Publish verified stat observations; false keeps preflight reads from changing the index.
   * @returns What is staged, what is not, what is untracked, and any in-progress
   *   merge with its conflicted paths.
   */
  status(read: typeof readWorkingFile = readWorkingFile, refreshCache = true): StatusReport {
    const snapshot = this.readIndexSnapshot();
    const indexedPaths = new Map(snapshot.entries.map((entry) => [entry.path, entry.id]));
    const refreshed = new Map<string, IndexEntry["stat"]>();
    // Dirty hints may only force content comparisons, never skip one, so they
    // are passed as the extra-check set: a hinted path is re-read even when its
    // cached stat matches. The report below is what rewrites them, and `scan`
    // is the authority both derive from.
    const layers = this.layers();
    const obliterated = this.obliteratedPaths();
    const excluded = new Set([...layers.flatMap(/** Use one validated layer snapshot for this status operation. */ (layer) => layer.files.map(/** Exclude exact overlay ownership. */ (file) => file.path)), ...snapshot.entries.filter(/** Terminal absence is visible independently of ordinary modifications. */ (entry) => this.objects.denial(entry.id) !== undefined).map(/** Mask absent payloads while preserving their staged structural identity. */ (entry) => entry.path)]);
    const report = computeStatus(
      this.objects,
      this.root,
      this.headTree(),
      snapshot.entries,
      CONTROL_DIRECTORY,
      this.ignoreRules(),
      (path, content) => this.workingIdentifier(path, content, indexedPaths.get(path), true),
      read,
      (path, stat) => refreshed.set(path, stat),
      // Hinted paths are intersected with the index through a set: hints may
      // name paths the index no longer holds (stale after a switch), and a
      // linear scan per hint made the filter quadratic in hints x entries.
      new Set(readHints(this.controlDirectory).filter((path) => indexedPaths.has(path))),
      excluded,
      /** Compare manifest-backed files against their exact historical chunk boundaries. */ (entry, observed) => {
        if (!this.objects.hasType(entry.id, "manifest")) return undefined;
        return matchesFragmentedFile(this.objects, entry.id, join(this.root, ...entry.path.split("/")), observed);
      },
    );
    if (refreshCache && refreshed.size > 0) {
      this.replaceIndex(snapshot.entries.map((entry) => {
        const stat = refreshed.get(entry.path);
        return stat === undefined ? entry : { ...entry, stat };
      }), snapshot.contents);
    }
    const merge = this.readMergeState();
    const conflicts = summarizeConflicts(this.objects, this.headTree());
    const annotated: StatusReport = { ...report,
      ...(conflicts.length > 0 ? { conflicts } : {}),
      ...(layers.length > 0 ? { excludedLayers: layers.map(/** Make private exclusions visible in status. */ (layer) => ({ name: layer.name, paths: layer.files.map(/** Report names without exposing snapshot bytes. */ (file) => file.path) })) } : {}),
      ...(obliterated.length > 0 ? { obliterated } : {}) };
    if (merge === null) return annotated;
    // The merge state is authoritative for `clean`: even if HEAD, index and
    // working tree momentarily agree, the repository is not in a settled state
    // until the merge is completed or aborted.
    return {
      ...annotated,
      clean: false,
      merge: {
        revision: merge.revision,
        theirs: merge.theirs,
        conflicts: merge.conflicts.map((conflict) => conflict.path),
      },
    };
  }

  /** Preserve an indexed record when its exact PM checkout parses into a different order. */
  private workingRecord(path: string, content: Buffer, indexed?: ObjectId, canonical?: RecordDocument): RecordDocument {
    const parsed = canonical ?? parseWorkingRecord(path, content, this.pmRoot ?? join(this.root, ".agents/pm"));
    if (indexed !== undefined && hashObject("record", encodeRecord(parsed)) !== indexed) {
      try {
        const original = this.objects.readIfType(indexed, "record");
        if (original !== undefined) {
          const record = decodeRecord(original.payload);
          if (renderWorkingRecord(path, record).equals(content)) return record;
        }
      } catch { /* Keeping the old field order is optional. Verify reports stored payload damage. */ }
    }
    return parsed;
  }

  /** Compare working bytes with the indexed projection. Recognize links by their exact descriptor hash. */
  private workingIdentifier(path: string, content: Buffer, expected: ObjectId | undefined, indexed = false): ObjectId {
    const link = hashObject("link", content);
    if (link === expected) return link;
    return this.stagingContentId(path, content, false, indexed ? expected : undefined);
  }

  /**
   * Converts one stored object to the bytes its working-tree path promises.
   *
   * @param path - Canonical repository-relative path.
   * @param object - Stored object at that path.
   * @returns Native PM TOON for item records, or the object's raw bytes otherwise.
   */
  private workingContent(path: string, object: StoredObject): Buffer {
    return object.type === "record" ? renderWorkingRecord(path, decodeRecord(object.payload))
      : object.type === "manifest" ? readFragmented(this.objects, hashObject("manifest", object.payload)) : object.payload;
  }

  /**
   * This working tree's sparse view.
   *
   * Read on each use rather than cached, because `vcs view` can change it under
   * a long-lived repository object — the same discipline `ignoreRules` follows.
   *
   * @returns The view, or null when this working tree materializes everything.
   */
  view(): ViewSpec | null {
    return readView(this.controlDirectory);
  }


  /**
   * The index entries a tree implies, marking out-of-view paths sparse.
   *
   * @param tree - The tree to turn into index entries, or null for empty.
   * @returns One index entry per file in the tree, sparse outside the view.
   */
  private indexEntriesForTree(tree: ObjectId | null): IndexEntry[] {
    const view = this.view();
    return [...flattenTree(this.objects, tree)].filter(([path]) => !isProtectedWorktreePath(this.root, path)).map(([path, value]) => ({
      path,
      id: value.id,
      mode: value.mode === "100755" ? "100755" : "100644",
      ...(value.fileId === undefined ? {} : { fileId: value.fileId }),
      ...(value.copiedFrom === undefined ? {} : { copiedFrom: value.copiedFrom }),
      ...(value.conflicts === undefined ? {} : { conflicts: value.conflicts }),
      ...(view !== null && !viewIncludes(view, path) ? { sparse: true } : {}),
    }));
  }

  /**
   * Materializes a tree with record-aware working-tree serialization.
   *
   * The view decides which paths are written and, transitively, which blobs are
   * read: an out-of-view path's content is fetched from the shared store only
   * when the view widens to include it. Every out-of-view path is still carried
   * by the index as a sparse entry holding its committed content, which is what
   * keeps the next commit's tree complete — and identical to the tree a full
   * working tree would commit — whatever this working tree can see.
   *
   * @param tree - Tree to materialize, or null for an empty one.
   */
  materialize(tree: ObjectId | null): void {
    this.objects.withWriteLock(/** Serialize checkout with layer ownership and permanent erasure. */ () => this.materializeLocked(tree));
  }

  /** Write visible underlying paths while leaving all private overlay bytes untouched. */
  private materializeLocked(tree: ObjectId | null): void {
    const view = this.view();
    const overlays = this.layerPaths();
    this.assertLayersAcceptTree(tree, overlays);
    const flat = overlays.size > 0 || this.objects.denials().length > 0 ? flattenTree(this.objects, tree) : new Map();
    const blocked = new Set([...overlays, ...[...flat].filter(/** Obliterated payloads are intentional absence, not checkout failures. */ ([, entry]) => this.objects.denial(entry.id) !== undefined).map(/** Keep every terminal path out of the write set. */ ([path]) => path)]);
    const visible = (path: string): boolean => !blocked.has(path) && (view === null || viewIncludes(view, path));
    // Only non-sparse entries are removable: a path this working tree never
    // materialized is not its content to delete, and an untracked file that
    // happens to sit at a sparse path must survive every switch.
    const removablePaths = new Set(this.readIndex().filter((entry) => entry.sparse !== true && !overlays.has(entry.path)).map((entry) => entry.path));
    const rules = this.ignoreRules();
    const written = materializeTree(
      this.objects,
      this.root,
      tree,
      CONTROL_DIRECTORY,
      rules,
      (path, object) => this.workingContent(path, object),
      removablePaths,
      visible,
    );
    // Out-of-view paths join the index as sparse entries holding their committed
    // content — filtered by the same ignore rules as the write set, so an ignored
    // path never becomes staged content merely by sitting outside the view.
    this.writeIndex(view === null && blocked.size === 0 ? written : [...written, ...this.indexEntriesForTree(tree)
      .filter((entry) => (entry.sparse === true || blocked.has(entry.path)) && !isIgnored(entry.path, rules))]);
    // The tree was just written, so no path can be dirty with respect to it.
    writeHints(this.controlDirectory, []);
  }

  /** Return the clone-stable immutable identity used by pinned repository links. */
  identity(): string { return this.objects.withWriteLock(/** Create a legacy identity once under the store lock. */ () => this.objects.identity()); }

  /** Configure separate local link-read and permanent-erasure credentials. */
  setAuthority(principal: string, readCredential: string, eraseCredential: string, authorization?: AuthorityChangeAuthorization): void {
    return this.objects.withWriteLock(/** Keep the complete supported mutation inside the shared store transaction. */ () => {
      configureAuthority(this.sharedControlDirectory, principal, readCredential, eraseCredential, authorization);
    });
  }

  /** List private snapshots belonging exclusively to this instance. */
  layers(): LocalLayer[] { return readLayers(this.controlDirectory, this.ignoreRules()); }

  /** Collect exact overlay ownership for every staging and materialization boundary. */
  private layerPaths(): Set<string> {
    return new Set(this.layers().flatMap(/** Flatten private layer ownership without reading working bytes. */ (layer) => layer.files.map(/** Extract one path without exposing private payload. */ (file) => file.path)));
  }

  /** Refuse unsafe overlay paths and parent collisions before moving refs, HEAD or the operation log. */
  private assertLayersAcceptTree(tree: ObjectId | null, overlays = this.layerPaths()): void {
    if (overlays.size === 0) return;
    const incoming = [...flattenTree(this.objects, tree).keys()];
    for (const path of overlays) {
      assertSafeFilePath(this.root, path, this.ignoreRules());
      if (incoming.some(/** Exact overlays mask underlying files, while directory collisions refuse. */ (candidate) => candidate !== path && pathsOverlap(candidate, path))) {
        throw new ObjectStoreError("layer_checkout_conflict", "Checkout collides with a private layer directory; remove the layer first.");
      }
    }
  }

  /** Add an instance-private overlay after proving ownership, cleanliness and safe paths. */
  addLayer(name: string, files: ReadonlyMap<string, { content: Buffer; executable: boolean; source?: ObjectId }>): LocalLayer {
    return this.objects.withWriteLock(/** Layer publication cannot race staging or erasure. */ () => {
      this.objects.preflight([], true);
      const layers = this.layers();
      assertRegistryName(name, "bad_layers", "Layer");
      if (files.size === 0 || layers.some(/** Refuse a local name collision. */ (layer) => layer.name === name)) throw new ObjectStoreError("bad_layers", "Layer is empty or its name already exists.");
      const owned = this.layerPaths();
      const index = new Map(this.readIndex().map(/** Resolve current ownership independently of disk contents. */ (entry) => [entry.path, entry]));
      const status = this.status(readWorkingFile, false);
      const dirty = new Set([...status.staged, ...status.unstaged].map(/** Refuse both staged and unstaged changes before overlaying. */ (change) => change.path));
      const layer: LocalLayer = { name, files: [...files].map(/** Store snapshots only in private control metadata. */ ([path, value]) => {
        assertCompositionPath(path, this.ignoreRules());
        assertSafeFilePath(this.root, path, this.ignoreRules());
        if (value.source !== undefined && !isObjectId(value.source)) throw new ObjectStoreError("bad_layers", "Layer source must be a native object identity.");
        if (value.source !== undefined && this.objects.denial(value.source) !== undefined) throw new ObjectStoreError("object_obliterated", "Layer source is permanently denied.");
        this.objects.preflight([{ type: "blob", payload: value.content, id: hashObject("blob", value.content) }], true);
        if (dirty.has(path) || (existsSync(join(this.root, ...path.split("/"))) && !index.has(path))
          || [...owned, ...files.keys()].some(/** Parent collisions and existing private ownership are never implicit. */ (other) => (other !== path || owned.has(path)) && pathsOverlap(other, path))
          || this.objects.denial(index.get(path)?.id ?? "") !== undefined) {
          throw new ObjectStoreError("layer_collision", "Layer would overwrite dirty, untracked, obliterated or privately owned content.");
        }
        return { path, content: value.content.toString("base64"), executable: value.executable, ...(value.source === undefined ? {} : { source: value.source }) };
      }).sort(/** Make local metadata stable for inspection and recovery. */ (a, b) => compareByteOrder(a.path, b.path)) };
      writePrivateJson(join(this.controlDirectory, "layers.json"), [...layers, layer]);
      const mutation = new WorktreeMutation(this.root, CONTROL_DIRECTORY, this.objects);
      try {
        mutation.writeGroup(write => {
          for (const file of layer.files) {
            write(file.path, Buffer.from(file.content, "base64"), file.executable ? 0o755 : 0o644, file.source === undefined ? undefined : { objects: [file.source] });
          }
        });
      } finally {
        mutation.close();
      }
      return layer;
    });
  }

  /** Remove a layer, restoring current underlying index bytes; edited overlays require explicit discard. */
  removeLayer(name: string, discardEdits = false): void {
    this.objects.withWriteLock(/** Restore and remove ownership atomically with respect to other writers. */ () => {
      const layers = this.layers();
      const layer = layers.find(/** Select only this instance's named snapshot. */ (entry) => entry.name === name);
      if (layer === undefined) throw new ObjectStoreError("unknown_layer", "No private layer has that name.");
      const index = new Map(this.readIndex().map(/** Restore the current checkout's underlying state. */ (entry) => [entry.path, entry]));
      const restore = new Map<string, Buffer>();
      for (const file of layer.files) {
        assertSafeFilePath(this.root, file.path, this.ignoreRules());
        if (!discardEdits && !this.layerFileMatches(file)) {
          throw new ObjectStoreError("layer_edited", "Layer has edited or missing bytes; explicitly discard edits to remove it.");
        }
        const entry = index.get(file.path);
        if (entry !== undefined && entry.sparse !== true) restore.set(file.path, this.workingContent(file.path, this.objects.read(entry.id)));
      }
      const mutation = new WorktreeMutation(this.root, CONTROL_DIRECTORY, this.objects);
      try {
        mutation.writeGroup(write => {
          for (const file of layer.files) {
            const content = restore.get(file.path);
            if (content === undefined) mutation.remove(file.path);
            else write(file.path, content, index.get(file.path)!.mode === "100755" ? 0o755 : 0o644, { objects: [index.get(file.path)!.id], fileId: index.get(file.path)!.fileId });
          }
        });
      } finally {
        mutation.close();
      }
      writePrivateJson(join(this.controlDirectory, "layers.json"), layers.filter(/** Retain every other private snapshot. */ (entry) => entry.name !== name));
    });
  }

  /** Verify an overlay's bytes and mode from one stable working-file observation. */
  private layerFileMatches(file: LocalLayer["files"][number]): boolean {
    try {
      const observed = readWorkingFile(this.root, file.path);
      return observed.stat !== undefined && !observed.symbolicLink && observed.executable === file.executable
        && observed.content.equals(Buffer.from(file.content, "base64"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  /** Stage a canonical typed link without copying target payloads or target credentials. */
  stageLink(path: string, link: RepositoryLink): ObjectId {
    return this.objects.withWriteLock(/** Keep descriptor publication and index ownership together. */ () => {
      assertCompositionPath(path, this.ignoreRules());
      assertSafeFilePath(this.root, path, this.ignoreRules());
      if (this.layerPaths().has(path)) throw new ObjectStoreError("layer_excluded", "A private overlay cannot hold a staged descriptor.");
      const payload = encodeLink(link);
      for (const mapping of link.mappings) assertCompositionPath(mapping.destination, this.ignoreRules());
      const index = this.readIndex();
      const previous = index.find(/** Preserve stable descriptor identity across a deliberate pin update. */ (entry) => entry.path === path);
      if (existsSync(join(this.root, path)) && previous === undefined) throw new ObjectStoreError("link_collision", "Descriptor path already holds untracked content.");
      if (previous !== undefined && this.status(readWorkingFile, false).unstaged.some(/** Preserve edits to an existing descriptor. */ (entry) => entry.path === path)) throw new ObjectStoreError("link_collision", "Descriptor has unstaged edits.");
      const fileId = previous?.fileId ?? randomBytes(16).toString("hex");
      const id = this.objects.write("link", payload, fileId, previous === undefined ? [] : [previous.id]);
      const mutation = new WorktreeMutation(this.root, CONTROL_DIRECTORY, this.objects);
      try {
        mutation.write(path, payload, 0o644, { objects: [id], fileId });
      } finally {
        mutation.close();
      }
      this.writeIndex([...index.filter(/** Replace exactly one descriptor binding. */ (entry) => entry.path !== path),
        { path, id, mode: "100644", fileId }]);
      return id;
    });
  }

  /** List typed links in the complete staged tree, independent of local target bindings. */
  links(): { path: string; id: ObjectId; link: RepositoryLink }[] {
    return this.readIndex().flatMap(/** A terminal erased descriptor is no longer resolvable. */ (entry) => {
      if (this.objects.denial(entry.id) !== undefined) return [];
      const object = this.objects.readIfType(entry.id, "link");
      return object === undefined ? [] : [{ path: entry.path, id: entry.id, link: decodeLink(object.payload) }];
    });
  }

  /** Explicitly resolve a pinned target under its own read authority into a private layer. */
  resolveLink(path: string, target: Repository, credential: string, layerName: string): LocalLayer {
    return this.objects.withWriteLock(/** Link publication cannot retain local cached bytes across erasure. */ () => target.objects.withWriteLock(/** Keep pinned target reads inside its independent erasure lease too. */ () => {
        assertCompositionPath(path, this.ignoreRules());
        authorize(target.sharedControlDirectory, "read", credential);
        const descriptor = this.links().find(/** Resolve the named committed descriptor, never a branch. */ (entry) => entry.path === path);
        if (descriptor === undefined) throw new ObjectStoreError("unknown_link", "No typed link exists at that descriptor path.");
        if (target.identity() !== descriptor.link.repository) throw new ObjectStoreError("link_identity_mismatch", "Target repository identity does not match the immutable pin.");
        const tree = flattenTree(target.objects, readCommit(target.objects, descriptor.link.revision).tree);
        const files = new Map<string, { content: Buffer; executable: boolean; source: ObjectId }>();
        for (const mapping of descriptor.link.mappings) {
          assertCompositionPath(mapping.source, target.ignoreRules());
          assertSafeFilePath(target.root, mapping.source, target.ignoreRules());
          const entry = tree.get(mapping.source);
          if (entry === undefined) throw new ObjectStoreError("link_subset_missing", "Pinned revision does not contain a mapped source file.");
          const object = target.objects.read(entry.id);
          if (object.type === "link") throw new ObjectStoreError("nested_link", "Explicit resolution does not recursively follow links.");
          files.set(mapping.destination, { content: target.workingContent(mapping.source, object), executable: entry.mode === "100755", source: entry.id });
        }
        return this.addLayer(layerName, files);
    }));
  }

  /** Report intentional checkout absence with its permanent audit address. */
  obliteratedPaths(): { path: string; tombstone: string }[] {
    return this.readIndex().flatMap(/** Preserve a typed distinction from ordinary sparse or missing files. */ (entry) => {
      const denial = this.objects.denial(entry.id);
      return denial === undefined ? [] : [{ path: entry.path, tombstone: denial.id }];
    });
  }

  /** Read a historical file as one of four explicit payload states. */
  readFileState(revision: string, path: string): PayloadState {
    const entry = flattenTree(this.objects, readCommit(this.objects, this.resolve(revision)).tree).get(path);
    if (entry === undefined) return { kind: "missing", code: "path_not_found" };
    return this.objects.state(entry.id, /** A file's present state includes all fragments rather than only manifest metadata. */ () => {
      const object = this.objects.read(entry.id);
      return object.type === "manifest" ? { type: "blob", payload: readFragmented(this.objects, entry.id) } : object;
    });
  }

  /** Verify the entire ref closure, including fragments and intentional terminal absence. */
  verify(): ClosureReport {
    const targets = [...this.refs.list(BRANCH_PREFIX, true), ...this.refs.list(TAG_PREFIX, true)].map(/** Branches and tags require complete typed commit structure. */ (entry) => entry.target);
    return inspectClosure(this.objects, targets, [], this.objects.denials(), true);
  }

  /** Read the retired cleanup scope without accepting absolute, empty or malformed paths. */
  private retiredInstances(): string[] {
    const path = join(this.sharedControlDirectory, "unlinked-instances.json");
    const retired = readControlJson(path, "bad_instances", "retired instance inventory", []);
    if (!Array.isArray(retired) || retired.some(/** Only canonical relative paths previously emitted by unlink can be inventoried. */ (entry) =>
      typeof entry !== "string" || entry === "" || entry === "." || isAbsolute(entry)
      || entry.includes("\\") || relative(this.hubRoot, resolve(this.hubRoot, entry)).split(sep).join("/") !== entry)) {
      throw new ObjectStoreError("bad_instances", "Retired instance inventory is corrupt.");
    }
    return retired;
  }

  /** Check the physical shared-store binding before opening or touching another instance's index or worktree. */
  private instanceIsBound(path: string): boolean {
    try {
      const link = resolveInstanceLink(join(path, CONTROL_DIRECTORY), path);
      return link !== null && realpathSync(link.controlDirectory) === realpathSync(this.sharedControlDirectory);
    } catch (error) {
      if (error instanceof ObjectStoreError && error.code === "broken_instance_link") return false;
      throw error;
    }
  }

  /** Explicitly relinquish a missing or unbound retired cleanup path under erasure authority, recording the reason locally. */
  pruneRetiredInstance(path: string, credential: string, reason: string, now: Date): void {
    this.objects.withWriteLock(/** Scope reduction is serialized with instance creation and physical erasure. */ () => {
      const principal = authorize(this.sharedControlDirectory, "erase", credential);
      if (!/^[a-z][a-z0-9_-]{0,63}$/.test(reason)) throw new ObjectStoreError("bad_prune_reason", "Pruning requires a bounded reason code.");
      const retired = this.retiredInstances();
      if (!retired.includes(path)) throw new ObjectStoreError("unknown_retired_instance", "No retired instance has that stored relative path.");
      const root = resolve(this.hubRoot, path);
      const missing = lstatSync(root, { throwIfNoEntry: false }) === undefined;
      if (!missing && this.instanceIsBound(root)) throw new ObjectStoreError("instance_still_bound", "The retired instance still reads this hub; its held bytes remain in erasure scope.");
      this.operations.append("prune-retired-instance", `Pruned ${path} (${missing ? "missing" : "unbound"}); principal ${principal}; reason ${reason}. Cleanup at this path is no longer claimed.`, [], now);
      writePrivateJson(join(this.sharedControlDirectory, "unlinked-instances.json"), retired.filter(/** Remove only the explicitly named scope entry after recording its audit. */ (entry) => entry !== path));
    });
  }

  /** Permanently erase all payloads of a FileId, including every shared instance. */
  obliterate(selector: string, credential: string, reason: string, now: Date, options: ErasureOptions = {}): ErasureReceipt {
    assertErasureOptions(options);
    if (options.recoverLock === true) {
      const requested = { purgeUnaccounted: options.purgeUnaccounted };
      return this.objects.withRecoveryValidation(
        () => validateErasureRequest(this, this.erasureScopes(), selector, credential, reason, now, requested),
        () => this.obliterate(selector, credential, reason, now, requested),
      );
    }
    return this.objects.withWriteLock(() => eraseFile(this, this.erasureScopes(), selector, credential, reason, now, options));
  }

  /** Resolve every currently accountable instance scope inside the writer lease or read-only recovery CAS. */
  private erasureScopes(): Repository[] {
      let pmRoot = this.pmRoot;
      if (pmRoot !== undefined && pmRoot !== "") {
        const absolute = resolve(this.root, pmRoot);
        const coordinate = relative(this.root, absolute).split(sep).join("/");
        // Only the caller's known in-tree tracker is rebased into other instances.
        // An external tracker keeps its absolute boundary, never a guessed basename.
        pmRoot = coordinate === "" || (isCanonicalRepoPath(coordinate) && !isAbsolute(coordinate)) ? coordinate || "." : absolute;
      }
      const paths = [this.hubRoot, ...readInstances(this.sharedControlDirectory).map(/** Registered instances share this denial and physical cleanup scope. */ (entry) => resolve(this.hubRoot, entry.path))];
      paths.push(...this.retiredInstances().map(/** Unlink never silently relinquishes held private or working bytes. */ (path) => resolve(this.hubRoot, path)));
      return [...new Set(paths)].map(/** Missing and unbound scope entries require an explicit audited prune before cleanup. */ (path) => {
        if (path !== this.hubRoot && !this.instanceIsBound(path)) throw new ObjectStoreError("unbound_instance", "An inventoried instance is missing or no longer linked to this hub; explicitly prune retired paths before erasure.");
        return Repository.open(path, pmRoot);
      });
  }

  /**
   * HEAD's root tree.
   *
   * @returns The tree id, or null on an unborn branch.
   */
  headTree(): ObjectId | null {
    const head = this.refs.resolveHead();
    return head === null ? null : readCommit(this.objects, head).tree;
  }

  /**
   * Links a new working tree to this repository's shared object store.
   *
   * The instance gets its own control directory holding only private state —
   * HEAD, index, operation log, view and dirty hints — plus the link file that
   * names the hub. Objects, refs, configuration, remotes and the instance
   * registry stay exactly where they are, in the hub's control directory, so
   * two working trees share every immutable byte while neither can write the
   * other's mutable state: there is no file both would touch.
   *
   * The branch defaults to a new one named after the instance, created where
   * the hub's HEAD is, so a fresh instance never starts by advancing a branch
   * another working tree is sitting on. Naming an existing branch points the
   * instance at it instead; compare-and-swap keeps two trees on one branch
   * honest.
   *
   * @param name - Caller-chosen instance name, unique within the hub.
   * @param path - Absolute path for the instance's working tree root.
   * @param options - Branch to sit on (created at the hub HEAD when absent)
   *   and include patterns for a sparse view; omitted patterns mean the full
   *   view.
   * @returns What was created.
   * @throws ObjectStoreError When the name is taken, the path is occupied or
   *   nested with the hub, the hub HEAD is unborn while a branch must be
   *   created, or a view pattern is invalid.
   */
  linkInstance(
    name: string,
    path: string,
    options?: { readonly branch?: string; readonly include?: readonly string[] },
  ): InstanceSummary {
    return this.objects.withWriteLock(/** Keep the complete supported mutation inside the shared store transaction. */ () => {
      assertInstanceName(name);
      const branch = options?.branch ?? name;
      assertRefName(branch);
      const branchRef = `${BRANCH_PREFIX}${branch}`;
      const include = options?.include ?? [];
      // Validated through the same rule the view file uses, so a pattern that can
      // never match a canonical path is refused at creation, not discovered later.
      parseView({ include: [...include] });
      const instanceRoot = resolve(path);
      // Nesting an instance inside the hub's tree (or the hub inside the
      // instance's) would put one working tree inside another: every status scan
      // would descend into the other's control directory, and moving the outer
      // tree would move the inner one's link target. Refused outright.
      // `relative` answers nesting in one call: an empty result is the same
      // directory, a `..`-prefixed or absolute result escapes it, and anything
      // else lands inside it. Inside, in either direction, is refused: each
      // working tree's scans would descend into the other's.
      const relativeInstance = relative(this.hubRoot, instanceRoot);
      if (relativeInstance === "") {
        throw new ObjectStoreError(
          "instance_nested",
          `The instance path ${instanceRoot} is the hub's own working tree.`,
        );
      }
      if (relativeInstance !== "" && !relativeInstance.startsWith("..") && !isAbsolute(relativeInstance)) {
        throw new ObjectStoreError(
          "instance_nested",
          `The instance path ${instanceRoot} sits inside the hub's working tree ${this.hubRoot}. Link it outside, so the two working trees do not scan each other.`,
        );
      }
      const relativeHub = relative(instanceRoot, this.hubRoot);
      if (relativeHub !== "" && !relativeHub.startsWith("..") && !isAbsolute(relativeHub)) {
        throw new ObjectStoreError(
          "instance_nested",
          `The hub's working tree ${this.hubRoot} sits inside the instance path ${instanceRoot}. Link it outside, so the two working trees do not scan each other.`,
        );
      }
      // The registry is the record of what already is an instance, so its word
      // comes before the directory's: a registered path refuses as a duplicate
      // even once its directory has files, while an unregistered occupied
      // directory refuses as occupied. `registerInstance` re-checks under the
      // registry lock, so a concurrent link cannot slip past this pre-check.
      const registered = readInstances(this.sharedControlDirectory);
      if (registered.some((existing) => existing.name === name)) {
        throw new ObjectStoreError(
          "instance_exists",
          `An instance named ${name} is already registered. Unlink it first or choose another name.`,
        );
      }
      if (registered.some((existing) => resolve(this.hubRoot, ...existing.path.split("/")) === instanceRoot)) {
        throw new ObjectStoreError(
          "instance_exists",
          `An instance is already registered at ${instanceRoot}. Unlink it first or choose another path.`,
        );
      }
      if (isDirectoryOccupied(instanceRoot)) {
        throw new ObjectStoreError(
          "instance_path_occupied",
          `The directory ${instanceRoot} is not empty. Link an instance into an empty or absent directory, never over existing files.`,
        );
      }
      let head = this.refs.read(branchRef);
      let createdBranch = false;
      if (head === null) {
        const target = this.refs.resolveHead();
        if (target === null) {
          throw new ObjectStoreError(
            "unborn_head",
            `The hub's HEAD has no commit yet, so the new branch ${branch} for instance ${name} would be born empty. Commit once first, or pass an existing branch.`,
          );
        }
        this.refs.compareAndSwap(branchRef, null, target);
        createdBranch = true;
        // The swap just installed `target`, so it is the tip without a re-read.
        head = target;
      }
      // Everything from here to the registration is one creation that either
      // completes or leaves no trace. A failure part-way — most commonly a
      // missing fragment while materializing the view — would otherwise strand
      // a shared branch and a half-built directory with no instance registered,
      // which is exactly the state nothing else knows how to name or clean up.
      // Register recovery scope before copying payloads. A crash leaves a
      // discoverable instance, and incomplete state makes erasure refuse.
      // Ordinary failure removes its entry after cleaning its working bytes.
      const instanceControl = join(instanceRoot, CONTROL_DIRECTORY);
      const createdRoot = !existsSync(instanceRoot);
      let registeredHere = false;
      try {
        mkdirSync(instanceControl, { recursive: true });
        writeFileSync(join(instanceControl, "format"), `${REPOSITORY_FORMAT}\n`); durability.persist(join(instanceControl, "format"));
        writeFileSync(join(instanceControl, INSTANCE_LINK_FILE), `${JSON.stringify({ hub: relativeHub.split(sep).join("/") }, null, 2)}\n`); durability.persist(join(instanceControl, INSTANCE_LINK_FILE));
        if (include.length > 0) writeView(instanceControl, { include });
        const instance = new Repository(instanceRoot);
        instance.refs.setHeadToRef(branchRef);
        registerInstance(this.sharedControlDirectory, { name, path: relative(this.hubRoot, instanceRoot).split(sep).join("/") });
        registeredHere = true;
        instance.materialize(readCommit(this.objects, head).tree);
      } catch (error) {
        // Undo only what this call did. The shared-store lease excludes
        // cooperative branch writers throughout creation and cleanup; the
        // compare-and-swap also guards against a writer bypassing that lease.
        // Cleanup is best-effort: its first fault stops rollback, and the
        // original creation error must still reach the caller unchanged.
        try {
          // When this call created the root, the root goes. When the caller
          // supplied it, only its CONTENTS go — the pre-flight refused a
          // non-empty directory, so everything inside it now is something this
          // call wrote, including any files materialized before the failure.
          // Removing just the control directory would leave the caller with a
          // half-materialized tree in a directory they handed over empty.
          if (createdRoot) {
            durability.remove(instanceRoot, { recursive: true, force: true });
          } else {
            for (const entry of readdirSync(instanceRoot)) {
              durability.remove(join(instanceRoot, entry), { recursive: true, force: true });
            }
          }
          if (registeredHere) unregisterInstance(this.sharedControlDirectory, name);
          if (createdBranch) this.refs.compareAndSwap(branchRef, head, null);
        } catch {
          // A regular file passed as the destination makes mkdir fail during
          // creation and readdir fail during cleanup, without any concurrency.
          // Keep the original mkdir error, including its syscall and path.
        }
        throw error;
      }
      return { name, path: instanceRoot, branch, head, include };
    });
  }

  /**
   * Lists every instance linked to this repository's shared store.
   *
   * A listing is a report, not an assertion: an instance whose directory has
   * been moved or deleted is listed with the reason it could not be opened
   * rather than dropping it from view — an invisible instance is exactly the
   * failure mode a listing exists to prevent.
   *
   * @returns One entry per registered instance, in registry order.
   */
  listInstances(): InstanceListing[] {
    return readInstances(this.sharedControlDirectory).map((entry) => {
      const path = resolve(this.hubRoot, ...entry.path.split("/"));
      const base = { name: entry.name, path };
      try {
        const instance = Repository.open(path);
        const head = instance.refs.readHead();
        const resolved = instance.refs.resolveHead();
        return {
          ...base,
          head: resolved,
          branch: head.kind === "branch" ? head.ref.slice(BRANCH_PREFIX.length) : null,
          include: instance.view()?.include ?? [],
        };
      } catch (error) {
        return { ...base, head: null, branch: null, include: [], broken: (error as Error).message };
      }
    });
  }

  /**
   * Removes an instance from the registry.
   *
   * The instance's directory is left exactly as it is: its private state may
   * hold uncommitted edits, and deleting another working tree's uncommitted
   * work is the one damage this engine refuses to do silently. An unlinked
   * directory still opens — its link file still names the hub — it is simply no
   * longer listed.
   *
   * @param name - The instance to unlink.
   * @throws ObjectStoreError When no instance is registered under that name.
   */
  unlinkInstance(name: string): void {
    return this.objects.withWriteLock(/** Keep the complete supported mutation inside the shared store transaction. */ () => {
      const entry = readInstances(this.sharedControlDirectory).find(/** Retain a bound working tree's cleanup scope after registry unlink. */ (candidate) => candidate.name === name);
      if (entry !== undefined) {
        const retired = this.retiredInstances();
        writePrivateJson(join(this.sharedControlDirectory, "unlinked-instances.json"), [...new Set([...retired, entry.path])]);
      }
      unregisterInstance(this.sharedControlDirectory, name);
    });
  }

  /** Whether a killed widening left this file: a complete one, or one that it did not finish. A larger file is never read. */
  private leftByWidening(mutation: WorktreeMutation, entry: IndexEntry, content: Buffer, stat: NonNullable<ReturnType<typeof lstatWorkingPath>>): boolean {
    if (!stat.isFile() || Number(stat.size) > content.length) return false;
    const working = readWorkingFile(this.root, entry.path);
    return sameUntracked(working.content, working.executable, content, entry.mode === "100755")
      || mutation.unfinished(entry.path, lstatSync(join(this.root, entry.path), { bigint: true }), working.content, content);
  }

  /**
   * Sets this working tree's sparse view, materializing and un-materializing
   * what the change implies.
   *
   * Widening writes each newly visible path's committed content from the shared
   * store — the lazy fetch: a path's blob is read only when the view includes
   * it. Narrowing removes the working-tree files and keeps their staged content
   * as sparse index entries, so the next commit still records the complete
   * tree. An untracked file sitting where widened content would land is refused
   * before anything is written; overwriting bytes no object holds is the same
   * damage a switch refuses.
   *
   * @param include - Include patterns; an empty list or null disables the view.
   * @returns Which paths became visible and which stopped being so.
   * @throws ObjectStoreError When a pattern is invalid, a widened path holds an
   *   untracked file, or a merge is in progress (its conflicted paths must stay
   *   visible to be resolvable). Concurrent filesystem replacement raises
   *   worktree_path_changed before the replacement view and index are recorded.
   */
  setView(include: readonly string[] | null): ViewChange {
    return this.objects.withWriteLock(/** Keep the complete supported mutation inside the shared store transaction. */ () => {
      if (this.layers().length > 0) throw new ObjectStoreError("layer_view_conflict", "Remove private layers before changing the sparse view.");
      this.assertNoMergeInProgress();
      const view = include === null || include.length === 0 ? null : parseView({ include: [...include] });
      const entryVisible = (path: string): boolean => view === null || viewIncludes(view, path);
      const entries = this.readIndex().filter((entry) => !isControlPath(entry.path));
      const index = entries.filter((entry) => !isProtectedWorktreePath(this.root, entry.path));
      // A view never writes through a symbolic link. Such an entry keeps its place in the index, and a view that
      // would have to add or remove its file is refused.
      const linked = entries.filter((entry) => !index.includes(entry));
      for (const { path, sparse } of linked) {
        if (sparse === true && entryVisible(path)) throw new ObjectStoreError("view_would_overwrite_untracked",
          `Widening the view would overwrite ${path}, which is a symbolic link or lies behind one. Move it aside, or widen around it.`);
        if (sparse !== true && !entryVisible(path)) throw new ObjectStoreError("narrow_path_is_link",
          `Narrowing the view would remove ${path}, which is a symbolic link or lies behind one. Move it aside, or keep it in the view.`);
      }
      const widened: string[] = [];
      const narrowed: string[] = [];
      const next: IndexEntry[] = [...linked];
      const materialized = new Map<string, Buffer>();
      for (const entry of index) {
        const wasVisible = entry.sparse !== true;
        const nowVisible = entryVisible(entry.path);
        if (wasVisible && !nowVisible) {
          const absolute = join(this.root, ...entry.path.split("/"));
          if (existsSync(absolute) && statSync(absolute).isDirectory()) {
            throw new ObjectStoreError(
              "narrow_path_is_directory",
              `Narrowing the view would remove ${entry.path}, which holds a directory rather than this view's file. Move it aside or widen the view around it.`,
            );
          }
          continue;
        }
        if (!wasVisible && nowVisible) materialized.set(entry.path, this.workingContent(entry.path, this.objects.read(entry.id)));
      }
      const mutation = new WorktreeMutation(this.root, CONTROL_DIRECTORY, this.objects);
      try {
        // Refused before any write: a file no object holds at a widened path would
        // be overwritten by the materialization below, and untracked content is the
        // one thing this engine never destroys silently. Ignored files count too.
        for (const entry of index) {
          const content = materialized.get(entry.path);
          const stat = content && lstatWorkingPath(this.root, entry.path);
          if (content === undefined || stat === undefined || this.leftByWidening(mutation, entry, content, stat)) continue;
          throw new ObjectStoreError(
            "view_would_overwrite_untracked",
            `Widening the view would overwrite ${entry.path}, which holds an untracked file. Move it aside, stage it, or widen around it.`,
          );
        }
        mutation.writeGroup(write => {
          for (const entry of index) {
            const wasVisible = entry.sparse !== true;
            const nowVisible = entryVisible(entry.path);
            if (wasVisible && !nowVisible) {
              narrowed.push(entry.path);
              mutation.remove(entry.path);
              // The filesystem stat stops describing anything once the file is gone;
              // dropping it here keeps the sparse entry pure tree content.
              const { stat: _stat, ...rest } = entry;
              next.push({ ...rest, sparse: true });
              continue;
            }
            if (!wasVisible && nowVisible) {
              widened.push(entry.path);
              write(entry.path, materialized.get(entry.path) as Buffer, entry.mode === "100755" ? 0o755 : 0o644, { objects: [entry.id], fileId: entry.fileId }, true);
              // Materialized afresh from the object, so the staged identity carries
              // over but the sparse flag goes and no cached stat exists yet.
              const { sparse: _sparse, stat: _stat, ...rest } = entry;
              next.push(rest);
              continue;
            }
            next.push(entry);
          }
        });
        // Pruning can also refuse a concurrent ancestor replacement. Complete
        // every working-tree mutation before publishing the view or sparse index.
        mutation.prune();
        if (view === null) {
          const viewPath = join(this.controlDirectory, VIEW_FILE);
          if (existsSync(viewPath)) durability.unlink(viewPath);
        } else {
          writeView(this.controlDirectory, view);
        }
        this.writeIndex(next);
        return { widened: widened.sort(compareByteOrder), narrowed: narrowed.sort(compareByteOrder) };
      } finally {
        mutation.close();
      }
    });
  }

  /**
   * Reconciles dirty hints against the real filesystem, rewriting them from
   * what it finds.
   *
   * The scan is the authority: every tracked path's content is compared, no
   * matter what the hints or the cached stat say, and the hints are replaced
   * by the result. A hint that lied — claimed dirty for a clean path, or
   * missed a dirty one — comes back as a correction rather than being trusted,
   * which is what keeps hints an accelerator instead of a second source of
   * truth.
   *
   * Manifest-backed regular files are compared in bounded chunks against their
   * recorded layout; neither dirty hints nor the stat cache can skip this read.
   *
   * @param read - Working-file reader for non-manifest entries; injectable for tests.
   * @returns How many entries were checked, what is genuinely dirty, and every
   *   hint the filesystem disagreed with.
   */
  scan(read: typeof readWorkingFile = readWorkingFile): ScanReport {
    const index = this.readIndex().filter((entry) => !isProtectedWorktreePath(this.root, entry.path, true));
    const hints = readHints(this.controlDirectory);
    const dirty = new Set<string>();
    let checked = 0;
    const overlays = this.layerPaths();
    for (const entry of index) {
      if (overlays.has(entry.path) || this.objects.denial(entry.id) !== undefined) continue;
      const absolute = join(this.root, ...entry.path.split("/"));
      if (!existsSync(absolute)) {
        if (entry.sparse !== true) dirty.add(entry.path);
        continue;
      }
      checked += 1;
      if (this.objects.hasType(entry.id, "manifest")) {
        const observed = readWorkingStat(this.root, entry.path);
        if (observed.symbolicLink || (observed.executable ? "100755" : "100644") !== entry.mode
          || !matchesFragmentedFile(this.objects, entry.id, absolute, observed.stat)) dirty.add(entry.path);
        continue;
      }
      const { content, executable } = read(this.root, entry.path);
      const mode = executable ? "100755" : "100644";
      const id = this.workingIdentifier(entry.path, content, entry.id, true);
      if (mode !== entry.mode || id !== entry.id) dirty.add(entry.path);
    }
    const corrections: ScanCorrection[] = [];
    const paths = new Set<string>([...hints, ...dirty]);
    for (const path of [...paths].sort(compareByteOrder)) {
      const hinted = hints.includes(path);
      const actual = dirty.has(path);
      if (hinted !== actual) corrections.push({ path, hinted, actual });
    }
    writeHints(this.controlDirectory, [...dirty]);
    return { checked, dirty: [...dirty].sort(compareByteOrder), corrections };
  }

  /**
   * Commits the index.
   *
   * Refuses while an in-progress merge is recorded: the merge's conflicted paths
   * must be resolved and completed with `merge --continue` (or abandoned with
   * `--abort`), not committed as an ordinary single-parent commit. Letting a
   * plain `commit` through would either record the markers as a normal commit or
   * discard the second parent, in both cases losing the signal that the merge
   * never finished.
   *
   * @param options - Message, author, and whether an empty commit is allowed.
   * @param now - Timestamp for the operation log entry.
   * @returns The new commit's id.
   * @throws ObjectStoreError When a merge is in progress, or nothing is staged
   *   or the initial index is empty, and `allowEmpty` is not set.
   */
  commit(options: CommitOptions, now: Date): ObjectId {
    return this.objects.withWriteLock(/** Keep the complete supported mutation inside the shared store transaction. */ () => {
      this.assertNoMergeInProgress();
      const index = this.committableIndex();
      const head = this.refs.readHead();
      const parent = head.target;
      const prepared = this.validateCommitIndex(index, options, parent);
      this.indexTree(index);
      const id = writeCommit(this.objects, { ...prepared, changeId: identityWithoutChangeLine(prepared) });
      this.advanceHead(head, parent, id, "commit", `Committed ${id.slice(0, 12)}: ${splitLines(options.message)[0] ?? ""}`, now);
      return id;
    });
  }

  /** Validate the candidate using ordinary commit semantics before replacing staged state. */
  private validateCommitIndex(index: readonly IndexEntry[], options: CommitOptions, parent: ObjectId | null): Commit {
    // A sparse entry whose content differs from HEAD describes a change to a
    // path this working tree never materialized, so nothing the caller did could
    // have made it — and committing it would silently attribute an invisible
    // change. The one honest answer is a refusal naming every path, because a
    // commit that changes files the committer cannot see is exactly the silent
    // drop this engine refuses to perform.
    const committedPaths = new Map(flattenTree(this.objects, parent === null ? null : readCommit(this.objects, parent).tree));
    const unseen = index.filter((entry) => entry.sparse === true
      && (committedPaths.get(entry.path)?.id !== entry.id || committedPaths.get(entry.path)?.mode !== entry.mode
        || JSON.stringify(committedPaths.get(entry.path)?.conflicts) !== JSON.stringify(entry.conflicts)))
      .map((entry) => entry.path)
      .sort(compareByteOrder);
    if (unseen.length > 0) {
      throw new ObjectStoreError(
        "out_of_view_change",
        `The staged change includes ${unseen.join(", ")}, which is outside this working tree's view. `
        + "Widen the view with `pm vcs view <patterns>`, review the change, and commit it from a working tree that can see it.",
      );
    }
    const tree = this.indexTree(index, false);
    if (!options.allowEmpty && (parent === null ? index.length === 0 : readCommit(this.objects, parent).tree === tree)) {
      throw new ObjectStoreError(
        "empty_commit",
        "Nothing staged differs from HEAD. Stage a change, or pass allowEmpty to record one anyway.",
      );
    }
    const base = {
      tree, parents: parent === null ? [] : [parent], author: options.author,
      committer: options.committer ?? options.author, message: options.message,
      ...(options.items === undefined ? {} : { items: options.items }),
    };
    // Canonical encoding validates every header and signature before captured staging changes.
    identityWithoutChangeLine(base);
    return base;
  }

  /** Publish verified captured bytes with the latest index inside one native writer lease.
   * Captured pairs bypass the working-file stat cache: a peer may already have changed
   * the live tracker. Validate the entire scope before creating objects or changing the index.
   */
  commitCaptured(options: CommitOptions, files: readonly { readonly path: string; readonly content: Buffer; readonly record?: RecordDocument; readonly itemId?: string; readonly itemRoot?: string; readonly itemFolders?: readonly string[] }[], expectedTip: ObjectId | null, now: Date, expectedHead?: string): ObjectId {
    return this.objects.withWriteLock(/** Read the parent and every modified index entry under the publication lease. */ () => {
      const head = this.refs.readHead();
      if (head.target !== expectedTip || (expectedHead !== undefined && (head.kind === "branch" ? head.ref : "HEAD") !== expectedHead)) throw new TrackerAdmissionRefusal("tracker_tip_changed", "Review the current native branch and tip, then start a new capture with that expectedTip; no revision was published.");
      this.assertNoMergeInProgress();
      const original = new Map(this.committableIndex().map(entry => [entry.path, entry]));
      const index = new Map(original);
      const records = new Map<string, RecordDocument>();
      const rules = this.ignoreRules(); const layers = this.layerPaths();
      const view = this.view();
      const denied = this.objects.denials();
      for (const file of files) {
        if (normalizeRepoPath(this.root, file.path) !== file.path || isIgnored(file.path, rules) || isProtectedWorktreePath(this.root, file.path, true) || layers.has(file.path)
          || (view !== null && !viewIncludes(view, file.path)) || index.get(file.path)?.sparse === true || (index.get(file.path)?.conflicts?.length ?? 0) > 0 || denied.some(row => row.tombstone.fileId === index.get(file.path)?.fileId)) {
          throw new ObjectStoreError("path_ignored", "Captured tracker paths must be visible, permitted, workspace-local files; review ignore rules, private layers and erased identities.");
        }
        const prefix = file.itemRoot ? `${file.itemRoot}/` : "";
        if (file.itemId !== undefined && file.itemFolders?.some(folder => ["toon", "md"].some(extension => {
          const candidate = `${prefix}${folder}/${file.itemId}.${extension}`;
          return candidate !== file.path && index.has(candidate);
        }))) {
          throw new ObjectStoreError("tracker_path_changed", "A selected tracker item is indexed at another path; explicitly stage its removal or move before capture.");
        }
        if (isRecordPath(file.path, this.config)) {
          const record = this.workingRecord(file.path, file.content, index.get(file.path)?.id, file.record);
          encodeRecord(record); records.set(file.path, record);
        }
      }
      for (const file of files) {
        const previous = index.get(file.path);
        const fileId = previous === undefined ? randomBytes(16).toString("hex") : previous.fileId ?? migratedFileId(previous);
        index.set(file.path, { path: file.path, id: isRecordPath(file.path, this.config) ? hashObject("record", encodeRecord(records.get(file.path)!)) : hashObject("blob", file.content), mode: previous?.mode ?? "100644", fileId,
          ...(previous?.copiedFrom === undefined ? {} : { copiedFrom: previous.copiedFrom }) });
      }
      this.validateCommitIndex([...index.values()], options, head.target);
      for (const file of files) {
        const previous = original.get(file.path);
        this.objects.withDerivation(previous === undefined ? [] : [previous.id], () => this.stageContent(file.path, file.content, index.get(file.path)!.fileId!, records.get(file.path)));
      }
      this.writeIndex([...index.values()]);
      return this.commit(options, now);
    });
  }

  /**
   * Moves HEAD forward, updating the branch it names when it names one.
   *
   * @param head - HEAD as it was read before the operation.
   * @param expected - The value HEAD resolved to before the operation.
   * @param next - The commit HEAD should end up at.
   * @param command - Command name for the operation log.
   * @param summary - Human-readable summary for the operation log.
   * @param now - Timestamp for the operation log entry.
   */
  private advanceHead(
    head: HeadState,
    expected: ObjectId | null,
    next: ObjectId,
    command: string,
    summary: string,
    now: Date,
  ): void {
    if (head.kind === "branch") {
      this.refs.transaction([{ name: head.ref, expected, next }], undefined, { expected: `ref: ${head.ref}` });
      this.operations.append(command, summary, [{ ref: head.ref, before: expected, after: next }], now);
      return;
    }
    // Detached HEAD advances HEAD itself. Recorded as a transition on the literal
    // name "HEAD" so undo has something to compare and swap against.
    this.refs.setHeadDetached(next, expected ?? undefined);
    this.operations.append(command, summary, [{ ref: "HEAD", before: expected, after: next }], now);
  }

  /**
   * Resolves a revision name to a commit.
   *
   * Accepts a full object id, a branch or tag name with or without its `refs/`
   * prefix, a remote-tracking shorthand such as `origin/main`, and `HEAD`.
   *
   * The remote-tracking namespace is searched last, so a local branch always
   * wins a shorthand both could answer. That ordering is what makes the
   * shorthand safe to add to an existing repository: a branch literally named
   * `origin/main` keeps resolving to itself, and only a name no local branch or
   * tag claims can reach a tracking ref. A remote's name cannot contain a slash
   * (see {@link assertRemoteName}), so `<remote>/<branch>` never splits two ways.
   *
   * @param revision - The name to resolve.
   * @returns The commit id.
   * @throws ObjectStoreError When nothing by that name exists.
   */
  resolve(revision: string): ObjectId {
    if (revision === "HEAD") {
      const head = this.refs.resolveHead();
      if (head === null) throw new ObjectStoreError("unborn_head", "HEAD has no commit yet.");
      return head;
    }
    if (isObjectId(revision) && this.objects.has(revision)) return revision;
    const candidates = [
      revision,
      `${BRANCH_PREFIX}${revision}`,
      `${TAG_PREFIX}${revision}`,
      `${REMOTE_PREFIX}${revision}`,
    ];
    for (const candidate of candidates) {
      let target: ObjectId | null;
      try {
        target = this.refs.read(candidate);
      } catch {
        continue;
      }
      if (target !== null) return target;
    }
    if (isObjectId(revision)) {
      const history = new Set(this.allReachable());
      const head = this.refs.resolveHead();
      if (head !== null) for (const id of reachable(this.objects, head)) history.add(id);
      const matches = [...history].filter((id) => effectiveChangeId(id, readCommit(this.objects, id)) === revision);
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) throw new ObjectStoreError("ambiguous_change", `Change ${revision} has several reachable versions; select a commit or ref.`);
    }
    throw new ObjectStoreError(
      "unknown_revision",
      `"${revision}" is not a known commit, branch, tag or remote-tracking branch.`,
    );
  }

  /**
   * Creates a branch at a revision.
   *
   * @param name - Branch name, without the `refs/heads/` prefix.
   * @param revision - Where it should point. Defaults to HEAD.
   * @param now - Timestamp for the operation log entry.
   * @returns The commit the branch points at.
   * @throws ObjectStoreError When the branch already exists.
   */
  createBranch(name: string, revision: string, now: Date): ObjectId {
    return this.objects.withWriteLock(/** Keep the complete supported mutation inside the shared store transaction. */ () => {
      const ref = `${BRANCH_PREFIX}${name}`;
      assertRefName(ref);
      const target = this.resolve(revision);
      this.refs.compareAndSwap(ref, null, target);
      this.operations.append("branch", `Created ${name} at ${target.slice(0, 12)}.`, [
        { ref, before: null, after: target },
      ], now);
      return target;
    });
  }

  /**
   * Deletes a branch.
   *
   * @param name - Branch name, without the prefix.
   * @param now - Timestamp for the operation log entry.
   * @throws ObjectStoreError When the branch does not exist or HEAD is on it.
   */
  deleteBranch(name: string, now: Date): void {
    return this.objects.withWriteLock(/** Keep the complete supported mutation inside the shared store transaction. */ () => {
      const ref = `${BRANCH_PREFIX}${name}`;
      const head = this.refs.readHead();
      if (head.kind === "branch" && head.ref === ref) {
        throw new ObjectStoreError("branch_checked_out", `Cannot delete ${name}: HEAD is on it. Switch away first.`);
      }
      const target = this.refs.read(ref);
      if (target === null) throw new ObjectStoreError("unknown_branch", `No branch named ${name}.`);
      this.refs.compareAndSwap(ref, target, null);
      this.operations.append("branch", `Deleted ${name}.`, [{ ref, before: target, after: null }], now);
    });
  }

  /**
   * Switches HEAD to a branch or, detached, to any revision.
   *
   * Refuses before touching the working tree when applying the switch would
   * destroy work no commit holds. That covers two cases, not one: a tracked path
   * with uncommitted changes that differs between the two trees, and an
   * **untracked** file the target tree would write over. `materializeTree` also
   * removes working-tree paths the target tree does not carry, so an untracked file
   * would otherwise be deleted by a switch — content that exists in no object and
   * cannot be recovered by any undo.
   *
   * The switch records HEAD's before and after contents in the operation log, which
   * is what makes it undoable. Recording nothing left `undo` iterating an empty
   * transition list and reporting success without moving HEAD.
   *
   * @param revision - Branch name, or any revision for a detached switch.
   * @param now - Timestamp for the operation log entry.
   * @returns The commit HEAD ended up at.
   * @throws ObjectStoreError When uncommitted or untracked work would be lost.
   */
  switchTo(revision: string, now: Date): ObjectId {
    return this.objects.withWriteLock(/** Keep the complete supported mutation inside the shared store transaction. */ () => {
      this.assertNoMergeInProgress();
      const target = this.resolve(revision);
      const targetTree = readCommit(this.objects, target).tree;
      const current = flattenTree(this.objects, this.headTree());
      const next = flattenTree(this.objects, targetTree);
      const status = this.status(readWorkingFile, false);
      const dirty = new Set([
        ...status.unstaged.map((change) => change.path),
        ...status.staged.map((change) => change.path),
      ]);
      const wouldOverwrite = [...dirty].filter((path) => (
        (current.get(path)?.id ?? null) !== (next.get(path)?.id ?? null)
      )).sort(compareByteOrder);
      if (wouldOverwrite.length > 0) {
        throw new ObjectStoreError(
          "switch_would_overwrite",
          `Switching to ${revision} would overwrite uncommitted changes to ${wouldOverwrite.join(", ")}. `
          + "Commit or discard them first.",
        );
      }
      const untrackedLoss = status.untracked.filter((path) => next.has(path)).sort(compareByteOrder);
      if (untrackedLoss.length > 0) {
        throw new ObjectStoreError(
          "switch_would_overwrite",
          `Switching to ${revision} would overwrite untracked ${untrackedLoss.join(", ")}, which no commit holds. `
          + "Stage and commit them, move them aside, or delete them first.",
        );
      }
      const branchRef = `${BRANCH_PREFIX}${revision}`;
      let exists = false;
      try {
        exists = this.refs.read(branchRef) !== null;
      } catch {
        exists = false;
      }
      this.assertLayersAcceptTree(targetTree);
      const before = this.refs.readHead();
      const beforeTarget = before.kind === "branch" ? before.ref : before.target;
      const rawBefore = this.refs.rawHead();
      if (exists) this.refs.setHeadToRef(branchRef);
      else this.refs.setHeadDetached(target);
      this.materialize(targetTree);
      this.operations.append(
        "switch",
        `Switched from ${beforeTarget} to ${exists ? revision : target.slice(0, 12)}.`,
        [],
        now,
        { before: rawBefore, after: this.refs.rawHead() },
      );
      return target;
    });
  }

  /**
   * Walks first-parent history from a revision.
   *
   * First-parent only, so the output reads as the sequence of changes that
   * landed on this branch rather than as an interleaving of every branch ever
   * merged into it.
   *
   * @param revision - Where to start.
   * @param limit - Maximum entries to return.
   * @returns The commits, newest first.
   */
  log(revision: string, limit = 50): LogEntry[] {
    const entries: LogEntry[] = [];
    let cursor: ObjectId | undefined = this.resolve(revision);
    // Read the partial-clone state once per walk: each read parses partial.json.
    const shallow = new Set(this.objects.partialState()?.shallow ?? []);
    while (cursor !== undefined && entries.length < limit) {
      const commit = readCommit(this.objects, cursor);
      entries.push({ id: cursor, commit, changeId: effectiveChangeId(cursor, commit) });
      cursor = shallow.has(cursor) ? undefined : commit.parents[0];
    }
    return entries;
  }

  /**
   * Reads a tree entry's object as the text a diff should compare.
   *
   * Dispatches on the **stored** kind rather than assuming a blob. A configured
   * record path is staged as a `record` object, so demanding a blob here made
   * `diff` throw `object_type_mismatch` for every repository that configured one —
   * that is, for every repository using the feature the package exists for.
   *
   * A record is rendered one field per line rather than as its canonical
   * single-line bytes, because a per-field merge engine whose diff reports a
   * one-field change as a whole-line replacement tells the reader nothing about
   * what changed. The rendering is for display only and is never hashed.
   *
   * @param id - Object the path is bound to, or null when the path is absent on
   *   that side.
   * @returns The text to diff, empty for an absent path.
   */
  private diffText(id: ObjectId | null): string {
    if (id === null) return "";
    const object = this.objects.read(id);
    if (object.type === "manifest") return readFragmented(this.objects, id).toString("utf8");
    if (object.type !== "record") return object.payload.toString("utf8");
    const document = decodeRecord(object.payload);
    return `${Object.keys(document)
      .sort(compareByteOrder)
      .map((field) => `${JSON.stringify(field)}: ${JSON.stringify(document[field])}`)
      .join("\n")}\n`;
  }

  /**
   * Unified diff between two revisions' trees.
   *
   * @param fromRevision - The left side.
   * @param toRevision - The right side.
   * @returns The unified diff, empty when the trees are identical.
   */
  diff(fromRevision: string, toRevision: string): string {
    const left = flattenTree(this.objects, readCommit(this.objects, this.resolve(fromRevision)).tree);
    const right = flattenTree(this.objects, readCommit(this.objects, this.resolve(toRevision)).tree);
    const output: string[] = [];
    for (const path of [...new Set([...left.keys(), ...right.keys()])].sort(compareByteOrder)) {
      const before = left.get(path);
      const after = right.get(path);
      if (before?.id === after?.id && before?.mode === after?.mode) continue;
      if (before !== undefined && after !== undefined && before.mode !== after.mode) {
        output.push(`old mode ${before.mode}\nnew mode ${after.mode}\n`);
      }
      if (before?.id !== after?.id) {
        output.push(unifiedDiff(
          this.diffText(before?.id ?? null),
          this.diffText(after?.id ?? null),
          before ? `a/${path}` : "/dev/null",
          after ? `b/${path}` : "/dev/null",
        ));
      }
    }
    return output.join("");
  }

  /**
   * Merges another revision into HEAD.
   *
   * Four outcomes. If HEAD already contains the other side, nothing happens. If
   * the other side contains HEAD, HEAD fast-forwards with no merge commit — there
   * is no third version to reconcile, so inventing a merge commit would only add
   * a node that says nothing. If every path merges cleanly (or only with the
   * advisory conflicts that keep one side's content — identity, mode, delete vs.
   * modify), a merge commit records both parents. If any path's merged blob
   * carries diff3 conflict markers, the merge stops: no commit is recorded, the
   * merged tree is written into the working tree and index so the markers are
   * visible, and in-progress merge state is persisted for `merge --continue` and
   * `merge --abort` to act on. Stopping is what keeps an unbuildable revision out
   * of history; the state is what lets a later command see that a resolution is
   * owed.
   *
   * Refuses if a merge is already in progress, before the dirty-worktree check,
   * so the message names the real problem rather than a symptom of it.
   *
   * @param revision - The revision to merge in.
   * @param options - Message and author for the merge commit.
   * @param now - Timestamp for the operation log entry.
   * @param labels - Names written into conflict markers.
   * @returns What the merge did and what conflicted.
   * @throws ObjectStoreError When a merge is already in progress, HEAD is
   *   unborn, the working tree is dirty, or the two sides share no history.
   */
  merge(revision: string, options: CommitOptions, now: Date, labels?: ConflictLabels): MergeReport {
    return this.objects.withWriteLock(/** Keep the complete supported mutation inside the shared store transaction. */ () => {
      const head = this.refs.readHead();
      const ours = head.target;
      if (ours === null) {
        throw new ObjectStoreError("unborn_head", "HEAD has no commit yet, so there is nothing to merge into.");
      }
      // A merge in progress is refused before the dirty check: the in-progress
      // state makes the worktree dirty by design, so the dirty check would fire
      // and report a symptom instead of the cause.
      this.assertNoMergeInProgress();
      const theirs = this.resolve(revision);
      if (isAncestor(this.objects, theirs, ours)) {
        return { kind: "up_to_date", head: ours, bases: [theirs], merged: [], conflicts: [], clean: true };
      }
      this.assertWorktreeAcceptsTree(
        theirs,
        "Merging would mix them into the result.",
        "Merging would overwrite it.",
      );
      if (isAncestor(this.objects, ours, theirs)) {
        const tree = readCommit(this.objects, theirs).tree;
        // Ref first, working tree second. `advanceHead` compare-and-swaps, so it can
        // refuse — and materializing before that refusal would leave the index and
        // working tree holding a result HEAD does not name, with nothing in the
        // operation log describing it. That is the one state this engine promises
        // cannot happen. Object writes before the ref update are harmless: they are
        // content-addressed and simply unreferenced if the update fails.
        this.advanceHead(head, ours, theirs, "merge", `Fast-forwarded to ${theirs.slice(0, 12)}.`, now);
        this.materialize(tree);
        return { kind: "fast_forward", head: theirs, bases: [ours], merged: [], conflicts: [], clean: true };
      }

      const bases = mergeBases(this.objects, ours, theirs);
      if (bases.length === 0) {
        throw new ObjectStoreError(
          "unrelated_histories",
          `${revision} and HEAD share no common ancestor, so there is no base to merge against.`,
        );
      }
      const baseTree = this.virtualBaseTree(bases, options.committer ?? options.author);
      const { tree, merged, conflicts, history_warnings } = mergeTrees(
        { ...this.rewriteContext(options.committer ?? options.author), recordConflicts: options.recordConflicts, operation: "merge" },
        baseTree,
        readCommit(this.objects, ours).tree,
        readCommit(this.objects, theirs).tree,
        labels,
      );
      const historyReport = history_warnings === undefined ? {} : { history_warnings };
      // The merged tree is fixed for the whole conflict scan: `tree` is one
      // content-addressed id computed before this loop, and the object store is
      // not mutated during the filter, so flattening it once is behaviour-
      // preserving with respect to re-walking it per conflict. Hoisting avoids n
      // full tree walks and n re-reads of every entry from the object store.
      const mergedTree = flattenTree(this.objects, tree);
      const markerConflicts = options.recordConflicts === true ? [] : conflicts.filter((conflict) => {
        const entry = mergedTree.get(conflict.path);
        return entry === undefined ? false : this.blobHasConflictMarkers(entry.id);
      });
      // A conflict outside this working tree's view cannot be resolved here: the
      // path is not materialized, so no edit the caller makes could address it,
      // and `merge --continue` would record whatever the tree already held. The
      // refusal happens before anything is written, so the merge leaves no state
      // behind — unlike an in-view conflict, which deliberately stops with state.
      // The view is read once for the whole filter rather than once per path:
      // `view()` deliberately reads view.json fresh on every call, which is right
      // for a single question and wasteful for a scan over every conflict.
      const conflictView = this.view();
      const outOfView = markerConflicts
        .map((conflict) => conflict.path)
        .filter((path) => conflictView !== null && !viewIncludes(conflictView, path));
      if (outOfView.length > 0) {
        throw new ObjectStoreError(
          "conflict_out_of_view",
          `Merging ${revision} conflicts at ${outOfView.join(", ")}, which this working tree's view does not materialize. `
          + "Widen the view with `pm vcs view <patterns>` and merge again, or merge in a working tree that can see those paths.",
        );
      }
      if (options.recordConflicts === true && conflicts.some((conflict) => conflict.recorded !== true)) {
        throw new ObjectStoreError("unsupported_recorded_conflict", "This slice records field and text conflicts; structural conflicts require explicit reconciliation.");
      }
      if (markerConflicts.length > 0) {
        // No commit: the merged tree carries conflict markers, and recording it
        // would put an unbuildable revision into history. The working tree and
        // index still receive the merged tree so the markers and the cleanly
        // merged paths are visible and `add` can stage resolutions; the merge
        // state persists everything `--continue` needs to finish the commit
        // without the caller re-supplying it.
        this.materialize(tree);
        this.writeMergeState({
          ours,
          theirs,
          revision,
          bases,
          merged,
          conflicts,
          message: options.message,
          author: options.author,
          committer: options.committer ?? options.author,
          ...(labels === undefined ? {} : { labels }),
          ...historyReport,
        });
        return { kind: "conflicted", head: ours, bases, merged, conflicts, clean: false, ...historyReport };
      }
      const draft = {
        tree,
        parents: [ours, theirs],
        author: options.author,
        committer: options.committer ?? options.author,
        message: options.message,
      };
      const id = writeCommit(this.objects, { ...draft, changeId: identityWithoutChangeLine(draft) });
      // Ref before working tree, as in the fast-forward above and for the same reason.
      this.advanceHead(head, ours, id, "merge", `Merged ${revision} as ${id.slice(0, 12)}.`, now);
      this.materialize(tree);
      return { kind: "merged", head: id, bases, merged, conflicts, clean: conflicts.length === 0, ...historyReport };
    });
  }

  /** Record a resolution at HEAD or after a selected ancestor, replaying descendants in one undoable operation. */
  resolveConflicts(path: string, resolution: ResolutionOptions, options: CommitOptions, now: Date, at?: string): ObjectId {
    return this.objects.withWriteLock(() => {
      this.assertNoMergeInProgress();
      const target = this.resolve(at ?? "HEAD");
      const status = this.status(readWorkingFile, false);
      if (status.staged.length + status.unstaged.length > 0) throw new ObjectStoreError("dirty_worktree", "Commit staged and unstaged edits before resolving a conflict.");
      const canonical = normalizeRepoPath(this.root, path);
      const index = [...flattenTree(this.objects, readCommit(this.objects, target).tree)].map(([path, entry]) => ({ path, ...entry }));
      const entry = index.find((entry) => entry.path === canonical);
      if (entry === undefined || !this.committableIndex().some((current) => (current.path === canonical || current.fileId === entry.fileId) && current.sparse !== true)) {
        throw new ObjectStoreError("unknown_conflict_path", `No visible tracked path with a conflict at ${canonical}:${resolution.field ?? "*"}.`);
      }
      if (!(entry.conflicts ?? []).some((id) => {
        const unit = readConflict(this.objects, id);
        return resolution.field === undefined || (unit.kind === "field" && unit.field === resolution.field);
      })) throw new ObjectStoreError("no_matching_conflict", `No recorded conflict at ${canonical}:${resolution.field ?? "*"}.`);
      const resolved = resolvePayload(this.objects, entry, resolution);
      const projection = this.workingContent(canonical, this.objects.read(resolved.id));
      if (this.workingIdentifier(canonical, projection, resolved.id) !== resolved.id) {
        throw new ObjectStoreError("invalid_resolution", "Resolution cannot round-trip through this document format without changing its value.");
      }
      const { conflicts: _old, ...rest } = entry;
      const tree = buildTree(this.objects, new Map(index.map((current) => [current.path, current.path === canonical ? { ...rest, ...resolved } : current])));
      if (at === undefined) {
        const draft = { tree, parents: [target], author: options.author,
          committer: options.committer ?? options.author, message: options.message };
        const id = writeCommit(this.objects, { ...draft, changeId: identityWithoutChangeLine(draft) });
        this.advanceHead(this.refs.readHead(), target, id, "resolve", `Resolved conflicts at ${canonical}.`, now);
        this.materialize(tree);
        return id;
      }
      const plan = this.planned(() => planResolution(this.rewriteContext(options.committer ?? options.author), target,
        tree, options.author, options.message, this.refSnapshots(), this.headSnapshot(), entry.fileId as FileId));
      if (plan.moves.length === 0) throw new ObjectStoreError("unreachable_revision",
        `${at} is not reachable from any branch, tag or HEAD; nothing would carry the resolution.`);
      return this.applyRewrite(plan, now) as ObjectId;
    });
  }

  /**
   * Completes a merge that stopped with conflict markers, after the caller has
   * resolved and staged the paths.
   *
   * Builds the merge commit the original merge refused to record, using the
   * parents, bases, message and author persisted in the merge state, so the
   * caller does not re-supply any of it. The commit's tree is the current index:
   * the user stages their resolution with `add`, and the cleanly merged paths are
   * already staged from the stopped merge. Refuses while any staged blob still
   * carries conflict markers — that is the one check that keeps an unbuildable
   * revision out of history, and it is authoritative because the index is what
   * gets committed.
   *
   * @param now - Timestamp for the operation log entry.
   * @returns The completed merge report.
   * @throws ObjectStoreError When no merge is in progress, or a staged path still
   *   carries conflict markers.
   */
  mergeContinue(now: Date): MergeReport {
    return this.objects.withWriteLock(/** Keep the complete supported mutation inside the shared store transaction. */ () => {
      const state = this.readMergeState();
      if (state === null) {
        throw new ObjectStoreError(
          "no_merge_in_progress",
          "There is no merge in progress to continue. Run `pm vcs merge <revision>` to start one.",
        );
      }
      const index = this.committableIndex();
      const marked = index
        .filter((entry) => this.blobHasConflictMarkers(entry.id))
        .map((entry) => entry.path)
        .sort(compareByteOrder);
      if (marked.length > 0) {
        throw new ObjectStoreError(
          "merge_conflicts_not_resolved",
          `Cannot complete the merge: ${marked.join(", ")} still contain conflict markers. Edit the listed paths to remove the markers, stage them with \`pm vcs add\`, then run \`pm vcs merge --continue\` again.`,
        );
      }
      const tree = this.indexTree(index);
      const draft = {
        tree,
        parents: [state.ours, state.theirs],
        author: state.author,
        committer: state.committer,
        message: state.message,
      };
      const id = writeCommit(this.objects, { ...draft, changeId: identityWithoutChangeLine(draft) });
      const head = this.refs.readHead();
      // The merge state recorded `ours` as the expected HEAD; a concurrent move
      // would have cleared or changed it, so the compare-and-swap in `advanceHead`
      // refuses rather than committing over a moved branch.
      this.advanceHead(head, state.ours, id, "merge", `Merged ${state.revision} as ${id.slice(0, 12)}.`, now);
      this.clearMergeState();
      return { kind: "merged", head: id, bases: state.bases, merged: state.merged, conflicts: [], clean: true,
        ...(state.history_warnings === undefined ? {} : { history_warnings: state.history_warnings }) };
    });
  }

  /**
   * Abandons an in-progress merge, restoring the working tree and index to the
   * commit HEAD pointed at before the merge stopped.
   *
   * No ref moves — the stopped merge never moved one — and no operation-log entry
   * is recorded, because there is nothing to undo: the merge left only working
   * tree and merge state, both of which this removes. Objects written by the
   * stopped merge remain in the store, unreferenced and harmless.
   *
   * A corrupt or unreadable merge state is the one condition `--abort` exists to
   * recover from: `readMergeState` throws `corrupt_merge_state` for a malformed
   * file (and rethrows any other read failure), and rethrowing that here would
   * make the documented recovery path itself broken by the condition it is
   * reporting — leaving the repository permanently stuck. So when the state file
   * is present but unusable, this recovers instead: the stopped merge never moved
   * HEAD, so HEAD still names the pre-merge commit to restore, and clearing the
   * state is always safe. `theirs` and `revision` are only known from the state,
   * so they are omitted from the return when it could not be read.
   *
   * @param now - Unused; kept for symmetry with the merge family so the command
   *   handler does not special-case the call.
   * @returns The abandoned merge's ours commit, and theirs and revision when the
   *   state was readable.
   * @throws ObjectStoreError When no merge is in progress (no state file at all).
   */
  mergeAbort(now: Date): { ours: ObjectId; theirs?: ObjectId; revision?: string } {
    return this.objects.withWriteLock(/** Keep the complete supported mutation inside the shared store transaction. */ () => {
      void now;
      let state: MergeState | null = null;
      let unreadable = false;
      try {
        state = this.readMergeState();
      } catch {
        // `readMergeState` returns null only for ENOENT (no state file). Any throw
        // means the file is present but damaged, which is exactly what `--abort`
        // must be able to clear rather than propagate.
        unreadable = true;
      }
      if (state === null && !unreadable) {
        throw new ObjectStoreError(
          "no_merge_in_progress",
          "There is no merge in progress to abort. Run `pm vcs merge <revision>` to start one.",
        );
      }
      // The stopped merge never moved HEAD, so even with a corrupt state HEAD
      // still names the pre-merge commit to restore the working tree to.
      const ours = state !== null ? state.ours : this.refs.resolveHead();
      if (ours === null) {
        // HEAD unborn with a present-but-unreadable state means the control
        // directory is damaged beyond what abort can fully undo. Still clear the
        // state so the repository is not permanently stuck, then report.
        this.clearMergeState();
        throw new ObjectStoreError(
          "unborn_head",
          "HEAD has no commit, so the aborted merge's pre-merge tree cannot be restored; the unreadable merge state was cleared.",
        );
      }
      this.materialize(readCommit(this.objects, ours).tree);
      this.clearMergeState();
      return state !== null
        ? { ours, theirs: state.theirs, revision: state.revision }
        : { ours };
    });
  }

  /**
   * Reduces several merge bases to one tree to merge against.
   *
   * With a single base this is that base's tree. With several — a criss-cross
   * history — the bases are merged into each other to produce a tree that is not
   * any commit's snapshot but does contain the changes all of them agree on.
   * Picking one base arbitrarily instead is what makes a criss-cross merge
   * reintroduce a change that was already reverted, silently.
   *
   * @param bases - The minimal common ancestors.
   * @returns The tree to use as the merge base.
   */
  private virtualBaseTree(bases: readonly ObjectId[], committer: Signature): ObjectId {
    let tree = readCommit(this.objects, bases[0]).tree;
    for (const other of bases.slice(1)) {
      const otherTree = readCommit(this.objects, other).tree;
      const nested = mergeBases(this.objects, bases[0], other);
      const nestedBase = nested.length > 0 ? readCommit(this.objects, nested[0]).tree : null;
      // Conflicts between two bases are resolved by keeping the first base's
      // side. A virtual base is a heuristic, not a snapshot anyone committed, and
      // recording markers in it would push them into the real merge's output.
      const { tree: merged } = mergeTrees({ ...this.rewriteContext(committer), virtualBase: true }, nestedBase, tree, otherTree);
      tree = merged;
    }
    return tree;
  }

  /**
   * Reverses an operation.
   *
   * The working tree is re-materialized from wherever HEAD ends up, so the tree
   * and the refs never disagree after an undo.
   *
   * @param sequence - Which operation to reverse, or null for the most recent.
   * @param now - Timestamp for the undo's own log entry.
   * @returns The undo operation that was recorded.
   */
  undo(sequence: number | null, now: Date): Operation {
    return this.objects.withWriteLock(/** Keep the complete supported mutation inside the shared store transaction. */ () => {
      this.assertNoMergeInProgress();
      const operation = this.operations.undo(this.refs, sequence, now, /** Validate the post-undo checkout while its transitions are still only a plan. */ (target) => {
        const raw = target.head?.before ?? this.refs.rawHead();
        const name = raw.startsWith("ref: ") ? raw.slice(5).trim() : "HEAD";
        const transition = target.refs.find(/** A restored attached HEAD may name a ref that this undo also moves. */ (entry) => entry.ref === name);
        const restored = transition !== undefined ? transition.before : name === "HEAD" ? raw : this.refs.read(name);
        this.assertLayersAcceptTree(restored === null ? null : readCommit(this.objects, restored).tree);
      });
      const head = this.refs.resolveHead();
      this.materialize(head === null ? null : readCommit(this.objects, head).tree);
      return operation;
    });
  }

  /**
   * Every commit reachable from any branch or tag.
   *
   * @returns The reachable commit ids, sorted.
   */
  allReachable(): ObjectId[] {
    const found = new Set<ObjectId>();
    for (const ref of [...this.refs.list(BRANCH_PREFIX), ...this.refs.list(TAG_PREFIX)]) {
      for (const id of reachable(this.objects, ref.target)) found.add(id);
    }
    return [...found].sort(compareByteOrder);
  }

  /**
   * The store and policy every tree merge needs, bound to a committer.
   *
   * @param committer - Signature applied to rewritten commits.
   * @returns The context planning functions take.
   */
  private rewriteContext(committer: Signature): RewriteContext {
    return { store: this.objects, config: this.config, committer };
  }

  /**
   * Every branch and tag as a snapshot, the tips descendant replay walks from.
   *
   * @returns Each ref paired with its target.
   */
  private refSnapshots(): RefSnapshot[] {
    return [...this.refs.list(BRANCH_PREFIX), ...this.refs.list(TAG_PREFIX)]
      .map((entry) => ({ name: entry.name, target: entry.target }));
  }

  /**
   * HEAD as planning reads it.
   *
   * @returns HEAD's kind, ref and target.
   */
  private headSnapshot(): HeadSnapshot {
    const head = this.refs.readHead();
    return head.kind === "branch"
      ? { kind: "branch", ref: head.ref, target: head.target }
      : { kind: "detached", ref: null, target: head.target };
  }

  /**
   * Refuses a rewrite on a dirty tree before any object is written.
   *
   * A rewrite re-materialises the working tree from the new HEAD, so uncommitted
   * changes would be overwritten. Checking first is what keeps the overwrite
   * from happening — the whole point of the engine's transactional discipline.
   *
   * @throws ObjectStoreError When the working tree has uncommitted changes.
   */
  private assertCleanWorktree(): void {
    const status = this.status(readWorkingFile, false);
    if (status.staged.length > 0 || status.unstaged.length > 0) {
      throw new ObjectStoreError(
        "dirty_worktree",
        "The working tree has tracked changes that are not committed. Commit or undo them before rewriting history.",
      );
    }
  }

  /**
   * Refuse an operation that materializes `incoming` when the working tree
   * cannot absorb it.
   *
   * Two refusals, for two different reasons, because conflating them reports
   * the wrong cause. Uncommitted changes to **tracked** files are refused
   * because the operation would mix work that is not in any tree into its
   * result. An **untracked** file is refused only when the incoming tree holds
   * that same path, because materializing it would destroy content no commit
   * records — and, crucially, only then.
   *
   * The distinction matters more than it looks. Treating any untracked file as
   * a dirty tree makes these operations unusable in a real project: every
   * working tree carries build output, dependencies, editor state or a scratch
   * file, none of which any merge could mix into anything. That rule also
   * reports a cause that does not exist, sending the reader to look for
   * uncommitted work that is not there. Git draws the line in exactly this
   * place, and for the same reason.
   *
   * @param incoming - Commit whose tree the operation will materialize.
   * @param mixReason - Sentence explaining what uncommitted tracked changes
   *   would do, appended to the refusal.
   * @param overwriteReason - Sentence explaining what materializing would do to
   *   an untracked path, appended to the refusal.
   * @throws ObjectStoreError When tracked changes are uncommitted, or when the
   *   incoming tree names a path the working tree holds untracked.
   */
  private assertWorktreeAcceptsTree(
    incoming: ObjectId,
    mixReason: string,
    overwriteReason: string,
  ): void {
    const status = this.status(readWorkingFile, false);
    if (status.staged.length > 0 || status.unstaged.length > 0) {
      throw new ObjectStoreError(
        "dirty_worktree",
        `The working tree has tracked changes that are not committed. ${mixReason}`,
      );
    }
    this.assertNoUntrackedCollisions(readCommit(this.objects, incoming).tree, overwriteReason);
  }

  /**
   * Refuse when materializing `tree` would destroy an untracked path.
   *
   * Separate from the tracked-changes check because it must run at a different
   * moment: `merge` can check both up front, but `cherryPick`, `revert` and
   * `rebase` only know the resulting tree after planning, and they advance the
   * ref before materializing. Checking after the ref moved would leave the one
   * state this engine promises never to produce — a HEAD naming a tree the
   * index and working tree do not hold — so the check has to happen between
   * planning and `advanceHead`.
   *
   * Collisions are not only exact path matches. The working tree is a
   * filesystem, so an untracked file `dir` and an incoming `dir/local.txt`
   * collide, as do an untracked `dir/local.txt` and an incoming file `dir`:
   * `materializeTree` would fail with ENOTDIR or EISDIR respectively. Both
   * directions are detected here rather than discovered as an errno after the
   * ref has moved.
   *
   * @param tree - Tree that will be written to the working tree, or null.
   * @param overwriteReason - Sentence explaining what materializing would do,
   *   appended to the refusal.
   * @throws ObjectStoreError When any untracked path collides with the tree.
   */
  private assertNoUntrackedCollisions(tree: ObjectId | null, overwriteReason: string): void {
    this.assertLayersAcceptTree(tree);
    const untracked = this.status(readWorkingFile, false).untracked;
    if (untracked.length === 0 || tree === null) return;
    const incomingPaths = [...flattenTree(this.objects, tree).keys()];
    const incoming = new Set(incomingPaths);
    const collisions = untracked
      .filter((path) => {
        if (incoming.has(path)) return true;
        // The untracked path sits under a path the incoming tree holds as a file.
        for (const ancestor of prefixesOf(path)) if (incoming.has(ancestor)) return true;
        // The incoming tree holds something under a path the working tree holds
        // as an untracked file.
        const asDirectory = `${path}/`;
        return incomingPaths.some((candidate) => candidate.startsWith(asDirectory));
      })
      .sort();
    if (collisions.length === 0) return;
    const shown = collisions.slice(0, 10);
    const suffix = collisions.length > shown.length ? ` (and ${collisions.length - shown.length} more)` : "";
    throw new ObjectStoreError(
      "untracked_would_be_overwritten",
      `The working tree holds ${collisions.length} untracked path(s) the incoming revision also has, `
        + `so ${overwriteReason.charAt(0).toLowerCase()}${overwriteReason.slice(1)} `
        + `Commit, move or remove ${shown.join(", ")}${suffix}.`,
    );
  }

  /**
   * Turns a planning conflict into a repository error naming every path.
   *
   * @param error - The conflict planning raised.
   * @returns The repository error to throw.
   */
  private rewriteConflictError(error: RewriteConflictError): ObjectStoreError {
    const described = error.conflicts
      .map((conflict) => (conflict.fields ? `${conflict.path} (${conflict.fields.join(", ")})` : conflict.path))
      .join(", ");
    return new ObjectStoreError(
      "rewrite_conflict",
      `The rewrite left ${error.conflicts.length} conflict(s): ${described}. `
        + "Resolve the listed paths on one side first, or rewrite a range that does not span them.",
    );
  }

  /**
   * Runs a planner, translating a conflict into a message a caller can act on.
   *
   * One site rather than one per operation. Only a rewrite that *replays* a
   * descendant against a changed tree can conflict — a rebase, or a squash that moves
   * content between commits — so `describe`, `split`, `reset` and `restore` each
   * carried a copy of this translation that no input could reach. Six copies of an
   * arm that four of them cannot take is worse than one copy that all of them share:
   * the duplicates read as though every operation can conflict, which is the opposite
   * of what the design guarantees.
   *
   * `cherryPick` and `revert` do use it for real: both apply a change onto HEAD, so
   * both can genuinely conflict. They return a commit id rather than a plan, hence the
   * type parameter.
   *
   * @param plan - Thunk producing the value, so the throw happens inside this method.
   * @returns Whatever the thunk produced.
   * @throws ObjectStoreError When planning found conflicts, naming each path and, for
   *   a record, the fields that disagreed.
   */
  private planned<T>(plan: () => T): T {
    try {
      return plan();
    } catch (error) {
      if (error instanceof RewriteConflictError) throw this.rewriteConflictError(error);
      throw error;
    }
  }

  /**
   * Applies a rewrite plan in one operation-log entry, then re-materialises.
   *
   * Every ref move is a compare-and-swap against the value planning read, and all
   * of them are recorded in a single operation-log entry, so `undo` reverses the
   * whole rewrite at once. The working tree is re-materialised from wherever
   * HEAD lands, so the tree and the refs never disagree after a rewrite.
   *
   * @param plan - The plan planning produced.
   * @param now - Timestamp for the operation-log entry.
   * @returns The commit HEAD ends up at, or null on an unborn branch.
   */
  private applyRewrite(plan: RewritePlan, now: Date): ObjectId | null {
    const current = this.refs.readHead();
    const name = current.kind === "branch" ? current.ref : "HEAD";
    const target = plan.moves.find(/** Both attached and detached rewrites preflight the checkout they will publish. */ (move) => move.ref === name)?.after ?? current.target;
    this.assertLayersAcceptTree(target === null ? null : readCommit(this.objects, target).tree);
    this.refs.transaction(plan.moves.map((move) => ({
      name: move.ref,
      expected: move.before,
      next: move.after,
    })));
    this.operations.append(plan.command, plan.summary, plan.moves, now);
    const head = this.refs.resolveHead();
    this.materialize(head === null ? null : readCommit(this.objects, head).tree);
    return head;
  }

  /** Serialize metadata attachment with reachability checks; a null plan leaves refs, signatures and operation history unchanged. */
  private rewriteMetadata(revision: string, now: Date, plan: (id: ObjectId, original: Commit, refs: readonly RefSnapshot[], head: HeadSnapshot) => RewritePlan | null): ObjectId | null {
    return this.objects.withWriteLock(/** Metadata and descendant replay share the existing rewrite transaction. */ () => {
      this.assertCleanWorktree();
      const id = this.resolve(revision); const original = readCommit(this.objects, id);
      const refs = this.refSnapshots(); const head = this.headSnapshot();
      if (!refs.some(ref => reachable(this.objects, ref.target).has(id))
        && (head.target === null || !reachable(this.objects, head.target).has(id))) {
        throw new ObjectStoreError("unreachable_revision", "Revision is not reachable from a branch, tag or HEAD; attach metadata to a reachable change.");
      }
      const rewrite = plan(id, original, refs, head);
      return rewrite === null ? head.target : this.applyRewrite(rewrite, now);
    });
  }

  /** Attach a core receipt under the native writer lease; identical claims are no-ops, while changed claims retain stable identity and undo. */
  checkpoint(revision: string, request: CheckpointRequest, verdict: AssuranceGateVerdict, committer: Signature, now: Date): ObjectId | null {
    return this.rewriteMetadata(revision, now, (id, original, refs, head) => {
      const claim = createSemanticCheckpoint(this.objects, id, original, request, verdict);
      const checkpoints = attachCheckpoint(original, claim);
      return checkpoints === original.checkpoints ? null : planCheckpoint(this.rewriteContext(committer), id, checkpoints, refs, head);
    });
  }

  /** Explicitly attest a revision without accessing keys during creation, rewrite or publication. */
  sign(revision: string, key: KeyObject, committer: Signature, now: Date): ObjectId | null {
    return this.rewriteMetadata(revision, now, (id, original, refs, head) =>
      planSign(this.rewriteContext(committer), id, signChange(id, original, key), refs, head));
  }

  /**
   * Replaces one commit's message, preserving its change id.
   *
   * @param revision - The commit to describe.
   * @param message - The new message, verbatim.
   * @param committer - Signature for the rewritten commit.
   * @param now - Timestamp for the operation-log entry.
   * @returns The commit HEAD ends up at.
   */
  describe(revision: string, message: string, committer: Signature, now: Date): ObjectId | null {
    return this.objects.withWriteLock(/** Keep the complete supported mutation inside the shared store transaction. */ () => {
      this.assertCleanWorktree();
      const id = this.resolve(revision);
      const plan = this.planned(() => (
          planDescribe(this.rewriteContext(committer), id, message, this.refSnapshots(), this.headSnapshot())
      ));
      return this.applyRewrite(plan, now);
    });
  }

  /**
   * Rebases `source`'s side of the divergence onto `onto`.
   *
   * @param source - The tip whose commits are replayed.
   * @param onto - The tip they are replayed onto.
   * @param committer - Signature for the replayed commits.
   * @param now - Timestamp for the operation-log entry.
   * @returns The commit HEAD ends up at.
   */
  rebase(source: string, onto: string, committer: Signature, now: Date): ObjectId | null {
    return this.rebaseReport(source, onto, committer, now).head;
  }

  /** Replay the range and return its final HEAD and any item history fallbacks. */
  rebaseReport(source: string, onto: string, committer: Signature, now: Date) {
    const historyWarnings = new Map<string, HistoryMergeWarning>();
    return this.objects.withWriteLock(/** Keep the complete supported mutation inside the shared store transaction. */ () => {
      this.assertCleanWorktree();
      const plan = this.planned(() => (
          planRebase(
            { ...this.rewriteContext(committer), operation: "rebase", historyWarnings },
            this.resolve(source),
            this.resolve(onto),
            this.refSnapshots(),
            this.headSnapshot(),
          )
      ));
      return { head: this.applyRewrite(plan, now), ...rewriteWarnings(historyWarnings) };
    });
  }

  /**
   * Folds `revision` into its first parent.
   *
   * @param revision - The commit to squash.
   * @param committer - Signature for the surviving commit.
   * @param now - Timestamp for the operation-log entry.
   * @returns The commit HEAD ends up at.
   */
  squash(revision: string, committer: Signature, now: Date): ObjectId | null {
    return this.objects.withWriteLock(/** Keep the complete supported mutation inside the shared store transaction. */ () => {
      this.assertCleanWorktree();
      const plan = this.planned(() => (
          planSquash(this.rewriteContext(committer), this.resolve(revision), this.refSnapshots(), this.headSnapshot())
      ));
      return this.applyRewrite(plan, now);
    });
  }

  /**
   * Splits `revision` into two commits: the named paths, then the rest.
   *
   * @param revision - The commit to split.
   * @param patterns - Glob patterns selecting the first half's paths.
   * @param committer - Signature for both new commits.
   * @param now - Timestamp for the operation-log entry.
   * @returns The commit HEAD ends up at.
   */
  split(revision: string, patterns: readonly string[], committer: Signature, now: Date): ObjectId | null {
    return this.objects.withWriteLock(/** Keep the complete supported mutation inside the shared store transaction. */ () => {
      this.assertCleanWorktree();
      const plan = this.planned(() => (
          planSplit(this.rewriteContext(committer), this.resolve(revision), patterns, this.refSnapshots(), this.headSnapshot())
      ));
      return this.applyRewrite(plan, now);
    });
  }

  /**
   * Applies one commit's change onto HEAD as a new commit.
   *
   * @param revision - The commit whose change is applied.
   * @param committer - Signature for the new commit.
   * @param now - Timestamp for the operation-log entry.
   * @returns The new commit's id.
   */
  cherryPick(revision: string, committer: Signature, now: Date): ObjectId {
    return this.cherryPickReport(revision, committer, now).commit;
  }

  /** Apply a commit and report any fallback for its item histories. */
  cherryPickReport(revision: string, committer: Signature, now: Date) {
    return this.replayRevision(revision, committer, now, "cherry-pick");
  }

  /**
   * Reverts one commit's change onto HEAD.
   *
   * @param revision - The commit to revert.
   * @param message - The revert commit's message.
   * @param committer - Signature for the new commit.
   * @param now - Timestamp for the operation-log entry.
   * @returns The new commit's id.
   */
  revert(revision: string, message: string, committer: Signature, now: Date): ObjectId {
    return this.revertReport(revision, message, committer, now).commit;
  }

  /** Apply an inverse change and report any fallback for its item histories. */
  revertReport(revision: string, message: string, committer: Signature, now: Date) {
    return this.replayRevision(revision, committer, now, "revert", message);
  }

  /** Plan an attributed single-commit replay, check collisions, and publish its ref, audit and worktree inside one erasure lease. */
  private replayRevision(revision: string, committer: Signature, now: Date, command: "cherry-pick" | "revert", message = "") {
    const historyWarnings = new Map<string, HistoryMergeWarning>();
    return this.objects.withWriteLock(/** Replay planning and materialization cannot retain a payload across an intervening erasure. */ () => {
      this.assertCleanWorktree();
      const head = this.refs.readHead();
      const expected = head.target;
      if (expected === null) throw new ObjectStoreError("unborn_head", `HEAD has no commit yet to ${command} onto.`);
      const commit = this.planned(/** Both replay kinds preserve the tree merge's FileId provenance. */ () => command === "cherry-pick"
        ? planCherryPick({ ...this.rewriteContext(committer), operation: command, historyWarnings }, this.resolve(revision), expected)
        : planRevert({ ...this.rewriteContext(committer), operation: command, historyWarnings }, this.resolve(revision), expected, message));
      const tree = readCommit(this.objects, commit).tree;
      const verb = command === "cherry-pick" ? "Cherry-picked" : "Reverted";
      this.assertNoUntrackedCollisions(tree, `${verb} changes would overwrite it.`);
      this.advanceHead(head, expected, commit, command, `${verb} ${revision} as ${commit.slice(0, 12)}.`, now);
      this.materialize(tree);
      return { commit, ...rewriteWarnings(historyWarnings) };
    });
  }

  /**
   * Moves HEAD to a revision, and optionally the index and working tree.
   *
   * `soft` moves only the branch; `mixed` also rewrites the index to the
   * revision's tree; `hard` also rewrites tracked working-tree content. The
   * explicit hard mode permits discarding tracked edits, but refuses when any
   * untracked path would be deleted because no object or undo can recover it.
   *
   * @param revision - Where HEAD should move.
   * @param mode - How much to reset.
   * @param now - Timestamp for the operation-log entry.
   * @returns The commit HEAD moves to.
   */
  reset(revision: string, mode: ResetMode, now: Date): ObjectId {
    return this.objects.withWriteLock(/** Keep the complete supported mutation inside the shared store transaction. */ () => {
      this.assertNoMergeInProgress();
      const head = this.refs.readHead();
      if (head.target === null) throw new ObjectStoreError("unborn_head", "HEAD has no commit yet to reset.");
      const target = this.resolve(revision);
      const targetTree = readCommit(this.objects, target).tree;
      if (mode === "hard") {
        this.assertLayersAcceptTree(targetTree);
        const untracked = [...this.status(readWorkingFile, false).untracked].sort(compareByteOrder);
        if (untracked.length > 0) {
          throw new ObjectStoreError(
            "reset_would_discard_untracked",
            `A hard reset would delete untracked ${untracked.join(", ")}, which no commit holds. `
            + "Stage and commit them, move them aside, or delete them first.",
          );
        }
      }
      this.advanceHead(head, head.target, target, "reset", `Reset to ${target.slice(0, 12)} (${mode}).`, now);
      if (mode === "soft") return target;
      if (mode === "mixed") {
        this.writeIndex(this.indexEntriesForTree(targetTree));
        return target;
      }
      this.materialize(targetTree);
      return target;
    });
  }

  /** Expand selectors once, marking the leaves the caller named explicitly. */
  private restoreTargets(paths: readonly string[] | undefined, source: ReturnType<typeof flattenTree>, index: ReadonlyMap<string, IndexEntry>,
    head: ReturnType<typeof flattenTree>, rules: IgnoreRules): Map<string, boolean> {
    const view = this.view();
    const targets = new Map<string, boolean>();
    const protectedPath = (path: string): boolean => isIgnored(path, rules) || isProtectedWorktreePath(this.root, path);
    const ignored = (path: string): ObjectStoreError => new ObjectStoreError("path_ignored", `"${path}" is protected or ignored, so it cannot be restored.`);
    if (paths === undefined) {
      for (const path of source.keys()) {
        if (protectedPath(path)) throw ignored(path);
        targets.set(path, false);
      }
    } else {
      const known = new Set([...source.keys(), ...index.keys()]);
      for (const { candidate, path, children, folder } of expandPathSelectors(this.root, paths, known)) {
        const exact = known.has(path) || head.has(path);
        const directory = folder || children !== undefined;
        let matched = false;
        if (exact && !(directory && isIgnored(path, rules))) {
          if (protectedPath(path)) throw ignored(path);
          targets.set(path, true);
          matched = true;
        }
        for (const child of children ?? []) {
          if (index.get(child)?.sparse === true || (view !== null && !viewIncludes(view, child)) || protectedPath(child)) continue;
          if (!targets.has(child)) targets.set(child, false);
          matched = true;
        }
        if (directory ? ignoredFolder(this.root, path, rules, () => matched) : protectedPath(path)) throw ignored(path);
        if (!matched) throw new ObjectStoreError("path_not_found", `"${candidate}" matches no restorable file or folder. Check the path, or run pm vcs status to list available paths.`);
      }
    }
    return targets;
  }

  /** Whether a working file already has these bytes and this execute bit. The size decides first. A file that cannot be read counts as different, because the write replaces it without reading it and repeats the identity checks. */
  private holds(path: string, size: number, content: Buffer, executable: boolean): boolean {
    if (size !== content.length) return false;
    try {
      const working = readWorkingFile(this.root, path);
      return sameUntracked(working.content, working.executable, content, executable);
    } catch {
      return false;
    }
  }

  /**
   * Restores files and folders in the index and working tree from a revision.
   *
   * Unlike a rewrite, restore moves no ref: it copies the named paths' content
   * from the revision's tree into the index and the working tree, the way
   * `stage` copies working-tree content into the index. A path absent from the
   * revision is removed.
   *
   * @param paths - File and folder selectors, or undefined for the exact source revision.
   * @param revision - Source revision, defaulting to HEAD.
   * @returns The paths that were restored.
   */
  restore(paths: readonly string[] | undefined, revision?: string): string[] {
    return this.objects.withWriteLock(/** Keep the complete supported mutation inside the shared store transaction. */ () => {
      if (this.layers().length > 0) throw new ObjectStoreError("layer_restore_conflict", "Remove private layers before restoring individual paths.");
      const rules = this.ignoreRules();
      const commit = this.resolve(revision ?? "HEAD");
      const source = flattenTree(this.objects, readCommit(this.objects, commit).tree);
      const head = this.refs.resolveHead() === commit ? source : flattenTree(this.objects, this.headTree());
      const index = new Map(this.readIndex().map((entry) => [entry.path, entry]));
      const selection = this.restoreTargets(paths, source, index, head, rules);
      const targets = [...selection.keys()];
      // Check the whole selection before any write. The mutation layer repeats
      // filesystem identity checks at the point of use.
      const retained = new Set([...index.keys()].filter(path => !selection.has(path)));
      const writes = new Set(targets.filter(path => source.has(path)));
      const removals = new Set(targets.filter(path => !writes.has(path)));
      for (const path of [...retained, ...writes]) {
        const conflict = prefixesOf(path).find(prefix => writes.has(prefix) || (writes.has(path) && retained.has(prefix)));
        if (conflict !== undefined) {
          throw new ObjectStoreError("replacement_blocked", `Cannot restore both "${conflict}" and "${path}" in the index. Select the conflicting paths together in a view that includes them.`);
        }
      }
      const writeParents = new Set([...writes].flatMap(prefixesOf));
      for (const path of source.keys()) {
        const blocked = prefixesOf(path).find(parent => removals.has(parent) && !writeParents.has(parent));
        if (blocked !== undefined) throw new ObjectStoreError("replacement_blocked",
          `Cannot remove "${blocked}" because no replacement beneath it is selected. Check the view and ignore rules for "${path}".`);
      }
      const removalParents = new Set([...removals].flatMap(prefixesOf));
      const mutation = new WorktreeMutation(this.root, CONTROL_DIRECTORY, this.objects);
      try {
        const removeLeaves = new Set<string>();
        const removeDirectories: Array<() => void> = [];
        const createOnly = new Set<string>();
        const collisions: string[] = [];
        for (const path of targets) {
          const stat = lstatWorkingPath(this.root, path);
          const blocker = prefixesOf(path).find(prefix => {
            const ancestor = lstatWorkingPath(this.root, prefix);
            return ancestor !== undefined && !ancestor.isDirectory() && !(removals.has(prefix) && ancestor.isFile());
          });
          if (blocker !== undefined && writes.has(path)) {
            throw new ObjectStoreError("worktree_path_changed", `Working file "${blocker}" blocks restore of "${path}".`);
          }
          if (stat !== undefined && !stat.isFile() && !stat.isDirectory()) throw new ObjectStoreError("worktree_path_changed", `Cannot restore special working file "${path}". Move it away first.`);
          if (removals.has(path)) {
            if (stat?.isFile()) removeLeaves.add(path);
            continue;
          }
          const entry = source.get(path)!;
          const content = this.workingContent(path, this.objects.read(entry.id));
          // Each write syncs several times, so a large folder with one edit took minutes. A tracked file that a folder
          // brought in stays when nothing would change, neither in the index nor in the working tree.
          if (!selection.get(path) && stat?.isFile() && sameIndexEntry(index.get(path), restoredEntry(path, entry)) && this.holds(path, Number(stat.size), content, entry.mode === "100755")) {
            writes.delete(path);
            continue;
          }
          recordNativeOutput(this.controlDirectory, this.objects, path, content, { objects: [entry.id], fileId: entry.fileId });
          if (stat?.isDirectory()) removeDirectories.push(mutation.planDirectoryReplacement(path, removals,
            directory => ignoredFolder(this.root, directory, rules, () => removalParents.has(directory))));
          // A file that came back after its deletion was staged is untracked, although HEAD has its path.
          if (!selection.get(path) && !index.has(path)) {
            createOnly.add(path);
            if (stat?.isFile()) {
              const working = readWorkingFile(this.root, path);
              if (!sameUntracked(working.content, working.executable, content, entry.mode === "100755") && !mutation.unfinished(path, lstatSync(join(this.root, path), { bigint: true }), working.content, content)) collisions.push(path);
            }
          }
        }
        if (collisions.length > 0) throw untrackedRestoreError(collisions.sort(compareByteOrder));
        for (const path of removeLeaves) mutation.remove(path);
        for (const path of removals) index.delete(path);
        for (const remove of removeDirectories) remove();
        mutation.writeGroup(write => {
          for (const path of writes) {
            const entry = source.get(path)!;
            const content = this.workingContent(path, this.objects.read(entry.id));
            write(path, content, entry.mode === "100755" ? 0o755 : 0o644, { objects: [entry.id], fileId: entry.fileId }, createOnly.has(path));
            index.set(path, restoredEntry(path, entry));
          }
        });
        this.writeIndex([...index.values()]);
        return targets.sort();
      } finally {
        mutation.close();
      }
    });
  }

}

/** Whether no process has this number any more. One that belongs to another user still runs. */
function processGone(pid: number): boolean {
  try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

/** The index entry that a restore gives a path, without the stat that writing the index adds. */
function restoredEntry(path: string, source: Omit<IndexEntry, "path" | "mode"> & { readonly mode: string }): IndexEntry {
  return { ...source, path, mode: source.mode === "100755" ? "100755" : "100644" };
}

/** Whether the index already holds an entry, compared as a whole, so provenance, conflicts and the sparse mark count too. */
function sameIndexEntry(current: IndexEntry | undefined, wanted: IndexEntry): boolean {
  return current !== undefined && isDeepStrictEqual({ ...current, stat: undefined }, { ...wanted, stat: undefined });
}

/** How far a reset reaches: the ref, the index, or the working tree. */
export type ResetMode = "soft" | "mixed" | "hard";
