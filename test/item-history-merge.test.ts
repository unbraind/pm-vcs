import "./helpers/isolate-session.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { deflateSync } from "node:zlib";
import {
  createEmptyExtensionRegistrationRegistry, getActiveExtensionRegistrations, setActiveExtensionRegistrations,
  PmClient, SETTINGS_DEFAULTS, createHistoryEntry, parseItemDocument, resealHistoryRewrite, sealHistoryRecord, serializeItemDocument, verifyHistoryEntries,
  verifyHistoryRewriteEvidence, type HistoryEntry, type ItemDocument,
} from "@unbrained/pm-cli/sdk";
import extension from "../index.ts";
import { createWorkspaceHarness } from "./helpers/workspace-harness.ts";
import { packageRoot } from "./helpers/sandbox.ts";
import { Repository } from "../engine/repo.ts";
import { decodeRecord, encodeRecord, readCommit, type RecordDocument } from "../engine/model.ts";
import { frameObject } from "../engine/objects.ts";
import { writeFragmented } from "../engine/fragments.ts";
import { itemFromRecord } from "../engine/record-format.ts";
import { mergeTrees } from "../engine/rewrite.ts";
import { trackerItemTypes } from "../engine/tracker-admission.ts";
import { cloneFrom } from "../engine/sync.ts";
import { buildTree, flattenTree } from "../engine/worktree.ts";
import { mergeItemHistory, preservesUnion } from "../engine/item-history-merge.ts";
import { makeTempDir } from "./helpers/tmp.ts";
import { testDepth } from "./support/depth.ts";

const recordPaths = [".agents/pm/**/*.toon"];
const now = new Date("2026-04-04T00:01:00Z");
const baseTime = new Date("2026-04-04T00:00:00Z");
const author = { name: "Test", email: "test@example.invalid", timestamp: 1, timezoneOffsetMinutes: 0 };
const options = { author, message: "Merge histories" };

const recordPath = (id: string) => `.agents/pm/tasks/${id}.toon`;
const historyPath = (id: string) => `.agents/pm/history/${id}.jsonl`;
const rawHistory = (repo: Repository, id: string) => readFileSync(join(repo.root, historyPath(id)), "utf8");
const entries = (raw: string) => raw.trimEnd().split("\n").map((line) => JSON.parse(line) as HistoryEntry);
const document = (repo: Repository, id: string) => parseItemDocument(readFileSync(join(repo.root, recordPath(id)), "utf8"), { format: "toon" });

/** Build a real PM tracker with deterministic SDK mutation times. */
async function fixture(t: TestContext, count = 1, comments: "set" | "sequence" = "set") {
  const temp = makeTempDir();
  t.after(() => temp.cleanup());
  t.mock.timers.enable({ apis: ["Date"], now: baseTime });
  const pmRoot = join(temp.root, ".agents", "pm");
  const client = (name: string) => new PmClient({ cwd: temp.root, pmRoot, author: name, noExtensions: true });
  const pm = client("creator");
  await pm.init("history", { defaults: true, agentGuidance: "skip", mergeFence: false });
  const ids = [];
  for (let index = 0; index < count; index += 1) {
    ids.push((await pm.create({ title: `Item ${index}`, type: "Task", tags: "base" })).item.id);
  }
  const repo = Repository.init(temp.root, "main", { recordPaths, recordPolicy: { fields: { updated_at: "timestamp", comments } } });
  commit(repo, ids);
  repo.createBranch("right", "HEAD", now);
  return { repo, ids, client };
}

/** Stage just the records and their corresponding histories. */
function commit(repo: Repository, ids: string[], extra: string[] = []) {
  repo.stage([...ids.flatMap((id) => [recordPath(id), historyPath(id)]), ...extra]);
  return repo.commit({ author, message: "Record PM changes" }, now);
}

/** Compare original attribution and patches independently of the SDK's reanchored state. */
function assertOriginals(output: HistoryEntry[], ...inputs: string[]) {
  for (const entry of output) assert.equal(verifyHistoryRewriteEvidence(entry).ok, true);
  for (const raw of inputs) for (const source of entries(raw)) {
    assert.ok(output.some((entry) => entry.author === source.author && entry.ts === source.ts
      && entry.op === source.op && entry.message === source.message && isDeepStrictEqual(entry.context, source.context)
      && [entry.patch, ...(entry.reanchor_evidence ?? []).map((proof) => proof.patch ?? proof.record?.patch)]
        .some((patch) => isDeepStrictEqual(patch, source.patch))),
    `missing original ${source.op} by ${source.author}`);
  }
}

/** Read the checked-out item and verify both layers of history. */
function assertHistory(repo: Repository, id: string, ...inputs: string[]) {
  const item = document(repo, id);
  const history = entries(rawHistory(repo, id));
  const result = verifyHistoryEntries(history, item);
  assert.deepEqual(result.errors, []);
  assertOriginals(history, ...inputs);
  return item.metadata;
}

type Edit = (pm: PmClient, id: string) => Promise<unknown>;
const priority: Edit = (pm, id) => pm.update(id, { priority: "1" });
const status: Edit = (pm, id) => pm.update(id, { status: "in_progress" });
const comment = (text: string): Edit => (pm, id) => pm.comments(id, { add: text });
const tag = (text: string): Edit => (pm, id) => pm.update(id, { addTags: [text] });
const removeTag: Edit = (pm, id) => pm.update(id, { removeTags: ["base"] });

const cases: Array<[string, Edit, Edit, (item: ItemDocument["metadata"]) => void]> = [
  ["status and priority", status, priority, (item) => assert.deepEqual([item.status, item.priority], ["in_progress", 1])],
  ["tags on both sides", tag("zulu"), tag("alpha"), (item) => assert.deepEqual([...item.tags].sort(), ["alpha", "base", "zulu"])],
  ["comments on both sides", comment("zulu"), comment("alpha"), (item) => {
    assert.deepEqual(item.comments?.map((row) => row.text).sort(), ["alpha", "zulu"]);
  }],
  ["equal priority", priority, priority, (item) => assert.equal(item.priority, 1)],
  ["one item closed", (pm, id) => pm.close(id, "Completed the item"), priority, (item) => {
    assert.equal(item.status, "closed");
    assert.equal(item.priority, 1);
    assert.ok(item.closed_at);
  }],
  ["same tag removed twice", removeTag, removeTag, (item) => assert.deepEqual(item.tags, [])],
];

for (const [label, left, right, check] of cases) {
  test(`native merge verifies ${label}`, async (t) => {
    const { repo, ids: [id], client } = await fixture(t);
    const base = rawHistory(repo, id);
    t.mock.timers.tick(1000);
    await left(client("agent-z"), id);
    const first = rawHistory(repo, id);
    commit(repo, [id]);
    repo.switchTo("right", now);
    t.mock.timers.tick(1000);
    await right(client("agent-a"), id);
    const second = rawHistory(repo, id);
    commit(repo, [id]);
    assert.equal(repo.merge("main", options, now).clean, true);
    check(assertHistory(repo, id, first, second));
    // The branch parents retain the exact pre-merge objects.
    assert.equal(repo.verify().verification.status, "verified");
    repo.undo(null, now);
    assert.equal(rawHistory(repo, id), second);
    assertHistory(repo, id, base, second);
  });
}

test("three branches merge in succession with prior evidence intact", async (t) => {
  const { repo, ids: [id], client } = await fixture(t);
  repo.createBranch("third", "HEAD", now);
  repo.createBranch("last", "HEAD", now);
  t.mock.timers.tick(1000);
  await comment("first")(client("agent-a"), id);
  const first = rawHistory(repo, id);
  commit(repo, [id]);
  repo.switchTo("right", now);
  t.mock.timers.tick(1000);
  await comment("second")(client("agent-b"), id);
  const second = rawHistory(repo, id);
  commit(repo, [id]);
  repo.switchTo("third", now);
  t.mock.timers.tick(1000);
  await priority(client("agent-c"), id);
  const third = rawHistory(repo, id);
  commit(repo, [id]);
  repo.switchTo("last", now);
  t.mock.timers.tick(1000);
  await tag("last")(client("agent-d"), id);
  const last = rawHistory(repo, id);
  commit(repo, [id]);
  repo.switchTo("main", now);
  assert.equal(repo.merge("right", options, now).clean, true);
  const firstMerge = rawHistory(repo, id);
  assertHistory(repo, id, first, second);
  assert.equal(repo.merge("third", options, now).clean, true);
  const secondMerge = rawHistory(repo, id);
  assertHistory(repo, id, first, second, third, firstMerge);
  assert.equal(repo.merge("last", options, now).clean, true);
  const item = assertHistory(repo, id, first, second, third, last, firstMerge, secondMerge);
  assert.equal(item.priority, 1);
  assert.deepEqual(item.tags, ["base", "last"]);
  assert.deepEqual(item.comments?.map((row) => row.text).sort(), ["first", "second"]);
});

test("equal-time inputs converge in opposite directions and in a native clone", async (t) => {
  const { repo, ids: [id], client } = await fixture(t);
  t.mock.timers.tick(1000);
  await comment("left")(client("agent-z"), id);
  const left = rawHistory(repo, id);
  const leftTip = commit(repo, [id]);
  repo.switchTo("right", now);
  await comment("right")(client("agent-a"), id);
  const right = rawHistory(repo, id);
  assert.equal(entries(left).at(-1)?.ts, entries(right).at(-1)?.ts);
  const rightTip = commit(repo, [id]);
  const cloneDir = makeTempDir();
  t.after(() => cloneDir.cleanup());
  await cloneFrom(repo.root, cloneDir.root, now);
  const clone = Repository.open(cloneDir.root);
  repo.switchTo("main", now);
  assert.equal(repo.merge(rightTip, options, now).clean, true);
  const merged = rawHistory(repo, id);
  assertHistory(repo, id, left, right);
  assert.deepEqual(repo.status().unstaged, []);
  assert.deepEqual(repo.scan().dirty, []);
  assert.deepEqual(repo.stage([recordPath(id)]), []);
  const expectedTip = repo.resolve("HEAD");
  const index = repo.readIndex();
  writeFileSync(join(repo.root, "selection.json"), JSON.stringify({ items: [id], expectedTip }));
  const harness = await createWorkspaceHarness(extension, { capabilities: ["commands", "schema"] });
  const capture = await harness.runCommand({ command: "vcs commit-tracker", args: ["Capture unchanged item"],
    options: { input: "selection.json" }, pmRoot: join(repo.root, ".agents/pm") });
  assert.match(capture.errorMessage ?? "", /Nothing staged differs from HEAD/);
  assert.equal(repo.resolve("HEAD"), expectedTip);
  assert.deepEqual(repo.readIndex(), index);
  assert.equal(clone.merge(leftTip, options, now).clean, true);
  assertHistory(clone, id, left, right);
  assert.equal(rawHistory(clone, id), merged);
  repo.switchTo("right", now);
  assert.equal(repo.merge(leftTip, options, now).clean, true);
  assert.equal(rawHistory(repo, id), merged);
});

test("status and scan list an edited item even when its indexed record payload is damaged", async t => {
  const { repo, ids: [id], client } = await fixture(t);
  const path = recordPath(id);
  const indexed = repo.readIndex().find(entry => entry.path === path)!;
  const loose = join(repo.controlDirectory, "objects", indexed.id.slice(0, 2), indexed.id.slice(2));
  writeFileSync(loose, deflateSync(frameObject("record", Buffer.from("damaged payload"))));
  assert.equal(repo.objects.hasType(indexed.id, "record"), true);
  assert.throws(() => repo.objects.read(indexed.id), { code: "corrupt_object" });
  t.mock.timers.tick(1000);
  await priority(client("editor"), id);
  assert.deepEqual(repo.status().unstaged.map(change => change.path), [historyPath(id), path]);
  assert.deepEqual(repo.scan().dirty, [historyPath(id), path]);
  assert.ok(repo.verify().corrupt.some(report => report.includes(indexed.id) && report.includes("corrupt_object")));
});

test("staging a repaired native item accepts earlier blob and legacy JSON versions", async (t) => {
  const { repo, ids: [id] } = await fixture(t);
  const path = recordPath(id);
  const item = document(repo, id);
  const absolute = join(repo.root, path);
  const original = repo.readIndex().find(entry => entry.path === path)!.id;
  const plain = new Repository(repo.root, { ...repo.config, recordPaths: [] });
  writeFileSync(absolute, "old plain file");
  assert.deepEqual(plain.stage([path]), [path]);
  writeFileSync(absolute, JSON.stringify({ ...item.metadata, body: item.body, docs: [null] }));
  assert.deepEqual(repo.stage([path]), [path]);
  writeFileSync(absolute, serializeItemDocument(item, { format: "toon" }));
  assert.deepEqual(repo.stage([path]), [path]);
  assert.equal(repo.readIndex().find(entry => entry.path === path)!.id, original);
  assert.deepEqual(repo.status().unstaged, []);
});

type Changes = Partial<ItemDocument["metadata"]>;

/** Write an SDK-sealed mutation with a chosen clock, including monotonicity violations. */
function writeEdit(repo: Repository, id: string, changes: Changes, seconds: number, agent: string) {
  const before = document(repo, id);
  const updated_at = new Date(baseTime.getTime() + seconds * 1000).toISOString();
  const after = { metadata: { ...before.metadata, ...changes, updated_at }, body: before.body };
  const entry = createHistoryEntry({
    author: agent, nowIso: updated_at, op: "update", before, after, message: "Update test item", context: { fixture: "history" },
  });
  writeFileSync(join(repo.root, recordPath(id)), serializeItemDocument(after, { format: "toon" }));
  writeFileSync(join(repo.root, historyPath(id)), rawHistory(repo, id) + JSON.stringify(entry) + "\n");
}

test("seeded clean merges verify one to three SDK-written items", async (t) => {
  const started = performance.now();
  const { repo, ids } = await fixture(t, 3);
  const base = repo.resolve("HEAD");
  let seed = 0xa39e;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 16;
  for (let run = 0; run < testDepth(36, 3); run += 1) {
    const touched = ids.slice(0, 1 + run % 3);
    const branch = (side: string) => {
      const name = `${side}-${run}`;
      repo.createBranch(name, base, now);
      repo.switchTo(name, now);
      return name;
    };
    branch("left");
    const priorities = touched.map((id) => {
      const priority = (random() % 2 === 0 ? 1 : 3) as 1 | 3;
      writeEdit(repo, id, { priority, tags: ["base", `left-${random() % 23}`] }, 1, "left");
      return priority;
    });
    const first = touched.map((id) => rawHistory(repo, id));
    commit(repo, touched);
    const leftTip = repo.resolve("HEAD");
    branch("right");
    for (const id of touched) writeEdit(repo, id, { status: "in_progress", tags: ["base", `right-${random() % 23}`] }, 1 + random() % 2, "right");
    const second = touched.map((id) => rawHistory(repo, id));
    commit(repo, touched);
    const report = repo.merge(leftTip, options, now);
    assert.equal(report.clean, true);
    assert.equal(report.history_warnings, undefined);
    for (const [index, id] of touched.entries()) {
      const item = assertHistory(repo, id, first[index], second[index]);
      assert.equal(item.status, "in_progress");
      assert.equal(item.priority, priorities[index]);
      assert.equal(item.tags.length, 3);
    }
  }
  t.diagnostic(`seeded fixture finished in ${Math.round(performance.now() - started)} ms`);
});

for (const op of ["merge", "rebase", "cherry-pick", "revert"]) test(`clock reversal reports the item during ${op}`, async (t) => {
  const { repo, ids: [id] } = await fixture(t);
  const original = [recordPath(id), historyPath(id)].map(path => readFileSync(join(repo.root, path)));
  writeEdit(repo, id, { priority: 1 }, 5, "left");
  writeEdit(repo, id, { priority: 3 }, 1, "left");
  const first = rawHistory(repo, id);
  assertHistory(repo, id, first);
  commit(repo, [id]);
  // Reverting a truncation reintroduces its parent's appended events.
  if (op === "revert") {
    for (const [index, path] of [recordPath(id), historyPath(id)].entries()) writeFileSync(join(repo.root, path), original[index]);
    commit(repo, [id]);
  }
  repo.switchTo("right", now);
  writeEdit(repo, id, { status: "in_progress" }, 3, "right");
  const second = rawHistory(repo, id);
  assertHistory(repo, id, second);
  commit(repo, [id]);
  const manifest = JSON.parse(readFileSync(join(packageRoot, "manifest.json"), "utf8"));
  const harness = await createWorkspaceHarness(extension, { capabilities: manifest.capabilities });
  const run = await harness.runCommand({ command: `vcs ${op}`, args: [op === "rebase" ? "right" : "main"],
    options: op === "rebase" ? { onto: "main" } : {}, pmRoot: join(repo.root, ".agents/pm") });
  assert.equal(run.errorMessage, undefined);
  const result = run.result as { ok: boolean; head?: string; commit?: string; merge?: { clean: boolean; history_warnings?: unknown }; history_warnings?: unknown };
  assert.equal(result.ok, true);
  if (op === "merge") assert.equal(result.merge?.clean, true);
  else assert.equal(result.head ?? result.commit, repo.resolve("HEAD"));
  assert.deepEqual((result.merge ?? result).history_warnings, [{ item_id: id, remedy: "pm merge reconcile" }]);
  const item = document(repo, id);
  assert.equal(item.metadata.priority, 3);
  assert.equal(item.metadata.status, "in_progress");
  assert.equal(item.metadata.updated_at, "2026-04-04T00:00:03.000Z");
  const history = entries(rawHistory(repo, id));
  assertOriginals(history, first, second);
  assert.equal(verifyHistoryEntries(history, item).ok, false);
});

test("rebase collects item warnings once across successive replayed commits", async t => {
  const { repo, ids: [first, second] } = await fixture(t, 2);
  for (const id of [first, second]) {
    writeEdit(repo, id, { priority: 1 }, 5, "onto");
    writeEdit(repo, id, { priority: 3 }, 2, "onto");
  }
  // The incomplete legacy entry forces a fallback for the first item on both replays.
  writeFileSync(join(repo.root, historyPath(first)), rawHistory(repo, first) + '{"ts":"2026-04-04T00:00:06Z"}\n');
  commit(repo, [first, second]);
  repo.switchTo("right", now);
  writeEdit(repo, first, { status: "in_progress" }, 1, "source");
  writeEdit(repo, second, { status: "in_progress" }, 3, "source");
  commit(repo, [first, second]);
  writeEdit(repo, first, { tags: ["base", "extra"] }, 3, "source");
  commit(repo, [first]);
  const report = repo.rebaseReport("right", "main", author, now);
  assert.deepEqual(report.history_warnings?.map(w => w.item_id).sort(), [first, second].sort());
  assert.equal(document(repo, first).metadata.priority, 3);
  assert.equal(document(repo, second).metadata.status, "in_progress");
});

test("SDK refusal keeps the fallback report through a stopped merge and continue", async (t) => {
  const { repo, ids: [id] } = await fixture(t);
  const file = join(repo.root, "conflict.txt");
  const path = join(repo.root, historyPath(id));
  writeFileSync(file, "base\n");
  const base = commit(repo, [id], ["conflict.txt"]);
  repo.createBranch("other", base, now);
  writeEdit(repo, id, { priority: 1 }, 1, "left");
  writeFileSync(path, rawHistory(repo, id) + "not-json\n");
  writeFileSync(file, "left\n");
  commit(repo, [id], ["conflict.txt"]);
  repo.switchTo("other", now);
  writeEdit(repo, id, { status: "in_progress" }, 2, "right");
  writeFileSync(file, "right\n");
  commit(repo, [id], ["conflict.txt"]);
  const stopped = repo.merge("main", options, now);
  assert.equal(stopped.kind, "conflicted");
  const warnings = [{ item_id: id, remedy: "pm merge reconcile" }];
  assert.deepEqual(stopped.history_warnings, warnings);
  assert.match(rawHistory(repo, id), /not-json/);
  repo.mergeAbort(now);
  assert.doesNotMatch(rawHistory(repo, id), /not-json/);
  repo.merge("main", options, now);
  writeFileSync(file, "resolved\n");
  repo.stage(["conflict.txt"]);
  assert.deepEqual(repo.mergeContinue(now).history_warnings, warnings);
});

test("different contexts on otherwise identical events cannot be deduplicated", async (t) => {
  const { repo, ids: [id] } = await fixture(t);
  const base = rawHistory(repo, id);
  writeEdit(repo, id, { priority: 1 }, 1, "same");
  const ours = rawHistory(repo, id);
  const last = entries(ours).at(-1)!;
  const theirs = base + JSON.stringify(sealHistoryRecord({ ...last, context: { fixture: "other" } })) + "\n";
  assertHistory(repo, id, ours);
  assert.equal(verifyHistoryEntries(entries(theirs), document(repo, id)).ok, true);
  assert.equal(mergeItemHistory({ base, ours, theirs, union: ours + theirs.slice(base.length) }, document(repo, id)), undefined);
});

test("the legacy union keeps byte-distinct events when the SDK folds them together", async (t) => {
  const { repo, ids: [id] } = await fixture(t);
  const base = rawHistory(repo, id);
  writeEdit(repo, id, { priority: 1 }, 1, "same");
  const original = rawHistory(repo, id);
  const suffix = original.slice(base.length);
  const last = entries(suffix)[0];
  const snapshot = document(repo, id);
  commit(repo, [id]);
  const ours = readCommit(repo.objects, repo.resolve("HEAD")).tree;
  const ancestor = readCommit(repo.objects, repo.resolve("right")).tree;
  const ctx = { store: repo.objects, config: repo.config, committer: author };
  for (const alternate of [
    ` ${suffix}`,
    ...[{ author_source: last.author_source === "asserted" ? "configured" as const : "asserted" as const }, { agent_instance: "other-session" }, { agent_harness: "other" },
      { agent_provenance: { model: { value: "other", source: "environment" as const } } }]
      .map(fields => JSON.stringify(sealHistoryRecord({ ...last, ...fields })) + "\n"),
  ]) {
    assert.notEqual(alternate, suffix);
    const other = base + alternate;
    assert.equal(verifyHistoryEntries(entries(other), snapshot).ok, true);
    const files = flattenTree(repo.objects, ours);
    const history = files.get(historyPath(id))!;
    files.set(historyPath(id), { ...history, id: repo.objects.write("blob", Buffer.from(other), history.fileId) });
    const merged = mergeTrees(ctx, ancestor, ours, buildTree(repo.objects, files));
    assert.deepEqual(merged.conflicts, []);
    assert.deepEqual(merged.history_warnings, [{ item_id: id, remedy: "pm merge reconcile" }], alternate);
    const tree = flattenTree(repo.objects, merged.tree);
    assert.equal(tree.get(recordPath(id))!.id, files.get(recordPath(id))!.id);
    assert.equal(repo.objects.read(tree.get(historyPath(id))!.id).payload.toString(), original + alternate);
  }
});

test("matching sealed evidence consumes each occurrence and compares every attribution field", async (t) => {
  const { repo, ids: [id] } = await fixture(t);
  writeEdit(repo, id, { priority: 1 }, 1, "same");
  const original = entries(rawHistory(repo, id)).at(-1)!;
  // A prior record alone and a digest-only unchanged patch are both genuine SDK evidence forms.
  const projected = resealHistoryRewrite(original, { ...original, patch: [] }, { retainPriorRecord: true });
  const anchored = resealHistoryRewrite(projected, { ...projected, before_hash: projected.after_hash }, { retainPriorRecordHash: false });
  assert.equal(anchored.reanchor_evidence!.at(-1)!.record, undefined);
  assert.equal(anchored.reanchor_evidence!.at(-1)!.patch, undefined);
  for (const entry of [original, projected, anchored]) assert.equal(verifyHistoryRewriteEvidence(entry).ok, true);
  const union = [original, projected, original].map(event => JSON.stringify(event)).join("\n");
  assert.ok(preservesUnion(union, [anchored, original, original]));
  assert.equal(preservesUnion(union, [original, original, original]), false);
  for (const field of ["agent_harness", "agent_instance", "agent_provenance", "author_source", "extension_field"]) {
    const changed = { ...original, [field]: "changed" };
    assert.equal(preservesUnion(JSON.stringify(original), [changed]), false, field);
  }
});

test("nested tracker records verify beside same-name documents in either sort order", async (t) => {
  const { repo, ids: [id, otherId] } = await fixture(t, 2);
  const { objects: store } = repo;
  const tree = () => readCommit(store, repo.resolve("HEAD")).tree;
  const base = tree();
  writeEdit(repo, id, { priority: 1 }, 1, "left");
  const left = rawHistory(repo, id);
  commit(repo, [id]);
  const ours = tree();
  repo.switchTo("right", now);
  writeEdit(repo, id, { status: "in_progress" }, 2, "right");
  const right = rawHistory(repo, id);
  commit(repo, [id]);
  const theirs = tree();
  const backupPath = `.agents/pm/archive/2026/${id}.toon`;
  const backup = flattenTree(store, base).get(recordPath(id))!.id;
  const doc = store.write("blob", Buffer.from("Plain Markdown with an item name."));
  const ctx = { store, config: repo.config, committer: author };
  const types = ".agents/pm/schema/types.json";
  const definitions = [{ name: "Task", folder: "research/cards" }];
  const settingsPath = ".agents/pm/settings.json";
  const customFile = "schema/selected.json";
  const fileSettings = { schema: { files: { types: customFile } } };
  const registryCases = [
    { folder: "research/cards", schema: { definitions } },
    { folder: "research/cards", schema: { item_types: { definitions } }, settings: fileSettings },
    { folder: "research/cards", schema: definitions, settings: { ...fileSettings, item_types: { definitions: [{ name: "Task", folder: "old" }] } } },
    { folder: "research/cards", settings: { item_types: { definitions } } },
    { folder: "decisions", settings: { item_types: { definitions: [{ name: "Task", folder: "decisions" }] } } },
    { folder: "decisions", fallback: true }, { folder: "tasks" },
    { folder: "research/cards", schema: { definitions }, duplicate: "Decision", fallback: true },
    { folder: "tasks", duplicate: "Task", fallback: true },
    { folder: "tasks", settings: { schema: { files: { types: "/external-schema" } } }, fallback: true },
    { folder: "tasks", conflict: true, fallback: true },
  ];
  for (const variant of registryCases) {
    const path = `.agents/pm/${variant.folder}/${id}.toon`;
    const place = (revision: string) => {
      const files = flattenTree(store, revision);
      const record = files.get(recordPath(id))!;
      files.delete(recordPath(id));
      files.set(path, record);
      if (variant.conflict) {
        const payload = JSON.stringify({ side: revision });
        files.set(settingsPath, { id: store.write("blob", Buffer.from(payload)), mode: "100644" });
      }
      if (variant.settings) files.set(settingsPath, {
        id: store.write("blob", Buffer.from(JSON.stringify(variant.settings))), mode: "100644",
      });
      if (variant.schema) {
        const schemaPath = variant.settings ? `.agents/pm/${customFile}` : types;
        const schema = writeFragmented(store, Buffer.from(JSON.stringify(variant.schema)));
        files.set(schemaPath, { id: schema.manifestId, mode: "100644" });
      }
      files.set(backupPath, { id: backup, mode: "100644" });
      files.set(`.agents/pm/references/${id}.toon`, { id: files.get(recordPath(otherId))!.id, mode: "100644" });
      files.set(`.agents/pm/docs/${id}.md`, { id: doc, mode: "100644" });
      if (variant.duplicate) {
        const duplicate = { ...decodeRecord(store.read(record.id).payload), type: variant.duplicate };
        files.set(`.agents/pm/decisions/${id}.toon`, { id: store.write("record", encodeRecord(duplicate)), mode: "100644", fileId: "e".repeat(32) });
      }
      return buildTree(store, files);
    };
    const merged = mergeTrees(ctx, place(base), place(ours), place(theirs));
    const files = flattenTree(store, merged.tree);
    assert.equal(files.get(backupPath)!.id, backup);
    const item = itemFromRecord(path, decodeRecord(store.read(files.get(path)!.id).payload))!;
    const history = entries(store.read(files.get(historyPath(id))!.id).payload.toString());
    assert.equal(item.metadata.priority, 1);
    assert.equal(item.metadata.status, "in_progress");
    assertOriginals(history, left, right);
    assert.equal(verifyHistoryEntries(history, item).ok, !variant.fallback);
    assert.deepEqual(merged.history_warnings, variant.fallback ? [{ item_id: id, remedy: "pm merge reconcile" }] : undefined);
  }
});

for (const source of ["settings", "extension"]) test(`a custom item registered by ${source} uses the committed merge registry`, async t => {
  const { repo, client } = await fixture(t);
  const pm = client("researcher");
  await pm.schemaAddType("Experiment", { folder: "research/cards" });
  const { item: { id } } = await pm.create({ title: "Test a treatment", type: "Experiment" });
  const path = `.agents/pm/research/cards/${id}.toon`;
  const paths = [path, historyPath(id)];
  repo.stage(source === "settings" ? [...paths, ".agents/pm/settings.json", ".agents/pm/schema/types.json"] : paths);
  const base = repo.commit({ author, message: "Register experiment" }, now);
  repo.createBranch("custom", "HEAD", now);
  t.mock.timers.tick(1000);
  await pm.update(id, { priority: "1" });
  const first = rawHistory(repo, id);
  repo.stage(paths);
  const left = repo.commit({ author, message: "Prioritize experiment" }, now);
  repo.switchTo("custom", now);
  t.mock.timers.tick(1000);
  await pm.update(id, { status: "in_progress" });
  const second = rawHistory(repo, id);
  repo.stage(paths);
  const right = repo.commit({ author, message: "Start experiment" }, now);
  const trees = [base, right, left].map(revision => readCommit(repo.objects, revision).tree) as [string, string, string];
  const ctx = { store: repo.objects, config: repo.config, committer: author };
  const plain = mergeTrees(ctx, ...trees);
  if (source === "extension") {
    const previous = getActiveExtensionRegistrations();
    t.after(() => setActiveExtensionRegistrations(previous));
    const registry = createEmptyExtensionRegistrationRegistry();
    registry.item_types.push({ layer: "project", name: "test-extension", types: [{ name: "Experiment", folder: "research/cards" }] });
    setActiveExtensionRegistrations(registry);
    assert.equal(trackerItemTypes(SETTINGS_DEFAULTS).type_to_folder.Experiment, "research/cards");
    assert.deepEqual(mergeTrees(ctx, ...trees), plain);
    const inBuiltInFolder = trees.map(tree => {
      const files = flattenTree(repo.objects, tree);
      files.set(recordPath(id), files.get(path)!);
      files.delete(path);
      return buildTree(repo.objects, files);
    }) as [string, string, string];
    assert.deepEqual(mergeTrees(ctx, ...inBuiltInFolder).history_warnings, plain.history_warnings);
  }
  const warning = source === "extension" ? [{ item_id: id, remedy: "pm merge reconcile" }] : undefined;
  assert.deepEqual(plain.history_warnings, warning);
  const merged = repo.merge("main", options, now);
  assert.deepEqual(merged.history_warnings, warning);
  assert.equal(readCommit(repo.objects, merged.head).tree, plain.tree);
  const item = parseItemDocument(readFileSync(join(repo.root, path), "utf8"), { format: "toon" });
  assert.deepEqual([item.metadata.type, item.metadata.priority, item.metadata.status], ["Experiment", 1, "in_progress"]);
  const history = entries(rawHistory(repo, id));
  const verification = verifyHistoryEntries(history, item);
  if (source === "settings") assert.deepEqual(verification.errors, []);
  else assert.equal(verification.ok, false);
  assertOriginals(history, first, second);
});

for (const erased of ["history", "record"] as const) test(`erasing only the ${erased} preserves the other merge product`, async t => {
  const { repo, ids: [id], client } = await fixture(t);
  repo.setAuthority("fixture", "read-fixture", "erase-fixture");
  t.mock.timers.tick(1000);
  await tag("zulu")(client("zulu"), id);
  await comment("first")(client("zulu"), id);
  const left = rawHistory(repo, id);
  commit(repo, [id]);
  repo.switchTo("right", now);
  t.mock.timers.tick(1000);
  await tag("alpha")(client("alpha"), id);
  await comment("second")(client("alpha"), id);
  const right = rawHistory(repo, id);
  commit(repo, [id]);
  assert.equal(repo.merge("main", options, now).history_warnings, undefined);
  const item = assertHistory(repo, id, left, right);
  assert.deepEqual(item.tags, ["alpha", "base", "zulu"]);
  assert.deepEqual(item.comments?.map(row => row.text), ["first", "second"]);
  const paths = erased === "history" ? [historyPath(id), recordPath(id)] : [recordPath(id), historyPath(id)];
  const [removed, kept] = paths.map(path => repo.readIndex().find(row => row.path === path)!);
  const content = readFileSync(join(repo.root, kept.path));
  const object = repo.objects.read(kept.id);
  const receipt = repo.obliterate(removed.fileId!, "erase-fixture", "provenance", now);
  assert.ok(receipt.removed.includes(removed.id));
  assert.equal(existsSync(join(repo.root, removed.path)), false);
  assert.deepEqual(repo.objects.read(kept.id), object);
  assert.deepEqual(readFileSync(join(repo.root, kept.path)), content);
  assert.equal(repo.verify().verification.status, "verified");
});

test("a sealed history with invalid rewrite evidence cannot pass as a verified candidate", async (t) => {
  const { repo, ids: [id] } = await fixture(t);
  const base = rawHistory(repo, id);
  writeEdit(repo, id, { priority: 1 }, 1, "left");
  const entry = entries(rawHistory(repo, id)).at(-1)!;
  const bad = sealHistoryRecord({ ...entry,
    reanchor_evidence: [{ before_hash: entry.before_hash, after_hash: entry.after_hash, patch_hash: "0".repeat(64), patch: entry.patch }],
  });
  const ours = base + JSON.stringify(bad) + "\n";
  assert.equal(verifyHistoryRewriteEvidence(bad).ok, false);
  assert.equal(mergeItemHistory({ base, ours, theirs: ours, union: ours }, document(repo, id)), undefined);
});

/** Capture two real PM histories for independent status and priority edits of every selected item. */
async function divergentTrees(t: TestContext, count = 1) {
  const { repo, ids } = await fixture(t, count);
  const tree = () => readCommit(repo.objects, repo.resolve("HEAD")).tree;
  for (const id of ids) writeEdit(repo, id, { tags: ["z", "a"] }, 1, "creator");
  commit(repo, ids);
  const base = tree();
  repo.createBranch("priority", "HEAD", now);
  for (const id of ids) writeEdit(repo, id, { status: "in_progress" }, 2, "left");
  commit(repo, ids);
  const ours = tree();
  repo.switchTo("priority", now);
  for (const id of ids) writeEdit(repo, id, { priority: 1 }, 3, "right");
  commit(repo, ids);
  return { repo, ids, base, ours, theirs: tree(), ctx: { store: repo.objects, config: repo.config, committer: author } };
}

for (const tags of ["sequence", "set"] as const) test(`SDK verification preserves untouched ${tags} tag order`, async t => {
  const { repo, ids: [id], base, ours, theirs, ctx } = await divergentTrees(t);
  const path = recordPath(id);
  const store = repo.objects;
  const ordered = (tree: string) => {
    const files = flattenTree(store, tree);
    const entry = files.get(path)!;
    const record = { ...decodeRecord(store.read(entry.id).payload), tags: ["z", "a"] };
    files.set(path, { ...entry, id: store.write("record", encodeRecord(record), entry.fileId) });
    return buildTree(store, files);
  };
  const config = { ...ctx.config, recordPolicy: { fields: { ...ctx.config.recordPolicy.fields, tags } } };
  const result = mergeTrees({ ...ctx, config }, ordered(base), ordered(ours), ordered(theirs));
  const files = flattenTree(store, result.tree);
  const item = itemFromRecord(path, decodeRecord(store.read(files.get(path)!.id).payload))!;
  assert.deepEqual(item.metadata.tags, ["z", "a"]);
  assert.deepEqual([item.metadata.status, item.metadata.priority], ["in_progress", 1]);
  assert.equal(result.history_warnings, undefined);
  const raw = (tree: string) => store.read(flattenTree(store, tree).get(historyPath(id))!.id).payload.toString();
  assert.equal(verifyHistoryEntries(entries(raw(result.tree)), item).ok, true);
  assertOriginals(entries(raw(result.tree)), raw(ours), raw(theirs));
});

test("clean one-sided registry files allow history reconciliation and conflicts retain the union", async t => {
  const { repo, ids, base, ours, theirs, ctx } = await divergentTrees(t, 2);
  const settings = ".agents/pm/settings.json";
  const types = ".agents/pm/schema/custom.json";
  for (const missing of [settings, types]) for (const change of ["added", "deleted", "delete-modify"]) {
    const conflicted = change === "delete-modify";
    const place = (tree: string) => {
      const files = flattenTree(repo.objects, tree);
      const put = (path: string, value: unknown) => files.set(path, {
        id: repo.objects.write("blob", Buffer.from(JSON.stringify(value))), mode: "100644",
      });
      if (missing === types) put(settings, { schema: { files: { types: "schema/custom.json" } } });
      if (tree === theirs || (change !== "added" && tree === base)) put(missing, { revision: conflicted ? tree : base });
      return buildTree(repo.objects, files);
    };
    for (const [left, right] of [[ours, theirs], [theirs, ours]]) {
      const trees = [place(base), place(left), place(right)] as const;
      const result = mergeTrees(ctx, ...trees);
      assert.equal(result.conflicts.some(c => c.path === missing), conflicted);
      assert.deepEqual(result.history_warnings?.map(w => w.item_id).sort(), conflicted ? [...ids].sort() : undefined);
      const legacy = mergeTrees({ ...ctx, virtualBase: true }, ...trees);
      assert.equal(result.tree === legacy.tree, conflicted);
    }
  }
});

test("non-item paths, virtual bases and recorded item conflicts retain the legacy union", async (t) => {
  const { repo, ids: [id] } = await fixture(t);
  const store = repo.objects;
  const tree = () => readCommit(store, repo.resolve("HEAD")).tree;
  const base = tree();
  writeEdit(repo, id, { priority: 1 }, 1, "left");
  const first = rawHistory(repo, id);
  commit(repo, [id]);
  const ours = tree();
  repo.switchTo("right", now);
  writeEdit(repo, id, { priority: 3 }, 2, "right");
  const second = rawHistory(repo, id);
  commit(repo, [id]);
  const theirs = tree();
  const path = recordPath(id);
  const ctx = { store, config: repo.config, committer: author };
  const recorded = repo.merge("main", { ...options, recordConflicts: true }, now);
  assert.equal(recorded.clean, false);
  assert.ok(recorded.conflicts[0].recorded);
  assert.deepEqual(recorded.history_warnings, [{ item_id: id, remedy: "pm merge reconcile" }]);
  assertOriginals(entries(rawHistory(repo, id)), first, second);

  const legacy = mergeTrees({ ...ctx, virtualBase: true }, base, ours, theirs);
  assert.equal(legacy.history_warnings, undefined);
  const historyId = (revision: string) => flattenTree(store, revision).get(historyPath(id))?.id;
  assert.equal(historyId(legacy.tree), historyId(tree()));
  const generic = store.write("record", encodeRecord({ label: "ordinary record" }));
  const blob = store.write("blob", Buffer.from("ordinary file"));
  const malformed = store.write("record", Buffer.from("{"));
  const wrongId = store.write("record", encodeRecord({ ...decodeRecord(store.read(flattenTree(store, base).get(path)!.id).payload), id: "another-item" }));
  for (const replacement of [null, generic, blob, malformed, wrongId, "f".repeat(64)]) {
    const changeItem = (revision: string) => {
      const files = flattenTree(store, revision);
      if (replacement === null) files.delete(path);
      else files.set(path, { ...files.get(path)!, id: replacement });
      return buildTree(store, files);
    };
    const result = mergeTrees(ctx, changeItem(base), changeItem(ours), changeItem(theirs));
    assert.deepEqual(result.history_warnings, [{ item_id: id, remedy: "pm merge reconcile" }]);
    assert.equal(historyId(result.tree), historyId(legacy.tree));
  }
  // An inherited conflict stays on the record even when this merge only changes its history.
  const conflicted = flattenTree(store, tree()).get(path)!;
  assert.ok(conflicted.conflicts?.length);
  const retainConflict = (revision: string) => {
    const files = flattenTree(store, revision);
    files.set(path, conflicted);
    return buildTree(store, files);
  };
  const carried = mergeTrees(ctx, retainConflict(base), retainConflict(ours), retainConflict(theirs));
  assert.deepEqual(carried.history_warnings, [{ item_id: id, remedy: "pm merge reconcile" }]);
  assert.equal(historyId(carried.tree), historyId(legacy.tree));
  assert.equal(itemFromRecord("config.json", {}), undefined);
  assert.equal(itemFromRecord(path, document(repo, id).metadata as RecordDocument)?.body, "");
});

for (const operation of ["rebase", "cherry-pick"] as const) {
  test(`${operation} verifies the shared history union`, async (t) => {
    const { repo, ids: [id] } = await fixture(t);
    writeEdit(repo, id, { priority: 1 }, 1, "left");
    const left = rawHistory(repo, id);
    commit(repo, [id]);
    repo.switchTo("right", now);
    writeEdit(repo, id, { status: "in_progress" }, 2, "right");
    const right = rawHistory(repo, id);
    commit(repo, [id]);
    if (operation === "rebase") repo.rebase("right", "main", author, now);
    else repo.cherryPick("main", author, now);
    const item = assertHistory(repo, id, left, right);
    assert.equal(item.priority, 1);
    assert.equal(item.status, "in_progress");
  });
}
