/** Real host dispatch with source and tracker coordinates for disposable fixtures. */
import { basename, dirname, resolve } from "node:path";
import { isPmCliExpectedError } from "@unbrained/pm-cli/sdk";
import { createExtensionTestHarness } from "@unbrained/pm-cli/sdk/testing";

let commandQueue: Promise<void> = Promise.resolve();

/** Capture expected package refusals from real SDK dispatch for result-based assertions. */
export function withRefusalResults(
  harness: Awaited<ReturnType<typeof createExtensionTestHarness>>,
): typeof harness {
  return {
    ...harness,
    async runCommand(request) {
      try {
        return await harness.runCommand(request);
      } catch (error) {
        if (!isPmCliExpectedError(error) || !("cause" in error)) throw error;
        const cause = error.cause;
        if (!(cause instanceof Error)
          || (cause.name !== "VcsError" && !("bound" in cause && "status" in cause && cause.status === "unverified"))) throw error;
        return { handled: false, result: undefined, warnings: [], errorMessage: error.message,
          errorCode: error.code, exitCode: error.exitCode, cause };
      }
    },
  };
}

/** Use the installed SDK harness with package refusal results available to test assertions. */
export async function createRefusalAwareHarness(
  ...args: Parameters<typeof createExtensionTestHarness>
): ReturnType<typeof createExtensionTestHarness> {
  return withRefusalResults(await createExtensionTestHarness(...args));
}

/** Find the source of a conventional tracker or a fixture with a flat tracker. */
function fixtureWorkspace(pmRoot: string): string {
  const tracker = resolve(pmRoot);
  const parent = dirname(tracker);
  return basename(tracker) === "pm" && basename(parent) === ".agents" ? dirname(parent) : tracker;
}

/** Select the fixture workspace for each real host invocation and restore its caller's environment. */
export async function createWorkspaceHarness(
  ...args: Parameters<typeof createExtensionTestHarness>
): ReturnType<typeof createExtensionTestHarness> {
  const harness = await createRefusalAwareHarness(...args);
  return {
    ...harness,
    runCommand(request) {
      // Workspace selection is a process setting. Serialize dispatches within
      // each test process so concurrent fixtures cannot lend each other roots.
      const command = commandQueue.then(async () => {
        if (request.pmRoot === undefined || request.pmRoot === "") return harness.runCommand(request);
        const previous = process.env.PM_SOURCE_WORKSPACE_ROOT;
        process.env.PM_SOURCE_WORKSPACE_ROOT = fixtureWorkspace(request.pmRoot);
        try {
          return await harness.runCommand(request);
        } finally {
          if (previous === undefined) delete process.env.PM_SOURCE_WORKSPACE_ROOT;
          else process.env.PM_SOURCE_WORKSPACE_ROOT = previous;
        }
      });
      commandQueue = command.then(() => undefined, () => undefined);
      return command;
    },
  };
}
