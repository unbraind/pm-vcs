import "./helpers/isolate-session.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import fs, { appendFileSync, mkdirSync, renameSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { devNull } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PmClient } from "@unbrained/pm-cli/sdk";
import { Repository } from "../engine/repo.ts";
import { CliInputTypeRefusal, readCliInput } from "../cli-input-file.ts";
import { bisectTestSourceRef } from "../bisect-commands.ts";
import { installPackedExtension, pmExecutable } from "../scripts/pm-environment.ts";
import { discardChildCoverage } from "./helpers/sandbox.ts";
import { testEnvironment } from "./helpers/test-environment.ts";
import { makeTempDir } from "./helpers/tmp.ts";

test("installed CLI handles regular, nonregular and oversized input in JSON and TOON", async (t) => {
  const fixture = makeTempDir();
  t.after(() => fixture.cleanup());
  const { root } = fixture;
  await new PmClient({ cwd: root, pmRoot: join(root, ".agents/pm"), noExtensions: true }).init("file-inputs", { defaults: true });
  Repository.init(root);
  installPackedExtension(root);
  const policy = join(root, "checkpoint.json");
  const source = join(root, "layer.txt");
  const regularInput = process.platform === "win32" ? "checkpoint.json" : "checkpoint-link.json";
  writeFileSync(policy, "[]" + " ".repeat(262142));
  writeFileSync(source, "ordinary input\n");
  if (process.platform !== "win32") symlinkSync(policy, join(root, regularInput));
  const env = testEnvironment({ ...discardChildCoverage(), PM_AUTHOR: "fixture" });
  /** Invoke the actual installed renderer and assert that input never strands the child. */
  function run(args: string[], json: boolean, refusal?: RegExp): void {
    const child = spawnSync(process.execPath, [pmExecutable, "vcs", ...args, ...(json ? ["--json"] : [])],
      { cwd: root, env, encoding: "utf8", timeout: 120_000 });
    assert.ifError(child.error);
    const output = child.stdout + child.stderr;
    if (refusal !== undefined) {
      assert.equal(child.status, 1, output);
      assert.match(output, refusal);
      assert.ok(!output.includes(root), "refusals must not disclose input paths");
    } else {
      assert.equal(child.status, 0, output);
      if (json) assert.equal((JSON.parse(child.stdout) as { ok: boolean }).ok, true);
      else assert.match(child.stdout, /ok: true/u);
    }
  }
  for (const json of [true, false]) {
    const name = json ? "json-layer" : "toon-layer";
    const key = `${name}.pem`;
    const { publicKey } = generateKeyPairSync("ed25519");
    writeFileSync(join(root, key), publicKey.export({ type: "spki", format: "pem" }));
    const directoryError = /EISDIR[\s\S]*regular file/u;
    const specialFileError = /invalid_input_file[\s\S]*regular file/u;
    run(["layer", name, `${name}.txt`, source], json);
    run(["trust-key", "fixture@example.invalid", key], json);
    run(["checkpoint", "policy", "--input", regularInput], json);
    const input = json && process.platform !== "win32" ? devNull : ".";
    run(["layer", `${name}-refusal`, "destination", input], json, input === "." ? directoryError : specialFileError);
    run(["checkpoint", "policy", "--input", input], json, /readable valid checkpoint JSON/u);
    run(["bundle", "inspect", input], json, /readable input file/u);
    run(["trust-key", "fixture@example.invalid", input], json, /Cannot read the public key file/u);
    run(["authority", "--principal", "fixture", "--read-token-file", ".", "--erase-token-file", "."], json, directoryError);
    run(["link", "descriptor", "--spec", "."], json, directoryError);
    const oversized = "oversized";
    writeFileSync(join(root, oversized), "[]");
    truncateSync(join(root, oversized), 262145);
    run(["checkpoint", "policy", "--input", oversized], json, /at most 256 KiB/u);
    truncateSync(join(root, oversized), 33554433);
    run(["bundle", "inspect", oversized], json, /at most 32 MiB/u);
  }
});

test("descriptor read rejects special files and rechecks a pathname swapped at open", async (t) => {
  const fixture = makeTempDir();
  let server: ReturnType<typeof createServer> | undefined;
  try {
    assert.throws(() => readCliInput(fixture.root), { name: "ObjectStoreError", code: "EISDIR" });
    if (process.platform !== "win32") {
      const fifo = join(fixture.root, "fifo");
      const socket = join(fixture.root, "socket");
      execFileSync("mkfifo", [fifo], { env: testEnvironment() });
      server = createServer().listen(socket);
      await once(server, "listening");
      for (const path of [fifo, devNull, socket]) assert.throws(() => readCliInput(path), { code: "invalid_input_file" });

      const input = join(fixture.root, "input");
      writeFileSync(input, "regular");
      const open = fs.openSync;
      let fd = -1;
      t.mock.method(fs, "openSync", (path: fs.PathLike, flags: number) => {
        if (path !== input) return open(path, flags);
        assert.ok(flags & fs.constants.O_NONBLOCK);
        renameSync(fifo, input);
        fd = open(path, flags);
        return fd;
      });
      syncBuiltinESMExports();
      assert.throws(() => readCliInput(input), CliInputTypeRefusal);
      assert.throws(() => fs.fstatSync(fd), { code: "EBADF" });
    }
  } finally {
    t.mock.restoreAll(); syncBuiltinESMExports();
    if (server !== undefined) await new Promise<void>(resolve => { server!.close(() => resolve()); });
    fixture.cleanup();
  }
});

test("bounded descriptor reads reject growth after fstat and do not read known oversize input", async (t) => {
  const fixture = makeTempDir();
  const file = join(fixture.root, "input");
  try {
    writeFileSync(file, "abcd");
    assert.equal(readCliInput(file, 4).toString(), "abcd");
    assert.equal(readCliInput(file).toString(), "abcd");

    const fstat = fs.fstatSync;
    const read = fs.readSync;
    let fd = -1;
    let bytes = 0;
    t.mock.method(fs, "fstatSync", (descriptor: number) => {
      const result = fstat(descriptor);
      fd = descriptor;
      appendFileSync(file, "e".repeat(8192));
      return result;
    });
    t.mock.method(fs, "readSync", (descriptor: number, buffer: Buffer, offset: number, length: number, position: null) => {
      assert.equal(descriptor, fd);
      const count = read(descriptor, buffer, offset, length, position);
      bytes += count;
      return count;
    });
    syncBuiltinESMExports();
    assert.throws(() => readCliInput(file, 4), { code: "input_file_too_large" });
    assert.equal(bytes, 5, "reading stops at the single overflow byte");
    assert.throws(() => fstat(fd), { code: "EBADF" });
    assert.throws(() => readCliInput(file, 4), { code: "input_file_too_large" });
    assert.equal(bytes, 5, "descriptor already known oversized must not be read");
    assert.throws(() => fstat(fd), { code: "EBADF" });
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); fixture.cleanup(); }
});

test("bisect Git provenance ignores special pointer or HEAD files without trusting a parent", async () => {
  const fixture = makeTempDir();
  try {
    const parentGit = join(fixture.root, ".git");
    mkdirSync(parentGit); writeFileSync(join(parentGit, "HEAD"), "ref: refs/heads/parent\n");
    const git = join(fixture.root, "nested", ".git");
    const repo = Repository.init(join(fixture.root, "nested"));
    assert.equal(bisectTestSourceRef(repo), "parent");
    mkdirSync(join(git, "HEAD"), { recursive: true });
    const native = `pm-vcs:${repo.identity()}`;
    assert.equal(bisectTestSourceRef(repo), native);
    if (process.platform !== "win32") {
      const linked = Repository.init(join(fixture.root, "linked"));
      symlinkSync(devNull, join(linked.root, ".git"));
      assert.equal(bisectTestSourceRef(linked), `pm-vcs:${linked.identity()}`);
    }
  } finally { fixture.cleanup(); }
});
