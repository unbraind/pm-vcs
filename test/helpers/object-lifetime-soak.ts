/** Run the production streaming decoder repeatedly without an event-loop turn, under the caller's descriptor limit. */
import assert from "node:assert/strict";
import { readdirSync, readlinkSync, realpathSync } from "node:fs";
import { ObjectStore } from "../../engine/objects.ts";
import { objectFiles } from "../../engine/object-files.ts";
import { exercise, type ExitMode } from "./object-lifetime.ts";
const [root, id, mode] = process.argv.slice(2);
const store = new ObjectStore(root);
// Warm module/runtime bookkeeping before counting OS descriptors, without weakening per-operation equality.
assert.deepEqual(Buffer.concat([...store.readChunks(id,"blob")]),Buffer.from("line-a\nline-b\n"));
const place = realpathSync(root);
/** What the open descriptors point to; one that closes meanwhile is the one that lists them. */
const targets = () => readdirSync("/proc/self/fd").map((fd) => { try { return readlinkSync(`/proc/self/fd/${fd}`); } catch { return "closed"; } });
const ofStore = () => targets().filter((target) => target.startsWith(`${place}/`));
assert.deepEqual(ofStore(),[]);
let expected = readdirSync("/proc/self/fd").length, reads = 0;
/** Node can open or close a descriptor of its own at any time. That is rare, but a reader that leaks does it with every read. */
const runtime: string[] = [];
for (let i = 0; i < 10_000; i++) {
  const result = exercise(() => store.readChunks(id,"blob"),mode as ExitMode); reads++;
  if (mode === "error" || mode === "abort") assert.ok(result.injected > 0, "The requested fault must actually run");
  const open = readdirSync("/proc/self/fd").length;
  if (open !== expected) {
    assert.deepEqual(ofStore(),[],`descriptor leak after operation ${i}`);
    runtime.push(`${expected} to ${open} after operation ${i}: ${targets().join(" ")}`); expected = open;
    assert.ok(runtime.length <= 4,`descriptors outside of the store change too often:\n${runtime.join("\n")}`);
  }
  assert.equal(objectFiles.active.size,0,`owned handle leak after operation ${i}`);
}
assert.deepEqual(ofStore(),[]);
console.log(JSON.stringify({ reads, mode, runtime }));
