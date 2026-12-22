import "./helpers/isolate-session.ts";
/** Contracts owned by callers while the released workflow owns release execution. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { isScalar, parseDocument } from 'yaml';

/** Inputs and permissions the package deliberately passes to the shared transaction. */
interface ReleaseCaller {
  on: { schedule: { cron: string }[]; workflow_dispatch: { inputs: Record<string, { type: string; required?: boolean; default?: boolean }> } };
  permissions: Record<string, string>;
  jobs: { release: { uses: string; permissions: Record<string, string>; with: Record<string, string | boolean> } };
}

const text = readFileSync(resolve('.github/workflows/release.yml'), 'utf8');
const document = parseDocument(text, { uniqueKeys: true });
const caller = document.toJS() as ReleaseCaller;

test('release YAML is valid and delegates to exactly one canonical SHA-pinned job', () => {
  assert.deepEqual(document.errors, []);
  assert.deepEqual(Object.keys(caller.jobs), ['release']);
  assert.match(caller.jobs.release.uses, /^unbraind\/pm-ops\/\.github\/workflows\/daily-release\.yml@[a-f0-9]{40}$/u);
  assert.doesNotMatch(caller.jobs.release.uses, /@0{40}$/u);
  assert.deepEqual(Object.keys(caller.jobs.release).sort(), ['permissions', 'uses', 'with']);
});

test('Dependabot can replace the workflow SHA and canonical tag comment together', () => {
  const pin = document.getIn(['jobs', 'release', 'uses'], true);
  assert.ok(isScalar(pin));
  assert.match(pin.comment ?? '', /^\s*v\d{4}\.\d{2}\.\d{2}(?:-\d+)?\s*$/u);
  const dependabot = parseDocument(readFileSync('.github/dependabot.yml', 'utf8'), { uniqueKeys: true });
  assert.deepEqual(dependabot.errors, []);
  const config = dependabot.toJS() as { updates: { 'package-ecosystem': string; directory: string }[] };
  assert.ok(config.updates.some(update => update['package-ecosystem'] === 'github-actions' && update.directory === '/'));
});

test('caller grants the shared transaction permissions without workflow-level privileges or secrets', () => {
  assert.deepEqual(caller.permissions, {});
  assert.deepEqual(caller.jobs.release.permissions, { contents: 'write', 'pull-requests': 'write', actions: 'write', checks: 'read', 'id-token': 'write', issues: 'write' });
  assert.doesNotMatch(text, /secrets:|NPM_TOKEN|NODE_AUTH_TOKEN/u);
});

test('daily preparation and hourly reconciliation retain the canonical schedule', () => {
  assert.deepEqual(caller.on.schedule ?? [], [{"cron":"23 3 * * *"},{"cron":"41 * * * *"}]);
});

test('manual retirement is an opt-in boolean forwarded to reconciliation only', () => {
  assert.deepEqual(caller.on.workflow_dispatch.inputs['retire-unpublished'], { description: 'Retire only owned untouched unpublished intent', type: 'boolean', default: false });
  assert.equal(caller.jobs.release.with['reconcile-only'], "${{ (github.event_name == 'schedule' && github.event.schedule == '41 * * * *') || inputs.retire-unpublished == true }}");
  assert.equal(caller.jobs.release.with['retire-unpublished'], "${{ github.event_name == 'workflow_dispatch' && inputs.retire-unpublished == true }}");
});

/**
 * The effective argv of a changelog script. `npm run <script> -- <args>` inherits the called
 * script's arguments, which is the form pm-ops writes into the release commit: it drops a
 * flag the callee already supplies, so a literal-only check fails inside release preparation.
 */
function changelogArguments(scripts: Record<string, string>, name: string, seen: string[] = []): string[] {
  assert.ok(Object.hasOwn(scripts, name), name);
  assert.ok(!seen.includes(name), `changelog script cycle: ${[...seen, name].join(' -> ')}`);
  const words = scripts[name]!.trim().split(/\s+/u);
  if (words[0] !== 'npm' || words[1] !== 'run') return words;
  const callee = words[2]!;
  const rest = words.slice(3);
  assert.ok(rest.length === 0 || rest[0] === '--', `${name} forwards arguments through npm's -- separator`);
  return [...changelogArguments(scripts, callee, [...seen, name]), ...rest.slice(1)];
}

test('generation, checking and notes explicitly allow empty release sections before shared persistence ships', () => {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };
  for (const name of ['changelog:full', 'changelog:check', 'release:notes']) assert.ok(Object.hasOwn(manifest.scripts, name));
  for (const name of ['changelog', 'changelog:full', 'changelog:check', 'release:notes'].filter(name => Object.hasOwn(manifest.scripts, name))) {
    assert.ok(changelogArguments(manifest.scripts, name).includes('--include-empty'), name);
  }
});

test('the changelog check is already in the form release preparation writes', () => {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };
  // pm-ops removes a local --include-empty that changelog:full already supplies, so keeping
  // the flag only in changelog:full makes the release commit leave this script unchanged.
  assert.equal(manifest.scripts['changelog:check'], 'npm run changelog:full -- --check');
  assert.deepEqual(changelogArguments({ a: 'node gen.ts --include-empty', b: 'npm run a -- --check' }, 'b'), ['node', 'gen.ts', '--include-empty', '--check']);
  assert.throws(() => changelogArguments({ a: 'npm run b', b: 'npm run a' }, 'a'), /cycle/u);
});


test('package changelog entry points retain dependency updates', () => {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };
  for (const name of ['changelog:full', 'release:notes']) {
    assert.ok(manifest.scripts[name]?.split(/\s+/u).includes('--dependency-updates'), name);
  }
  assert.match(manifest.scripts['changelog:check'] ?? '', /^npm run changelog:full(?:\s|$)/u);
});

test('tag continuation accepts an optional protected merge SHA without a default', () => {
  assert.deepEqual(caller.on.workflow_dispatch.inputs['publication-commit'], {
    description: 'Protected merge SHA supplied by automated tag continuation',
    type: 'string',
    required: false,
  });
});

test('package-owned approval and preparation inputs are preserved', () => {
  assert.deepEqual(caller.jobs.release.with, {
  "reconcile-only": "${{ (github.event_name == 'schedule' && github.event.schedule == '41 * * * *') || inputs.retire-unpublished == true }}",
  "retire-unpublished": "${{ github.event_name == 'workflow_dispatch' && inputs.retire-unpublished == true }}",
  "release-enabled": "${{ github.repository == 'unbraind/pm-vcs' && vars.PM_RELEASE_APPROVED == 'true' && (github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/v')) }}",
  "changelog-script": "release:changelog",
  "release-files": "selfhost.bundle"
});
});
