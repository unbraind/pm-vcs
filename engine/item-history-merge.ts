import { mergeHistoryStreams } from "@unbrained/pm-cli/sdk/merge";
import {
  toReplayDocument,
  verifyHistoryEntries,
  verifyHistoryRewriteEvidence,
  type HistoryEntry,
  type ItemDocument,
} from "@unbrained/pm-cli/sdk";
import { canonicalRecordValue, compareByteOrder, type RecordValue } from "./model.ts";
import { strategyFor, type MergePolicy } from "./records.ts";

/** Original streams entering the append-only merge. */
export interface ItemHistoryInputs {
  readonly base: string;
  readonly ours: string;
  readonly theirs: string;
  readonly union: string;
}

/** An item whose native merge kept the ordinary history union. */
export interface HistoryMergeWarning {
  readonly item_id: string;
  readonly remedy: "pm merge reconcile";
}

/** Decode the SDK driver's JSONL input and result without changing any record. */
function entries(raw: string): HistoryEntry[] {
  return raw.split("\n").filter((line) => line.trim().length > 0).map((line) => JSON.parse(line) as HistoryEntry);
}

/** Identify each proven version of an event by its immutable fields and patch history. */
function eventVersions(entry: HistoryEntry): string[] {
  const { before_hash: _before, after_hash: _after, record_hash: _seal, reanchor_evidence, patch, ...fields } = entry;
  let key = canonicalRecordValue(fields as unknown as RecordValue);
  const patches = (reanchor_evidence ?? []).map(proof => proof.patch ?? proof.record?.patch);
  const versions: string[] = [];
  let previous: string | undefined;
  for (const original of [...patches, patch]) {
    if (original === undefined) continue;
    const value = canonicalRecordValue(original as unknown as RecordValue);
    if (value !== previous) {
      key += `\n${value}`;
      versions.push(key);
      previous = value;
    }
  }
  return versions;
}

/** Consume one legacy occurrence per SDK event, preferring the longest matching evidence prefix. @internal */
export function preservesUnion(union: string, history: HistoryEntry[]): boolean {
  const expected = entries(union);
  if (expected.length !== history.length) return false;
  const counts = new Map<string, number>();
  for (const entry of expected) {
    const key = eventVersions(entry).at(-1)!;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const entry of history) {
    const version = eventVersions(entry).reverse().find(key => counts.has(key));
    if (version === undefined) return false;
    const remaining = counts.get(version)! - 1;
    if (remaining === 0) counts.delete(version);
    else counts.set(version, remaining);
  }
  return true;
}

/** Compare unordered metadata without dropping duplicate occurrences or rewriting members. */
function members(values: readonly unknown[]): string {
  return JSON.stringify(values.map((value) => canonicalRecordValue(value as RecordValue)).sort(compareByteOrder));
}

/** Try the SDK's reanchored union before publishing the legacy merge result. */
export function mergeItemHistory(
  input: ItemHistoryInputs,
  resolved: ItemDocument,
  policy: MergePolicy,
): { raw: string; document: ItemDocument } | undefined {
  try {
    const sides = [input.ours, input.theirs].sort(compareByteOrder);
    const raw = mergeHistoryStreams(input.base, sides[0], sides[1]).merged;
    const history = entries(raw);
    if (!history.every((entry) => verifyHistoryRewriteEvidence(entry).ok)) return undefined;
    if (!preservesUnion(input.union, history)) return undefined;
    // The SDK hashing and replay codecs canonicalize these set-valued fields.
    // Use that same representation in the tree so checkout and re-staging agree.
    const replay = toReplayDocument(resolved);
    const metadata = { ...resolved.metadata };
    let document = resolved;
    for (const field of ["tags", "comments"] as const) {
      const current = resolved.metadata[field];
      const candidate = replay.metadata[field];
      if (Array.isArray(current) && Array.isArray(candidate)
        && strategyFor(field, policy, current as RecordValue) === "set"
        && canonicalRecordValue(current as RecordValue) !== canonicalRecordValue(candidate as RecordValue)
        && members(current) === members(candidate)) {
        Object.assign(metadata, { [field]: candidate });
        document = { ...resolved, metadata };
      }
    }
    return verifyHistoryEntries(history, document).ok ? { raw, document } : undefined;
  } catch {
    // SDK refusals leave both the selected record and legacy union intact.
    return undefined;
  }
}
