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
  const { failures } = verify(root, today);
  assert.deepEqual(failures, [], failures.join("\n"));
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

test("hook selection preserves already-pinned release hooks", () => {
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
  // Daily Release selects these default hooks, then replaces each date policy
  // with a literal fallback day. In this repository the operands are in the
  // hook text itself, so the same replacement can be replayed in memory.
  // https://github.com/unbraind/pm-ops/blob/v2026.12.10/.github/workflows/daily-release.yml#L61-L75
  // https://github.com/unbraind/pm-ops/blob/v2026.12.10/.github/workflows/daily-release.yml#L781-L795
  // https://github.com/unbraind/pm-ops/blob/v2026.12.10/scripts/prepare-release-changelog.ts#L17-L32
  // https://github.com/unbraind/pm-ops/blob/v2026.12.10/release-changelog-options.ts#L1990-L1992
  const releaseHooks = new Set(["changelog:full", "changelog:check", "release:notes"]);
  const releasePin = "--date-fallback 2026-01-04";
  const dateOption = /(?<!\S)--date-(?:from-version|fallback(?:[ \t]+|=)\d{4}-\d{2}-\d{2})(?!\S)/gu;
  const prepared = Object.fromEntries(Object.entries(scripts).map(([name, script]) =>
    [name, releaseHooks.has(name) ? script.replace(dateOption, releasePin) : script]));
  const releasePinned = Object.fromEntries(Object.entries(prepared).filter(([name, script]) =>
    releaseHooks.has(name) && script.includes(releasePin)));
  assert.ok(Object.keys(releasePinned).length > 0, "the release preparation replay must pin at least one hook");

  const checkedIn = pinChangelogHooks(scripts, fixtureDay);
  assert.deepEqual(pinChangelogHooks(prepared, fixtureDay), { ...checkedIn, ...releasePinned },
    "prepared hooks must stay selected and keep the release day");
});

test("the launcher accepts changelog hooks pinned by release preparation", async (t) => {
  const fixture = makeTempDir();
  t.after(() => fixture.cleanup());
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
  const pinned = pinChangelogHooks(scripts, fixtureDay);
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
});
