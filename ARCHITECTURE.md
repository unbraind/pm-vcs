# pm-vcs architecture

pm-vcs is a **version control system**. Not a porcelain over git, not a merge driver, not a
helper that shells out to `git merge-file` with better arguments. It has its own object
format, its own hashing, its own refs, its own index, its own diff, its own three-way merge,
its own operation log, and its own distribution format. Nothing in `engine/` executes git,
and nothing it writes is readable by git.

This document is the design of that system: what exists, why each decision was made, and what
is still ahead. It is deliberately explicit about status, because a design document that
describes intentions as if they were behaviour is worse than no document.

---

## 1. Why build one

Git is superb at what it was built for: versioning source files, where the meaningful unit of
change is a line of text.

Almost nothing an agent-run project actually cares about is a line of text. A tracker item is
a record — a status, a priority, a set of tags, an owner, an append-only history. Two agents
working one project on two branches routinely touch two *different fields* of one item. That
is not a conflict under any reasonable definition. Whether git can merge it, though, depends
on how many lines apart those fields happen to be serialized: an accident of file format, not
a property of the change.

The ecosystem's existing answer is to bolt merge drivers onto git so `.toon` items and
`.jsonl` history get field-aware handling. It works, pm-cli ships it, and it is the right
answer for repositories that must stay git repositories. But it is a patch over a mismatch.
The storage layer still thinks in lines; every tool downstream must be told not to; and the
guarantee only holds in a checkout where the drivers were installed — which a fresh clone is
not.

pm-vcs removes the mismatch instead. **A record is a first-class object kind alongside blobs,
trees and commits.** Merging two revisions of a record compares fields. Two agents editing two
different fields converge, always, because there is no line merge anywhere in the pipeline to
go wrong.

That is `project management = context management` pushed down into the storage layer. If
context is the thing worth preserving, the system that versions it should understand its
shape.

### What it learns from, and what it refuses to copy

| system | its best idea | what pm-vcs takes | what it rejects |
| --- | --- | --- | --- |
| **git** | content addressing; the commit DAG; the index as an explicit staging surface | all three | the line as the only merge unit; a plumbing surface an agent has to be trained on |
| **Jujutsu** | the operation log; `undo` as a verb; change ids stable across rewrite; automatic descendant rebase | all four | nothing significant — jj is the closest relative |
| **Subversion** | a single monotonic revision number is genuinely easy to talk about | nothing structural | central state; a working copy that cannot function offline |
| **Fossil / Forgejo** | project metadata belongs *inside* the repository, not in a service beside it | the conviction, and then further: metadata is a native object kind, not a table in an attached database | a bundled web application as the primary interface |
| **Epic Games Lore** | binary-first fragments, stable file identity, sparse instances and atomic remote publication | the general-file and scale invariants | its byte format and mandatory centralized authority |
| **kernel lore / git-send-email** | a change under review is transferable without a forge | the patch series as an object kind | email threading as the data model |

The honest summary of pm-vcs's position: **it is jujutsu's model, with records as a native
object kind, and with the forge's data folded into the repository rather than sitting beside
it.**

### What it is explicitly not

- **Not git-compatible.** Object ids are sha-256 over a different framing; there is no
  packfile format, no `.git` directory, no wire protocol in common. A pm-vcs repository cannot
  be pushed to a git remote and never will be. Compatibility would force the line-merge model
  back in through the object format, which is the entire thing being fixed.
- **Not a replacement for git in this repository.** pm-vcs's own source is versioned in git
  *and* in pm-vcs (§10). Git remains the transport to GitHub, where CI and review live.
- **Not a database.** It stores records because records are content. It does not index them,
  query them, or enforce a schema — `pm` does that, over the checkout.

---

## 2. Layers

```
                     pm CLI  (host: flags, output, extensions)
  ─────────────────────────────────────────────────────────────
   vcs-commands.ts     the command surface: one handler per verb
   index.ts            extension entry; registers commands + git interop
  ─────────────────────────────────────────────────────────────
   engine/repo.ts      the transaction boundary: refs + oplog + worktree
  ─────────────────────────────────────────────────────────────
   engine/worktree.ts  index, status, tree materialization
   engine/attribution.ts stable file identity and PM-linked change traces
   engine/rewrite.ts   change identities and history rewriting
   engine/merge.ts     merge bases, diff3 content merge
   engine/records.ts   per-field record merge
   engine/diff.ts      Myers diff, unified hunks
   engine/bundle.ts    offline history exchange
   engine/remotes.ts   named remotes and tracking-ref naming
   engine/transport.ts the remote boundary: advertise, fetch, push
   engine/sync.ts      fetch, push, clone over any transport
  ─────────────────────────────────────────────────────────────
   engine/model.ts     canonical encoders: tree, commit, record
   engine/refs.ts      refs, HEAD, compare-and-swap
   engine/oplog.ts     the operation log
   engine/objects.ts   content-addressed store
   engine/config.ts    record paths and field policy
   engine/ignore.ts    ignore rules
```

Each layer depends only downward. `engine/` never imports from the command layer, which is
what makes the engine usable as a library and testable without the host.

---

## 3. The object store

Nine object kinds: `blob`, `tree`, `commit`, `record`, `series`, `manifest`, `link`,
`tombstone` and `conflict`. Conflict units retain three addressed alternatives beside a readable tree payload. Links commit descriptors without importing target payloads. Tombstones
retain identity and audit metadata after explicit permanent payload erasure.

An object's id is `sha-256` over `<<type>> <<byte-length>>\0<<payload>>`. The framing is
inside the hash on purpose: without it, a blob and a record holding identical bytes would
share an id, and a tree entry could resolve to the wrong kind.

**Storage** is one deflated file per object at `objects/<<first 2 hex>>/<<rest>>`. Writes go to
a uniquely suffixed temporary file in the destination directory, are `fsync`ed, and are then
`rename`d into place. Rename within a directory is atomic, so a reader sees either no object
or a complete one. A crash mid-write cannot leave truncated bytes under a valid id — which
would otherwise be indistinguishable from corruption forever afterwards. The temp name carries
the pid and random bytes so two processes writing *the same* object cannot collide on one temp
path.

**Reads re-hash.** `read` inflates, re-frames, and compares the hash to the id it was asked
for. The one failure a content-addressed store must never have is returning altered content
silently, so the check is not optional and not sampled.

**Absent is distinguished from unreadable.** Only `ENOENT` produces `object_not_found`; any
other errno is re-raised unchanged. Folding a permission denial into "no such object" would
tell an operator their history had lost content when the disk was merely unreadable, and those
two conditions call for opposite responses.

**Ordinary history remains immutable; authorized obliteration is terminal.** Rewinding a ref
makes a commit unreachable. FileId-scoped obliteration permanently removes all attributed
payloads and fragments after persisting a typed denial, while commits and trees remain intact.
Undo can restore refs but cannot recover erased payloads. A retained copy in another loose
object, control file or known working instance causes refusal before mutation. Verification
requires present, correctly typed commits and trees; intentional absence applies only to a
payload leaf with matching FileId and tombstone root.

### Canonical encoding

Every encoder is canonical: one logical value has exactly one byte representation. This is a
correctness requirement rather than tidiness, because the id *is* the hash of those bytes.

**Canonical does not mean normalised.** NFC and NFD forms of one logical name hash to two ids,
and that is deliberate ([`pm-vcs-ri7n`](.agents/pm/decisions/pm-vcs-ri7n.toon)). A tree entry
name is a filesystem name, and on Linux two files whose names differ only by normalisation form
can both exist in one directory — normalising would fold them into one entry and lose a file.
It would also stop the id being a function of the bytes on disk, so a tree could not be checked
out and re-staged to the same id. For record fields and values the argument is shorter: that is
user data, and a version control system which silently rewrites the data it was asked to
preserve has failed at its only job.

**Decoders enforce what the types claim.** Objects arrive from bundles, so a decoder is a trust
boundary rather than a convenience. `decodeTree` refuses a name that is not one usable path
segment, a duplicate name and a malformed id; `decodeCommit` refuses a repeated singleton
header, because a second one makes the commit's meaning depend on which occurrence a parser
keeps; `decodeRecord` recursively validates nested arrays and objects and refuses non-finite
numbers. Nested objects are necessary for native pm metadata, but casting past validation
would still let a tampered bundle fail later and without attribution during record merge.

- **Trees** sort entries by name in UTF-8 byte order via `compareByteOrder`. Not `<` on
  strings (UTF-16 code unit order, which disagrees for anything above the BMP), and not
  `localeCompare` (locale-sensitive, so the same tree would hash differently under two `LANG`
  settings). Version 2 entries additionally carry stable file identity and optional copy
  provenance; the decoder retains the legacy tree format so identity migration never rewrites
  old history.
- **Commits** are headers then a blank line then the message: `tree`, `change` (Phase 2),
  `parent` (repeated, first-parent first), `author`, `committer`, then canonical repeated
  `item` associations. The timezone offset is stored beside the absolute timestamp rather
  than folded into it, so a commit renders in the zone it was made in without that zone ever
  affecting ordering or the id.
- **Records** are re-serialized with recursively sorted object keys and normalised scalars, so two agents whose
  editors disagree about key order or indentation produce **one** object id. A file whose
  formatting moved does not register as changed. This is not cosmetic: it is what keeps a
  reformat from presenting as a conflict. Native PM `.toon` documents are parsed and rendered
  through the public pm SDK, while configured JSON records retain their canonical JSON form.

---

## 4. Refs, and why every update is compare-and-swap

Refs are files under `refs/heads/` and `refs/tags/`; HEAD is either `ref: refs/heads/<<name>>`
or a raw object id when detached.

Every ref update takes an exclusive lock and is a **compare-and-swap**: the caller states the
value it believes the ref currently holds, and the write fails loudly if that is no longer
true.

This is the single most important concurrency decision in the system. Two agents that read the
same branch tip and both commit on top of it cannot both win. Under last-write-wins, the second
write silently discards the first agent's commit — no error, no report, and the work is only
missing. Under compare-and-swap the second write fails with "re-read and retry", which is a
recoverable condition an agent can act on.

Lock files and temp files are skipped when listing, so a concurrent writer never appears as a
phantom ref.

---

## 5. Index, working tree, status

The index is a versioned flat text file: a `pm-vcs-index 3` header followed by one canonical
JSON tuple per path with mode, object id, stable `FileId`, copy provenance and filesystem
identity. The stat cache records size,
mtime, ctime, device, inode and the time the observation was made. `status` and `add`
therefore `lstat` every indexed path but read and hash content only when that identity
changed. Legacy unversioned and version 2 indexes remain readable and are upgraded by the
next stage; an unknown future version is refused loudly.

Buffered and streaming reads validate the opened file descriptor before consuming bytes.
Staging takes the executable bit from the same file as the payload and caches its metadata
only while the selected working file still matches. A staged symbolic link contributes its
target text. Native storage and recovery readers validate regular files before decoding
them. Only an absent control record selects a missing-file default. Caller-supplied fragment
descriptors keep their ownership and cursor throughout the read.

Metadata is an optimisation, never an authority. An indexed observation must be at least
two seconds newer than the file metadata it verified, and the current observation must be
another two seconds newer than that cached observation, before a cache hit is possible.
Both comparisons use wall-clock nanoseconds so separate processes and hosts can read the
index, while the metadata-age condition covers common one- and two-second coarse ticks and catches a
same-size rewrite in the same tick even when its mtime is restored. After materialization,
an aged `status` read verifies the bytes and offers the resulting observation to the index.
That refresh compare-and-swaps the exact index snapshot under the shared index lock, so it
cannot overwrite a concurrent `add`; later status calls become metadata-only. Trusting size
and mtime alone here would turn a performance feature into silent content loss.

`status` reports the **three-way** difference — HEAD vs index (staged), index vs working tree
(unstaged), and paths in neither (untracked) — because collapsing those into one list is what
makes a partially staged file impossible to reason about.

Materializing a tree into the working tree is checked before it is performed: a `switch` that
would overwrite an uncommitted edit refuses **before writing anything**. A half-applied switch
leaves an agent holding a tree that matches no commit, with no way to describe what it has,
and no way to get back. Removal is restricted to paths owned by the current index. An
untracked path absent from the target remains untouched, while an untracked path the target
would overwrite is still refused before mutation.

Ignore rules are read on each use rather than cached, because `.pmvcsignore` is itself a
tracked file that a switch can change underneath the running command.

Control state is a non-negatable boundary: any case spelling of a `.pmvcs` path segment
is reserved at every depth, including the leaf. The walker and directory pruner exclude
these names before descending. Filesystem checks reject symlink ancestors and protect
leaf symlinks from stored-tree writes. A direct ordinary leaf link can still be staged
as target text, but targets outside the canonical root, control targets and further
aliases cannot. Status omits protected entries from both comparisons; add sanitizes
legacy indexes even outside a sparse view; ordinary and merge commits validate their
index snapshot before constructing a tree.
Materialization, mixed reset, restore and sparse-view changes apply the same boundary,
so a legacy or hostile tree cannot write, remove or stage another repository's control
state. Restore preflights the complete requested path set before mutating any file.

On Linux with usable procfs, materialization, restore and directory pruning additionally
pin the initial ordinary directory topology with `O_DIRECTORY | O_NOFOLLOW` descriptors.
Each child syscall uses a single-component path under its parent's Linux procfs
descriptor, so replacing a checked ancestor with a symlink cannot redirect that syscall.
Device/inode checks around mutations refuse replacements with `worktree_path_changed`.
Missing directories are created one at a time and opened without following links;
files replace the previous leaf with exclusive no-follow creation, then write and chmod
through the new descriptor.
This also avoids truncating a hardlinked control file. Removal uses unlink or
non-recursive rmdir, never a recursive pathname deletion. Elsewhere, including Linux
without usable procfs, a portable fallback verifies directory and leaf identities around
each syscall but cannot close the final check/use race (see
[working-tree mutation protection](docs/working-tree-mutations.md)). A refusal can leave
partial changes to ordinary worktree files, without publishing the replacement index.
The Linux handles pin the original objects, like openat; they do not sandbox an actor
who can directly move or modify those objects.

---

## 6. Diff and merge

**Diff** is Myers, over lines for text and over entries for trees, rendered as unified hunks.

**Merge bases** are computed, not assumed. Two branches that have already merged each other
once have several minimal common ancestors; pm-vcs finds all of them and builds a virtual
base. Picking one arbitrarily is how a criss-cross merge silently reintroduces a change that
was already reverted — a failure mode that surfaces weeks later as a bug nobody can attribute.

**Content merge** is diff3 over the aligned regions. A region only one side touched takes that
side. A region both sides changed **identically** is *agreement*, not conflict: two agents
reaching the same conclusion independently is the most common way an automated merge wastes a
human's attention. Only genuine disagreement produces markers.

**Record merge** is per field, and this is the part that matters:

| strategy | rule |
| --- | --- |
| `scalar` (default) | One side changed it, that side wins. Both changed it differently, it conflicts — *alone*. |
| `set` | Both sides' members survive, duplicates collapse, order normalizes. |
| `sequence` | Append-only. Both sides' additions survive in deterministic order. |
| `timestamp` | Both sides must provide valid timestamps; the chronologically latest value wins, with UTF-8 byte order breaking equal-instant ties deterministically. |

**Native PM event history** uses byte-exact JSONL line identity and a multiset union
relative to the merge base. For each nonblank line, the result count is
`base_count + max(left_extra, right_extra)`, where each extra count is the number
of occurrences beyond those inherited from the base. A cherry-picked event or the
same event commit merged into two branches appears once. Two identical appends on
one branch remain two; repeated lines in the base remain exactly as recorded.
Whitespace differences make distinct events; appended blank lines carry no event.

The base remains a byte-for-byte prefix, including whitespace and blank lines.
Appended events retain the existing timestamp ordering (`ts` for native PM history),
with missing timestamps inheriting the previous timestamp on their own side and
stable arrival order on ties, ours before theirs. Overlapping occurrences are kept
from ours, followed by any surplus occurrences from theirs. Identical history blobs
already contain the maximum multiplicity, so the tree shortcut and event union
agree on event counts even when unrelated edits force the union path.

This union applies only to direct `.agents/pm/history/*.jsonl` children when both
sides preserve the base prefix at a line boundary. Rewritten prefixes, nested history
paths and other blobs keep ordinary content merge. The union does not reanchor PM
hash chains: the PM CLI history driver does, and post-merge chain validation and
reconciliation remain separate from preserving event identity. The regression suite
compares event payloads from hash-chain-valid PM-written inputs with that driver,
excluding hashes and reanchor evidence that the driver regenerates.

A conflict is scoped to the thing that conflicted. A scalar disagreement on `status` conflicts
on `status`; `priority`, `tags` and `history` still merge. A document does not become
unreadable because one value disagreed, and no conflict markers are ever written into a
record — markers would make the record unparseable, which is how a line-merge model turns one
disagreement into a broken file.

### Verifying a clean item merge

The README quick start on pm-vcs 2026.12.31 and pm 2026.12.30 produces a clean
record with both field changes. Both appended events still have the base item's
hash as their `before_hash`. The second event also has its own branch's item
hash as its `after_hash`. PM reports one chain mismatch and one mismatch against
the merged item. Native `pm vcs verify` passes because the stored objects
match their addresses.

The pinned host (2026.12.30) and the minimum peer (2026.10.30) both export the
following functions from `@unbrained/pm-cli/sdk/merge`. The host documents its
Git workflow in `docs/MERGE_SAFETY.md` in the installed pm-cli package.

| Public function | Role in the Git workflow | Use in a native repository |
| --- | --- | --- |
| `mergeHistoryStreams` | Merges three JSONL strings, preserves branch dependencies and reanchors divergent events. | Works in memory without Git. Its signature takes no resolved item. It can project new patches, and equal timestamps use the caller's side order. |
| `runMergeReconcile` | Audits receipts, runs bulk history repair and validates the tracker. | The ordinary repair pass can run without Git. It takes a tracker root and scans other items. Staged settlement requires Git. |
| `listMergeReceipts` | Lists valid receipts from the clone and durable tracker sidecars. | Can read durable sidecars without Git. A native merge produces no Git driver receipt. Listing a sidecar does not establish Git index proof. |
| `markMergeReceiptReconciled` | Marks an existing receipt after its history event is represented. | Resolves the clone-local Git directory. Outside Git it returns without settling anything, or raises an error when an existing receipt is required. |

On both SDK versions the string merge fixes the README example. Concurrent
comments expose the limitation. Each branch's first comment can carry an
`add /metadata/comments` patch. The driver turns the later one into an indexed
append to the merged array. Concurrent tag additions can likewise change an
`add` into a replacement plus an insertion. When both branches set the same
priority, the second event can lose the priority operation from its patch.
Both authors' events survive, but the patches in those records have changed.
Reversing two equal-time suffixes also produces different bytes.

There is a separate failure even with distinct timestamps. In an SDK fixture,
one branch changed priority at seconds 5 and 1, in that order. The other
changed status at second 3. Both input streams verified. The native timestamp
rule selected second 3 for the item. On both SDK versions the merged stream
verified on its own and failed `current_item_hash_mismatch` against that item.

`reanchorHistoryEntries` accepts a single ordered list. When both branches
remove the same tag, strict replay of the second removal fails. On both SDK
versions the reanchor repaired one patch and skipped one operation. Creating a
final audit entry cannot recover that operation in its original event.
The pinned host also supports `historyRepair(id, { appendOnly: true })`; that
workflow reads the working tracker, chooses its own audit time and requires
the recorded patches to replay. The minimum peer predates this option.

**Proposed SDK contract** for `pm-vcs-merged-history-drift`

```ts
function mergeHistoryForItem(
  base: string,
  left: string,
  right: string,
  resolved: ItemDocument,
  audit: { author: string; timestamp: string },
): string
```

The SDK would take verified input streams and the item selected by the native
record merge. It would return JSONL only after
`verifyHistoryEntries(entries, resolved)` passes. It must preserve each
original event's author, timestamp, operation, message, context and complete
patch, including an independently repeated mutation. Shared events retain
their multiplicity relative to the base. The SDK owns the event ordering,
hash epochs, record seals and any audit entry needed to reconcile replay with
the resolved item. In particular it must handle two individually valid
patches that cannot replay consecutively. Its output must retain the patch
in each original event and verify on supported readers. The peer minimum
needs a compatible public implementation before pm-vcs can depend on it.

The call takes no tracker path. Swapping the two streams must preserve the
original events' order and bytes, including timestamp ties. Only a separate
merge event may depend on the supplied commit identity and time. pm-vcs would
pair an affected history with its resolved item in the candidate tree, inside
the existing writer lease and before publishing the ref. This also covers
different storage representations of the same logical text. Other items,
virtual bases, legacy non-item logs and old commits stay outside this write.

**Proof of the original heads.** The two parents of the native merge commit
already address both complete input trees. In a full disposable checkout,
run `pm vcs verify` and read `commits[0].parents` from
`pm vcs log --limit 1 --json` at the merge. For each parent ID run
`pm vcs switch <parent-id>` and `pm history <item-id> --verify --strict-exit`.
Its `.agents/pm/history/<item-id>.jsonl` contains that branch's original
patches and terminal hashes. This evidence travels with the commit and
requires no PM receipt.

| Operation today | Where the same drift can occur |
| --- | --- |
| Merge with a conflict | A cleanly combined history can accompany a conflicted file or a projected record. The selected item may change during resolution. |
| `merge --continue` | Commits the staged resolution, including any drift that survived staging. It performs no second history union. |
| `merge --abort` | Restores the original tree and index. It introduces no drift. |
| `merge --record-conflicts` | Uses the same union. A recorded disagreement can coexist with a drifted history. |
| Rebase | Replays through the same tree merge. Two appended suffixes can leave a drifted replacement commit. |
| Cherry-pick | The same union can leave drift on the receiving branch. The new commit has only its receiving parent. |
| Squash | Copies the selected tree into the surviving commit. It carries existing drift without creating a new union. |
| Revert | For an ordinary append the inverse shortens the history. The append-only union does not apply. Removing an earlier event while keeping a later dependent event can still break replay. |

Acceptance requires real PM items for status/priority, tags, comments, equal
field writes, closure alongside an edit, and three successive branch heads.
Check the entire resolved item, all original events and
`verifyHistoryEntries(entries, resolved)` on each merge. Reverse the parents,
repeat in a second clone and include timestamp ties. A fixed-seed test should
edit one to three items per branch within 30 seconds at quick depth. The
README CLI run, strict PM history verification, native object verification
and undo back to the original parent are separate checks. The existing
`test/duplicate-events.test.ts` guards the multiset and compares a subset
of driver payloads. Its passing result does not verify the native merged item.

---

### Stable file identity and PM attribution

Object identity answers “are these bytes identical?” A `FileId` answers “is this the same
logical file?” pm-vcs stores a cryptographically random 128-bit identity in tree entries.
Edits and unambiguous moves preserve it; copies mint a new identity and retain `copiedFrom`;
deletion keeps the identity discoverable in history. Merge refuses different identities at
one path and duplicate claims of one identity across paths **as resolvable identity conflicts**,
not process-aborting errors. Same-path additions choose the lower identity deterministically;
divergent renames retain both paths, deterministically fork one identity, and record the
original as copy provenance so the merged tree remains valid and auditable. Legacy migration derives identity
from the old path and object ID, so agents upgrading the same checkout independently converge;
filesystem identity preserves a move even when its bytes change before staging.

`Repository.stage(paths, reader, moves)` accepts explicit `{ fileId, path }` mappings;
`pm vcs add DEST --file-id ID` exposes a single mapping. Under the shared writer
lease, staging validates all declarations and reserves their sources before any
inference. Sources must be uniquely indexed, live identities, absent from the
working tree, and destinations must be allowed and unoccupied. Retrying an
already staged mapping is idempotent. Erasure, sparse-view, private-layer and
control-path guards apply before payload publication. The atomic index records
the selected FileId and copy provenance; no auxiliary identity log or new object
schema is needed. A crash before publication leaves the previous index; retrying
the declaration after writer-lock recovery converges. After publication, ordinary
staging, replay and clone carry the same identity in existing canonical trees.

Inference considers inode evidence first, then identical content. Tied move
sources or competing destinations throw `AmbiguousMoveError` (`ambiguous_move`)
with sorted candidates and an explicit staging remedy. Planning completes before
storing payloads or publishing the index. Small-file snapshots retained by the
plan are capped at four MiB; excess snapshots are released and reread with
canonical-content and mode validation into one private anonymous disk snapshot
before any payload or provenance publication. Its mode is 0600, and its name is
verified and unlinked through the durability policy, with positive release
confirmed and the parent namespace flushed before the first payload byte is
written, so process death releases the
held bytes without leaving control directories that block erasure. Before unlink,
only an empty supported owner temporary can remain. A deferred-read refusal
preserves existing objects and provenance.
Large regular files
keep their existing streaming path. This does not introduce a similarity
threshold or guess an identity when both inode and content evidence disappear.

Three-way merge and replay share FileId alignment: uniquely identified entries
are compared at the agreed destination before merging their content. Opposite-side
edits therefore follow the move. Divergent destinations and occupied paths retain
identity conflicts, while legacy trees without FileIds keep their existing path
semantics. Persisted tree/index encodings and old object hashes are unchanged.

Commits may carry validated PM item IDs. `engine/attribution.ts` derives file traces from
immutable parent/tree deltas and joins them to the pm SDK's linked-file records. The join is
bidirectional: `vcs files` and `vcs changes` go from PM item to history; `vcs items` goes from
a native revision range back to explicit or file-linked PM work. The derived view is never an
authoritative side database and never mutates a PM item merely because content changed.

The complete Epic Lore research and the retain/adopt/adapt/reject map behind this model are in
[LORE.md](LORE.md).

---

### Composition and lifecycle storage

`engine/composition.ts` owns canonical typed links, separate local authorization and
private overlay snapshots. `engine/lifecycle.ts` validates typed denial metadata and
arrival provenance. `engine/erasure.ts` inventories all loose payloads and FileId owners,
checks shared-instance bytes, persists pending denial, deletes physical copies, fsyncs
deletions and completes the audit. `ObjectStore.withWriteLock` serializes object writes,
staging, overlay mutation, materialization and erasure. Reads retain explicit present,
obliterated, missing and corrupt states.

A link is a leaf descriptor, never the existing shared-instance `link.json`. A clone
preserves its target identity, exact revision and file mappings without target payloads
or credentials. Explicit authorized resolution materializes selected bytes in a local
layer. Layers store snapshots only in private `layers.json`; they mask staging and
working status while preserving the complete underlying index. Checkout never overwrites
edited overlays. Removing an edited layer needs explicit discard; view changes and
individual restore refuse while layers are present.

Obliteration scopes every historical root and manifest fragment to a FileId. Shared
ownership refuses before mutation. All registered and previously unlinked instance
worktrees are in the deletion scope; missing instances or ambiguous retained copies
refuse. Typed tombstones contain only addresses, FileId, principal, timestamp and reason
code. Immutable commits retain their addresses and intentional absence travels in bundles.
Undo cannot recover erased bytes. Unknown packs/caches and unverifiable temporary copies
refuse rather than being excluded from a successful receipt. Interrupted cleanup remains
persistently denied; explicit authorized retry completes it. Local grants use version 2
scrypt and validated constant-time comparison; legacy grants require explicit
regeneration. Immutable identity reads take no writer lock. Denial reads reuse
validated records indexed by address until the registry filesystem identity changes.
Ordinary crashed writers use standalone `vcs recover-lock` without erase authority;
new leases atomically publish complete PID metadata and legacy empty locks need
a one-minute grace period. Explicit recovery commands must be coordinated. The trusted filesystem
operator excludes concurrent direct filesystem mutation, backups and snapshots from this
application-level guarantee. Full details are in
[links, layers and obliteration](docs/links-layers-obliteration.md).

## 7. The operation log

Every command that changes a ref appends one entry: what ran, when, and every ref transition
with its before and after value.

`undo` reverses an operation — refs and working tree together — and is itself an operation, so
it can be undone. This is jujutsu's best idea for agents specifically: "put it back" becomes
one verb instead of a reasoning problem about which object id used to be the tip, which an
agent gets wrong under exactly the conditions where it matters.

The log is append-only JSONL. A line that will not parse is skipped rather than fatal: a
truncated final line from a crash must not make the whole history of operations unreadable.

---

## 8. Distribution

**Today: bundles.** `export` writes selected refs and their history to a single file;
`import` verifies every object against its own id before admitting it. `--since` records
prerequisites, so a receiver lacking them fails loudly instead of importing a history with
holes.

**Shipped: remotes and a transport.** `engine/remotes.ts` stores named remotes in
`remotes.json`, deliberately *not* in `config.json`: config shapes what the history means and
must match in every clone, whereas the remote list is one clone's local knowledge and differs
between agents on the same project. `engine/transport.ts` defines the boundary — `advertise`,
`fetch`, `push` — and ships a filesystem implementation. `engine/sync.ts` holds the algorithms,
written against the interface and never against a path.

Four properties, each of them the reason the obvious implementation is wrong:

- **Fetch writes branches only under `refs/remotes/<<remote>>/`, and never a local branch.**
  A bundle names refs as the sender knows them, so importing one wholesale moves the receiver's
  `main` onto the sender's tip. Fetch therefore takes `importBundleObjects` — the object half of
  an import — and publishes the refs itself. Tags are the deliberate exception and keep their own
  names under `refs/tags`, because a tag identifies a point in history rather than one
  repository's opinion about a line of work. A tag the receiver already uses at another value is
  reported in `conflictingTags` and not moved: a tag names one immutable point, and re-pointing
  it changes what every existing reference to it resolves to.
- **Negotiation is filtered by the receiver, not trusted from the sender.** The fetching side
  offers its branches, tags and every remote's tracking refs as candidate `haves`. The serving
  side keeps only the ones it actually holds — a candidate it has never seen would otherwise be
  used as an exclusion boundary it cannot walk, failing the whole fetch with a missing-object
  error naming an object the caller does have.
- **The fast-forward refusal lives on the receiving side.** The repository being written to is
  the one with something to lose, and a check the sender performs is a check a sender can skip.
- **Compare-and-swap is what makes that check sound.** The refusal is computed against the tip
  the pusher observed; without the swap, a ref that moved in between would be overwritten by a
  verdict that no longer applies to it.

`clone` adopts the source's configuration before writing an object, because a clone that
started from the defaults would store records as blobs and merge them by line — two
repositories sharing commit ids while disagreeing about what those commits contain, each
internally consistent and therefore undetectable.

**Shipped:** filesystem and HTTP transports use the same receiver policy. Bundles carry
optional immutable repository identity and canonical typed denial metadata. Denied object
addresses and novel payloads under denied FileIds refuse before arrival writes. Remote
tombstones affecting locally held bytes require local erasure authority. Payload-only
resumable uploads fail closed after erasure because their envelope lacks FileId provenance.

---

## 9. The forge, and the patch series

Phase 5, and the reason pm-vcs is scoped as a *system* rather than a tool.

Forgejo's insight is that issues, reviews and project state belong inside the project, not in a
service beside it that a clone cannot see. pm-vcs already stores records natively, so it does
not need an attached database to hold them — a review is a record, an issue is a record, and
both merge per field, which means two reviewers commenting concurrently converge instead of
conflicting.

Kernel lore and `git send-email` show that a change under review can be a first-class,
forge-independent artifact: a patch series exists,
can be transferred, re-derived, and applied, without a server mediating it. pm-vcs makes the
series an object kind rather than a text convention, so "the same series" is an identity
question with an answer instead of a diff comparison.

What that yields, concretely: an agent proposes a series, review state accumulates as records
in the repository, the series is applied, and every part of that exchange survives a clone —
with no forge account, no webhook, and no second source of truth.

---

## 10. pm-vcs versions its own source

Phase 4. The package tracks its own source code in pm-vcs, alongside git, and a CI gate proves
it.

The reason is not showmanship. A version control system whose own repository does not use it
has no evidence behind its claims, and every bug that only appears at real scale — a large
tree, a long history, a rename, a file that stops existing — stays undiscovered. Dogfooding is
the only test that exercises the system against the one workload nobody wrote a fixture for.

The mechanism: the self-hosted source ships as a tracked bundle. A gate imports it into a
scratch repository, re-verifies every object against its own id, and asserts the tip tree is
**byte-identical** to the git-tracked source. Source therefore cannot change without the
pm-vcs snapshot following it, and the check cannot be satisfied by regenerating from a dirty
tree.

The concrete artefacts and their contract:

- **`selfhost.bundle`** is the tracked text bundle, produced by the engine's own `exportBundle`.
  It advertises one ref, `refs/heads/self-host`, whose tip commits the source snapshot. It is
  **bounded**: the archive carries exactly one commit — the snapshot — with no history behind
  it, so its size is a function of the source, not of the number of regenerations. (It grew
  from 13.58 MiB to 46.88 MiB in one month while every regeneration appended a commit and kept
  every superseded blob; the gate compares tip trees, so the accumulated history proved
  nothing the snapshot alone does not.) The
  trees inside it use the legacy (FileId-free) encoding, which drops FileId metadata from the
  hash — names, modes and directory structure still contribute, so a tree id is a function of
  the *shape and content* of the source rather than of content alone. Dropping FileId is what
  makes it reproducible: two runs over identical source produce identical tree ids.

  The *bundle file* is not a pure function of the source, though, and it is worth being precise
  about that: the snapshot commit carries the `HEAD` sha in its message, so identical source
  with a different history yields a different bundle. The gate does not compare bundle bytes —
  it compares the tip **tree** id, which is the part that is determined by the source.
- **`self-host.json`** is the gate's data file. It records the bundle path, names the ref, and
  holds the **exclusion set**: the *tracked* paths deliberately kept out of the history. The
  bundle file itself is a **required** exclusion. Omitting it would fold the previous
  bundle into its own source tree during regeneration.

  The bundle path here is **recorded, not obeyed**: it is checked against a constant in
  `scripts/self-host.ts` and rejected if it disagrees. This file ships with the source, so a
  pull request can set any value in it; letting that value choose a write target made `--write`
  a write primitive aimable at `README.md` or `.git/hooks/pre-commit`. Git-ignored paths (`dist/`, `coverage/`, `node_modules/`) never appear in
  `git ls-files` and need no entry. A tracked path in neither the bundle nor the exclusion set
  fails the gate closed.
- **`npm run self-host:write`** regenerates the bundle from tracked working files.
  The working writer checks Git's clean-filter result against the captured bytes for every
  included regular file. Each clean filter and the bulk unfiltered probe see
  independent copies of the original captured index. One read of
  `self-host.json` supplies both exclusions and archive bytes; its staged
  mode must still describe a regular file.
  Stage the candidate and use `-- --staged` if Git changes included bytes or the parsed settings
  of an excluded `self-host.json`. When the configuration excludes itself, the working writer
  accepts line-ending changes that preserve its parsed settings. Both writers require a regular
  `self-host.json` in the selected snapshot.
  Pass `-- --staged` to freeze a private copy of the selected Git index and its referenced
  shared base, if any, and read that tree straight from git's
  object database (`ls-tree` plus `cat-file`). The reader verifies each unique
  Git blob once and keeps each path's own mode. The staged configuration, additions,
  deletions and file modes determine the snapshot, and no checkout ever stands
  between the tree being committed and the bytes the bundle records, so a host's
  `core.autocrlf` or `eol` attributes cannot smuggle converted bytes into the
  archive. Stage the generated bundle, commit it with the candidate and verify
  the committed tip. Both GitHub tracker callers use `self-host:tracker-candidate`
  after the reusable workflow stages tracker paths. The hook leaves the changelog
  alone: the workflows discard `CHANGELOG.md` output, so a bundle containing a
  regenerated one would not match the commit. Release preparation and dependency
  refresh also snapshot their staged candidates.

  The writer stores one parentless commit naming the source tree and skips writing
  when the artifact bytes already match. Recovery of an untracked bootstrap
  destination only authorizes replacement while the destination still matches
  the completed receipt's digest and file identity. An older history bundle or a thin bundle
  is regenerated to keep the artifact bounded and self-contained.
- **`npm run accept:self-host`** is the gate, and it **never writes**. It reads the **committed**
  bundle and the **committed** source both straight out of `HEAD`'s object database —
  `ls-tree` for the paths and modes, `cat-file` for the raw blob bytes — so a dirty working
  tree cannot affect the verdict and regenerating the bundle without committing it changes
  nothing. The configuration is parsed from the bytes the committed tree carries, not from the
  working file: an uncommitted edit to `self-host.json` could otherwise exclude a committed
  path. Reading the object database also makes the verdict host-independent: a checkout —
  the earlier `git worktree` extraction — applies `core.autocrlf`, `eol` attributes and
  filter drivers, so the same commit could read as CRLF on one machine and as LF on another
  and a clean repository could fail on a conversion-enabled host. `git` is the
  only external binary involved; an earlier `git archive | tar` pipe was removed because nothing
  on Windows exercised it while the gate sits inside `release:check` and `prepublishOnly`.

  It enumerates the source with `git ls-tree -r -z` (NUL-delimited, because a newline is
  legal in a path) and requires lossless UTF-8 path names. It reads the configuration
  first, then streams only the included blobs and the committed bundle. Gitlinks
  require an explicit exclusion. The gate rebuilds the source tree through the engine's `buildTree`, and
  imports the bundle through `importBundleObjects` — **into an object store of its own**. That
  isolation is the self-containment proof: sharing a store with the source side would let a
  bundle missing an object borrow the bytes from the source and still resolve. The full ancestry
  is walked from the tip, so a missing ancestor commit is a hard read failure rather than an
  unnoticed truncation, and blob presence is asserted explicitly, because flattening a tree reads
  the tree objects and never the content behind them.

  Finally it asserts the bundle's tip tree id equals the source tree id. Because canonical trees
  hash every name, mode and blob id beneath them, that hash equality is the byte-exactness proof:
  it covers content and mode together, with no line-ending normalisation anywhere in the path.

Git remains the transport to GitHub. The claim is not that pm-vcs replaces git here; it is
that pm-vcs correctly versions a real, active codebase — and that the repository can prove it
on every commit.

---

## 11. Status

| capability | comparable to | state |
| --- | --- | --- |
| content-addressed loose store, nine object kinds | git objects | **shipped** |
| canonical tree/commit/record encoding | git objects | **shipped** |
| refs, HEAD, compare-and-swap updates | git refs + `--force-with-lease`, always on | **shipped** |
| index, three-way status, safe checkout | git index / `switch` | **shipped** |
| Myers diff, unified hunks | `git diff` | **shipped** |
| all minimal merge bases, virtual base | `git merge-base --all` | **shipped** |
| diff3 content merge, identical-edit agreement | `git merge-file` | **shipped** |
| **per-field record merge** | nothing in git | **shipped** |
| operation log, `undo` | `jj op log` / `jj undo` | **shipped** |
| bundles with prerequisites | `git bundle` | **shipped** |
| integrity verification | `git fsck` | **shipped** |
| ignore rules | `.gitignore` | **shipped** |
| change ids stable across rewrite | `jj` change ids | **shipped** |
| describe / rebase / squash / split | `jj` / `git rebase -i` | **shipped** |
| cherry-pick / revert / reset / restore | git equivalents | **shipped** |
| automatic descendant rebase | `jj` | **shipped** |
| stable file IDs across edit/move/copy/delete | Epic Games Lore | **shipped** |
| PM item ↔ native file/change attribution | pm SDK | **shipped** |
| remotes, clone, fetch, push | git transport | **shipped** |
| self-hosted source, CI-gated | — | **shipped** |
| patch series as an object | kernel lore / `git format-patch` | **shipped** |
| review + issues as native records | Forgejo, but in-repository | **shipped** |
| served repository | Forgejo / `git daemon` | **shipped** |
| packed storage, reachability index | git packfiles | **shipped** |
| shallow / partial history | git `--depth` / partial clone | **shipped** |
| garbage collection bounded by the oplog | `git gc`, but oplog-aware | **shipped** |
| fragmented large files, sparse/lazy shared instances | Epic Games Lore | **shipped** |
| committed pinned links and private local layers | Epic Games Lore | **shipped** |
| authorized FileId-scoped permanent erasure | Epic Games Lore | **shipped for loose storage** |
| conflicts stored in changes | `jj` conflict objects | **Phase 7: opt-in field/hunk storage and tip resolution** |
| ancestor resolution propagation | `jj` descendant rebase | **Phase 7 child 2: shipped** |
| per-line / per-field annotation | `git blame`, with PM provenance | **Phase 7 child 3: shipped** |
| test-driven stable-change bisect | `git bisect` | **Phase 7 child 5: planned** |
| signed changes | ed25519 over stable change ids | **Phase 7 child 4: planned** |
| submodules / large-file offloading | git submodules / LFS | **rejected for now** |

Each phase is tracked as an epic in this repository's own tracker, under
[`pm-vcs-tr2a`](.agents/pm/epics/pm-vcs-tr2a.toon):

| phase | epic |
| --- | --- |
| 2 — change identities and history rewriting | [`pm-vcs-ijj7`](.agents/pm/epics/pm-vcs-ijj7.toon) |
| 3 — distribution over a real transport | [`pm-vcs-wm40`](.agents/pm/epics/pm-vcs-wm40.toon) |
| 4 — pm-vcs versions its own source | [`pm-vcs-390t`](.agents/pm/epics/pm-vcs-390t.toon) |
| 5 — the forge and the patch series | [`pm-vcs-5h6j`](.agents/pm/epics/pm-vcs-5h6j.toon) |
| 6 — scale | [`pm-vcs-b7cb`](.agents/pm/epics/pm-vcs-b7cb.toon) |
| 7 — agents never stop on a conflict | [`pm-vcs-phase7`](.agents/pm/epics/pm-vcs-phase7.toon) |

---

## 12. Git interoperability, and why it is quarantined

Three commands — `vcs git preflight`, `vcs git preview`, `vcs git items` — reason about a git
checkout: whether its merge drivers are installed, what merging a ref would do to tracker data
per item and per field, and which pm items a commit range touched. They exist because pm items
today mostly live in git repositories, and refusing to help there would be dogma.

They live in `git.ts`, `preflight.ts`, `preview.ts` and `ledger.ts` — **never in `engine/`**.
The engine has no git dependency and must keep none, so that the boundary stays a fact about
the code rather than an intention in a document.

---

## 13. Testing

The c8 gate instruments all production TypeScript with `--all` and requires 100% statements,
branches, functions, and lines. A source file that no test loads is therefore measured at zero
instead of disappearing from the report. ESLint separately rejects unsafe and non-erasable
TypeScript syntax, the docstring gate requires production declarations to explain their public
contract, and jscpd fails on any duplicated production block.

Tests build real repositories in temporary directories through the real engine and drive
commands through the host's real extension loader (`createExtensionTestHarness`). There are no
api doubles: asserting against a double of the host asserts against this package's assumptions
about the host rather than against the host.

An unreachable branch is not suppressed. It is either made reachable — which is how the
`ObjectStore.read` errno defect in §3 was found — or deleted along with a written-down
invariant explaining why it cannot happen.

The production inventory has no coverage-ignore directives. Raw V8 ranges remain a
separate check from C8/Istanbul and LCOV: native TypeScript erasure can leave their
function and branch maps different. Cleanup is exercised by a real regular-file
instance destination: creation's `mkdir` error survives cleanup's `readdir` error,
the file stays intact, and the shared-store lease is released. Rollback stops at
its first cleanup fault, so a newly created branch can remain for recovery. A real
socket EOF before the declared HTTP body length exercises request-body rejection;
the outcome hook settles and a subsequent advertisement proves service survival.

## Receiver publication authority and bounded fragment metadata

`engine/publication-leases.ts` owns durable stable FileId generations, receiver
principals, exact ref scopes and explicit fencing proofs. Both transports enforce
leases inside the ref transaction while holding the shared object write lock.
`engine/lease-workflows.ts` exposes explicit remote acquisition and private proof
persistence; push never silently acquires authority.

`engine/manifest-pages.ts` writes canonical 128-way hierarchies incrementally and
traverses one page per bounded level. `engine/object-stream.ts` and its worker
verify large legacy v1 frames and canonical lines with bounded backpressure.
File restores and range reads use these readers; explicit full-buffer or
full-manifest convenience APIs retain their materializing contracts. Closure,
bundles, linked instances and erasure follow manifest pages. See the
[workflow and API contracts](docs/publication-leases-and-manifests.md) for clocks,
refusal fields, traversal guarantees and measured regression scenarios.


### Phase 7 conflict storage contract

`merge --record-conflicts` commits a field or text disagreement as data and returns
success even while `merge.clean` is false. The ordinary default and
`--fail-on-conflict` retain their established behavior. Explicit opt-in is the
agent default recommended by this phase: harnesses choose this flag, rather than
having behavior depend on an inferred author name or environment. Supplying both
flags refuses before mutation. Structural conflicts (identity, mode, deletion,
kind transitions and repository links) still require explicit reconciliation.
They are outside this first slice and never silently recorded as resolved.

Tree version 3 retains the ordinary readable payload address and adds a sorted
list of `conflict` object addresses. Trees without units retain version 2 (or
the legacy tree encoding); index version 5 carries the same addresses, and clean
indexes retain version 4. Each canonical conflict object describes exactly one
field or text hunk and references three separately addressed alternatives.
A field side is a record envelope with `value`, or an empty record for absence;
JSON null is a present value. A text side is a blob of just that hunk's lines,
and the unit records its zero-based half-open line range in the projection.
Final hunk metadata also retains each side's EOF newline state, including an
empty deletion side. Content-addressed alternatives survive even across shallow parent boundaries.

Both structured and text working files use the merged **ours projection**:
independent edits from both sides survive, conflicting units keep ours, and
markers are never stored as file content in this mode. This keeps native PM
items readable throughout. `status.clean` means HEAD/index/disk agree, not that
all disagreements are resolved: its flat `conflicts` table reports every unit.
`show`, `log` and `items` report those units too, with stable change ids and
native item ids when available. Editing and committing carries unresolved units;
text ranges follow edits to their projection. Explicit `resolve <path>` with
`--field` and `--take ours|theirs|base` or `--value` records a new resolving change.
Values are JSON when parseable, otherwise plain strings. Plain strings preserve
all whitespace, including EOF newlines; an empty `--value ""` deletes a text hunk
or sets a field to the empty string. Omit `--field` to resolve
all units in the path. Ordinary edits alone do not assert a resolution. Repeated unresolved contenders
are retained as separate units. If one field has different values for the selected
side across those disputes, `resolve --take` refuses before publication; use
`--value` to make an explicit single-field choice. Coincident or overlapping text
ranges likewise refuse `--take`, regardless of conflict-id order or side lengths.
An explicit text `--value` replaces each connected disputed range once; disjoint
ranges remain separate replacements. All ranges use the original projection's
coordinates. The rightmost disputed region at EOF supplies its final-newline
state, including a zero-width region adjacent to an earlier hunk ending there.
Competing text resolutions compare EOF newline state only when each mapped
hunk reaches that side's EOF; unrelated final-newline edits cannot turn an
agreed middle-hunk choice into a new dispute.
Competing-resolution refusals name the invoking command: merge offers its
`--record-conflicts` option; rebase, cherry-pick and revert direct the caller to
reconcile choices on one side before retrying that operation. Refusal preserves
refs, index, worktree and operation history.
Internal status checks used for mutation preflight do not publish index cache
observations, so refusal preserves even an aged cold index. Public `status`
continues to warm verified cache entries.

Tip resolution appends an ordinary change on the current branch. Explicit
`resolve <path> --at <revision>` inserts the resolving change after that ancestor
and automatically replays all descendants reachable from branches, tags or the
current detached HEAD. Every descendant keeps its stable change and file identities;
its original delta is merged against each rewritten parent. Inherited units clear,
independent work survives, and a descendant's competing edit keeps its own readable
projection with new content-addressed alternatives. Unsupported structural conflicts
refuse before refs or working files move. The complete ref transaction has one
`resolve` operation-log entry and one `undo` reverses it. Other linked instances
refresh their working checkout explicitly after shared refs move. A selected stored
commit unreachable from every ref and HEAD refuses with `unreachable_revision`,
without an empty operation-log entry.

Concurrent tip resolutions remain independent until merged. Recorded merge also
compares explicit choices when one chose the original ours projection; different
choices become new conflict units rather than silently accepting the changed bytes.
Their report retains fresh field disagreements alongside resolution disagreements;
converging carried hunk addresses are unique. Payload kind transitions preserve
the structural conflict instead of interpreting the new payload as the old kind.
Legacy merge modes refuse competing explicit choices before publication and name
`--record-conflicts` as the way to retain both alternatives. Inherited text units
are matched by their original sides and mapped projection coordinates, so independent
prefix insertions cannot leave a resolved unit behind. Matching prefers the exact
mapped address; a unique origin also survives sequential staged mappings that differ
from direct mapping. Multiple unmatched candidates remain ambiguous. Virtual merge
bases skip explicit-choice refusal; the real merge applies its normal conflict policy. Diff3 retains an unchanged
current-base anchor when an insertion precedes it; independent edits stay clean.
JSON and TOON resolve output include one `resolved` row per selected unit. A missing
selection is a typed error naming the path and field. See
[`pm-vcs-p7resolve`](.agents/pm/features/pm-vcs-p7resolve.toon). Annotation ships under the contract
below; signing and bisect remain planned.

Publication closure, bundle export and GC follow both tree unit addresses and
all alternatives. `verify` requires correctly typed conflict objects and sides,
valid schemas and verified digests. Partial history may promise hunk blobs under
`blob:none`, but cannot promise conflict metadata or scalar envelopes. FileId
obliteration includes unit objects and alternatives, and preserves existing
fail-closed deduplication and retained-copy safeguards. An arrival may retain an
erased FileId's permitted historical payload and conflict roots, but cannot attach
a new conflict root to that identity, even when its readable payload is unchanged.


### Phase 7 annotation contract

`vcs annotate <path> [--at <revision-or-change-id>]` attributes text lines and
structured scalar leaves/list entries to their last native setter. Structured
units use escaped JSON pointers, preserving empty and punctuation-bearing field
names; list entries follow ordered matching, including duplicate values. Text
output groups consecutive lines with one change by default; `--full` emits one
row per line. The host supplies TOON and `--json` output.

Attribution follows immutable stable FileIds through renames, copy ancestry and
rewritten changes. Merge parents supply their own unchanged units. Clearing a
recorded unit attributes it to the resolving change, including an unchanged
`--take ours` projection; descendant replay preserves that resolving origin. Replacement
identities never borrow prior attribution at the same path. Each row includes
stable change ID, author and explicit linked item IDs (plus a native PM item's
own ID). Recorded harness/model fields come from the owning snapshot's matching
PM history events. Missing provenance stays absent; current mutable tracker
state does not participate. Typed read/validation failure in optional history leaves
agent provenance absent and caches that absence; unexpected I/O errors propagate.
Blob and manifest storage share the same text and PM-history interpretation.
Manifest reads verify the fragment addresses and lengths before interpreting bytes.
Three-way merge unions append-only PM events and runs diff3 on logical text across
blob/manifest transitions. Merge materializes these payloads and writes a blob result;
unchanged staging preserves that recorded address even above the CDC threshold.
Manifest merging first verifies all fragments and classifies UTF8 with bounded reads,
including code points split between fragments. Invalid/truncated UTF8 or NUL bytes
retain byte-preserving binary conflicts without whole-manifest concatenation.
Annotation materializes selected logical text and history payloads in memory;
the bounded staging, status and range-read contracts do not apply to annotation.
Multiple reachable versions of a stable change ID
require selecting a commit or ref explicitly.

Unresolved units retain all conflict alternative groups and their available
origin changes. Text alternatives carry their disputed half-open range through
each parent diff and stable identity edge; surrounding equal-line anchors and
unchanged boundary lines identify that hunk. Equal text elsewhere in a parent
cannot supply its origin. Repeated and multi-line alternatives retain separate
setters after prefix insertion/deletion, renames and copies. A side without
matching ancestry remains unavailable. Absent fields and zero-line hunks still emit a row. Shallow
boundaries are marked explicitly and missing side ancestry is reported as
unavailable rather than inventing an author. Links and structural object kinds refuse
with a typed unsupported-annotation error. Unsupported payload kinds encountered
in ancestry stop that lineage branch instead of aborting a supported selected file.
Those boundaries are cached; historical corruption and unexpected I/O still refuse.

The demand-driven walk follows only parents of the selected revision. It reads
requested file payloads and the tree metadata needed to locate that FileId;
rename lookup scans metadata only. Query-local caches decode each commit, tree
and selected file payload once, and the walk stops once all requested units have
setters. A 2,000-change regression instruments actual object reads: exactly
2,000 ancestry commits, at most 4,001 objects total, no unrelated file payloads
and no unrelated ref history. A conflicted file introduced at the tip stays within
10 reads and never opens older unrelated history, even when its side origins are
unavailable. Alternative-origin traversal carries the located FileId and path into
each parent, so recorded copy chains and renames retain their source provenance.
There is no wall-clock performance assertion.
