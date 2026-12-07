import { readRegularFile, readRegularText } from "./regular-file.ts";
import { writeAtomicBytes } from "./composition.ts";
import { durability } from "./durability.ts";
// Operation log and undo.
//
// Every command that moves a ref appends what it moved, before and after. That
// buys two things an agent needs and a plain commit history does not give:
// "what did I just do" survives a lost transcript, and "put it back" is one
// command rather than a reasoning problem about which id was the old tip.
//
// Ordinary undo restores refs and HEAD. Authorized FileId obliteration removes
// payload bytes permanently; undo can restore a pointer but cannot restore its
// intentionally absent content.

import { appendFileSync, mkdirSync, } from "node:fs";
import { dirname, resolve } from "node:path";

import type { ObjectId, ObjectStore } from "./objects.ts";
import { isObjectId, ObjectStoreError } from "./objects.ts";
import type { RefStore } from "./refs.ts";

/** One ref's value before and after an operation. */
export interface RefTransition {
  readonly ref: string;
  /** The ref's value before, or null when it did not exist. */
  readonly before: ObjectId | null;
  /** The ref's value after, or null when the operation deleted it. */
  readonly after: ObjectId | null;
}

/**
 * HEAD's raw contents before and after an operation.
 *
 * Recorded separately from {@link RefTransition} because HEAD does not hold an
 * object id in the general case: attached to a branch it holds `ref: refs/heads/x`.
 * Without this, a `switch` recorded no transition at all, so `undo` iterated an
 * empty list, appended an undo entry, reported success — and left HEAD exactly
 * where it was. An undo that says it worked and did nothing is worse than one that
 * refuses.
 */
export interface HeadTransition {
  /** HEAD's raw contents before the operation. */
  readonly before: string;
  /** HEAD's raw contents after it. */
  readonly after: string;
}

/** Durable command receipt containing every ref and HEAD transition needed for later inspection or undo. */
export interface Operation {
  /** Monotonic sequence number, starting at 1. */
  readonly sequence: number;
  /** The command that ran, e.g. `commit` or `merge`. */
  readonly command: string;
  /** ISO-8601 timestamp of when it was recorded. */
  readonly at: string;
  /** Human-readable summary, shown by `op log`. */
  readonly summary: string;
  /** Every ref the operation moved. */
  readonly refs: readonly RefTransition[];
  /** How the operation moved HEAD itself, when it did. */
  readonly head?: HeadTransition;
}

/** Strict erasure ownership check, while ordinary log reads retain their torn-line compatibility. */
export function erasureOperations(path: string): Operation[] {
  let text: string;
  try { text = readRegularText(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  const operations: Operation[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let operation: Operation;
    try { operation = JSON.parse(line) as Operation; } catch { throw new ObjectStoreError("unsupported_erasure_storage", "Unrecognized operation-log bytes were preserved."); }
    if (operation === null || typeof operation !== "object" || !Number.isSafeInteger(operation.sequence) || operation.sequence < 1
      || typeof operation.command !== "string" || typeof operation.at !== "string" || !Number.isFinite(Date.parse(operation.at)) || typeof operation.summary !== "string"
      || Object.keys(operation).some(key => !["sequence", "command", "at", "summary", "refs", "head"].includes(key))
      || !Array.isArray(operation.refs) || operation.refs.some(ref => ref === null || typeof ref !== "object" || Object.keys(ref).sort().join(",") !== "after,before,ref" || typeof ref.ref !== "string" || ![ref.before, ref.after].every(id => id === null || typeof id === "string" && isObjectId(id)))
      || operation.head !== undefined && (operation.head === null || typeof operation.head !== "object" || Object.keys(operation.head).sort().join(",") !== "after,before" || typeof operation.head.before !== "string" || typeof operation.head.after !== "string")) {
      throw new ObjectStoreError("unsupported_erasure_storage", "Unknown operation-log shape was preserved.");
    }
    operations.push(operation);
  }
  return operations;
}

/**
 * Append-only operation log backed by one JSON Lines file.
 *
 * JSON Lines rather than a single JSON array, so a torn write costs one line
 * instead of the whole log, and so appends interleave whole lines rather than
 * racing to rewrite a shared array.
 *
 * The append itself is still taken under an exclusive lock, because the sequence
 * number is derived from the current length. Two agents appending concurrently
 * would otherwise both read the same length, both write the same number, and leave
 * `undo <n>` addressing only the first of the two — with the second unreachable by
 * number for the rest of the repository's life.
 */
export class OperationLog {
  /** Absolute path to the log file. */
  private readonly path: string;
  /** Repository-owned appends share the erasure transaction; standalone logs retain their own lease. */
  private readonly store?: ObjectStore;

  /**
   * @param path - Log file path. Its directory is created on demand.
   */
  constructor(path: string, store?: ObjectStore) {
    this.path = resolve(path);
    this.store = store;
  }

  /**
   * Reads every recorded operation, oldest first.
   *
   * A line that will not parse is skipped rather than fatal: the log is a
   * convenience, and one torn append must not make the repository unusable.
   *
   * @returns The operations in recorded order.
   */
  read(): Operation[] {
    let contents: string;
    try {
      contents = readRegularText(this.path);
    } catch (error) {
      // No log yet is the ordinary state of a fresh repository. A log that exists
      // and cannot be read is not: reporting it as "no operations" would make
      // `undo` answer "there is nothing to undo" when in fact the record of what
      // to undo was unreachable, which is the one answer that loses work.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return [];
    }
    const operations: Operation[] = [];
    for (const line of contents.split("\n")) {
      if (line.trim().length === 0) continue;
      try {
        operations.push(JSON.parse(line) as Operation);
      } catch {
        continue;
      }
    }
    return operations;
  }

  /**
   * Appends an operation.
   *
   * Held under an exclusive lock: the sequence number comes from the log's current
   * length, so read-then-append is a read-modify-write and two concurrent appends
   * would assign one number twice.
   *
   * @param command - The command that ran.
   * @param summary - Human-readable summary.
   * @param refs - Every ref the operation moved.
   * @param now - Timestamp to record, injected so callers control it.
   * @param head - How the operation moved HEAD itself, when it did.
   * @param validate - Optional pre-publication validation of the exact assigned receipt.
   * @returns The recorded operation, including its assigned sequence number.
   * @throws ObjectStoreError When another process holds the log's lock.
   */
  append(
    command: string,
    summary: string,
    refs: readonly RefTransition[],
    now: Date,
    head?: HeadTransition,
    validate?: (operation: Operation) => void,
  ): Operation {
    /** Serialize every native producer with the same store lease held through erasure completion. */
    const write = (): Operation => {
      mkdirSync(dirname(this.path), { recursive: true });
      const lockPath = `${this.path}.lock`;
      const lease = durability.claim(lockPath, "oplog_locked");
      try {
        const operation: Operation = {
          sequence: this.read().length + 1,
          command,
          at: now.toISOString(),
          summary,
          refs,
          ...(head === undefined ? {} : { head }),
        };
        validate?.(operation); lease.verify();
        appendFileSync(this.path, `${JSON.stringify(operation)}\n`);
        durability.persist(this.path);
        return operation;
      } finally {
        lease.release();
      }
    };
    return this.store === undefined ? write() : this.store.withWriteLock(write);
  }

  /** Remove unmanaged legacy summaries by record provenance, without trying to decode their content. */
  redactForErasure(erased: ReadonlySet<ObjectId>): void {
    const lease = durability.claim(`${this.path}.lock`, "oplog_locked");
    try {
      durability.recoverPublication(this.path);
      const operations = erasureOperations(this.path);
      const redacted = operations.map(operation => ({
        sequence: operation.sequence, command: operation.command, at: operation.at,
        summary: operation.command === "obliterate" && /^Obliterated FileId [0-9a-f]{32}; tombstone [0-9a-f]{64}\.$/.test(operation.summary) ? operation.summary : "Summary removed by authorized erasure.",
        refs: operation.refs.map(transition => ({ ref: transition.ref,
          before: transition.before !== null && erased.has(transition.before) ? null : transition.before,
          after: transition.after !== null && erased.has(transition.after) ? null : transition.after })),
        ...(operation.head === undefined ? {} : { head: {
          before: erased.has(operation.head.before) ? "" : operation.head.before,
          after: erased.has(operation.head.after) ? "" : operation.head.after } }),
      }));
      const bytes = Buffer.from(redacted.map(operation => `${JSON.stringify(operation)}\n`).join(""));
      lease.verify();
      if (operations.length > 0 && !readRegularFile(this.path).content.equals(bytes)) writeAtomicBytes(this.path, bytes, 0o600);
    } finally { lease.release(); }
  }

  /**
   * Reverses an operation by restoring every ref it moved.
   *
   * Every restore is checked against the operation's recorded `after` value and
   * they are applied as **one transaction**, so an undo whose refs have since moved
   * on refuses rather than discarding whatever happened in between — and refuses
   * having written nothing. Reverting them one at a time would let an undo revert
   * two refs of three, fail on the third, and record no log entry at all, leaving a
   * half-reverted repository that no later undo can describe or repair.
   *
   * @param refs - The ref store to update.
   * @param sequence - Which operation to reverse, or null for the most recent.
   * @param now - Timestamp for the undo's own log entry.
   * @param validate - Optional checkout preflight before any ref, HEAD or log mutation.
   * @returns The undo operation that was recorded.
   * @throws ObjectStoreError When the log is empty, the sequence is unknown, or a
   *   ref or HEAD no longer holds the value the operation left it at.
   */
  undo(refs: RefStore, sequence: number | null, now: Date, validate?: (target: Operation) => void): Operation {
    const operations = this.read();
    if (operations.length === 0) {
      throw new ObjectStoreError("nothing_to_undo", "The operation log is empty, so there is nothing to undo.");
    }
    const target = sequence === null
      ? operations[operations.length - 1]
      : operations.find((operation) => operation.sequence === sequence);
    if (!target) {
      throw new ObjectStoreError("unknown_operation", `No operation numbered ${sequence} in the log.`);
    }
    // HEAD is checked before anything is written, for the same reason the ref
    // transaction checks before it writes: a refusal must leave the repository
    // exactly as it was.
    if (target.head !== undefined && refs.rawHead() !== target.head.after) {
      throw new ObjectStoreError(
        "head_changed",
        `HEAD holds "${refs.rawHead()}" but reversing operation ${target.sequence} expected "${target.head.after}". `
        + "Something moved HEAD since then; re-read it and retry.",
      );
    }
    refs.transaction(target.refs.map((transition) => ({
      name: transition.ref,
      expected: transition.after,
      next: transition.before,
    })), () => validate?.(target), target.head === undefined ? undefined : { expected: target.head.after, next: target.head.before });
    const reversed: RefTransition[] = target.refs.map((transition) => ({
      ref: transition.ref,
      before: transition.after,
      after: transition.before,
    }));
    return this.append(
      "undo",
      `Reversed operation ${target.sequence} (${target.command}).`,
      reversed,
      now,
      target.head === undefined ? undefined : { before: target.head.after, after: target.head.before },
    );
  }
}
