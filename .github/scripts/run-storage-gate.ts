/** Run one Linux CI gate in a clean checkout and retire its disposable output. */
import { spawn, spawnSync } from "node:child_process";
import {
  accessSync, appendFileSync, constants, copyFileSync, lstatSync, mkdirSync,
  mkdtempSync, readdirSync, renameSync, rmSync, statfsSync,
} from "node:fs";
import { constants as osConstants } from "node:os";
import { join } from "node:path";

const minimumBytes = 20 * 1024 ** 3;
// The measured isolated Node 22 jobs used up to about 975,000 inodes.
const minimumInodes = 1_200_000;
const sharedMemory = "/dev/shm";

/** Read the space available to the job user and the available inode count. */
function available(path: string) {
  const { bsize, bavail, ffree } = statfsSync(path);
  return { bytes: bsize * bavail, inodes: ffree };
}

/** Print a fixed number of measurements and allow cleanup even if a probe fails. */
function report(phase: string, volumes: Map<string, string>, owned: Map<string, string>) {
  console.log(`gate storage ${phase}`);
  for (const [label, path] of volumes) {
    try {
      const { bytes, inodes } = available(path);
      console.log(`  ${label} free: ${bytes} bytes, ${inodes} inodes`);
    } catch { console.warn(`  ${label} free: unavailable`); }
  }
  for (const [label, path] of owned) {
    const counts = ["--block-size=1", "--inodes"].map(flag => {
      const result = spawnSync("du", ["-sx", flag, "--", path], { encoding: "utf8", timeout: 30_000 });
      return result.status === 0 ? (/^\d+/u.exec(result.stdout)?.[0] ?? "unavailable") : "unavailable";
    });
    console.log(`  ${label} allocated: ${counts[0]} bytes, ${counts[1]} inodes`);
  }
}

/** Keep crash probes on job-owned shared memory when at least 2 GiB is available. */
function makeCrashScratch(): string | undefined {
  try {
    accessSync(sharedMemory, constants.W_OK);
    if (available(sharedMemory).bytes >= 2 * 1024 ** 3) {
      return mkdtempSync(join(sharedMemory, "pm-vcs-crashes-"));
    }
  } catch { console.warn("gate storage: shared memory unavailable, using disk scratch"); }
  return undefined;
}

/** Retain only the regular coverage files that another CI step consumes. */
function retainReports(mode: string, status: number, runner: string, coverage: string | undefined) {
  const files = mode === "--shard"
    ? (status === 0 ? ["hits.json"] : ["coverage-final.json", "coverage-summary.json"])
    : (mode === "--lcov" && status !== 0 ? ["lcov.info"] : []);
  const output = process.env.GITHUB_OUTPUT;
  if (!output || !coverage || files.length === 0) return;
  const reports = mkdtempSync(join(runner, "pm-vcs-reports-"));
  appendFileSync(output, `reports=${reports}\n`);
  for (const file of files) {
    const source = join(coverage, file);
    if (!lstatSync(source, { throwIfNoEntry: false })?.isFile()) continue;
    const target = join(reports, file);
    try {
      renameSync(source, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      copyFileSync(source, target, constants.COPYFILE_EXCL);
    }
  }
}

/** Locate coverage below the claimed directory without following directory symlinks. */
function coverageDirectory(mode: string): string | undefined {
  if (!lstatSync("coverage", { throwIfNoEntry: false })?.isDirectory()) return undefined;
  if (mode !== "--shard") return "coverage";
  const shard = "coverage/shard";
  return lstatSync(shard, { throwIfNoEntry: false })?.isDirectory() ? shard : undefined;
}

/** Forward job cancellation to the command group and wait for it before cleanup. */
function runCommand(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const child = spawn(command, args, { env, stdio: "inherit", detached: true });
  let interrupted: NodeJS.Signals | undefined;
  const forward = (signal: NodeJS.Signals) => {
    interrupted = signal;
    if (child.pid !== undefined) {
      try { process.kill(-child.pid, signal); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
  };
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  return new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (status, signal) => {
      const termination = interrupted ?? signal;
      resolve(termination ? 128 + osConstants.signals[termination] : (status ?? 1));
    });
  }).finally(() => {
    process.off("SIGINT", forward);
    process.off("SIGTERM", forward);
  });
}

/** Claim clean output paths, measure this invocation and always release its paths. */
async function main(args: string[]): Promise<number> {
  const mode = args[0]?.startsWith("--") ? args.shift()! : "";
  const [command, ...commandArgs] = args;
  const runner = process.env.RUNNER_TEMP;
  if (!runner || !command || !["", "--shard", "--lcov"].includes(mode)) {
    throw new Error("expected RUNNER_TEMP and [--shard|--lcov] command [args...]");
  }

  const volumes = new Map([["workspace", "."], ["runner scratch", runner]]);
  const owned = new Map<string, string>();
  const directories = new Map([["build", "dist"], ["coverage", "coverage"]]);
  let status = 1;
  try {
    for (const [label, path] of volumes) {
      const { bytes, inodes } = available(path);
      if (bytes < minimumBytes || inodes < minimumInodes) {
        throw new Error(`${label} has ${bytes} bytes and ${inodes} inodes free; release gate requires 20 GiB and ${minimumInodes} inodes`);
      }
    }
    for (const [label, path] of directories) {
      // Non-recursive creation refuses any pre-existing file, directory or symlink.
      mkdirSync(path);
      owned.set(label, path);
    }
    const scratch = mkdtempSync(join(runner, "pm-vcs-gate-"));
    owned.set("test scratch", scratch);
    const memory = makeCrashScratch();
    if (memory) {
      owned.set("crash scratch", memory);
      volumes.set("shared memory", sharedMemory);
    }
    const env = {
      ...process.env,
      TMPDIR: scratch, TMP: scratch, TEMP: scratch,
      PM_VCS_CRASH_TMPDIR: memory ?? scratch,
    };
    report("before-gate", volumes, owned);
    status = await runCommand(command, commandArgs, env);
    const measured = new Map(owned);
    const coverage = coverageDirectory(mode);
    if (coverage) {
      const rawCoverage = join(coverage, "tmp");
      if (lstatSync(rawCoverage, { throwIfNoEntry: false })?.isDirectory()) measured.set("raw V8 coverage", rawCoverage);
    }
    report("before-cleanup", volumes, measured);
    try {
      const receipts = readdirSync(scratch).filter(name => name.startsWith("pm-vcs-namespace-")).length;
      console.log(`  test scratch namespace roots: ${receipts}`);
    } catch { console.warn("  test scratch namespace roots: unavailable"); }
    retainReports(mode, status, runner, coverage);
  } catch (error) {
    console.error(`release gate storage: ${(error as Error).message}`);
    status ||= 1;
  } finally {
    for (const [label, path] of owned) {
      try { rmSync(path, { recursive: true, force: true, maxRetries: 3 }); }
      catch (error) {
        console.error(`release gate cleanup failed for ${label}: ${(error as NodeJS.ErrnoException).code}`);
        status ||= 1;
      }
    }
    report("after-cleanup", volumes, new Map());
  }
  return status;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(`release gate storage: ${(error as Error).message}`);
  process.exitCode = 1;
}
