# Changelog

## Unreleased

### Fixed

- Keep ignored files and tracked links when a view changes ([pm-vcs-view-foreign-files](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-view-foreign-files.toon))
- Remove the temporary files that other killed writers leave ([pm-vcs-restore-recovery-leftovers](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-restore-recovery-leftovers.toon))
- Recover completely after a killed switch or restore ([pm-vcs-restore-recovery](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-restore-recovery.toon))

### Security

- Use a patched glob in the coverage tool ([pm-vcs-glob-15](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-glob-15.toon))

## 2027.1.2 - 2027-01-02

### Fixed

- The descriptor soak fails when Node opens a descriptor of its own ([pm-vcs-soak-runtime-descriptor](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-soak-runtime-descriptor.toon))
- A folder restore writes every file again, also the unchanged ones ([pm-vcs-restore-unchanged-files](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-restore-unchanged-files.toon))
- Expand folder selectors in native restore ([pm-vcs-restore-folder](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-restore-folder.toon))
- Follow up on native folder staging ([pm-vcs-folder-staging-followups](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-folder-staging-followups.toon))

### Security

- Three text patterns take quadratic time on a long text ([pm-vcs-linear-patterns](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-linear-patterns.toon))

### Closed

- Closed: Daily gated issue sync is failing ([pm-vcs-github-c1741e698b48-237](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-237.toon))

## 2027.1.1 - 2027-01-01

### Fixed

- Fix four native item history merge edge cases ([pm-vcs-history-merge-edge-cases](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-history-merge-edge-cases.toon))
- Stage directory-to-file replacements without losing descendant index entries ([pm-vcs-stage-directory-file](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-stage-directory-file.toon))
- pm vcs add with a folder stages nothing and reports success ([pm-vcs-add-folder](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-add-folder.toon))
- Follow up on the history merge coverage inventory ([pm-vcs-history-merge-followups](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-history-merge-followups.toon))
- A clean native item merge leaves PM history drift ([pm-vcs-merged-history-drift](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-merged-history-drift.toon))
- Native commits ignore the project author and PM_AUTHOR ([pm-vcs-author-resolution](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-author-resolution.toon))
- The daily issue sync fails with the pinned pm-github ([pm-vcs-sync-pin-2026-12-30](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-sync-pin-2026-12-30.toon))

### Other

- Keep README install commands working ([pm-vcs-tdo9](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-tdo9.toon))

### Dependencies

- Bump jscpd ([#335](https://github.com/unbraind/pm-vcs/pull/335))
- Bump unbraind/pm-ops/.github/workflows/daily-release.yml ([#334](https://github.com/unbraind/pm-vcs/pull/334))

## 2026.12.31 - 2026-12-31

### Fixed

- Install the pinned release npm into a job-local prefix ([pm-vcs-tjnr](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-tjnr.toon)) (recorded late, declared release v2026.11.18)
- Investigate Node 26 heap exhaustion in the renewal closure coverage test ([pm-vcs-renewal-heap-26](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-renewal-heap-26.toon)) (recorded late, declared release v2026.11.18)
- Provision npm registry metadata for offline packed-consumer tests ([pm-vcs-offline-consumer-cache](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-offline-consumer-cache.toon)) (recorded late, declared release v2026.11.18)

### Removed

- Apply Fleet CI v2 and remove repeated PR release gates ([pm-vcs-ci-disk-reserve](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-ci-disk-reserve.toon)) (recorded late, declared release v2026.11.18)

### Other

- Adopt pm-cli 2026.11.24 host-aligned SDK behaviour ([pm-vcs-sdk-1122](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-sdk-1122.toon)) (recorded late, declared release v2026.11.18)
- Adopt the released reusable Daily Release caller ([pm-vcs-release-caller-rollout](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-release-caller-rollout.toon)) (recorded late, declared release v2026.11.18)
- Close delivered pm items and reserve in progress for active work (2026-10-24) ([pm-vcs-bs66](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-bs66.toon)) (recorded late, declared release v2026.7.30)
- Use the unbrained commit identity ([pm-vcs-identity-unbrained](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-identity-unbrained.toon)) (recorded late, declared release v2026.11.18)
- Describe the declarations that the docstring check did not see ([pm-vcs-docstrings-after-interfaces](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-docstrings-after-interfaces.toon))

### Dependencies

- Bump the pm-toolchain group with 3 updates ([#328](https://github.com/unbraind/pm-vcs/pull/328))

## 2026.11.18 - 2026-12-30

### Added

- Preserve explicit FileId intent for ambiguous edited moves ([pm-vcs-phase6moves](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-phase6moves.toon))
- Admit coherent tracker pairs into native revisions ([pm-vcs-tracker-admission](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-tracker-admission.toon))
- Compact loose chunks into indexed pack storage ([pm-vcs-phase6packs](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-phase6packs.toon))

### Fixed

- Keep nightly deep run time inside the CI limit ([pm-vcs-yreh](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-yreh.toon))
- GitHub issue sync fails because the self-host bundle contains a changelog that is not committed ([pm-vcs-be9f](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-be9f.toon))
- Accept the release day that Daily Release writes into the changelog scripts ([pm-vcs-release-date-pin-test](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-release-date-pin-test.toon))
- Toolchain/pin bump PR fails: publish attestation, Bun CLI initialization, and changelog drift ([pm-vcs-dec-toolchain](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-dec-toolchain.toon))
- Node 22 release gate fails in annotation fixture cleanup with ENOTEMPTY on PM locks ([pm-vcs-github-c1741e698b48-151](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-151.toon))
- Sequential release gates exhaust hosted runner storage and cascade into ENOSPC test failures ([pm-vcs-github-c1741e698b48-154](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-154.toon))
- Descriptor checks: add a same-size rewrite regression at both boundaries ([pm-vcs-bjl1](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-bjl1.toon))
- Isolate conversion probes and harden self-host snapshot receipts ([pm-vcs-github-c1741e698b48-269](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-269.toon))
- Refuse buffered staging reads rewritten after selection ([pm-vcs-github-c1741e698b48-270](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-270.toon))
- Handle disabled filters and portable execute-bit expectations ([pm-vcs-github-c1741e698b48-267](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-267.toon))
- Keep Node 26 coverage shards within budget ([pm-vcs-github-c1741e698b48-271](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-271.toon))
- Validate opened descriptors before native engine reads ([pm-vcs-github-c1741e698b48-241](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-241.toon))
- Fix seven self-host snapshot reader defects ([pm-vcs-github-c1741e698b48-239](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-239.toon))
- Validate regular file descriptors before CLI input reads ([pm-vcs-github-c1741e698b48-248](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-248.toon))
- Settle and dispose all owned PM fixtures outside annotation ([pm-vcs-jxe5](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-jxe5.toon))
- Preserve Git refusal when identity audit stdin breaks ([pm-vcs-github-c1741e698b48-249](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-249.toon))
- Preserve Git refusal when self-host stdin gets EPIPE ([pm-vcs-github-c1741e698b48-245](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-245.toon))
- Issue-sync PRs can leave the committed self-host bundle stale ([pm-vcs-github-c1741e698b48-228](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-228.toon))
- Repair scheduled GitHub issue sync failure ([pm-vcs-issue-sync-1116](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-issue-sync-1116.toon))
- Keep test children from delivering pm telemetry and Sentry reports ([pm-vcs-rd82](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-rd82.toon))
- Stop concurrent test packs from rewriting the shared build ([pm-vcs-v5bg](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-v5bg.toon))
- Isolate test children and provenance from ambient agent sessions ([pm-vcs-testenv](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-testenv.toon))
- Settle annotation fixture owners before retry-bounded teardown ([pm-vcs-annotationteardown](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-annotationteardown.toon))

### Security

- Clear the moderate glob advisories in the development dependency graph ([pm-vcs-m9sy](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-m9sy.toon))
- Refuse tracker capture symlink replacement races ([pm-vcs-capture-race](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-capture-race.toon)) ([pm-vcs-github-c1741e698b48-187](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-187.toon))

### Other

- Refresh the committed snapshot for Dependabot PR \#283 ([pm-vcs-dependabot-283](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-dependabot-283.toon))
- Keep changelog:check in the form release preparation writes ([pm-vcs-tbti](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-tbti.toon))
- Unblock and adopt pm-ops' shared changelog date verifier (\#279) ([pm-vcs-cmix](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-cmix.toon)) ([pm-vcs-github-c1741e698b48-279](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-279.toon))
- Finish the pm-github 2026.11.15 pin PR: regenerate the self-host bundle ([pm-vcs-1doe](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-1doe.toon))
- Adapt isolated telemetry fixture to the global settings owner ([pm-vcs-toolchain-1110](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-toolchain-1110.toon))
- Refresh the November toolchain and synchronize concurrency fixtures ([pm-vcs-toolchain-1104](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-toolchain-1104.toon))
- Adopt current pm-cli linked artifact and option contracts ([pm-vcs-toolchain-1114b](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-toolchain-1114b.toon))
- Refresh the self-host snapshot after Dependabot changelog updates ([pm-vcs-hgu2](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-hgu2.toon))
- Fit the complete crash-cut matrix within CI runtime ([pm-vcs-crash-matrix-ci](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-crash-matrix-ci.toon))
- Release readiness behind PM_RELEASE_APPROVED ([pm-vcs-release-gate](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-release-gate.toon))

### Closed

- Closed: Current pack head fails native erasure and power-loss recovery acceptance ([pm-vcs-github-c1741e698b48-158](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-158.toon))
- Closed: Restore the published 2026.7.30 changelog section before the next npm release ([pm-vcs-github-c1741e698b48-297](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-297.toon))
- Closed: Daily gated issue sync is failing ([pm-vcs-github-c1741e698b48-237](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-237.toon))
- Closed: Dependency Refresh fails before PR creation because Bun is absent ([pm-vcs-github-c1741e698b48-130](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-130.toon)) (recorded late, declared release v2026.7.30)
- Closed: Text-conflict annotation borrows an unrelated identical line's origin ([pm-vcs-github-c1741e698b48-127](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-127.toon)) (recorded late, declared release v2026.7.30)
- Closed: Overlapping recorded text contenders resolve with stale ranges and lose alternatives ([pm-vcs-github-c1741e698b48-124](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-124.toon)) (recorded late, declared release v2026.7.30)
- Closed: Recorded conflict metadata masks new delete/edit and mode conflicts ([pm-vcs-github-c1741e698b48-123](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-123.toon)) (recorded late, declared release v2026.7.30)
- Closed: A conflicted merge is committed into history, --fail-on-conflict exits 0, and status then reports the repository clean ([pm-vcs-github-c1741e698b48-26](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-26.toon)) (recorded late, declared release v2026.7.30)
- Closed: served-defects test delivers its expected refusals to production Sentry and blocked the pm-cli daily release ([pm-vcs-github-c1741e698b48-176](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-176.toon))
- Closed: Node 22 Bun-invoked release gate stops bisect crash/resume test during npm pack setup ([pm-vcs-github-c1741e698b48-175](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-github-c1741e698b48-175.toon))

### Dependencies

- Bump the pm-toolchain group with 3 updates ([#323](https://github.com/unbraind/pm-vcs/pull/323))
- Bump the pm-toolchain group with 3 updates ([#322](https://github.com/unbraind/pm-vcs/pull/322))
- Bump pm-changelog ([#319](https://github.com/unbraind/pm-vcs/pull/319))
- Bump unbraind/pm-ops/.github/workflows/daily-release.yml ([#317](https://github.com/unbraind/pm-vcs/pull/317))
- Bump pm-changelog ([#316](https://github.com/unbraind/pm-vcs/pull/316))
- Bump the pm-github-workflows group with 2 updates ([#315](https://github.com/unbraind/pm-vcs/pull/315))
- Bump the pm-toolchain group with 2 updates ([#313](https://github.com/unbraind/pm-vcs/pull/313))
- Bump the dependencies group across 1 directory with 3 updates ([#308](https://github.com/unbraind/pm-vcs/pull/308))
- Bump the pm-toolchain group with 2 updates ([#311](https://github.com/unbraind/pm-vcs/pull/311))
- Bump actions/setup-node from 7.1.0 to 7.2.0 ([#283](https://github.com/unbraind/pm-vcs/pull/283))
- Bump the pm-toolchain group with 2 updates ([#307](https://github.com/unbraind/pm-vcs/pull/307))
- Bump the dependencies group across 1 directory with 2 updates ([#305](https://github.com/unbraind/pm-vcs/pull/305))
- Bump the pm-toolchain group with 3 updates ([#304](https://github.com/unbraind/pm-vcs/pull/304))
- Bump the pm-toolchain group with 3 updates ([#302](https://github.com/unbraind/pm-vcs/pull/302))
- Bump the pm-github-workflows group across 1 directory with 2 updates ([#282](https://github.com/unbraind/pm-vcs/pull/282))
- Bump the codeql-action group with 2 updates ([#300](https://github.com/unbraind/pm-vcs/pull/300))
- Bump unbraind/pm-ops/.github/workflows/daily-release.yml ([#301](https://github.com/unbraind/pm-vcs/pull/301))
- Bump the pm-toolchain group with 2 updates ([#299](https://github.com/unbraind/pm-vcs/pull/299))
- Bump the pm-toolchain group with 3 updates ([#296](https://github.com/unbraind/pm-vcs/pull/296))
- Bump the dependencies group with 4 updates ([#295](https://github.com/unbraind/pm-vcs/pull/295))
- Bump unbraind/pm-ops/.github/workflows/daily-release.yml from 2026.11.27 to 2026.12.06 ([#284](https://github.com/unbraind/pm-vcs/pull/284))
- Bump the pm-toolchain group across 1 directory with 3 updates ([#253](https://github.com/unbraind/pm-vcs/pull/253))
- Bump the dependencies group across 1 directory with 5 updates ([#268](https://github.com/unbraind/pm-vcs/pull/268))
- Bump unbraind/pm-ops/.github/workflows/daily-release.yml from 2026.11.18 to 2026.11.27 ([#259](https://github.com/unbraind/pm-vcs/pull/259))
- Bump the codeql-action group across 1 directory with 2 updates ([#234](https://github.com/unbraind/pm-vcs/pull/234))
- Bump actions/download-artifact from 8.0.1 to 8.0.2 ([#225](https://github.com/unbraind/pm-vcs/pull/225))
- Bump the pm-github-workflows group with 2 updates ([#260](https://github.com/unbraind/pm-vcs/pull/260))
- Bump minimatch from 11.0.9 to 11.0.10 ([#264](https://github.com/unbraind/pm-vcs/pull/264))
- Bump @babel/core ([#231](https://github.com/unbraind/pm-vcs/pull/231))
- Bump unbraind/pm-github/.github/workflows/pm-github-closeout.yml ([#226](https://github.com/unbraind/pm-vcs/pull/226))
- Bump unbraind/pm-github/.github/workflows/pm-github-sync.yml ([#224](https://github.com/unbraind/pm-vcs/pull/224))
- Bump the pm-toolchain group with 3 updates ([#220](https://github.com/unbraind/pm-vcs/pull/220))
- Bump the dependencies group with 3 updates ([#216](https://github.com/unbraind/pm-vcs/pull/216))
- Bump pm-ops ([#215](https://github.com/unbraind/pm-vcs/pull/215))
- Bump unbraind/pm-github/.github/workflows/pm-github-closeout.yml ([#201](https://github.com/unbraind/pm-vcs/pull/201))
- Bump the codeql-action group across 1 directory with 2 updates ([#200](https://github.com/unbraind/pm-vcs/pull/200))
- Bump unbraind/pm-github/.github/workflows/pm-github-sync.yml ([#202](https://github.com/unbraind/pm-vcs/pull/202))
- Bump jscpd ([#198](https://github.com/unbraind/pm-vcs/pull/198))
- Bump the pm-toolchain group with 3 updates ([#194](https://github.com/unbraind/pm-vcs/pull/194))
- Bump @babel/core ([#186](https://github.com/unbraind/pm-vcs/pull/186))
- Bump unbraind/pm-github/.github/workflows/pm-github-closeout.yml ([#185](https://github.com/unbraind/pm-vcs/pull/185))
- Bump unbraind/pm-github/.github/workflows/pm-github-sync.yml ([#184](https://github.com/unbraind/pm-vcs/pull/184))
- Bump pako from 3.0.2 to 3.0.3 in the dependencies group ([#181](https://github.com/unbraind/pm-vcs/pull/181))
- Bump the dependencies group across 1 directory with 3 updates ([#171](https://github.com/unbraind/pm-vcs/pull/171))
- Bump the pm-toolchain group with 3 updates ([#170](https://github.com/unbraind/pm-vcs/pull/170))
- Bump the pm-toolchain group with 3 updates ([#166](https://github.com/unbraind/pm-vcs/pull/166))
- Bump unbraind/pm-github/.github/workflows/pm-github-sync.yml ([#164](https://github.com/unbraind/pm-vcs/pull/164))
- Bump the codeql-action group across 1 directory with 2 updates ([#162](https://github.com/unbraind/pm-vcs/pull/162))
- Bump unbraind/pm-github/.github/workflows/pm-github-closeout.yml ([#163](https://github.com/unbraind/pm-vcs/pull/163))
- Bump the pm-toolchain group across 1 directory with 3 updates ([#160](https://github.com/unbraind/pm-vcs/pull/160))
- Bump the pm-toolchain group across 1 directory with 3 updates ([#155](https://github.com/unbraind/pm-vcs/pull/155))
- Bump @babel/core ([#156](https://github.com/unbraind/pm-vcs/pull/156))

## 2026.7.30 - 2026-07-30

### Added

- Export signed native history with an explicit replay capability and omission manifest ([pm-vcs-change-bundles](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-change-bundles.toon))
- Retain validation checkpoints only while native semantic scope is unchanged ([pm-vcs-semantic-checkpoints](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-semantic-checkpoints.toon))
- Stream ordinary large-file staging into native CDC manifests ([pm-vcs-phase6stage](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-phase6stage.toon))
- Explain native changes through tracker lifecycle dependency evidence and policy lenses ([pm-vcs-tracker-lenses](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-tracker-lenses.toon))
- Annotate text lines and structured fields with native change provenance ([pm-vcs-p7annotate](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-p7annotate.toon))
- Resolve conflicts and propagate resolutions through automatic descendant rebase ([pm-vcs-p7resolve](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-p7resolve.toon))
- Sign changes with ed25519 and enforce trusted keys on publication ([pm-vcs-p7sign](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-p7sign.toon))
- Bisect stable changes using a linked pm test command ([pm-vcs-p7bisect](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-p7bisect.toon))
- First-class conflict objects stored in changes ([pm-vcs-p7objects](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-p7objects.toon))
- Merge concurrent served review records per field with recorded outcomes ([pm-vcs-6e5m](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-6e5m.toon))
- Prove served forge tenant isolation and receiver lease refusals ([pm-vcs-mv7e](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-mv7e.toon))
- Serve native patch series with an agent command workflow ([pm-vcs-ttqa](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-ttqa.toon))
- Clone and fetch shallow or blob-filtered history with demand hydration ([pm-vcs-phase6partial](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-phase6partial.toon))
- Collect unreachable objects without losing oplog, lease or sparse-instance history ([pm-vcs-phase6gc](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-phase6gc.toon))
- Design committed repository links local layers and typed obliteration ([pm-vcs-8xis](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-8xis.toon))
- Bound manifest metadata so a fragmented file's memory grows logarithmically, not linearly, with its length ([pm-vcs-8qyx](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-8qyx.toon))
- Publication refuses without a valid stable-FileId lock lease ([pm-vcs-hre2](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-hre2.toon))
- Cross-tenant denial without existence leakage ([pm-vcs-4ff1](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-4ff1.toon))
- Served repository over the Phase 3 transport ([pm-vcs-ttc0](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-ttc0.toon))
- Resume an interrupted fragment transfer without advancing a ref early ([pm-vcs-yu9g](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-yu9g.toon))
- Reuse unaffected fragments across an edit with content-defined chunking ([pm-vcs-lrdt](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-lrdt.toon))
- Stream arbitrary large files through fragment and range storage ([pm-vcs-vmmx](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-vmmx.toon))
- Review state as a record that merges per field ([pm-vcs-dzz3](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-dzz3.toon))
- Patch series as an object kind ([pm-vcs-sph3](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-sph3.toon))
- Resumable object transfer and peer capability negotiation, for the phase that has a wire ([pm-vcs-i4au](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-i4au.toon))
- Linear-space divide-and-conquer diff, for an absolute memory ceiling the band bound cannot give ([pm-vcs-6ht8](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-6ht8.toon))
- Add sparse lazy instances with a shared immutable object store ([pm-vcs-0lec](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-0lec.toon))
- Bound the Myers trace to the reachable diagonal band ([pm-vcs-ze24](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-ze24.toon))
- Absorb pm 2026.8.7 merge and toolchain contracts ([pm-vcs-o3jj](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-o3jj.toon))
- Add scripts/self-host.ts to coverageGate.sources and bring it to 100/100/100 ([pm-vcs-4t67](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-4t67.toon))
- Clone builds a working tree from a remote and inherits its record configuration ([pm-vcs-jj9r](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-jj9r.toon))
- Push refuses a non-fast-forward and lands every ref under compare-and-swap ([pm-vcs-64x4](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-64x4.toon))
- Fetch with object negotiation computed from reachability ([pm-vcs-hi5k](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-hi5k.toon))
- Named remotes and remote-tracking refs ([pm-vcs-h8x2](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-h8x2.toon))
- Give arbitrary files stable identities and native PM-linked change attribution ([pm-vcs-ag8y](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-ag8y.toon))
- Stat cache skips stable paths and hashes metadata changes or racy timestamps ([pm-vcs-47zn](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-47zn.toon))
- Change identities and history rewriting ([pm-vcs-bddk](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-bddk.toon))
- Bundle export and import so two repositories exchange history ([pm-vcs-o5e3](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-o5e3.toon))
- Operation log and undo ([pm-vcs-48sr](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-48sr.toon))
- Working tree, index and status ([pm-vcs-lofj](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-lofj.toon))
- Per-field record merge so structured data never line-merges ([pm-vcs-48q3](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-48q3.toon))
- Merge base over the commit DAG and three-way content merge ([pm-vcs-zrxk](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-zrxk.toon))
- Myers diff and unified hunks over lines and trees ([pm-vcs-g7sy](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-g7sy.toon))
- Refs, HEAD and compare-and-swap branch updates ([pm-vcs-00nv](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-00nv.toon))
- Content-addressed object store: blobs, trees, commits and records ([pm-vcs-9c77](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-9c77.toon))
- pm vcs items: map a commit range onto the pm items it touched ([pm-vcs-jeun](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-jeun.toon))
- pm vcs preview: predict a merge's per-field resolution before running it ([pm-vcs-7nbo](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-7nbo.toon))
- pm vcs preflight: turn silent merge-driver absence into a loud, remediable failure ([pm-vcs-pty0](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/features/pm-vcs-pty0.toon))

### Changed

- Enable the gated pm-github issue sync and remove the braces chain ([pm-vcs-3dxi](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-3dxi.toon))
- Adopt pm-github 2026.10.16: default-branch-safe gated sync and daily gated closeout PRs ([pm-vcs-h67d](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-h67d.toon))
- Regenerate selfhost.bundle for the updated source ([pm-vcs-3nxa](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-3nxa.toon))
- Phase 2: change identities and history rewriting ([pm-vcs-ijj7](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/epics/pm-vcs-ijj7.toon))

### Fixed

- Refresh the committed archive after the toolchain launcher update ([pm-vcs-toolchain137](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-toolchain137.toon))
- Provision Bun before dependency refresh release checks ([pm-vcs-refresh-bun](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-refresh-bun.toon))
- Guarantee a real byte mutation in the CDC staging regression ([pm-vcs-staging-byte-fixture](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-staging-byte-fixture.toon))
- Keep native staging stable when working-tree children vanish ([pm-vcs-worktree-walk-race](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-worktree-walk-race.toon))
- Retain legal tmp refs during GC and protect ref publication names ([pm-vcs-phase6tmprefs](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-phase6tmprefs.toon))
- Explain self-host refresh recovery for tracker-only PRs ([pm-vcs-tracker-selfhost](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-tracker-selfhost.toon))
- Fail closed when repository configuration exists but cannot be read ([pm-vcs-00mb](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-00mb.toon))
- Honor disabled HTTP Date headers when serving with native Bun ([pm-vcs-sl77](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-sl77.toon))
- Disambiguate parent object-fetch endpoints from nested objects repositories ([pm-vcs-w3yi](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-w3yi.toon))
- Prevent served CLI fixture leases expiring during concurrent npm test ([pm-vcs-forgeleaseexpiry](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-forgeleaseexpiry.toon))
- Preserve bisect reports when the culprit is a shallow boundary ([pm-vcs-bisect-shallow-report](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-bisect-shallow-report.toon))
- Preflight status refresh mutates index before refused operations ([pm-vcs-switch-cache](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-switch-cache.toon))
- Allow action-only Dependabot bumps through the committed self-host audit ([pm-vcs-koq1](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-koq1.toon))
- Investigate GC-sensitive streaming erasure retention measurement on Node 22 ([pm-vcs-1bcq](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-1bcq.toon))
- The packed-consumer acceptance test hardcodes the pinned SDK version, so every pm-cli dependency update fails CI ([pm-vcs-15ab](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-15ab.toon))
- Make every production TypeScript script part of exact coverage and add lint and duplication gates ([pm-vcs-op2c](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-op2c.toon))
- Make sparse view widening and narrowing descriptor-safe against ancestor replacement ([pm-vcs-74qw](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-74qw.toon))
- selfhost.bundle crossed GitHub's 50 MiB per-file warning and keeps growing with history toward the 100 MiB per-file limit ([pm-vcs-7ydb](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-7ydb.toon))
- Exclude nested pm-vcs control directories from staging and materialization ([pm-vcs-nz10](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-nz10.toon))
- Reconcile duplicate-event semantics between the identical-blob shortcut and the append-only history union ([pm-vcs-3orq](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-3orq.toon))
- Exclude SDK tracker runtime caches from native VCS merges ([pm-vcs-bhsk](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-bhsk.toon))
- Keep served remote bearer credentials out of receipts and remote URLs ([pm-vcs-uzng](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-uzng.toon))
- Include CDC benchmark source in the 100/100/100/100 coverage contract ([pm-vcs-tj07](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-tj07.toon))
- The changelog gate stamps an untagged version with the current date, so its verdict flips every midnight with no commit ([pm-vcs-q152](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-q152.toon))
- Merge and rebase refuse to run when any untracked file exists, which is every real working tree ([pm-vcs-8rqk](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-8rqk.toon))
- This repository has never produced a static analysis, because it runs no CodeQL workflow ([pm-vcs-zhlz](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-zhlz.toon))
- Group codeql-action bumps into one pull request to end the split-PR deadlock ([pm-vcs-fois](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-fois.toon))
- The release workflow falls back to an unattested npm publish and exits zero ([pm-vcs-4v28](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-4v28.toon))
- Harden patch-series and review objects after PR 48 review ([pm-vcs-jrej](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-jrej.toon))
- Regenerate the self-host bundle for PR 49 ([pm-vcs-m6j4](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-m6j4.toon))
- Propagate the docstring gate entry guard fix ([pm-vcs-anfk](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-anfk.toon))
- Fix release publish-before-protected-main-push ordering ([pm-vcs-m4xr](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-m4xr.toon))
- Self-host bundle gate cannot pass on dependency-manifest-only changes, so every dependabot PR is red ([pm-vcs-8y72](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-8y72.toon))
- Fix SDK GetItemProjection id drift breaking dependency-refresh release:check ([pm-vcs-1v6x](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-1v6x.toon))
- Refresh dependencies and regenerate self-host bundle to unblock Dependabot PRs ([pm-vcs-17li](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-17li.toon))
- Fix three PR \#27 review findings: merge --abort recovery, atomic merge-state write, hoist flattenTree, refuse --continue with --abort ([pm-vcs-8wbv](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-8wbv.toon))
- A conflicted merge must not commit and must leave durable unmerged state ([pm-vcs-ikyc](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-ikyc.toon))
- Retire the vendored docstring analyzer and converge the changelog on replace mode ([pm-vcs-8bpi](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-8bpi.toon))
- Release bot identity absent from the allowlist would break the audit on the first release ([pm-vcs-gehh](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-gehh.toon))
- Public git history embeds a personal author email and blocks release approval ([pm-vcs-mhbz](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-mhbz.toon))
- Fix NODE_V8_COVERAGE lcov corruption in test helpers ([pm-vcs-lapg](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-lapg.toon))
- The 100 percent branch gate rested on an incidental execution, so an unrelated change failed CI on Node 26 only ([pm-vcs-8e8k](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-8e8k.toon))
- A fetched branch can be neither named nor listed, so the push refusal's own remediation cannot be followed ([pm-vcs-dh19](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-dh19.toon))
- Make the release gate deterministic: a clock-dependent changelog date and a branch V8 reported inconsistently ([pm-vcs-ehvf](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-ehvf.toon))
- Harden the distribution surface against the review findings: one base for clone, atomic remotes, and a bounded push namespace ([pm-vcs-6220](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-6220.toon))
- Switch removes untracked paths absent from the target tree ([pm-vcs-c5pg](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-c5pg.toon))
- Refresh verified stat cache after materialization without trusting concurrent bytes ([pm-vcs-v4z8](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-v4z8.toon))
- Documented TOON record paths fail staging because the record codec accepts JSON only ([pm-vcs-l8jv](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-l8jv.toon))
- Close PR 3 transactional rewrite data-integrity findings ([pm-vcs-ntht](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-ntht.toon))
- A mode-only change produces an empty diff, so an executable bit can move invisibly ([pm-vcs-pxgl](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-pxgl.toon))
- Initialize pm-vcs at the source workspace outside Git ([pm-vcs-c590](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-c590.toon))
- A VCS with no ignore mechanism can stage and then overwrite another VCS's control directory ([pm-vcs-aujy](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-aujy.toon))

### Security

- Remove vulnerable optional glob dependencies from the fleet duplication gate ([pm-vcs-qfku](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/issues/pm-vcs-qfku.toon))
- Consume the canonical attestation gate instead of carrying a copy of it ([pm-vcs-5m22](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-5m22.toon))

### Other

- Phase 5: the forge and the patch series ([pm-vcs-5h6j](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/epics/pm-vcs-5h6j.toon))
- Phase 7: agents never stop on a conflict ([pm-vcs-phase7](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/epics/pm-vcs-phase7.toon))
- Auto-merge green Dependabot updates and group the pm toolchain into one daily PR ([pm-vcs-0bur](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-0bur.toon))
- Certify pm CLI 2026.9.23 and adopt the guarded pm-ops merge-driver launcher ([pm-vcs-6smg](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-6smg.toon))
- Certify pm CLI 2026.9.17 ([pm-vcs-65yt](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-65yt.toon))
- pm-vcs becomes a version control system in its own right, not a helper around git ([pm-vcs-tr2a](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/epics/pm-vcs-tr2a.toon))
- Certify pm CLI 2026.9.12 and the pm-ops 2026.9.11 auditor ([pm-vcs-m0gi](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-m0gi.toon))
- Certify pm CLI 2026.9.10 and pick up the canonical auditor fixes the lockfile was holding back ([pm-vcs-9ssn](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-9ssn.toon))
- Justify the fragment size and chunking thresholds with reproducible benchmarks ([pm-vcs-vh7t](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-vh7t.toon))
- Converge the pm toolchain on 2026.9.5 and match git merge recency ([pm-vcs-kr28](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-kr28.toon))
- Converge the pinned pm-cli on 2026.8.31 and repair history hashes ([pm-vcs-qys6](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-qys6.toon))
- Port the parser-backed docstring gate into pm-vcs ([pm-vcs-yaks](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-yaks.toon))
- Cover the Git identity release audit in the exact source gate ([pm-vcs-ol9m](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-ol9m.toon))
- Upgrade upload-artifact to v7 without breaking the self-host gate ([pm-vcs-qzy7](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-qzy7.toon))
- Gate CI on strict tracked pm project health ([pm-vcs-kwlz](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-kwlz.toon))
- Phase 4: pm-vcs versions its own source ([pm-vcs-390t](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/epics/pm-vcs-390t.toon))
- Address the PR \#10 bot review: fixture-only main, shared git runner, no external chmod ([pm-vcs-stp3](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-stp3.toon))
- Self-host tests + CI + changelog wiring ([pm-vcs-hbmy](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-hbmy.toon))
- Self-host exclusion-set config + committed bundle ([pm-vcs-f0yw](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-f0yw.toon))
- Self-host write/regenerate script ([pm-vcs-sd7h](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-sd7h.toon))
- Self-host verify-only gate script ([pm-vcs-r7h2](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-r7h2.toon))
- Phase 3: distribution over a real transport ([pm-vcs-wm40](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/epics/pm-vcs-wm40.toon))
- The transport is an interface with a filesystem implementation, not a network protocol yet ([pm-vcs-6qva](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/decisions/pm-vcs-6qva.toon))
- Research Epic Lore and map its general-VCS design into pm-vcs ([pm-vcs-rmqh](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-rmqh.toon))
- Implement show operation ([pm-vcs-z400](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-z400.toon))
- Implement restore operation ([pm-vcs-zdrk](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-zdrk.toon))
- Implement reset operation ([pm-vcs-lccx](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-lccx.toon))
- Implement revert operation ([pm-vcs-64sz](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-64sz.toon))
- Implement cherry-pick operation ([pm-vcs-4jwm](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-4jwm.toon))
- Implement split operation ([pm-vcs-8zdp](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-8zdp.toon))
- Implement squash operation ([pm-vcs-2fo2](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-2fo2.toon))
- Implement rebase operation ([pm-vcs-167g](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-167g.toon))
- Implement describe operation ([pm-vcs-eqo5](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-eqo5.toon))
- Adopt current pm SDK and release-tooling dependencies in Phase 2 ([pm-vcs-zj42](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/chores/pm-vcs-zj42.toon))
- Close the last five branch arms in the history-rewriting slab ([pm-vcs-63kd](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-63kd.toon))
- Retain explicit topological ordering for rewrite ranges ([pm-vcs-6ihf](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/decisions/pm-vcs-6ihf.toon))
- Rename the git interoperability commands under a pm vcs git prefix ([pm-vcs-nzw9](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-nzw9.toon))
- Canonical encoders do not normalise Unicode ([pm-vcs-ri7n](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/decisions/pm-vcs-ri7n.toon))
- pm-vcs is not git-compatible, and that is the point ([pm-vcs-ljkx](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/decisions/pm-vcs-ljkx.toon))
- 100/100/100 coverage test suite for pm-vcs engine ([pm-vcs-m6ld](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/tasks/pm-vcs-m6ld.toon))
- pm-vcs: branch-aware merge safety for pm trackers ([pm-vcs-ghql](https://github.com/unbraind/pm-vcs/blob/main/.agents/pm/epics/pm-vcs-ghql.toon))
