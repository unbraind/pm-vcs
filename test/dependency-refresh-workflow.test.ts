import "./helpers/isolate-session.ts";
import { testEnvironment } from "./helpers/test-environment.ts";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";
import { parseDocument } from "yaml";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { discardChildCoverage } from "./helpers/sandbox.ts";

type GateStep = { run: string; env?: Record<string, string> };

/** Read a gate's shell script and step environment from the workflow. */
function gateStep(file: string, job: string, name: string): GateStep {
  const workflow = parseDocument(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"), { uniqueKeys: true });
  assert.deepEqual(workflow.errors, []);
  const steps = workflow.toJS().jobs[job].steps as (GateStep & { name: string })[];
  const step = steps.find(step => step.name === name);
  assert.ok(step?.run, `missing ${name}`);
  return step;
}

const launcher = fileURLToPath(new URL("../.github/scripts/run-storage-gate.ts", import.meta.url));

/** Exercise the real workflow commands against a disposable checkout. */
function gateScripts(): GateStep[] {
  const deep = gateStep("ci-deep.yml", "deep", "Full release gate");
  return [
    gateStep("ci.yml", "quick-shard", "Run quick shard"),
    gateStep("ci.yml", "release-gate", "Non-coverage release gates"),
    gateStep("ci.yml", "coverage-shard", "Collect coverage shard"),
    gateStep("dependency-refresh.yml", "refresh", "Run release checks"),
    ...["npm", "bun"].map(manager => ({ ...deep, env: { ...deep.env, PACKAGE_MANAGER: manager } })),
  ];
}

const gateSpaceProbe = `import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
const real = fs.statfsSync;
fs.statfsSync = path => {
  if (path === "/dev/shm") return { bsize: 1024, bavail: Number(process.env.GATE_SHM_KIB ?? 0), ffree: 1200000 };
  if (path !== "." && path !== process.env.RUNNER_TEMP) return real(path);
  const target = path === process.env.GATE_LIMIT_TARGET;
  return { bsize: 1024, bavail: Number(target ? process.env.GATE_FREE_KIB : 20971520),
    ffree: Number(target ? process.env.GATE_FREE_INODES : 1200000) };
};
const remove = fsPromises.rm;
fsPromises.rm = (path, options) => {
  if (path === "dist" && process.env.GATE_CANCEL_PHASE === "remove") {
    fs.writeFileSync(process.env.GATE_WITNESS + ".signal", "remove");
    process.kill(process.pid, process.env.GATE_SIGNAL);
  }
  return remove(path, options);
};
if (process.env.GATE_GROUP_UNVERIFIABLE === "1") {
  const kill = process.kill;
  process.kill = (pid, signal) => {
    if (pid < 0) throw Object.assign(new Error("process group cannot be inspected"), { code: "EPERM" });
    return kill(pid, signal);
  };
}
syncBuiltinESMExports();`;

const gateProbe = `import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { ObjectStore } from ${JSON.stringify(new URL("../engine/objects.ts", import.meta.url).href)};
assert.ok(tmpdir().startsWith(process.env.RUNNER_TEMP + sep));
for (const name of ["TMPDIR", "TMP", "TEMP"]) assert.equal(process.env[name], tmpdir());
const memory = process.env.PM_VCS_CRASH_TMPDIR;
if (process.env.GATE_SHM_KIB) assert.ok(memory.startsWith("/dev/shm/pm-vcs-crashes-"));
else assert.equal(memory, tmpdir());
writeFileSync(join(memory, "crash-fixture"), "owned");
assert.deepEqual(readdirSync("dist"), []);
assert.deepEqual(readdirSync("coverage"), []);
const fixture = mkdtempSync(join(tmpdir(), "native-store-"));
new ObjectStore(join(fixture, "objects")).write("blob", Buffer.from("fixture"));
assert.ok(readdirSync(tmpdir()).some(name => name.startsWith("pm-vcs-namespace-")));
writeFileSync("dist/build", "generated build");
for (const prefix of ["coverage", "coverage/shard"]) {
  mkdirSync(join(prefix, "tmp"), { recursive: true });
  writeFileSync(join(prefix, "tmp", "raw.json"), "raw coverage");
  for (const name of ["hits.json", "coverage-final.json", "coverage-summary.json", "lcov.info"]) {
    writeFileSync(join(prefix, name), name);
  }
}
if (process.env.GATE_COVERAGE_SYMLINK) {
  rmSync("coverage/shard", { recursive: true });
  symlinkSync(process.env.GATE_COVERAGE_SYMLINK, "coverage/shard");
}
writeFileSync(process.env.GATE_WITNESS, JSON.stringify({ scratch: tmpdir(), memory }));
if (process.env.GATE_CANCEL_PHASE === "child") {
  const signal = process.env.GATE_SIGNAL;
  process.on(signal, () => {
    writeFileSync(process.env.GATE_WITNESS + ".signal", "child");
    process.exit(0);
  });
  process.kill(process.ppid, signal);
  setTimeout(() => process.exit(45), 5000);
} else {
  process.exit(Number(process.env.GATE_FAILURE));
}`;

/** Prepare command witnesses plus deterministic statfs limits for Linux workflow tests. */
function gateFixture(root: string) {
  const locations = Object.fromEntries(["workspace", "runner", "outside", "bin"].map(name => [name, join(root, name)]));
  for (const path of Object.values(locations)) mkdirSync(path);
  const { workspace, runner, outside, bin } = locations;
  const output = join(root, "workflow-output");
  const calls = join(root, "npm-calls");
  const witness = join(root, "witness");
  const metrics = join(root, "statfs.mjs");
  writeFileSync(metrics, gateSpaceProbe);
  writeFileSync(join(runner, "foreign"), "unrelated runner file");
  writeFileSync(join(outside, "foreign"), "unrelated audit file");
  writeFileSync(join(workspace, "foreign"), "unrelated workspace file");
  writeFileSync(join(bin, "node"), `#!/bin/bash
case "$1" in
  .github/scripts/run-storage-gate.ts)
    shift
    printf '%s\\n' "$$" > "$GATE_WITNESS.launcher"
    exec "$GATE_NODE" --import "$GATE_METRICS" "$GATE_LAUNCHER" "$@";;
  scripts/coverage-gate.ts|test/helpers/ci-shards.ts)
    exec "$GATE_NODE" --input-type=module -e "$GATE_PROBE";;
esac
exit 93
`, { mode: 0o755 });
  writeFileSync(join(bin, "npm"), `#!/bin/bash
if [[ "$TMPDIR" != "$RUNNER_TEMP"/pm-vcs-gate-* || ! -d dist || ! -d coverage ]]; then exit 92; fi
printf '%s %s %s\\n' "\${0##*/}" "$*" "\${NPM_CONFIG_USERCONFIG:-}" >> "$GATE_CALLS"
if [[ "$2" == typecheck || "$2" == release:check || "$1" == test ]]; then
  exec "$GATE_NODE" --input-type=module -e "$GATE_PROBE"
fi
`, { mode: 0o755 });
  symlinkSync("npm", join(bin, "bun"));
  return { workspace, runner, outside, bin, output, witness, calls, metrics };
}

/** Run a workflow step with gate commands replaced only at the process boundary. */
function executeGate(step: GateStep, fixture: ReturnType<typeof gateFixture>, options: NodeJS.ProcessEnv = {}) {
  const { workspace, runner, outside, bin, output, witness, calls, metrics } = fixture;
  for (const path of [output, witness, calls, witness + ".signal"]) rmSync(path, { force: true });
  return spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", step.run], {
    cwd: workspace, encoding: "utf8", timeout: 60_000,
    env: testEnvironment({
      NPM_CONFIG_USERCONFIG: "runner-user-config", ...step.env, ...discardChildCoverage(),
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`, RUNNER_TEMP: runner, GITHUB_OUTPUT: output,
      TMPDIR: outside, TMP: outside, TEMP: outside, PM_VCS_CRASH_TMPDIR: outside,
      GATE_LAUNCHER: launcher, GATE_METRICS: metrics, GATE_NODE: process.execPath, GATE_PROBE: gateProbe,
      GATE_WITNESS: witness, GATE_CALLS: calls, GATE_FAILURE: "0", PM_SENTRY_DISABLED: "1",
      ...options,
    }),
  });
}

/** Check optional witness tools without making them prerequisites for Node tests. */
function commandAvailable(command: string): boolean {
  const result = spawnSync(command, ["--version"], { env: testEnvironment(), stdio: "ignore" });
  return result.error === undefined && result.status === 0;
}

/** Execute the PR-creation shell block with disposable Git, npm and GitHub doubles. */
function runCreationStep(failPr: boolean, failSnapshot = false): { status: number | null; calls: string[][]; stderr: string } {
  const root = mkdtempSync(join(tmpdir(), "pm-vcs-refresh-workflow-"));
  try {
    const workflow = readFileSync(new URL("../.github/workflows/dependency-refresh.yml", import.meta.url), "utf8");
    const step = workflow.slice(workflow.indexOf("      - name: Create dependency refresh PR"));
    const marker = "        run: |\n";
    assert.ok(step.includes(marker), "PR creation must contain a shell block");
    const script = step.slice(step.indexOf(marker) + marker.length).split("\n")
      .map((line) => line.replace(/^          /u, "")).join("\n");
    const log = join(root, "calls.jsonl");
    writeFileSync(join(root, "git"), `#!/bin/sh
if [ "$1" = commit ]; then touch "$CANDIDATE_RECEIPT"; fi
if [ "$1" = push ] && [ ! -f "$SNAPSHOT_RECEIPT" ]; then exit 24; fi
exit 0
`);
    const npmDouble = `npm() {
  if [ "$*" != 'run accept:self-host' ] || [ ! -f "$CANDIDATE_RECEIPT" ]; then return 23; fi
  if [ "$FAIL_SNAPSHOT" = yes ]; then return 19; fi
  touch "$SNAPSHOT_RECEIPT"
}
`;
    writeFileSync(join(root, "date"), "#!/bin/sh\nprintf '%s\\n' '2026-10-04'\n");
    writeFileSync(join(root, "gh"), `#!${process.execPath}\nimport { appendFileSync } from "node:fs";\nappendFileSync(process.env.CALL_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");\nif (process.argv[2] === "pr" && process.env.FAIL_PR === "yes") process.exit(17);\n`);
    for (const name of ["git", "date", "gh"]) chmodSync(join(root, name), 0o755);
    const result = spawnSync("bash", ["-c", npmDouble + script], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...testEnvironment(),
        PATH: `${root}${delimiter}${process.env.PATH ?? ""}`,
        GITHUB_REPOSITORY: "unbraind/pm-vcs",
        GITHUB_RUN_ID: "123",
        CALL_LOG: log,
        FAIL_PR: failPr ? "yes" : "no",
        FAIL_SNAPSHOT: failSnapshot ? "yes" : "no",
        CANDIDATE_RECEIPT: join(root, "candidate-committed"),
        SNAPSHOT_RECEIPT: join(root, "snapshot-verified"),
      },
    });
    const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]) : [];
    return { status: result.status, calls, stderr: result.stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("token-created refresh PR dispatches CI on its actual collision-safe head", () => {
  const result = runCreationStep(false);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.length, 2, "PR creation must be followed by an explicit CI dispatch");
  const [create, dispatch] = result.calls;
  assert.ok(create && dispatch);
  assert.deepEqual(create.slice(0, 2), ["pr", "create"]);
  const branch = create[create.indexOf("--head") + 1];
  assert.equal(branch, "dependency-refresh/2026-10-04-run-123");
  assert.deepEqual(dispatch, ["workflow", "run", "ci.yml", "-R", "unbraind/pm-vcs", "--ref", branch]);
});

test("failed PR creation cannot dispatch CI and retains its failure status", () => {
  const result = runCreationStep(true);
  assert.equal(result.status, 17, result.stderr);
  assert.equal(result.calls.length, 1);
  assert.deepEqual(result.calls[0]?.slice(0, 2), ["pr", "create"]);
});

test("dependency refresh snapshots staged inputs and refuses publication on failed committed parity", () => {
  const refresh = gateStep("dependency-refresh.yml", "refresh", "Refresh dependencies");
  assert.match(refresh.run, /git add -- package\.json package-lock\.json\nnpm run self-host:write -- --staged/u);
  assert.match(refresh.run, /git diff --quiet HEAD -- package\.json package-lock\.json selfhost\.bundle/u);
  const result = runCreationStep(false, true);
  assert.equal(result.status, 19, result.stderr);
  assert.deepEqual(result.calls, [], "a failed candidate must not create a PR or dispatch CI");
});

test("manual CI dispatch preserves all four required check names", () => {
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const refresh = readFileSync(new URL("../.github/workflows/dependency-refresh.yml", import.meta.url), "utf8");
  assert.match(ci.slice(0, ci.indexOf("jobs:")), /^  workflow_dispatch:/mu);
  assert.match(refresh.slice(0, refresh.indexOf("concurrency:")), /^  actions: write$/mu);
  const jobs = parseDocument(ci).toJS().jobs;
  const names = ["test", "windows-acceptance-launcher"].flatMap(name => jobs[name].strategy.matrix["node-version"].map((version:number) => `${name} (${version})`));
  assert.deepEqual(names, ["test (22)", "test (26)", "windows-acceptance-launcher (22)", "windows-acceptance-launcher (26)"]);
});

test("dependency refresh provisions the CI-pinned Bun runtime before release checks", () => {
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const refresh = readFileSync(new URL("../.github/workflows/dependency-refresh.yml", import.meta.url), "utf8");
  const setupStep = parseDocument(ci).toJS().jobs["release-gate"].steps.find((step:{uses?:string})=>step.uses?.startsWith("oven-sh/setup-bun@"));
  assert.match(setupStep.uses, /^oven-sh\/setup-bun@[a-f0-9]{40}$/);
  const refreshSteps = parseDocument(refresh).toJS().jobs.refresh.steps as {uses?:string;name:string;with?:Record<string,string>}[];
  const setup = refreshSteps.findIndex(step=>step.uses === setupStep.uses);
  const gate = refresh.indexOf("      - name: Run release checks");
  assert.ok(setup >= 0, "refresh must use the same pinned Bun action as CI");
  assert.equal(refreshSteps[setup].with?.["bun-version"], setupStep.with["bun-version"]);
  assert.ok(refreshSteps.findIndex(step=>step.name === "Run release checks") > setup, "Bun must be provisioned before the release gate");
  assert.match(refresh.slice(gate), /run: exec node \.github\/scripts\/run-storage-gate\.ts npm run release:check/u);
});

test("Bun CI gate executes tracker lens tests in the Bun runtime", {
  skip: !commandAvailable("bash") || !commandAvailable("bun"),
}, () => {
  const workflow = parseDocument(readFileSync(new URL("../.github/workflows/ci-deep.yml", import.meta.url), "utf8")).toJS();
  const native = workflow.jobs.deep.steps.find((step: { name: string }) => step.name === "Native Bun contract tests").run as string;
  const deep = gateStep("ci-deep.yml", "deep", "Full release gate");
  const root = mkdtempSync(join(tmpdir(), "pm-vcs-bun-workflow-"));
  try {
    const metrics = join(root, "statfs.mjs");
    writeFileSync(metrics, gateSpaceProbe);
    mkdirSync(join(root, "test"));
    writeFileSync(join(root, "package.json"), JSON.stringify({
      name: "packed-gate-fixture", version: "1.0.0", files: ["dist"],
      scripts: { "release:check": "node build.cjs release", build: "node build.cjs native", prepack: "node build.cjs forbidden" },
    }));
    writeFileSync(join(root, "build.cjs"), `
const fs = require("node:fs");
const mode = process.argv[2];
if (mode === "forbidden") process.exit(84);
if (!fs.statSync("dist").isDirectory()) process.exit(85);
fs.writeFileSync("dist/index.js", mode);
if (mode === "release") fs.writeFileSync("gate-ran", "yes");
`);
    writeFileSync(join(root, "test/tracker-lenses.test.ts"), `import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
test("runtime witness", () => {
  assert.ok(process.versions.bun);
  const raw = execFileSync("npm", ["pack", "--ignore-scripts", "--dry-run", "--json"], {
    encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, NPM_CONFIG_USERCONFIG: "/dev/null" },
  });
  assert.ok(JSON.parse(raw)[0].files.some(file => file.path === "dist/index.js"), "archive needs the gate-owned build");
  assert.equal(readFileSync("dist/index.js", "utf8"), "native");
  writeFileSync("bun-ran", process.versions.bun);
});
`);
    writeFileSync(join(root, "test/change-bundles.test.ts"), "");
    for (const step of [deep.run, native]) {
      const script = step.replaceAll(".github/scripts/run-storage-gate.ts", '--import "$GATE_METRICS" "$GATE_LAUNCHER"');
      const result = spawnSync("bash", ["--noprofile", "--norc", "-e", "-c", script], {
        env: testEnvironment({ ...deep.env, ...discardChildCoverage(), PACKAGE_MANAGER: "bun",
          GATE_LAUNCHER: launcher, GATE_METRICS: metrics, RUNNER_TEMP: root, PM_SENTRY_DISABLED: "1" }),
        cwd: root, encoding: "utf8", timeout: 120_000,
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(existsSync(join(root, "dist")), false, "each step retires its build");
    }
    assert.equal(readFileSync(join(root, "gate-ran"), "utf8"), "yes");
    assert.ok(readFileSync(join(root, "bun-ran"), "utf8"), "workflow must execute tests under Bun");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("release gates retire only their own scratch receipts after success and failure", { skip: process.platform !== "linux" }, t => {
  const root = mkdtempSync(join(tmpdir(), "pm-vcs-gate-scratch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = gateFixture(root);
  let memoryKiB: string | undefined;
  try { accessSync("/dev/shm", constants.W_OK); memoryKiB = "2097152"; } catch { /* disk fallback remains tested */ }
  for (const step of gateScripts()) for (const status of [0, 7]) for (const metrics of [true, false]) {
    const fakeDu = join(fixture.bin, "du");
    if (metrics) rmSync(fakeDu, { force: true });
    else writeFileSync(fakeDu, "#!/bin/sh\nexit 98\n", { mode: 0o755 });
    const result = executeGate(step, fixture, { GATE_FAILURE: String(status), GATE_SHM_KIB: metrics ? memoryKiB : undefined });
    assert.equal(result.status, status, result.stderr);
    assert.match(result.stdout, /gate storage before-gate/u);
    assert.match(result.stdout, /gate storage before-cleanup/u);
    assert.match(result.stdout, /gate storage after-cleanup/u);
    assert.match(result.stdout, /workspace free: \d+ bytes, \d+ inodes/u);
    assert.match(result.stdout, /test scratch namespace roots: 1/u);
    for (const label of ["test scratch", "build", "coverage", "raw V8 coverage"]) {
      const field = metrics ? "\\d+" : "unavailable";
      assert.match(result.stdout, new RegExp(`${label} allocated: ${field} bytes, ${field} inodes`, "u"));
    }
    const { scratch, memory } = JSON.parse(readFileSync(fixture.witness, "utf8")) as { scratch: string; memory: string };
    assert.equal(existsSync(scratch), false);
    assert.equal(existsSync(memory), false);
    if (metrics && memoryKiB) assert.match(result.stdout, /crash scratch allocated: \d+ bytes, \d+ inodes/u);
    assert.deepEqual(readdirSync(fixture.workspace), ["foreign"]);
    assert.equal(readFileSync(join(fixture.workspace, "foreign"), "utf8"), "unrelated workspace file");
    assert.deepEqual(readdirSync(fixture.outside), ["foreign"]);
    assert.equal(readFileSync(join(fixture.outside, "foreign"), "utf8"), "unrelated audit file");

    // Quick coverage passes only merge hits on success or compact diagnostics on failure.
    // Deep coverage keeps only the failed invocation's lcov report.
    const expected = step.run.includes("--shard")
      ? (status === 0 ? ["hits.json"] : ["coverage-final.json", "coverage-summary.json"])
      : (step.run.includes("--lcov") && status !== 0 ? ["lcov.info"] : []);
    if (expected.length > 0) {
      assert.ok(existsSync(fixture.output), "the workflow must receive the report location");
      const reports = readFileSync(fixture.output, "utf8").trimEnd().replace(/^reports=/u, "");
      assert.deepEqual(readdirSync(reports).sort(), expected);
      for (const path of expected) assert.equal(readFileSync(join(reports, path), "utf8"), path);
      rmSync(reports, { recursive: true });
    } else assert.equal(existsSync(fixture.output), false);
    assert.deepEqual(readdirSync(fixture.runner), ["foreign"]);
    assert.equal(readFileSync(join(fixture.runner, "foreign"), "utf8"), "unrelated runner file");
  }
});

test("release gate free-space guards enforce both resources on the workspace and scratch volumes", { skip: process.platform !== "linux" }, t => {
  const root = mkdtempSync(join(tmpdir(), "pm-vcs-gate-space-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = gateFixture(root);
  const docs = readFileSync(new URL("../docs/ci-tiers.md", import.meta.url), "utf8");
  for (const step of gateScripts()) for (const target of [".", fixture.runner]) {
    for (const [kib, inodes] of [[20_971_519, 1_200_000], [20_971_520, 1_199_999], [20_971_520, 1_200_000]]) {
      const result = executeGate(step, fixture, {
        GATE_FREE_KIB: String(kib), GATE_FREE_INODES: String(inodes), GATE_LIMIT_TARGET: target,
      });
      const pass = kib === 20_971_520 && inodes === 1_200_000;
      assert.equal(result.status, pass ? 0 : 1, result.stderr);
      assert.equal(existsSync(fixture.witness), pass);
      if (!pass) {
        assert.match(result.stderr, /(?:workspace|runner scratch) has \d+ bytes and \d+ inodes free; release gate requires 20 GiB and 1200000 inodes/u);
        assert.match(result.stdout, /^gate storage preflight\n  workspace free: \d+ bytes, \d+ inodes\n  runner scratch free: \d+ bytes, \d+ inodes\n/u);
        assert.deepEqual(result.stdout.match(/^gate storage [^\n]+/gmu), ["gate storage preflight", "gate storage after-cleanup"]);
        assert.match(docs, /A preflight refusal goes directly\s+to the after-cleanup report/u);
      }
      if (existsSync(fixture.output)) {
        const reports = readFileSync(fixture.output, "utf8").trimEnd().slice("reports=".length);
        rmSync(reports, { recursive: true });
      }
      assert.deepEqual(readdirSync(fixture.runner), ["foreign"]);
      assert.deepEqual(readdirSync(fixture.workspace), ["foreign"]);
    }
  }
});

test("release gate honors both cancellation signals through command, measurement and removal", { skip: process.platform !== "linux" }, t => {
  const step = gateStep("dependency-refresh.yml", "refresh", "Run release checks");
  const root = mkdtempSync(join(tmpdir(), "pm-vcs-gate-cancel-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = gateFixture(root);
  writeFileSync(join(fixture.bin, "du"), `#!/bin/bash
if [[ "$GATE_CANCEL_PHASE" == measure && -f "$GATE_WITNESS" && ! -f "$GATE_WITNESS.signal" ]]; then
  printf measure > "$GATE_WITNESS.signal"
  kill -s "$GATE_SIGNAL" "$PPID"
  exec "$GATE_NODE" -e 'setTimeout(() => require("node:fs").writeFileSync(process.env.GATE_WITNESS + ".metrics-finished", "late"), 15_000)'
fi
exit 0
`, { mode: 0o755 });
  for (const [signal, status] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    for (const phase of ["child", "measure", "remove"]) {
      const result = executeGate(step, fixture, { GATE_CANCEL_PHASE: phase, GATE_SIGNAL: signal, GATE_FAILURE: "7" });
      assert.equal(readFileSync(fixture.witness + ".signal", "utf8"), phase);
      assert.equal(existsSync(fixture.witness + ".metrics-finished"), false, "cancellation must interrupt slow diagnostics");
      assert.deepEqual(readdirSync(fixture.workspace), ["foreign"], `${signal} during ${phase}`);
      assert.deepEqual(readdirSync(fixture.runner), ["foreign"], `${signal} during ${phase}`);
      assert.match(result.stdout, /gate storage after-cleanup/u);
      assert.equal(result.status, status, `${signal} during ${phase}\n${result.stdout}${result.stderr}`);
    }
  }
});

test("release gate documents a failing result and retains outputs when group exit cannot be verified", { skip: process.platform !== "linux" }, t => {
  const root = mkdtempSync(join(tmpdir(), "pm-vcs-gate-deferred-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = gateFixture(root);
  const step = gateStep("ci.yml", "coverage-shard", "Collect coverage shard");
  const docs = readFileSync(new URL("../docs/ci-tiers.md", import.meta.url), "utf8");
  for (const status of [0, 7]) {
    const result = executeGate(step, fixture, { GATE_FAILURE: String(status), GATE_GROUP_UNVERIFIABLE: "1" });
    assert.equal(result.status, status || 1, result.stderr);
    const report = result.stdout.match(/^gate storage [^\n]+/gmu)?.at(-1);
    assert.equal(report, "gate storage cleanup-deferred");
    assert.ok(docs.includes(`\`${report}\` as the final storage report`));
    assert.match(docs, /retains\s+owned paths, exits nonzero even when the command succeeds/u);
    const { scratch } = JSON.parse(readFileSync(fixture.witness, "utf8")) as { scratch: string };
    assert.equal(readFileSync(join(fixture.workspace, "dist/build"), "utf8"), "generated build");
    assert.equal(readFileSync(join(fixture.workspace, "coverage/tmp/raw.json"), "utf8"), "raw coverage");
    assert.equal(readFileSync(join(scratch, "crash-fixture"), "utf8"), "owned");
    assert.equal(existsSync(fixture.output), false);
    for (const path of [join(fixture.workspace, "dist"), join(fixture.workspace, "coverage"), scratch]) {
      rmSync(path, { recursive: true });
    }
  }
});

const groupProgram = `import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const GATE_WITNESS = process.env.GATE_WITNESS;
const GATE_MODE = process.env.GATE_MODE;
const GATE_PARENT = process.env.GATE_PARENT;
const TMPDIR = process.env.TMPDIR;
if (process.argv[2] === "worker") {
  const writeLast = () => {
    mkdirSync(TMPDIR, { recursive: true });
    writeFileSync(join(TMPDIR, "last-worker-write"), "owned");
    writeFileSync(GATE_WITNESS + ".finished", "wrote");
    process.exit(0);
  };
  process.on("SIGINT", () => {});
  process.on("SIGTERM", () => {
    if (GATE_MODE !== "stubborn") setTimeout(writeLast, 400);
  });
  if (GATE_MODE === "normal") setInterval(() => {
    try { process.kill(Number(GATE_PARENT), 0); }
    catch (error) {
      if (error.code !== "ESRCH") throw error;
      writeLast();
    }
  }, 50);
  if (GATE_MODE !== "never-ready") writeFileSync(GATE_WITNESS + ".ready", "ready");
  setInterval(() => {}, 1000);
} else {
  process.on("SIGINT", () => {
    writeFileSync(GATE_WITNESS + ".interrupted", "received");
    process.exit(0);
  });
  process.on("SIGTERM", () => process.exit(143));
  const worker = spawn(process.execPath, [fileURLToPath(import.meta.url), "worker"], {
    env: { GATE_WITNESS, GATE_MODE, GATE_PARENT: String(process.pid), TMPDIR }, stdio: "ignore",
  });
  const identity = readFileSync("/proc/self/stat", "utf8");
  const group = Number(identity.slice(identity.lastIndexOf(") ") + 2).split(" ")[2]);
  writeFileSync(GATE_WITNESS + ".pending", JSON.stringify({ group, worker: worker.pid, scratch: TMPDIR }));
  renameSync(GATE_WITNESS + ".pending", GATE_WITNESS);
  if (GATE_MODE === "normal") {
    const timer = setInterval(() => {
      try { readFileSync(GATE_WITNESS + ".ready"); }
      catch (error) { if (error.code === "ENOENT") return; throw error; }
      clearInterval(timer);
      process.exit(0);
    }, 20);
  } else setInterval(() => {}, 1000);
}`;

/** Poll a bounded fixture handshake without assuming a worker starts immediately. */
async function waitForGateWitness(predicate: () => boolean, message: string, limit = 12_000): Promise<void> {
  const deadline = performance.now() + limit;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, message);
    await delay(20);
  }
}

/** Ask Linux whether a fixture process or process group still has members. */
function gateProcessPresent(id: number): boolean {
  try { return process.kill(id, 0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

type GroupWitness = { group: number; worker: number; scratch: string };

/** Read the atomically published identity before using it to signal a process group. */
function readGroupWitness(path: string): GroupWitness {
  const witness = JSON.parse(readFileSync(path, "utf8")) as GroupWitness;
  assert.ok(Number.isSafeInteger(witness.group) && witness.group > 1);
  assert.ok(Number.isSafeInteger(witness.worker) && witness.worker > 1);
  return witness;
}

/** Keep the witness available for assertions after the launcher has been cleaned up. */
function groupWitnessFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pm-vcs-gate-group-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, fixture: gateFixture(root) };
}

/** Exercise a real Actions-style Bash script with a group whose worker outlives its leader. */
async function runGroupWitness(
  step: GateStep,
  mode: "cascade" | "term" | "normal" | "interrupt" | "stubborn" | "never-ready",
  { root, fixture }: ReturnType<typeof groupWitnessFixture>,
): Promise<void> {
  const script = join(root, "workflow.sh");
  const program = join(root, "group.mjs");
  writeFileSync(script, "export NODE_OPTIONS=--network-family-autoselection-attempt-timeout=5000\n" + step.run);
  writeFileSync(program, groupProgram);
  const runner = spawn("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", script], {
    cwd: fixture.workspace, stdio: "ignore",
    env: testEnvironment({ ...step.env, ...discardChildCoverage(),
      PATH: `${fixture.bin}${delimiter}${process.env.PATH ?? ""}`, RUNNER_TEMP: fixture.runner, PACKAGE_MANAGER: "npm",
      TMPDIR: fixture.outside, GATE_NODE: process.execPath, GATE_METRICS: fixture.metrics,
      GATE_LAUNCHER: launcher, GATE_MODE: mode, GATE_WITNESS: fixture.witness,
      GATE_CALLS: fixture.calls, GATE_PROBE: `await import(${JSON.stringify(program)})`, PM_SENTRY_DISABLED: "1",
    }),
  });
  let spawnError: Error | undefined;
  runner.once("error", error => { spawnError = error; });
  const exited = () => spawnError !== undefined || runner.exitCode !== null || runner.signalCode !== null;
  let owned: GroupWitness | undefined;
  let launcherPid: number | undefined;
  try {
    await waitForGateWitness(() => exited() || existsSync(fixture.witness), "command group never published its witness");
    assert.ifError(spawnError);
    assert.ok(existsSync(fixture.witness), "step failed before it started the command group");
    owned = readGroupWitness(fixture.witness);
    launcherPid = Number(readFileSync(fixture.witness + ".launcher", "utf8"));
    assert.equal(launcherPid, runner.pid, "runner signals must reach the launcher directly");
    const ready = () => existsSync(fixture.witness + ".ready");
    await waitForGateWitness(() => exited() || ready(), "command group never became ready", mode === "never-ready" ? 250 : undefined);
    assert.ok(ready(), "step exited before the worker became ready");
    if (mode === "cascade" || mode === "interrupt" || mode === "stubborn") {
      assert.equal(runner.kill("SIGINT"), true);
      await waitForGateWitness(() => !gateProcessPresent(owned!.group), "command leader did not exit on SIGINT");
      if (mode === "cascade") assert.equal(runner.kill("SIGTERM"), true, "launcher exited before forwarding SIGTERM");
    } else if (mode === "term") assert.equal(runner.kill("SIGTERM"), true);
    await waitForGateWitness(exited, "launcher did not finish within the cancellation bound");
    assert.equal(runner.exitCode, mode === "normal" ? 0 : mode === "term" ? 143 : 130);
    if (mode !== "stubborn") assert.ok(existsSync(fixture.witness + ".finished"), "launcher exited before the worker's final write");
    assert.equal(gateProcessPresent(-owned.group), false, "launcher left group members behind");
    assert.equal(gateProcessPresent(owned.worker), false, "worker remained after launcher exit");
    assert.equal(existsSync(owned.scratch), false, "worker scratch survived cleanup");
    assert.deepEqual(readdirSync(fixture.workspace), ["foreign"]);
    assert.deepEqual(readdirSync(fixture.runner), ["foreign"]);
  } finally {
    if (owned && gateProcessPresent(-owned.group)) process.kill(-owned.group, "SIGKILL");
    if (launcherPid && launcherPid !== runner.pid && gateProcessPresent(launcherPid)) process.kill(launcherPid, "SIGTERM");
    if (!exited()) runner.kill("SIGKILL");
    await waitForGateWitness(exited, "fixture runner did not exit");
    if (owned) {
      const { group } = owned;
      await waitForGateWitness(() => !gateProcessPresent(-group), "fixture group did not exit");
    }
  }
}

test("hosted Linux jobs reclaim only unused toolchains before storage preflight", { skip: process.platform !== "linux" }, t => {
  const root = mkdtempSync(join(tmpdir(), "pm-vcs-hosted-reclaim-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace with spaces");
  const commands = [
    'df() { printf "df <%s> <%s> <%s> <%s>\\n" "$@"; }',
    'sudo() { printf "sudo"; printf " <%s>" "$@"; printf "\\n"; }',
  ].join("\n");
  const df = `df <-B1> <--> <${workspace}> <${root}>`;
  const remove = [
    "rm", "-rf", "--", "/usr/local/lib/android", "/usr/share/dotnet",
    "/opt/ghc", "/usr/local/.ghcup", "/opt/hostedtoolcache/CodeQL", "/usr/share/swift",
  ].map(arg => `<${arg}>`).join(" ");
  const expected = `Before reclaiming runner disk\n${df}\nsudo ${remove}\nAfter reclaiming runner disk\n${df}\n`;
  let guardedJobs = 0;
  for (const file of ["ci.yml", "ci-deep.yml", "dependency-refresh.yml", "codeql.yml"]) {
    const workflow = parseDocument(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"), { uniqueKeys: true });
    assert.deepEqual(workflow.errors, []);
    const jobs = workflow.toJS().jobs as Record<string, { steps?: (Partial<GateStep> & { name?: string; if?: string; shell?: string })[] }>;
    for (const [job, { steps = [] }] of Object.entries(jobs)) {
      const location = `${file} / ${job}`;
      const gate = steps.findIndex(step => step.run?.includes(".github/scripts/run-storage-gate.ts"));
      const reclaim = steps.filter(step => step.name === "Reclaim hosted runner disk");
      assert.equal(reclaim.length, gate === -1 ? 0 : 1, location);
      if (gate === -1) continue;
      guardedJobs++;
      const [step] = reclaim;
      assert.ok(steps.indexOf(step) < gate, location);
      const refresh = file === "dependency-refresh.yml" ? " && steps.refresh.outputs.changed == 'true'" : "";
      assert.equal(step.if, "runner.os == 'Linux' && runner.environment == 'github-hosted'" + refresh, location);
      assert.equal(step.shell, "bash", location);
      const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", `${commands}\n${step.run}`], {
        env: testEnvironment({ GITHUB_WORKSPACE: workspace, RUNNER_TEMP: root }), encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, expected, location);
    }
  }
  assert.equal(guardedJobs, 5);
  assert.equal(readFileSync(join(root, "pm-vcs-hosted-disk.log"), "utf8"), expected);
});

test("every storage step receives runner cancellation and forwards escalation after its leader exits", { skip: process.platform !== "linux" }, async t => {
  for (const file of ["ci.yml", "ci-deep.yml", "dependency-refresh.yml"]) {
    const workflow = parseDocument(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"), { uniqueKeys: true });
    assert.deepEqual(workflow.errors, []);
    const jobs = Object.values(workflow.toJS().jobs) as { steps?: GateStep[] }[];
    const steps = jobs.flatMap(job => job.steps ?? []).filter(step => step.run?.includes(".github/scripts/run-storage-gate.ts"));
    assert.ok(steps.length > 0);
    for (const step of steps) await runGroupWitness(step, "cascade", groupWitnessFixture(t));
  }
});

test("storage cleanup waits for lingering workers after clean exit, SIGTERM and forced cancellation", { skip: process.platform !== "linux" }, async t => {
  const step = gateStep("ci-deep.yml", "deep", "Full release gate");
  for (const mode of ["normal", "term", "interrupt", "stubborn"] as const) await runGroupWitness(step, mode, groupWitnessFixture(t));
});

test("group fixture terminates the recorded group when the worker never becomes ready", { skip: process.platform !== "linux" }, async t => {
  const step = gateStep("ci-deep.yml", "deep", "Full release gate");
  const setup = groupWitnessFixture(t);
  const { witness } = setup.fixture;
  try {
    await assert.rejects(runGroupWitness(step, "never-ready", setup), /command group never became ready/u);
    const { group, worker } = readGroupWitness(witness);
    assert.equal(gateProcessPresent(-group), false, "readiness timeout left the recorded group alive");
    assert.equal(gateProcessPresent(worker), false, "readiness timeout left the recorded worker alive");
  } finally {
    // Reap the fixture even if the helper regresses and leaves its group alive.
    if (existsSync(witness)) {
      const { group } = readGroupWitness(witness);
      if (gateProcessPresent(-group)) process.kill(-group, "SIGKILL");
      await waitForGateWitness(() => !gateProcessPresent(-group), "regression fixture group did not exit");
    }
  }
});

test("release gate refuses an output directory or symlink it did not create", { skip: process.platform !== "linux" }, t => {
  const root = mkdtempSync(join(tmpdir(), "pm-vcs-gate-owner-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = gateFixture(root);
  const deep = gateScripts().at(-1)!;
  const coverage = join(fixture.workspace, "coverage");
  symlinkSync(fixture.outside, coverage);
  const symlink = executeGate(deep, fixture);
  assert.equal(symlink.status, 1, symlink.stderr);
  assert.match(symlink.stderr, /EEXIST/u);
  assert.equal(existsSync(fixture.witness), false);
  assert.equal(existsSync(join(fixture.workspace, "dist")), false, "retire partial allocation");
  assert.equal(readFileSync(join(coverage, "foreign"), "utf8"), "unrelated audit file");
  const dist = join(fixture.workspace, "dist");
  mkdirSync(dist);
  writeFileSync(join(dist, "foreign"), "pre-existing build");
  const existing = executeGate(deep, fixture);
  assert.equal(existing.status, 1, existing.stderr);
  assert.match(existing.stderr, /EEXIST/u);
  assert.equal(existsSync(fixture.witness), false);
  assert.equal(readFileSync(join(dist, "foreign"), "utf8"), "pre-existing build");
});

test("the shard gate never moves a coverage report through a directory symlink", { skip: process.platform !== "linux" }, t => {
  const root = mkdtempSync(join(tmpdir(), "pm-vcs-gate-reports-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = gateFixture(root);
  const shard = gateStep("ci.yml", "coverage-shard", "Collect coverage shard");
  const foreign = join(fixture.outside, "hits.json");
  writeFileSync(foreign, "foreign report");
  const result = executeGate(shard, fixture, { GATE_COVERAGE_SYMLINK: fixture.outside });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /raw V8 coverage allocated/u);
  assert.equal(existsSync(fixture.output), false);
  assert.equal(readFileSync(foreign, "utf8"), "foreign report");
  assert.deepEqual(readdirSync(fixture.workspace), ["foreign"]);
});

test("every quick release command inherits the isolated npm user configuration", { skip: process.platform !== "linux" }, t => {
  const quick = gateStep("ci.yml", "release-gate", "Non-coverage release gates");
  const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
  const expected = scripts["release:check"].split(" && ").filter(command => command !== "npm run coverage").map(command => `${command} /dev/null`);
  const root = mkdtempSync(join(tmpdir(), "pm-vcs-gate-userconfig-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = gateFixture(root);
  const run = (step: GateStep): string[] => {
    const result = executeGate(step, fixture);
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(fixture.calls, "utf8").trimEnd().split("\n");
  };
  assert.deepEqual(run(quick), expected);
  const env = { ...quick.env };
  delete env.NPM_CONFIG_USERCONFIG;
  const prefixOnly = quick.run.replace(/npm run typecheck\b/u, "NPM_CONFIG_USERCONFIG=/dev/null $&");
  const mutated = run({ run: prefixOnly, env });
  assert.equal(mutated[0], expected[0]);
  assert.throws(() => assert.deepEqual(mutated, expected), /runner-user-config/u);
});

test("Bun witness skips when either optional tool is unavailable", () => {
  const root = mkdtempSync(join(tmpdir(), "pm-vcs-optional-tools-"));
  try {
    for (const available of ["bash", "bun"]) {
      const bin = join(root, available);
      mkdirSync(bin);
      // A version-only executable proves discovery succeeds for one tool while
      // the isolated PATH makes the other unavailable. Executing the gate fails.
      const tool = join(bin, available);
      writeFileSync(tool, `#!${process.execPath}\nprocess.exit(process.argv[2] === "--version" ? 0 : 17);\n`);
      chmodSync(tool, 0o755);
      const env: NodeJS.ProcessEnv = { ...testEnvironment(), ...discardChildCoverage(), PATH: bin };
      delete env.NODE_TEST_CONTEXT;
      const result = spawnSync(process.execPath, [
        "--test", "--test-reporter=tap",
        "--test-name-pattern=^Bun CI gate executes tracker lens tests in the Bun runtime$",
        fileURLToPath(import.meta.url),
      ], { encoding: "utf8", env, timeout: 120_000 });
      assert.equal(result.status, 0, `${available} only: ${result.stderr}\n${result.stdout}`);
      assert.match(result.stdout, /ok \d+ - Bun CI gate executes tracker lens tests in the Bun runtime[^\n]*# SKIP/u);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("quick/deep workflows retain tier boundaries, timeouts and safe change detection", () => {
  const workflows = Object.fromEntries(["ci.yml", "ci-deep.yml", "codeql.yml"].map(file => {
    const document = parseDocument(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"), { uniqueKeys: true });
    assert.deepEqual(document.errors, []);
    return [file, document.toJS()];
  }));
  const ci = workflows["ci.yml"]; const deep = workflows["ci-deep.yml"];
  assert.deepEqual(Object.keys(ci.on).sort(), ["pull_request", "workflow_dispatch"]);
  assert.deepEqual(deep.on.pull_request.paths, [".github/scripts/run-storage-gate.ts", ".github/workflows/ci-deep.yml"]);
  assert.match(deep.jobs.deep["runs-on"], /github\.event_name != 'pull_request'.*\|\| 'ubuntu-latest'/u);
  assert.equal(deep.jobs.deep.steps[0].with.ref, "${{ github.event.pull_request.head.sha || github.sha }}");
  assert.deepEqual(deep.jobs.deep.strategy.matrix, { "node-version": [22, 26], "package-manager": ["npm", "bun"] });
  assert.equal(deep.jobs.deep.env.PM_TEST_DEPTH, "full"); assert.equal(deep.jobs.deep.env.PM_TEST_TIME_SCALE, 3);
  assert.equal(deep.jobs.deep["timeout-minutes"], 120);
  for (const job of Object.values(ci.jobs) as { env: { PM_TEST_DEPTH: string }; "timeout-minutes": number }[]) {
    if (job.env) assert.equal(job.env.PM_TEST_DEPTH, "quick"); assert.ok(job["timeout-minutes"] <= 22);
  }
  const root = mkdtempSync(join(tmpdir(), "pm-vcs-tier-classifier-"));
  try {
    const script = ci.jobs.changes.steps.find((step: { name: string }) => step.name === "Detect code changes").run as string;
    assert.equal(script, ci.jobs["windows-acceptance-launcher"].steps.find((step: { name: string }) => step.name === "Detect code changes").run);
    const pathsFile = join(root, "paths"); const output = join(root, "output");
    for (const [paths, code] of [
      [[], false],
      [["README.md", ".agents/pm/tasks/fixture.toon", "docs/guide.md", "LICENSE"], true],
      [["engine/source.ts", "docs/moved.md"], true],
      [[".agents/pm/nested/extension.ts"], true], [[".agents/pm/hook.mjs"], true],
      [["test/unusual\nname.test.ts"], true], [["selfhost.bundle"], true],
    ] as [string[], boolean][]) {
      writeFileSync(pathsFile, paths.map(path => path + "\0").join("")); writeFileSync(output, "");
      const result = spawnSync("bash", ["-c", 'git() { [[ "$*" == *"--no-renames -z"* ]] || return 19; cat "$PATHS_FILE"; };\n' + script], {
        env: testEnvironment({ GITHUB_EVENT_NAME: "pull_request", BASE_SHA: "base", HEAD_SHA: "head", RUNNER_TEMP: root, GITHUB_OUTPUT: output, PATHS_FILE: pathsFile }), encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr); assert.equal(readFileSync(output, "utf8"), `code=${code}\n`);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// A stale archive or invalid shipped documentation must fail before merge.
test("docs and tracker PRs retain every gate that consumes their committed inputs", () => {
  const ci = parseDocument(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"), { uniqueKeys: true }).toJS();
  const cheap = ci.jobs.test.steps.find((step: { name: string }) => step.name === "Check documentation and tracker changes");
  assert.equal(cheap.if, "needs.changes.result == 'success' && needs.changes.outputs.code != 'true'");
  for (const gate of ["changelog:check", "verify:release-changelog-date", "audit:identities", "accept:self-host", "pack:check"]) {
    assert.ok(cheap.run.split("\n").includes(`npm run ${gate}`), `cheap path must run ${gate}`);
  }
});
