/** Launch the shared verifier, which accepts date pins written by Daily Release. */
import { resolve } from "node:path";

import { main } from "pm-ops/release-changelog-date";

import { isMainInvocation } from "./main-invocation.ts";

export * from "pm-ops/release-changelog-date";
export { isMainInvocation };

/**
 * Verify and report, but only when this module is the process entry point.
 *
 * The guard is a function rather than a bare `if` at module scope so the suite
 * can execute both answers. A bare `if` leaves its own body unreachable from
 * any in-process test, which is how an entry point quietly stops running.
 *
 * @param argv - The process argv to judge.
 * @param moduleUrl - This module's `import.meta.url`.
 * @param root - Repository root to verify.
 * @param today - Today's date as `YYYY-MM-DD`.
 * @returns True when the verifier ran.
 */
export function runIfMain(argv: readonly string[], moduleUrl: string, root: string, today: string): boolean {
  if (!isMainInvocation(argv, moduleUrl)) return false;
  main(root, today);
  return true;
}

runIfMain(process.argv, import.meta.url, resolve(import.meta.dirname, ".."), new Date().toISOString().slice(0, 10));
