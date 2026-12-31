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

/** Count event payloads, including earlier versions of a patch proven by SDK rewrite evidence. */
function payloadCounts(history: HistoryEntry[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { ts, author, op, message, context, patch, reanchor_evidence } of history) {
    const patches = [patch];
    for (const proof of reanchor_evidence ?? []) {
      const original = proof.patch ?? proof.record?.patch;
      if (original !== undefined) patches.push(original);
    }
    const keys = new Set(patches.map((original) =>
      canonicalRecordValue([ts, author, op, message ?? null, context ?? null, original] as RecordValue)));
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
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
    const available = payloadCounts(history);
    // Both sides may claim an inherited event, but distinct payloads and
    // repeated occurrences within either side must survive.
    for (const side of sides) {
      for (const [event, count] of payloadCounts(entries(side))) {
        if ((available.get(event) ?? 0) < count) return undefined;
      }
    }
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
