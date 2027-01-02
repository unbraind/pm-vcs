# pm-vcs

**A version control system written from scratch, in TypeScript, on the pm SDK — for projects
whose most important content is structured, not textual.**

Not a git wrapper. Not a helper around `git merge`. pm-vcs has its own content-addressed
object store, its own refs, its own index, its own diff, its own three-way merge, its own
operation log and its own distribution format. No code path in the engine shells out to `git`,
and nothing it writes is git-compatible.

The scope is the whole system — the storage and history model of git, the rewriting and
operation-log model of jujutsu, and the conviction Fossil, Forgejo and lore share that a
project's own metadata and its changes under review belong *inside* the repository rather than
in a service beside it. All of it written from scratch on the pm SDK, around one primitive git
does not have: **the record**.

**[ARCHITECTURE.md](ARCHITECTURE.md) is the design document** — every decision, why it was
made, and an honest per-capability statement of what is shipped and what is still ahead. Read
it before the command table if you want to know what this actually is.
[LORE.md](LORE.md) is the first-party-source research mapping Epic Games' general, binary-first
Lore VCS into pm-vcs. It is not about the kernel's email archive of the same name.

## Quick start

With `pm` installed, open a new terminal (Bash or Zsh, Git Bash or WSL on Windows) outside any pm project or Git repository and use it for every block.

```bash
unset PM_PATH PM_AUTHOR PM_VCS_TOKEN PM_VCS_TOKEN_ORIGIN
mkdir pm-vcs-demo && cd pm-vcs-demo &&
  pm init demo --author agent-a --defaults --agent-guidance skip &&
  pm package install npm:pm-vcs --project
```

To repeat, delete `pm-vcs-demo`, open a new terminal and rerun the setup.

This prepares a demo task and file. Node.js reads the ID from `pm create --json`.

```bash
item=$(pm create Task "Write setup notes" --json | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).id')
record_path=".agents/pm/tasks/$item.toon"
history_path=".agents/pm/history/$item.jsonl"
printf '%s\n' 'Setup notes' > setup.txt
pm vcs init --record-path '.agents/pm/**/*.toon' --set-field 'updated_at:timestamp'
pm vcs add "$record_path" "$history_path" setup.txt
pm vcs commit --message "Start setup notes" --item "$item"
```

The commit prints its hash. The timestamp rule keeps the latest `updated_at`.

Agent B raises the priority and edits the file on `review`. Compare with `main`.

```bash
pm vcs branch review
pm vcs switch review
pm --author agent-b update "$item" --priority 1
printf '%s\n' 'Check the prerequisites.' >> setup.txt
pm vcs add "$record_path" "$history_path" setup.txt
pm --author agent-b vcs commit --message "Review the setup notes" --item "$item"
pm vcs diff main review
```

Agent A starts the task on `main`, then merges `review`.

```bash
pm vcs switch main
pm update "$item" --status in_progress
pm vcs add "$record_path" "$history_path"
pm vcs commit --message "Start the task" --item "$item"
pm vcs merge review
pm show "$item"
pm vcs log --limit 3 && pm vcs log review --limit 1
pm validate
```

Expect `clean: true`, status `in_progress`, priority `1` and the added line. With this checkout's packed build, `pm validate` reports no history drift. The published pm-vcs 2026.12.31 still reports one chain mismatch and one item hash mismatch with pm 2026.12.30. The first log shows the two-parent merge and Agent A’s commits. The `review` log shows Agent B’s commit, the merge’s second parent. The published release still credits `pm-vcs` for Agent A until the author fix ships. See [verified item history merges](ARCHITECTURE.md#verifying-a-clean-item-merge).

## Capability-limited change bundles

Export selected native histories with an Ed25519-signed manifest of permitted
paths/branches, included objects and excluded objects. The receiver supplies its
own scope, trusted keys and exact branch leases. Cross-scope references refuse
before object import; signatures bind every manifest field. Unknown omissions
prevent a completeness claim. Native identities and complete selected ancestry
are preserved; mixed-scope commits refuse rather than widening authorization.

Prepare the request, receiver policy, expected branch leases and signing key.

```text
pm vcs bundle export selected.bundle --input request.json --key-file ../signing.pem --json
pm vcs bundle inspect selected.bundle --authorization authority.json
pm vcs bundle import selected.bundle --authorization authority.json --expected expected.json --json
```

The typed SDK exposes `exportChangeBundle`, `inspectChangeBundle` and
`importChangeBundle`. Both TOON and JSON reports contain compact counts and a
manifest digest. See the [request, receiver-policy and SDK example](docs/change-bundles.md)
for exact schemas, replay limits, omission semantics and refusal remedies.

## Why write another version control system

Git is superb at what it was built for. It was built for source files, and its merge is a
merge of *lines*.

Almost everything a team's context actually lives in is not lines. A tracker item is a
record: a status, a priority, a set of tags, an assignee, an append-only history. Two agents
working the same project on two branches routinely touch two *different fields* of one item.
That is not a conflict in any meaningful sense — but whether git can merge it depends on how
many lines apart the fields happen to be serialized, which is an accident of the file format
rather than a property of the change.

The ecosystem's existing answer is to bolt merge drivers onto git so that `.toon` items and
`.jsonl` history get field-aware handling. That works, and pm-cli ships it. But it is a patch
over a mismatch: the storage layer still thinks in lines, and every tool downstream has to be
told not to.

**pm-vcs removes the mismatch instead of patching it.** A record is a first-class object kind
alongside blobs, trees and commits. Merging two revisions of a record compares fields, not
lines. Two agents editing two different fields converge, always, with no line-merge hazard
anywhere in the pipeline — because there is no line merge in the pipeline.

This is the philosophy the rest of the ecosystem is built on —
**project management = context management** — pushed down into the storage layer. If context
is the thing worth preserving, the system that versions it should understand its shape.

### Where it sits among the systems it learns from

| | versions | merge unit | pm-vcs takes |
| --- | --- | --- | --- |
| **git** | file trees | lines | content addressing, the commit DAG, the object model |
| **Subversion** | file trees | lines | nothing structural; a cautionary tale about central state |
| **Jujutsu** | file trees | lines | the operation log, and `undo` as a first-class verb |
| **Fossil / Forgejo** | files + project metadata | lines / a database | the conviction that project metadata belongs *inside* the VCS |
| **Epic Games Lore** | arbitrary binary files and repository-scale fragments | storage/view dependent | binary-first storage, stable identity, sparse instances and resumable publication |
| **pm-vcs** | file trees **and records** | **fields**, then lines | — |

Jujutsu's operation log is the best idea in modern version control for agents: every command
is recorded, so "put it back" is one verb rather than a reasoning problem about which id was
the old tip. pm-vcs has it. Fossil is right that issues and project state belong in the
repository rather than beside it — pm-vcs goes further and makes them a native object kind
rather than a table in an attached database.

---

## Designed for many agents on one project

Every decision below exists because the expected user is several autonomous agents working
concurrently, not one person at a keyboard.

**Ref updates are compare-and-swap under an exclusive lock.** Two agents that read the same
branch tip and both commit on top of it cannot both win. The second write fails, loudly, and
says to re-read and retry. A last-write-wins ref update is precisely how one agent's commit
disappears with nothing anywhere reporting it.

**Identical concurrent edits are agreement, not conflict.** Two agents reaching the same
conclusion independently is the most common way an automated merge wastes attention. pm-vcs
merges it cleanly.

**A conflict is scoped to the thing that conflicted.** A genuine scalar disagreement on one
field conflicts *on that field*, and every other field of that record still merges. A
document does not become unreadable because one value disagreed. File-identity disagreements
are reported the same way: independently added paths and divergent renames produce an
`identity` conflict with a deterministic, structurally valid merged tree instead of aborting.

**Merge bases are computed, not assumed.** Two branches that have already merged each other
once have several minimal common ancestors. pm-vcs finds all of them and builds a virtual
base. Picking one arbitrarily is how a criss-cross merge silently reintroduces a change that
was already reverted.

**Nothing is destroyed before it is known to succeed.** A switch that would overwrite an
uncommitted edit refuses *before writing anything*. A half-applied switch leaves an agent
with a tree matching no commit and no way to describe what it has.

Ordinary operations retain objects, so rewinding a ref preserves history. Explicit authorized
`obliterate` permanently removes selected payloads; `undo` can restore a pointer but cannot
recover obliterated bytes.

---

## Commands

### The repository

```text
pm vcs init --record-path '.agents/pm/**/*.toon' --set-field 'tags:set,notes:sequence,updated_at:timestamp'
```

| command | what it does |
| --- | --- |
| `pm vcs init` | Create a repository. `--record-path` declares which paths hold structured records; `--set-field` declares how their fields merge. |
| `pm vcs status` | The three-way difference between HEAD, the index and the working tree. Stable indexed paths are checked from stat metadata without re-reading content; racy timestamp-window entries are always hashed. |
| `pm vcs add [paths…]` | Stage files and folders, or everything when paths are omitted. Folders include indexed deletions below them. An unmatched path is refused. If protected index entries elsewhere prevent a commit, the result lists them in `blocked` with `pm vcs add` as the remedy. Use `pm vcs add DEST --file-id ID` to record an edited move explicitly. |
| `pm vcs restore <path>` or `pm vcs restore <rev> [paths…]` | Restore a file or folder in the index and working tree. A lone path selects from HEAD, including tracked descendants of a folder. A matching revision takes precedence and selects the files it carries. Use `pm vcs restore HEAD <path>` to select a path with the same name as a revision. An unmatched path or a conflicting untracked file stops the restore before any writes. To replace an untracked file, name the file itself or move it away. |
| `pm vcs commit --message` | Record the index. `--item id[,id...]` stores validated PM work associations. Refuses an empty commit unless `--allow-empty`. |
| `pm vcs log [rev]` | First-parent history, newest first. |
| `pm vcs diff [from] [to]` | Unified diff between two revisions' trees. |
| `pm vcs branch [name]` | List, create (`--at`) or delete (`--delete`) branches. `--remotes` adds each remote-tracking branch with its `ahead`/`behind` counts against HEAD. |
| `pm vcs switch <rev>` | Move HEAD and update the working tree. Refuses rather than overwrite uncommitted work. |
| `pm vcs merge <rev>` | Three-way merge. `--record-conflicts` commits field/hunk disagreements; `--fail-on-conflict` preserves the stopping gate. |
| `pm vcs resolve <path>` | Resolve recorded units at HEAD with `--field` and `--take ours\|theirs\|base` or `--value`. |
| `pm vcs tag [name]` | List or create tags. |
| `pm vcs undo` | Reverse a recorded operation, refs and working tree together. |
| `pm vcs oplog` | Every operation, with the refs it moved and where from. |
| `pm vcs bisect start <good> <bad> --item <id>` | Find a regression using linked PM tests or `--command`; bound each `run` with `--max-steps`. Includes `good`, `bad`, `skip`, `status`, `reset`, and `--json`. See [bisect](docs/bisect.md). |
| `pm vcs annotate <path>` | Last-setter attribution per text range or structured field/list entry; `--full`, `--at`, and `--json`. |
| `pm vcs export <file>` | Write refs and their history to a bundle. |
| `pm vcs import <file>` | Import a bundle, verifying every object against its own id. |
| `pm vcs remote [name] [url]` | List remotes, add a file or HTTP(S) remote, or remove one (`--remove`). `remote add <name> <url>` is also accepted. |
| `pm vcs clone <url> [dir]` | Create a repository from another one, adopting its record configuration. |
| `pm vcs fetch [remote]` | Bring a remote's branches onto `refs/remotes/<remote>/`. Touches no local branch. |
| `pm vcs push [remote]` | Send branches (`--branch`) with explicit live FileId leases. Refuses a non-fast-forward unless `--force`. |
| `pm vcs lease <acquire\|renew\|release\|break\|inspect> <FileId> [remote]` | Manage receiver-owned fenced publication leases (`--refs`, `--ttl-ms`, `--fence`). |
| `pm vcs serve` | Serve one repository or a directory of repositories over HTTP. `--listen`, `--root` and `--auth` configure the address, root and bearer grants. |
| `pm vcs series create <base> <tip> --description <text>` | Produce a canonical native patch series. |
| `pm vcs series push <name> <id> [remote] --branch <ref>` | Propose a named series with explicit FileId leases; `--expected <id>` revises it and resets review to pending. |
| `pm vcs series list [remote]` / `pm vcs series fetch <name> [remote]` | Discover or import served proposals without moving a working branch. |
| `pm vcs series apply <id>` / `pm vcs series rederive <id>` | Apply fetched patches or compare rederived canonical series bytes. |
| `pm vcs review list [remote]` / `pm vcs review fetch <name> [remote]` | Discover or import native review records and their recorded outcomes. |
| `pm vcs review update <name> [remote] --base <revision> --fields <json>` | Merge changed fields concurrently; record deterministic same-field resolution. |
| `pm vcs verify` | Re-read every reachable object and check it against its id. |
| `pm vcs trace <path-or-file-id>` | Trace one logical file across edits, moves, copies and deletion. |
| `pm vcs files <item-id>` | Resolve a PM item's linked arbitrary files to stable identities and changes. |
| `pm vcs changes <item-id>` | Report explicit and file-derived stable ChangeIds for a PM item. |
| `pm vcs items [from..to]` | Report PM items explicitly associated with, or linked to files changed by, native revisions. |

For an edited move whose inode or content no longer identifies its source, use
`pm vcs add DEST --file-id ID` after moving the file. Obtain `ID` from `pm vcs trace
OLD_PATH`. The source must be absent and the destination unoccupied in the index.
The declaration wins over inode/content inference and is saved atomically in the
index, then in the commit's tree. Repeating the same declaration is safe. Copies
retain separate identities; a live source cannot be claimed as a move.

Move and copy inference uses only visible, stageable sources. Sparse entries are
intentionally absent, so they supply neither identity nor copy provenance. Private
layers, ignored paths and protected control paths are excluded before inode
evidence takes precedence over matching content.

Tied move evidence refuses with code `ambiguous_move`, candidate source paths,
destinations and FileIds, plus the explicit staging remedy. No payload or index
is published by a refused staging batch. Merge and rebase follow the recorded
FileId when one side moves and both sides edit. Conflicting moves or destination
collisions remain conflicts. Merge and replay judge destination occupancy against
the original trees, so a rename chain through an occupied path consistently
requires identity reconciliation. Bundles and clones retain the canonical tree bytes.

### Repository links, private layers and permanent erasure

A committed link is a typed descriptor, distinct from `vcs instance` and its shared
local store. Obtain the target's `Repository.identity()` and an exact commit ID, then
write a JSON spec (pretty printing and a trailing newline are accepted):

```json
{"version":1,"repository":"0123456789abcdef0123456789abcdef","revision":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","mappings":[{"source":"assets/model.bin","destination":"vendor/model.bin"}]}
```

The command validates every field using `encodeLink` and stores its canonical bytes.
Stored `link` objects still require an exact canonical representation. Invalid JSON,
root types and fields refuse before descriptor or index publication; unreadable spec
files retain their filesystem errors. The descriptor commits metadata only. Exact file mappings declare the subset;
branch movement cannot change the pin. Resolution requires the separately configured
target read credential and creates an instance-private layer. Local target bindings
and credentials are supplied at resolution and never appear in enclosing bundles.
This implementation resolves local target repositories; it does not resolve HTTP
pins or recursively follow nested descriptors.

| command | behavior |
| --- | --- |
| `pm vcs authority --principal operator --read-token-file read.token --erase-token-file erase.token` | Initially configure two distinct clone-local version 2 scrypt grants only when the grant is absent. Token files should live outside tracked content. |
| `pm vcs authority --principal operator --read-token-file new-read.token --erase-token-file new-erase.token --current-erase-token-file current-erase.token` | Replace a valid v2 grant using its separate current erase credential. Proposed new credentials cannot authorize replacement. |
| `pm vcs authority --principal operator --read-token-file read.token --erase-token-file erase.token --regenerate-legacy` | Explicitly regenerate a recognized historical unversioned SHA-256 grant. This flag cannot replace v2, unknown, corrupt or unreadable grants. |
| `pm vcs link dependency.link --spec link.json` | Stage a canonical typed descriptor; commit normally. |
| `pm vcs link --list` | List descriptors without accessing target repositories. |
| `pm vcs link resolve dependency.link --target ../target --read-token-file read.token --layer dependency` | Verify separate authority, target identity and exact revision, then overlay the mapped files privately. |
| `pm vcs layer local destination.bin source.bin` | Snapshot one file privately; engine `addLayer` accepts multiple exact paths. `--executable` records private mode. |
| `pm vcs layer --list` | Show names and excluded paths without printing private bytes. |
| `pm vcs layer local --remove` | Restore the current underlying index; edited or missing overlays require `--discard-edits`. |
| `pm vcs gc [--apply]` | Report unreachable objects by default; apply retains refs, oplog, leases, uploads and sparse instances. |
| `pm vcs obliterate <FileId-or-indexed-path> --erase-token-file erase.token --reason incident` | Erase every historical payload and fragment of the stable identity, with a durable typed audit. Authorized retry resumes pending cleanup. |
| `pm vcs recover-lock` | Release the locks of the store and of the index after a confirmed dead writer, or an aged empty legacy lock, and remove the unfinished control files of dead writers, without erase authority. Pending erasure remains denied until authorized cleanup. |

One-sided link changes retain their typed descriptor during merge. Competing pins
raise `link_merge_conflict`; explicitly stage and commit an agreed descriptor, then
retry the merge. Resolution never silently selects a pin or changes a private layer.

`status` reports `excludedLayers` and `obliterated` separately. Bulk staging skips
layers; explicit staging refuses them. Checkout preserves edited layer bytes while
changing the underlying index. Sparse-view changes and individual restore operations
refuse while layers exist. Removing a layer restores its underlying staged bytes
or removes overlay-only paths. To commit desired overlay changes, remove the layer,
reapply those changes and stage them deliberately.

Erasure inventories unreachable trees, indexes, fragments, valid loose temporary
copies and every registered or previously unlinked shared instance. It refuses
ambiguous copies, affected layers, deduplicated payloads owned by another identity,
missing inventory and unsupported pack/cache artefacts before mutation. Pending denial
is fsynced before deletion and blocks writes until cleanup completes. A crashed
writer's lock can be recovered with `pm vcs recover-lock` without erase authority.
New locks publish complete PID metadata atomically; empty legacy locks require a
one-minute grace period, and a live or unknown owner refuses. Coordinate recovery
without concurrent recovery commands; pending erasure still needs authorized retry.
Fresh bundles/clones reproduce intentional absence. Remote tombstones cannot erase
held local bytes without local authorization. Stale bundles and novel payloads under
a denied FileId fail preflight before storing bytes or moving refs.

When a switch or a restore was killed, some files can be empty or missing. Release its locks and look at the status:

```bash
pm vcs recover-lock
pm vcs status
```

- **After a switch:** When `branch` names the new branch, restore the folders of your project, for example
  `pm vcs restore src`. This completes the switch. When it names the branch before, nothing was changed yet, and you
  can switch again. After a switch to a revision without a branch, look at `head` instead of `branch`.
- **After a restore:** Run the same `pm vcs restore` again.

`pm vcs restore src` takes the files from HEAD. It also replaces your own changes below `src`, staged ones too. If you
have some there, name the unfinished files instead of the folder. A file that you name itself is always
replaced. An untracked file below a folder is replaced only when it is empty, or when it is the unfinished file of the
killed command.

The receipt certifies **native provenance erasure**: every pm-vcs-derived content
representation of the selected object identities has been removed from owned
loose objects, pack members, native fragment compositions, managed local exports
and known shared working copies. Native operation summaries are conservatively
redacted. Identifier-only history, terminal denials, paths and audit facts remain;
reads of erased content return `obliterated`, and undo cannot reconstruct it.
Native transformations publish source-identity certificates before payload bytes;
the closure follows merge/replay, conflict, staging and rendering outputs across
FileIds. Unknown legacy or imported payload provenance refuses erasure with
`uncatalogued_provenance` and object identities before deletion, while reads and
exports remain supported. Composition proofs memoize distinct objects and check
the deadline and store lease per node/edge; logical content at 256 MiB, aggregate
cache at 512 MiB or one million edges refuses before deletion.

Native derivation certificates retain the complete transitive input set, including
manifest pages and fragments, after GC removes intermediate objects. GC upgrades
old direct-parent certificates before sweeping; missing old ancestry or missing
input certificates remains unknown and refuses erasure before deletion. Normal
GC retains the certificates. Whole blobs, manifests and fragment sets with the same
reconstructed bytes share a durable whole-content identity. Canonical record, link
and conflict payloads also retain the blob identity of their literal bytes. Certificates retain
that identity and the composition members, so collecting a container cannot hide
an equivalent representation or anything derived from it. See [provenance across garbage collection](docs/links-layers-obliteration.md#provenance-across-garbage-collection).

User-authored files and metadata, including alternate encodings, are independent
data. Their coincidental resemblance to selected content does not establish
provenance. Caller-owned export buffers, external export destinations, legacy
unregistered exports, other clones, backups, snapshots and physical-media recovery
are outside the certificate. Repository-local ordinary and signed CLI exports are registered with
native object inventories and byte hashes; changed artifacts refuse deletion.
Existing files cannot be adopted as managed exports by overwriting them.
Native working-file writes also persist source IDs and a birth identity before
bytes, so an interrupted index publication cannot lose ownership. Replaced outputs
refuse before deletion.

`audit.suspected_residue` reports a bounded defense-in-depth observation;
`audit.limited` reports exhausted or missing diagnostic evidence. The audit checks
raw native members and physical bytes plus declared native JSON strings, with a
16 MiB shared work budget and eight JSON levels. It does not guess recursive URL,
hex, base64 or compression encodings in user content, prove absence, or refuse
erasure or staging because a benign value resembles an encoding.

Complete native storage parsing, ownership checks, shared-FileId conflicts,
physical-copy plans and descriptor/pathname verification remain mandatory.
Native storage verification binds each parsed file to a byte hash and rechecks it
at the final catalogue barrier; timestamps alone do not establish content stability. Accountability requires two
matching scans, with namespace checks after the final file rehashes, while the
store lease excludes native writers. See the [input and concurrency contract](docs/links-layers-obliteration.md).
Unknown storage refuses unless explicitly purged with a receipt and re-verification.
Payload-only resumable upload batches still refuse after erasure because they
carry no FileId provenance. Direct payload writes require a non-denied FileId;
known object/content identities and native compositions cannot be resurrected.
The operator must exclude concurrent filesystem edits outside pm-vcs. Windows
uses file fsync and synchronous namespace acknowledgment with weaker power-loss
assurance than POSIX directory fsync. See the
[composition and erasure design](docs/links-layers-obliteration.md).

Engine APIs live in `engine/repo.ts`: `identity`, `setAuthority`, `stageLink`, `links`,
`resolveLink`, `addLayer`, `layers`, `removeLayer`, `obliterate`, `obliteratedPaths`,
`readFileState` and `verify`. `ObjectStore.state` returns the discriminated states
`present`, `obliterated`, `missing` and `corrupt`; an erased read throws
`ObliteratedObjectError` with its tombstone ID. See the
[shipped design](docs/links-layers-obliteration.md) for format and security boundaries.

### Git interoperability

pm items today mostly live in git repositories, and pm-vcs can reason about that without
being git. These three are the only commands that touch git:

| command | what it does |
| --- | --- |
| `pm vcs git preflight` | Can *this* git checkout merge tracker data field-aware? |
| `pm vcs git preview <ref>` | What would merging `<ref>` do to tracker data, per item and per field? |
| `pm vcs git items <range>` | Which pm items did this commit range create, modify and close? |

---

## Find the first bad change

Bisect walks the native change graph, including merges. Use an existing item, a known-good revision and a test available in each candidate.

```text
pm vcs bisect start good-release main --item project-regression --command "npm test" --max-steps 8
pm vcs bisect run
pm vcs bisect status --json --full
pm vcs bisect run --max-steps 32
pm vcs bisect reset
```

If you link a test with `pm test` first, commit the item and history changes before starting bisect.

Each candidate runs in an isolated native checkout. The original files and HEAD
stay in place. Runs pause at the saved step limit (default 128) and resume with
`run` after a limit, interruption or process death. Exit 125 skips an untestable
candidate; manual `skip` is also available. The final report names the first bad
stable change and its provenance, or reports ambiguity when unresolved candidates
could contain the regression. Start, per-change results, halts and the verdict
are recorded as evidence on the item. See [the full bisect contract](docs/bisect.md).

## Indexed pack storage

Destructive operations validate the complete request before recording an exact
deletion set. Crashes retain recoverable receipts; recovery never adds fresh
files to an old set. Inspect bounded TOON/JSON status with
`pm vcs destructive-receipts --json`. See [destructive operation receipts](docs/destructive-operations.md)
for recovery, typed SDK refusals and the engine path audit.

Pending native ref, detached HEAD, index, merge-state, audit and upload-pin
publications also retain their object roots during GC. Conditional updates recover
all destinations before checking the new predicate, under the store and namespace
leases. A recovered peer value returns `ref_changed`/`head_changed` rather than
being silently overwritten. See [publication recovery](docs/destructive-operations.md)
for missing-target cancellation and bounded verification.

`pm vcs compact` durably replaces loose objects with bounded indexed packs.
SHA-256 identities still name the uncompressed typed frame, so refs, bundles,
manifest ranges and upload pins keep the same addresses. Independently compressed
members permit verified reads of a single range without decompressing a whole pack.
The command returns compact TOON by default; add `--json` for JSON counts, physical
bytes and explicit skip reasons (at most 20, with exact omission counts). It works in a plain tracker without Git.

```sh
pm vcs compact --json
pm vcs verify
pm vcs gc
```

`pm vcs gc` previews reachability-based collection. Run `pm vcs gc --apply` to apply it.

The SDK exposes `ObjectStore.compact(): PackReport` and typed `PackRefusal`
errors with `code` and `remedy`. Publication and retirement use the existing
shared store lease. An interrupted writer requires `pm vcs recover-lock` before
retrying; the retry removes only owned staging jobs and converges without
changing object addresses. Unknown records are skipped and reported. Pack
corruption refuses retirement and collection. Objects over the 16 MiB packing
bound remain loose. Authorized erasure first materializes verified loose copies
and retires every pack, then applies the existing permanent denial and physical
deletion proof. GC rewrites packed survivors when collecting packed members.

Relative SDK storage roots are bound when the handle is constructed; compaction,
reads and recovery keep using that store after a working-directory change.

See the [format, recovery and SDK example](docs/indexed-packs.md).

Pack and loose reads share a generation protocol with up to eight resolution attempts. Streams
retain an open representation through unpack/repack, and authorized denials stop
subsequent output. The [pack storage guide](docs/indexed-packs.md#concurrent-readers-and-platform-durability)
describes Windows durability and the real non-git GC acceptance test.

## Without git

Native commits, refs, history, merges, capability-limited change bundles, transports, signing, annotation,
bisect, semantic validation checkpoints and tracker change lenses work in a plain-directory PM project without a git executable. Bisect
predicates must supply their own dependencies. The optional `vcs git` interoperability
commands need a git repository and refuse with an actionable diagnostic otherwise.

## The part that matters: per-field merge

For JSON items, use `--record-path 'items/*.json'`. Configure field rules with `--set-field 'tags:set,history:sequence,updated_at:timestamp'`.

### Field strategies

| strategy | rule |
| --- | --- |
| `scalar` (default) | One side changed it, that side wins. Both changed it differently, it conflicts — alone. |
| `set` | Both sides' members survive, duplicates collapse, order normalised. |
| `sequence` | Append-only. Both sides' additions survive in deterministic order. |
| `timestamp` | Both sides must provide valid timestamps; the chronologically latest value wins. |

A genuine disagreement still conflicts, and says exactly what disagreed:

```console
$ pm vcs merge y --fail-on-conflict
Error: Merging y left 1 conflict(s): items/pm-1.json (status)
```

`priority`, `tags` and `history` merged. Only `status` is unresolved.

### Records are canonicalised on the way in

A configured record path is parsed and re-encoded canonically when staged, so two agents
whose editors disagree about key order or indentation produce **one object id**. A file whose
formatting moved does not register as changed. This is not cosmetic: it is what keeps a
reformat from presenting as a conflict.

---

## How it is built

```
engine/objects.ts    SHA-256 content addressing over `<type> <byteLength>\0<payload>`.
                     zlib loose objects, temp-file-and-rename writes. Reads re-hash rather
                     than trusting the filename, so silent corruption is detectable.
engine/model.ts      Canonical encodings for trees, commits and records. Trees sort by byte
                     order, never locale collation — a tree must not hash two ways under two
                     LANG settings.
engine/refs.ts       Branches, tags, HEAD (symbolic or detached), compare-and-swap updates.
engine/diff.ts       Myers O(ND) line diff, hunk grouping, unified rendering.
engine/merge.ts      Commit-DAG reachability, minimal merge bases, diff3 content merge.
engine/records.ts    Per-field record merge; append-only log union.
engine/attribution.ts Stable file identities and PM item ↔ file/change history joins.
engine/worktree.ts   Versioned index with racy-clean-safe stat caching, working-tree scan,
                     untracked-safe tree materialization, and three-way status.
engine/ignore.ts     An always-ignored set plus `.pmvcsignore`.
engine/config.ts     Which paths hold records and how their fields merge — per repository,
                     so two agents cannot disagree about it.
engine/oplog.ts      Append-only operation log; `undo`.
engine/bundle.ts     Export and import, verifying every object against its own id.
engine/transport.ts Async transport interface, capability negotiation and filesystem receiver policy.
engine/http-protocol.ts Shared HTTP envelopes, validation, denial bytes and transfer bounds.
engine/http-transport.ts HTTP(S) client implementing the same transport.
engine/serve.ts      node:http server delegating authorized operations to FileTransport.
engine/repo.ts       The porcelain.
```

### Repository layout

```
.pmvcs/
  format          repository format version
  HEAD            "ref: refs/heads/main", or a raw object id when detached
  config.json     record paths and field strategies
  index           the staging area; updated atomically under index.lock
  refs/heads/*    branch tips
  refs/tags/*
  objects/ab/cd…  zlib-deflated, content-addressed by SHA-256
  oplog.jsonl     append-only operation log
```

### Object kinds

| kind | holds |
| --- | --- |
| `blob` | raw bytes |
| `tree` | sorted entries with mode, object id, stable file identity and copy provenance |
| `commit` | a tree, parents, author, committer, message, stable change id and PM item associations |
| `record` | **a structured document as canonically ordered fields** |
| `manifest` | fixed or content-defined fragment addresses and byte lengths |
| `series` | portable patch-series metadata |
| `link` | immutable target repository identity, commit ID and exact file mappings |
| `tombstone` | terminal FileId, affected addresses and bounded audit metadata |
| `conflict` | one field or hunk, with separately addressed base/ours/theirs |

`record` is the one git does not have, and the reason this system exists.

---

## Safety

pm-vcs is usually initialised *inside* an existing checkout, so it treats the working tree as
something it shares rather than owns.

`.pmvcs`, `.git`, `.hg`, `.svn`, `.bzr`, `_darcs`, `CVS` and `node_modules` are **always** ignored and
**cannot be re-included** — not by `.pmvcsignore`, and not by a commit whose tree names a path
inside them. Materialization filters the target tree, so history recorded before the rules
existed still cannot write over another tool's state. This is pinned by a test that builds a
deliberately hostile commit naming `.git/HEAD` and asserts it materializes to nothing.

The installation-owned `.pm-cli/runtime/` directory is also **always excluded** at
any depth and in every case spelling. It contains transient CLI state, including
telemetry queues and the concurrently created/removed `telemetry/flush.lock` directory.
The walk prunes this runtime subtree before descent, project negations cannot
re-include it, and materialization cannot overwrite it. This does not blanket-ignore
`.pm-cli/`: settings and other non-runtime paths follow the usual rules. The next
add removes visible legacy runtime entries from an older index.

Working-tree enumeration tolerates children that disappear or become non-directories
between listing and descent/stat (`ENOENT` or `ENOTDIR`). Only the affected child is
omitted from that enumeration; an unavailable walk root and all other I/O failures
still fail. The walk is a filesystem observation, not a snapshot of concurrent edits.

The `.pmvcs` name is reserved at **every depth**, including a leaf entry, and in every
case spelling (`.PMVCS`, `.PmVcS`). A parent repository tracks a child repository's source
and PM records, while keeping the child's credentials, objects, refs and private state
out of staging, commits and status. Add removes legacy control and alias entries from the index,
including outside the sparse view.
Ordinary commits and merge continuation refuse control entries
until they are removed. Stored trees cannot write or remove control paths through
checkout, restore or sparse-view changes, and empty control directories survive pruning.

Filesystem aliases are fenced before content access: ancestor symlinks are never
traversed, and materialization and restore never overwrite a leaf symlink. Staging can
record an ordinary direct leaf link as target text; control targets, dangling control
aliases and link chains are excluded. These protections cannot be negated. Naming a
protected path or an ignored file explicitly with add produces a `path_ignored` refusal.
A named ignored folder is accepted when it has a stageable descendant. A replacement
file is refused with `replacement_blocked` when an indexed descendant is outside the view,
owned by a private layer, or has a denied identity.
A file that took the place of an indexed directory is staged in its place, and the files that were in the directory are staged as deletions.
Folder and whole-tree adds limit ordinary paths to the active sparse view. A file
named directly can be staged outside the view when it is present.
Restore refuses explicitly named protected paths with the same code.

On Linux with available procfs descriptor paths, materialization, restore and pruning
pin directories across concurrent ancestor replacement. Other platforms, and Linux
without usable procfs, use a portable fallback that verifies every captured ancestor's
device/inode identity with `lstat` immediately before and after each mutation. A detected
directory or leaf replacement refuses with `worktree_path_changed`. Exclusive file
creation uses `O_NOFOLLOW` where available; leaf checks and descriptor identity checks
also apply on Windows. Writes and chmod use fresh file descriptors, and deletions are
non-recursive. The portable fallback narrows but **cannot close the race between the
final verification and a pathname syscall**, because Node exposes no `openat`; a refusal
can occur after a redirected mutation. A refused operation can leave ordinary worktree
files partially changed; its replacement index is not published. See
[working-tree mutation protection](docs/working-tree-mutations.md) for the exact limits.

`.pmvcsignore` adds project patterns with gitignore-like semantics: `#` comments, a trailing
slash for a directory, a pattern without `/` matching by basename at any depth, and `!` to
re-include. Staging an ignored path *by name* is refused rather than skipped — staging
nothing while reporting success is how a commit ends up missing a file.

The native forge serves patch series and review records through the same repository
grants as refs and objects. Agents can propose → review → land with
[the served forge workflow](docs/served-forge.md). Review updates merge per field,
and genuine same-field disagreements record both values and their deterministic
resolution. Series publication checks receiver-owned FileId leases under the
declared landing branch scope.

Served pushes re-hash every arriving object and verify the complete reachable closure before
publishing refs. The same fast-forward and compare-and-swap rules apply to file and HTTP
remotes. Native `.agents/pm/history/*.jsonl` histories that preserve their base prefix merge
through an append-only multiset union: each byte-identical event keeps the base count
plus `max(left_extra, right_extra)`. Cherry-picked or doubly merged events replay once;
two identical appends on one branch remain two. Base bytes and timestamp ordering are
preserved, and whitespace-distinct lines remain distinct. Rewritten prefixes retain
conflict handling. See [merge semantics](ARCHITECTURE.md#6-diff-and-merge) for the
line boundaries, ordering and separate PM hash-chain reconciliation contract.

Authorization runs before repository access. Missing repositories, invalid tokens, wrong
repository scopes and unsafe names return identical HTTP response bytes, including headers.
Fixed denials use the single sentinel `Date: Thu, 01 Jan 1970 00:00:00 GMT`
and `Cache-Control: no-store` under both Node and Bun. Bun 1.3.5's `node:http`
bridge inserts a current Date despite `sendDate=false` or `removeHeader("date")`;
an empty Date suppresses insertion but is not a valid HTTP date. The portable
policy bounds the Date to one fixed, valid value, independent of wall time,
process lifetime and repository. It is a denial sentinel, not an origin timestamp;
clients must not use it as a clock and proxies must preserve these headers for
byte stability. Denials must never be cached. Raw response tests span more than
one second under each native runtime. HTTP parser failures before the request
handler (for example a missing Host) retain the runtime's own response.
A read-only token receives 403 on write endpoints only when its repository exists and is
readable. Traversal spellings, symlink repository/control aliases and linked instances are
refused. Operators own the served filesystem: this is a repository authorization boundary,
not protection against an operator changing the filesystem during a request.

Requests are limited to 512 MiB on write endpoints and 16 MiB on read endpoints, 10,000 fetch refs or ref updates, 100,000 haves or objects,
and 4,096 upload sessions per repository. Old sessions are evicted; objects remain available
for retry, but an evicted session loses its delivery receipt. Upload sessions are also bounded
cumulatively — 1,000,000 accepted objects and 4 GiB of decoded object bytes between publications,
configurable through the server's limits — because a reused session keeps every receipt it has
accepted until it publishes. Past either cumulative bound the upload is refused with
`limit_exceeded`, the session's receipts are released with it, and a publication under that
session id afterwards reports a fresh session's empty receipt. A publication clears the charge
with the receipts, refused publications included. Tokens load at startup and
require a restart to rotate. Without `--auth`, served repositories are read-only unless
`--allow-unauthenticated-writes` is passed.
Keep the default loopback binding for local use; use TLS termination when carrying bearer
tokens beyond loopback. The TLS-terminating proxy must forward `Host` as the bound server
address and port, for example nginx `proxy_set_header Host 127.0.0.1:<port>;` for a loopback
bind. Replace `<port>` with the server's listening port; forwarding the public hostname
instead fails host validation and returns the fixed denial. Token-bearing remote URLs are
sensitive local configuration; do not publish them. Client connection errors redact
credentials and redirects are refused.

---

## Serving a repository

Serve an existing repository in the foreground:

```text
pm vcs serve --root project --listen 127.0.0.1:0 --auth tokens.json
```

The command reports the chosen ephemeral port and runs until stopped. A repository passed
as `--root` is available at the base URL. A parent root exposes its repositories by relative
name, including nested names such as `tenant/project`. At startup the server enumerates
repository directories into a catalogue of canonical names and real paths. Requests resolve
only by exact catalogue lookup; request text is never joined into a filesystem path. With
authentication enabled, requests without any candidate repository in scope are denied before
catalogue access.

The unambiguous wire layout is POST `/<repository>/.pmvcs/<endpoint>` (or
`/.pmvcs/<endpoint>` for the root). The reserved `.pmvcs` control segment
cannot occur in a catalogued repository name at any depth; discovery refuses
repositories at or below such names. Thus `/tenant/.pmvcs/objects/fetch` always
fetches the parent's objects while `/tenant/objects/.pmvcs/fetch` fetches the
nested repository's history, with open access or any combination of grants.
The HTTP advertisement adds the optional `explicit-endpoints` capability.
Clients negotiate it through the legacy, unambiguous `advertise` endpoint and
then use the explicit layout. Every direct transport operation negotiates before
its first repository request and caches the result, including `missingObjects`
and `uploadObjects`. Servers without that capability retain the legacy layout.

Legacy `/<repository>/<endpoint>` requests remain compatibility aliases.
Their existing scope-first, deepest-catalogued resolution is preserved: a token
granted only `tenant` can use `/tenant/objects/fetch` without observing an
out-of-scope nested repository. With both grants or without authentication,
that ambiguous legacy URL still selects the nested history endpoint; clients
needing the parent object endpoint must negotiate the explicit layout. An
authorized lookup of an unknown name triggers at most one rescan per second. Each scan
examines at most 10,000 directory entries and descends at most 32 levels; repositories beyond
those bounds receive the same denial as unknown names. Use a narrower root for larger trees.
Symlink aliases, escaping symlinks and linked instances are refused, including aliases
introduced after discovery. The tokens file is a JSON array:

```json
[
  { "token": "example-read-token", "repository": "", "access": "read" },
  { "token": "example-write-token", "repository": "", "access": "write" },
  { "token": "example-tenant-token", "repository": "tenant/project", "access": "write" }
]
```

The empty repository name grants the root repository. A write grant includes read access;
all other repositories are denied. Replace the example tokens with private random secrets.

Without `--auth`, every repository is served **readable**: fetch and clone work for anyone who
can reach the port, and every mutating endpoint refuses until the operator passes
`--allow-unauthenticated-writes` — the explicit override for a port fenced another way. The
server is an agent transport, not a web service, so it also refuses requests a browser would
send: any request carrying an `Origin` header, any request whose `Host` is not the bound
address and port (which is how a DNS-rebound page would read an answer it is not allowed to read), and
any mutating request whose content type is not JSON (the one shape a cross-site page can send
without a preflight this server never answers). A wildcard bind accepts address literals
in `Host` at the bound port; reach such a server by its address, or bind to the name you use.

Use the reported port. In the clone, initialize pm if needed and install `pm-vcs` with `pm package install npm:pm-vcs --project`. The remaining commands need receiver credentials and publication leases.

```text
PM_VCS_TOKEN="$WRITE_TOKEN" pm vcs clone http://127.0.0.1:43210 agent-a
pm vcs remote add upstream http://127.0.0.1:43210
PM_VCS_TOKEN_UPSTREAM="$READ_TOKEN" pm vcs fetch upstream
pm vcs merge upstream/main
PM_VCS_TOKEN="$WRITE_TOKEN" pm vcs push origin
pm vcs verify
```

Use environment variables populated from your secret manager. `PM_VCS_TOKEN_<REMOTE>`
(uppercase remote name, punctuation replaced with underscores) overrides `PM_VCS_TOKEN`,
which overrides the stored credential. Environment credentials are never persisted.
A non-empty `PM_VCS_TOKEN` is not host-scoped: a clone sends it to the host in the supplied URL
(it takes precedence over URL userinfo), so set it only when every clone target is trusted; prefer
the per-remote `PM_VCS_TOKEN_<REMOTE>` form.
A non-empty bearer token is only ever sent to `https://` remotes, or to a loopback `http://`
remote — a token on plain `http://` to any other host is refused with an error naming the
fix, because it would be a credential handed to every observer on the wire.
For compatibility, URL userinfo supplied to clone or remote add is moved into the local
`.pmvcs/credentials.json`; `.pmvcs/remotes.json`, receipts and diagnostics contain clean URLs.
Existing credential-bearing remote maps migrate on first read. The credentials file is
created with mode 0600 and existing permissions are repaired on read. If repair fails with
EPERM or EROFS, reading is allowed only when no group or world permission bits are set;
otherwise the error is raised. File fetch/push does not read bearer credentials. Windows does not
enforce POSIX mode bits; restrict access with filesystem ACLs or use environment tokens.
Removing a remote also removes its stored credential. Rotate any previously exposed tokens;
migration cannot erase old transcripts or operation logs.

The native VCS always excludes the PM tracker's runtime caches, search indexes, locks,
transactions and checkpoints using the SDK's runtime fence and resolved tracker root.
`search/eval-queries.json` remains eligible for tracking. These exclusions apply to status,
staging and materialization and cannot be overridden by `.pmvcsignore` negations; the next
add removes runtime entries left in an older index. Item records and history remain tracked.

Clone adopts the same record configuration as a file clone. Only an absent
`.pmvcs/config.json` uses default record settings for older repositories.
Unreadable files (including permission failures and directories), invalid JSON
and schema-invalid configuration refuse with typed `bad_config` errors naming
the path. Only omitted fields use field defaults; explicit null paths, policy or
field maps are invalid; HTTP advertisement refuses rather than advertising empty settings. Ref advertisement, bundle fetch,
verified object upload and publication use the existing transport capabilities. The optional
`object-fetch` capability adds `Transport.fetchObjects(ids)`, returning a verified bundle of
individually named objects, including standalone patch series. Review records travel with
ordinary trees and commits. A series consumer fetches its base and patch history as well as
its series object before importing the series bundle.

---

## Distribution

Clone a source on `main`. In `work`, initialize pm if needed and install `pm-vcs`. Supply an upstream checkout and `origin` leases for `main`.

```text
pm vcs clone /srv/project work
pm vcs remote upstream ../other-checkout
pm vcs fetch upstream
pm vcs branch --remotes
pm vcs merge upstream/main
pm vcs push origin --branch main
```

A clone adopts the source record configuration.

Use `refs/remotes/upstream/main` or `upstream/main` for a fetched branch. A local branch or tag of the same name takes precedence over the shorthand.

`branch --remotes` reports `ahead` and `behind` counts relative to HEAD. `behind 0` means the update can fast-forward the receiver. `ahead 0` means the local branch can fast-forward. Two nonzero counts indicate divergence. An unborn HEAD omits both counts.

Three properties hold, and each exists because the alternative loses an agent's work:

- **A fetch cannot move a local branch.** Branches it learns land under `refs/remotes/`.
  Importing a bundle wholesale would move the receiver's `main` onto the sender's, because a
  bundle names refs as the *sender* knows them — so the receiving agent's commits would become
  reachable from nothing, with nothing in the output saying so. Tags are the exception and keep
  their own names under `refs/tags`, since a tag identifies a point in history rather than one
  repository's view of a branch; one the receiver already uses at a different value is reported
  in `conflictingTags` rather than moved.
- **A push cannot discard a commit the remote has.** The receiving side requires its current
  tip to be an ancestor of what is being pushed, and `--force` is the only way past it.
- **That check is atomic.** Every ref lands as a compare-and-swap against the value the
  pusher observed, so a push decided against a stale advertisement fails instead of landing
  on top of whatever arrived in between.

Only missing objects move. The fetching side offers every commit it holds — its branches, its
tags, and the tracking refs of every remote — the receiving side keeps the ones it recognises,
and everything reachable from that agreed set is excluded from the transfer and declared as a
prerequisite instead.

`clone` adopts the source's record configuration before it writes a single object. A clone
that started from the defaults would store the same paths as blobs rather than records and
merge them line by line: two repositories sharing commit ids while disagreeing about what
those commits mean, each internally consistent and therefore undetectable.

The transport is an interface with two shipped implementations: a filesystem transport, which
is the case that occurs today — several agents, several working trees, one host — and `HttpTransport`, an HTTP
transport that speaks to `pm vcs serve` (see [Serving a repository](#serving-a-repository)).

Export an existing branch to a bundle and import it from the receiving repository:

```text
pm vcs export work.bundle --ref refs/heads/feature
pm vcs import /path/to/work.bundle
```

Import reproduces **identical commit ids**, verifies every object against its own hash before
storing it, and fails whole — naming the missing ids — when a bundle depends on history the
receiver does not have.

---

Depth-limited and blob-filtered clone/fetch, demand hydration, and conservative GC are documented in
[scale history and collection](docs/scale-history-and-gc.md).

## Roadmap

Everything below is tracked as an epic in this repository's own tracker, under
[`pm-vcs-tr2a`](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/epics/pm-vcs-tr2a.toon). The per-capability status table lives in
[ARCHITECTURE.md §11](ARCHITECTURE.md#11-status).

| phase | what it adds | epic |
| --- | --- | --- |
| **2** | Change identities that survive rewriting, plus `describe`, `rebase`, `squash`, `split`, `cherry-pick`, `revert`, `reset`, `restore`, and automatic descendant rebase | [`pm-vcs-ijj7`](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/epics/pm-vcs-ijj7.toon) |
| **3** ✅ | Named remotes, remote-tracking refs, and `clone`/`fetch`/`push` over a transport with reachability-based negotiation | [`pm-vcs-wm40`](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/epics/pm-vcs-wm40.toon) |
| **4** | pm-vcs versioning its own source, with a CI gate proving the tracked history matches the source tree byte for byte | [`pm-vcs-390t`](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/epics/pm-vcs-390t.toon) |
| **5** | The forge: a patch series as an object kind, review state as records, and a served repository | [`pm-vcs-5h6j`](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/epics/pm-vcs-5h6j.toon) |
| **6** | Scale: packed storage, a reachability index, shallow and partial history, and garbage collection bounded by the operation log | [`pm-vcs-b7cb`](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/epics/pm-vcs-b7cb.toon) |
| **7** | Agents never stop on a conflict: opt-in field/hunk conflict objects, tip resolution, ancestor propagation and annotation and linked-test bisect shipped; signing planned | [`pm-vcs-phase7`](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/epics/pm-vcs-phase7.toon) |

---

## Requirements

- Node.js ≥ 22.18 (`engines`), tested on 22 and 26
- `@unbrained/pm-cli` ≥ 2026.10.30 (manifest and peer dependency floor for SDK history snapshots and item-transaction certificates)
- Works under `npm`/`npx` and `bun`/`bunx`
- Runtime dependency: `pako` for bounded native DEFLATE verification, alongside the Node standard library and host-provided pm SDK


## Development

In a source checkout, start with `npm ci`. Run `npm run check` for types, lint and duplication. `npm run release:check` includes `npm run docstring`, `npm run coverage` and `npm run pack:check`.

The c8 coverage gate instruments every production TypeScript file at the root and under
`src/`, `engine/` and `scripts/` with `--all`. It requires exactly 100% statements, branches,
functions and lines for each file, including self-hosting, bundle handling and the gates
themselves. A never-loaded module fails instead of disappearing from the report. The command
selects `package.json` explicitly so an ambient c8 configuration cannot narrow the inventory.
Collection uses the project's own `coverage/tmp` directory: a nested c8 process must not
inherit and clear its parent's raw records. A real marker-file regression checks that boundary.

ESLint uses the strict policy published by the pinned `pm-ops` package across production
code and tests. It rejects explicit `any`, dynamic and inline type imports, non-erasable
syntax and repository convention violations. The docstring gate uses `pm-ops/docstrings`.
The duplication launcher uses `pm-ops/duplication` with the pinned jscpd 5 binary, a zero
threshold, a 50-token floor and a one-line floor. It enumerates all production sources,
reconciles the detector's scan count at a one-token floor, and rejects empty or incomplete
scans. Detector subprocesses run outside consumer configuration. The pinned fleet analyzer
uses built-in `node:fs` globbing and does not require the `fast-glob` peer.

`test/exact-gates.test.ts` runs real processes against disposable projects to prove omitted
sources, untested branches, forbidden syntax, short clones and hostile configuration fail
closed. It also invokes the operational scripts directly. `release:check` includes lint,
duplication, docstrings and coverage; `prepublishOnly` requires that complete release gate.

Every test entrypoint installs the session allowlist before importing the SDK. Test
children select operational environment keys with `testEnvironment()` and supply
agent identity only as an explicit fixture override; ambient Claude Code, Codex,
`AI_AGENT` and `PM_AGENT_*` state cannot change provenance. Parent V8 instrumentation
is retained in the allowlist for production tools; disposable fixtures explicitly
disable child coverage. A real tool regression checks that instrumentation reaches
the child. The environment regression runs the
three provenance cases in clean and contaminated sessions and audits every child
launch. Annotation fixtures settle their owned tasks, children and watchers before
retry-bounded recursive removal; persistent teardown failures remain test failures.

`pack:check` also runs in `release:check`. It packs without lifecycle scripts (the
release gate builds first), scans every archive member's name and contents for private
paths and credential-shaped strings, and reports categories and line numbers without
echoing matched values. It requires npm and tar. Package documentation is allowlisted
to README-linked guides and examples; certification, audit and receipt records stay
in the repository.

Tests run against real repositories and real filesystems. There are no mocks and no
hand-built `api` doubles: this is filesystem and merge code, and a fake of either would only
assert against the suite's own assumptions.

## Known upstream issues this package works around

- [unbraind/pm-cli#825](https://github.com/unbraind/pm-cli/issues/825) — `FlagDefinition`'s
  index signature defeats excess-property checking, so a misnamed flag field type-checks and
  then aborts activation, dropping every later sibling command. Flags here use `long` /
  `value_name` / `value_type`.
- [unbraind/pm-cli#826](https://github.com/unbraind/pm-cli/issues/826) — an extension command
  cannot both return a structured report and exit non-zero, and a thrown handler error's
  remediation is replaced by a generic line. Gate commands therefore throw, with the
  remediation folded into the message.
- [unbraind/pm-cli#832](https://github.com/unbraind/pm-cli/issues/832) — pm-cli bundles a
  private `pm-vcs` exemplar that claims the `vcs` alias and registers `vcs log` / `vcs merge`,
  with no way for a package author to detect the collision. Enabling both in one workspace is
  not supported.

## License

MIT

Publication requires explicit stable FileId leases, including renamed, deleted and
historical files. Large fragmented content uses bounded manifest hierarchies;
legacy flat manifests remain readable through verified bounded streams. See
[publication lease workflows and manifest API contracts](docs/publication-leases-and-manifests.md).


For agents, `pm vcs merge <revision> --record-conflicts` records genuine field or
text disagreements and allows the next commit. Read the flat `conflicts` table
in `status`, `show`, `log` or `items`, then resolve at HEAD with
`pm vcs resolve <path> --field status --take theirs` (or `--take ours`, `--take base`,
`--value done`). Working PM documents stay readable. `--fail-on-conflict` preserves
the previous stopping behavior. Use `--at <revision>` to insert a resolution after an ancestor and replay every
branch/tag descendant with stable change IDs and one undoable operation. Descendant
edits to that unit remain readable and become new recorded conflicts. An unreachable
stored ancestor refuses without recording an operation. See
[Phase 7 child 2](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-p7resolve.toon); structural conflicts
still need explicit reconciliation. See the [storage contract](ARCHITECTURE.md#phase-7-conflict-storage-contract).


`pm vcs annotate <path>` groups consecutive text lines from one change. Use
`--full` for one row per line, or `--at <revision-or-change-id>` for an immutable
snapshot. Structured PM documents report scalar fields and individual list
entries as JSON-pointer units. Rows include stable change IDs, authors, linked
PM items and recorded agent harness/model provenance. Renames and copies retain
attribution through stable file identities. Unresolved alternatives retain their
multiple origins; shallow or missing ancestry is explicit. See the
[annotation contract](ARCHITECTURE.md#phase-7-annotation-contract) and
[tracker item](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-p7annotate.toon).

## Signing changes in agent teams

Give every agent identity its own Ed25519 key pair. Keep private keys in an
external secret directory (`AGENT_KEYS` below), outside every working tree,
and share only public keys with the orchestrator. Generate keys with Node's
standard library, for example in that external directory:

```text
node --input-type=module -e 'import {generateKeyPairSync} from "node:crypto"; import {writeFileSync} from "node:fs"; const k=generateKeyPairSync("ed25519"); writeFileSync("agent-a.pem",k.privateKey.export({type:"pkcs8",format:"pem"}),{mode:0o600}); writeFileSync("agent-a.pub.pem",k.publicKey.export({type:"spki",format:"pem"}));'
```

The orchestrator verifies the public-key fingerprint through an independent
channel and trusts it **on the receiving repository**, bound to the email in
the agent's stored author identity:

```text
pm vcs trust-key agent-a@example.invalid "$AGENT_KEYS/agent-a.pub.pem"
```

That enables enforcement in repo config and writes the receiver-owned trusted-key
file. Each agent commits under its own author identity, then explicitly signs:

```text
pm --author 'Agent A <agent-a@example.invalid>' vcs commit --message 'Implement the change'
pm vcs sign HEAD --key "$AGENT_KEYS/agent-a.pem"
pm vcs verify --signatures
pm vcs push origin
```

Existing FileId publication leases are still required. Sign each reachable
historical change when enabling policy on an existing repository. Signing an
ancestor replays descendants while preserving their identities and unchanged
attestations. An ancestry-only rewrite retains validity; changed signed content
becomes unsigned and must be signed again. Use `pm vcs undo` to undo signing.

To stop trusting an agent key, set `FINGERPRINT` to the `keyId` returned by
`pm vcs trust-key`. Set `EFFECTIVE_AT` to the desired UTC timestamp and run on the receiver:

```text
pm vcs revoke-key "$FINGERPRINT" --effective-at "$EFFECTIVE_AT"
```

Omit `--effective-at` for immediate revocation. Revocation and publication share
one writer lock. Revoked historical signatures also refuse publication: trust a
replacement public key and explicitly re-sign the affected reachable versions.
Both filesystem and served HTTP receivers refuse the whole ref batch for
unsigned, untrusted, revoked, malformed or tampered changes. See the
[payload, policy and threat model](docs/change-signatures.md) and
[pm item](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-p7sign.toon).

## Tracker-semantic change lenses

`pm vcs explain HEAD --lenses lifecycle,dependency,evidence,policy --limit 20`
explains a native change against its first parent with exact immutable object
citations. Lenses are opt in; the default shows ordinary field/text provenance.
Canonical SDK-valid items receive lifecycle, dependency, recorded evidence and
declared item policy labels. Malformed tracker objects stay opaque. These views
never rewrite content or execute evidence. JSON (`--json`) and default TOON share
bounded pages and explicit omission receipts. See the [contract and SDK/CLI
example](docs/tracker-lenses.md) for fields, refusals and continuation.


Core history continues to own tracker event records; lenses interpret immutable
native VCS changes.

## Semantic validation checkpoints

`pm vcs checkpoint attach` binds one exact durable core assurance assertion to a
stable native change. Its fingerprint covers explicitly selected top-level record
fields and policy dependencies in the immutable native tree, including file
identity, mode, copy provenance, field absence and selector definitions. The native
canonical tree-entry encoder binds every stored metadata attribute. Whole-file
selections bind the content object id; field selections substitute the canonical
selected-field digest so unrelated fields can still change. Unselected field edits,
comments on other fields, descriptions and parent-only rewrites retain evidence.
Selected field edits, deletion, moves, conflict units, file replacement and policy
changes require validation again. Order inside a selected collection is significant.
New native changes need their own checkpoint; a checkpoint is never inherited
from an ancestor merely because the assertion name matches.

An attached claim is immutable. Attaching identical normalized content is a no-op,
preserving the commit, signature and operation log. Replacing it, including widening
its scope or changing dependencies, requires a new durable evaluation for the current
native tree and the exact replacement selectors: `evaluated_at` must be later than
the attached receipt, and both the evidence digest and fingerprint must change.
Reusing the original receipt refuses even when the native tree itself is unchanged.
Claims made with an older fingerprint encoding fail closed and need revalidation.

Core assurance still owns contracts, evaluation and durable receipts. First run
and record the actual core gate using the **native tree id** as its `tree_id`.
Choose the exact gate, assertion and `evaluated_at` from `pm assurance verdicts`.
The assertion must pass with proven negative controls and a positive population;
dry runs, incomplete results and ambiguous receipts refuse. Other assertions in
the same gate remain independent. The newest 1000 matching gate receipts are
searched through the core SDK's verified workspace history.

Adapt [the example request](docs/checkpoint-example.json) to actual tracked paths
and the captured receipt; its zero tree id is a placeholder. Include every input
that can affect the contract in `scope` or `dependencies`, including the assurance
registry, external policy revision files, configuration and implementation files.
Omitted inputs cannot invalidate evidence. Omit `fields` to bind the entire file;
field selection requires a configured native record. Paths are exact, relative
and unique within each selection list; no globs or implicit dependency traversal.

Supply the checkpoint request and receipt.

```text
pm vcs checkpoint attach HEAD --input checkpoint.json --json
pm vcs checkpoint inspect HEAD --limit 20
pm vcs checkpoint inspect HEAD --json
```

On the receiving native repository, install required scopes with
`pm vcs checkpoint policy --input required-checkpoints.json`.

`required-checkpoints.json` is an array of request objects with `receipt` removed.
Receiver policy is private administrative state in `.pmvcs/checkpoint-policy.json`;
it must be configured independently on each receiver and is never copied from
sender advertisements. An empty array disables requirements. Malformed/unreadable
policy refuses publication. Publication checks **every proposed tip**, including
force pushes, no-op ref updates and native forge series tips, inside the existing shared writer lease and
ref transaction. It rechecks all carried claims and receiver requirements, so an
old claim, a missing claim or a narrower scope cannot satisfy the changed scope.
Historical claims describe their own snapshots; requirements apply to published
tips, rather than retroactively requiring claims on legacy ancestry.

The typed SDK exports `CheckpointRequest`, `CheckpointRequirement`,
`SemanticCheckpoint`, `CheckpointReport`, `CheckpointRefusal`,
`loadCheckpointReceipt`, `createSemanticCheckpoint`, `inspectCheckpoints` and
`updateCheckpointPolicy` from `pm-vcs`. Use `Repository.checkpoint` for atomic
attachment, descendant replay and operation-log undo. Backend hosts can pass
an authenticated `AssuranceGateVerdict` directly; the directory command reads it
through the core SDK. Neither path evaluates contracts or runs tests itself.

```ts
import { loadCheckpointReceipt, inspectCheckpoints } from "pm-vcs";
import { readCommit } from "pm-vcs/dist/engine/model.js";

const verdict = await loadCheckpointReceipt(trackerRoot, request);
repository.checkpoint("HEAD", request, verdict, committer, new Date());
const id = repository.resolve("HEAD");
const report = inspectCheckpoints(repository.objects, id,
  readCommit(repository.objects, id), requiredScopes);
```

Inspection is read-only: `ok` is the authoritative diagnostic predicate; an
invalid diagnostic still returns structured rows. Publication refuses nonzero.
Default TOON and host `--json` contain only ids, statuses, remedies, total and
omitted counts. All claims are checked before `--limit` (1..100, default 20)
compacts the output; claims and receiver requirements are each bounded to 32.
SDK refusals carry `code` and `remedy`, with the remedy also in the message for
CLI/HTTP consumers. Checkpoints retain stale claims visibly until revalidation.

A checkpoint attests scoped reuse of an agent's accepted receipt, rather than
proving that an arbitrary agent executed a test honestly. Native signing supplies
authorship and covers checkpoint headers; changing attached checkpoints clears the old
signature and requires explicit signing again. Wall-clock expiry, package/backend
freshness and review approval remain separate policies. Keep receiver
administration trusted and retain the core history alongside native bundles for
independent receipt auditing.

Indexed-pack and loose readers close owned descriptors before returning or
finishing iteration, including early consumer cancellation. Streaming reads use
a bounded synchronous decoder; see the [descriptor ownership contract](docs/indexed-packs.md#descriptor-ownership)
and its per-operation, low-descriptor-limit regression checks.

Obliteration certifies only fully accountable object storage: every regular file
must be a complete native loose object or checksummed pack, and no accounted
object may have an erased identity or payload. Foreign, renamed or partial files
return `unverifiable`, even when no payload signature matches. Explicit
`pm vcs obliterate <file-id> --purge-unaccounted` removes exactly the selected
unaccounted files with an identity-bound receipt, then re-verifies. See
[physical erasure verification](docs/indexed-packs.md#physical-erasure-verification)
for authorization, bounded retries and SDK examples.

Completed purge receipts remain valid audit history after an instance or pack is
removed. Pending root-bound authority is cancelled with a typed reason when its
root disappears or is recreated; a clean current store can then be certified.

Verification refuses incomplete evidence. SDK errors carry `status: "unverified"`
and a named `bound`; integrity and receipt reports carry an overall `verification`
verdict independently of output pagination. Decode errors and exhausted work
bounds cannot certify erasure, integrity, reachability or assurance receipts.
An interrupted GC plan supersedes its former deletion authority when current
reachability protects a recorded candidate, then publishes a fresh exact set.
See the [destructive operation protocol](docs/destructive-operations.md).

Every workflow job granted write permissions, including CodeQL, Dependabot and
reusable workflow calls, requires the exact repository `unbraind/pm-vcs`.
The approval variable controls GitHub releases; it does not impose a local npm
publishing hold. Maintainers run the prepublish checks and authenticate with npm
for local publication. The first local publish uses `--provenance=false`; daily
GitHub OIDC releases keep provenance enabled.
A maintainer enables the disabled workflow after merge with
`gh workflow enable release.yml --repo unbraind/pm-vcs`. Workflow activation is
manual; the package does not install an automatic setup workflow.

### Admit coherent tracker snapshots

`pm vcs commit-tracker "Record verified tracker work" --input selection.json`
commits the current staged source and explicitly selected item/history pairs.
The [selection example](docs/tracker-admission-example.json) uses an unborn
native parent; replace `expectedTip` with the exact current native revision on
an existing branch. IDs are canonical full item IDs, with 1–100 unique entries.
Only `items` and `expectedTip` are accepted; the JSON file is limited to 32 KiB.

The SDK resolves registered type folders and item formats, reads each canonical
document and its exact history bytes, and verifies their agreement using core
history verification. SDK item-transaction markers additionally require a
retained committed journal proving that item's step membership. Missing,
partial, foreign or unreadable transaction evidence produces a retry. If a
selected member was captured before a transaction already certified in another
selected member, only that earlier member becomes an affected retry target. Capture
never repairs history or changes tracker documents. Existing historical formats
continue to be read through the SDK.

A success returns `{ok:true,revision,checked,reused}`. A torn or unavailable pair
returns `{ok:false,code:"tracker_capture_retry",checked,reused,retry:[{id,reason}],remedy}`;
inspect `ok` when using this agent-oriented command. The host renders both compact
TOON (default) and `--json`. A changed native parent throws `tracker_tip_changed`
with a remedy and publishes no revision. Invalid selections are refused before
mutation. All selected pairs must verify before any native index or tip changes.

The public `TrackerCapture` SDK class uses the same admission and publication
path. Construct it with a `Repository`, tracker root and parsed selection, then
call `commit(options, now)`. After a retry, calling `commit` on that same instance
rereads only failed records; successful pairs retain their immutable captured
bytes. A tracker settings change invalidates all retained certificates. A
successful commit consumes the session; overlapping calls on one session refuse
with `tracker_capture_busy` until the active attempt finishes. CLI invocations start fresh sessions;
there is no persisted retry journal and no frozen mutation plan to replay.

Item and history reads are confined to pinned workspace directory and file
descriptors, with no-follow opens and identity checks before and after each SDK
read. Replacing a leaf, ancestor or allowed link target during the read refuses
the pair before publication. Unchanged direct leaf links to ordinary workspace
files retain their dereferenced bytes; external links, ancestor links, chained
links and control-file links retain the `path_ignored` refusal. Verified cached
pairs carry this provenance even if their live files later change or disappear.
Capture currently requires Linux descriptor paths; unavailable descriptor
addressing returns `tracker_source_unsupported` rather than falling back to
pathname checks that cannot prevent ancestor replacement races.

Native publication binds the branch (or detached HEAD) at capture creation,
checks that identity and the expected tip, and reads the latest index while
holding the native writer lease. It stores the certified content directly (canonical SDK fields for configured
native records), bypassing
live-file stat caches. A writer advancing after capture cannot substitute new
item bytes into the revision. Source files are the immutable staged versions.
Each selected pair is a verified historical snapshot; this does not promise
simultaneous latest state across unrelated items or a distributed transaction
with source writers. Native record transport preserves custom status IDs
opaquely; lifecycle roles and admission validity remain owned by the configured
SDK registry. Configured `.toon` and JSON-markdown `.md` record paths use the
same SDK field and status registries for capture, working-file comparisons and ordinary
staging. Blob capture preserves the original bytes and accepts SDK metadata that
exceeds native record limits; configured records return `record_unrepresentable`
with a storage remedy when their metadata cannot be encoded. Captured paths must
be visible in the active view. If an item moved, stage removal of its old indexed
path before capture; duplicate item documents are refused. Ordinary `vcs commit` retains its general file semantics;
use this command when tracker admission is required.

This feature works without Git, including resumable SDK captures, native bundle
export/import and file-transport synchronization. Only the `vcs git` command
group needs a Git repository.

## Install and release approval

Configure npm trusted publishing for `release.yml` using OIDC with provenance. Scheduled and manual runs require `main` and `PM_RELEASE_APPROVED=true`.

### Retire an unpublished release candidate

Dispatch **Daily Release** on `main` with `retire-unpublished=true` and check reconciliation. The next daily run can prepare a fresh candidate after retirement. The input defaults to `false`.

Retirement checks ownership and exact head. It requires no npm version, Git tag, GitHub Release or publish or post-release attempt record. If an attempt was recorded and npm has no tarball, preserve the record for maintainer reconciliation.

### Install from local dependencies or source

Install `pm-vcs` alongside `@unbrained/pm-cli`. Activate it with `npx --no-install pm package install ./node_modules/pm-vcs --project` or `bunx --bun --no-install pm package install ./node_modules/pm-vcs --project`. The SDK uses `main` and `types`.

For a source build, run `npm ci` and `npm pack`. Copy the tarball to your project and pass its filename to `pm package install` with `--project`.
