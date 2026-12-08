// One real child process for the instance-concurrency test.
//
// The test that spawns this file needs two working trees committing
// simultaneously against one shared object store; a mock could only assert
// against its own assumptions about interleaving. This worker opens its own
// linked instance, waits on a start barrier so both workers genuinely overlap
// in time, then commits a fixed number of revisions on its own branch — first
// one commit whose content is byte-identical across workers, so both race to
// write the same object, then per-worker revisions.

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { setTimeout as delay } from "node:timers/promises";
import { ObjectStoreError } from "../../engine/objects.ts";
import { Repository } from "../../engine/repo.ts";

const [root, goFile, label, countText] = process.argv.slice(2);
if (root === undefined || goFile === undefined || label === undefined || countText === undefined) {
  console.error("usage: instance-worker.ts <instance-root> <go-file> <label> <count>");
  process.exit(2);
}
const count = Number(countText);

// Start barrier: poll until the parent signals, bounded so a lost signal fails
// the worker loudly instead of hanging the test run.
const deadline = Date.now() + 10_000;
while (!existsSync(goFile)) {
  if (Date.now() > deadline) {
    console.error(`instance-worker ${label}: start barrier timed out`);
    process.exit(3);
  }
  await delay(10);
}

const repository = Repository.open(root);
const author = { name: `Worker ${label}`, email: "worker@local", timestamp: 1_000, timezoneOffsetMinutes: 0 };
// Identical bytes from every worker: both compute one object id and both race
// to write it into the shared store, which must end with one intact object.
writeFileSync(join(root, "shared.txt"), "identical bytes from every worker\n");
const acquire = repository.objects.withWriteLock.bind(repository.objects);
let requested = false;
let entered = false;
// Observe the repository method's own lease without taking one for it.
repository.objects.withWriteLock = function observeLease<T>(action: () => T): T {
  requested = true;
  return acquire(() => { entered = true; return action(); });
};

/** Retry only a refused acquisition, not an operation that entered the writer lease. */
async function publish(stage: string, operation: () => void): Promise<void> {
  const maxAttempts = 3;
  for (let attempt = 1; ; attempt++) {
    requested = false;
    entered = false;
    try {
      operation();
      if (!entered) throw new Error("The repository method did not enter its writer lease.");
      break;
    } catch (error) {
      if (!requested || entered || !(error instanceof ObjectStoreError) || error.code !== "store_locked" || attempt >= maxAttempts) {
        throw new Error(`instance-worker ${label}: ${stage}`, { cause: error });
      }
      await delay(attempt * 25);
    }
  }
  // Give the peer a chance to acquire the store between this worker's operations.
  await delay(25);
}

await publish("stage shared content", () => { repository.stage(["shared.txt"]); });
await publish("commit shared content", () => { repository.commit({ message: `shared ${label}\n`, author }, new Date(1_000)); });
for (let index = 0; index < count; index += 1) {
  writeFileSync(join(root, `${label}.txt`), `${label} revision ${index}\n`);
  await publish(`stage revision ${index}`, () => { repository.stage([`${label}.txt`]); });
  await publish(`commit revision ${index}`, () => { repository.commit({ message: `${label} ${index}\n`, author }, new Date(2_000 + index)); });
}
