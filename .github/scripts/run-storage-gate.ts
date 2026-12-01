/** Run one Linux CI gate in a clean checkout and retire its disposable output. */
import { execFile, spawn } from "node:child_process";
import {
  accessSync, appendFileSync, constants, copyFileSync, lstatSync, mkdirSync,
  mkdtempSync, readdirSync, renameSync, statfsSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const minimumBytes = 20 * 1024 ** 3;
// The measured isolated Node 22 jobs used up to about 975,000 inodes.
const minimumInodes = 1_200_000;
const sharedMemory = "/dev/shm";
const interruptGraceMs = 2_000;
const groupGraceMs = 3_000;
const forcedExitMs = 1_500;
const measureUsage = promisify(execFile);

/** Read the space available to the job user and the available inode count. */
function available(path: string) {
  const { bsize, bavail, ffree } = statfsSync(path);
  return { bytes: bsize * bavail, inodes: ffree };
}

/** Print a fixed number of measurements and allow cleanup even if a probe fails. */
async function report(phase: string, volumes: Map<string, string>, owned: Map<string, string>, signal: AbortSignal) {
  console.log(`gate storage ${phase}`);
  const capacity = new Map<string, ReturnType<typeof available>>();
  for (const [label, path] of volumes) {
    try {
      const space = available(path);
      capacity.set(label, space);
      const { bytes, inodes } = space;
      console.log(`  ${label} free: ${bytes} bytes, ${inodes} inodes`);
    } catch { console.warn(`  ${label} free: unavailable`); }
  }
  for (const [label, path] of owned) {
    if (signal.aborted) break;
    const counts = [];
    for (const flag of ["--block-size=1", "--inodes"]) {
      try {
        const { stdout } = await measureUsage("du", ["-sx", flag, "--", path], { signal, timeout: 30_000 });
        counts.push(/^\d+/u.exec(stdout)?.[0] ?? "unavailable");
      } catch {
        counts.push("unavailable");
      }
    }
    console.log(`  ${label} allocated: ${counts[0]} bytes, ${counts[1]} inodes`);
  }
  return capacity;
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
  let interrupted: NodeJS.Signals | undefined;
  let groupId: number | undefined;
  let escalation: NodeJS.Timeout | undefined;
  let forcedAt: number | undefined;
  let termSent = false;
  const diagnostics = new AbortController();

  /** Keep ownership of the process group until the kernel reports it gone. */
  const signalGroup = (signal: NodeJS.Signals | 0): boolean => {
    if (groupId === undefined) return false;
    try { return process.kill(-groupId, signal); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      groupId = undefined;
      return false;
    }
  };
  /** Signal the group while keeping cleanup alive if the signal cannot be sent. */
  const forward = (signal: NodeJS.Signals): boolean => {
    if (signal === "SIGTERM") termSent = true;
    try { return signalGroup(signal); }
    catch (error) {
      console.error(`release gate could not forward ${signal}: ${(error as Error).message}`);
      return false;
    }
  };
  /** Give workers a TERM grace period before forcibly stopping the group. */
  const scheduleKill = (): void => {
    escalation = setTimeout(() => {
      forcedAt = performance.now();
      forward("SIGKILL");
    }, groupGraceMs);
  };
  /** Complete the cancellation sequence within the runner's outer grace period. */
  const stopGroup = (signal: NodeJS.Signals): void => {
    if (forward(signal) && escalation === undefined) {
      if (signal === "SIGINT") {
        escalation = setTimeout(() => {
          if (!termSent) forward("SIGTERM");
          scheduleKill();
        }, interruptGraceMs);
      } else {
        scheduleKill();
      }
    }
  };
  /** Wait for all group members, including workers that outlive the immediate child. */
  const drainGroup = async (): Promise<void> => {
    const naturalExit = performance.now() + groupGraceMs;
    while (signalGroup(0)) {
      const now = performance.now();
      if (forcedAt !== undefined && now >= forcedAt + forcedExitMs) {
        throw new Error("command group still present after SIGKILL");
      }
      if (escalation === undefined && now >= naturalExit) {
        console.error("release gate command left workers running");
        status ||= 1;
        stopGroup("SIGTERM");
        if (groupId !== undefined && escalation === undefined) throw new Error("command group could not be stopped");
      }
      await delay(50);
    }
  };
  /** Latch the first cancellation while forwarding later signals in the runner's escalation. */
  const cancel = (signal: NodeJS.Signals): void => {
    interrupted ??= signal;
    diagnostics.abort();
    stopGroup(signal);
  };
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    const capacity = await report("preflight", volumes, owned, diagnostics.signal);
    for (const label of volumes.keys()) {
      const space = capacity.get(label);
      if (!space) throw new Error(`${label} free space could not be measured`);
      const { bytes, inodes } = space;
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
    await report("before-gate", volumes, owned, diagnostics.signal);
    await delay(0);
    if (interrupted) return 128 + osConstants.signals[interrupted];
    const child = spawn(command, commandArgs, { env, stdio: "inherit", detached: true });
    groupId = child.pid;
    try {
      status = await new Promise<number>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, signal) => {
          resolve(signal ? 128 + osConstants.signals[signal] : (code ?? 1));
        });
      });
    } finally {
      await drainGroup();
    }
    if (interrupted) status = 128 + osConstants.signals[interrupted];
    const measured = new Map(owned);
    const coverage = coverageDirectory(mode);
    if (coverage) {
      const rawCoverage = join(coverage, "tmp");
      if (lstatSync(rawCoverage, { throwIfNoEntry: false })?.isDirectory()) measured.set("raw V8 coverage", rawCoverage);
    }
    await report("before-cleanup", volumes, measured, diagnostics.signal);
    try {
      const receipts = readdirSync(scratch).filter(name => name.startsWith("pm-vcs-namespace-")).length;
      console.log(`  test scratch namespace roots: ${receipts}`);
    } catch { console.warn("  test scratch namespace roots: unavailable"); }
    retainReports(mode, status, runner, coverage);
  } catch (error) {
    console.error(`release gate storage: ${(error as Error).message}`);
    status ||= 1;
  } finally {
    clearTimeout(escalation);
    if (groupId === undefined) {
      for (const [label, path] of owned) {
        try { await rm(path, { recursive: true, force: true, maxRetries: 3 }); }
        catch (error) {
          console.error(`release gate cleanup failed for ${label}: ${(error as NodeJS.ErrnoException).code}`);
          status ||= 1;
        }
      }
    } else {
      console.error("release gate retained owned paths because the command group is still present");
      status ||= 1;
    }
    await report(groupId === undefined ? "after-cleanup" : "cleanup-deferred", volumes, new Map(), diagnostics.signal);
    // A signal sent during a synchronous probe or removal is delivered on the event loop.
    await delay(0);
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
  return interrupted ? 128 + osConstants.signals[interrupted] : status;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(`release gate storage: ${(error as Error).message}`);
  process.exitCode = 1;
}
