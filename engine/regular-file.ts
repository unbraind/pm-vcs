import fs, { type BigIntStats, constants } from "node:fs";
import { ObjectStoreError } from "./object-error.ts";

/** Open for descriptor validation. Bitwise OR treats flags absent on this platform as zero. */
export const regularReadFlags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;

/** A native file-kind failure must survive callers that tolerate malformed object content. */
export class NonRegularFileError extends Error {
  /** Retain the operating-system directory code for existing readers. */
  readonly code: "EISDIR" | "not_regular_file";

  /** Classify the opened descriptor without attempting a byte read. */
  constructor(directory: boolean) {
    super(directory ? "EISDIR: cannot read a directory as a file." : "Expected a regular file.");
    this.code = directory ? "EISDIR" : "not_regular_file";
  }
}

/** Inspect a borrowed descriptor without reading, seeking or closing it. */
export function regularDescriptorStat(fd: number): BigIntStats {
  const stat = fs.fstatSync(fd, { bigint: true });
  if (!stat.isFile()) throw new NonRegularFileError(stat.isDirectory());
  return stat;
}

/** Open a regular leaf and retain the inode identity when the caller already observed it. */
export function openRegularFile(path: string, expected?: Pick<BigIntStats, "dev" | "ino">): { fd: number; stat: BigIntStats } {
  const fd = fs.openSync(path, regularReadFlags);
  try {
    const stat = regularDescriptorStat(fd);
    if (expected !== undefined && (stat.dev !== expected.dev || stat.ino !== expected.ino)) {
      throw new ObjectStoreError("worktree_path_changed", "File changed while it was being read.");
    }
    return { fd, stat };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

type FileStamp = Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs">;

/** Compare the inode and the content stamp without counting read-induced atime changes. */
export function sameFileStamp(left: FileStamp, right: FileStamp): boolean {
  return left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs
    && left.dev === right.dev && left.ino === right.ino;
}

/** Read bytes and metadata from one validated regular descriptor. */
export function readRegularFile(path: string, expected?: BigIntStats, selected?: FileStamp): { content: Buffer; stat: BigIntStats } {
  const { fd, stat } = openRegularFile(path, expected);
  try {
    if (selected === undefined) return { content: fs.readFileSync(fd), stat };
    if (!sameFileStamp(selected, stat)) throw new ObjectStoreError("worktree_path_changed", "Working file changed before its descriptor was read.");
    const content = fs.readFileSync(fd);
    if (!sameFileStamp(stat, regularDescriptorStat(fd))) throw new ObjectStoreError("worktree_path_changed", "Working file changed while its descriptor was read.");
    return { content, stat };
  } finally {
    fs.closeSync(fd);
  }
}

/** Decode a UTF-8 control record after validating the opened regular leaf. */
export function readRegularText(path: string, expected?: BigIntStats): string {
  const { fd } = openRegularFile(path, expected);
  try {
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}
