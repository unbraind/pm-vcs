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
  const manifest=JSON.parse(readFileSync("package.json","utf8"));
  assert.ok(manifest.scripts["release:check"].includes("npm run coverage"));
  const release=jobs["release-gate"].steps.find((s:{name:string})=>s.name==="Non-coverage release gates").run;
  for(const command of manifest.scripts["release:check"].split(" && ").filter((s:string)=>s!=="npm run coverage")) assert.ok(release.includes(command),command);
  assert.ok(!release.includes("npm run coverage"));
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

test("the expensive packed case uses the storage gate's fast scratch", t => {
  const parent = mkdtempSync(join(tmpdir(), "packed-ci-scratch-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const fast = join(parent, "fast");
  mkdirSync(fast);
  const program = `process.argv[1] = 'test/first-class-conflicts-packed-raw.test.ts';
    await import(${JSON.stringify(new URL("./helpers/tmp.ts", import.meta.url).href)});
    process.stdout.write(process.env.TMPDIR);`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", program], {
    env: testEnvironment({ TMPDIR: parent, TMP: parent, TEMP: parent, PM_VCS_CRASH_TMPDIR: fast }),
    encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL",
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(join(child.stdout, ".."), realpathSync(fast));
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
