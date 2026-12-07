import { prepareDestruction, namespacePublicationContext } from "./destruction.ts";
import { VerificationRefusal } from "./object-error.ts";
import { durability } from "./durability.ts";
import { withPublicationLock, validatePublicationIds } from "./publication.ts";
// Ref storage: branches, tags, and HEAD.
//
// The important property here is not where the files live, it is that every
// update is a compare-and-swap under an exclusive lock. Several agents share one
// repository in the workflows this package exists for, and a last-write-wins ref
// update is exactly how one agent's commit disappears with nothing reporting it:
// both read the same tip, both commit on top of it, both write their own commit
// as the new tip, and the second write silently discards the first.

import type { Dirent } from "node:fs";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { readRegularText } from "./regular-file.ts";
import { dirname, join, posix, sep, resolve } from "node:path";

import { compareByteOrder } from "./model.ts";
import { isObjectId, type ObjectId, ObjectStoreError } from "./objects.ts";

/** Prefix under which branch refs live. */
export const BRANCH_PREFIX = "refs/heads/";

/** Prefix under which tag refs live. */
export const TAG_PREFIX = "refs/tags/";

/** Attached or detached repository position, including the nullable tip of an unborn branch. */
export type HeadState =
  /** HEAD names a branch, which may or may not exist yet (an unborn branch). */
  | { readonly kind: "branch"; readonly ref: string; readonly target: ObjectId | null }
  /** HEAD names a commit directly, so commits made here advance no branch. */
  | { readonly kind: "detached"; readonly target: ObjectId };

/** One ref update inside a {@link RefStore.transaction}. */
export interface RefUpdate {
  /** Full ref name. */
  readonly name: string;
  /** The value the caller believes the ref holds, or null to require absence. */
  readonly expected: ObjectId | null;
  /** The value to store, or null to delete the ref. */
  readonly next: ObjectId | null;
}
/** A literal HEAD predicate can guard a ref batch, and optionally change HEAD in that same leased batch. */
export interface HeadUpdate { readonly expected: string; readonly next?: string }

/** A ref name paired with the commit it points at. */
export interface RefEntry {
  /** Full ref name, e.g. `refs/heads/main`. */
  readonly name: string;
  /** The commit the ref points at. */
  readonly target: ObjectId;
}

/**
 * Rejects a ref name that is unsafe or ambiguous.
 *
 * Ref names become path segments, so traversal (`..`), absolute paths and
 * backslashes have to be refused before the name reaches the filesystem. The
 * remaining rules keep names unambiguous when they are printed and re-parsed.
 *
 * @param name - Full ref name, e.g. `refs/heads/feature`.
 * @throws ObjectStoreError When the name is empty, traverses, has an empty or
 *   dot-only segment, or contains whitespace or control characters.
 */
export function assertRefName(name: string): void {
  if (typeof name !== "string") throw new ObjectStoreError("invalid_ref_name", "Ref names must be strings.");
  const reject = (reason: string): never => {
    throw new ObjectStoreError("invalid_ref_name", `Ref name "${name}" is invalid: ${reason}`);
  };
  if (name.length === 0) reject("it is empty");
  if (name.startsWith("/") || name.endsWith("/")) reject("it starts or ends with a slash");
  if (name.includes("\\")) reject("it contains a backslash");
  // Control characters, space and DEL cannot appear in a path segment safely;
  // the rest are reserved so a printed ref name can be re-parsed unambiguously.
  if (/[\u0000-\u0020\u007f~^:?*[\]]/.test(name)) {
    reject("it contains whitespace, a control character, or one of ~^:?*[]");
  }
  for (const segment of name.split("/")) {
    if (segment.length === 0) reject("it contains an empty path segment");
    if (segment === "." || segment === "..") reject("it contains a relative path segment");
    if (segment.endsWith(".lock")) reject("a segment ends with .lock");
  }
}

/**
 * Reads a file as UTF-8, returning null when it does not exist.
 *
 * @param path - File to read.
 * @returns The trimmed contents, or null when absent.
 */
function readTrimmed(path: string): string | null {
  try {
    return readRegularText(realpathSync(path)).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Normalize accepted symbolic HEAD spacing through the same representation the writer emits. */
function normalizedHead(value: string | null): string | null { return value?.startsWith("ref: ") ? `ref: ${value.slice(5).trim()}` : value; }

/**
 * Writes a file atomically: temp file, fsync, rename over the destination.
 *
 * @param path - Destination path.
 * @param contents - Text to write. A trailing newline is added.
 * Temporary names are randomized and end in the reserved .lock suffix so a
 * legitimate .tmp ref cannot be overwritten by an in-flight publication.
 */
function writeAtomic(path: string, contents: string, validate?: () => void): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `ref-${process.pid}-${randomBytes(6).toString("hex")}.lock`);
  const handle = openSync(temporary, "wx");
  try {
    try {
      writeSync(handle, `${contents}\n`);
      durability.file(handle);
    } finally {
      closeSync(handle);
    }
    durability.rename(temporary, path, validate);
  } catch (error) {
    durability.remove(temporary, { force: true });
    throw error;
  }
}

/**
 * Branch, tag and HEAD storage for one repository.
 *
 * Refs live under `root` (the clone's shared control directory), while HEAD
 * lives under `headRoot`, which is the same directory for a primary working
 * tree and the instance's own control directory for a linked one. That split is
 * what lets linked instances share every ref — one clone, one set of branches,
 * compare-and-swap protected — while each keeps a private HEAD: two working
 * trees may sit on two branches at once, but neither can overwrite the other's
 * position because they never write the same file.
 */
export class RefStore {
  /** Absolute path to the control directory holding the refs. */
  private readonly root: string;

  /** Absolute path to the control directory holding HEAD. */
  private readonly headRoot: string;

  /**
   * @param root - The control directory holding refs (`.pmvcs`). Created on demand.
   * @param headRoot - Where HEAD lives. Defaults to `root`; a linked instance
   *   passes its own control directory so its position stays private.
   */
  constructor(root: string, headRoot: string = root) {
    this.root = resolve(root);
    this.headRoot = resolve(headRoot);
  }

  /**
   * Absolute path backing a ref.
   *
   * @param name - A ref name already validated by {@link assertRefName}.
   * @returns The path, which may or may not exist.
   */
  private pathFor(name: string): string {
    if (name === "HEAD") return join(this.headRoot, "HEAD");
    return join(this.root, ...name.split("/"));
  }

  /**
   * Reads a ref's target.
   *
   * @param name - Full ref name.
   * @returns The commit id, or null when the ref does not exist.
   * @throws ObjectStoreError When the name is invalid or the stored value is not
   *   an object id.
   */
  read(name: string): ObjectId | null {
    assertRefName(name);
    const value = readTrimmed(this.pathFor(name));
    if (value === null) return null;
    if (!isObjectId(value)) {
      throw new ObjectStoreError("corrupt_ref", `Ref ${name} holds "${value}", which is not an object id.`);
    }
    return value;
  }

  /**
   * Updates a ref only if it still holds the value the caller last saw.
   *
   * Held under an exclusive lock file so the read-compare-write is not
   * interleaved with another process doing the same. `openSync(..., "wx")` fails
   * if the lock exists, which is the atomic test-and-set this relies on.
   *
   * @param name - Full ref name.
   * @param expected - The value the caller believes the ref holds, or null to
   *   require that it does not exist.
   * @param next - The value to store, or null to delete the ref.
   * @throws ObjectStoreError When the ref no longer holds `expected`, or when
   *   another process holds the lock.
   */
  compareAndSwap(name: string, expected: ObjectId | null, next: ObjectId | null): void {
    this.transaction([{ name, expected, next }]);
  }

  /**
   * Applies several ref updates as one all-or-nothing step.
   *
   * Every lock is taken before any value is read, and every expectation is checked
   * before any value is written. That ordering is what makes the operation atomic
   * rather than merely sequential: a caller reverting three refs must not be able
   * to revert two, discover the third moved, and leave a state that no later
   * operation can describe — which is exactly what a loop of independent
   * compare-and-swaps produces.
   *
   * Locks are acquired in byte order of ref name. Two transactions over an
   * overlapping set therefore request them in the same order, so one waits for the
   * other instead of each holding a lock the other needs.
   *
   * @param updates - The updates to apply, each stating the value it believes the
   *   ref currently holds. `expected: null` requires that the ref not exist;
   *   `next: null` deletes it.
   * @param preflight - Receiver policy run after all locks and CAS checks, before any ref write.
   * @param head - Optional literal HEAD predicate and replacement in the same batch.
   * @throws ObjectStoreError When two updates name one ref, when a ref no longer
   *   holds its expected value, or when another process holds a lock. In every
   *   case no ref has been written.
   */
  transaction(updates: readonly RefUpdate[], preflight?: () => void, head?: HeadUpdate): void {
    if (!Array.isArray(updates) || updates.some(update => update === null || typeof update !== "object") || preflight !== undefined && typeof preflight !== "function" || head !== undefined && (head === null || typeof head !== "object" || typeof head.expected !== "string" || head.next !== undefined && typeof head.next !== "string")) throw new ObjectStoreError("invalid_ref_update", "Ref transactions require complete update records and compatible preflight/HEAD arguments.");
    const supplied = updates; updates = supplied.map(update => ({ name: update.name, expected: update.expected, next: update.next }));
    const suppliedHead = head; head = head === undefined ? undefined : { ...head };
    /** Runtime callers cannot redirect an already leased namespace or change its CAS intent through a callback. */
    const unchanged = (): void => { if (supplied.length !== updates.length || supplied.some((update, index) => update === null || typeof update !== "object" || update.name !== updates[index]!.name || update.expected !== updates[index]!.expected || update.next !== updates[index]!.next) || suppliedHead?.expected !== head?.expected || suppliedHead?.next !== head?.next) throw new ObjectStoreError("invalid_ref_update", "A live ref request changed; construct a new transaction before retrying."); };
    for (const update of updates) { assertRefName(update.name); for (const id of [update.expected, update.next]) if (id !== null && !isObjectId(id)) throw new ObjectStoreError("invalid_object_id", "Ref predicates and targets need complete object identities."); }
    const native = namespacePublicationContext(join(this.root, "HEAD"));
    if (native !== undefined && dirname(native.destination) === native.control && updates.some(update => update.name !== "HEAD" && !update.name.startsWith("refs/"))) throw new ObjectStoreError("invalid_ref_name", "Native refs must use HEAD or refs/<namespace>/<name>; other control files are not ref destinations.");
    if (head !== undefined) { for (const raw of [head.expected, head.next]) if (raw !== undefined) { if (raw.startsWith("ref: ")) assertRefName(raw.slice(5).trim()); else if (!isObjectId(raw)) throw new ObjectStoreError("invalid_object_id", "HEAD needs a complete object identity or branch name."); } if (updates.some(update => update.name === "HEAD")) throw new ObjectStoreError("duplicate_ref_update", "HEAD appears twice in one transaction."); }
    return withPublicationLock(join(this.root, "HEAD"), () => { unchanged(); validatePublicationIds(join(this.root, "HEAD"), [...updates.flatMap(update => update.next === null ? [] : [update.next]), ...(head?.next !== undefined && isObjectId(head.next) ? [head.next] : [])]); this.transactionLocked(updates, preflight, head, unchanged); });
  }

  /** Recovery of every destination precedes every fresh CAS, under the store and all ref leases. */
  private transactionLocked(updates: readonly RefUpdate[], preflight: (() => void) | undefined, head: HeadUpdate | undefined, unchanged: () => void): void {
    const ordered = [...updates].sort((left, right) => compareByteOrder(left.name, right.name));
    for (let index = 1; index < ordered.length; index += 1) {
      // Two updates to one ref would make "the value the caller believes"
      // ambiguous, and the second check would be reading the first one's write.
      if (ordered[index]!.name === ordered[index - 1]!.name) {
        throw new ObjectStoreError("duplicate_ref_update", `Ref ${ordered[index]!.name} appears twice in one transaction.`);
      }
    }
    const held: ReturnType<typeof durability.claim>[] = [];
    const applied = new Set<string>();
    let headApplied = false;
    let failure: unknown;
    /** Read every expectation under all leases, including after caller preflight callbacks. */
    const validate = (): void => {
      unchanged();
      for (const lease of held) lease.verify();
      for (const update of ordered) {
        const current = readTrimmed(this.pathFor(update.name));
        const expected = applied.has(update.name) ? update.next : update.expected;
        if (current !== expected) throw new ObjectStoreError("ref_changed", `Ref ${update.name} holds ${current ?? "nothing"}; expected ${expected ?? "nothing"}. Re-read the ref and retry: another agent advanced it.`);
      }
      if (head !== undefined && normalizedHead(readTrimmed(join(this.headRoot, "HEAD"))) !== normalizedHead((headApplied ? head.next : head.expected)!)) throw new ObjectStoreError("head_changed", "HEAD changed after recovery; re-read it and retry the operation.");
    };
    try {
      const paths = [...ordered.map(update => this.pathFor(update.name)), ...(head === undefined ? [] : [join(this.headRoot, "HEAD")])].sort(compareByteOrder);
      for (const path of paths) held.push(durability.claim(`${path}.lock`, "ref_locked"));
      const beforeRecovery = new Map(paths.map(path => [path, readTrimmed(path)]));
      for (const path of paths) durability.recoverPublication(path);
      for (const update of ordered) { const before = beforeRecovery.get(this.pathFor(update.name)); const after = readTrimmed(this.pathFor(update.name)); if (before === update.expected && after === update.next && before !== after) applied.add(update.name); }
      if (head?.next !== undefined) {
        const before = normalizedHead(beforeRecovery.get(join(this.headRoot, "HEAD")) ?? null);
        headApplied = before === normalizedHead(head.expected) && before !== normalizedHead(head.next) && normalizedHead(readTrimmed(join(this.headRoot, "HEAD"))) === normalizedHead(head.next);
      }
      validate(); preflight?.(); validate();
      const removals = ordered.filter(update => update.next === null && update.expected !== null && !applied.has(update.name));
      if (removals.length > 0) {
        const plan = prepareDestruction(this.root, `ref-retirement:${JSON.stringify(ordered)}`, removals.map(update => ({ path: this.pathFor(update.name) })), false, undefined, false, "eligibility_changed");
        for (const path of plan.paths) plan.remove(path);
        plan.finish();
        for (const update of removals) applied.add(update.name);
      }
      for (const update of ordered) if (update.next !== null && update.next !== update.expected && !applied.has(update.name)) { writeAtomic(this.pathFor(update.name), update.next, validate); applied.add(update.name); }
      if (head?.next !== undefined && normalizedHead(head.next) !== normalizedHead(head.expected) && !headApplied) { writeAtomic(join(this.headRoot, "HEAD"), normalizedHead(head.next)!, validate); headApplied = true; }
      validate();
    } finally {
      for (const lock of held) {
        try { lock.release(); } catch (error) { failure ??= error; }
      }
    }
    if (failure !== undefined) throw failure;
  }

  /**
   * Lists every ref under a prefix, sorted by name.
   *
   * @param prefix - Ref prefix, e.g. {@link BRANCH_PREFIX}.
   * @returns The matching refs and their targets.
   */
  list(prefix: string, strict = false): RefEntry[] {
    const base = join(this.root, ...prefix.split("/").filter(Boolean));
    const found: RefEntry[] = [];
    /** Recursively collect valid refs while ignoring the reserved lock namespace. */
    const walk = (directory: string, observed = false): void => {
      let entries: Dirent[];
      try {
        entries = readdirSync(directory, { withFileTypes: true });
      } catch (error) {
        if (strict && (observed || (error as NodeJS.ErrnoException).code !== "ENOENT")) throw new VerificationRefusal("integrity", "ref_io", "The reference namespace could not be completely read.");
        return;
      }
      for (const entry of entries) {
        if (entry.name.endsWith(".lock")) continue;
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
          walk(path, true);
          continue;
        }
        let value: string | null;
        if (strict) {
          if (!entry.isFile()) throw new VerificationRefusal("integrity", "ref_type", "A reference is not a regular file.");
          try { value = readRegularText(path, lstatSync(path, { bigint: true })).trim(); } catch { throw new VerificationRefusal("integrity", "ref_io", "A reference disappeared or could not be read."); }
          if (!isObjectId(value)) throw new VerificationRefusal("integrity", "ref_decode", "A reference does not contain a complete object identity.");
        } else { try { value = readTrimmed(path); } catch { continue; } }
        if (value === null || !isObjectId(value)) continue;
        const relative = path.slice(base.length + 1).split(sep).join(posix.sep);
        found.push({ name: `${prefix}${relative}`, target: value });
      }
    };
    walk(base);
    return found.sort((left, right) => compareByteOrder(left.name, right.name));
  }

  /**
   * Reads HEAD's raw contents.
   *
   * Unparsed, because HEAD's two forms — `ref: refs/heads/x` and a bare object id —
   * are not interchangeable and the operation log has to record whichever one was
   * there in order to put it back. A parsed form would lose the distinction between
   * "attached to a branch that happens to be at commit C" and "detached at C".
   *
   * @returns HEAD's trimmed contents.
   * @throws ObjectStoreError When HEAD is absent.
   */
  rawHead(): string {
    const raw = readTrimmed(join(this.headRoot, "HEAD"));
    if (raw === null) {
      throw new ObjectStoreError("corrupt_head", "HEAD is missing. This directory is not an initialised repository.");
    }
    return raw;
  }

  /**
   * Reads HEAD.
   *
   * An unborn branch — HEAD naming a ref that does not exist yet — is a real and
   * expected state, not an error: it is what a freshly initialised repository
   * looks like before its first commit.
   *
   * @returns What HEAD points at.
   * @throws ObjectStoreError When HEAD is absent or holds neither a symbolic ref
   *   nor an object id.
   */
  readHead(): HeadState {
    const raw = this.rawHead();
    if (raw.startsWith("ref: ")) {
      const ref = raw.slice(5).trim();
      assertRefName(ref);
      return { kind: "branch", ref, target: this.read(ref) };
    }
    if (!isObjectId(raw)) {
      throw new ObjectStoreError("corrupt_head", `HEAD holds "${raw}", which is neither a symbolic ref nor an object id.`);
    }
    return { kind: "detached", target: raw };
  }

  /**
   * Points HEAD at a branch, whether or not that branch exists yet.
   *
   * @param ref - Full branch ref name.
   * @param expected - Optional literal HEAD guard, checked after prior publication recovery.
   */
  setHeadToRef(ref: string, expected?: string): void {
    assertRefName(ref);
    if (expected !== undefined) { this.transaction([], undefined, { expected, next: `ref: ${ref}` }); return; }
    writeAtomic(join(this.headRoot, "HEAD"), `ref: ${ref}`);
  }

  /**
   * Points HEAD directly at a commit, detaching it from any branch.
   *
   * @param target - The commit id.
   * @param expected - Optional literal HEAD guard, checked after prior publication recovery.
   * @throws ObjectStoreError When the id is malformed.
   */
  setHeadDetached(target: ObjectId, expected?: string): void {
    if (!isObjectId(target)) {
      throw new ObjectStoreError("invalid_object_id", `"${target}" is not a valid object id.`);
    }
    if (expected !== undefined) { this.transaction([], undefined, { expected, next: target }); return; }
    writeAtomic(join(this.headRoot, "HEAD"), target);
  }

  /**
   * Resolves HEAD to a commit.
   *
   * @returns The commit HEAD names, or null on an unborn branch.
   */
  resolveHead(): ObjectId | null {
    return this.readHead().target;
  }
}
