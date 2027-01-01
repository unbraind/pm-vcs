import "./helpers/isolate-session.ts";
import { testDepth } from "./support/depth.ts";
import { testEnvironment } from "./helpers/test-environment.ts";
/** Built and npm-packed acceptance against real SDK trackers under Node and Bun. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { makeTempDir, packageRoot } from "./helpers/tmp.ts";
import { installOfflinePackedConsumer } from "./helpers/offline-packed-consumer.ts";
import { discardChildCoverage } from "./helpers/sandbox.ts";
import { pmExecutable } from "../scripts/pm-environment.ts";

/** The exact SDK version this repository pins. Dependency updates move the pin, so the consumers assert the pin rather than a literal that every bump would break. */
const pinnedSdk: string = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).devDependencies["@unbrained/pm-cli"];
assert.match(pinnedSdk, /^\d+\.\d+\.\d+(?:-\d+)?$/, `the @unbrained/pm-cli devDependency must be an exact version, got ${pinnedSdk}`);

/** Identical consumer program exercises the built CLI harness and engine through package-owned imports. */
const consumer = `
import { testEnvironment } from ${JSON.stringify(new URL("./helpers/test-environment.ts", import.meta.url).href)};
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { PmClient } from "@unbrained/pm-cli/sdk";
import { createExtensionTestHarness, decodeToon } from "@unbrained/pm-cli/sdk/testing";
import { withRefusalResults } from ${JSON.stringify(new URL("./helpers/workspace-harness.ts", import.meta.url).href)};
import extension from "pm-vcs";
import { Repository } from "pm-vcs/dist/engine/repo.js";
import { writeFragmented, writeFragmentedFile, writeFragmentsFromFd, writeCdcFragmented, writeCdcFragmentedFile, writeCdcFragmentsFromFd, readFragmented, matchesFragmentedFile } from "pm-vcs/dist/engine/fragments.js";
import { writeManifest, encodeRecord, migratedFileId } from "pm-vcs/dist/engine/model.js";
import { mergeTrees } from "pm-vcs/dist/engine/rewrite.js";
import { buildTree, flattenTree, readWorkingStat } from "pm-vcs/dist/engine/worktree.js";
import { authorize, encodeLink } from "pm-vcs/dist/engine/composition.js";
import { cloneFrom, fetchFrom } from "pm-vcs/dist/engine/sync.js";
import { FileTransport } from "pm-vcs/dist/engine/transport.js";
import { ObjectStore, hashObject } from "pm-vcs/dist/engine/objects.js";
import { PackStorage } from "pm-vcs/dist/engine/packs.js";
import { SharedObjectStore } from "pm-vcs/dist/engine/instances.js";
import { collectGarbage } from "pm-vcs/dist/engine/gc.js";
import { destructionBoundary, inspectDestructions } from "pm-vcs/dist/engine/destruction.js";
import { durability } from "pm-vcs/dist/engine/durability.js";
import { writePrivateJson } from "pm-vcs/dist/engine/composition.js";
import { exportBundle, importBundleObjects, serializeBundle } from "pm-vcs/dist/engine/bundle.js";
const installedSdk = JSON.parse(readFileSync(createRequire(import.meta.url).resolve("@unbrained/pm-cli/package.json"), "utf8"));
assert.equal(installedSdk.version, ${JSON.stringify(pinnedSdk)});
const cliExecutable = process.argv[4];
if (process.argv[2] === "node-project-cli") {
  const version = spawnSync(process.execPath, [cliExecutable, "--version"], { env: testEnvironment(), encoding: "utf8" });
  assert.equal(version.status, 0, "Project-installed PM CLI unavailable before fixture setup: " + (version.error?.message ?? version.stderr + version.stdout));
  assert.equal(version.stdout.trim(), installedSdk.version, "Project-installed PM CLI version mismatch before fixture setup: expected " + installedSdk.version + ", got " + version.stdout.trim());
}
let root = join(process.cwd(), process.argv[2]); mkdirSync(root);
const client = new PmClient({ cwd: root, pmRoot: join(root, ".agents", "pm"), noExtensions: true });
await client.init("consumer", { defaults: true, author: "fixture" });
let repo = Repository.init(root); repo.identity(); repo.setAuthority("fixture", "consumer-read", "consumer-erase");
const author = { name: "Fixture", email: "fixture@example.invalid", timestamp: 1000, timezoneOffsetMinutes: 0 };
assert.equal(Boolean(process.versions.bun), process.argv[2].startsWith("bun-"));
repo.stage([]); const publicationBase = repo.commit({ message: "tracker", author }, new Date());
writeFileSync(join(root, "publication.bin"), Buffer.from([0, 255, 17])); repo.stage(["publication.bin"]);
const publicationTip = repo.commit({ message: "publication", author }, new Date());
// Native prepared roots survive GC in each built/npm artifact and runtime.
const preparedName = "refs/metadata/consumer-prepared";
const preparedA = repo.objects.write("blob", Buffer.from("consumer original root"));
const preparedB = repo.objects.write("blob", Buffer.from("consumer recoverable root"));
repo.refs.compareAndSwap(preparedName, null, preparedA);
const preparedTarget = join(repo.controlDirectory, preparedName);
const preparedSource = join(repo.controlDirectory, "refs/metadata/ref-" + process.pid + "-abcdef012345.lock");
writeFileSync(preparedSource, preparedB + "\\n");
const preparedCrash = Object.assign(new Error("prepared consumer interruption"), { code: "EINJECTED" });
destructionBoundary.visit = (step,path) => { if (step === "before-delete" && resolve(repo.controlDirectory,path)===preparedSource) throw preparedCrash; };
try { assert.throws(() => durability.rename(preparedSource, preparedTarget), error => error === preparedCrash); }
finally { destructionBoundary.visit = () => {}; }
assert.ok(!collectGarbage(repo).candidates.includes(preparedB));
collectGarbage(repo, true);
const preparedC = repo.objects.write("blob", Buffer.from("consumer replacement root"));
assert.throws(() => repo.refs.compareAndSwap(preparedName, preparedA, preparedC), { code: "ref_changed" });
assert.equal(repo.refs.read(preparedName), preparedB);
assert.equal(repo.objects.readTyped(preparedB, "blob").toString(), "consumer recoverable root");
repo.refs.compareAndSwap(preparedName, preparedB, preparedC);
// Uncertain prepared bytes cannot become deletion authority in any artifact/runtime.
const uncertainName="refs/metadata/consumer-uncertain";repo.refs.compareAndSwap(uncertainName,null,preparedA);
const uncertainB=repo.objects.write("blob",Buffer.from("uncertain consumer target"));
const uncertainTarget=join(repo.controlDirectory,uncertainName);const uncertainSource=join(repo.controlDirectory,"refs/metadata/ref-"+process.pid+"-abcdef654321.lock");writeFileSync(uncertainSource,uncertainB+"\\n");
destructionBoundary.visit=(step,path)=>{if(step==="before-delete"&&resolve(repo.controlDirectory,path)===uncertainSource)throw preparedCrash;};try{assert.throws(()=>durability.rename(uncertainSource,uncertainTarget),error=>error===preparedCrash);}finally{destructionBoundary.visit=()=>{};}
writeFileSync(uncertainSource,"foreign replacement");const uncertain=collectGarbage(repo,true);assert.equal(uncertain.publications.verification.status,"unverified");assert.deepEqual(uncertain.candidates,[]);assert.equal(uncertain.removed,0);assert.ok(repo.objects.has(uncertainB));
const uncertainC=repo.objects.write("blob",Buffer.from("uncertain consumer replacement"));repo.refs.compareAndSwap(uncertainName,preparedA,uncertainC);assert.equal(repo.refs.read(uncertainName),uncertainC);assert.equal(readFileSync(uncertainSource,"utf8"),"foreign replacement");collectGarbage(repo,true);assert.equal(repo.objects.has(uncertainB),false);


const publicationWire = new FileTransport(root, root);
// Explicit receiver authority for ordinary packed publication consumers.
for (const entry of repo.readIndex()) await publicationWire.lease({ action: "acquire", fileId: entry.fileId,
  refs: ["refs/heads/push-one", "refs/tags/push-two", "refs/heads/publish-one", "refs/tags/publish-two"], ttlMs: 86400000 });
const deliveredBytes = Buffer.from("consumer batch receipt 93284651");
const delivered = { type: "blob", payload: deliveredBytes, id: hashObject("blob", deliveredBytes) };
await publicationWire.uploadObjects([delivered, delivered]);
await publicationWire.uploadObjects([delivered]);
assert.deepEqual((await publicationWire.publish([], false, new Date())).added, [delivered.id]);
const partial = ["consumer native first 48519372", "consumer native second 76392814"].map(text => {
  const payload = Buffer.from(text); return { type: "blob", payload, id: hashObject("blob", payload) };
});
const blockedUpload = join(repo.controlDirectory, "objects", partial[1].id.slice(0, 2), partial[1].id.slice(2)); mkdirSync(blockedUpload, { recursive: true });
await assert.rejects(publicationWire.uploadObjects(partial));
assert.equal(repo.objects.has(partial[0].id), true); assert.equal(repo.objects.has(partial[1].id), false);
assert.deepEqual((await publicationWire.publish([], false, new Date())).added, []);
rmSync(blockedUpload, { recursive: true }); await publicationWire.uploadObjects(partial);
assert.deepEqual((await publicationWire.publish([], false, new Date())).added, [partial[1].id]);
const emptyPublication = serializeBundle(repo.objects, { refs: {}, prerequisites: [], objects: [] });
for (const mode of ["push", "publish"]) {
  const updates = [{ ref: "refs/heads/" + mode + "-one", expected: null, next: publicationTip }, { ref: "refs/tags/" + mode + "-two", expected: null, next: publicationBase }];
  const receipt = mode === "push" ? await publicationWire.push(emptyPublication, updates, false, new Date()) : await publicationWire.publish(updates, false, new Date());
  assert.deepEqual(receipt.updated, updates); assert.deepEqual(receipt.added, []);
  for (const update of updates) assert.equal(repo.refs.read(update.ref), update.next);
  const missing = [...updates.map(update => ({ ...update, expected: update.next })), { ref: "refs/heads/" + mode + "-missing", expected: null, next: "f".repeat(64) }];
  await assert.rejects(mode === "push" ? publicationWire.push(emptyPublication, missing, true, new Date()) : publicationWire.publish(missing, true, new Date()), error => error.code === "incomplete_bundle");
  assert.equal(repo.refs.read(missing.at(-1).ref), null);
}
const target = Repository.init(join(process.cwd(), process.argv[2] + "-target")); target.setAuthority("target", "target-read", "target-erase");
writeFileSync(join(target.root, "asset.bin"), Buffer.from([0, 255, 128, 19, 47])); target.stage(["asset.bin"]);
const pin = target.commit({ message: "pin", author }, new Date());
const link = { version: 1, repository: target.identity(), revision: pin, mappings: [{ source: "asset.bin", destination: "vendor/asset.bin" }] };
const harness = withRefusalResults(await createExtensionTestHarness(extension, { capabilities: ["commands", "schema"] }));
process.env.PM_SOURCE_WORKSPACE_ROOT = root;
// Random temporary names must recover the original pending publication in every shipped runtime.
const retryTarget=join(repo.controlDirectory,"retry-publication.json");let retryCrash=true;
destructionBoundary.visit=(step)=>{if(retryCrash&&step==="deleted"&&existsSync(retryTarget)){retryCrash=false;throw new Error("consumer publication interruption");}};
assert.throws(()=>writePrivateJson(retryTarget,{value:1}));destructionBoundary.visit=()=>{};
writePrivateJson(retryTarget,{value:2});assert.deepEqual(JSON.parse(readFileSync(retryTarget,"utf8")),{value:2});assert.equal(inspectDestructions(repo.controlDirectory).pending,0);
assert.equal(durability.unlink(retryTarget).status,"completed");assert.equal(existsSync(retryTarget),false);

// Physical path owners bind their namespace before any later cwd change.
const pathRoot=join(process.cwd(),process.argv[2]+"-relative");mkdirSync(pathRoot);
await new PmClient({cwd:pathRoot,pmRoot:join(pathRoot,".agents/pm"),noExtensions:true}).init("relative",{defaults:true,author:"fixture"});
Repository.init(pathRoot);const previousCwd=process.cwd();
try{
 process.chdir(pathRoot);const captured=new Repository(".");const store=new ObjectStore(".pmvcs/objects");const packs=new PackStorage("./.pmvcs/objects");const shared=new SharedObjectStore(".pmvcs/objects");const bytes=Buffer.from("packed consumer relative identity");const id=store.write("blob",bytes);captured.refs.compareAndSwap("refs/metadata/live",null,id);
 const shadow=join(pathRoot,"shadow");mkdirSync(shadow);writeFileSync(join(shadow,"guard"),"foreign namespace sentinel");process.chdir(shadow);
 const packed=packs.compact(store);assert.equal(packed.objects,1);assert.equal(packed.packs,1);assert.equal(packed.destruction.status,"completed");assert.deepEqual(shared.read(id).payload,bytes);packs.unpack(store);assert.equal(store.compact().destruction.status,"completed");assert.equal(collectGarbage(captured,true).destruction.status,"completed");assert.deepEqual(store.read(id).payload,bytes);assert.equal(existsSync(join(shadow,".pmvcs")),false);
 if(process.argv[2]==="node-project-cli"){
  const install=spawnSync(process.execPath,[cliExecutable,"package","install",process.argv[3],"--project"],{env:testEnvironment(),cwd:pathRoot,encoding:"utf8"});assert.equal(install.status,0,install.stderr);
  const selectedPath = "descriptor-fixture.txt";
  writeFileSync(join(pathRoot, selectedPath), "staged bytes");
  captured.stage([selectedPath]);
  writeFileSync(join(pathRoot, selectedPath), "changed after staging");
  const expected = captured.status().unstaged;
  assert.ok(expected.some(change => change.path === selectedPath));
  for (const format of [[], ["--json"]]) {
    const status = spawnSync(process.execPath, [cliExecutable, ...format, "vcs", "status"], { cwd: pathRoot, env: testEnvironment(), encoding: "utf8" });
    assert.equal(status.status, 0, status.stdout + status.stderr);
    const report = format.length ? JSON.parse(status.stdout) : decodeToon(status.stdout);
    assert.deepEqual(report.status.unstaged, expected);
  }
  const recoveryName="refs/metadata/cli-recovery";const recoveryB=store.write("blob",Buffer.from("CLI retained pending root"));captured.refs.compareAndSwap(recoveryName,null,id);
  const recoveryTarget=join(captured.controlDirectory,recoveryName);const recoverySource=join(captured.controlDirectory,"refs/metadata/ref-"+process.pid+"-654321fedcba.lock");writeFileSync(recoverySource,recoveryB+"\\n");const interruption=Object.assign(new Error("CLI prepared interruption"),{code:"EINJECTED"});destructionBoundary.visit=(step,path)=>{if(step==="before-delete"&&resolve(captured.controlDirectory,path)===recoverySource)throw interruption;};try{assert.throws(()=>durability.rename(recoverySource,recoveryTarget),error=>error===interruption);}finally{destructionBoundary.visit=()=>{};}
  for(const format of [[],["--json"]]){const preview=spawnSync(process.execPath,[cliExecutable,...format,"vcs","gc"],{env:testEnvironment(),cwd:pathRoot,encoding:"utf8"});assert.equal(preview.status,0,preview.stderr+preview.stdout);if(format.length){assert.equal(JSON.parse(preview.stdout).gc.publications.pending,1);assert.ok(!JSON.parse(preview.stdout).gc.candidates.includes(recoveryB));}else assert.match(preview.stdout,/publications/);assert.equal(captured.refs.read(recoveryName),id);}
  durability.recoverPublication(recoveryTarget);assert.equal(captured.refs.read(recoveryName),recoveryB);
  for(const format of [[],["--json"]]){const next=store.write("blob",Buffer.from("relative CLI "+format.length));captured.refs.compareAndSwap("refs/metadata/cli-"+format.length,null,next);const result=spawnSync(process.execPath,[cliExecutable,...format,"vcs","compact"],{env:testEnvironment(),cwd:pathRoot,encoding:"utf8"});assert.equal(result.status,0,result.stderr);if(format.length)assert.equal(JSON.parse(result.stdout).compact.destruction.status,"completed");else assert.match(result.stdout,/completed/);assert.deepEqual(store.read(next).payload,Buffer.from("relative CLI "+format.length));}
 }
}finally{process.chdir(previousCwd);}

// User-authored encodings are independent content; native receipts state that limit in every consumer.
for(const packed of [false,true]){
 const encodedRoot=join(process.cwd(),process.argv[2]+"-encoding-"+packed);mkdirSync(encodedRoot);
 await new PmClient({cwd:encodedRoot,pmRoot:join(encodedRoot,".agents/pm"),noExtensions:true}).init("encoded",{defaults:true,author:"fixture"});
 const encodedRepo=Repository.init(encodedRoot);encodedRepo.setAuthority("fixture","proof-read","proof-erase");
 const selected=Buffer.from("native proof selected marker 938215");writeFileSync(join(encodedRoot,"asset"),selected);encodedRepo.stage(["asset"]);
 let encoded=selected;for(let layer=0;layer<8;layer++)encoded=Buffer.from(encoded.toString("base64"));
 const independent=encodedRepo.objects.write("blob",encoded);if(packed)encodedRepo.objects.compact();
 const receipt=encodedRepo.obliterate("asset","proof-erase","incident",new Date());
 assert.equal(receipt.guarantee.kind,"native-provenance");assert.ok(receipt.guarantee.excluded.includes("user-authored alternate encodings"));
 assert.equal(receipt.storage.accountable,true);assert.equal(encodedRepo.objects.denials()[0].pending,false);assert.equal(existsSync(join(encodedRoot,"asset")),false);assert.deepEqual(encodedRepo.objects.read(independent).payload,encoded);
}
// Imported origins without certificates must still refuse before deleting anything, in every surface.
const proofRoot=join(process.cwd(),process.argv[2]+"-verification");mkdirSync(proofRoot);
await new PmClient({cwd:proofRoot,pmRoot:join(proofRoot,".agents/pm"),noExtensions:true}).init("proof",{defaults:true,author:"fixture"});
const proofRepo=Repository.init(proofRoot);proofRepo.setAuthority("fixture","proof-read","proof-erase");
const selectedProof=Buffer.from("native proof selected marker 938215");writeFileSync(join(proofRoot,"asset"),selectedProof);proofRepo.stage(["asset"]);
let nestedProof=selectedProof;for(let layer=0;layer<8;layer++)nestedProof=Buffer.from(nestedProof.toString("base64"));
proofRepo.objects.accept([{type:"blob",id:hashObject("blob",nestedProof),payload:nestedProof}],true);const proofToken=join(process.cwd(),process.argv[2]+".proof-token");writeFileSync(proofToken,"proof-erase");
for(const packed of [false,true]){
 if(packed)proofRepo.objects.compact();
 assert.throws(()=>proofRepo.obliterate("asset","proof-erase","incident",new Date()),error=>error.status==="unverified"&&error.bound==="uncatalogued_provenance");
 process.env.PM_SOURCE_WORKSPACE_ROOT = proofRoot;
 const refused=await harness.runCommand({command:"vcs obliterate",args:["asset"],pmRoot:proofRoot,options:{eraseTokenFile:proofToken,reason:"incident"}}).finally(() => {
   process.env.PM_SOURCE_WORKSPACE_ROOT = root;
 });assert.match(String(refused.errorMessage),/Native provenance is unknown/);assert.equal(refused.handled,false);assert.equal(proofRepo.objects.denials().length,0);
}
const liveProof=proofRepo.objects.write("blob",Buffer.from("newly protected proof object"));const deadProof=proofRepo.objects.write("blob",Buffer.from("collectible proof object"));
let interrupted=false;destructionBoundary.visit=(step,path)=>{if(!interrupted&&step==="intent-persisted"&&path.startsWith(join(proofRepo.controlDirectory,"destruction"))&&JSON.parse(readFileSync(path,"utf8")).entries.some(entry=>entry.path.endsWith(liveProof.slice(2)))){interrupted=true;throw new Error("interrupt proof GC");}};
assert.throws(()=>collectGarbage(proofRepo,true),/interrupt proof GC/);destructionBoundary.visit=()=>{};
proofRepo.refs.compareAndSwap("refs/metadata/protected",null,liveProof);assert.equal(collectGarbage(proofRepo,true).applied,true);assert.equal(proofRepo.objects.has(liveProof),true);assert.equal(proofRepo.objects.has(deadProof),false);assert.ok(inspectDestructions(proofRepo.controlDirectory).superseded>0);
if(process.argv[2]==="node-project-cli"){
 proofRepo.objects.accept([{type:"blob",id:hashObject("blob",nestedProof),payload:nestedProof}],true);proofRepo.objects.compact();
 const install=spawnSync(process.execPath,[cliExecutable,"package","install",process.argv[3],"--project"],{env:testEnvironment(),cwd:proofRoot,encoding:"utf8"});assert.equal(install.status,0,install.stderr);
 for(const format of [[],["--json"]]){
  const refused=spawnSync(process.execPath,[cliExecutable,...format,"vcs","obliterate","asset","--erase-token-file",proofToken,"--reason","incident"],{env:testEnvironment(),cwd:proofRoot,encoding:"utf8"});assert.notEqual(refused.status,0);assert.match(refused.stdout+refused.stderr,/Native provenance is unknown/);assert.doesNotMatch(refused.stdout,/accountable[\\" :]+true/);assert.equal(proofRepo.objects.denials().length,0);
 }
}

assert.equal(JSON.parse(readFileSync(join(repo.controlDirectory, "authority.json"), "utf8")).version, 2);
const newRead = join(process.cwd(), process.argv[2] + ".new-read"); const newErase = join(process.cwd(), process.argv[2] + ".new-erase"); const currentErase = join(process.cwd(), process.argv[2] + ".current-erase");
writeFileSync(newRead, "consumer-read-next"); writeFileSync(newErase, "consumer-erase-next"); writeFileSync(currentErase, "consumer-erase");
const rotationOptions = { principal: "rotated", readTokenFile: newRead, eraseTokenFile: newErase };
const beforeGrant = readFileSync(join(repo.controlDirectory, "authority.json"));
for (const extra of [{}, { regenerateLegacy: true }, { currentEraseTokenFile: newErase }]) {
  const refused = await harness.runCommand({ command: "vcs authority", pmRoot: join(root, ".agents/pm"), options: { ...rotationOptions, ...extra } });
  assert.ok(refused.errorMessage); assert.deepEqual(readFileSync(join(repo.controlDirectory, "authority.json")), beforeGrant);
}
const rotation = await harness.runCommand({ command: "vcs authority", pmRoot: join(root, ".agents/pm"), options: { ...rotationOptions, currentEraseTokenFile: currentErase } });
assert.equal(rotation.errorMessage, undefined); assert.equal(authorize(repo.controlDirectory, "erase", "consumer-erase-next"), "rotated");
repo.setAuthority("fixture", "consumer-read", "consumer-erase", { currentEraseCredential: "consumer-erase-next" });
repo.addLayer("ordinary-path", new Map([["src/search/a.txt", { content: Buffer.from("ordinary path overlay"), executable: false }]]));
assert.equal(readFileSync(join(root, "src/search/a.txt"), "utf8"), "ordinary path overlay"); repo.removeLayer("ordinary-path");
const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { env: testEnvironment(), encoding: "utf8" }); assert.equal(dead.status, 0);
writeFileSync(join(repo.controlDirectory, "objects.lock"), dead.stdout);
const recovered = await harness.runCommand({ command: "vcs recover-lock", pmRoot: root }); assert.equal(recovered.errorMessage, undefined); assert.equal(existsSync(join(repo.controlDirectory, "objects.lock")), false);
const legacy = Repository.init(join(process.cwd(), process.argv[2] + "-legacy"));
assert.equal((await new FileTransport(legacy.root, legacy.root).advertise()).repositoryId, undefined); assert.equal(existsSync(join(legacy.controlDirectory, "identity")), false);
const spec = join(process.cwd(), process.argv[2] + ".link.json"); writeFileSync(spec, JSON.stringify(link, null, 2) + "\\n");
const staged = await harness.runCommand({ command: "vcs link", args: ["dependency.link"], pmRoot: root, options: { spec } }); assert.equal(staged.errorMessage, undefined);
assert.deepEqual(readFileSync(join(root, "dependency.link")), encodeLink(link));
writeFileSync(spec, encodeLink(link).toString() + "\\n");
const restaged = await harness.runCommand({ command: "vcs link", args: ["dependency.link"], pmRoot: root, options: { spec } }); assert.equal(restaged.errorMessage, undefined); assert.deepEqual(restaged.result, staged.result);
const beforeIndex = readFileSync(join(repo.controlDirectory, "index")); const beforeObjects = repo.objects.inventory();
for (const input of ["{", "null", "[]", JSON.stringify({ ...link, extra: true })]) {
  writeFileSync(spec, input); const refused = await harness.runCommand({ command: "vcs link", args: ["invalid.link"], pmRoot: root, options: { spec } });
  assert.equal(refused.errorCode, "bad_link"); assert.deepEqual(readFileSync(join(repo.controlDirectory, "index")), beforeIndex); assert.deepEqual(repo.objects.inventory(), beforeObjects);
}
const largeLink = { ...link, mappings: Array.from({ length: 400 }, (_, i) => {
  const hex = createHash("sha256").update("mapping-" + i).digest("hex");
  return { source: "src/" + hex.slice(0, 16) + "/" + i + ".bin", destination: "vendor/" + hex.slice(16, 32) + "/" + i + ".bin" };
}) };
const largeLinkId = repo.stageLink("large.link", largeLink); assert.equal(repo.links().find(entry => entry.path === "large.link").id, largeLinkId);
repo.commit({ message: "descriptor", author }, new Date());
writeFileSync(join(target.root, "asset.bin"), "branch moved"); target.stage(["asset.bin"]); target.commit({ message: "move", author }, new Date());
repo.resolveLink("dependency.link", target, "target-read", "resolved"); assert.deepEqual(readFileSync(join(root, "vendor/asset.bin")), Buffer.from([0, 255, 128, 19, 47]));
assert.equal(repo.status().excludedLayers[0].name, "resolved"); assert.throws(/** Explicit staging remains masked in the real consumer. */ () => repo.stage(["vendor/asset.bin"]), /** Assert the stable typed refusal. */ error => error.code === "layer_excluded"); repo.stage([]); repo.removeLayer("resolved");
const retired = join(process.cwd(), process.argv[2] + "-retired");
repo.linkInstance("retired", retired); repo.unlinkInstance("retired"); rmSync(retired, { recursive: true });
const pruneToken = join(process.cwd(), process.argv[2] + ".prune-token"); writeFileSync(pruneToken, "consumer-erase");
const pruned = await harness.runCommand({ command: "vcs instance prune-retired", args: ["../" + process.argv[2] + "-retired"], pmRoot: root, options: { eraseTokenFile: pruneToken, reason: "retired" } });
assert.equal(pruned.errorMessage, undefined); assert.equal(repo.operations.read().at(-1).command, "prune-retired-instance");
// The publication fixture intentionally retains foreign ref bytes and uncertified arrivals.
// Its ownership guard must refuse; a complete native-erasure receipt uses an independent known-origin history.
writeFileSync(join(root,"guarded-secret.bin"),"consumer guard refusal marker 876193");repo.stage(["guarded-secret.bin"]);
assert.throws(()=>repo.obliterate("guarded-secret.bin","consumer-erase","incident",new Date()),{code:"unsupported_erasure_storage"});
assert.equal(readFileSync(uncertainSource,"utf8"),"foreign replacement");assert.equal(repo.objects.denials().length,0);
root=join(process.cwd(),process.argv[2]+"-erasure");mkdirSync(root);
process.env.PM_SOURCE_WORKSPACE_ROOT = root;
await new PmClient({cwd:root,pmRoot:join(root,".agents/pm"),noExtensions:true}).init("erasure",{defaults:true,author:"fixture"});
repo=Repository.init(root);repo.identity();repo.setAuthority("fixture","consumer-read","consumer-erase");
repo.stageLink("dependency.link",link);repo.commit({message:"known native origin",author},new Date());
writeFileSync(join(root, "secret.bin"), "consumer unique permanent bytes 638529"); repo.stage(["secret.bin"]); const revision = repo.commit({ message: "secret", author }, new Date());
const token = join(process.cwd(), process.argv[2] + ".erase-token"); writeFileSync(token, "consumer-erase");
writeFileSync(join(repo.controlDirectory, "objects.lock"), dead.stdout); writeFileSync(token, "wrong-consumer-erase");
const denied = await harness.runCommand({ command: "vcs obliterate", args: ["secret.bin"], pmRoot: root, options: { eraseTokenFile: token, reason: "incident", recoverLock: true } });
assert.match(String(denied.errorMessage), /authority|credential|Unauthorized/i); assert.equal(readFileSync(join(repo.controlDirectory, "objects.lock"), "utf8"), dead.stdout);
writeFileSync(token, "consumer-erase");
const toolRoot = join(root, "vendor/lib"); mkdirSync(toolRoot, { recursive: true });
const gitfile = Buffer.from("gitdir: ../../.git/modules/lib\\n"); writeFileSync(join(toolRoot, ".git"), gitfile);
const toolBytes = Buffer.from("consumer unique permanent bytes 638529");
for (const name of ["CVS", "node_modules"]) writeFileSync(join(toolRoot, name), toolBytes);
const toolTarget = join(process.cwd(), process.argv[2] + ".tool-target"); writeFileSync(toolTarget, toolBytes);
symlinkSync(toolTarget, join(toolRoot, ".hg"));
const erased = await harness.runCommand({ command: "vcs obliterate", args: ["secret.bin"], pmRoot: root, options: { eraseTokenFile: token, reason: "incident", recoverLock: true } }); assert.equal(erased.errorMessage, undefined);
assert.deepEqual(readFileSync(join(toolRoot, ".git")), gitfile);
for (const name of ["CVS", "node_modules"]) assert.deepEqual(readFileSync(join(toolRoot, name)), toolBytes);
assert.equal(readlinkSync(join(toolRoot, ".hg")), toolTarget); assert.deepEqual(readFileSync(toolTarget), toolBytes);
assert.equal(existsSync(join(repo.controlDirectory, "objects.lock")), false);
assert.equal(repo.readFileState(revision, "secret.bin").kind, "obliterated"); assert.deepEqual(repo.verify().corrupt, []);
const clone = Repository.open((await cloneFrom(root, join(process.cwd(), process.argv[2] + "-clone"), new Date())).root);
assert.equal(clone.identity(), repo.identity()); assert.equal(clone.readFileState(revision, "secret.bin").kind, "obliterated"); assert.equal(clone.links()[0].link.revision, pin);
// Real registry corruption must never stage private bytes through any artifact/runtime.
repo.addLayer("registry-repair", new Map([["private-repair.txt", { content: Buffer.from("private consumer bytes"), executable: false }]]));
const layersPath = join(repo.controlDirectory, "layers.json"); const layerBytes = readFileSync(layersPath);
const registryIndex = readFileSync(join(repo.controlDirectory, "index")); const registryObjects = repo.objects.inventory(); const registryOps = repo.operations.read();
writeFileSync(layersPath, "null"); assert.throws(() => repo.layers(), { code: "bad_layers" }); assert.throws(() => repo.stage([]), { code: "bad_layers" });
assert.deepEqual(readFileSync(join(repo.controlDirectory, "index")), registryIndex); assert.deepEqual(repo.objects.inventory(), registryObjects); assert.deepEqual(repo.operations.read(), registryOps);
assert.equal(readFileSync(join(root, "private-repair.txt"), "utf8"), "private consumer bytes"); writeFileSync(layersPath, layerBytes); repo.removeLayer("registry-repair");
// Legacy inputs are produced before erasure; provenance comes from their actual base.
const repaired = Repository.init(join(process.cwd(), process.argv[2] + "-writer-repair")); repaired.identity();
await new PmClient({ cwd: repaired.root, pmRoot: join(repaired.root, ".agents/pm"), noExtensions: true }).init("repair", { defaults: true, author: "fixture" });
repaired.setAuthority("fixture", "repair-read", "repair-erase");
const selectedBytes = Buffer.from("consumer terminal marker 71294638");
writeFileSync(join(repaired.root, "selected"), selectedBytes); writeFileSync(join(repaired.root, "owner"), "original owner bytes"); repaired.stage([]); repaired.commit({ message: "repair baseline", author }, new Date());
const owner = repaired.readIndex().find(entry => entry.path === "owner"); const selectedOwner = repaired.readIndex().find(entry => entry.path === "selected");
const legacyInputs = ["blob", "record"].map(type => {
  const path = "legacy-" + type;
  const payloads = type === "blob" ? ["a\\nb\\nc\\n", "A\\nb\\nc\\n", "a\\nb\\nC\\n"].map(text => Buffer.from(text)) : [{ left: "a", right: "c" }, { left: "A", right: "c" }, { left: "a", right: "C" }].map(encodeRecord);
  const ids = payloads.map(payload => repaired.objects.write(type, payload));
  return { type, path, owner: migratedFileId({ path, id: ids[0] }), trees: ids.map(id => buildTree(repaired.objects, new Map([[path, { id, mode: "100644" }]]))) };
});
repaired.obliterate("selected", "repair-erase", "incident", new Date());
const fragmentBytes = Buffer.from("independent consumer survivor 98364271\\n".repeat(8)); const fragmentSource = join(process.cwd(), process.argv[2] + ".fragment-source"); writeFileSync(fragmentSource, fragmentBytes);
const fragmentParams = { minChunkSize: 64, maxChunkSize: 64, mask: 1 };
// Observe the actual physical lease around original store writes in every artifact/runtime.
function completeWriter(action) {
  const original = repaired.objects.write; const leases = [];
  repaired.objects.write = function (...args) {
    const held = lstatSync(join(repaired.controlDirectory, "objects.lock"), { bigint: true }); leases.push(held.ino);
    return original.apply(this, args);
  };
  try { const value = action(); assert.ok(leases.length > 0); assert.equal(new Set(leases).size, 1); return value; }
  finally { repaired.objects.write = original; }
}
const fragmentResults = [completeWriter(() => writeFragmented(repaired.objects, fragmentBytes, 64, owner.fileId)), completeWriter(() => writeFragmentedFile(repaired.objects, fragmentSource, 64, owner.fileId)), completeWriter(() => writeCdcFragmented(repaired.objects, fragmentBytes, fragmentParams, owner.fileId)), completeWriter(() => writeCdcFragmentedFile(repaired.objects, fragmentSource, fragmentParams, owner.fileId))];
for (const cdc of [false, true]) {
  const fd = openSync(fragmentSource, "r");
  try {
    const fragments = completeWriter(() => cdc ? writeCdcFragmentsFromFd(repaired.objects, fd, fragmentBytes.length, fragmentParams, fragmentSource, owner.fileId) : writeFragmentsFromFd(repaired.objects, fd, fragmentBytes.length, 64, fragmentSource, owner.fileId));
    const manifest = { totalLength: fragmentBytes.length, fragments, ...(cdc ? { mode: "cdc" } : {}) }; fragmentResults.push({ manifestId: writeManifest(repaired.objects, manifest, owner.fileId), manifest });
  } finally { closeSync(fd); }
}
for (const result of fragmentResults) assert.deepEqual(readFragmented(repaired.objects, result.manifestId), fragmentBytes);
const fragmentObservation = readWorkingStat(process.cwd(), process.argv[2] + ".fragment-source").stat;
renameSync(fragmentSource, fragmentSource + ".original"); writeFileSync(fragmentSource, fragmentBytes);
assert.throws(() => matchesFragmentedFile(repaired.objects, fragmentResults[0].manifestId, fragmentSource, fragmentObservation), { code: "worktree_path_changed" });
renameSync(fragmentSource + ".original", fragmentSource);
assert.throws(() => writeFragmented(repaired.objects, fragmentBytes, 64, selectedOwner.fileId), { code: "file_obliterated" });
assert.throws(() => writeCdcFragmented(repaired.objects, selectedBytes, fragmentParams, owner.fileId), { code: "object_obliterated" });
assert.throws(() => writeFragmented(repaired.objects, fragmentBytes, 64), { code: "unattributed_arrival" });
repaired.writeIndex(repaired.readIndex().map(entry => entry.path === "owner" ? { ...entry, id: fragmentResults[0].manifestId } : entry)); writeFileSync(join(repaired.root, "owner"), fragmentBytes);
for (const input of legacyInputs) {
  const merged = mergeTrees({ store: repaired.objects, config: repaired.config, committer: author }, ...input.trees); assert.deepEqual(merged.conflicts, []);
  const entry = flattenTree(repaired.objects, merged.tree).get(input.path); assert.equal(entry.fileId, input.owner); repaired.writeIndex([...repaired.readIndex(), { path: input.path, ...entry }]);
}
repaired.commit({ message: "repaired writers", author }, new Date()); exportBundle(repaired.objects, repaired.refs, []);
const repairedClone = Repository.open((await cloneFrom(repaired.root, repaired.root + "-clone", new Date())).root); assert.deepEqual(readFileSync(join(repairedClone.root, "owner")), fragmentBytes); assert.deepEqual(repairedClone.verify().corrupt, []);
const warmedDenial = repo.objects.denials()[0];
const durablePaths = [join(repo.controlDirectory, "denials.json"), join(repo.controlDirectory, "objects", warmedDenial.id.slice(0, 2), warmedDenial.id.slice(2))];
const durableSnapshot = () => durablePaths.map(path => {
  const stat = lstatSync(path, { bigint: true }); return { ino: stat.ino, mtime: stat.mtimeNs, ctime: stat.ctimeNs, bytes: readFileSync(path) };
});
const durableBefore = durableSnapshot(); const repeatedBundle = exportBundle(repo.objects, repo.refs, []);
for (let repeat = 0; repeat < 2; repeat += 1) {
  assert.deepEqual(importBundleObjects(repo.objects, repeatedBundle).added, []);
  assert.deepEqual(durableSnapshot(), durableBefore); assert.equal(repo.objects.denials()[0], warmedDenial);
}
await new FileTransport(root, root).push(repeatedBundle, [], false, new Date());
assert.deepEqual(durableSnapshot(), durableBefore); assert.equal(repo.objects.denials()[0], warmedDenial);
assert.deepEqual(clone.objects.denials(), repo.objects.denials());
assert.deepEqual([...repo.objects.walkInventory()], repo.objects.inventory());
const legacyWire = new FileTransport(root, root); const legacyRequests = [];
const legacyAdapter = { url: legacyWire.url,
  advertise: async () => { const result = await legacyWire.advertise(); return { ...result, capabilities: result.capabilities.filter(capability => capability !== "object-fetch") }; },
  fetch: async (refs, haves) => { legacyRequests.push([...refs]); return legacyWire.fetch(refs, haves); },
  push: (...args) => legacyWire.push(...args), missingObjects: (...args) => legacyWire.missingObjects(...args),
  uploadObjects: (...args) => legacyWire.uploadObjects(...args), publish: (...args) => legacyWire.publish(...args) };
const localTag = clone.commit({ message: "local tag", author, allowEmpty: true }, new Date());
repo.refs.compareAndSwap("refs/tags/legacy-conflict", null, revision); clone.refs.compareAndSwap("refs/tags/legacy-conflict", null, localTag);
const beforeLegacyRefs = clone.refs.list("refs/"); const beforeLegacyLog = clone.operations.read(); const beforeLegacyIndex = clone.readIndex();
for (let repeat = 0; repeat < 2; repeat++) {
  const report = await fetchFrom(clone, "origin", new Date(), legacyAdapter);
  assert.equal(report.upToDate, true); assert.deepEqual(report.added, []); assert.deepEqual(report.conflictingTags, ["legacy-conflict"]);
}
const expectedLegacyRefs = [...repo.refs.list("refs/heads/"), ...repo.refs.list("refs/tags/")].map(entry => entry.name).filter(name => name !== "refs/tags/legacy-conflict");
assert.deepEqual(legacyRequests, [expectedLegacyRefs, expectedLegacyRefs]);
assert.deepEqual(clone.refs.list("refs/"), beforeLegacyRefs); assert.deepEqual(clone.operations.read(), beforeLegacyLog); assert.deepEqual(clone.readIndex(), beforeLegacyIndex);

for (const caller of ["hub", "linked"]) {
  const hub = join(process.cwd(), process.argv[2] + "-custom-" + caller); mkdirSync(hub);
  const tracker = join(hub, "custom/team");
  await new PmClient({ cwd: hub, pmRoot: tracker, noExtensions: true }).init("custom", { defaults: true, author: "fixture" });
  Repository.init(hub); const custom = Repository.open(hub, tracker);
  custom.setAuthority("fixture", "custom-read", "custom-erase"); assert.deepEqual(custom.config.recordPaths, []);
  const selected = Buffer.from("packed-custom-" + caller + "-selected-marker-928463");
  writeFileSync(join(hub, "secret.bin"), selected); custom.stage(["secret.bin"]); custom.commit({ message: "custom", author }, new Date());
  const sibling = hub + "-sibling"; custom.linkInstance("shared", sibling);
  const siblingTracker = join(sibling, "custom/team");
  await new PmClient({ cwd: sibling, pmRoot: siblingTracker, noExtensions: true }).init("custom", { defaults: true, author: "fixture" });
  const runtimePaths = ["runtime/cache", "search/cache", "locks/item.lock", "transactions/state", "checkpoints/point"];
  for (const root of [tracker, siblingTracker]) for (const path of runtimePaths) {
    mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), selected);
  }
  const invoked = Repository.open(caller === "hub" ? hub : sibling, caller === "hub" ? tracker : siblingTracker);
  for (const root of [hub, sibling]) {
    const copy = join(root, "unrelated/custom/team/runtime/cache"); mkdirSync(join(copy, ".."), { recursive: true }); writeFileSync(copy, selected);
    assert.equal(invoked.obliterate("secret.bin", "custom-erase", "incident", new Date()).guarantee.kind, "native-provenance");
    assert.deepEqual(readFileSync(copy), selected); rmSync(join(root, "unrelated"), { recursive: true });
  }
  invoked.obliterate("secret.bin", "custom-erase", "incident", new Date());
  for (const root of [hub, sibling]) assert.equal(existsSync(join(root, "secret.bin")), false);
  for (const root of [tracker, siblingTracker]) for (const path of runtimePaths) assert.deepEqual(readFileSync(join(root, path)), selected);
}
if (process.argv[2] === "node-project-cli") {
  const installed = spawnSync(process.execPath, [cliExecutable, "package", "install", process.argv[3], "--project"], { env: testEnvironment(), cwd: root, encoding: "utf8" }); assert.equal(installed.status, 0, installed.stderr + installed.stdout);
  for (const input of [JSON.stringify(link, null, 2), encodeLink(link).toString() + "\\n"]) {
    writeFileSync(spec, input);
    const linked = spawnSync(process.execPath, [cliExecutable, "--json", "vcs", "link", "operator.link", "--spec", spec], { env: testEnvironment(), cwd: root, encoding: "utf8" });
    assert.equal(linked.status, 0, linked.stderr + linked.stdout); assert.deepEqual(readFileSync(join(root, "operator.link")), encodeLink(link));
  }
  const cliIndex = readFileSync(join(repo.controlDirectory, "index")); const cliObjects = repo.objects.inventory();
  writeFileSync(spec, "null");
  const invalidLink = spawnSync(process.execPath, [cliExecutable, "--json", "vcs", "link", "invalid.link", "--spec", spec], { env: testEnvironment(), cwd: root, encoding: "utf8" });
  assert.notEqual(invalidLink.status, 0); assert.match(invalidLink.stderr + invalidLink.stdout, /bad_link/);
  assert.deepEqual(readFileSync(join(root, "operator.link")), encodeLink(link)); assert.deepEqual(readFileSync(join(repo.controlDirectory, "index")), cliIndex); assert.deepEqual(repo.objects.inventory(), cliObjects);
}
for (const deniedSide of ["base", "ours", "theirs"]) {
  const mergedRepo = Repository.init(join(process.cwd(), process.argv[2] + "-merge-" + deniedSide));
  const pmRoot = join(mergedRepo.root, ".agents/pm");
  await new PmClient({ cwd: mergedRepo.root, pmRoot, noExtensions: true }).init("merge", { defaults: true, author: "fixture" });
  mergedRepo.setAuthority("fixture", "merge-read", "merge-erase"); mergedRepo.identity();
  mergedRepo.stage([]); mergedRepo.commit({ message: "tracker", author }, new Date());
  const record = bytes => { writeFileSync(join(mergedRepo.root, "p"), bytes); mergedRepo.stage(["p"]); mergedRepo.commit({ message: "file", author }, new Date()); };
  if (deniedSide === "base") record("terminal consumer base 846319");
  const base = mergedRepo.refs.resolveHead(); mergedRepo.createBranch("left", base, new Date()); mergedRepo.createBranch("right", base, new Date());
  if (deniedSide !== "base") { mergedRepo.switchTo(deniedSide === "ours" ? "left" : "right", new Date()); record("terminal consumer side 846319"); }
  const terminal = mergedRepo.readIndex().find(entry => entry.path === "p"); mergedRepo.obliterate("p", "merge-erase", "incident", new Date());
  const denials = readFileSync(join(mergedRepo.controlDirectory, "denials.json"));
  for (const branch of ["left", "right"]) {
    if (deniedSide === "ours" && branch === "left" || deniedSide === "theirs" && branch === "right") continue;
    mergedRepo.switchTo(branch, new Date());
    if (deniedSide === "base") mergedRepo.writeIndex(mergedRepo.readIndex().filter(entry => entry.path !== "p"));
    record("unrelated consumer " + branch); assert.notEqual(mergedRepo.readIndex().find(entry => entry.path === "p").fileId, terminal.fileId);
  }
  mergedRepo.switchTo("left", new Date()); const ours = mergedRepo.readIndex().find(entry => entry.path === "p");
  let result;
  if (process.argv[2] === "node-project-cli") {
    const installed = spawnSync(process.execPath, [cliExecutable, "package", "install", process.argv[3], "--project"], { env: testEnvironment(), cwd: mergedRepo.root, encoding: "utf8" }); assert.equal(installed.status, 0, installed.stderr + installed.stdout);
    const merged = spawnSync(process.execPath, [cliExecutable, "--json", "vcs", "merge", "right", "--message", "denied merge"], { env: testEnvironment(), cwd: mergedRepo.root, encoding: "utf8" });
    assert.equal(merged.status, 0, merged.stderr + merged.stdout); result = JSON.parse(merged.stdout).merge;
  } else result = mergedRepo.merge("right", { message: "denied merge", author }, new Date());
  assert.equal(result.clean, false); assert.ok(result.conflicts.some(conflict => conflict.path === "p" && conflict.reason === "content"));
  const retained = mergedRepo.readIndex().find(entry => entry.path === "p"); assert.equal(retained.id, ours.id); assert.equal(retained.fileId, ours.fileId);
  if (deniedSide === "ours") assert.equal(existsSync(join(mergedRepo.root, "p")), false);
  else assert.equal(readFileSync(join(mergedRepo.root, "p"), "utf8"), "unrelated consumer left");
  assert.deepEqual(readFileSync(join(mergedRepo.controlDirectory, "denials.json")), denials);
}
process.stdout.write(JSON.stringify({ runtime: process.argv[2], sdk: installedSdk.version, linked: true, layers: true, erased: true, clone: true, deniedMerge: true, publication: true }));
`;

test("built and npm-packed SDK10 Node/native Bun consumers and project-installed CLI execute composition and denied merges", /** Use a packed artifact and real peer dependency instead of SDK doubles. */ async (t) => {
  const temporary = makeTempDir();
  try {
    // Keep the regression cold even when the invoking user's npm cache is warm.
    const npmEnvironment = testEnvironment({ ...discardChildCoverage(), npm_config_cache: join(temporary.root, "npm-cache") });
    for (const key of Object.keys(npmEnvironment)) if (key.toLowerCase() === "npm_config_allow_scripts") delete npmEnvironment[key];
    const packed = spawnSync("npm", ["pack", "--ignore-scripts", "--pack-destination", temporary.root], { cwd: packageRoot, env: npmEnvironment, encoding: "utf8", timeout: 120_000 });
    assert.equal(packed.status, 0, packed.stderr);
    const archive = join(temporary.root, packed.stdout.trim().split(/\r?\n/).at(-1)!);
    const project = join(temporary.root, "consumer"); mkdirSync(project);
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "composition-consumer", private: true, type: "module" }));
    installOfflinePackedConsumer(archive, project, npmEnvironment);
    // The consumer uses the actual pinned SDK and its installed dependency graph.
    symlinkSync(join(packageRoot, "node_modules", "@unbrained"), join(project, "node_modules", "@unbrained"), "junction");
    const design = readFileSync(join(project, "node_modules", "pm-vcs", "docs", "links-layers-obliteration.md"), "utf8"); assert.match(design, /Typed obliteration/);
    assert.match(readFileSync(join(project,"node_modules","pm-vcs","docs","indexed-packs.md"),"utf8"), /store\.compact|objects\.compact/u);
    assert.match(readFileSync(join(project,"node_modules","pm-vcs","docs","destructive-operations.md"),"utf8"), /superseded/u);
    assert.match(design, /--current-erase-token-file/); assert.doesNotMatch(design, /PR[0-9]+|Review ID|Verified disposition|Renewed finding|source-only/);
    const built = consumer.replace('from "pm-vcs"', `from ${JSON.stringify(pathToFileURL(join(packageRoot, "dist", "index.js")).href)}`).replaceAll(/"pm-vcs\/dist\/([^" ]+)"/g, /** Bind the same consumer to built files for direct built-package acceptance. */ (_match, path: string) => JSON.stringify(pathToFileURL(join(packageRoot, "dist", path)).href));
    writeFileSync(join(project, "built.mjs"), built); writeFileSync(join(project, "packed.mjs"), consumer);
    const environment = { ...testEnvironment(), ...discardChildCoverage() };
    const unavailable = spawnSync(process.execPath, ["packed.mjs", "node-project-cli", archive, join(project, "missing-cli.js")], { cwd: project, env: environment, encoding: "utf8", timeout: 120_000 });
    assert.equal(unavailable.status, 1); assert.match(unavailable.stderr, /Project-installed PM CLI unavailable before fixture setup/);
    console.log("consumer prerequisite: unavailable CLI, actual exit 1 before fixture setup");
    assert.equal(existsSync(join(project, "node-project-cli")), false);
    writeFileSync(join(project, "wrong-version.mjs"), consumer.replace("version.stdout.trim(), installedSdk.version", 'version.stdout.trim(), "2026.8.1"'));
    const wrongVersion = spawnSync(process.execPath, ["wrong-version.mjs", "node-project-cli", archive, pmExecutable], { cwd: project, env: environment, encoding: "utf8", timeout: 120_000 });
    assert.equal(wrongVersion.status, 1); assert.match(wrongVersion.stderr, /Project-installed PM CLI version mismatch before fixture setup/);
    console.log("consumer prerequisite: mismatched CLI version, actual exit 1 before fixture setup");
    assert.equal(existsSync(join(project, "node-project-cli")), false);
    const bunAvailable = spawnSync("bun", ["--version"], { env: testEnvironment(), stdio: "ignore" }).status === 0;
    for (const [runtime, script, scenario] of [[process.execPath, "built.mjs", "node-built"], [process.execPath, "packed.mjs", "node-packed"], ["bun", "built.mjs", "bun-built"], ["bun", "packed.mjs", "bun-packed"], [process.execPath, "packed.mjs", "node-project-cli"]]) {
      const skip = testDepth(5, 1) === 1 && scenario !== "node-project-cli" ? "deep retains built, packed SDK and native Bun combinations" : runtime === "bun" && !bunAvailable ? "Bun is unavailable (bun --version failed)" : false;
      await t.test(scenario, { skip }, () => {
        // The installed CLI scenario runs multiple real CLI and package-install processes serially.
        const result = spawnSync(runtime, [script, scenario, archive, pmExecutable], { cwd: project, env: environment, encoding: "utf8", timeout: 900_000 });
        assert.equal(result.status, 0, `${scenario}: ${result.signal ?? result.error ?? "nonzero exit"}; ${result.stderr}`); assert.deepEqual(JSON.parse(result.stdout), { runtime: scenario, sdk: pinnedSdk, linked: true, layers: true, erased: true, clone: true, deniedMerge: true, publication: true });
        console.log(`consumer scenario ${scenario}: ${result.stdout}`);
      });
    }
  } finally { temporary.cleanup(); }
});
