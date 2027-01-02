import { writeBundleFile } from "./engine/managed-exports.ts";
import { registerChangeBundleCommands } from "./change-bundle-commands.ts";
import { registerTrackerAdmissionCommands } from "./tracker-admission-commands.ts";
import { registerCheckpointCommands } from "./checkpoint-commands.ts";
import { registerSigningCommands } from "./signing-commands.ts";
import { verifyChangeSignature, type ChangeSignatureResult } from "./engine/signatures.ts";
import { EMPTY_TRUST, readTrustedKeys } from "./engine/signature-policy.ts";
import { annotatePath, type AnnotationRow } from "./engine/annotate.ts";
import { explainChange, type ExplainedChange, type TrackerLens } from "./engine/tracker-lenses.ts";
import { historyOptions, type HistoryOptions } from "./engine/partial.ts";
import type { PackReport } from "./engine/packs.ts";
import { collectGarbage, type GcReport } from "./engine/gc.ts";
import { changeRemoteLease } from "./engine/lease-workflows.ts";
import type { LeaseRequest } from "./engine/publication-leases.ts";
// The `pm vcs` command surface over the engine.
//
// Three conventions hold across every command here, each of them a lesson the
// host contract teaches the hard way:
//
//   - No command declares a host-owned global flag (`--json`, `--quiet`,
//     `--path`, `--author`, `--lean`, `--id-only`, …). Declaring one aborts
//     registration *at that command* and silently drops every later sibling, so
//     one collision would take out most of this file.
//   - Multi-word flags arrive camel-cased (`--allow-empty` becomes `allowEmpty`).
//   - A handler can only exit non-zero by throwing. A returned payload exits 0
//     whatever it says, so any command that is meant to gate something throws.

import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { registerBisectCommands } from "./bisect-commands.ts";
import { registerCompositionCommands } from "./composition-commands.ts";
import { registerForgeCommands } from "./forge-commands.ts";
import { VcsError } from "./git.ts";
import {
  type ImportReport,
  exportBundle,
  importBundle,
  readBundle,
} from "./engine/bundle.ts";
import { summarizeConflicts, type ConflictSummary, type ResolutionOptions } from "./engine/conflicts.ts";
import { DEFAULT_CONFIG, type RepositoryConfig } from "./engine/config.ts";
import { orderCommitsNewestFirst, resolveFileId, traceFile, type FileChangeTrace } from "./engine/attribution.ts";
import { divergence, reachable } from "./engine/merge.ts";
import { type Signature, compareByteOrder, decodeRecord, decodeCommit, decodeTree, effectiveChangeId, isFileId, readCommit } from "./engine/model.ts";
import { ObjectStoreError, type ObjectId } from "./engine/objects.ts";
import { type Operation } from "./engine/oplog.ts";
import { FIELD_STRATEGIES, type FieldStrategy } from "./engine/records.ts";
import {
  CONTROL_DIRECTORY,
  DEFAULT_BRANCH,
  type InstanceListing,
  type InstanceSummary,
  type MergeReport,
  type ResetMode,
  Repository,
  type ViewChange,
} from "./engine/repo.ts";
import { BRANCH_PREFIX, type RefEntry, TAG_PREFIX } from "./engine/refs.ts";
import { redactRemoteUrl } from "./engine/credentials.ts";
import { REMOTE_PREFIX, type Remote } from "./engine/remotes.ts";
import { type CloneReport, type FetchReport, type PushReport, cloneFrom, fetchFrom, pushTo } from "./engine/sync.ts";
import { resolveRemoteLocation } from "./engine/transport.ts";
import { readTokenFile, startRepositoryServer, type TokenGrants } from "./engine/serve.ts";
import { normalizeRepoPath, type StatusReport, flattenTree } from "./engine/worktree.ts";
import { type ScanReport } from "./engine/instances.ts";
import type {
  CommandHandlerContext,
  CommandOverride,
  ExtensionApi,
} from "@unbrained/pm-cli/sdk/authoring";
import { createPmCliExpectedError, getSettingsPath, PmClient, readSettings, resolveAuthorIdentity, type GetResult, type ItemMetadata, type LinkedFile } from "@unbrained/pm-cli/sdk";

/** Preserve package error codes on the host's numeric-exit path without changing engine errors. */
export function withVcsCommandErrors(api: ExtensionApi): ExtensionApi {
  return {
    ...api,
    registerCommand(definition, override?: CommandOverride) {
      if (typeof definition === "string") return api.registerCommand(definition, override!);
      const run = definition.run;
      if (run === undefined) return api.registerCommand(definition);
      api.registerCommand({
        ...definition,
        async run(context) {
          try {
            return await run(context);
          } catch (error) {
            if (!(error instanceof VcsError) && !(error instanceof ObjectStoreError)) throw error;
            throw createPmCliExpectedError(error.message, {
              exitCode: error.exitCode,
              context: { code: error.code },
              cause: error,
            });
          }
        },
      });
    },
  };
}

/** Parse clone/fetch transfer bounds while preserving the legacy complete-history default. */
function transferOptions(context: CommandHandlerContext): HistoryOptions | undefined {
  const depth = context.options?.depth;
  const filter = context.options?.filter;
  if (depth === undefined && filter === undefined) return undefined;
  return historyOptions({ ...(depth === undefined ? {} : { depth: Number(depth) }), ...(filter === undefined ? {} : { filter: filter as "blob:none" }) });
}

/** Bounds accepted by both clone and fetch. */
const HISTORY_FLAGS = [
  { long: "--depth", value_name: "N", description: "Keep at most N generations from each advertised tip", value_type: "string" as const },
  { long: "--filter", value_name: "blob:none", description: "Transfer metadata and hydrate blob payloads on demand", value_type: "string" as const },
];

/** Omit empty conflict tables from ordinary output while retaining one row per unresolved unit. */
function conflictOutput(repository: Repository, tree: ObjectId, changeId: ObjectId): { conflicts?: readonly ConflictSummary[] } {
  const conflicts = summarizeConflicts(repository.objects, tree, changeId);
  return conflicts.length > 0 ? { conflicts } : {};
}

/** Envelope every command returns, carrying an explicit verdict. */
interface VcsEnvelope {
  readonly ok: boolean;
}

/**
 * Resolves the source working root from the host's portable workspace coordinates.
 *
 * @param context - The host-supplied command context.
 * @returns The source repository/workspace root, with the tracker as a legacy fallback.
 */
export function sourceWorkingRoot(context: CommandHandlerContext): string {
  return resolve(context.repo_root ?? context.source_workspace_root ?? context.pm_root);
}

/**
 * Finds the repository root containing a directory.
 *
 * Walks upward looking for the control directory, so a command works from any
 * subdirectory the way every other version control tool does. Stops at the
 * filesystem root rather than at the caller's start, because a repository
 * legitimately sits above the working directory.
 *
 * @param start - Directory to search upward from.
 * @returns The repository root, or null when none is found.
 */
export function findRepositoryRoot(start: string): string | null {
  let current = resolve(start);
  for (;;) {
    if (existsSync(join(current, CONTROL_DIRECTORY))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Opens the repository a command should act on.
 *
 * @param context - The host-supplied command context.
 * @returns The opened repository.
 * @throws VcsError When no repository contains the working directory.
 */
export function openRepository(context: CommandHandlerContext): Repository {
  const start = sourceWorkingRoot(context);
  const root = findRepositoryRoot(start);
  if (root === null) {
    throw new VcsError(
      "no_repository",
      `No pm-vcs repository contains ${start}.`,
      "Run `pm vcs init` to create one here, or run this command inside an existing repository.",
    );
  }
  return Repository.open(root, context.pm_root);
}

/** Return the host-bound SDK client, with a tracker-bound fallback for test and legacy hosts. */
export function pmClient(context: CommandHandlerContext): PmClient {
  return context.sdk?.client ?? new PmClient({
    pmRoot: context.pm_root,
    cwd: sourceWorkingRoot(context),
    noExtensions: true,
  });
}

/** Normalize an SDK projection that legitimately omits the linked-artifact group. */
export function linkedFiles(result: GetResult): readonly LinkedFile[] {
  return result.linked?.files ?? [];
}

/**
 * Reads a string option, treating a blank value as absent.
 *
 * @param options - The context's option bag, if the host supplied one.
 * @param name - Camel-cased option name.
 * @returns The trimmed value, or undefined when unset or blank.
 */
export function optionalString(options: Record<string, unknown> | undefined, name: string): string | undefined {
  const raw = options?.[name];
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Reads a positive integer option.
 *
 * @param options - The context's option bag.
 * @param name - Camel-cased option name.
 * @param fallback - Value to use when the option is absent.
 * @returns The parsed value.
 * @throws VcsError When the option is present but not a positive integer.
 */
export function positiveInteger(
  options: Record<string, unknown> | undefined,
  name: string,
  fallback: number,
): number {
  const raw = optionalString(options, name);
  if (raw === undefined) return fallback;
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new VcsError(
      "invalid_option",
      `--${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)} must be a positive integer, not "${raw}".`,
      "Pass a whole number greater than zero.",
    );
  }
  return Number(raw);
}

/**
 * Splits a comma-separated option into trimmed, non-empty parts.
 *
 * Comma-separated rather than a repeated flag because a repeated flag's arrival
 * shape is not something the host contract pins down, and a value silently
 * collapsing to its last occurrence is worse than an explicit separator.
 *
 * @param options - The context's option bag.
 * @param name - Camel-cased option name.
 * @returns The parts, empty when the option is absent.
 */
export function commaSeparated(options: Record<string, unknown> | undefined, name: string): string[] {
  const raw = optionalString(options, name);
  return raw === undefined ? [] : raw.split(",").map((part) => part.trim()).filter((part) => part.length > 0);
}

/** Split `Name <email>` in time that is proportional to its length, or return nothing for another form. */
function splitIdentity(identity: string): { name: string; email: string } | undefined {
  const at = identity.lastIndexOf("<"), email = identity.slice(at + 1, -1), name = identity.slice(0, Math.max(at, 0)).trimEnd();
  if (at < 0 || !identity.endsWith(">") || email === "" || email.includes(">") || /[\n\r\u2028\u2029]/.test(name)) return undefined;
  return { name, email };
}

/**
 * Resolves the author and returns a synchronous signature builder.
 *
 * Use SDK author precedence for a tracker. Preserve explicit authors and the
 * legacy fallback for standalone callers. The SDK treats a supplied blank
 * option as unknown, so pass it through unchanged.
 * Await this before opening a native repository or reading its mutable state.
 *
 * @param context - The host-supplied command context.
 * @returns A builder that takes the time of the native operation.
 */
export async function signatureFor(context: CommandHandlerContext): Promise<(now: Date) => Signature> {
  const declared = context.global?.author;
  let identity = declared?.trim() || "pm-vcs";
  if (context.pm_root.trim() && existsSync(getSettingsPath(context.pm_root))) {
    const resolved = resolveAuthorIdentity(declared, (await readSettings(context.pm_root)).author_default);
    identity = resolved.source === "unknown" ? "pm-vcs" : resolved.author;
  }
  // `Name <email>` when the author supplied one, otherwise a synthetic address
  // that still round-trips through the signature encoder.
  const parts = splitIdentity(identity);
  const name = parts ? parts.name : identity;
  const email = parts ? parts.email : `${identity.replace(/[^A-Za-z0-9._-]+/g, "-")}@pm-vcs.local`;
  return (now) => ({
    name,
    email,
    timestamp: now.getTime(),
    timezoneOffsetMinutes: -now.getTimezoneOffset(),
  });
}

/**
 * Parses a --listen address into a host and a port.
 *
 * Accepts `host:port` with an IPv4 or hostname host, and `[v6]:port` for a
 * literal IPv6 address. Port 0 is kept as written and the operating system
 * replaces it with an ephemeral port, which is also what makes a test's
 * listener collision-proof.
 *
 * @param listen - The address as typed, for example `127.0.0.1:0`.
 * @returns The host and port to bind.
 * @throws VcsError When the address is not host:port with a port from 0 to 65535.
 */
function parseListenAddress(listen: string): { host: string; port: number } {
  const match = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+):(\d+)$/.exec(listen);
  const port = match === null ? Number.NaN : Number(match[2]);
  if (match === null || !Number.isInteger(port) || port > 65535) {
    throw new VcsError(
      "invalid_option",
      `--listen accepts host:port with a port from 0 to 65535, not "${listen}".`,
      "Pass an address like 127.0.0.1:0 to bind an ephemeral loopback port, or host:port to bind a chosen one.",
    );
  }
  // An IPv6 literal in brackets keeps the brackets off the bind call, which
  // takes the bare address.
  return { host: match[1].startsWith("[") ? match[1].slice(1, -1) : match[1], port };
}

/**
 * Reads the tokens file a serve command authorizes with, or grants nothing.
 *
 * @param authPath - The path as typed, relative to the working root; null when
 *   the command was run without --auth, which serves every repository readable
 *   and refuses writes unless the operator passed the explicit open-writes flag.
 * @param workingRoot - Directory a relative path is resolved against.
 * @returns The grants, or null when serving without authorization.
 * @throws VcsError When the file cannot be read or holds no grant. An
 *   authorization file that is present but empty is refused rather than
 *   served as an open root, because the operator who wrote it meant to close
 *   the server, not to open it.
 */
function readServeGrants(authPath: string | undefined, workingRoot: string): TokenGrants | null {
  if (authPath === undefined) return null;
  let grants: TokenGrants;
  try {
    grants = readTokenFile(resolve(workingRoot, authPath));
  } catch (error) {
    // readTokenFile normalizes both filesystem and parser failures.
    const failure = error as ObjectStoreError;
    throw new VcsError(failure.code, failure.message, "Serve with a readable, well-formed tokens file, or without --auth.");
  }
  if (grants.isEmpty()) {
    throw new VcsError(
      "empty_auth_file",
      `The tokens file at ${authPath} grants no token access.`,
      "Add at least one {token, repository, access} entry, or serve without --auth.",
    );
  }
  return grants;
}

/**
 * Requires a positional argument.
 *
 * @param context - The host-supplied command context.
 * @param index - Zero-based position.
 * @param name - Argument name, for the error message.
 * @param remediation - What the caller should do instead.
 * @returns The trimmed value.
 * @throws VcsError When the argument is absent or blank.
 */
export function requiredArgument(
  context: CommandHandlerContext,
  index: number,
  name: string,
  remediation: string,
): string {
  const raw = context.args[index];
  if (raw === undefined || raw.trim() === "") {
    throw new VcsError("missing_argument", `${context.command} requires a ${name}.`, remediation);
  }
  return raw.trim();
}

/** Shape a ref list is reported in. */
export interface BranchListing {
  readonly name: string;
  readonly target: ObjectId;
  readonly current: boolean;
}

/**
 * Renders refs for output, marking which one HEAD is on.
 *
 * @param refs - The refs to render.
 * @param prefix - Prefix to strip from each name.
 * @param currentRef - The ref HEAD points at, when it points at one.
 * @returns The listing.
 */
function listing(refs: readonly RefEntry[], prefix: string, currentRef: string | null): BranchListing[] {
  return refs.map((ref) => ({
    name: ref.name.slice(prefix.length),
    target: ref.target,
    current: ref.name === currentRef,
  }));
}

/** One remote-tracking branch, and how far HEAD has moved from it. */
export interface RemoteBranchListing {
  /** The `<remote>/<branch>` shorthand, which is also what `resolve` accepts. */
  readonly name: string;
  /** What the remote's branch pointed at when it was last fetched. */
  readonly target: ObjectId;
  /** Commits HEAD has that the tracking ref does not; omitted for an unborn HEAD. */
  readonly ahead?: number;
  /** Commits the tracking ref has that HEAD does not; omitted for an unborn HEAD. */
  readonly behind?: number;
}

/**
 * Renders remote-tracking refs, each measured against HEAD.
 *
 * The counts are what turns a fetch into a decision. Without them a caller
 * learns it has to merge only by pushing and being refused, which costs a
 * round trip to a remote to discover something both sides already knew.
 *
 * An unborn HEAD has no commit to count from, so the two counts are left off
 * rather than reported as zero: "nothing to compare" and "identical" are
 * different answers, and a caller branching on `behind > 0` must not read the
 * first as the second.
 *
 * @param repository - Repository holding the objects the counts walk.
 * @param head - What HEAD resolves to, or null when it is unborn.
 * @returns One entry per remote-tracking ref, in ref-name order.
 */
function remoteListing(repository: Repository, head: ObjectId | null): RemoteBranchListing[] {
  // Walked once, not once per ref: HEAD's ancestry is the same set for every
  // comparison, and re-deriving it inside the loop would cost one full walk of
  // local history per remote branch.
  const fromHead = head === null ? null : reachable(repository.objects, head);
  return repository.refs.list(REMOTE_PREFIX).map((ref) => ({
    name: ref.name.slice(REMOTE_PREFIX.length),
    target: ref.target,
    ...(fromHead === null ? {} : divergence(repository.objects, fromHead, ref.target)),
  }));
}

/**
 * Registers every `pm vcs` command that operates on a pm-vcs repository.
 *
 * @param api - The host-supplied extension API.
 */
export function registerVcsCommands(api: ExtensionApi): void {
  registerCompositionCommands(api);
  registerForgeCommands(api);
  registerBisectCommands(api);
  registerSigningCommands(api);
  registerCheckpointCommands(api);
  registerTrackerAdmissionCommands(api);
  registerChangeBundleCommands(api);
  api.registerCommand({
    name: "vcs init",
    description:
      "Create a pm-vcs repository in the current project: a content-addressed object store, refs, an index and an operation log. Declares which paths hold structured records, so those merge field by field instead of line by line.",
    flags: [
      { long: "--branch", value_name: "name", description: `Name of the initial branch (default ${DEFAULT_BRANCH})`, value_type: "string" },
      {
        long: "--record-path",
        value_name: "globs",
        description: "Comma-separated globs for paths whose content is a structured record, for example '.agents/pm/**/*.toon'",
        value_type: "string",
      },
      {
        long: "--set-field",
        value_name: "pairs",
        description: `Comma-separated field:strategy pairs controlling how record fields merge; strategy is ${FIELD_STRATEGIES.join(", ")}`,
        value_type: "string",
      },
    ],
    run(context: CommandHandlerContext): VcsEnvelope & { repository: { root: string; branch: string; config: RepositoryConfig } } {
      const root = sourceWorkingRoot(context);
      const branch = optionalString(context.options, "branch") ?? DEFAULT_BRANCH;
      const fields: Record<string, FieldStrategy> = {};
      for (const pair of commaSeparated(context.options, "setField")) {
        const colon = pair.lastIndexOf(":");
        const strategy = colon === -1 ? "" : pair.slice(colon + 1);
        if (!(FIELD_STRATEGIES as readonly string[]).includes(strategy)) {
          throw new VcsError(
            "invalid_option",
            `--set-field entry "${pair}" does not name a strategy.`,
            `Use field:strategy, where strategy is ${FIELD_STRATEGIES.join(", ")}.`,
          );
        }
        const field = pair.slice(0, colon);
        if (field.length === 0) {
          throw new VcsError(
            "invalid_option",
            `--set-field entry "${pair}" names no field.`,
            "Use field:strategy, where field is the record field the strategy applies to.",
          );
        }
        fields[field] = strategy as FieldStrategy;
      }
      const recordPaths = commaSeparated(context.options, "recordPath");
      const config: RepositoryConfig = recordPaths.length === 0 && Object.keys(fields).length === 0
        ? DEFAULT_CONFIG
        : { recordPaths, recordPolicy: { fields } };
      const repository = Repository.init(root, branch, config);
      return { ok: true, repository: { root: repository.root, branch, config: repository.config } };
    },
  });

  api.registerCommand({
    name: "vcs status",
    description:
      "Report what is staged, what is changed but not staged, and what is untracked, as the three-way difference between HEAD, the index and the working tree.",
    run(context: CommandHandlerContext): VcsEnvelope & { status: StatusReport; head: string | null; branch: string | null } {
      const repository = openRepository(context);
      const head = repository.refs.readHead();
      return {
        ok: true,
        status: repository.status(),
        head: head.target,
        branch: head.kind === "branch" ? head.ref.slice(BRANCH_PREFIX.length) : null,
      };
    },
  });

  api.registerCommand({
    name: "vcs add",
    flags: [{ long: "--file-id", value_name: "id", value_type: "string", description: "Preserve this indexed FileId at one explicitly moved destination" }],
    description:
      "Stage files and folders, or everything when no path is given. A missing indexed file is staged as a deletion.",
    arguments: [{ name: "paths", description: "Files or folders to stage; omit to stage everything", required: false, variadic: true }],
    run(context: CommandHandlerContext): VcsEnvelope & ReturnType<Repository["stageReport"]> {
      const repository = openRepository(context);
      const fileId = optionalString(context.options, "fileId");
      if (context.options?.fileId !== undefined && !isFileId(fileId ?? "")) throw new ObjectStoreError("invalid_move_intent", "--file-id requires a complete 32-character lowercase hexadecimal FileId.");
      if (fileId !== undefined && context.args.length !== 1) throw new ObjectStoreError("invalid_move_intent", "Use --file-id with exactly one destination path.");
      return { ok: true, ...repository.stageReport(context.args, undefined, fileId === undefined ? [] : [{ fileId, path: context.args[0] }]) };
    },
  });

  api.registerCommand({
    name: "vcs commit",
    description: "Record the index as a commit on the current branch.",
    flags: [
      { long: "--message", value_name: "text", description: "Commit message", value_type: "string" },
      { long: "--allow-empty", description: "Record a commit even when nothing staged differs from HEAD", value_type: "boolean" },
      { long: "--item", value_name: "ids", description: "Comma-separated PM item ids to associate with this immutable change", value_type: "string" },
    ],
    async run(context: CommandHandlerContext): Promise<VcsEnvelope & { commit: ObjectId; items: readonly string[] }> {
      const signature = await signatureFor(context);
      const repository = openRepository(context);
      const message = optionalString(context.options, "message");
      if (message === undefined) {
        throw new VcsError(
          "missing_message",
          "pm vcs commit requires a message.",
          "Pass --message \"what changed and why\".",
        );
      }
      const items = commaSeparated(context.options, "item");
      for (const item of items) await pmClient(context).get(item, { fields: "id" });
      const now = new Date();
      const commit = repository.commit({
        // `optionalString` trims, so the message never arrives newline-terminated
        // and the terminator is always ours to add.
        message: `${message}\n`,
        author: signature(now),
        allowEmpty: context.options?.allowEmpty === true,
        items,
      }, now);
      return { ok: true, commit, items };
    },
  });

  api.registerCommand({
    name: "vcs explain",
    description: "Explain an immutable native change with opt-in tracker lenses and exact object citations (no Git required).",
    arguments: [{ name: "change", description: "Native revision (default HEAD)", required: false }],
    flags: [
      { long: "--lenses", value_name: "names", description: "Comma-separated lifecycle,dependency,evidence,policy; default ordinary provenance", value_type: "string" },
      { long: "--limit", value_name: "count", description: "Statements per page, 1..100 (default 20)", value_type: "string" },
      { long: "--offset", value_name: "count", description: "Nonnegative statement offset (default 0)", value_type: "string" },
    ],
    run(context: CommandHandlerContext): VcsEnvelope & ExplainedChange {
      const repository = openRepository(context);
      const revision = repository.resolve(context.args[0]?.trim() || "HEAD");
      const offset = optionalString(context.options, "offset") ?? "0";
      if (!/^(0|[1-9][0-9]*)$/.test(offset)) throw new VcsError("invalid_lens_page", "Invalid statement offset.", "Pass --offset with a nonnegative safe integer.");
      return { ok: true, ...explainChange(repository.objects, revision, {
        lenses: commaSeparated(context.options, "lenses") as TrackerLens[],
        limit: positiveInteger(context.options, "limit", 20), offset: Number(offset),
      }) };
    },
  });

  api.registerCommand({
    name: "vcs annotate",
    description: "Attribute text lines or structured scalar/list entries to stable native changes, following file identities across renames and copies.",
    arguments: [{ name: "path", description: "File in the selected change", required: true }],
    flags: [
      { long: "--at", value_name: "change", description: "Revision to annotate (default HEAD)", value_type: "string" },
      { long: "--full", description: "Print one text row per line instead of consecutive change groups", value_type: "boolean" },
    ],
    run(context: CommandHandlerContext): VcsEnvelope & { annotations: readonly AnnotationRow[] } {
      const repository = openRepository(context);
      const path = normalizeRepoPath(repository.root, requiredArgument(context, 0, "path", "Pass a tracked path."));
      return { ok: true, annotations: annotatePath(repository.objects, repository.resolve(optionalString(context.options, "at") ?? "HEAD"), path, context.options?.full === true) };
    },
  });

  api.registerCommand({
    name: "vcs trace",
    description: "Trace a logical file across moves, copies, edits and deletion using immutable file and change identities.",
    arguments: [{ name: "path-or-file-id", description: "Current or historical path, or a 32-hex FileId", required: true }],
    run(context: CommandHandlerContext): VcsEnvelope & { fileId: string; changes: readonly FileChangeTrace[] } {
      const repository = openRepository(context);
      const selector = requiredArgument(context, 0, "path-or-file-id", "Pass a repository-relative path or FileId.");
      const commitsNewestFirst = orderCommitsNewestFirst(repository.objects, repository.allReachable());
      const treeCache = new Map<ObjectId | null, ReturnType<typeof flattenTree>>();
      const fileId = resolveFileId(repository.objects, commitsNewestFirst, selector, treeCache);
      if (fileId === null) {
        throw new VcsError("unknown_file", `No identity is recorded for ${selector}.`, "Stage and commit the file with this pm-vcs version, or pass a known FileId.");
      }
      return { ok: true, fileId, changes: traceFile(repository.objects, commitsNewestFirst, fileId, treeCache) };
    },
  });

  api.registerCommand({
    name: "vcs items",
    description: "Resolve a native revision range to PM items explicitly associated with its commits or linked to files it changed.",
    arguments: [{ name: "from..to", description: "Native revision range (default: every commit reachable from HEAD)", required: false }],
    async run(context: CommandHandlerContext): Promise<VcsEnvelope & { commits: readonly ObjectId[]; items: readonly string[]; conflicts?: readonly ConflictSummary[] }> {
      const repository = openRepository(context);
      const range = context.args[0]?.trim();
      let history: Set<ObjectId>;
      let commits: Set<ObjectId>;
      if (range === undefined) {
        history = reachable(repository.objects, repository.resolve("HEAD"));
        commits = history;
      } else {
        const match = /^(.+)\.\.(.+)$/.exec(range);
        if (match === null) {
          throw new VcsError("invalid_range", `Native revision range ${range} is invalid.`, "Pass revisions as <from>..<to>, for example main..feature.");
        }
        history = reachable(repository.objects, repository.resolve(match[2] as string));
        const excluded = reachable(repository.objects, repository.resolve(match[1] as string));
        commits = new Set([...history].filter((commit) => !excluded.has(commit)));
      }
      const historyNewestFirst = orderCommitsNewestFirst(repository.objects, [...history]);
      const items = new Set<string>();
      for (const commitId of commits) {
        for (const item of readCommit(repository.objects, commitId).items ?? []) items.add(item);
      }
      const client = pmClient(context);
      const listed = await client.list({ status: "all", compact: false, full: true, noTruncate: true, strictRead: true });
      const treeCache = new Map<ObjectId | null, ReturnType<typeof flattenTree>>();
      for (const listedItem of listed.items as ItemMetadata[]) {
        for (const linked of listedItem.files ?? []) {
          const fileId = resolveFileId(repository.objects, historyNewestFirst, linked.path.replace(/^\.\//, ""), treeCache);
          if (fileId === null) continue;
          if (traceFile(repository.objects, historyNewestFirst, fileId, treeCache).some((trace) => commits.has(trace.commit))) {
            items.add(listedItem.id);
          }
        }
      }
      const conflicts = [...commits].flatMap((id) => {
        const commit = readCommit(repository.objects, id);
        return summarizeConflicts(repository.objects, commit.tree, effectiveChangeId(id, commit), treeCache);
      });
      for (const conflict of conflicts) if (conflict.item !== undefined) items.add(conflict.item);
      return {
        ok: true,
        ...(conflicts.length > 0 ? { conflicts } : {}),
        commits: [...commits].sort(compareByteOrder),
        items: [...items].sort(compareByteOrder),
      };
    },
  });

  api.registerCommand({
    name: "vcs files",
    description: "Resolve a PM item's linked arbitrary files to stable identities and native pm-vcs changes.",
    arguments: [{ name: "item-id", description: "PM item whose linked files should be traced", required: true }],
    async run(context: CommandHandlerContext): Promise<VcsEnvelope & { item: string; files: ReadonlyArray<{ path: string; fileId: string | null; changes: readonly FileChangeTrace[] }> }> {
      const repository = openRepository(context);
      const item = requiredArgument(context, 0, "item-id", "Pass the PM item whose file history you need.");
      const result = await pmClient(context).get(item, { full: true });
      const commitsNewestFirst = orderCommitsNewestFirst(repository.objects, repository.allReachable());
      const treeCache = new Map<ObjectId | null, ReturnType<typeof flattenTree>>();
      const files = linkedFiles(result).map((linked) => {
        const path = linked.path.replace(/^\.\//, "");
        const fileId = resolveFileId(repository.objects, commitsNewestFirst, path, treeCache);
        return { path, fileId, changes: fileId === null ? [] : traceFile(repository.objects, commitsNewestFirst, fileId, treeCache) };
      });
      return { ok: true, item, files };
    },
  });

  api.registerCommand({
    name: "vcs changes",
    description: "Report stable native change identities explicitly associated with a PM item or touching its linked files.",
    arguments: [{ name: "item-id", description: "PM item to resolve", required: true }],
    async run(context: CommandHandlerContext): Promise<VcsEnvelope & { item: string; changes: readonly ObjectId[] }> {
      const repository = openRepository(context);
      const item = requiredArgument(context, 0, "item-id", "Pass the PM item whose changes you need.");
      const result = await pmClient(context).get(item, { full: true });
      const commitsNewestFirst = orderCommitsNewestFirst(repository.objects, repository.allReachable());
      const changes = new Set<ObjectId>();
      for (const commitId of commitsNewestFirst) {
        const commit = readCommit(repository.objects, commitId);
        if (commit.items?.includes(item) === true) changes.add(effectiveChangeId(commitId, commit));
      }
      const treeCache = new Map<ObjectId | null, ReturnType<typeof flattenTree>>();
      for (const linked of linkedFiles(result)) {
        const fileId = resolveFileId(repository.objects, commitsNewestFirst, linked.path.replace(/^\.\//, ""), treeCache);
        if (fileId !== null) for (const trace of traceFile(repository.objects, commitsNewestFirst, fileId, treeCache)) changes.add(trace.changeId);
      }
      return { ok: true, item, changes: [...changes].sort(compareByteOrder) };
    },
  });

  api.registerCommand({
    name: "vcs log",
    description:
      "Walk first-parent history from a revision, newest first, so the output reads as the changes that landed on this branch rather than as every branch interleaved.",
    arguments: [{ name: "revision", description: "Where to start (default HEAD)", required: false }],
    flags: [
      { long: "--limit", value_name: "count", description: "Maximum commits to report (default 20)", value_type: "string" },
      { long: "--change-ids", description: "Include each commit's stable change id in the output", value_type: "boolean" },
    ],
    run(context: CommandHandlerContext): VcsEnvelope & {
      commits: ReadonlyArray<{ id: ObjectId; changeId?: ObjectId; message: string; author: string; at: string; parents: readonly ObjectId[]; conflicts?: readonly ConflictSummary[] }>;
    } {
      const repository = openRepository(context);
      const includeChangeIds = context.options?.changeIds === true;
      const entries = repository.log(context.args[0]?.trim() || "HEAD", positiveInteger(context.options, "limit", 20));
      return {
        ok: true,
        commits: entries.map((entry) => ({
          id: entry.id,
          // The change id is the stable identity a rebase or squash preserves;
          // including it only on request keeps the default output focused on
          // what landed and when.
          ...(includeChangeIds ? { changeId: entry.changeId } : {}),
          message: entry.commit.message.trimEnd(),
          author: `${entry.commit.author.name} <${entry.commit.author.email}>`,
          at: new Date(entry.commit.author.timestamp).toISOString(),
          parents: entry.commit.parents,
          ...conflictOutput(repository, entry.commit.tree, entry.changeId),
        })),
      };
    },
  });

  api.registerCommand({
    name: "vcs diff",
    description: "Unified diff between two revisions' trees. Defaults to comparing HEAD's parent with HEAD.",
    arguments: [
      { name: "from", description: "Left revision (default HEAD~ equivalent: HEAD's first parent)", required: false },
      { name: "to", description: "Right revision (default HEAD)", required: false },
    ],
    run(context: CommandHandlerContext): VcsEnvelope & { diff: string } {
      const repository = openRepository(context);
      // Positional order follows the declared arguments, `[from] [to]`. One
      // argument therefore means "this revision against HEAD" — reading a lone
      // argument as the *right* side instead would make `pm vcs diff main` show
      // main against its own parent, which is neither what the argument is named
      // nor what anyone would expect.
      // A blank argument is treated as absent, matching `vcs log`: a caller that
      // interpolated an empty variable meant "no revision", and resolving "" would
      // fail with a message about an unknown revision named nothing.
      const from = context.args[0]?.trim() || undefined;
      const to = context.args[1]?.trim() || "HEAD";
      // With no arguments at all there is no left side to name, so it defaults to
      // HEAD's first parent. A root commit has none; comparing HEAD with itself
      // yields an empty diff, which is the honest answer to "what changed here".
      const left = from ?? repository.log(to, 2)[1]?.id ?? to;
      return { ok: true, diff: repository.diff(left, to) };
    },
  });

  api.registerCommand({
    name: "vcs branch",
    description:
      "List branches, or create one at a revision, or delete one. Listing with --remotes adds the branches the last fetch recorded for every remote, each with how far HEAD is ahead of and behind it, so a push that would be refused is visible before it is attempted.",
    arguments: [{ name: "name", description: "Branch to create or delete; omit to list", required: false }],
    flags: [
      { long: "--at", value_name: "revision", description: "Where a created branch should point (default HEAD)", value_type: "string" },
      { long: "--delete", description: "Delete the named branch instead of creating it", value_type: "boolean" },
      {
        long: "--remotes",
        description: "Also list remote-tracking branches, with how far HEAD is ahead of and behind each",
        value_type: "boolean",
      },
    ],
    run(
      context: CommandHandlerContext,
    ): VcsEnvelope & {
      branches?: BranchListing[];
      remoteBranches?: RemoteBranchListing[];
      created?: ObjectId;
      deleted?: string;
    } {
      const repository = openRepository(context);
      const name = context.args[0]?.trim();
      const head = repository.refs.readHead();
      if (name === undefined || name === "") {
        return {
          ok: true,
          branches: listing(
            repository.refs.list(BRANCH_PREFIX),
            BRANCH_PREFIX,
            head.kind === "branch" ? head.ref : null,
          ),
          ...(context.options?.remotes === true
            ? { remoteBranches: remoteListing(repository, repository.refs.resolveHead()) }
            : {}),
        };
      }
      const now = new Date();
      if (context.options?.delete === true) {
        repository.deleteBranch(name, now);
        return { ok: true, deleted: name };
      }
      return {
        ok: true,
        created: repository.createBranch(name, optionalString(context.options, "at") ?? "HEAD", now),
      };
    },
  });

  api.registerCommand({
    name: "vcs switch",
    description:
      "Move HEAD to a branch, or to any revision with HEAD detached, and update the working tree. Refuses before writing anything when the switch would overwrite uncommitted changes.",
    arguments: [{ name: "revision", description: "Branch or revision to switch to", required: true }],
    run(context: CommandHandlerContext): VcsEnvelope & { head: ObjectId } {
      const repository = openRepository(context);
      const revision = requiredArgument(context, 0, "revision", "Pass a branch name or a commit id.");
      return { ok: true, head: repository.switchTo(revision, new Date()) };
    },
  });

  api.registerCommand({
    name: "vcs resolve",
    description: "Resolve selected units and automatically rebase descendants of --at, preserving their own edits as conflicts.",
    arguments: [{ name: "path", description: "Tracked conflicted path", required: true }],
    flags: [
      { long: "--at", value_name: "change", description: "Conflicted ancestor to resolve (default HEAD)", value_type: "string" },
      { long: "--field", value_name: "name", description: "Resolve one structured field", value_type: "string" },
      { long: "--take", value_name: "side", description: "Select ours, theirs or base", value_type: "string" },
      { long: "--value", value_name: "value", description: "Replacement JSON value, or plain string", value_type: "string" },
    ],
    async run(context: CommandHandlerContext): Promise<VcsEnvelope & { commit: ObjectId; resolved: ConflictSummary[] }> {
      const signature = await signatureFor(context);
      const repository = openRepository(context);
      const take = optionalString(context.options, "take");
      const rawValue = context.options?.value;
      const supplied = typeof rawValue === "string" ? rawValue : undefined;
      if ((take === undefined) === (supplied === undefined) || (take !== undefined && !["ours", "theirs", "base"].includes(take))) {
        throw new VcsError("invalid_resolution", "Choose exactly one resolution.", "Pass --take ours|theirs|base or --value <value>.");
      }
      let value: unknown = supplied;
      if (supplied !== undefined) { try { value = JSON.parse(supplied); } catch { /* Plain strings are valid replacement values. */ } }
      const field = context.options?.field;
      const selection: ResolutionOptions = { ...(typeof field === "string" ? { field } : {}),
        ...(take === undefined ? { value: decodeRecord(Buffer.from(JSON.stringify({ value }), "utf8")).value }
          : { take: take as "ours" | "theirs" | "base" }) };
      const path = requiredArgument(context, 0, "path", "Pass a conflicted path.");
      const at = optionalString(context.options, "at");
      const resolved = summarizeConflicts(repository.objects, readCommit(repository.objects, repository.resolve(at ?? "HEAD")).tree)
        .filter((row) => row.path === normalizeRepoPath(repository.root, path) && (selection.field === undefined || row.unit === selection.field));
      const commit = repository.resolveConflicts(path, selection,
        { message: "Resolve recorded conflicts", author: signature(new Date()) }, new Date(), at);
      return { ok: true, commit, resolved };
    },
  });

  api.registerCommand({
    name: "vcs merge",
    description:
      "Merge a revision into HEAD. Fast-forwards when there is nothing to reconcile; otherwise merges every path three-way against a correctly computed merge base, per field for record paths and by diff3 for everything else. With --record-conflicts, field and hunk disagreements become committed data. In the default mode a merge that leaves conflict markers in any file does not commit: it writes the merged tree to the working tree, records in-progress merge state, and waits for `--continue` or `--abort`.",
    arguments: [{ name: "revision", description: "Revision to merge into HEAD (omit with --continue / --abort)", required: false }],
    flags: [
      { long: "--message", value_name: "text", description: "Message for the merge commit", value_type: "string" },
      { long: "--record-conflicts", description: "Commit field and text disagreements as first-class conflict objects and continue working", value_type: "boolean" },
      { long: "--fail-on-conflict", description: "Exit non-zero when the merge leaves any conflict", value_type: "boolean" },
      { long: "--continue", description: "Complete an in-progress merge after resolving and staging the conflicted paths", value_type: "boolean" },
      { long: "--abort", description: "Abandon an in-progress merge and restore the working tree to where HEAD was before it", value_type: "boolean" },
    ],
    async run(context: CommandHandlerContext): Promise<VcsEnvelope & ({ merge: MergeReport } | { aborted: { ours: string; theirs?: string; revision?: string } })> {
      const signature = context.options?.abort !== true && context.options?.continue !== true
        ? await signatureFor(context) : undefined;
      const repository = openRepository(context);
      const now = new Date();
      // `--abort` is checked before `--continue` below, so passing both would
      // silently abort and discard the resolutions the caller staged for the
      // continue — data loss from a flag combination plausibly typed by mistake.
      // Reject the combination before either branch runs, naming both flags.
      if (context.options?.abort === true && context.options?.continue === true) {
        throw new VcsError(
          "conflicting_options",
          "pm vcs merge cannot combine --continue and --abort.",
          "Pass either --continue to complete the merge or --abort to abandon it, not both.",
        );
      }
      if (context.options?.abort === true) {
        return { ok: true, aborted: repository.mergeAbort(now) };
      }
      if (context.options?.continue === true) {
        return { ok: true, merge: repository.mergeContinue(now) };
      }
      const revision = requiredArgument(context, 0, "revision", "Pass the branch or commit you intend to merge, or use --continue / --abort to finish or abandon an in-progress merge.");
      if (context.options?.recordConflicts === true && context.options?.failOnConflict === true) throw new VcsError("invalid_merge_mode", "Conflicting merge modes.", "Choose --record-conflicts or --fail-on-conflict.");
      const message = optionalString(context.options, "message") ?? `Merge ${revision}`;
      const merge = repository.merge(revision, {
        recordConflicts: context.options?.recordConflicts === true,
        // `optionalString` trims and the default is a literal, so the message
        // never arrives newline-terminated.
        message: `${message}\n`,
        author: signature!(now),
      }, now);
      // A conflicted merge no longer commits: it leaves the merged tree in the
      // working tree and persists merge state for `--continue` / `--abort`. The
      // gate therefore throws after the repository is already in a safe,
      // inspectable state, and its remediation points at the two commands that
      // actually finish or abandon a stopped merge rather than at a plain commit
      // that would now refuse.
      if (!merge.clean && context.options?.failOnConflict === true) {
        throw new VcsError(
          "merge_conflicts",
          `Merging ${revision} left ${merge.conflicts.length} conflict(s): `
          + merge.conflicts.map((conflict) => (
            conflict.fields ? `${conflict.path} (${conflict.fields.join(", ")})` : conflict.path
          )).join(", "),
          "Resolve the listed paths, stage them with `pm vcs add`, and run `pm vcs merge --continue`; or run `pm vcs merge --abort` to abandon the merge.",
        );
      }
      return { ok: context.options?.recordConflicts === true || merge.clean, merge };
    },
  });

  api.registerCommand({
    name: "vcs undo",
    description:
      "Reverse a recorded operation, restoring every ref it moved and re-materializing the working tree. Undo restores refs; payloads erased by vcs obliterate cannot be restored.",
    flags: [{ long: "--operation", value_name: "number", description: "Which operation to reverse (default the most recent)", value_type: "string" }],
    run(context: CommandHandlerContext): VcsEnvelope & { undo: Operation } {
      const repository = openRepository(context);
      const requested = optionalString(context.options, "operation");
      return {
        ok: true,
        undo: repository.undo(requested === undefined ? null : positiveInteger(context.options, "operation", 1), new Date()),
      };
    },
  });

  api.registerCommand({
    name: "vcs oplog",
    description: "List recorded operations, newest first, with the refs each one moved and where they moved from.",
    flags: [{ long: "--limit", value_name: "count", description: "Maximum operations to report (default 20)", value_type: "string" }],
    run(context: CommandHandlerContext): VcsEnvelope & { operations: readonly Operation[] } {
      const repository = openRepository(context);
      const limit = positiveInteger(context.options, "limit", 20);
      return { ok: true, operations: repository.operations.read().reverse().slice(0, limit) };
    },
  });

  api.registerCommand({
    name: "vcs export",
    description:
      "Write refs and their history to a bundle file: one text file carrying every object the refs reach, which another repository can import to reproduce identical commit ids.",
    arguments: [{ name: "file", description: "Bundle file to write", required: true }],
    flags: [
      { long: "--ref", value_name: "names", description: "Comma-separated full ref names to export (default every branch and tag)", value_type: "string" },
      { long: "--since", value_name: "revisions", description: "Comma-separated revisions the receiver already has, excluded from the bundle and recorded as prerequisites", value_type: "string" },
    ],
    run(context: CommandHandlerContext): VcsEnvelope & { bundle: { file: string; bytes: number } } {
      const repository = openRepository(context);
      const file = resolve(requiredArgument(context, 0, "file", "Pass the path to write the bundle to."));
      const bytes = writeBundleFile(repository, file, () => exportBundle(
        repository.objects,
        repository.refs,
        commaSeparated(context.options, "ref"),
        commaSeparated(context.options, "since").map((revision) => repository.resolve(revision)),
      ));
      return { ok: true, bundle: { file, bytes } };
    },
  });

  api.registerCommand({
    name: "vcs import",
    description:
      "Import a bundle. Every object is verified against its own id before being stored, and a bundle depending on absent history fails whole rather than leaving commits whose parents are missing.",
    arguments: [{ name: "file", description: "Bundle file to import", required: true }],
    run(context: CommandHandlerContext): VcsEnvelope & { import: ImportReport } {
      const repository = openRepository(context);
      const file = resolve(requiredArgument(context, 0, "file", "Pass the path of the bundle to import."));
      return { ok: true, import: importBundle(repository.objects, repository.refs, readBundle(file)) };
    },
  });

  api.registerCommand({
    name: "vcs remote",
    description:
      "List the repositories this one exchanges history with, add one, or remove one. A remote is local knowledge, not part of the history, so adding one changes nothing another clone will ever see.",
    arguments: [
      { name: "name", description: "Remote to add or remove; omit to list", required: false },
      { name: "url", description: "Where it lives: a filesystem path, file: URL or HTTP(S) URL", required: false, variadic: true },
    ],
    flags: [{ long: "--remove", description: "Remove the named remote instead of adding one", value_type: "boolean" }],
    run(context: CommandHandlerContext): VcsEnvelope & { remotes?: readonly Remote[]; added?: Remote; removed?: string } {
      const repository = openRepository(context);
      // `remote add <name> <url>` is an alias for `remote <name> <url>`, but only
      // in that exact three-argument shape: a remote may itself be named "add",
      // and `remote add --remove` or `remote add <url>` must still address it.
      const remoteArgs = context.options?.remove !== true && context.args[0] === "add" && context.args.length === 3
        ? context.args.slice(1) : context.args;
      const name = remoteArgs[0]?.trim();
      if (name === undefined || name === "") return { ok: true, remotes: repository.remotes.list() };
      if (context.options?.remove === true) {
        repository.remotes.remove(name);
        return { ok: true, removed: name };
      }
      const url = remoteArgs[1]?.trim();
      if (url === undefined || url === "") {
        throw new VcsError(
          "missing_remote_url",
          `Adding the remote ${name} needs a location.`,
          "Pass a filesystem path, file: URL or HTTP(S) URL as the second argument, or add --remove to delete the remote.",
        );
      }
      // Resolved before it is stored, for the same reason `clone` resolves: the
      // value persists, and a relative one names a different directory depending
      // on where it is read from. `fetch` would later resolve it against the
      // repository root while the agent typed it against the working root. This
      // is also where an unsupported scheme is refused -- otherwise `https://…`
      // is accepted here and fails at the first fetch, naming the fetch.
      return { ok: true, added: repository.remotes.add(name, resolveRemoteLocation(url, sourceWorkingRoot(context))) };
    },
  });

  api.registerCommand({
    name: "vcs fetch",
    description:
      "Bring a remote's branches onto tracking refs under refs/remotes/, transferring only the objects this repository is missing. No local branch is touched, so a fetch can never discard work that has not been pushed.",
    arguments: [{ name: "remote", description: "Remote to fetch from (default origin)", required: false }],
    flags: HISTORY_FLAGS,
    async run(context: CommandHandlerContext): Promise<VcsEnvelope & { fetch: FetchReport }> {
      const repository = openRepository(context);
      const remote = context.args[0]?.trim();
      return {
        ok: true,
        fetch: await fetchFrom(repository, remote === undefined || remote === "" ? "origin" : remote, new Date(), undefined, transferOptions(context)),
      };
    },
  });

  api.registerCommand({
    name: "vcs lease",
    description: "Explicitly acquire, renew, release, break or inspect a receiver-owned stable FileId publication lease. Acquired fencing proofs are saved privately for push.",
    arguments: [
      { name: "action", description: "acquire, renew, release, break or inspect", required: true },
      { name: "file-id", description: "Stable FileId shown by vcs trace", required: true },
      { name: "remote", description: "Configured receiver (default origin)", required: false },
    ],
    flags: [
      { long: "--refs", value_name: "refs", description: "Comma-separated full ref scopes for acquisition", value_type: "string" },
      { long: "--ttl-ms", value_name: "milliseconds", description: "Lifetime for acquisition or renewal, up to one day (default 300000)", value_type: "string" },
      { long: "--fence", value_name: "token", description: "Explicit fencing proof; otherwise use the saved generation", value_type: "string" },
    ],
    async run(context: CommandHandlerContext) {
      const action = context.args[0];
      if (!["acquire", "renew", "release", "break", "inspect"].includes(action)) throw new VcsError("invalid_lease_action", "Unknown lease action.", "Use acquire, renew, release, break or inspect.");
      return { ok: true, lease: await changeRemoteLease(openRepository(context), context.args[2]?.trim() || "origin", {
        action: action as LeaseRequest["action"], fileId: context.args[1], refs: commaSeparated(context.options, "refs"),
        ttlMs: positiveInteger(context.options, "ttlMs", 300_000), token: optionalString(context.options, "fence"),
      }) };
    },
  });

  api.registerCommand({
    name: "vcs push",
    description:
      "Send local branches to a remote. A move that is not a fast-forward is refused, because it would discard commits the remote has and this repository has not seen; every ref lands as a compare-and-swap so a concurrent pusher cannot be overwritten.",
    arguments: [{ name: "remote", description: "Remote to push to (default origin)", required: false }],
    flags: [
      { long: "--branch", value_name: "names", description: "Comma-separated branches to push (default the branch HEAD is on)", value_type: "string" },
      { long: "--force", description: "Allow a push that discards commits the remote has", value_type: "boolean" },
    ],
    async run(context: CommandHandlerContext): Promise<VcsEnvelope & { push: PushReport }> {
      const repository = openRepository(context);
      const remote = context.args[0]?.trim();
      return {
        ok: true,
        push: await pushTo(
          repository,
          remote === undefined || remote === "" ? "origin" : remote,
          commaSeparated(context.options, "branch"),
          context.options?.force === true,
          new Date(),
        ),
      };
    },
  });

  api.registerCommand({
    name: "vcs clone",
    description:
      "Create a repository from another one: adopt its record configuration, fetch every branch onto tracking refs, and check out the branch its HEAD names. The configuration is adopted first, so the clone stores and merges the same paths the same way rather than treating records as plain text.",
    arguments: [
      { name: "url", description: "Where to clone from: a filesystem path, file: URL or HTTP(S) URL", required: true },
      { name: "directory", description: "Where to put the clone (default a directory named after the source)", required: false },
    ],
    flags: [...HISTORY_FLAGS, { long: "--remote", value_name: "name", description: "Name to register the source under (default origin)", value_type: "string" }],
    async run(context: CommandHandlerContext): Promise<VcsEnvelope & { clone: CloneReport }> {
      const url = requiredArgument(context, 0, "url", "Pass the path, file: URL or http: URL of the repository to clone.");
      const requested = context.args[1]?.trim();
      // One base for both sides of the command. Resolving the destination against
      // the working root while the source resolved against `process.cwd()` would
      // read `../source` and write `./clone` from two different directories
      // whenever the two differ, which is exactly when `--path` was passed.
      const workingRoot = sourceWorkingRoot(context);
      const destination = requested === undefined || requested === ""
        ? resolve(workingRoot, defaultCloneDirectory(url))
        : resolve(workingRoot, requested);
      return {
        ok: true,
        clone: await cloneFrom(url, destination, new Date(), optionalString(context.options, "remote") ?? "origin", workingRoot, undefined, transferOptions(context)),
      };
    },
  });

  api.registerCommand({
    name: "vcs serve",
    description:
      "Serve the repositories under one root over HTTP, so clone, fetch and push reach them exactly as they reach a file remote: same capability negotiation, same fast-forward rules, same compare-and-swap publication. The command keeps running until its process is stopped; pass --auth with a tokens file to scope bearer tokens to repositories, and use PM_VCS_TOKEN or PM_VCS_TOKEN_<REMOTE> for the client credential. Without --auth the server answers reads only — no cross-site page or unauthenticated process can push — unless --allow-unauthenticated-writes explicitly reopens writes; it also refuses requests that carry a browser's Origin header, whose Host is not the bound address, or whose content type is not JSON on a mutating endpoint.",
    flags: [
      { long: "--listen", value_name: "host:port", description: "Address to bind (default 127.0.0.1:0, an ephemeral loopback port)", value_type: "string" },
      { long: "--root", value_name: "dir", description: "Repository directory or parent of repositories (default the working root)", value_type: "string" },
      { long: "--auth", value_name: "tokens-file", description: "JSON array of {token, repository, access} bearer grants; omit to serve every repository readable, with writes refused unless --allow-unauthenticated-writes is also given", value_type: "string" },
      { long: "--allow-unauthenticated-writes", description: "With no --auth, also accept pushes and uploads without a token; the default is read-only", value_type: "boolean" },
    ],
    async run(context: CommandHandlerContext): Promise<VcsEnvelope & { serve: { host: string; port: number; root: string; requiresAuth: boolean } }> {
      const workingRoot = sourceWorkingRoot(context);
      const listen = parseListenAddress(optionalString(context.options, "listen") ?? "127.0.0.1:0");
      const root = resolve(workingRoot, optionalString(context.options, "root") ?? ".");
      const grants = readServeGrants(optionalString(context.options, "auth"), workingRoot);
      try {
        const handle = await startRepositoryServer({ root, host: listen.host, port: listen.port, grants, unauthenticatedWrites: context.options?.allowUnauthenticatedWrites === true });
        // The command's process stays alive because the server is listening: the
        // returned envelope names the bound address, and stopping the process
        // stops the server.
        return { ok: true, serve: { host: handle.host, port: handle.port, root, requiresAuth: grants !== null } };
      } catch (error) {
        if (!(error instanceof ObjectStoreError)) throw error;
        throw new VcsError(error.code, error.message, "Pass a directory of repositories with --root.");
      }
    },
  });

  api.registerCommand({
    name: "vcs tag",
    description: "List tags, or create one at a revision.",
    arguments: [{ name: "name", description: "Tag to create; omit to list", required: false }],
    flags: [{ long: "--at", value_name: "revision", description: "Where the tag should point (default HEAD)", value_type: "string" }],
    run(context: CommandHandlerContext): VcsEnvelope & { tags?: BranchListing[]; created?: ObjectId } {
      const repository = openRepository(context);
      const name = context.args[0]?.trim();
      if (name === undefined || name === "") {
        return { ok: true, tags: listing(repository.refs.list(TAG_PREFIX), TAG_PREFIX, null) };
      }
      const target = repository.resolve(optionalString(context.options, "at") ?? "HEAD");
      repository.refs.compareAndSwap(`${TAG_PREFIX}${name}`, null, target);
      return { ok: true, created: target };
    },
  });

  api.registerCommand({
    name: "vcs describe",
    description: "Replace one commit's message, preserving its change id and replaying every descendant so no branch is orphaned.",
    arguments: [{ name: "revision", description: "The commit to reword", required: true }],
    flags: [{ long: "--message", value_name: "text", description: "The new commit message", value_type: "string" }],
    async run(context: CommandHandlerContext): Promise<VcsEnvelope & { head: ObjectId | null }> {
      const describeSignature = await signatureFor(context);
      const repository = openRepository(context);
      const revision = requiredArgument(context, 0, "revision", "Pass the commit to describe, for example HEAD or a commit id.");
      const message = optionalString(context.options, "message");
      if (message === undefined) {
        throw new VcsError("missing_message", "pm vcs describe requires a message.", 'Pass --message "the new message".');
      }
      const now = new Date();
      return { ok: true, head: repository.describe(revision, `${message}\n`, describeSignature(now), now) };
    },
  });

  api.registerCommand({
    name: "vcs rebase",
    description: "Replay source's side of the divergence onto another revision, merging per field for records and preserving change ids across the replay.",
    arguments: [{ name: "source", description: "The tip whose commits are replayed", required: true }],
    flags: [{ long: "--onto", value_name: "revision", description: "The tip the range is replayed onto", value_type: "string" }],
    async run(context: CommandHandlerContext): Promise<VcsEnvelope & ReturnType<Repository["rebaseReport"]>> {
      const signature = await signatureFor(context);
      const repository = openRepository(context);
      const source = requiredArgument(context, 0, "source", "Pass the branch or commit whose commits should be replayed.");
      const onto = optionalString(context.options, "onto");
      if (onto === undefined) {
        throw new VcsError("missing_argument", "pm vcs rebase requires --onto.", "Pass --onto <revision> naming where the range should land.");
      }
      const now = new Date();
      return { ok: true, ...repository.rebaseReport(source, onto, signature(now), now) };
    },
  });

  api.registerCommand({
    name: "vcs squash",
    description: "Fold a commit into its first parent. The survivor carries the combined tree and both messages joined by a blank line, and keeps the parent's change id.",
    arguments: [{ name: "revision", description: "The commit to fold into its first parent", required: true }],
    async run(context: CommandHandlerContext): Promise<VcsEnvelope & { head: ObjectId | null }> {
      const squashSignature = await signatureFor(context);
      const repository = openRepository(context);
      const revision = requiredArgument(context, 0, "revision", "Pass the commit to squash into its first parent.");
      const now = new Date();
      return { ok: true, head: repository.squash(revision, squashSignature(now), now) };
    },
  });

  api.registerCommand({
    name: "vcs split",
    description: "Replace one commit with two: the first carrying only the changes to the named paths, the second the rest. Refuses when either side would be empty.",
    arguments: [
      { name: "revision", description: "The commit to split", required: true },
      { name: "paths", description: "Glob patterns for the paths the first half should carry", required: false, variadic: true },
    ],
    async run(context: CommandHandlerContext): Promise<VcsEnvelope & { head: ObjectId | null }> {
      const splitSignature = await signatureFor(context);
      const repository = openRepository(context);
      const revision = requiredArgument(context, 0, "revision", "Pass the commit to split.");
      const patterns = context.args.slice(1).map((arg) => arg.trim()).filter((arg) => arg.length > 0);
      if (patterns.length === 0) {
        throw new VcsError("missing_argument", "pm vcs split needs at least one path.", "Pass the paths the first half should carry, e.g. `pm vcs split HEAD src/**`.");
      }
      const now = new Date();
      return { ok: true, head: repository.split(revision, patterns, splitSignature(now), now) };
    },
  });

  api.registerCommand({
    name: "vcs cherry-pick",
    description: "Apply one commit's change onto HEAD as a new commit with a new change id and the original's message preserved.",
    arguments: [{ name: "revision", description: "The commit whose change to apply", required: true }],
    async run(context: CommandHandlerContext): Promise<VcsEnvelope & ReturnType<Repository["cherryPickReport"]>> {
      const signature = await signatureFor(context);
      const repository = openRepository(context);
      const revision = requiredArgument(context, 0, "revision", "Pass the commit whose change should be applied.");
      const now = new Date();
      return { ok: true, ...repository.cherryPickReport(revision, signature(now), now) };
    },
  });

  api.registerCommand({
    name: "vcs revert",
    description: "Apply the inverse of one commit's change onto HEAD as a new commit, refusing cleanly when the inverse does not apply.",
    arguments: [{ name: "revision", description: "The commit to revert", required: true }],
    flags: [{ long: "--message", value_name: "text", description: "Message for the revert commit (default a generated one)", value_type: "string" }],
    async run(context: CommandHandlerContext): Promise<VcsEnvelope & ReturnType<Repository["revertReport"]>> {
      const revertSignature = await signatureFor(context);
      const repository = openRepository(context);
      const revision = requiredArgument(context, 0, "revision", "Pass the commit to revert.");
      const now = new Date();
      const id = repository.resolve(revision);
      const firstLine = readCommit(repository.objects, id).message.trimEnd().split("\n")[0];
      const message = optionalString(context.options, "message") ?? `Revert ${id.slice(0, 12)}: ${firstLine}`;
      return { ok: true, ...repository.revertReport(revision, `${message}\n`, revertSignature(now), now) };
    },
  });

  api.registerCommand({
    name: "vcs reset",
    description: "Move HEAD to a revision. --mode soft moves only the branch; mixed also rewrites the index; hard also rewrites the working tree. Undo restores refs; obliterated payloads remain unavailable.",
    arguments: [{ name: "revision", description: "Where HEAD should move", required: true }],
    flags: [{ long: "--mode", value_name: "mode", description: "How far to reset: soft, mixed or hard (default mixed)", value_type: "string" }],
    run(context: CommandHandlerContext): VcsEnvelope & { head: ObjectId } {
      const repository = openRepository(context);
      const revision = requiredArgument(context, 0, "revision", "Pass the revision to reset to.");
      const requested = optionalString(context.options, "mode");
      const mode: ResetMode = requested === "soft" || requested === "hard" ? requested : "mixed";
      if (requested !== undefined && mode !== requested) {
        throw new VcsError("invalid_option", `--mode accepts soft, mixed or hard, not "${requested}".`, "Pass --mode soft, --mode mixed or --mode hard.");
      }
      const now = new Date();
      return { ok: true, head: repository.reset(revision, mode, now) };
    },
  });

  api.registerCommand({
    name: "vcs restore",
    description: "Restore files and folders in the index and working tree. A lone path restores from HEAD. A lone revision restores the paths it carries.",
    arguments: [
      { name: "revision-or-path", description: "A revision to restore from, or a single path to restore from HEAD", required: true },
      { name: "paths", description: "Files or folders to restore from the given revision", required: false, variadic: true },
    ],
    run(context: CommandHandlerContext): VcsEnvelope & { restored: readonly string[] } {
      const repository = openRepository(context);
      const [revision, ...explicit] = context.args;
      if (revision === undefined || revision.trim() === "") throw new VcsError("missing_argument", "vcs restore requires a revision.", "Pass the revision to restore from.");
      if (explicit.length > 0) return { ok: true, restored: repository.restore(explicit, revision.trim()) };
      let commit: ObjectId;
      try {
        commit = repository.resolve(revision);
      } catch (error) {
        if (!(error instanceof ObjectStoreError) || error.code !== "unknown_revision") throw error;
        return { ok: true, restored: repository.restore([revision]) };
      }
      return { ok: true, restored: repository.restore(undefined, commit) };
    },
  });

  api.registerCommand({
    name: "vcs show",
    description: "Show a commit's metadata, including its change id, and the unified diff of its change against its first parent.",
    arguments: [{ name: "revision", description: "The commit to show (default HEAD)", required: false }],
    run(context: CommandHandlerContext): VcsEnvelope & {
      commit: {
        id: ObjectId;
        changeId: ObjectId;
        tree: ObjectId;
        parents: readonly ObjectId[];
        author: string;
        committer: string;
        at: string;
        message: string;
      };
      diff: string;
      conflicts?: readonly ConflictSummary[];
    } {
      const repository = openRepository(context);
      const revision = context.args[0]?.trim() || "HEAD";
      const id = repository.resolve(revision);
      const commit = readCommit(repository.objects, id);
      const parent = commit.parents[0];
      return {
        ok: true,
        ...conflictOutput(repository, commit.tree, effectiveChangeId(id, commit)),
        commit: {
          id,
          changeId: effectiveChangeId(id, commit),
          tree: commit.tree,
          parents: commit.parents,
          author: `${commit.author.name} <${commit.author.email}>`,
          committer: `${commit.committer.name} <${commit.committer.email}>`,
          at: new Date(commit.author.timestamp).toISOString(),
          message: commit.message.trimEnd(),
        },
        diff: parent === undefined ? "" : repository.diff(parent, id),
      };
    },
  });

  api.registerCommand({
    name: "vcs compact",
    description: "Compact loose objects into bounded indexed packs under the shared writer lease. Object identities, range reads and retention roots remain unchanged.",
    run(context: CommandHandlerContext): VcsEnvelope & { compact: PackReport } {
      return { ok: true, compact: openRepository(context).objects.compact() };
    },
  });

  api.registerCommand({
    name: "vcs gc",
    description: "Report unreachable objects; --apply collects them under the shared writer lock. Refs, the entire operation log, staged sparse instances, uploads, pending native publications and active publication leases retain objects.",
    flags: [{ long: "--apply", description: "Delete the unreachable objects after a fresh locked plan", value_type: "boolean" }],
    run(context: CommandHandlerContext): VcsEnvelope & { gc: GcReport } {
      return { ok: true, gc: collectGarbage(openRepository(context), context.options?.apply === true) };
    },
  });

  api.registerCommand({
    name: "vcs verify",
    description:
      "Re-read every object reachable from any ref and check it against its own id. A content-addressed store's one unacceptable failure is returning altered content silently, so this makes that detectable on demand.",
    flags: [{ long: "--signatures", value_type: "boolean", description: "Report every reachable change signature against current receiver policy" }],
    run(context: CommandHandlerContext): VcsEnvelope & { verified: number; corrupt: readonly string[]; signatures?: readonly ChangeSignatureResult[] } {
      const repository = openRepository(context);
      const result = repository.verify();
      const failures = [...result.missing, ...result.corrupt];
      if (result.verification.status === "unverified" || failures.length > 0) {
        throw new VcsError("corrupt_objects", `unverified: integrity/${result.verification.bound ?? "decode_error"}; ${failures.length} reachable objects did not verify: ${failures.join("; ")}.`,
          "Repair missing or corrupt history from a trusted peer; incomplete erasure requires authorized cleanup.");
      }
      if (context.options?.signatures === true) {
        const policy = readTrustedKeys(repository.instanceLink?.controlDirectory ?? repository.controlDirectory) ?? EMPTY_TRUST;
        const now = Date.now();
        const signatures = repository.allReachable().map(id => verifyChangeSignature(id, readCommit(repository.objects, id), policy, now));
        const invalid = signatures.filter(entry => entry.status !== "valid");
        if (invalid.length > 0) {
          throw new VcsError("change_signatures_invalid", `${invalid.length} change(s) failed: ${invalid.slice(0, 20).map(entry => `Change ${entry.changeId} at commit ${entry.commitId}: ${entry.status}`).join("; ")}${invalid.length > 20 ? "; …" : ""}`,
            "Trust the author key or explicitly re-sign changed content; revoked keys require a new key.");
        }
        return { ok: true, ...result, signatures };
      }
      return { ok: true, ...result };

    },
  });

  api.registerCommand({
    name: "vcs instance",
    description:
      "Link a second working tree to this repository's shared object store, list the linked instances, or unlink one. Each instance keeps its own HEAD, index, view, dirty hints and operation log while reading the same immutable objects, so two agents can work two trees without sharing any mutable file.",
    arguments: [
      { name: "name", description: "Instance to link or unlink; omit with --list to list", required: false },
      { name: "path", description: "Empty or absent directory the instance works in; omit with --list or --remove", required: false },
    ],
    flags: [
      { long: "--list", description: "List the linked instances instead of linking", value_type: "boolean" },
      { long: "--remove", description: "Unlink the named instance; its directory is left untouched", value_type: "boolean" },
      { long: "--branch", value_name: "name", description: "Branch the instance sits on (default: a new branch named after the instance)", value_type: "string" },
      {
        long: "--include",
        value_name: "globs",
        description: "Comma-separated glob patterns for the paths the instance materializes; omit for the full tree",
        value_type: "string",
      },
    ],
    run(context: CommandHandlerContext): VcsEnvelope & {
      instances?: readonly InstanceListing[];
      linked?: InstanceSummary;
      removed?: string;
    } {
      const repository = openRepository(context);
      if (context.options?.list === true) return { ok: true, instances: repository.listInstances() };
      const name = context.args[0]?.trim();
      if (name === undefined || name === "") {
        throw new VcsError(
          "missing_instance_name",
          "pm vcs instance needs an instance name.",
          "Pass a name and a path to link an instance, --list to list them, or --remove <name> to unlink one.",
        );
      }
      if (context.options?.remove === true) {
        repository.unlinkInstance(name);
        return { ok: true, removed: name };
      }
      const path = context.args[1]?.trim();
      if (path === undefined || path === "") {
        throw new VcsError(
          "missing_instance_path",
          `Linking the instance ${name} needs a directory.`,
          "Pass an empty or absent directory path as the second argument.",
        );
      }
      const branch = optionalString(context.options, "branch");
      const include = commaSeparated(context.options, "include");
      try {
        return { ok: true, linked: repository.linkInstance(name, resolve(sourceWorkingRoot(context), path), {
          ...(branch === undefined ? {} : { branch }),
          ...(include.length === 0 ? {} : { include }),
        }) };
      } catch (error) {
        if (!(error instanceof ObjectStoreError)) throw error;
        throw new VcsError(error.code, error.message, "Address what the message names, then retry the command.");
      }
    },
  });

  api.registerCommand({
    name: "vcs view",
    description:
      "Show, set or clear this working tree's sparse view. The view decides only which paths are materialized on disk; commits always record the complete tree, with out-of-view content carried by the index as sparse entries. Widening materializes newly visible paths from the shared store on demand.",
    arguments: [{ name: "patterns", description: "Comma-separated include globs; omit to show, pass --clear to clear", required: false }],
    flags: [
      { long: "--clear", description: "Materialize the complete tree and remove the view", value_type: "boolean" },
    ],
    run(context: CommandHandlerContext): VcsEnvelope & {
      view: readonly string[];
      change?: ViewChange;
    } {
      const repository = openRepository(context);
      const clear = context.options?.clear === true;
      const patterns = context.args[0]?.trim() ?? "";
      if (!clear && patterns === "") {
        return { ok: true, view: repository.view()?.include ?? [] };
      }
      if (clear && patterns !== "") {
        throw new VcsError(
          "conflicting_options",
          "--clear and an include pattern cannot be combined.",
          "Pass either --clear or a comma-separated pattern list, not both.",
        );
      }
      const include = clear ? null : patterns.split(",").map((pattern) => pattern.trim()).filter((pattern) => pattern.length > 0);
      try {
        return { ok: true, view: include ?? [], change: repository.setView(include) };
      } catch (error) {
        if (!(error instanceof ObjectStoreError)) throw error;
        throw new VcsError(error.code, error.message, "Address what the message names, then retry the command.");
      }
    },
  });

  api.registerCommand({
    name: "vcs scan",
    description:
      "Re-read every tracked path's real bytes and rewrite the dirty hints from filesystem truth. Hints only ever accelerate a status by suggesting extra checks; this is the scan that reconciles them, so a lying hint is corrected here rather than believed anywhere.",
    run(context: CommandHandlerContext): VcsEnvelope & { scan: ScanReport } {
      const repository = openRepository(context);
      return { ok: true, scan: repository.scan() };
    },
  });
}

/**
 * The directory a clone is written to when the caller names none.
 *
 * A served repository is named by its last URL path segment. A repository
 * served at the root of a server has no path, and `basename` of its URL is
 * `host:port` — a name with a colon, which Windows cannot create at all — so
 * the host, reduced to filename-safe characters, names it instead. Filesystem
 * locations keep their basename.
 *
 * @param url - The clone source as the caller gave it.
 * @returns A single, filename-safe path segment.
 */
function defaultCloneDirectory(url: string): string {
  const clean = redactRemoteUrl(url);
  if (/^https?:/i.test(clean) && URL.canParse(clean)) {
    const parsed = new URL(clean);
    return parsed.pathname.split("/").filter((part) => part.length > 0).at(-1)
      ?? parsed.hostname.replace(/[^A-Za-z0-9._-]/g, "-");
  }
  return basename(clean.replace(/\/+$/, ""));
}
