import { prepareNamespaceDestruction, DestructionRefusal, type DestructionPlan } from "./destruction.ts";
import { durability } from "./durability.ts";
/** Pinned or verified working-tree mutations; portable pathname checks cannot serialize a rename. */
import fs, { type BigIntStats } from "node:fs";
import { join, relative, sep, resolve } from "node:path";

import { readRegularFile } from "./regular-file.ts";
import { isControlPath, isPrunableDirectory } from "./ignore.ts";
import { bindNativeOutput, interruptedOutput, nativeOutputs, preflightNativeOutput, publishNativeOutputs, type NativeOutput, type NativeOutputSource } from "./native-outputs.ts";
import { type ObjectStore, ObjectStoreError } from "./objects.ts";

/** Report all colliding files by count, with a bounded list and an explicit overwrite remedy. */
export function untrackedRestoreError(paths: readonly string[]): ObjectStoreError {
  const count = paths.length;
  return new ObjectStoreError("restore_would_overwrite_untracked",
    `Restore would overwrite ${count} untracked ${count === 1 ? "file" : "files"}: ${paths.slice(0, 10).join(", ")}. Name each file itself to restore it, or move it away.`);
}

/** Whether an untracked file is already what a restore would write. Windows has no execute bit to compare. */
export function sameUntracked(current: Buffer, executable: boolean, wanted: Buffer, wantedExecutable: boolean, platform: NodeJS.Platform = process.platform): boolean {
  return current.equals(wanted) && (platform === "win32" || executable === wantedExecutable);
}

/** Captured directory identity and address, with a retained descriptor on the pinned backend. */
interface Directory {
  readonly fd: number | undefined;
  readonly stat: BigIntStats;
  readonly address: string;
}

interface OpenWrite {
  readonly parent: { path: string; address: string };
  readonly fd: number;
  readonly stat: BigIntStats;
  readonly content: Buffer;
  readonly mode: number;
  readonly output?: NativeOutput;
}

/** Injectable platform capabilities; portable callers never need to open directory descriptors. */
export const worktreeMutationCapabilities = {
  /** Procfs must exist before attempting the descriptor-pinned strategy. */
  descriptorPaths: (platform: NodeJS.Platform = process.platform): boolean => platform === "linux" && fs.existsSync("/proc/self/fd"),
  /** Windows has no O_NOFOLLOW; exclusive creation and leaf identity checks still apply. */
  noFollow: (constants: { readonly O_NOFOLLOW?: number } = fs.constants): number => constants.O_NOFOLLOW ?? 0,
};

/**
 * Pins the initial directory topology before any writes and addresses children through procfs.
 * Linux's descriptor paths provide the openat-equivalent anchor missing from Node's API.
 * Identity checks detect replacement; pinned parents prevent the remaining check/use gap
 * from redirecting a syscall through an ancestor symlink. Without descriptor paths, verify
 * the captured topology around each syscall; a final-check/use race remains on that backend.
 */
export class WorktreeMutation {
  private readonly directories = new Map<string, Directory>();
  private readonly root: string;
  private readonly controlDirectory: string;
  private pinned: boolean;
  private readonly store?: ObjectStore;

  /** Snapshot ordinary directories without following links; release all descriptors on failure. */
  constructor(root: string, controlDirectory: string, store?: ObjectStore) {
    this.store = store;
    this.root = resolve(root);
    this.controlDirectory = controlDirectory;
    this.pinned = worktreeMutationCapabilities.descriptorPaths();
    try {
      this.capture("", this.root);
      const anchor = this.directories.get("")!;
      if (this.pinned) {
        let available = false;
        try {
          available = this.same(anchor.stat, fs.statSync(anchor.address, { bigint: true }));
        } catch {
          // Missing or restricted descriptor paths select the verified portable strategy.
        }
        if (!available) {
          this.close();
          this.pinned = false;
          this.capture("", this.root);
          if (!this.same(anchor.stat, this.directories.get("")!.stat)) this.changed();
        }
      }
      this.snapshot("");
    } catch (error) {
      this.close();
      throw error;
    }
  }

  /** Compare exact device/inode identities rather than timestamps or path spellings. */
  private same(left: BigIntStats, right: BigIntStats | undefined): boolean {
    return right !== undefined && left.dev === right.dev && left.ino === right.ino;
  }

  /** Emit the stable typed refusal used for directory or leaf replacement at every boundary. */
  private changed(): never {
    throw new ObjectStoreError("worktree_path_changed", "Working-tree filesystem identity changed during mutation.");
  }

  /** Capture a no-follow directory identity; retain a matching descriptor when procfs is usable. */
  private capture(path: string, address: string): void {
    const before = fs.lstatSync(address, { bigint: true, throwIfNoEntry: false });
    if (before === undefined || !before.isDirectory()) this.changed();
    if (!this.pinned) {
      this.directories.set(path, { fd: undefined, stat: before, address });
      this.verify(path);
      return;
    }
    let fd: number;
    try {
      fd = fs.openSync(address, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    } catch {
      this.changed();
    }
    // Register first so constructor cleanup also handles a failed fstat.
    this.directories.set(path, { fd, stat: before, address: `/proc/self/fd/${fd}` });
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!this.same(before, stat)) this.changed();
    this.verify(path);
  }

  /** Capture the initial ordinary-directory graph, excluding control and always-pruned subtrees. */
  private snapshot(path: string): void {
    const directory = this.directories.get(path)!;
    this.verify(path);
    for (const entry of fs.readdirSync(directory.address, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.toLowerCase() === this.controlDirectory.toLowerCase()
        || isPrunableDirectory(entry.name)) continue;
      const child = path === "" ? entry.name : `${path}/${entry.name}`;
      this.capture(child, join(directory.address, entry.name));
      this.snapshot(child);
    }
    this.verify(path);
  }

  /** Recheck every named ancestor through its selected parent address, starting with the root. */
  private verify(path: string): void {
    let prefix = "";
    let address = this.root;
    for (const segment of ["", ...path.split("/").filter((part) => part !== "")]) {
      if (segment !== "") {
        address = join(this.directories.get(prefix)!.address, segment);
        prefix = prefix === "" ? segment : `${prefix}/${segment}`;
      }
      const stat = fs.lstatSync(address, { bigint: true, throwIfNoEntry: false });
      if (stat === undefined || !stat.isDirectory() || !this.same(stat, this.directories.get(prefix)?.stat)) this.changed();
    }
  }

  /** Resolve a canonical leaf under captured parents, exclusively creating each missing directory. */
  private parent(path: string, create: boolean): { path: string; address: string } | undefined {
    const segments = path.split("/");
    if (isControlPath(path) || segments.some((part) => part === "" || part === "." || part === ".." || part.includes("\0"))) {
      throw new ObjectStoreError("path_ignored", "Unsafe working-tree mutation path.");
    }
    let prefix = "";
    for (const segment of segments.slice(0, -1)) {
      this.verify(prefix);
      const address = join(this.directories.get(prefix)!.address, segment);
      const child = prefix === "" ? segment : `${prefix}/${segment}`;
      if (!this.directories.has(child)) {
        if (fs.lstatSync(address, { throwIfNoEntry: false }) !== undefined) this.changed();
        if (!create) return undefined;
        try {
          fs.mkdirSync(address);
        } catch {
          this.changed();
        }
        this.verify(prefix);
        this.capture(child, address);
      }
      prefix = child;
    }
    this.verify(prefix);
    return { path: prefix, address: join(this.directories.get(prefix)!.address, segments.at(-1)!) };
  }

  /** Unlink under a pinned parent and turn concurrent disappearance/type replacement into refusal. */
  private unlink(parent: { path: string; address: string }, stat: BigIntStats, erasure = false): void {
    this.verifyLeaf(parent, stat, erasure);
    try {
      durability.unlink(parent.address, stat);
    } catch (error) {
      this.destructiveFailure(error);
    }
    this.verify(parent.path);
    if (fs.lstatSync(parent.address, { throwIfNoEntry: false }) !== undefined) this.changed();
  }

  /** Verify all ancestors and the leaf's no-follow identity around descriptor operations. */
  private verifyLeaf(parent: { path: string; address: string }, expected: BigIntStats, erasure = false): void {
    this.verify(parent.path);
    const observed = fs.lstatSync(parent.address, { bigint: true, throwIfNoEntry: false });
    if (observed === undefined || (!erasure && observed.isSymbolicLink()) || !this.same(expected, observed)) this.changed();
  }

  /** Replace a leaf without ever truncating a link or hardlink; write and chmod only its new fd. */
  write(path: string, content: Buffer, mode: number, source?: NativeOutputSource, createOnly = false): void {
    this.writeGroup(write => write(path, content, mode, source, createOnly));
  }

  /** Hold a bounded set of exclusive descriptors across the two registry publications. */
  writeGroup(collect: (write: WorktreeMutation["write"]) => void): void {
    const collectGroup = (): void => this.collectWrites(collect);
    if (this.store === undefined) collectGroup();
    else this.store.withWriteLock(collectGroup);
  }

  /** Flush before the next input would exceed the working set of open descriptors or buffered bytes. */
  private collectWrites(collect: (write: WorktreeMutation["write"]) => void): void {
    const group: OpenWrite[] = [];
    const paths = new Set<string>();
    let bytes = 0;
    const close = (): void => {
      let failure: unknown;
      while (group.length > 0) {
        try { fs.closeSync(group.pop()!.fd); }
        catch (error) { failure = error; }
      }
      bytes = 0;
      paths.clear();
      if (failure !== undefined) throw failure;
    };
    const flush = (): void => {
      if (group.length === 0) return;
      try { this.publish(group); } finally { close(); }
    };
    try {
      collect((path, content, mode, source, createOnly = false) => {
        if (paths.has(path) || group.length >= 64 || bytes + content.length > 8 * 1024 * 1024) flush();
        const file = this.openWrite(path, Buffer.from(content), mode, source, createOnly);
        if (file !== undefined) {
          paths.add(path);
          group.push(file);
          bytes += file.content.length;
        }
      });
    } finally {
      // A failure collecting the next leaf still completes previously accepted writes.
      flush();
    }
  }

  /**
   * Whether an untracked file is what a killed writer left, so that replacing it loses nothing.
   * An empty file has no content. A longer one must be the file that the writer recorded as started,
   * and hold only the beginning of the wanted content.
   */
  unfinished(path: string, stat: BigIntStats, current: Buffer, wanted: Buffer): boolean {
    if (current.length === 0) return true;
    if (!wanted.subarray(0, current.length).equals(current)) return false;
    const record = nativeOutputs(join(this.root, this.controlDirectory)).find(output => output.path === path);
    return record !== undefined && interruptedOutput(record, stat);
  }

  /** Create and identify a fresh inode without writing through any existing leaf. */
  private openWrite(path: string, content: Buffer, mode: number, source: NativeOutputSource | undefined, createOnly: boolean): OpenWrite | undefined {
    if (this.store !== undefined && source !== undefined) preflightNativeOutput(this.store, path, content, source);
    const parent = this.parent(path, true)!;
    const before = fs.lstatSync(parent.address, { bigint: true, throwIfNoEntry: false });
    if (before !== undefined) {
      if (!before.isFile()) this.changed();
      if (createOnly) {
        const current = readRegularFile(parent.address, before, before).content;
        if (sameUntracked(current, (before.mode & 0o100n) !== 0n, content, (mode & 0o100) !== 0)) {
          this.verifyLeaf(parent, before);
          return;
        }
        if (!this.unfinished(path, before, current, content)) throw untrackedRestoreError([path]);
      }
      this.unlink(parent, before);
    }
    this.verify(parent.path);
    if (fs.lstatSync(parent.address, { throwIfNoEntry: false }) !== undefined) this.changed();
    let fd: number;
    try {
      fd = fs.openSync(parent.address, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | worktreeMutationCapabilities.noFollow(), mode);
    } catch {
      this.changed();
    }
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      this.verifyLeaf(parent, stat);
      const output = this.store !== undefined && source !== undefined ? bindNativeOutput(this.store, path, content, source, stat) : undefined;
      this.verifyLeaf(parent, stat);
      return { fd, stat, parent, content, mode, output };
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  }

  /** Refuse an in-place write or an additional hardlink acquired while the empty descriptor waited. */
  private verifyEmpty(entry: OpenWrite): void {
    this.verifyLeaf(entry.parent, entry.stat);
    const empty = fs.fstatSync(entry.fd, { bigint: true });
    if (empty.size !== 0n || empty.nlink !== 1n) this.changed();
  }

  /** Sync the created names, publish identities, then write and flush every file before recording completion. */
  private publish(group: readonly OpenWrite[]): void {
    const control = join(this.root, this.controlDirectory);
    const outputs = group.flatMap(entry => entry.output === undefined ? [] : [entry.output]);
    const parents = new Set(group.filter(entry => entry.output !== undefined).map(entry => entry.parent.path));
    for (const path of parents) {
      this.verify(path);
      durability.directory(this.directories.get(path)!.address);
    }
    for (const entry of group) this.verifyEmpty(entry);
    this.store?.assertWriteLease();
    const write = (advance?: (row: NativeOutput, phase: 0 | 1 | 2) => void): void => {
      for (const entry of group) {
        const { parent, stat, fd, content, mode, output } = entry;
        if (output !== undefined) preflightNativeOutput(this.store!, output.path, content, output);
        this.verifyEmpty(entry);
        if (advance !== undefined && output !== undefined) {
          advance(output, 1);
          try { this.verifyEmpty(entry); }
          catch (error) {
            // No payload syscall started. Revoke partial-write authority before reporting the refusal.
            advance(output, 0);
            throw error;
          }
        }
        fs.writeFileSync(fd, content);
        this.verifyLeaf(parent, stat);
        fs.fchmodSync(fd, mode);
        this.verifyLeaf(parent, stat);
        if (output !== undefined) {
          durability.file(fd);
          advance?.(output, 2);
        }
      }
    };
    if (this.store === undefined) write();
    else publishNativeOutputs(control, this.store, outputs, false, write);
    for (const { parent, stat } of group) this.verifyLeaf(parent, stat);
    this.store?.assertWriteLease();
    if (this.store !== undefined) publishNativeOutputs(control, this.store, outputs, true);
    for (const { parent, stat } of group) this.verifyLeaf(parent, stat);
  }

  /** Unlink a file name under pinned parents; directories are never recursively removed. */
  remove(path: string): void {
    const parent = this.parent(path, false);
    if (parent === undefined) return;
    const stat = fs.lstatSync(parent.address, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) return;
    if (stat.isDirectory()) {
      throw new ObjectStoreError("restore_directory_unsupported", "Restore accepts file paths, not directories.");
    }
    if (stat.isSymbolicLink()) this.changed();
    this.unlink(parent, stat);
  }

  /** Inspect an erasure leaf through pinned parents; a link contributes only its target text. */
  inspectForErasure(path: string): { readonly stat: BigIntStats; readonly content: Buffer } | undefined {
    const parent = this.parent(path, false);
    if (parent === undefined) return undefined;
    const stat = fs.lstatSync(parent.address, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) return undefined;
    if (!stat.isFile() && !stat.isSymbolicLink()) this.changed();
    this.verifyLeaf(parent, stat, true);
    let content: Buffer;
    if (stat.isSymbolicLink()) content = fs.readlinkSync(parent.address, { encoding: "buffer" });
    else {
      let fd: number;
      try { fd = fs.openSync(parent.address, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | worktreeMutationCapabilities.noFollow()); }
      catch (error) { this.destructiveFailure(error); }
      try {
        if (!this.same(stat, fs.fstatSync(fd, { bigint: true }))) this.changed();
        content = fs.readFileSync(fd);
      } finally { fs.closeSync(fd); }
    }
    this.verifyLeaf(parent, stat, true);
    return { stat, content };
  }

  /** Erasure alone may unlink a leaf link; require the exact identity inspected before denial. */
  removeForErasure(path: string, expected: BigIntStats): void {
    const parent = this.parent(path, false);
    if (parent === undefined || (!expected.isFile() && !expected.isSymbolicLink())) this.changed();
    this.unlink(parent, expected, true);
  }

  /** Preserve typed recovery/ownership refusals while retaining the working-tree identity contract. */
  private destructiveFailure(error: unknown): never {
    if (error instanceof DestructionRefusal && error.code !== "destructive_target_changed") throw error;
    this.changed();
  }

  /** Freeze FileId-owned leaves; retries preserve original inode authority and never adopt a replacement. */
  planErasure(fileId: string, paths: ReadonlyMap<string, BigIntStats>, resume = false): DestructionPlan {
    const requests = [...paths].map(([path, expected]) => { const parent = this.parent(path, false); if (parent === undefined) this.changed(); this.verifyLeaf(parent, expected, true); return { path: join(this.root, ...path.split("/")), address: parent.address, expected }; });
    let plan: DestructionPlan;
    try { plan = prepareNamespaceDestruction(join(this.root, ".erasure-anchor"), `obliterate-worktree:${fileId}`, requests, resume); } catch (error) { this.destructiveFailure(error); }
    return { ...plan, remove: (absolute) => {
      try { plan.remove(absolute); } catch (error) { this.destructiveFailure(error); }
    }, finish: () => { try { return plan.finish(); } catch (error) { this.destructiveFailure(error); } } };
  }

  /** Prune only captured empty ordinary directories with non-recursive, verified rmdir. */
  prune(directory: string = ""): boolean {
    if (!this.directories.has(directory)) this.changed();
    const paths = [...this.directories.keys()].filter((path) => path !== directory && (directory === "" || path.startsWith(`${directory}/`)))
      .sort((left, right) => right.split("/").length - left.split("/").length);
    const selected = new Set<string>();
    for (const path of paths) {
      this.verify(path);
      if (fs.readdirSync(this.directories.get(path)!.address).every(name => selected.has(`${path}/${name}`))) selected.add(path);
    }
    this.removeDirectories(selected, `prune:${directory}`);
    this.verify(directory);
    return fs.readdirSync(this.directories.get(directory)!.address).length === 0;
  }

  /** Verify that replacing a directory will remove only selected tracked leaves. */
  planDirectoryReplacement(path: string, removals: ReadonlySet<string>, ignored: (directory: string) => boolean): () => void {
    const directories = new Set<string>();
    const visit = (directory: string): void => {
      this.verify(directory);
      if (ignored(directory)) throw new ObjectStoreError("replacement_blocked", `Ignored directory "${directory}" blocks restoration of "${path}". Move it away first.`);
      for (const name of fs.readdirSync(this.directories.get(directory)!.address)) {
        const child = `${directory}/${name}`;
        if (this.directories.has(child)) visit(child);
        else if (!removals.has(child)) {
          throw new ObjectStoreError("replacement_blocked", `"${child}" blocks restoring a file at "${path}". Move it away or select its tracked removal.`);
        }
      }
      directories.add(directory);
    };
    visit(path);
    return () => this.removeDirectories(directories, `restore:${path}`);
  }

  /** Retire only preselected empty directories through the verified prune backend. */
  private removeDirectories(selected: ReadonlySet<string>, key: string): void {
    const requests = [...selected].map(path => { const slash = path.lastIndexOf("/"); const parent = slash === -1 ? "" : path.slice(0, slash); return { path: join(this.root, ...path.split("/")), address: join(this.directories.get(parent)!.address, path.slice(slash + 1)), directory: true }; });
    let deletion: DestructionPlan;
    try { deletion = prepareNamespaceDestruction(join(this.root, ".prune-anchor"), key, requests, false, "eligibility_changed"); } catch (error) { this.destructiveFailure(error); }
    for (const absolute of deletion.paths) {
      const path = relative(this.root, absolute).split(sep).join("/");
      if (!this.directories.has(path)) { deletion.remove(absolute); continue; }
      this.verify(path);
      const slash = path.lastIndexOf("/");
      const parent = slash === -1 ? "" : path.slice(0, slash);
      const name = path.slice(slash + 1);
      this.verify(path);
      try {
        deletion.remove(absolute);
      } catch (error) {
        this.destructiveFailure(error);
      }
      this.verify(parent);
      if (fs.lstatSync(join(this.directories.get(parent)!.address, name), { throwIfNoEntry: false }) !== undefined) this.changed();
      const fd = this.directories.get(path)!.fd;
      if (fd !== undefined) fs.closeSync(fd);
      this.directories.delete(path);
    }
    try { deletion.finish(); } catch (error) { this.destructiveFailure(error); }
  }

  /** Release every pinned directory, including when a later mutation refuses. */
  close(): void {
    for (const directory of this.directories.values()) {
      if (directory.fd !== undefined) fs.closeSync(directory.fd);
    }
    this.directories.clear();
  }
}
