import "./helpers/isolate-session.ts";
/** Required aggregates must fail closed and every shard must retain the complete suite. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { globSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, matchesGlob } from "node:path";
import test from "node:test";
import { parseDocument } from "yaml";
import { testEnvironment } from "./helpers/test-environment.ts";
import { shardTestFiles, testFileWeight } from "./helpers/ci-shards.ts";
import { assertReleaseGateParity, flattenReleaseChecks, releaseStepCommands, type ReleaseGateContract, type ReleaseGateStep } from "./helpers/release-gate-parity.ts";

const document=parseDocument(readFileSync(".github/workflows/ci.yml","utf8"),{strict:true,uniqueKeys:true});
assert.deepEqual(document.errors,[]);
const jobs=document.toJS().jobs;

/** Require the build and its consumer to be inside a single storage-gate shell. */
function assertShardBuildScope(run: string, consumer: string): void {
  const shell = /^exec node \.github\/scripts\/run-storage-gate\.ts (?:--shard )?bash --noprofile --norc -e -o pipefail -c '\n([^']+)\n'\n?$/u.exec(run);
  assert.ok(shell, "the only shell command must be the storage gate");
  assert.deepEqual(shell[1].split("\n").map(line => line.trim()), ["npm run build", "npm run build:test", consumer]);
}

test("the coverage merge download selects only successful shard artifacts", () => {
  type Step = { uses?: string; with?: { name?: string; pattern?: string } };
  const shardJob = jobs["coverage-shard"];
  const uploadSteps = (shardJob.steps as Step[]).filter(step => step.uses?.startsWith("actions/upload-artifact@"));
  const rawUpload = uploadSteps.find(step => step.with?.name === "coverage-shard-${{ matrix.shard }}");
  assert.ok(rawUpload, "each shard must upload its raw hits");
  assert.ok(uploadSteps.length > 1, "failed shards must retain diagnostic artifacts");

  const download = (jobs["coverage-merge"].steps as Step[]).find(step => step.uses?.startsWith("actions/download-artifact@"));
  const pattern = download?.with?.pattern;
  assert.ok(pattern, "the merge must filter downloads by artifact name");

  for (const job of Object.values(jobs) as { steps?: Step[] }[]) {
    for (const step of job.steps ?? []) {
      if (!step.uses?.startsWith("actions/upload-artifact@")) continue;
      const name = step.with?.name;
      assert.ok(name, "an artifact upload must have an explicit name");
      for (const shard of shardJob.strategy.matrix.shard as number[]) {
        const artifact: string = name.replaceAll("${{ matrix.shard }}", String(shard));
        assert.equal(matchesGlob(artifact, pattern), step === rawUpload, artifact);
      }
    }
  }
});

test("quick and coverage matrices retain all files and unchanged deep gates",()=>{
  assert.deepEqual(jobs["quick-shard"].strategy.matrix,{"node-version":[22],shard:Array.from({length:10},(_,i)=>i+1)});
  assert.deepEqual(jobs["coverage-shard"].strategy.matrix,{"node-version":[26],shard:Array.from({length:10},(_,i)=>i+1)});
  const quick = jobs["quick-shard"].steps.at(-1);
  const coverage = jobs["coverage-shard"].steps.find((s: { name: string }) => s.name === "Collect coverage shard");
  assert.match(quick.run, /test\/helpers\/ci-shards\.ts "\$SHARD"/u);
  assert.match(coverage.run, /scripts\/coverage-gate\.ts --shard "\$SHARD"/u);
  for (const [step, consumer] of [
    [quick, 'node test/helpers/ci-shards.ts "$SHARD"'],
    [coverage, 'node scripts/coverage-gate.ts --shard "$SHARD" --output coverage/shard'],
  ] as const) {
    assert.equal(step.env.SHARD, "${{ matrix.shard }}/10");
    assertShardBuildScope(step.run, consumer);
    for (const commands of ["npm run build", "npm run build:test", "npm run build\n  npm run build:test"]) {
      const without = step.run.replace("  " + commands + "\n", "");
      assert.notEqual(without, step.run);
      assert.throws(() => assertShardBuildScope(commands + "\n" + without, consumer));
      assert.throws(() => assertShardBuildScope(without + commands + "\n", consumer));
    }
  }
  assert.match(jobs["coverage-merge"].steps.find((s:{name:string})=>s.name==="Merge exact hits and enforce thresholds").run,/--merge 10 /);
  assert.deepEqual(jobs["coverage-merge"].needs,["changes","coverage-shard"]);
  assert.deepEqual(jobs.test.needs,["changes","quick-shard","release-gate","coverage-merge"]);
  assert.equal(jobs.test.if,"${{ always() }}");
  for(const job of Object.values(jobs) as {"timeout-minutes":number}[]) assert.ok(job["timeout-minutes"]<=22);
  for(const name of ["quick-shard","coverage-shard"]) assert.equal(jobs[name].steps.find((step:{name:string})=>step.name==="Expose local test commands").run,'echo "$PWD/node_modules/.bin" >> "$GITHUB_PATH"');
});

const releaseCases = [
  ["ci.yml", "release-gate", { core: "Non-coverage release gates", coverage: false }],
  ["ci-deep.yml", "deep", { core: "Wrapped release checks", coverage: true, lcov: true }],
  ["dependency-refresh.yml", "refresh", { core: "Run release checks", coverage: true, condition: "steps.refresh.outputs.changed == 'true'" }],
] as const satisfies readonly (readonly [string, string, ReleaseGateContract])[];
const { scripts } = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };

/** Render the same gate transport with a changed literal command list for mutation rows. */
function withReleaseCommands(step: ReleaseGateStep, commands: readonly string[]): string {
  const wrapper = /^exec node \.github\/scripts\/run-storage-gate\.ts (?:--lcov )?/u.exec(step.run ?? "");
  return wrapper ? `${wrapper[0]}bash --noprofile --norc -e -o pipefail -c '\n  ${commands.join(" && ")}\n'` : commands.join("\n");
}

for (const [file, job, contract] of releaseCases) {
  test(`${file} ${job} matches the complete release script and rejects dropped commands`, () => {
    const workflow = parseDocument(readFileSync(`.github/workflows/${file}`, "utf8"), { strict: true, uniqueKeys: true });
    assert.deepEqual(workflow.errors, []);
    const steps = workflow.toJS().jobs[job].steps as ReleaseGateStep[];
    assertReleaseGateParity(steps, scripts, contract);
    const gateNames = [contract.core, "Changelog date gates", "Publish attestation gate"];
    for (const step of steps.filter(step => gateNames.includes(step.name))) {
      const { commands } = releaseStepCommands(step, scripts);
      const toleratesFailure = structuredClone(steps);
      const toggled = toleratesFailure.find(candidate => candidate.name === step.name)!;
      toggled["continue-on-error"] = false;
      assertReleaseGateParity(toleratesFailure, scripts, contract);
      for (const value of [true, "${{ inputs.allow_failure }}"]) {
        toggled["continue-on-error"] = value;
        assert.throws(() => assertReleaseGateParity(toleratesFailure, scripts, contract), /must not continue-on-error/u);
      }
      // Inline any alias without changing its transport, so each nested leaf
      // can be dropped from a copy of the parsed YAML, never from package.json.
      const inlined = structuredClone(steps);
      const edited = inlined.find(candidate => candidate.name === step.name)!;
      edited.run = withReleaseCommands(step, commands);
      assertReleaseGateParity(inlined, scripts, contract);
      for (const [index, command] of commands.entries()) {
        edited.run = withReleaseCommands(step, commands.filter((_, n) => n !== index));
        assert.throws(() => assertReleaseGateParity(inlined, scripts, contract), /release command parity/u, `dropped ${command}`);
      }
    }
    const reordered = structuredClone(steps);
    const core = reordered.find(step => step.name === contract.core)!;
    const dates = reordered.find(step => step.name === "Changelog date gates")!;
    const dateCommands = releaseStepCommands(dates, scripts).commands;
    if ("lcov" in contract) {
      const noReport = structuredClone(steps);
      const deep = noReport.find(step => step.name === contract.core)!;
      deep.run = deep.run!.replace(" --lcov", "");
      assert.throws(() => assertReleaseGateParity(noReport, scripts, contract), /lcov retention/u);
    }
    dates.run = withReleaseCommands(core, dateCommands);
    assert.throws(() => assertReleaseGateParity(reordered, scripts, contract), /must be plain/u);
    dates.run = dateCommands.join("\n");
    const { commands } = releaseStepCommands(core, scripts);
    for (const command of dateCommands) {
      core.run = withReleaseCommands(core, [...commands, command]);
      assert.throws(() => assertReleaseGateParity(reordered, scripts, contract), /must be plain, not storage-wrapped/u);
    }
    const duplicate = { name: "Unexpected storage gate", run: withReleaseCommands(core, dateCommands) };
    assert.throws(() => assertReleaseGateParity([...steps, duplicate], scripts, contract), /unexpected changelog gate/u);
    if ("condition" in contract) {
      const disabled = structuredClone(steps);
      disabled.find(step => step.name === "Changelog date gates")!.if = "false";
      assert.throws(() => assertReleaseGateParity(disabled, scripts, contract), /release condition/u);
    }
    if (!contract.coverage) {
      core.run = withReleaseCommands(core, [...commands, "npm run coverage"]);
      assert.throws(() => assertReleaseGateParity(reordered, scripts, contract), /coverage must stay outside/u);
    }
  });
}

test("release parity expands nested future parts and refuses missing or cyclic parts", () => {
  const call = ["npm run release:check"];
  const nested = {
    "release:check": "npm run release:check:core && npm run changelog:check",
    "release:check:core": "npm run release:check:build.pre&&npm run coverage",
    "release:check:build.pre": "npm run typecheck && npm run build",
  };
  assert.deepEqual(flattenReleaseChecks(call, nested), ["npm run typecheck", "npm run build", "npm run coverage", "npm run changelog:check"]);
  assert.throws(() => flattenReleaseChecks(call, { ...nested, "release:check:core": "npm run release:check:absent" }), /missing release script/u);
  assert.throws(() => flattenReleaseChecks(call, { ...nested, "release:check:build.pre": "npm run release:check" }), /cyclic release script/u);
});

test("manual race stress covers thirty pinned repetitions without adding a PR prerequisite", () => {
  const input = document.toJS().on.workflow_dispatch.inputs.race_stress;
  assert.equal(input.type, "boolean");
  assert.equal(input.default, false);
  const stress = jobs["worktree-race-stress"];
  assert.equal(stress.if, "github.event_name == 'workflow_dispatch' && inputs.race_stress");
  assert.deepEqual(stress.strategy.matrix.batch, Array.from({ length: 10 }, (_, index) => index + 1));
  assert.equal(stress.env.PM_TEST_DEPTH, "quick");
  const step = stress.steps.at(-1);
  assert.match(step.run, /for repeat in 1 2 3; do/u);
  assert.match(step.run, /taskset -c "\$cpu" node --test --test-concurrency=1 test\/worktree-races\.test\.ts test\/worktree-walk-race\.test\.ts/u);
  assert.ok(!jobs.test.needs.includes("worktree-race-stress"));
});

test("balanced shards discover every test once and fit the measured coverage budget", () => {
  const weights: Record<string, number> = JSON.parse(readFileSync("test/ci-shard-times.json", "utf8"));
  assert.ok(Object.values(weights).every(cost => Number.isFinite(cost) && cost > 0));
  const groups = Array.from({ length: 10 }, (_, index) => shardTestFiles(process.cwd(), `${index + 1}/10`));
  assert.deepEqual(groups.flat().sort(), globSync("test/*.test.ts").sort());
  assert.deepEqual(groups[0], shardTestFiles(process.cwd(), "1/10"));
  const costs = groups.map(files => files.reduce((sum, file) => sum + testFileWeight(file, weights), 0));
  const timeoutSeconds = jobs["coverage-shard"]["timeout-minutes"] * 60;
  assert.ok(Math.max(...costs) + 120 <= timeoutSeconds * 0.6, "shards fit 60% of the deadline with two minutes of setup reserve");
  assert.ok(weights["test/first-class-conflicts-packed-raw.test.ts"]! >= 574, "retain the interrupted job’s measured cost");
  assert.ok(groups.some(files => files.length === 1 && files[0] === "test/first-class-conflicts-packed-raw.test.ts"), "the packed raw case has a shard to itself");
});

test("the selected large fixtures and every seeded lifecycle part use the storage gate's fast scratch", t => {
  const parent = mkdtempSync(join(tmpdir(), "packed-ci-scratch-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const fast = join(parent, "fast");
  mkdirSync(fast);
  const program = `
    await import(${JSON.stringify(new URL("./helpers/tmp.ts", import.meta.url).href)});
    process.stdout.write(process.env.TMPDIR);`;
  for (const [file, volume] of [
    ["test/first-class-conflicts-packed-raw.test.ts", fast],
    ["test/annotate.test.ts", fast],
    ["test/bisect.test.ts", fast],
    ["test/cdc-benchmark.test.ts", fast],
    ["test/composition-consumer.test.ts", fast],
    ["test/composition.test.ts", fast],
    ["test/derivation-provenance.test.ts", fast],
    ["test/duplicate-events.test.ts", fast],
    ["test/move-planning-consumer.test.ts", fast],
    ["test/object-read-protocol.test.ts", fast],
    ["test/packs.test.ts", fast],
    ["test/resolution-propagation.test.ts", fast],
    ["test/signatures.test.ts", fast],
    ...Array.from({ length: 4 }, (_, index) => [`test/erasure-lifecycle-part${index + 1}.test.ts`, fast]),
    ["test/erasure-lifecycle.test.ts", parent],
    ["test/journal-power-obliterate-packed.test.ts", parent],
  ]) {
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", program, file], {
      env: testEnvironment({ TMPDIR: parent, TMP: parent, TEMP: parent, PM_VCS_CRASH_TMPDIR: fast }),
      encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL",
    });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(join(child.stdout, ".."), realpathSync(volume));
  }
});

test("the race suite deadline can report a blocked main thread and cleans up on success", t => {
  const root = mkdtempSync(join(tmpdir(), "race-watchdog-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "race.test.mjs");
  const watchdog = new URL("./helpers/race-deadline.ts", import.meta.url).href;
  // Keep the subprocess in a fresh test-runner context and leave its default scale independent of the caller.
  const env = testEnvironment({ PM_TEST_TIME_SCALE: "1" });
  for (const blocked of [true, false]) {
    writeFileSync(file, `import test from "node:test";
      import { boundRaceSuite } from ${JSON.stringify(watchdog)};
      boundRaceSuite("blocked fixture", ${blocked ? 1000 : 20_000});
      test("race fixture", () => { ${blocked ? "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5000);" : ""} });
    `);
    const child = spawnSync(process.execPath, ["--test", file], {
      env, encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL",
    });
    if (blocked) {
      assert.equal(child.status, 1, child.stderr);
      assert.match(child.stdout + child.stderr, /blocked fixture exceeded its 1000ms suite deadline/u);
    } else {
      assert.equal(child.status, 0, child.stderr + child.stdout);
    }
  }
});

test("Windows native paths use POSIX timing keys and retain the unknown-file reserve", () => {
  const weights = { "test/known.test.ts": 137 };
  assert.equal(testFileWeight("test\\known.test.ts", weights), 137);
  assert.equal(testFileWeight("test/known.test.ts", weights), 137);
  assert.equal(testFileWeight("test\\new.test.ts", weights), 60);
});

test("new files participate without timing entries and invalid or empty shards refuse", t => {
  const root = mkdtempSync(join(tmpdir(), "ci-shards-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "test"));
  writeFileSync(join(root, "test/ci-shard-times.json"), "{}");
  for (const name of ["new-a", "new-b", "new-c"]) writeFileSync(join(root, `test/${name}.test.ts`), "");
  assert.deepEqual([1, 2].flatMap(index => shardTestFiles(root, `${index}/2`)).sort(), globSync("test/*.test.ts", { cwd: root }).sort());
  for (const shard of ["0/2", "3/2", "1/4", "1/0", "1/9007199254740992", "bad"]) assert.throws(() => shardTestFiles(root, shard), /invalid shard/);
});

test("required aggregates reject failures, cancellations and skipped prerequisites",{skip:process.platform==="win32"},()=>{
  const run=jobs.test.steps.at(-1).run;
  for(const node of ["22","26"]) for(const prerequisite of ["CHANGES","QUICK","RELEASE","COVERAGE"]) for(const result of ["success","failure","cancelled","skipped"]){
    const env=testEnvironment({NODE_VERSION:node,CHANGES:"success",CODE:"true",QUICK:"success",RELEASE:"success",COVERAGE:"success",[prerequisite]:result});
    const required=prerequisite==="CHANGES"||(node==="22"?prerequisite==="QUICK":prerequisite!=="QUICK");
    const child=spawnSync("bash",["-c",run],{env,encoding:"utf8"});assert.equal(child.status===0,!required||result==="success",`${node} ${prerequisite}=${result}`);
  }
  for(const node of ["22","26"]) for(const changes of ["success","failure","cancelled","skipped"]){
    const env=testEnvironment({NODE_VERSION:node,CHANGES:changes,CODE:"false",QUICK:"skipped",RELEASE:"skipped",COVERAGE:"skipped"});
    const child=spawnSync("bash",["-c",run],{env,encoding:"utf8"});assert.equal(child.status===0,changes==="success",`${node} CODE=false CHANGES=${changes}`);
  }
});

test("the tracker replay test retains its scaled per-test deadline", () => {
  const replay = readFileSync("test/tracker-admission.test.ts", "utf8");
  assert.match(replay, /test\("seeded model sequences preserve SDK state across native bundle replay and file sync", \{ timeout: testTime\(600_000\) \}/);
});
