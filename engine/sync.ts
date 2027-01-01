import { durability } from "./durability.ts";
import { sharedConfig } from "./config.ts";
import { join } from "node:path";
import { readCommit } from "./model.ts";
import { historyOptions, type HistoryOptions } from "./partial.ts";
import { writePrivateJson } from "./composition.ts";
import { remoteLeaseProofs } from "./lease-workflows.ts";
import type { LeaseProof } from "./publication-leases.ts";
// Fetch, push and clone.
//
// Everything here is stated in terms of reachability and ref identity, never in
// terms of where the other repository is. That is not tidiness for its own sake:
// the properties these operations have to hold — that a fetch cannot move a local
// branch, that a push cannot discard a commit the remote has, that a clone means
// the same thing as its source — are properties of the algorithm, and writing them
// against a transport keeps them true for whatever transport arrives later.

import { existsSync, mkdirSync, } from "node:fs";

import { exportBundle, importBundleObjects, serializeBundle } from "./bundle.ts";
import { isAncestor } from "./merge.ts";
import type { ObjectId } from "./objects.ts";
import { ObjectStoreError } from "./objects.ts";
import type { RefTransition } from "./oplog.ts";
import { BRANCH_PREFIX, TAG_PREFIX } from "./refs.ts";
import { environmentToken, redactRemoteUrl } from "./credentials.ts";
import { REMOTE_PREFIX, trackingRef } from "./remotes.ts";
import { DEFAULT_BRANCH, Repository } from "./repo.ts";
import {
  assertCompatiblePeer,
  type Advertisement,
  type PushUpdate,
  type Transport,
  openTransport,
  resolveRemoteLocation,
} from "./transport.ts";

/** Remote identity, tracking movements, tag conflicts, transferred objects, and no-op state from a fetch. */
export interface FetchReport {
  /** The remote that was contacted. */
  readonly remote: string;
  /** Where it lives. */
  readonly url: string;
  /** Tracking refs and tags that moved. */
  readonly updated: readonly RefTransition[];
  /**
   * Tags the remote publishes at a value the local repository already uses that
   * name for. Reported rather than moved: a tag is meant to name one immutable
   * point, and re-pointing one silently would change what every existing reference
   * to it resolves to.
   */
  readonly conflictingTags: readonly string[];
  /** Objects transferred and stored. */
  readonly added: readonly ObjectId[];
  /** True when fetch changes no eligible refs, stored objects or exchanged denial metadata. */
  readonly upToDate: boolean;
}

/** Remote identity, published ref movements, stored objects, and no-op state from a push. */
export interface PushReport {
  /** The remote that was written to. */
  readonly remote: string;
  /** Where it lives. */
  readonly url: string;
  /** Refs that moved on the remote. */
  readonly updated: readonly RefTransition[];
  /** Objects the remote did not hold and therefore stored. */
  readonly added: readonly ObjectId[];
  /** True when every named branch was already at the pushed commit. */
  readonly upToDate: boolean;
}

/** New working-tree location, origin, checked-out branch, and initial transfer evidence from cloning. */
export interface CloneReport {
  /** Absolute path to the new working tree. */
  readonly root: string;
  /** Where it was cloned from. */
  readonly url: string;
  /** The branch checked out, or null when the source had no branch to check out. */
  readonly branch: string | null;
  /** What the clone's initial fetch transferred. */
  readonly fetched: FetchReport;
}

/**
 * Every commit the local repository can offer a remote as already held.
 *
 * Branches, tags and the tracking refs of every remote, because history arrives
 * from all three and any of them can be the boundary that makes a transfer small.
 * A repository that has fetched a large branch from one remote and is now fetching
 * an overlapping branch from another should send the first remote's tip as a
 * candidate; without tracking refs in this set it would re-download history it
 * already has under a name it simply did not think to mention.
 *
 * @param repository - The repository doing the fetching.
 * @returns Candidate commit ids, deduplicated.
 */
function localTips(repository: Repository): ObjectId[] {
  const tips = new Set<ObjectId>();
  for (const prefix of [BRANCH_PREFIX, TAG_PREFIX, REMOTE_PREFIX]) {
    for (const entry of repository.refs.list(prefix)) tips.add(entry.target);
  }
  return [...tips];
}

/**
 * Where a remote's ref should land locally.
 *
 * Branches land under `refs/remotes/`, never in the local branch namespace. Tags
 * keep their own name because a tag identifies a point in history rather than one
 * repository's opinion about a line of work.
 *
 * @param remote - The remote's name.
 * @param name - Full ref name as the remote publishes it.
 * @returns The local ref name, or null for a ref kind that is not fetched.
 */
function localNameFor(remote: string, name: string): string | null {
  if (name.startsWith(BRANCH_PREFIX)) return trackingRef(remote, name.slice(BRANCH_PREFIX.length));
  if (name.startsWith(TAG_PREFIX)) return name;
  return null;
}

/**
 * Fetches from a named remote onto tracking refs.
 *
 * No local branch is touched. That is the entire reason fetch does not simply
 * import the bundle the remote sends: a bundle names refs as the sender knows
 * them, and importing one would move the receiver's `main` onto the sender's
 * `main` — discarding the receiving agent's commits with nothing in the output
 * saying it happened.
 *
 * @param repository - Repository to fetch into.
 * @param remoteName - Which configured remote to contact.
 * @param now - Timestamp for the operation log entry.
 * @param transport - Transport to use. Defaults to one opened from the remote's URL.
 * @returns What moved and what was transferred.
 * @throws ObjectStoreError When the remote is not configured or cannot be reached.
 */
export async function fetchFrom(
  repository: Repository,
  remoteName: string,
  now: Date,
  transport?: Transport,
  options?: HistoryOptions,
): Promise<FetchReport> {
  return fetchRemote(repository, remoteName, now, transport, options);
}

/** Reuse the clone handshake so configuration and fetched refs come from one advertisement. */
async function fetchRemote(
  repository: Repository,
  remoteName: string,
  now: Date,
  transport?: Transport,
  options?: HistoryOptions,
  advertised?: Advertisement,
): Promise<FetchReport> {
  if (options !== undefined) historyOptions(options);
  const existingPromises = repository.objects.partialState();
  if (options?.filter !== undefined && existingPromises !== null && existingPromises.remote !== remoteName && existingPromises.promised.some(/** A source change is safe once every previous promise has been fulfilled. */ (id) => !repository.objects.has(id))) throw new ObjectStoreError("promisor_conflict", "Fetch complete history from the current promisor before changing blob-filtered sources.");
  const remote = repository.remotes.require(remoteName);
  const wire = transport ?? openTransport(remote.url, repository.root, /^https?:/i.test(remote.url) ? repository.remotes.token(remoteName) : null);
  // The handshake runs before anything else: an incompatible peer must be
  // refused while nothing has moved, not after a bundle has been transferred.
  const advertisement = advertised ?? await wire.advertise();
  assertCompatiblePeer(advertisement);
  const partial = options !== undefined || repository.objects.partialState() !== null;
  if (options !== undefined && !advertisement.capabilities.includes("partial-history")) throw new ObjectStoreError("incompatible_peer", "The peer does not support bounded history.");

  const wanted: { remoteRef: string; localRef: string; target: ObjectId; before: ObjectId | null }[] = [];
  const conflictingTags: string[] = [];
  for (const entry of advertisement.refs) {
    const localRef = localNameFor(remoteName, entry.name);
    if (localRef === null) continue;
    const before = repository.refs.read(localRef);
    if (before === entry.target && !partial) continue;
    if (before !== null && before !== entry.target && entry.name.startsWith(TAG_PREFIX)) {
      conflictingTags.push(entry.name.slice(TAG_PREFIX.length));
      continue;
    }
    wanted.push({ remoteRef: entry.name, localRef, target: entry.target, before });
  }

  if (wanted.length === 0) {
    // Empty legacy fetch means ALL refs, so it cannot express metadata-only exchange.
    const eligible = advertisement.refs.filter((entry) => localNameFor(remoteName, entry.name) !== null
      && (!entry.name.startsWith(TAG_PREFIX) || !conflictingTags.includes(entry.name.slice(TAG_PREFIX.length)))).map((entry) => entry.name);
    const haves = localTips(repository);
    let metadata: Buffer | undefined;
    if (wire.fetchObjects !== undefined && advertisement.capabilities.includes("object-fetch")) metadata = await wire.fetchObjects([]);
    else if (eligible.length > 0) metadata = await wire.fetch(eligible, haves);
    return repository.objects.withWriteLock(/** Even a peer without eligible transfer refs must validate held closure and local audits. */ () => {
      const beforeDenials = repository.objects.denials().length;
      const bytes = metadata ?? serializeBundle(repository.objects, { refs: {}, prerequisites: [], objects: [] });
      const { added } = importBundleObjects(repository.objects, bytes, haves);
      const changed = added.length > 0 || repository.objects.denials().length !== beforeDenials;
      return { remote: remoteName, url: remote.url, updated: [], conflictingTags, added, upToDate: !changed };
    });
  }

  const bundle = await wire.fetch(wanted.map((item) => item.remoteRef), partial ? [] : localTips(repository), options);
  return repository.objects.withWriteLock(/** Validate all advertised roots and publish their tracking refs within one erasure lease. */ () => {
    const previous = repository.objects.partialState();
    const outstanding = previous?.promised.filter(/** Preserve the source of any payload not yet held. */ (id) => !repository.objects.has(id)) ?? [];
    const { added, header } = importBundleObjects(repository.objects, bundle, wanted.map((item) => item.target), partial);
    if (partial) {
      const shallow = [...new Set([...(previous?.shallow ?? []), ...(header.shallow ?? [])])].filter(/** Remove a boundary only when every parent has actually arrived. */ (id) => readCommit(repository.objects, id).parents.some(/** Presence establishes a safely deepen-able boundary. */ (parent) => !repository.objects.has(parent)));
      const promised = [...new Set([...outstanding, ...(header.promised ?? [])])].filter(/** A payload that arrived in this or an earlier import is no longer omitted. */ (id) => !repository.objects.has(id));
      const partialPath = join(repository.instanceLink?.controlDirectory ?? repository.controlDirectory, "partial.json");
      if (shallow.length === 0 && promised.length === 0) {
        // Complete history ends partial mode: a retained empty file would pin
        // every later unchanged fetch to whole-history transfer without haves.
        durability.remove(partialPath, { force: true });
      } else {
        writePrivateJson(partialPath, { remote: outstanding.length > 0 ? previous!.remote : remoteName, shallow, promised });
      }
    }

    repository.refs.transaction(wanted.map((item) => ({
      name: item.localRef,
      expected: item.before,
      next: item.target,
    })));
    const updated: RefTransition[] = wanted.map((item) => ({
      ref: item.localRef,
      before: item.before,
      after: item.target,
    }));
    repository.operations.append(
      "fetch",
      `Fetched ${updated.length} ref(s) from ${remoteName}.`,
      updated,
      now,
    );
    return { remote: remoteName, url: remote.url, updated, conflictingTags, added, upToDate: false };
  });
}

/**
 * Pushes local branches to a named remote.
 *
 * The remote decides whether each move is allowed; this side's job is to send
 * enough history for the decision to be answerable and to report the value it
 * observed so a concurrent pusher cannot be overwritten. Tracking refs are
 * advanced only after the remote has accepted, so a refused push leaves no local
 * trace suggesting it landed, and a tracking ref that another operation advanced
 * while the answer was in flight is never moved backward: the push compares
 * against the values it captured before sending and lands only what still holds
 * them, or what the pushed commit descends from.
 *
 * @param repository - Repository to push from.
 * @param remoteName - Which configured remote to write to.
 * @param branches - Branch names to push. Empty pushes the branch HEAD is on.
 * @param force - Whether to allow discarding commits the remote has.
 * @param now - Timestamp for the operation log entries.
 * @param transport - Transport to use. Defaults to one opened from the remote's URL.
 * @returns What moved on the remote and what was transferred.
 * @throws ObjectStoreError When a named branch does not exist, HEAD is detached and
 *   no branch was named, or the remote refuses a move.
 */
export async function pushTo(
  repository: Repository,
  remoteName: string,
  branches: readonly string[],
  force: boolean,
  now: Date,
  transport?: Transport,
  proofs: readonly LeaseProof[] = remoteLeaseProofs(repository, remoteName),
): Promise<PushReport> {
  const remote = repository.remotes.require(remoteName);
  const wire = transport ?? openTransport(remote.url, repository.root, /^https?:/i.test(remote.url) ? repository.remotes.token(remoteName) : null);

  // Deduplicated here rather than left to the remote. A repeated name produces two
  // updates for one ref, and the receiving transaction rejects that as
  // `duplicate_ref_update` — a failure that names a ref transaction after a bundle
  // has already been built and transferred, rather than the repeated argument that
  // caused it.
  let names = [...new Set(branches)];
  if (names.length === 0) {
    const head = repository.refs.readHead();
    if (head.kind !== "branch") {
      throw new ObjectStoreError(
        "detached_head",
        "HEAD is not on a branch, so there is no branch to push. Name the branches to push, or switch to one.",
      );
    }
    names = [head.ref.slice(BRANCH_PREFIX.length)];
  }

  // Same handshake discipline as fetch: capabilities and format are agreed
  // before any history is serialized for the wire.
  const advertisement = await wire.advertise();
  assertCompatiblePeer(advertisement);
  const remoteRefs = new Map(advertisement.refs.map((entry) => [entry.name, entry.target]));
  const updates: PushUpdate[] = [];
  for (const name of names) {
    const localRef = `${BRANCH_PREFIX}${name}`;
    const target = repository.refs.read(localRef);
    if (target === null) throw new ObjectStoreError("unknown_branch", `No branch named ${name} to push.`);
    const expected = remoteRefs.get(localRef) ?? null;
    if (expected === target) continue;
    updates.push({ ref: localRef, expected, next: target });
  }

  if (updates.length === 0) {
    return { remote: remoteName, url: remote.url, updated: [], added: [], upToDate: true };
  }

  // Everything the remote already advertises and this repository can walk is an
  // exclusion boundary. A tip the remote has and this side does not is skipped
  // rather than sent as a boundary: `exportBundle` walks from each boundary, so
  // naming an absent commit fails the export outright.
  const since = [...remoteRefs.values()].filter((id) => repository.objects.has(id));
  const bundle = exportBundle(repository.objects, repository.refs, updates.map((update) => update.ref), since);
  // The tracking refs are captured *before* the push leaves. The remote may take
  // an arbitrarily long time to answer — over HTTP its response can be delayed
  // well past its acceptance — and everything this repository learns in the
  // meantime belongs to the operation that learned it. Comparing against the
  // value observed at send time is what keeps a late answer from overwriting a
  // newer tip another fetch or push recorded while this wire was busy: the remote
  // can accept commit A, accept commit B on top of it, and only then answer A.
  const captured = updates.map((update) => {
    const name = trackingRef(remoteName, update.ref.slice(BRANCH_PREFIX.length));
    return { name, before: repository.refs.read(name), next: update.next };
  });
  const receipt = await wire.push(bundle, updates, force, now, proofs);

  // The remote accepted, so its branches are now where this side just put them and
  // the tracking refs can say so without another round trip — but only when
  // nothing newer arrived in the meantime. A tracking ref that still holds its
  // captured value moves as this push owns it; one that already holds the pushed
  // commit needs nothing; one that moved forward to an ancestor of the pushed
  // commit is advanced, not overwritten. Anything else — a newer tip, or a value
  // this push cannot prove it is ahead of — is left exactly where the other
  // operation put it, because writing this push's commit over it would move the
  // tracking ref backward while the remote itself has moved on.
  const tracking = captured.flatMap((entry) => {
    const current = repository.refs.read(entry.name);
    if (current === entry.before) return [{ name: entry.name, expected: current, next: entry.next }];
    if (current === entry.next) return [];
    if (current === null || isAncestor(repository.objects, current, entry.next)) {
      return [{ name: entry.name, expected: current, next: entry.next }];
    }
    return [];
  });
  repository.refs.transaction(tracking);
  const updated: RefTransition[] = updates.map((update) => ({
    ref: update.ref,
    before: update.expected,
    after: update.next,
  }));
  repository.operations.append(
    "push",
    `Pushed ${updated.length} branch(es) to ${remoteName}${force ? " (forced)" : ""}.`,
    tracking.map((entry) => ({ ref: entry.name, before: entry.expected, after: entry.next })),
    now,
  );
  return { remote: remoteName, url: remote.url, updated, added: receipt.added, upToDate: false };
}

/**
 * Creates a repository from a remote one.
 *
 * The source's record configuration is adopted before any object is written. A
 * clone that started from the defaults would store the same paths as blobs rather
 * than records and merge them by line, so the two repositories would share commit
 * ids while disagreeing about what those commits contain — a divergence no later
 * command could detect, because both would be internally consistent.
 *
 * A relative `url` is resolved once, against `base`, and the *resolved* location is
 * what the new repository records as the remote. Recording it as typed would leave
 * the clone holding a path relative to its own root: cloning `../source` into
 * `work/clone` would record a remote that the clone's own later fetch resolves to
 * `work/source` — a directory that has nothing to do with where it came from.
 *
 * @param url - Where to clone from.
 * @param root - Absolute path for the new working tree.
 * @param now - Timestamp for the operation log entries.
 * @param remoteName - Name to register the source under.
 * @param base - Directory a relative `url` is resolved against.
 * @param transport - Transport to use. Defaults to one opened from `url`.
 * @returns The new repository's location, the branch checked out, and the fetch.
 * @throws ObjectStoreError When `root` already holds a repository, or the source
 *   cannot be reached.
 */
export async function cloneFrom(
  url: string,
  root: string,
  now: Date,
  remoteName = "origin",
  base: string = process.cwd(),
  transport?: Transport,
  options?: HistoryOptions,
): Promise<CloneReport> {
  if (options !== undefined) historyOptions(options);
  const location = resolveRemoteLocation(url, base);
  const wire = transport ?? openTransport(url, base, environmentToken(remoteName, null) ?? undefined);
  // Refusing an incompatible source here means before the destination
  // directory is created, so a failed clone is still just a retry away.
  const advertisement = await wire.advertise();
  assertCompatiblePeer(advertisement);
  const branch = advertisement.head === null || !advertisement.head.startsWith(BRANCH_PREFIX)
    ? null
    : advertisement.head.slice(BRANCH_PREFIX.length);
  // Anything created from here on is this function's to undo. A destination left
  // holding an initialised repository with a remote and no history fails a retry
  // with `already_initialised`, which names the retry as the problem and leaves the
  // agent to delete the directory by hand before it can try again.
  const preexisting = existsSync(root);
  mkdirSync(root, { recursive: true });
  const repository = Repository.init(root, branch ?? DEFAULT_BRANCH, sharedConfig(advertisement.config));
  let fetched: FetchReport;
  try {
    if (advertisement.repositoryId !== undefined) repository.objects.adoptIdentity(advertisement.repositoryId);
    repository.remotes.add(remoteName, location);
    fetched = await fetchRemote(repository, remoteName, now, wire, options, advertisement);
  } catch (error) {
    durability.remove(preexisting ? repository.controlDirectory : root, { recursive: true, force: true });
    throw error;
  }

  if (branch === null) return { root, url: redactRemoteUrl(url), branch: null, fetched };
  const tracked = repository.refs.read(trackingRef(remoteName, branch));
  // A source whose HEAD names a branch that has no commits yet is a legitimate
  // state — `init` then nothing. The clone reproduces it as an unborn branch
  // rather than failing, so cloning an empty repository is how you start working
  // in one rather than an error to work around.
  if (tracked === null) return { root, url: redactRemoteUrl(url), branch: null, fetched };
  repository.createBranch(branch, tracked, now);
  // HEAD already names this branch, so the switch is a materialization rather than
  // a move. It goes through `switchTo` anyway to keep one code path responsible for
  // writing a tree into a working directory.
  repository.switchTo(branch, now);
  return { root, url: redactRemoteUrl(url), branch, fetched };
}
