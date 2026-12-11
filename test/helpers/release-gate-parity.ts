/** Compare the workflow's ordered release commands with the package manifest. */
import assert from "node:assert/strict";

export type ReleaseGateStep = {
  name: string;
  run?: string;
  if?: string;
  shell?: string;
  "continue-on-error"?: unknown;
  env?: Record<string, string>;
};

export type ReleaseGateContract = { core: string; coverage: boolean; lcov?: boolean; condition?: string };

const coverage = "npm run coverage";
const changelog = ["npm run changelog:check", "npm run verify:release-changelog-date"];
const storagePrefix = /^exec node \.github\/scripts\/run-storage-gate\.ts (--lcov )?/u;
const part = /^npm run (release:check(?::[\w:.-]+)?)$/u;

/** Flatten the fail-fast command lists used by release:check and its named parts. */
export function flattenReleaseChecks(
  commands: readonly string[], scripts: Readonly<Record<string, string>>, visiting: readonly string[] = [],
): string[] {
  return commands.flatMap(command => {
    const name = part.exec(command)?.[1];
    if (!name) return [command];
    assert.ok(Object.hasOwn(scripts, name), `missing release script ${name}`);
    assert.ok(!visiting.includes(name), `cyclic release script ${[...visiting, name].join(" -> ")}`);
    return flattenReleaseChecks(scripts[name].trim().split(/\s*&&\s*/u), scripts, [...visiting, name]);
  });
}

/** Unwrap only the existing storage launcher and read its literal npm-script calls. */
export function releaseStepCommands(step: ReleaseGateStep, scripts: Readonly<Record<string, string>>) {
  assert.ok(typeof step.run === "string", `${step.name} must be a run step`);
  const run = step.run.trim();
  const storage = storagePrefix.exec(run);
  const wrapped = storage !== null;
  const child = run.slice(storage?.[0].length ?? 0);
  const shell = /^bash --noprofile --norc -e -o pipefail -c '([\s\S]*)'$/u.exec(child);
  let body = wrapped && shell ? shell[1] : child;
  if (wrapped && body.startsWith('"$PACKAGE_MANAGER" run ')) {
    assert.equal(step.env?.PACKAGE_MANAGER, "${{ matrix.package-manager }}", "deep gate must keep its matrix package manager");
    body = body.replace(/^"\$PACKAGE_MANAGER" run /u, "npm run ");
  }
  const commands = body.trim() ? body.trim().split(/\s*&&\s*|\n/u).map(command => command.trim()) : [];
  for (const command of commands) assert.match(command, /^npm run [\w:.-]+$/u, `unsupported release command in ${step.name}`);
  return { wrapped, lcov: storage?.[1] !== undefined, commands: flattenReleaseChecks(commands, scripts) };
}

/** Require exact command parity and keep the audited generator calls outside storage wrappers. */
export function assertReleaseGateParity(
  steps: readonly ReleaseGateStep[], scripts: Readonly<Record<string, string>>, contract: ReleaseGateContract,
): void {
  const names = [contract.core, "Changelog date gates", "Publish attestation gate"];
  const selected = steps.filter(step => names.includes(step.name));
  assert.deepEqual(selected.map(step => step.name), names, "release gate step order");
  for (const step of selected) {
    assert.equal(step.if, contract.condition, `${step.name} release condition`);
    assert.ok(!Object.hasOwn(step, "continue-on-error") || step["continue-on-error"] === false,
      `${step.name} must not continue-on-error`);
  }
  assert.equal(selected[1].shell, "bash", "plain changelog gates must keep Bash failure propagation");
  const groups = selected.map(step => releaseStepCommands(step, scripts));
  for (const [index, group] of groups.entries()) {
    assert.equal(group.wrapped, index !== 1, `${names[index]} must ${index === 1 ? "be plain" : "use the storage wrapper"}`);
    assert.equal(group.lcov, index === 0 && contract.lcov === true, `${names[index]} lcov retention`);
    if (!contract.coverage) assert.ok(!group.commands.includes(coverage), "coverage must stay outside the release-gate steps");
    if (group.wrapped) for (const command of changelog) {
      assert.ok(!group.commands.includes(command), `${command} must be plain, not storage-wrapped`);
    }
  }
  for (const step of steps.filter(step => !names.includes(step.name))) {
    // These are not release steps. Reject extra calls to the named changelog
    // gates or release parts that would reach those gates from another step.
    for (const [, name] of (step.run ?? "").matchAll(/(?:^|\s)(?:npm|bun|"\$PACKAGE_MANAGER") run ([\w:.-]+)/gu)) {
      const commands = flattenReleaseChecks([`npm run ${name}`], scripts);
      assert.ok(!commands.some(command => changelog.includes(command)), `unexpected changelog gate in ${step.name}`);
      if (!contract.coverage) assert.ok(!commands.includes(coverage), "coverage must stay outside the release-gate steps");
    }
  }
  const full = flattenReleaseChecks(["npm run release:check"], scripts);
  assert.equal(full.filter(command => command === coverage).length, 1, "release:check must retain coverage");
  assert.deepEqual(groups.flatMap(group => group.commands), full.filter(command => contract.coverage || command !== coverage), "release command parity");
  assert.deepEqual(groups[1].commands, changelog, "changelog gates must run as plain npm commands");
}
