import fs from "node:fs";
import { mock } from "node:test";

/** Resolve a test read to the path associated with its live descriptor. */
export function observeReadPaths(): (input: unknown) => string | undefined {
  const active = new Map<number, string>();
  const open = fs.openSync;
  const close = fs.closeSync;
  mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    const fd = open(...args);
    if (typeof args[0] === "string") active.set(fd, args[0]);
    return fd;
  });
  mock.method(fs, "closeSync", (fd: number) => {
    active.delete(fd);
    close(fd);
  });
  return input => typeof input === "string" ? input : typeof input === "number" ? active.get(input) : undefined;
}

/** Match direct and descriptor reads of one selected file. */
export function watchReadPath(path: string): (input: unknown) => boolean {
  const observed = observeReadPaths();
  return input => observed(input) === path;
}
