import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/** Install the real release runner and its operational imports in a disposable test project. */
export function copyReleaseSuite(root: string): void {
  const directory = join(root, "test", "helpers");
  mkdirSync(directory, { recursive: true });
  for (const name of ["release-suite.ts", "ci-shards.ts", "isolate-session.ts", "test-environment.ts"]) {
    copyFileSync(new URL(name, import.meta.url), join(directory, name));
  }
}
