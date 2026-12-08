/** Give disk-bound race files a watchdog that runs even while their event loop is blocked. */
import { after } from "node:test";
import { Worker } from "node:worker_threads";
import { testTime } from "../support/depth.ts";

const watchdog = `
  const { workerData } = require("node:worker_threads");
  const { writeSync } = require("node:fs");
  setTimeout(() => {
    writeSync(2, workerData.stage + " exceeded its " + workerData.timeout + "ms suite deadline.\\n");
    process.kill(process.pid, "SIGKILL");
  }, Math.max(0, workerData.expires - Date.now()));
`;

/** Name the stuck file before stopping it, and always join the watchdog on normal or failed teardown. */
export function boundRaceSuite(stage: string, milliseconds = 780_000): void {
  const timeout = testTime(milliseconds);
  const worker = new Worker(watchdog, { eval: true, execArgv: [], workerData: { stage, timeout, expires: Date.now() + timeout } });
  let failure: unknown;
  worker.once("error", error => { failure = error; });
  after(async () => {
    await worker.terminate();
    if (failure !== undefined) throw failure;
  });
}
