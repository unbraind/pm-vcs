import "./helpers/isolate-session.ts";
/**
 * Verify this repository's launcher over `pm-ops/release-changelog-date`
 * without duplicating the pm-ops suite.
 *
 * The shared verifier's own repository satisfies its rules, so re-testing the
 * rules here would only prove that today's tree is fine. What these cases
 * prove is that the launcher IS the shared verifier (identity, not a copy),
 * that it passes on this checkout, and that it accepts the pinned
 * `--date-fallback <ISO day>` hooks pm-ops' reusable `daily-release.yml`
 * commits when it re-prepares a stranded release -- in both manifest states:
 * as checked in, and after the exact rewrite release preparation performs.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { PmClient } from "@unbrained/pm-cli/sdk";
import { main as sharedMain, verify as sharedVerify } from "pm-ops/release-changelog-date";
// The tag-pinned preparation script uses this same helper, shipped in npm dist.
import { rewriteReleaseHookDates } from "../node_modules/pm-ops/dist/release-changelog-options.js";
import { main, runIfMain, verify } from "../scripts/verify-release-changelog-date.ts";
import { testEnvironment } from "./helpers/test-environment.ts";
import { makeTempDir } from "./helpers/tmp.ts";

const root = resolve(import.meta.dirname, "..");
const today = new Date().toISOString().slice(0, 10);

test("the launcher re-exports the shared verify and main", () => {
  assert.equal(verify, sharedVerify);
  assert.equal(main, sharedMain);
});

test("the launcher passes on this checkout as-is", () => {
  const { failures, notes } = verify(root, today);
  assert.deepEqual(failures, [], failures.join("\n"));
  assertSameDayProbe(notes);
  const output = execFileSync(process.execPath, ["scripts/verify-release-changelog-date.ts"], { cwd: root, encoding: "utf8", env: testEnvironment() });
  assert.match(output, /^ok - the flag changes the heading:/m);
  assert.equal(runIfMain([process.execPath, join(root, "scripts/verify-release-changelog-date.ts")],
    new URL("../scripts/verify-release-changelog-date.ts", import.meta.url).href, root, today), true);
});

const fixtureDay = "2026-01-03";
const dateFromVersion = /(?<!\S)--date-from-version(?!\S)/gu;
const pinnedDay = /(?<!\S)--date-fallback(?:[ \t]+|=)\d{4}-\d{2}-\d{2}(?!\S)/u;

/**
 * Select generator hooks and pin only those still deriving their date from the version.
 *
 * @param scripts - The package scripts to select from.
 * @param day - The pinned ISO day a still version-derived hook is rewritten to.
 * @returns The selected hooks, each carrying a pinned or preserved date policy.
 */
function pinChangelogHooks(scripts: Readonly<Record<string, string>>, day: string): Record<string, string> {
  const pinned = Object.fromEntries(Object.entries(scripts)
    .filter(([, script]) => script.split(/[|;&]/).some((segment) =>
      /(?<![\w-])pm-changelog\s/u.test(segment) &&
      (segment.search(dateFromVersion) !== -1 || pinnedDay.test(segment))))
    .map(([name, script]) => {
      const rewritten = script.replace(dateFromVersion, "--date-fallback " + day);
      assert.match(rewritten, pinnedDay, name + " must pin an ISO day");
      assert.equal(rewritten.search(dateFromVersion), -1, name + " must not retain a version-derived date");
      return [name, rewritten];
    }));
  assert.ok(Object.keys(pinned).length > 0, "at least one changelog hook must be selected");
  return pinned;
}

type HookManifest = { version: string; scripts: Record<string, string> };
const releaseHooks = ["changelog:full", "changelog:check", "release:notes"];
const releaseDay = "2026-01-04";

/** Replay the date rewrite used by pm-ops' prepare-release-changelog.ts on this npm manifest. */
function prepareManifest(manifest: HookManifest): HookManifest {
  const allScripts = new Map(Object.entries(manifest.scripts));
  const dated = rewriteReleaseHookDates(allScripts, releaseHooks, releaseDay, true, manifest.version);
  return { ...manifest, scripts: Object.fromEntries([...allScripts, ...dated]) };
}

/** Require evidence that the actual generator completed both untagged behavioral probes. */
function assertSameDayProbe(notes: readonly string[]): void {
  const versions = notes.map((note) => /^ok - probing untagged releases (\d+\.\d+\.\d+) and (\S+)$/u.exec(note)).find(Boolean);
  assert.ok(versions, notes.join("\n"));
  const [, base, followUp] = versions;
  assert.equal(followUp, `${base}-2`);
  const day = base.split(".").map((part) => part.padStart(2, "0")).join("-");
  for (const version of [base, followUp]) {
    assert.ok(notes.includes(`ok - with the flag the heading is version-derived: ## ${version} - ${day}`), notes.join("\n"));
  }
  assert.equal(notes.filter((note) => note.startsWith("ok - the flag changes the heading:")).length, 2);
}

test("hook selection preserves already-pinned release hooks", () => {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as HookManifest;
  const { scripts } = manifest;
  const { scripts: prepared } = prepareManifest(manifest);
  const releasePin = `--date-fallback ${releaseDay}`;
  const releasePinned = Object.fromEntries(Object.entries(prepared).filter(([name, script]) =>
    releaseHooks.includes(name) && script.includes(releasePin)));
  assert.ok(Object.keys(releasePinned).length > 0, "the release preparation replay must pin at least one hook");

  const checkedIn = pinChangelogHooks(scripts, fixtureDay);
  assert.deepEqual(pinChangelogHooks(prepared, fixtureDay), { ...checkedIn, ...releasePinned },
    "prepared hooks must stay selected and keep the release day");
});

test("the launcher verifies direct-pin controls and the prepared manifest with forwarding hooks", async (t) => {
  const fixture = makeTempDir();
  t.after(() => fixture.cleanup());
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as HookManifest;
  const pinned = pinChangelogHooks(manifest.scripts, fixtureDay);
  writeFileSync(join(fixture.root, "package.json"), JSON.stringify({ version: "2026.1.2", scripts: pinned }, null, 2));
  symlinkSync(join(root, "node_modules"), join(fixture.root, "node_modules"), "junction");

  // The session import also isolates descendants launched inside the shared verifier.
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: fixture.root, env: testEnvironment() });
  const pm = new PmClient({ cwd: fixture.root, pmRoot: join(fixture.root, ".agents/pm"), noExtensions: true, author: "fixture" });
  await pm.init("Pinned changelog", { defaults: true, author: "fixture" });
  // The verifier's own generator probe requires a nonempty pending release.
  const item = (await pm.create({ type: "Chore", title: "Delivered fixture change", author: "fixture" })).item;
  await pm.update(item.id, { status: "closed", closeReason: "Fixture change delivered", author: "fixture" });
  execFileSync("git", ["add", "package.json"], { cwd: fixture.root, env: testEnvironment() });
  const { failures, notes } = verify(fixture.root, today);
  assert.deepEqual(failures, [], failures.join("\n"));
  // The audit reports a count, not names. This fixture has one invocation per hook.
  const expectedAudit = `ok - package.json: ${Object.keys(pinned).length} generator invocation(s),`;
  assert.ok(notes.some((note) => note.startsWith(expectedAudit)), notes.join("\n"));
  assertSameDayProbe(notes);

  const prepared = prepareManifest(manifest);
  for (const name of ["changelog:check", "release:changelog"]) {
    assert.equal(prepared.scripts[name], manifest.scripts[name]);
    assert.match(prepared.scripts[name], /^npm run changelog:full\b/u);
  }
  for (const name of ["changelog:full", "release:notes"]) {
    assert.ok(prepared.scripts[name].includes(`--date-fallback ${releaseDay}`), name);
    assert.equal(prepared.scripts[name].search(dateFromVersion), -1, name);
  }
  writeFileSync(join(fixture.root, "package.json"), JSON.stringify(prepared, null, 2));
  const preparedResult = verify(fixture.root, today);
  assert.deepEqual(preparedResult.failures, [], preparedResult.failures.join("\n"));
  assertSameDayProbe(preparedResult.notes);
  const preparedAudit = preparedResult.notes.find((note) => note.startsWith("ok - package.json:"));
  assert.ok(preparedAudit, preparedResult.notes.join("\n"));
  assert.ok(Number(/: (\d+) generator invocation/u.exec(preparedAudit)?.[1]) > Object.keys(pinned).length, preparedAudit);
  t.diagnostic(preparedAudit);
  t.diagnostic(preparedResult.notes.find((note) => note.includes("heading is version-derived") && note.includes("-2 -"))!);
});
