/** Keep ordinary file parallelism separate from matrices that already own the runner's cores. */
import "./isolate-session.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, relative, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { run } from "node:test";
import { spec, type TestEvent } from "node:test/reporters";
import { discoverShardTestFiles } from "./ci-shards.ts";

const root = process.cwd();
const files = discoverShardTestFiles(root).map(path => path.replaceAll(sep, "/"));
const serialNames = new Set(["test/erasure-crash-matrix.test.ts", "test/erasure-storage.test.ts", "test/exact-gates.test.ts"]);
const serial = files.filter(name => serialNames.has(name));
const ordinary = files.filter(name => !serialNames.has(name));
assert.ok(files.length > 0, "the release suite must discover tests");
assert.deepEqual([...ordinary, ...serial].sort(), files, "every test file must run exactly once");

const ledger = join(root, "test", "release-durations.json");
let previous: string | undefined;
/** Missing or malformed durations leave files unmeasured, so they start early. */
function readDurations(): Record<string, number> {
  try {
    previous = readFileSync(ledger, "utf8");
    const data: unknown = JSON.parse(previous);
    if (data === null || typeof data !== "object" || Array.isArray(data)) return {};
    return Object.fromEntries(Object.entries(data).filter(([, seconds]) => typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0));
  } catch {
    return {};
  }
}

const durations = readDurations();
const measured = new Map<string, number>();
/** A successful local full-depth run refreshes scheduling estimates without recording shallow or partial results. */
function writeDurations(): void {
  if (process.env.CI !== undefined || process.env.PM_TEST_DEPTH === "quick" || measured.size !== files.length) return;
  const next = Object.fromEntries(files.map(name => {
    const seconds = measured.get(name)!;
    const known = durations[name];
    return [name, known !== undefined && Math.abs(known - seconds) <= known * 0.1 + 0.5 ? known : seconds];
  }));
  const contents = `${JSON.stringify(next, null, 2)}\n`;
  if (contents === previous) return;
  const temporary = `${ledger}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, contents, { flag: "wx" });
    renameSync(temporary, ledger);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Run ordered files in Node's own isolated workers and forward the full suite's results to its reporter. */
async function* runBatch(batch: string[], concurrency: number): AsyncGenerator<TestEvent> {
  console.log(JSON.stringify({ releaseTestFiles: batch.length, concurrency, starts: batch.slice(0, concurrency) }));
  const stream = run({ files: batch, concurrency, execArgv: ["--expose-gc", "--no-concurrent-array-buffer-sweeping"], isolation: "process" });
  for await (const event of stream as AsyncIterable<TestEvent>) {
    if (event.type === "test:summary") {
      const { duration_ms, file, success } = event.data;
      if (file === undefined) {
        if (!success) process.exitCode = 1;
      } else if (success) {
        const name = relative(root, file).replaceAll(sep, "/");
        const seconds = Math.max(0.1, Math.round(duration_ms / 100) / 10);
        measured.set(name, seconds);
        console.log(JSON.stringify({ releaseTestFile: name, seconds }));
      }
    }
    yield event;
  }
}

/** Descending measurements keep the largest known files off the tail. New files get an early slot. */
function longestFirst(left: string, right: string): number {
  return (durations[right] ?? Infinity) - (durations[left] ?? Infinity) || left.localeCompare(right);
}

for (const [batch, concurrency] of [[ordinary, Math.min(4, availableParallelism())], [serial, 1]] as const) {
  if (batch.length > 0) await pipeline(Readable.from(runBatch(batch.sort(longestFirst), concurrency)).compose(spec), process.stdout, { end: false });
}
if (process.exitCode !== 1) writeDurations();
