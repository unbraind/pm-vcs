/** Interrupt the real working-tree writer at its durable registry and payload boundaries. */
import assert from "node:assert/strict";
import fs from "node:fs";
import { basename, dirname, join } from "node:path";
import { durability } from "../../engine/durability.ts";
import { nativeOutputs, outputBirth } from "../../engine/native-outputs.ts";
import { Repository } from "../../engine/repo.ts";

const [root, revision, cut, failure] = process.argv.slice(2);
const repo = Repository.open(root);
const paths: string[] = JSON.parse(process.argv[6]);
const writes = paths.slice(0, -1);
const recordPath = join(repo.controlDirectory, "outputs.json");
const phases: string[] = [];
const synced = new Set<string>();
const flushed = new Set<string>();
const identity = (stat: fs.BigIntStats): string => `${stat.dev}:${stat.ino}`;
const key = (path: string): string => identity(fs.statSync(path, { bigint: true }));
/** Stop once at the requested boundary. A completed probe emits the actual order. */
function boundary(name: string): void {
  phases.push(name);
  if (name !== cut) return;
  if (failure === "kill") {
    fs.writeSync(1, JSON.stringify(phases));
    process.kill(process.pid, "SIGKILL");
  }
  throw new Error("injected group interruption");
}
let registryIdentity: string | undefined;
let updates = 0;
const sync = fs.fsyncSync;
fs.fsyncSync = fd => {
  sync(fd);
  const stat = fs.fstatSync(fd, { bigint: true });
  (stat.isDirectory() ? synced : flushed).add(identity(stat));
  if (identity(stat) === registryIdentity) boundary("progress-" + ++updates);
};
const writeByte = fs.writeSync;
fs.writeSync = ((...args: Parameters<typeof writeByte>) => {
  const count = writeByte(...args);
  if (registryIdentity !== undefined && count === 1 && identity(fs.fstatSync(args[0], { bigint: true })) === registryIdentity) {
    boundary("written-" + (updates + 1));
  }
  return count;
}) as typeof writeByte;
const open = fs.openSync;
fs.openSync = (...args) => {
  const fd = open(...args);
  if (typeof args[1] === "number" && (args[1] & fs.constants.O_EXCL) !== 0 && writes.some(path => basename(String(args[0])) === basename(path))) {
    synced.delete(key(dirname(String(args[0]))));
  }
  return fd;
};
const chmod = fs.fchmodSync;
fs.fchmodSync = (fd, mode) => {
  chmod(fd, mode);
  flushed.delete(identity(fs.fstatSync(fd, { bigint: true })));
};
let publications = 0;
const rename = durability.rename;
durability.rename = (...args) => {
  if (args[1] !== recordPath) return rename(...args);
  const phase = ++publications === 1 ? "identities" : "completion";
  for (const path of writes) {
    const absolute = join(root, path);
    if (phase === "identities") {
      assert.equal(fs.statSync(absolute).size, 0);
      if (process.platform !== "win32") assert.ok(synced.has(key(dirname(absolute))), "new name synced before identity publication");
    } else assert.ok(flushed.has(key(absolute)), "data and execute mode flushed before completion");
  }
  boundary("before-" + phase);
  // The replaced registry gives its inode number back, and a later file can get it. All progress is written by now.
  if (phase === "completion") registryIdentity = undefined;
  const result = rename(...args);
  const outputs = nativeOutputs(repo.controlDirectory);
  assert.deepEqual(outputs.map(row => row.path), writes);
  for (const row of outputs) {
    assert.equal(row.complete, phase === "completion");
    assert.equal(row.birth, outputBirth(fs.statSync(join(root, row.path), { bigint: true })));
  }
  if (phase === "identities") registryIdentity = key(recordPath);
  boundary("after-" + phase);
  return result;
};
const write = fs.writeFileSync;
fs.writeFileSync = (...args) => {
  const [fd, data] = args;
  if (typeof fd === "number" && Buffer.isBuffer(data) && data.toString().startsWith("revision payload ")) {
    assert.equal(publications, 1, "all identities precede the first payload byte");
    if (data.toString().endsWith(writes[1])) {
      fs.writeSync(fd, data.subarray(0, 3));
      boundary("partial-payload");
      return write(fd, data.subarray(3));
    }
  }
  return write(...args);
};
if (failure === "throw") assert.throws(() => repo.restore(paths, revision), /injected group interruption/);
else repo.restore(paths, revision);
console.log(JSON.stringify(phases));
