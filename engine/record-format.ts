// Working-tree codecs for structured records.

import { realpathSync, statSync, type BigIntStats } from "node:fs";
import { resolve } from "node:path";
import {
  parseItemDocument,
  toReplayDocument,
  resolveRuntimeStatusRegistry,
  type PmSettings,
  serializeItemDocument,
  splitFrontMatter,
  type ItemDocument,
  type ItemMetadata,
} from "@unbrained/pm-cli/sdk";
import { decodeToon } from "@unbrained/pm-cli/sdk/testing";

import { strategyFor, type MergePolicy } from "./records.ts";
import { canonicalRecordValue, decodeRecord, encodeRecord, type RecordDocument, type RecordValue } from "./model.ts";
import { ObjectStoreError } from "./objects.ts";
import { readRegularFile } from "./regular-file.ts";
import { RACY_WINDOW_NS } from "./stat-cache.ts";

/** Required fields that distinguish a native PM item from an arbitrary JSON record. */
const PM_ITEM_FIELDS = ["id", "title", "description", "type", "status", "priority", "created_at", "updated_at"] as const;

/** Preserve tracker-specific status IDs as opaque native data, without assigning lifecycle roles.
 * Existing default-schema documents keep their released normalization. Admission separately
 * verifies the canonical document against its actual SDK workspace schema before publication.
 */
function parseNativeItem(text: string, pmRoot: string | undefined, format: "toon" | "json_markdown"): ItemDocument {
  try { return parseItemDocument(text, { format, schema: pmRoot === undefined ? undefined : workingSchema(pmRoot) }); }
  catch (original) {
    try {
      const raw: unknown = format === "toon" ? decodeToon(text) : JSON.parse(splitFrontMatter(text).frontMatter);
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw original;
      const row = raw as Record<string, unknown>;
      const metadata = Object.hasOwn(row, "front_matter") ? row.front_matter : row;
      if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata) || typeof (metadata as Record<string, unknown>).status !== "string") throw original;
      return parseItemDocument(text, { format, schema: { version: 1, files: {}, statuses: [{ id: (metadata as Record<string, string>).status }], fields: [], workflow: {}, unknown_field_policy: "allow" } });
    } catch (fallback) {
      if (fallback !== original) Object.defineProperty(original, "cause", { value: fallback, configurable: true, writable: true });
      throw original;
    }
  }
}

/** Read optional SDK schema arrays without inventing field or status normalization rules. */
function schemaDefinitions<T>(file: string, section: "statuses" | "fields", sources: SchemaSources): T[] {
  try {
    const raw: unknown = readSchemaSource(file, sources);
    if (Array.isArray(raw)) return raw as T[];
    if (raw === null || typeof raw !== "object") return [];
    const row = raw as Record<string, unknown>;
    const definitions = Array.isArray(row[section]) ? row[section] : row.definitions;
    return Array.isArray(definitions) ? definitions as T[] : [];
  } catch { return []; }
}

type SchemaSources = Array<[string, string | null]>;
const workingSchemaCache = new Map<string, { sources: SchemaSources; schema: PmSettings["schema"] }>();

/** Track source identity, refusing to cache observations inside the filesystem timestamp tick. */
function schemaSourceSignature(stat: BigIntStats | undefined): string | null {
  if (stat === undefined) return "-";
  if (BigInt(Date.now()) * 1_000_000n - stat.mtimeNs < RACY_WINDOW_NS) return null;
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/** Cache the identity of the descriptor that supplied each decoded schema input. */
function readSchemaSource(file: string, sources: SchemaSources): unknown {
  let capture: ReturnType<typeof readRegularFile>;
  try {
    capture = readRegularFile(realpathSync(file));
  } catch (error) {
    sources.push([file, (error as NodeJS.ErrnoException).code === "ENOENT" ? "-" : null]);
    throw error;
  }
  sources.push([file, schemaSourceSignature(capture.stat)]);
  return JSON.parse(capture.content.toString("utf8"));
}

/** Hydrate codec definitions for the synchronous native staging API; SDK codecs own their meaning.
 * Invalid/missing configuration retains the released opaque-status codec so historical records
 * never depend on today's schema. File-backed custom fields accompany strict unknown-field policy.
 */
function workingSchema(pmRoot: string): PmSettings["schema"] | undefined {
  try {
    const root = resolve(pmRoot);
    const cached = workingSchemaCache.get(root);
    if (cached?.sources.every(([file, signature]) => schemaSourceSignature(statSync(file, { bigint: true, throwIfNoEntry: false })) === signature)) return cached.schema;
    workingSchemaCache.delete(root);
    const settingsPath = resolve(root, "settings.json");
    const sources: SchemaSources = [];
    const settings = readSchemaSource(settingsPath, sources) as { schema?: PmSettings["schema"] };
    const inline = settings.schema;
    const statusesPath = resolve(root, inline?.files?.statuses?.trim() || "schema/statuses.json");
    const fieldsPath = resolve(root, inline?.files?.fields?.trim() || "schema/fields.json");
    const base = { version: 1, files: {}, statuses: [], fields: [], workflow: {}, unknown_field_policy: "allow" as const, ...inline };
    const statuses = schemaDefinitions<PmSettings["schema"]["statuses"][number]>(statusesPath, "statuses", sources);
    const fields = schemaDefinitions<PmSettings["schema"]["fields"][number]>(fieldsPath, "fields", sources);
    const schema = { ...base, statuses: [...resolveRuntimeStatusRegistry(base).definitions, ...statuses], fields: [...base.fields, ...fields] };
    if (sources.every(([, signature]) => signature !== null)) workingSchemaCache.set(root, { sources, schema });
    return schema;
  } catch { return undefined; }
}

/**
 * Decodes a configured working-tree record through its native format.
 *
 * Native `.toon` and JSON-markdown PM items use the pm SDK's canonical parser and are flattened
 * into top-level fields so independent metadata edits merge independently. JSON
 * remains the fallback for every record path, including legacy `.toon` paths
 * that deliberately stored JSON before native TOON support existed.
 *
 * @param path - Canonical repository-relative path.
 * @param content - Working-tree bytes.
 * @returns Canonical record fields for object storage and merging.
 * @throws ObjectStoreError When neither the PM TOON nor JSON codec accepts the document.
 */
export function parseWorkingRecord(path: string, content: Buffer, pmRoot?: string): RecordDocument {
  let toonError: unknown;
  let toonParseFailed = false;
  if (path.endsWith(".toon") || path.endsWith(".md")) {
    try {
      const item = parseNativeItem(content.toString("utf8"), pmRoot, path.endsWith(".toon") ? "toon" : "json_markdown");
      return decodeRecord(Buffer.from(JSON.stringify({ ...item.metadata, body: item.body }), "utf8"));
    } catch (error) {
      toonParseFailed = true;
      toonError = error;
      // A configured .toon path can be a legacy JSON record. Preserve that
      // compatibility by trying the generic record codec before failing closed.
    }
  }
  try {
    return decodeRecord(content);
  } catch {
    const error = new ObjectStoreError(
      "malformed_object",
      `Record path ${path} is neither a valid native PM item nor a valid JSON object.`
      + (!toonParseFailed
        ? ""
        : ` Native item parser: ${String(toonError).replace(/^[^:]+: /, "")}`),
    );
    if (toonParseFailed) Object.defineProperty(error, "cause", { value: toonError, configurable: true, writable: true });
    throw error;
  }
}

/**
 * Renders canonical record fields back into the path's working-tree format.
 *
 * @param path - Canonical repository-relative path.
 * @param document - Canonical stored record.
 * @returns Native PM TOON or JSON-markdown for PM item paths, canonical JSON otherwise.
 */
export function renderWorkingRecord(path: string, document: RecordDocument): Buffer {
  const item = itemFromRecord(path, document);
  if (item !== undefined) {
    return Buffer.from(serializeItemDocument(item, { format: path.endsWith(".toon") ? "toon" : "json_markdown" }), "utf8");
  }
  return encodeRecord(document);
}

/** Project a native record into the same item document used for checkout. */
export function itemFromRecord(path: string, document: RecordDocument): ItemDocument | undefined {
  if (!(path.endsWith(".toon") || path.endsWith(".md")) || !PM_ITEM_FIELDS.every((field) => document[field] !== undefined)) return undefined;
  const { body, ...metadata } = document;
  return { metadata: metadata as ItemMetadata, body: typeof body === "string" ? body : "" };
}

/** Order native item sets for checkout using only the record that supplied their members. */
export function orderItemSets(path: string, record: RecordDocument, policy: MergePolicy): RecordDocument {
  const item = itemFromRecord(path, record);
  if (!item) return record;
  try {
    const replay = toReplayDocument(item);
    const ordered = { ...record };
    for (const field of ["tags", "comments"] as const) {
      const current = record[field];
      const candidate = replay.metadata[field];
      if (Array.isArray(current) && Array.isArray(candidate) && strategyFor(field, policy, current) === "set") {
        const members = (values: RecordValue[]) => JSON.stringify(values.map(canonicalRecordValue).sort());
        if (members(current) === members(candidate)) ordered[field] = candidate;
      }
    }
    return ordered;
  } catch { return record; } // A generic record may have item-shaped fields that the SDK cannot project.
}
