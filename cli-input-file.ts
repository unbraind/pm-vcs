/** Descriptor-bound file input for CLI adapters that accept user-supplied paths. */
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, statSync, type Stats } from "node:fs";
import { ObjectStoreError } from "./engine/object-error.ts";

/** A directory keeps its established diagnostic while other special inputs use the regular-file refusal. */
export class CliInputTypeRefusal extends ObjectStoreError {
  /** Distinguish directories from other nonregular inputs without exposing their paths. */
  constructor(directory: boolean) {
    super(directory ? "EISDIR" : "invalid_input_file",
      directory ? "EISDIR: Input must be a regular file." : "Input must be a regular file.");
  }
}

/** Refuse special files without exposing the supplied path or its contents. */
function requireRegularFile(info: Stats): void {
  if (!info.isFile()) throw new CliInputTypeRefusal(info.isDirectory());
}

/** Read no more than the maximum plus one overflow byte, even if the file grows. */
function readBounded(fd: number, size: number, limit: number): Buffer {
  const oversized = () => new ObjectStoreError("input_file_too_large", "Input exceeds the file size limit.");
  if (size > limit) throw oversized();
  const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, limit + 1));
  const parts: Buffer[] = [];
  let total = 0;
  for (;;) {
    const count = readSync(fd, chunk, 0, Math.min(chunk.length, limit + 1 - total), null);
    if (count === 0) return Buffer.concat(parts, total);
    total += count;
    if (total > limit) throw oversized();
    parts.push(Buffer.from(chunk.subarray(0, count)));
  }
}

/** Follow operator-supplied links, but read only a validated regular descriptor. */
export function readCliInput(path: string, limit?: number): Buffer {
  // Avoid opening known special files (some cannot be opened at all). This
  // check is advisory: a replacement FIFO cannot block the nonblocking open,
  // and validation of the opened descriptor is what authorizes the read.
  requireRegularFile(statSync(path));
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    requireRegularFile(info);
    return limit === undefined ? readFileSync(fd) : readBounded(fd, info.size, limit);
  } finally { closeSync(fd); }
}
