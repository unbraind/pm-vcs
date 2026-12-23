# Fleet CI v2

PRs and manual dispatch run the quick tier. Required check names remain
`test (22)`, `test (26)`, `windows-acceptance-launcher (22)` and
`windows-acceptance-launcher (26)`. Linux checks use GitHub-hosted Ubuntu;
the Windows checks retain Windows because they verify native launcher, GC and
root-case contracts. Superseded PR runs cancel. Linux shard and release jobs time out at 22 minutes;
Windows jobs at 15 minutes. These are initial bounds pending PR measurements.

| Check or contract | PR Node 22 | PR Node 26 | Deep Node 22/26 × npm/Bun |
| --- | --- | --- | --- |
| npm ci, merge-driver preparation, pinned project extension | yes | yes | every job |
| Strict tracker health, required merge drivers | yes | yes | every job |
| Build and test compilation | yes | yes, in release gate | full release gate |
| Test suite, seeded properties, crash/recovery matrices, representative packed Node consumers | quick | quick, via coverage | full release gate |
| Typecheck, lint, duplication and docstring gates | — | yes | full release gate |
| Per-file coverage, unchanged 100% thresholds and source scope | — | quick | full |
| Native TOON installed CLI acceptance | — | yes | full release gate |
| Stat-cache installed CLI acceptance | — | yes | full release gate |
| Committed self-host bundle hash/import/source equality | — | yes | full release gate |
| Production dependency audit and Git identity audit | — | yes | full release gate |
| Pack dry-run and pack privacy check | — | yes | full release gate |
| Changelog consistency | — | yes | full release gate |
| Release changelog date and publish attestation | — | yes | full release gate |
| Bun graph installation and bunx ephemeral PM launcher | — | yes | graph install every job; bunx smoke in PR tier |
| Native Bun tracker-lenses and change-bundles tests | — | — | both Bun jobs |
| Windows installed PM launcher and native GC/root-case storage tests | separate Windows 22 job | separate Windows 26 job | retained in PR tier |
| Failure coverage artifact, seven-day retention | on failure | on failure | when `Wrapped release checks` fails and produces `lcov.info`, unique matrix names |
| CodeQL analysis | separate workflow for matching paths | separate workflow for matching paths | weekly scan also covers ignored paths |

Every changed path selects code CI, including README-only, docs-only and
tracker-only changes. `test/composition-consumer.test.ts` reads the shipped docs;
`test/packs.test.ts` benchmarks the real tracker, including its data files.
The self-host gate consumes every committed path except its explicit manifest
exclusions. There are therefore no inert data exclusions. Both Linux and Windows
detectors compare actual PR base/head endpoints with NUL-delimited paths and
rename folding disabled. Manual dispatch always selects code CI. Only an empty
PR diff retains the fallback dependency setup, health, changelog and Linux
source-input gates. The pinned pm-github install remains prerequisite setup for
strict health in a fresh checkout.

Node 26 runs all release-gate components in parallel at `PM_TEST_DEPTH=quick`: non-coverage commands and exactly merged coverage shards.
Node 22 runs build, test compilation and quick test shards, with no separate coverage, changelog or packing step. Some tests themselves pack consumers; those
assertions remain. Deep packed acceptance runs native Bun consumers but installs
archives using npm and the PM CLI; it does **not** prove Bun installer or bunx
installation paths. An explicit `bun install --no-save` and pinned bunx PM version
smoke cover those paths without another release gate.

The self-host gate stays in the PR release gate because it guards shipped VCS
object hashing, import and committed source equality. Depth does not weaken its
archive verification. After source, docs, tests and tracker changes are staged,
run `npm run self-host:write -- --staged`, stage `selfhost.bundle` and commit
it with those changes.
Verification never regenerates it.

Deep runs on main pushes, daily at 02:53 UTC and manual dispatch. Changes to
the storage launcher or deep workflow also run the deep matrix on the exact
PR head on GitHub-hosted Ubuntu. Distinct checks are `deep (22, npm)`,
`deep (22, bun)`, `deep (26, npm)` and `deep (26, bun)`.

Quick Linux shards, the quick release gate, deep npm and Bun, the native Bun
contract tests and dependency refresh use the same storage launcher. It
requires 20 GiB and 1,200,000 free inodes on both the checkout and runner scratch
filesystems before running a gate. It owns new `dist` and `coverage`
directories and a fresh test scratch root. It refuses pre-existing output
paths and removes its own outputs after the command group exits. Each full deep gate
still has a separate job. The native Bun contract gate builds its own extension
before the tests pack it with lifecycle scripts disabled.

Preflight reports free bytes and inodes on both mounted volumes. GitHub lists
14 GB for standard public Linux runners. The hosted Node 22 Bun job for
PR #256 measured about 96 GB free at full gate entry. A runner below the floor
refuses the gate with both readings in the log.
[Runner specifications](https://docs.github.com/en/actions/reference/runners/github-hosted-runners#standard-github-hosted-runners-for-public-repositories) ·
[Hosted job](https://github.com/unbraind/pm-vcs/actions/runs/46594944381/job/142461607260)

The launcher logs again before starting the command, before cleanup after
the command finishes, and after cleanup. A preflight refusal goes directly
to the after-cleanup report. Each step uses `exec` so runner cancellation
signals reach the launcher directly. It forwards SIGINT and SIGTERM to
the command group and waits for the entire group before retiring paths.
It limits the graceful stop period and escalates to SIGKILL when needed.
If the launcher cannot verify that the process group has exited, it retains
owned paths, exits nonzero even when the command succeeds, and logs
`gate storage cleanup-deferred` as the final storage report.
The report also measures build files, coverage, raw V8 data
and test scratch, and counts native namespace roots in owned scratch. Only
merge hits from successful quick coverage shards, compact diagnostics from
failed shards, and `lcov.info` when CI Deep’s `Wrapped release checks` fails and
produces that file are kept for upload. Raw V8 records and native fixture receipts
leave the runner with their gate.

The [historical Node 22 failure](https://github.com/unbraind/pm-vcs/actions/runs/40407198356/job/121867905402)
first surfaced while linking a native fixture receipt after the npm gate.
Later, a measured isolated attempt used 4,083,204 KiB of owned scratch and
consumed 974,900 filesystem inodes across the gate. The original failing
runner's limiting resource remains unknown. A bounded replay against the
previous launcher retired scratch but left 2,060 KiB and five inodes of
synthetic build and coverage files across invocations. The workflow regression
exercises consecutive gates with real native fixture receipts and probes
both preflight limits independently. [#154](https://github.com/unbraind/pm-vcs/issues/154)

Deep uses `PM_TEST_DEPTH=full`, `PM_TEST_TIME_SCALE=3`, a 120-minute job timeout,
and cancellation per ref. Main, scheduled and manual runs queue on
`[self-hosted, pm-local]` unless the controller sets `PM_LOCAL_DEEP=off`, which
selects GitHub-hosted Ubuntu. Setup Node restores npm's
GitHub cache only on hosted runners; local runners retain their persistent npm
cache. Setup Bun runs only on hosted runners; local images supply Bun on PATH,
and every deep job logs `bun --version`.

Unset depth means full. Quick uses the deterministic prefix of each large
seeded corpus: one tenth rounded up, at least 25 and capped by the original
count (500 → 50, lifecycle 512 → 25, 128/200 → 25). Seeds and per-case assertions stay
identical. Lifecycle batch size stays 16 with a partial final batch. Large-history checks use 200 commits in quick and the original 2,000 in full,
retaining exact one-read, no-unrelated-read, logarithmic-decision and signature
verification assertions. Memory-limit fixtures retain their original sizes in both tiers. Crash matrices
still enumerate and compare the complete native trace in both tiers; quick
executes the first 25 generated cut ordinals (or every cut when there are fewer
than 25), while deep and unset depth recover every original cut. Crash traces
are a separate corpus from seeded properties: a ten-percent cut prefix still
ran 79–82 cuts in the measured native lifecycle cases and exceeded a ten-minute
focused local budget. The fixed quick prefix preserves the 25-case floor. Completion counts
and timing averages use only the selected cuts. No coverage threshold or source exclusion changes.
The launcher and child environment allowlist propagate both depth and time scale.
Crash subprocess safety budgets scale for slow hardware; finite property corpora
use operation counts instead of an elapsed-time timeout. The 512 TiB refusal
regression asserts exactly one root-object read rather than a one-second deadline.

[#151](https://github.com/unbraind/pm-vcs/issues/151) describes annotation cleanup
hitting ENOTEMPTY on PM lock directories. Main already uses managed fixtures:
owned child close and queued tasks settle before retrying recursive removal
(`maxRetries: 8`); persistent failures remain visible. This rollout verifies that
existing fix and does not claim a new reproduction or change its semantics.

## Evidence and rollout limits

The owner measured 1,163 runner-minutes in one day, median successful PR wall
206 minutes (maximum 358), against fleet usage of 39,929 runner-minutes and about
28 minutes of queueing. The previous PR gate ran four full release checks.
Main [run 43609609072](https://github.com/unbraind/pm-vcs/actions/runs/43609609072)
spent 176m30s on Node 22 and 93m03s on Node 26, each executing npm and Bun gates.
Its slowest measured test was the 512-seed lifecycle model (835 seconds), followed
by large history and exhaustive crash-cut tests. These are historical full-tier
measurements, not controlled quick/full comparisons.

Local validation is limited to typecheck, lint, touched tests and bounded checks.
A full local run is deliberately excluded: the owner reports a previous six-hour
timeout. Quick coverage is deferred to PR CI if the unchanged exhaustive matrices
make a twenty-minute local budget implausible. Record exact commands, measured
quick results, PR job wall times (created → completed, including queueing) and
remaining gaps in Task `pm-vcs-ci-disk-reserve` and the PR. Full-depth certification
belongs to ci-deep after merge; its runtime and the initial quick timeout bounds
remain to be measured. Release workflows, pm-github workflows, verifier scripts,
branch protection and repository variables are outside this change.


## Documentation and tracker gate inputs

Docs/tracker PRs run the complete quick tier, including changelog checking,
release changelog date verification, identity auditing, self-host acceptance and
packed-file privacy.
Self-host acceptance builds first and compares the committed bundle against the
committed tree; verification never rewrites the bundle. A stale README or tracker
snapshot therefore fails before merge.

Gate-script audit: `self-host.ts` includes every tracked path except the three
explicit `self-host.json` exclusions, including documentation and tracker data.
`verify-release-changelog-date.ts` launches `pm-ops/release-changelog-date`,
which checks the hook date policies and invokes the generator on `.agents/pm`.
The workflow steps run the changelog check and date verifier directly so the
shared audit can resolve the generator calls. Build, coverage, packing and the
other release checks continue to run under the storage gate.
`verify-pack-privacy.ts` scans the real shipped README, changelog, architecture,
lore and selected docs. `audit-git-identities.ts` reads the tracked public address
allowlist and all physical Git object identities, so documentation commits retain that gate.
The existing unconditional tracker health check and cheap changelog check remain.

Other release gates were inspected: typecheck/build, lint, duplication and
docstrings target TypeScript/configuration; coverage runs the declared source
and fixture suites; native TOON/stat-cache acceptance uses synthetic projects;
production audit reads dependencies; publish-attestation verification reads
package/workflow shell inputs. The composition consumer tests read current
shipped documentation, and the pack benchmark reads the package tracker; both
belong to the quick suite. Pack dry-run adds no documentation validation beyond
the real archive already inspected by pack checking.

## Review round E

Both assigned checks hit the 30-minute job timeout. The Node 26 log measures 474 and 504 seconds for two benchmark tests: each redundantly runs both in-process and CLI benchmarks, resulting in four full executions. Retain one direct benchmark and one real CLI invocation from a checkout containing spaces. Keep every source and coverage threshold intact. Targeted benchmark and fixture validation records are linked from the package tracker.

The initial cheap tier excluded tracker record formats. Round AT removes those
exclusions because the pack benchmark reads the actual tracker.
`test/ci-routing.test.ts` executes both detectors with documentation, tracker data
and executable paths. Product deadlines, full-depth cases and coverage thresholds are unchanged.

Round F: every new test entrypoint imports session isolation first and child
launches use explicit fixture environments. Executable tracker files retain
PR-time CodeQL analysis. Node 22 now uses the same complete batched suite as
coverage: ordinary files overlap on at most four workers, while the three
core-owning matrices stay serial. No file is removed from either tier.

Run 43771863859 failed its ordinary batch on the routing isolation audit, so
the old runner never reached erasure-storage, erasure-crash-matrix or
exact-gates. Their omitted executions explain the broad coverage shortfalls.
The runner now completes both batches and preserves a nonzero result. The
complete benchmark runs the real CLI with runner-owned instrumentation, covering
the real entry guard. The separate spaced-checkout fixture stays unchanged.

## Quick-fit finite matrices

Explicit finite budgets use `testDepth(full, quick)`; seeded corpora keep their
25-case minimum. `testKinds` selects the first ordinal of every observed named
boundary in quick and returns every original ordinal in full.

| Contract | Quick | Deep / unset |
| --- | --- | --- |
| Reader resolution interruptions | 26 schedules (25 diagonal plus an explicit inventory injection): every reader, all 4 transitions and all 7 resolution boundaries, with live/erased checks | all 700 reader/transition/boundary schedules |
| Pinned-reader external retirement | every reader and loose/packed representation; first occurrence of each native I/O boundary kind | every observed ordinal |
| Absolute and relative SIGKILL pack/unpack/GC sweeps | first occurrence of every named boundary for each operation, preserving relative-root recovery and replay assertions | every native ordinal |
| Pending-root publication model | 1 deterministic seed × (`ref` in all 4 ref namespaces + 5 other root formats) × loose/packed = 18 stores; all 4 namespaces asserted | 8 seeds, 144 stores |
| Lifecycle accountability model | first 25 seeds, all crash kinds and instance/payload pairs asserted | all 512 seeds |
| Composition packed consumer | Node project-installed CLI path (also executes SDK composition and denied merges); prerequisite refusals retained | all 5 built/packed Node/Bun/project-CLI paths |
| Packed conflict resolution | one real-host case for each of the 10 kinds `testKinds` selects (field: boolean, empty, null, number, raw, whitespace; text: empty, json-string, raw, whitespace); direct SDK tests retain all 11 opaque value cases | all 11 packed real-host values |
| Packed move-source and snapshot-release consumers | Node SDK entrypoint with all 7 source and all 3 ownership kinds | Node/Bun × SDK/JSON/TOON × every scenario |
| Complete CDC benchmark | one instrumented real CLI execution | same plus separate checkout-with-spaces invocation |

No source scope, coverage percentage, job timeout or product deadline changes.
The separate benchmark boundary fixtures remain in both depths. Deep retains
all deferred runtime, packaging and real-host combinations.

## Round G file shards and coverage union

Required `test (22)` and `test (26)` checks are always-run aggregates. The former
requires every Node 22 quick shard; the latter requires the parallel non-coverage
release gates and the coverage merge, which depends on every Node 26 shard.
Failures, cancellations and skipped prerequisites fail the code aggregate.
Docs/tracker changes select the same quick shards and release gates as other
source changes because their contents are test inputs.

There are **10 shards per Node line**.
Both matrices call the same deterministic file allocator in
`test/helpers/ci-shards.ts`. It discovers every `test/*.test.ts` at runtime,
then assigns the largest measured files to the least-loaded shard. Timing
entries affect placement only: new files receive a 60-second estimate and still
run, while removed files are never selected. No test file is omitted. The
22-minute hard cap stays unchanged; the projection target is at most 60% of that cap,
including a conservative two-minute setup reserve.

The original eight-shard sizing used complete [run 43808985868](https://github.com/unbraind/pm-vcs/actions/runs/43808985868)
at `c342e00`. Coverage collection took 4,145 seconds across the 14 shards;
Node 22 tests took 3,457 seconds. `test/ci-shard-times.json` records seconds per
file, taking the larger Node 22/26 cost. The weights also retain the slower
observed costs from the first eight-shard run described below. Costs sum top-level test durations only
(no nested-subtest double counting), with each matrix's remaining collection
and process-startup time spread across its 148 files. This gives a conservative
initial 4,278.148-second combined inventory. After the measured outlier and
conflict-suite split below, the inventory is 4,650.216 seconds across 149 files.
Seven perfectly balanced shards already project to 784.317 seconds with setup,
exceeding 720. Eight largest-first shards project to at most 701.639 seconds
(11.69 minutes). Six or fewer cannot fit
either, so eight is the smallest projected fit under this reserve.

Plain sorted round-robin assignment at eight is imbalanced. The shared measured
allocator avoids that clustering. The first eight-shard run showed a slower
Node 22 conflict suite; its 35 unchanged cases are now registered through shared
fixtures by two entrypoints: 28 core cases and 7 real CLI/transfer consumers.
Their observed case totals are 222.742 and 176.107 seconds. No case, seed or
assertion was removed. The largest remaining file is about 260 seconds, below
the per-shard collection budget. Workflow tests
prove complete, unique discovery, consistent matrix/merge counts, deterministic
assignment and the current upper timing budget. The seven- and eight-shard
projections are historical sizing evidence only. Queueing,
WAN setup variance and future file growth require new hosted measurements.
The Windows acceptance launcher jobs are unchanged.

### December 7 rebalance (#271)

Two Node 26 shard 6 attempts were interrupted at the job deadline. The
[interrupted #234 job](https://github.com/unbraind/pm-vcs/actions/runs/47914484131/job/146960751464)
reported the packed raw-values case at 574.158 seconds and then printed
`Interrupted while running` immediately before Node cancelled the active and
queued worktree files. The latter report is not evidence that a fixture was
awaiting an event it missed. The [#234 rerun](https://github.com/unbraind/pm-vcs/actions/runs/47914484131/job/146982988398)
completed in 17m47s, with the packed case alone taking 417.730 seconds.
The independent [#251 rerun](https://github.com/unbraind/pm-vcs/actions/runs/47849236108/job/146793529477)
completed in 15m26s.

The packed raw-values case keeps all ten real-host input kinds, with one pack
and installation. Its own entrypoint gets the fast scratch routing intended
for packed resolution tests and lands alone using the measured slow cost of
574.159 seconds. The remaining consumer weight is rounded up from the top-level
cases in the interrupted #234 job. The race-file weight budgets 164 seconds based on the
interrupted attempt. The unchanged largest-first allocator now projects
10m49s–11m34s across ten shards, including 120 seconds of setup and collection
reserve. The [first ten-shard run](https://github.com/unbraind/pm-vcs/actions/runs/47939643126)
at `b78ab32` measured Node 26 shard 6 at **9m12s**, down from the original
cancelled ~22-minute attempt and the previous 17m47s successful rerun. All
ten coverage shards completed, and the slowest was 9m52s. Its Node 22 aggregate
was superseded by a review-fix push and is not certified by that run.

The two worktree race suites own a per-file watchdog. It runs on a separate
thread so a synchronous filesystem stall can still emit the faulty file name
before the job deadline. Normal teardown terminates and joins it. The walk
suite also independently bounds its Git-free staging child. The inventory,
22-minute cap, required aggregates and coverage thresholds are unchanged.

To reproduce the loaded-race acceptance separately from the required checks,
dispatch CI against the exact branch with `race_stress=true`. That opt-in
adds ten Node 26 jobs with three sequential, single-CPU quick repeats each.
Ordinary PRs do not schedule the stress jobs, and a manual dispatch still runs
the normal required checks without weakening them.

Each coverage artifact contains repository-relative per-file line, branch and
function hits plus original V8 offset ranges. Merge uses the same runtime merger
as the original gate, before calculating percentages. Merging percentages or
line-only branch keys is invalid: dynamically emitted branch ranges may differ
between shards. A real two-file fixture covers a branch and a function exclusively
in each shard and compares the merged totals and hits with an unsharded run.
Missing or duplicate shards and differing Node majors fail closed. Minor and
patch differences within the same major are accepted. Thresholds, source scope,
`npm run coverage`, `npm run release:check` and ci-deep stay unchanged.

The VCS merge invokes c8 report with the original scope, `--all --100 --per-file`,
so every source file and all four original dimensions remain mandatory.

The non-coverage job runs every other original release command, plus the existing
Bun/bunx smoke. Setup, download/merge and required aggregates have their own
bounded jobs. Actual hosted wall times and merged coverage belong in the tracker
and PR body; a projection is not a completed timing or coverage certificate.

The earlier partial-log fourteen-shard estimate is superseded by the complete
run and eight-shard sizing above. The baseline used 147 runner-minutes and 13.6
minutes wall time, but failed merged branch coverage (99.54% in `engine/refs.ts`).
The single uncovered branch was line 299, `if (failure !== undefined) throw failure`:
all fourteen per-shard reports record zero hits at that location. This is a test
gap, not a union-key defect. A focused c8 experiment combining the original raw
refs ranges with the new test reaches 100% in all four dimensions for refs; the
throw-failure location records one hit. That experiment mixes the hosted
26.13.1 collection with a local 26.13.0 witness and is diagnostic evidence only;
full-suite, matching-runtime certification still belongs to the new hosted run. The existing cleanup-failure test throws during
validation, before a completed transaction can report a release failure. A new
depth-independent deterministic test completes two ref updates, injects failures
only when their leases release, and asserts that the first error propagates,
both refs are published, every lock is removed and every descriptor closes.
Thresholds and merger identities stay unchanged.

Direct shard commands publish the package's `node_modules/.bin` through
`GITHUB_PATH` after installation, preserving the npm script environment.
PM CLI integration tests must run rather than skip because `pm` is unavailable.
The workflow contract checks this setup in both shard matrices.

## Eight-shard measured correction

[Run 43813269377](https://github.com/unbraind/pm-vcs/actions/runs/43813269377),
code head `5660350ce41c1ecaed123c39c73b468f89d278cf`, passed all 23 jobs and
the full merged 100/100/100/100 gate across 102 measured files. It used 140.35
summed execution runner-minutes; run creation to final job completion was
979 seconds (16m19s). Quick shard 4 spent 560 seconds queued. Quick shard 8
executed for 925 seconds, missing the sizing target despite passing.

That completed log measures 398.849 seconds in the conflict suite, compared
with its old 132.605-second estimate, plus higher signature/reader costs.
The core/consumer split and refreshed conservative costs above correct this
observed imbalance. The first run certifies coverage and the test inventory;
it does not certify the revised placement or prove every shard meets twelve
minutes. Fresh hosted timings are recorded in the tracker and PR body.

## Deep run order and the seeded lifecycle split (December 23)

[Run 51182334216](https://github.com/unbraind/pm-vcs/actions/runs/51182334216)
(Node 26, npm) spent 4804 seconds in the ordinary batch against 18943 seconds of
summed top-level test time: four slots stayed busy from the first minute to the
last, so the job length follows total test time, and one 2434-second file set the
floor for every other file queued behind it. The nightly runs of 2026-12-22 and
2026-12-23 were cancelled at the 120-minute limit on a slower hosted machine.

The seeded lifecycle model now runs in four part files,
`test/erasure-lifecycle-part1.test.ts` to `part4`, through one shared model in
`test/helpers/lifecycle-model.ts`. The parts cover seeds 1..128, 129..256,
257..384 and 385..512. Each part starts at a 16-seed repository rebuild. The
model clears the injected files and prunes the instance slots at the end of
each seed. Its generation numbers are compared within each path's lifetime.
A guard test in
`test/erasure-lifecycle.test.ts` requires every part file, checks that the ranges
neither overlap nor leave a gap, and derives the whole-range counters from the
generator alone: 6144 model operations, 2038 checked verdicts, 759 crashes over
eight publication boundaries and four injected instance/payload pairs, the totals
the single file reported in that run. Each part asserts its own observed counters
against the generator's prediction for its range, so the parts sum to those totals
exactly. Part 1 runs seeds 1 through 25 at quick depth.

The lifecycle parts use the storage gate's existing fast scratch volume when
available. Both the repositories and their recovery ledgers live in the
process-owned scratch directory. The lifecycle model still executes native
storage operations and exercises each publication boundary.

On the shared host, the same 32 seeds took 469.07 seconds on the ordinary
volume and 64.19 seconds on fast scratch. Both samples reported 384 model
operations, 125 verdicts, 46 crashes, eight publication boundaries, four
instance and payload pairs and 31 refused links. The profiler attributed
375.03 seconds of the disk run to `fsync` and 0.85 seconds to inventory reads.
Extrapolating the fast sample gives about 257 seconds for one 128-seed part.

`test/helpers/release-suite.ts` starts the longest measured files first within
each batch. Node runs each file in its own process and fills each slot as it
becomes free. The suite reads `test/release-durations.json`, prints measured
file durations, and refreshes the ledger after a successful local full-depth
run. New and renamed files get an early slot until they have measurements. The
initial estimates come from the hosted test log and the quick shard timings in
`test/ci-shard-times.json`. The timing ledger was refreshed with the median
for 156 files from the three completed hosted legs of
[run 51388958882](https://github.com/unbraind/pm-vcs/actions/runs/51388958882)
that had published measurements before the rerun.

### Focused runtime checks

These are elapsed seconds for the selected tests on the shared host with Node
26. The fast-scratch rows include the effect of moving fixture writes to the
gate's existing scratch volume. The hosted release suite measures each file at
full depth independently.

| Test sample | Before (s) | After (s) | Evidence exercised |
|---|---:|---:|---|
| Lifecycle, fast scratch | 469.07 | 64.19 | 32 seeds, 384 operations, 125 verdicts, 46 crashes, 8 boundaries |
| Annotation, batched writes and fast scratch | 123.71 | 19.34 | 200 changes, each ancestry commit read once |
| Reader resolution, copied preparation | 46.90 | 15.06 | 26 schedules and transition injections across 25 reader APIs |
| Generated merges, verified input reuse, batched writes and fast scratch | 127.65 | 19.21 | 25 cases, 150 native merges and 50 reference union comparisons |
| Packed obliteration power loss, replay reuses image discovery | 31.98 | 31.89 | 5,488 boundaries, 538 available images, 25 quick cuts and 50 recovery runs |
| Pending roots, copied seed graphs | 66.71 | 23.61 | 18 format and representation combinations |
| Bisect, linear prefixes and batched writes | 36.37 | 13.51 | 200 commits, 160 candidates, six decisions and zero later reads |
| CDC CLI, original reuse and fast scratch | 274.53 | 73.36 | 9 CDC modes, 4 fixed-size modes, 46 edits and 3 throughput runs |
| CDC CLI in a checkout with spaces, fast scratch | 235.22 | 72.68 | Same full benchmark, with the original reuse change already applied in both samples |

Temporary product mutations made the focused tests fail for lifecycle pruning,
annotation's commit read bound, bounded reader output, append-only event
preservation, power-loss receipts, GC protection of pending roots, bisect
candidate enumeration, validation of a signed change and CDC mode inventory.
Missing or misaligned lifecycle parts and filename-ordered scheduling also
failed their guards.

The full reader-resolution test took 246.25 seconds locally and exercised 700
schedules with 572 transition injections, matching the hosted baseline's
counts. The full packed power-loss file took 948.44 seconds on local fast
scratch. It traced 7,006 native boundaries and recovered all 956 distinct
images twice on that volume. Compare the packed power-loss rows in the table
on the same volume and at the same depth.

### First hosted comparison

The Node 26/npm leg of run 51388958882 reached the end of Wrapped release
checks in about 96 minutes. Its top-level test durations summed to 19,736.17
seconds. The annotation history test took 175.52 seconds, the full reader
resolution test took 392.00 seconds, and all four lifecycle parts finished
between 237.36 and 285.30 seconds. The lifecycle totals matched the original
run, including 461 refused links. Packs, bisect and composition each exceeded
900 seconds on that runner. Five nested coverage fixture tests failed because
their scratch copies omitted new runner imports.

The fixture fix gives the nested probes the same runner dependencies. Pack
crash tests now copy a settled repository per cut and still launch, kill and
recover an independent writer at each selected boundary. The slow native
bisect, pack, composition, reader, derivation and propagation fixtures and
their measured consumer cases use the gate's fast scratch when available.
The directory-entry power-loss models keep their regular scratch volume.

### Verified hosted comparison

[Run 51410933270](https://github.com/unbraind/pm-vcs/actions/runs/51410933270)
passed all four jobs at `4bd0572`. Each ran all 158 release test files and
reported 100% statements, branches, functions and lines individually for all
107 files in the coverage gate. Each job's longest file was
`test/erasure-crash-matrix.test.ts`.

| Runtime | Wrapped release checks (s) | Sum of top-level tests (s) | Reduction against the supplied baseline | Longest file (s) |
|---|---:|---:|---:|---:|
| Node 22 / npm | 4,000 | 12,060.96 | 36.3% | 860.0 |
| Node 22 / Bun | 3,584 | 11,050.59 | 41.7% | 669.9 |
| Node 26 / npm | 4,023 | 12,206.10 | 35.6% | 851.4 |
| Node 26 / Bun | 3,084 | 9,430.99 | 50.2% | 596.3 |

The directly comparable Node 26/npm run reduced the wrapped step from 5,666
to 4,023 seconds and summed test time from 18,943.20 to 12,206.10 seconds.
The Node test reporter's top-level durations are summed once per test. Child
tests are already included in their parent, and file startup, setup and
post-test gates contribute separately to the wrapped step. The four lifecycle
files took 179.3 to 193.5 seconds each in that run. Their test durations are
summed in the comparison below.

| Supplied slow test | Before (s) | After (s) |
|---|---:|---:|
| Lifecycle, all four parts | 2,434.23 | 750.36 |
| Annotation history | 1,065.92 | 132.88 |
| Reader transition schedules | 765.81 | 97.58 |
| Generated event histories | 599.07 | 67.00 |
| Packed obliteration power loss | 545.51 | 783.32 |
| Pending-root model | 474.93 | 167.28 |
| Packed SDK10 composition consumers | 383.76 | 155.45 |
| Bisect history | 357.44 | 36.63 |
| Signature receipt retention | 324.11 | 105.49 |
| Interrupted-unpack journal SIGKILLs | 312.20 | 483.45 |
| Benchmark CLI | 311.76 | 71.64 |
| Benchmark CLI in checkout with spaces | 297.68 | 68.83 |
| Packed CLI literal inputs | 270.80 | 387.66 |
| Repack power loss | 267.98 | 364.84 |
| Obliteration power loss | 263.65 | 383.71 |
| Native signed changes | 187.16 | 74.20 |
| Pinned-reader retirement boundaries | 184.47 | 102.38 |
| Relative-root GC SIGKILLs | 171.44 | 118.89 |
| Packed move-planning consumers | 169.96 | 152.78 |
| Large-manifest JSON header repair | 140.12 | 93.94 |
| Packed GC power loss | 130.08 | 156.15 |
| GC SIGKILLs | 125.77 | 48.89 |
| Retired-instance journal SIGKILLs | 119.40 | 177.06 |
| Purge journal and unlink SIGKILLs | 119.07 | 190.93 |
| Relative-root unpack SIGKILLs | 114.07 | 95.54 |
| Seeded root spelling model | 103.40 | 76.80 |
| Foreign-store refusals | 92.95 | 95.60 |
| Bounded synthetic-length seek | 81.58 | 97.14 |
| Unpack SIGKILLs | 81.26 | 33.42 |
| GC-anywhere histories | 78.23 | 15.73 |

The full Node 26/npm runs reported the same evidence in both versions.

- Lifecycle ran 512 seeds and 6,144 model operations with 2,038 verdicts,
  759 crashes across eight publication boundaries, and 461 refused links.
- Reader resolution ran 700 schedules with 572 transition injections. The
  separate pinned-reader matrix reported 426 native I/O boundary injections.
- The 20 namespace power-loss scenarios reported the same boundary and image
  counts in every scenario. Together they covered 46,640 boundaries and
  restored all 3,007 distinct images, with two recovery replays per image.
  Packed obliteration accounted for 8,524 boundaries and 538 images.
- The relative-root pack cases killed 13 compact, 32 unpack, and 45 GC
  writers and performed two recovery replays per cut. Purge, retired-instance,
  and interrupted-unpack journals kept all 788, 830, and 1,030 SIGKILL cuts,
  respectively.
- Pending-root coverage kept 144 seeded format and representation stores.
  Bisect kept 2,000 commits, 1,600 candidates, 2,000 setup reads, 10 decisions,
  and zero additional commit reads during decisions and the final verdict.

The focused pack mutation that disabled GC candidate selection also failed
before restoration. Full-suite and full-coverage execution took place on the
hosted runners. The shared host ran one test file at a time.
