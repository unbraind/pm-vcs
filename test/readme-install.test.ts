import "./helpers/isolate-session.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("README quick start uses an unpinned registry install", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const quickStart = readme.split("```bash\n")[1]?.split("```")[0] ?? "";
  const installs = quickStart.split("\n").map(line => line.trim()).filter(line => /^pm (?:package )?install /.test(line));
  assert.deepEqual(installs, ["pm package install npm:pm-vcs --project"]);
});
