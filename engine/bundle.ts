// Bundles: a set of commits, everything they reach, and the refs that name them.
//
// This is what makes the system distributed rather than local. There is no
// network protocol here on purpose — a file that can be copied, attached, or
// piped is the transport an agent already has, and it works identically between
// two directories on one host, between a job and its runner, and across a review.
//
// Import verifies every object against its own id before storing it. A bundle
// arrives from outside, so treating its claims about what an object is called as
// trustworthy would let a malformed or tampered bundle put content into the store
// under a name that does not describe it — after which every identity check in
// the system is reasoning about a lie.

import { readRegularFile } from "./regular-file.ts";
import { realpathSync } from "node:fs";
import { decodeConflict, conflictReferences } from "./conflicts.ts";
import { historyOptions, omissionIds, type HistoryOptions } from "./partial.ts";

import { compareByteOrder, decodeCommit, decodeSeries, decodeTree, decodeManifest, readCommit, readTree } from "./model.ts";
import {
  type ObjectId,
  type ObjectType,
  OBJECT_TYPES,
  type ObjectStore,
  ObjectStoreError,
  hashObject,
  isObjectId,
} from "./objects.ts";
import { assertArrivalsAllowed, validateDenials, type ErasureDenial } from "./lifecycle.ts";
import { requireClosure, retainPublicationClosure, type ClosureMetadata } from "./closure.ts";
import { reachable } from "./merge.ts";
import { BRANCH_PREFIX, type RefStore, TAG_PREFIX } from "./refs.ts";

/** Format marker written as a bundle's first line. */
export const BUNDLE_FORMAT = "pmvcs-bundle-1";

/** Canonical inventory of refs, prerequisites, and object payloads serialized into one transport-neutral archive. */
export interface BundleContents {
  /** Explicit cut commits and blob-only promises; accepted only by opt-in fetch. */
  readonly shallow?: readonly ObjectId[];
  readonly promised?: readonly ObjectId[];
  /** Optional clone identity, absent in deterministic standalone object archives. */
  readonly identity?: string;
  /** Typed intentional absence; importing this never grants authority to erase held bytes. */
  readonly denials?: readonly ErasureDenial[];
  /** Ref name to commit id, for the refs the bundle advertises. */
  readonly refs: Readonly<Record<string, ObjectId>>;
  /** Commits the bundle expects the receiver to already have. */
  readonly prerequisites: readonly ObjectId[];
  /** Object ids the bundle carries, sorted. */
  readonly objects: readonly ObjectId[];
}

/** Verified object-store additions, existing objects, and advertised refs produced by importing an archive. */
export interface ImportReport {
  /** Objects newly written to the store. */
  readonly added: readonly ObjectId[];
  /** Objects the store already had. */
  readonly skipped: readonly ObjectId[];
  /** Refs the bundle advertised and their targets. */
  readonly refs: Readonly<Record<string, ObjectId>>;
}

/** One line of a bundle body. */
interface BundleLine {
  readonly type: ObjectType;
  readonly id: ObjectId;
  readonly payload: Buffer;
}

/**
 * Collects every object a commit reaches: its tree, that tree's subtrees, and
 * every blob or record in them.
 *
 * Subtrees are collected as well as leaves. A bundle missing an intermediate
 * tree imports commits whose trees cannot be read — valid-looking history that
 * fails only when someone tries to check it out.
 *
 * @param store - Object store holding the commits.
 * @param commits - Commits to close over.
 * @returns Every reachable object id, commits included.
 */
export function collectCommitObjects(store: ObjectStore, commits: readonly ObjectId[]): Set<ObjectId> {
  const objects = new Set<ObjectId>();
  /** Include all bounded manifest descendants and blobs in an export closure. */
  const walkPayload = (id: ObjectId): void => {
    if (objects.has(id)) return;
    objects.add(id);
    const node = store.readIfType(id, "manifest", ["conflict"]);
    if (node?.type === "conflict") {
      for (const side of conflictReferences(decodeConflict(node.payload))) walkPayload(side);
    } else if (node !== undefined) {
      const manifest = decodeManifest(node.payload);
      for (const entry of manifest.pages ?? manifest.fragments) walkPayload(entry.id);
    }
  };
  /** Add a tree and every descendant tree or leaf object without revisiting shared subtrees. */
  const walkTree = (treeIdentifier: ObjectId): void => {
    if (objects.has(treeIdentifier)) return;
    objects.add(treeIdentifier);
    for (const entry of readTree(store, treeIdentifier)) {
      if (entry.mode === "40000") walkTree(entry.id);
      else {
        if (store.denial(entry.id) !== undefined) continue;
        walkPayload(entry.id);
        for (const conflict of entry.conflicts ?? []) walkPayload(conflict);
      }
    }
  };
  for (const commitId of commits) {
    objects.add(commitId);
    walkTree(readCommit(store, commitId).tree);
  }
  return objects;
}

/**
 * What {@link importBundleObjects} stored, before any ref is published.
 */
export interface ObjectImportReport {
  /** Receiver-validated structure reusable under the same uninterrupted store write lease. */
  readonly metadata: ClosureMetadata;
  /** The bundle's validated header. */
  readonly header: BundleContents;
  /** Objects newly written to the store. */
  readonly added: readonly ObjectId[];
  /** Objects the store already had. */
  readonly skipped: readonly ObjectId[];
}

/**
 * Serializes a bundle header and its objects into the canonical bundle format.
 *
 * Shared by {@link exportBundle} and the series export in `engine/series.ts` so the
 * wire format is defined once rather than duplicated across every producer.
 *
 * @param store - Object store holding every object in the header's object list.
 * @param header - The validated bundle header.
 * @param metadata - Carry repository identity and erasure metadata; false for independently authorized closed archives.
 * @returns The bundle bytes.
 */
export function serializeBundle(store: ObjectStore, header: BundleContents, metadata = true): Buffer {
  const objects = header.objects.filter(/** Typed absence is transferred as audit metadata, never payload. */ (id) => store.denial(id) === undefined);
  const denials = store.denials();
  if (denials.some(/** Incomplete physical deletion cannot be exported as a successful terminal state. */ (denial) => denial.pending)) throw new ObjectStoreError("erasure_incomplete", "Finish erasure cleanup before exporting history.");
  const identity = store.recordedIdentity();
  const enriched: BundleContents = { ...header, objects,
    ...(!metadata || identity === undefined ? {} : { identity }), ...(!metadata || denials.length === 0 ? {} : { denials }) };
  const lines = [BUNDLE_FORMAT, JSON.stringify(enriched)];
  for (const id of objects) {
    const object = store.read(id);
    // base64 rather than raw bytes so the whole bundle stays a text file that
    // survives being pasted, attached, or stored in a field that assumes UTF-8.
    lines.push(`${object.type} ${id} ${object.payload.toString("base64")}`);
  }
  return Buffer.from(`${lines.join("\n")}\n`, "utf8");
}

/**
 * Exports refs and their history as a bundle file.
 *
 * @param store - Object store to read from.
 * @param refs - Ref store naming what to export.
 * @param refNames - Full ref names to include. Empty exports every branch and tag.
 * @param since - Commits the receiver already has; their history is excluded and
 *   recorded as a prerequisite instead, which is what keeps an incremental bundle
 *   small.
 * @returns The bundle's bytes.
 * @throws ObjectStoreError When a named ref does not exist.
 */
export function exportBundle(
  store: ObjectStore,
  refs: RefStore,
  refNames: readonly string[],
  since: readonly ObjectId[] = [],
): Buffer {
  const selected: Record<string, ObjectId> = {};
  const names = refNames.length > 0
    ? refNames
    : [...refs.list(BRANCH_PREFIX), ...refs.list(TAG_PREFIX)].map((entry) => entry.name);
  for (const name of names) {
    const target = refs.read(name);
    if (target === null) throw new ObjectStoreError("unknown_ref", `No ref named ${name} to export.`);
    selected[name] = target;
  }

  const excluded = new Set<ObjectId>();
  for (const boundary of since) {
    for (const id of reachable(store, boundary)) excluded.add(id);
  }
  const commits = new Set<ObjectId>();
  for (const target of Object.values(selected)) {
    for (const id of reachable(store, target)) {
      if (!excluded.has(id)) commits.add(id);
    }
  }

  const objects = [...collectCommitObjects(store, [...commits])].sort(compareByteOrder);
  const header: BundleContents = {
    refs: selected,
    prerequisites: [...since].sort(compareByteOrder),
    objects,
  };
  return serializeBundle(store, header);
}

/** Export bounded commits plus complete trees/manifests, omitting only verified blob payloads. */
export function exportPartialBundle(store: ObjectStore, refs: RefStore, names: readonly string[], options: HistoryOptions): Buffer {
  historyOptions(options);
  const selected: Record<string, ObjectId> = {};
  const requested = names.length > 0 ? names : [...refs.list(BRANCH_PREFIX), ...refs.list(TAG_PREFIX)].map(/** Empty selection retains the transport convention of every branch and tag. */ (entry) => entry.name);
  for (const name of requested) {
    const target = refs.read(name);
    if (target === null) throw new ObjectStoreError("unknown_ref", "Partial fetch ref is absent.");
    selected[name] = target;
  }
  const distances = new Map<ObjectId, number>();
  const queue = Object.values(selected).map(/** Depth starts at one for each advertised tip. */ (id) => ({ id, depth: 1 }));
  for (let offset = 0; offset < queue.length; offset++) {
    const { id, depth } = queue[offset];
    if (distances.has(id)) continue;
    distances.set(id, depth);
    const commit = readCommit(store, id);
    if (options.depth === undefined || depth < options.depth) for (const parent of commit.parents) queue.push({ id: parent, depth: depth + 1 });
  }
  const shallow = [...distances.keys()].filter(/** A boundary is explicit only when at least one parent lies outside the selected history. */ (id) => readCommit(store, id).parents.some(/** Preserve shared ancestry already included by another tip. */ (parent) => !distances.has(parent)));
  const all = collectCommitObjects(store, [...distances.keys()]);
  const promisedBySource = new Set(store.partialState()?.promised ?? []);
  const promised: ObjectId[] = [];
  const objects: ObjectId[] = [];
  for (const id of all) {
    // A source that is itself a filtered clone promises ids it does not hold:
    // exporting them as objects would hydrate them through the source's own
    // promisor and transfer payloads the filter omits, while a truly absent,
    // unpromised id still refuses below rather than exporting a hole.
    if (options.filter === "blob:none" && (store.readIfType(id, "blob") !== undefined || promisedBySource.has(id))) promised.push(id);
    else objects.push(id);
  }
  return serializeBundle(store, { refs: selected, prerequisites: [], objects: objects.sort(compareByteOrder), shallow: shallow.sort(compareByteOrder), promised: promised.sort(compareByteOrder) });
}

/**
 * Parses a bundle without storing anything.
 *
 * @param bytes - The bundle's contents.
 * @returns Its header and its object lines.
 * @throws ObjectStoreError When the format marker, header, or any object line is
 *   malformed, or an object's bytes do not hash to the id it is filed under.
 */
export function parseBundle(bytes: Buffer): { header: BundleContents; lines: BundleLine[] } {
  const text = bytes.toString("utf8");
  const rawLines = text.split("\n").filter((line) => line.length > 0);
  if (rawLines[0] !== BUNDLE_FORMAT) {
    throw new ObjectStoreError("bad_bundle", `Bundle does not start with the ${BUNDLE_FORMAT} marker.`);
  }
  let header: BundleContents;
  try {
    header = JSON.parse(rawLines[1] ?? "") as BundleContents;
  } catch {
    throw new ObjectStoreError("bad_bundle", "Bundle header is not valid JSON.");
  }
  // A bundle is untrusted input, so the header is validated as a schema rather than
  // trusted as a type. `typeof null` is "object" and so is an array, so the obvious
  // shape check admitted `{"refs": null}` and `{"refs": []}` — which then failed
  // downstream as a TypeError from `Object.entries`, reported to the user as a crash
  // rather than as the malformed bundle it is.
  if (header === null || typeof header !== "object" || Array.isArray(header)) {
    throw new ObjectStoreError("bad_bundle", "Bundle header is not a JSON object.");
  }
  if (header.shallow !== undefined) omissionIds(header.shallow);
  if (header.promised !== undefined) omissionIds(header.promised);
  if (header.refs === null || typeof header.refs !== "object" || Array.isArray(header.refs)) {
    throw new ObjectStoreError("bad_bundle", "Bundle header does not describe any refs.");
  }
  for (const [name, target] of Object.entries(header.refs)) {
    if (typeof target !== "string" || !isObjectId(target)) {
      throw new ObjectStoreError("bad_bundle", `Bundle advertises ref ${name} at "${String(target)}", which is not an object id.`);
    }
  }
  if (header.prerequisites !== undefined) {
    if (!Array.isArray(header.prerequisites)) {
      throw new ObjectStoreError("bad_bundle", "Bundle prerequisites are not a list.");
    }
    for (const id of header.prerequisites) {
      if (typeof id !== "string" || !isObjectId(id)) {
        throw new ObjectStoreError("bad_bundle", `Bundle declares prerequisite "${String(id)}", which is not an object id.`);
      }
    }
  }
  if (header.identity !== undefined && (typeof header.identity !== "string" || !/^[0-9a-f]{32}$/.test(header.identity))) throw new ObjectStoreError("bad_bundle", "Bundle identity is invalid.");
  if (header.denials !== undefined) validateDenials(header.denials);
  const lines: BundleLine[] = [];
  for (const raw of rawLines.slice(2)) {
    const parts = raw.split(" ");
    if (parts.length !== 3) {
      throw new ObjectStoreError("bad_bundle", `Bundle object line "${raw.slice(0, 40)}" is not three fields.`);
    }
    const [type, id, encoded] = parts;
    if (!(OBJECT_TYPES as readonly string[]).includes(type)) {
      throw new ObjectStoreError("bad_bundle", `Bundle declares unknown object type "${type}".`);
    }
    if (!isObjectId(id)) {
      throw new ObjectStoreError("bad_bundle", `Bundle declares "${id}" as an object id.`);
    }
    const payload = Buffer.from(encoded, "base64");
    const actual = hashObject(type as ObjectType, payload);
    if (actual !== id) {
      throw new ObjectStoreError(
        "bad_bundle",
        `Bundle files an object under ${id} whose content hashes to ${actual}.`,
      );
    }
    lines.push({ type: type as ObjectType, id, payload });
  }
  return { header, lines };
}

/**
 * Stores a bundle's objects without publishing any of the refs it advertises.
 *
 * Fetch needs exactly this half. A bundle names the refs as the *sender* knows
 * them, so importing one wholesale into a repository that already has a branch of
 * the same name moves that branch onto the sender's tip — discarding whatever the
 * receiving agent committed there, which is the single loss this package exists to
 * prevent. A fetch therefore takes the objects here and publishes them under
 * `refs/remotes/` itself.
 *
 * Prerequisites are checked before anything is written, so a bundle that depends
 * on history the receiver does not have fails whole rather than leaving commits
 * whose parents are missing.
 *
 * @param store - Destination object store.
 * @param bytes - The bundle's contents.
 * @param targets - Additional publication roots advertised separately by a transport.
 * @returns The validated header, and which objects were written versus already held.
 * @throws ObjectStoreError When a prerequisite commit is absent, or the bundle is
 *   malformed.
 */
export function importBundleObjects(store: ObjectStore, bytes: Buffer, targets: readonly ObjectId[] = [], partial = false): ObjectImportReport {
  const parsed = parseBundle(bytes);
  return store.withWriteLock(/** Preflight whole-bundle denial and arrival before the first byte publication. */ () => importPreflighted(store, parsed.header, parsed.lines, targets, partial));
}

/** Import a complete parsed archive while holding its publication lock and preserving local erasure authority. */
function importPreflighted(store: ObjectStore, header: BundleContents, lines: readonly BundleLine[], publicationTargets: readonly ObjectId[], partial: boolean): ObjectImportReport {
  if (!partial && ((header.shallow?.length ?? 0) + (header.promised?.length ?? 0) > 0)) throw new ObjectStoreError("partial_bundle_requires_fetch", "Partial history requires an explicitly bounded fetch.");
  const local = store.denials();
  const received = header.denials ?? [];
  for (const denial of received) {
    if (denial.pending) throw new ObjectStoreError("erasure_incomplete", "Remote cleanup is incomplete.");
    if (denial.tombstone.objects.some(/** Remote metadata cannot authorize physical deletion on this receiver. */ (id) => store.has(id))) throw new ObjectStoreError("remote_erasure_requires_authority", "Received tombstone affects held bytes; locally authorize erasure first.");
    const previous = local.find(/** Conflicting immutable audits require operator reconciliation. */ (entry) => entry.tombstone.fileId === denial.tombstone.fileId);
    if (previous !== undefined && previous.id !== denial.id) throw new ObjectStoreError("tombstone_conflict", "Received FileId tombstone disagrees with local audit metadata.");
  }
  const combined = [...local, ...received.filter(/** Preserve all local denials, including identities omitted by a stale peer. */ (denial) => !local.some(/** Deduplicate identical audit records. */ (entry) => entry.id === denial.id))];
  assertArrivalsAllowed(combined, lines, true);
  const carried = new Set(lines.map((line) => line.id));
  const checked = new Set<ObjectId>();
  for (const line of lines) {
    // Carried bytes were hashed by parsing, but a deduplicated physical copy
    // may have changed. Validate that copy before allowing it to stand in for
    // the arrival; never publish refs over a corrupt held duplicate.
    if (!checked.has(line.id) && store.has(line.id)) { store.read(line.id); checked.add(line.id); }
  }
  const missing = (header.prerequisites ?? []).filter((id) => !carried.has(id) && !store.has(id));
  if (missing.length > 0) {
    throw new ObjectStoreError(
      "missing_prerequisites",
      `The bundle needs commits this repository does not have: ${missing.join(", ")}. `
      + "Import the bundle that carries them first.",
    );
  }
  const targets = [...publicationTargets, ...Object.values(header.refs), ...(header.prerequisites ?? [])];
  for (const line of lines) {
    if (line.type === "commit") targets.push(line.id);
    if (line.type === "series") {
      const series = decodeSeries(line.payload);
      targets.push(series.base, ...series.patches.map(/** Standalone series cannot launder denied structural commits. */ (patch) => patch.commit));
    }
  }
  const metadata = requireClosure(store, targets, lines, combined, lines.filter(/** Standalone tree arrivals must also retain structural closure. */ (line) => line.type === "tree").map(/** Validate trees even when no advertised ref reaches them. */ (line) => line.id), partial ? { shallow: header.shallow ?? [], promised: header.promised ?? [] } : null);
  // Registry validation proves canonical metadata, not physical audit durability.
  // Verify held audits before omitting their rewrite or extending the registry.
  for (const denial of local) store.readTyped(denial.id, "tombstone");
  if (header.identity !== undefined) store.adoptIdentity(header.identity);
  if (combined.length > local.length) store.recordDenials(combined);
  const added: ObjectId[] = [];
  const skipped: ObjectId[] = [];
  for (const line of lines) {
    if (store.has(line.id)) {
      skipped.push(line.id);
      continue;
    }
    added.push(line.id);
  }
  store.accept(lines, true);
  retainPublicationClosure(store, metadata);
  return { header, added, skipped, metadata };
}

/**
 * Imports a bundle into a repository, publishing the refs it advertises.
 *
 * @param store - Destination object store.
 * @param refs - Destination ref store.
 * @param bytes - The bundle's contents.
 * @returns What was added, what was already present, and the refs advertised.
 * @throws ObjectStoreError When a prerequisite commit is absent, the bundle is
 *   malformed, or an advertised ref's history is incomplete.
 */
export function importBundle(store: ObjectStore, refs: RefStore, bytes: Buffer): ImportReport {
  return store.withWriteLock(/** The complete preflight and ref publication share one lease, so no second closure walk is needed. */ () => {
    const { header, added, skipped } = importBundleObjects(store, bytes);
    // One transaction, not a loop of independent swaps: a bundle advertising three
    // refs must not be able to publish two and fail on the third, which would leave
    // the repository advertising a history it did not fully receive.
    refs.transaction(Object.entries(header.refs).map(([name, target]) => ({
      name,
      expected: refs.read(name),
      next: target,
    })));
    return { added, skipped, refs: header.refs };
  });
}


/**
 * Reads a bundle from disk.
 *
 * @param path - Source file.
 * @returns The bundle's contents.
 * @throws ObjectStoreError When the file cannot be read.
 */
export function readBundle(path: string): Buffer {
  try {
    return readRegularFile(realpathSync(path)).content;
  } catch {
    throw new ObjectStoreError("bundle_not_found", `Could not read a bundle at ${path}.`);
  }
}
