// SPDX-License-Identifier: MIT
// One Type declarations file, two independent controllers, two local chains (issue 28; docs/design/
// shared-type-declarations.md). Each chain is an anvil this file starts on 127.0.0.1, ports 18900 to 18949, under a
// watchdog and stops by its own pid. Neither controller holds the key that signed the file.
//
//   - prague: the deployment stops before the first registration; a stranger registers one Type of its own, one
//     standard Type with the same signature and one with another valid signature by the same key; the deployment is
//     resumed from the kept copy alone and verified, and the manifest says what the chain holds. During the resume the
//     stranger registers a third one just ahead of the deployment's own call, which then succeeds and installs nothing:
//     the deployment gets no credit for it (issue 39). A changed, missing or different input is refused before anything
//     is sent. Edits of the planned input and of the installed state are found, with the owner's address and no key;
//   - shanghai: another controller, straight through;
//   - both: 13 of 13 Type ids, the same text record and topic path, other publication authors, separate bindings;
//   - the closed fixture: up, verify and reset use the kept copy, and its strict checks stay: one more registration is
//     a failure there.
//
// The publishers, the controllers and the stranger are anvil's own public accounts.
//
//   node --test tools/test/type-declarations-chain.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { closeSync, cpSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { concat, decodeEventLog, encodeFunctionData, keccak256, parseTransaction, toEventSelector, toHex, zeroHash } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { DEFAULTS, FACTORIES, FACTORY_RUNTIME, PURPOSE, T, artifact, buildPlan, declarationDigest, keys, validate } from "../deploy-plan.mjs";
import { PUBLIC_DEV_MNEMONIC, deploy } from "../efs-deploy.mjs";
import { clients, down, reset, up, verify, verifyChain } from "../efs-fixture.mjs";
import { allocate, procInfo, procMatches, release } from "../fixture-registry.mjs";
import { CALL_NOTE, RETAINED_FILE, declarationsDigest, declarationsText } from "../type-declarations.mjs";
import { otherSignatures } from "./other-signature.mjs";

const PORTS = [18900, 18949];
const tmp = mkdtempSync(join(tmpdir(), "efs-types-chain-test-"));
const home = join(tmp, "registry");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** anvil's public account `addressIndex`, with its key. */
const actor = (addressIndex) => {
  const account = mnemonicToAccount(PUBLIC_DEV_MNEMONIC, { addressIndex });
  return { address: account.address, key: toHex(account.getHdKey().privateKey) };
};
const [ANN, BEN, ANN_POSTER, BEN_POSTER, STRANGER] = [1, 2, 3, 4, 5].map(actor);
const started = [];
let file, text, standard, planError = null;

async function startChain(chainId, hardfork) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const lease = await allocate({ kind: "chain", name: `types-${chainId}-${attempt}`, range: PORTS, ttl: 900, home });
    const fd = openSync(join(tmp, `anvil-${chainId}-${attempt}.log`), "w");
    const child = spawn("perl", ["-e", "alarm 900; exec @ARGV", "anvil", "--host", "127.0.0.1", "--port", String(lease.port), "--chain-id", String(chainId), "--hardfork", hardfork, "--gas-limit", "60000000", "--disable-default-create2-deployer"], { detached: true, stdio: ["ignore", fd, fd] });
    closeSync(fd);
    child.unref();
    const url = `http://127.0.0.1:${lease.port}`;
    const rpc = async (method, params = []) => {
      const j = await (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
      if (j.error) throw new Error(`${method}: ${j.error.message}`);
      return j.result;
    };
    for (let i = 0; i < 200 && child.exitCode === null; i++) {
      await sleep(50);
      const p = procInfo(child.pid);
      if (!p || !/^(\S*\/)?anvil\s/.test(p.command)) continue;
      try {
        if (Number(await rpc("eth_chainId")) !== chainId) continue;
        started.push(p);
        release(lease.name, home);
        await rpc("anvil_setCode", [FACTORIES.arachnid.address, FACTORY_RUNTIME()]);
        return { url, rpc, chainId };
      } catch { /* not listening yet */ }
    }
    release(lease.name, home);
    try { process.kill(child.pid, "SIGKILL"); } catch { /* it never started: the port was taken */ }
  }
  throw new Error(`anvil did not start on any port from ${PORTS.join(" to ")}`);
}

before(async () => {
  try { standard = await buildPlan({ artifacts: "artifacts/prague" }); } catch (e) { planError = e.message.split("\n")[0]; return; }
  text = declarationsText(standard);
  file = join(tmp, "given.json");
  writeFileSync(file, text);
});
after(async () => {
  for (const p of started) {
    if (!procMatches(p)) continue;
    process.kill(p.pid, "SIGTERM");
    for (let i = 0; i < 50 && procInfo(p.pid); i++) await sleep(100);
    if (procInfo(p.pid)) process.kill(p.pid, "SIGKILL");
  }
  rmSync(tmp, { recursive: true, force: true });
});

const refused = async (promise, code) => {
  const e = await promise.then(() => null, (x) => x);
  assert.ok(e, `expected ${code}, but the call succeeded`);
  assert.equal(e.code, code, e.message);
  return e;
};
const json = (path) => JSON.parse(readFileSync(path, "utf8"));

/** Registrations by anyone: the public entry points, from an account that has nothing to do with the deployment. */
function registrar(url, chainId, plan, who) {
  const { wallet, pub } = clients(url, chainId, { key: who.key });
  const send = async (contract, address, functionName, args) => {
    const hash = await wallet.writeContract({ address, abi: artifact(contract).abi, functionName, args });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, "success", functionName);
    return receipt;
  };
  return async (p, declarationSig, alreadyStored) => {
    if (!alreadyStored) await send("DescriptorStore", plan.addresses.descriptorStore, "put", [p.descriptor, declarationSig]);
    return send("TypeRegistry", plan.addresses.registryProxy, "registerDescribed", [p.descriptor, declarationSig, p.instance, "0x"]);
  };
}

/** The Types a transaction installed, by the registry's own event: [typeId, blob]. A call that found the Type already
 *  there succeeds and has none. */
function installedBy(plan, receipt) {
  const event = artifact("TypeRegistry").abi.find((x) => x.type === "event" && x.name === "TypeRegistered");
  return receipt.logs.filter((l) => l.address.toLowerCase() === plan.addresses.registryProxy.toLowerCase() && l.topics[0] === toEventSelector(event))
    .map((l) => decodeEventLog({ abi: [event], topics: l.topics, data: l.data }).args).map((x) => [x.typeId, x.blob]);
}

/** Runs `run`, and `ahead` once, just before the transaction `matches` picks reaches the node. */
async function overtaken(matches, ahead, run) {
  const real = globalThis.fetch;
  let done = false;
  globalThis.fetch = async (endpoint, init) => {
    const asked = [JSON.parse(init?.body ?? "{}")].flat();
    if (!done && asked.some((c) => c.method === "eth_sendRawTransaction" && matches(parseTransaction(c.params[0])))) {
      done = true;
      await ahead();
    }
    return real(endpoint, init);
  };
  try { return await run(); } finally { globalThis.fetch = real; assert.ok(done, "the transaction to overtake was never sent"); }
}

/** What a later consumer does: publish a text and the topic path efs/notes, and read them back. */
const BODY = toHex("the same words on both chains");
const WORDS = [toHex("efs"), toHex("notes")];
async function publish({ url, chainId }, plan, who) {
  const { wallet, pub } = clients(url, chainId, { key: who.key });
  const a = plan.addresses, abis = plan.local.abis, ids = plan.profile.map((p) => p.typeId);
  const read = (contract, address, functionName, args = []) => pub.readContract({ address, abi: abis[contract], functionName, args });
  const reads = (fn, ...args) => read("LedgerReads", a.ledgerReads, fn, [a.ledgerProxy, ...args]);
  const author = keys.principal(who.address), topics = WORDS.map((w) => keys.record(ids[T.TOPIC_WORD], w));
  const path = concat(topics), topic = keys.record(ids[T.TOPIC], path), record = keys.record(ids[T.TEXT], BODY);
  const empty = { typeId: zeroHash, bodyHashOrRecordId: zeroHash, purpose: zeroHash, subject: zeroHash, role: zeroHash, target: zeroHash, expectedRevision: 0n, saltOrStrength: zeroHash };
  const publication = (t, body) => [{ ...empty, kind: 1, typeId: ids[t], bodyHashOrRecordId: keccak256(body) }, body];
  const under = { purpose: PURPOSE.CHILD_MARK, subject: topics[0], role: topic };
  const rows = [publication(T.TEXT, BODY), ...WORDS.map((w) => publication(T.TOPIC_WORD, w)), publication(T.TOPIC, path), [{ ...empty, kind: 3, ...under, target: topic }, "0x"]];
  const actions = rows.map(([x]) => x), bodies = rows.map(([, b]) => b);
  const marked = async (principal) => (await read("LensReader", a.lensReader, "resolve", [[principal], under, await reads("basis")]))[1];
  const before = await marked(author);
  const [nonce] = await read("LedgerCore", a.ledgerProxy, "nonceOf", [author]);
  const ctx = { nonce, deadline: 0n, expectedExecutionSet: await read("LedgerCore", a.ledgerProxy, "executionSet"), expectedAcceptanceProfile: await read("LedgerIngress", a.ingress, "acceptanceProfileOf", [a.ledgerProxy, actions]), expectedPrincipal: author };
  const hash = await wallet.sendTransaction({ to: a.ledgerProxy, data: encodeFunctionData({ abi: abis.LedgerCore, functionName: "execute", args: [actions, bodies, ctx, "0x"] }) });
  assert.equal((await pub.waitForTransactionReceipt({ hash })).status, "success");
  const admitted = async (id, body) => {
    const [status, header, found] = await reads("record", id);
    assert.deepEqual([status, found], [2, body]);
    const [, admission] = await reads("admission", header.firstAdmission);
    return (await reads("evidence", admission.publication))[1].principalId;
  };
  return { record, topic, author, recordAuthor: await admitted(record, BODY), topicAuthor: await admitted(topic, path), before: before.status, mark: await marked(author), marked, ledger: a.ledgerProxy, realm: plan.realm.realmId };
}

test("one file, two controllers, two targets: the same thirteen ids, records and topics; other authors, other bindings", { timeout: 900_000 }, async (t) => {
  if (planError) return t.skip(`artifacts not built: ${planError}`);
  assert.equal(new Set([standard.owner, ANN.address, BEN.address]).size, 3);
  const prague = await startChain(3133720, "prague");
  const run = { rpc: prague.url, chainId: prague.chainId, realmSalt: DEFAULTS.realmSalt, env: { EFS_DEPLOY_KEY: ANN.key }, artifacts: "artifacts/prague", out: join(tmp, "ann") };
  const kept = join(run.out, RETAINED_FILE);
  const plan = await buildPlan({ chainId: prague.chainId, key: null, owner: ANN.address, artifacts: "artifacts/prague", declarations: text });
  const own = await buildPlan({ chainId: prague.chainId, key: STRANGER.key, artifacts: "artifacts/prague" });
  const again = T.TEXT, unrelated = T.TOPIC_WORD;
  const [other] = otherSignatures([plan.profile[again].typeId]);
  const sameFirst = plan.profile.findIndex((p, i) => i !== again && p.refTypes.length === 0);
  const raced = plan.profile.findIndex((p, i) => i !== again && i !== sameFirst);
  const nonce = async () => Number(await prague.rpc("eth_getTransactionCount", [ANN.address, "latest"]));
  let ann, dep;

  await t.test("the input is kept before anything is sent, and a resume without it, or with another, sends nothing", async () => {
    const r = await deploy({ ...run, typeDeclarations: file, stopAfter: "R4" });
    assert.equal(r.partial, true);
    assert.equal(readFileSync(kept, "utf8"), text);
    const journal = json(join(run.out, "journal.json"));
    assert.deepEqual(journal.typeDeclarations, { sha256: declarationsDigest(text), set: "release" });
    const sent = await nonce();
    rmSync(kept);
    await refused(deploy({ ...run, resume: true }), "DECLARATION_INPUT");
    const theirs = declarationsText(own);
    writeFileSync(kept, theirs);
    await refused(deploy({ ...run, resume: true }), "DECLARATION_INPUT");
    writeFileSync(kept, text);
    const different = join(tmp, "different.json");
    writeFileSync(different, theirs);
    await refused(deploy({ ...run, resume: true, typeDeclarations: different }), "DECLARATION_INPUT");
    assert.equal(await nonce(), sent, "a refusal sends nothing");
  });

  await t.test("a stranger registers first: a Type of its own, a standard one as published, and one under another valid signature", async () => {
    const register = registrar(prague.url, prague.chainId, plan, STRANGER);
    assert.notEqual(own.profile[unrelated].typeId, plan.profile[unrelated].typeId);
    await register(own.profile[unrelated], own.profile[unrelated].declarationSig, false);
    await register(plan.profile[sameFirst], plan.profile[sameFirst].declarationSig, true);
    assert.notEqual(other, plan.profile[again].declarationSig);
    await register(plan.profile[again], other, false);
  });

  await t.test("the resume uses the kept copy, is verified, and the manifest keeps the planned and the observed apart", async () => {
    const lines = [];
    // both operators submit the same registration; the stranger's is mined first
    const race = plan.profile[raced];
    let theirs;
    const r = await overtaken(
      (tx) => tx.to?.toLowerCase() === plan.addresses.registryProxy.toLowerCase() && tx.data === encodeFunctionData({ abi: artifact("TypeRegistry").abi, functionName: "registerDescribed", args: [race.descriptor, race.declarationSig, race.instance, "0x"] }),
      async () => { theirs = await registrar(prague.url, prague.chainId, plan, STRANGER)(race, race.declarationSig, true); },
      () => deploy({ ...run, resume: true, log: (l) => lines.push(l) }),
    );
    assert.equal(r.verified.ok, true, r.verified.failures?.join("\n"));
    assert.ok(r.verified.notes.some((x) => x.includes(plan.profile[again].type)), r.verified.notes.join("\n"));
    assert.ok(lines.some((l) => l.includes(`reused from a file signed by ${standard.owner}`) && l.includes("this release's standard set")), lines.filter((l) => /Type/.test(l)).join("\n"));
    dep = json(join(run.out, "efs-deployment.json"));
    assert.deepEqual(validate(dep, "efs-deployment-2.schema.json"), []);
    assert.deepEqual([dep.controller.owner, dep.actors.declarationKey], [ANN.address, standard.owner]);
    assert.deepEqual(dep.typeDeclarations.planned, { sha256: declarationsDigest(text), set: "release" });
    for (const [i, row] of dep.typeDeclarations.installed.entries()) {
      const p = plan.profile[i], strange = i === again, first = strange || i === sameFirst;
      assert.deepEqual([row.typeId, row.declarationKey, row.asPlanned, row.signature, row.callTxHash === null], [p.typeId, standard.owner, !strange, strange ? other : p.declarationSig, first], p.type);
      assert.equal(row.blob === dep.profile[i].blob, !strange, p.type);
    }
    const { pub } = clients(prague.url, prague.chainId, { key: null });
    // the deployment's own call is recorded and succeeded, and it installed nothing: the stranger's did
    const row = dep.typeDeclarations.installed[raced];
    const ours = await pub.getTransactionReceipt({ hash: row.callTxHash });
    assert.deepEqual([ours.status, ours.from.toLowerCase()], ["success", ANN.address.toLowerCase()]);
    assert.notEqual(ours.transactionHash, theirs.transactionHash);
    assert.deepEqual([installedBy(plan, ours), installedBy(plan, theirs)], [[], [[race.typeId, row.blob]]]);
    assert.ok(!Object.hasOwn(row, "txHash"));
    // nothing the tool says credits either of them
    assert.ok(r.verified.notes.includes(CALL_NOTE) && lines.some((l) => l.includes(CALL_NOTE)), r.verified.notes.join("\n"));
    assert.ok(!r.verified.notes.some((x) => /someone else|registered by/.test(x)), r.verified.notes.join("\n"));
    const count = await pub.readContract({ address: plan.addresses.registryProxy, abi: artifact("TypeRegistry").abi, functionName: "catalogCount" });
    assert.equal(Number(count), 14, "the thirteen and the stranger's");
  });

  await t.test("verified again without the owner's key; edits of the planned input, the installed signature and the key are found, and a call hash is never evidence", async () => {
    const docDir = join(tmp, "readback");
    cpSync(run.out, docDir, { recursive: true });
    const g18 = json(join(run.out, "journal.json")).steps.G18.transactions[0];
    const check = async (edit = () => {}, evidenceGrade = "local-rehearsal") => {
      const d = structuredClone(dep);
      edit(d);
      writeFileSync(join(docDir, "efs-deployment.json"), JSON.stringify(d));
      return verifyChain({
        name: "readback", docDir, url: prague.url, chainId: prague.chainId, realmSalt: DEFAULTS.realmSalt, rules: dep.chain, signerCapable: true, strictBlockGasLimit: false,
        planFile: join(docDir, "plan.json"), evidenceGrade, genesisPin: { blockNumber: g18.blockNumber, blockHash: g18.blockHash, txHash: g18.hash },
        rpcOptions: { key: null }, probeTxGasCap: false, artifacts: "artifacts/prague", planOptions: { key: null, owner: ANN.address },
      });
    };
    const good = await check();
    assert.equal(good.ok, true, good.failures.join("\n"));
    const bad = await check((d) => {
      d.typeDeclarations.planned.set = "other";
      d.typeDeclarations.installed[again].signature = plan.profile[again].declarationSig;
      d.actors.declarationKey = ANN.address;
    });
    for (const what of ["typeDeclarations.planned", "typeDeclarations.installed", "declarationKey"]) assert.ok(bad.failures.some((f) => f.includes(what)), `missed ${what}: ${bad.failures}`);
    // a call hash is this deployment's own record: missing or wrong, the installed state is verified all the same, and
    // the verifier says that it did not check who registered
    for (const hash of [null, g18.hash, zeroHash]) {
      const v = await check((d) => { d.typeDeclarations.installed[raced].callTxHash = hash; });
      assert.equal(v.ok, true, v.failures.join("\n"));
      assert.ok(v.notes.includes(CALL_NOTE), v.notes.join("\n"));
    }
    // dropping the evidence altogether is no way round it
    const none = await check((d) => { delete d.typeDeclarations; });
    for (const what of ["typeDeclarations.planned", "typeDeclarations.installed"]) assert.ok(none.failures.some((f) => f.includes(what)), `missed ${what}: ${none.failures}`);
    writeFileSync(join(docDir, RETAINED_FILE), `${text} `);
    await refused(check(), "DECLARATION_INPUT");
    writeFileSync(join(docDir, RETAINED_FILE), text);
    // the closed fixture's rule is stricter: another Type in the catalog, or another blob, fails there
    const closed = await check((d) => { d.evidenceGrade = "local-fixture"; }, "local-fixture");
    for (const what of ["types catalog", "catalogCount", `types ${plan.profile[again].type}.blob`]) assert.ok(closed.failures.some((f) => f.includes(what)), `missed ${what}: ${closed.failures}`);
  });

  await t.test("a second controller on the other target: the same ids and records; its own Realm, authors and bindings", async () => {
    const shanghai = await startChain(3133721, "shanghai");
    const out = join(tmp, "ben");
    const r = await deploy({ rpc: shanghai.url, chainId: shanghai.chainId, realmSalt: DEFAULTS.realmSalt, env: { EFS_DEPLOY_KEY: BEN.key }, artifacts: "artifacts/shanghai", feeSchedule: "shanghai", txGasCap: 30_000_000, typeDeclarations: file, out });
    assert.equal(r.verified.ok, true, r.verified.failures?.join("\n"));
    assert.deepEqual(r.verified.notes, [CALL_NOTE]);
    const theirs = json(join(out, "efs-deployment.json"));
    assert.deepEqual([theirs.controller.owner, theirs.actors.declarationKey], [BEN.address, standard.owner]);
    assert.ok(theirs.typeDeclarations.installed.every((row) => row.asPlanned && row.callTxHash));
    const ids = (d) => d.profile.map((p) => p.typeId);
    assert.deepEqual([ids(dep), ids(theirs)], [ids(standard), ids(standard)]);
    assert.equal(new Set(ids(theirs)).size, 13);

    const benPlan = await buildPlan({ chainId: shanghai.chainId, key: null, owner: BEN.address, artifacts: "artifacts/shanghai", declarations: text });
    ann = await publish(prague, plan, ANN_POSTER);
    const ben = await publish(shanghai, benPlan, BEN_POSTER);
    assert.deepEqual([ann.record, ann.topic], [ben.record, ben.topic], "the same text and the same topic path");
    assert.notEqual(ann.realm, ben.realm);
    // who published is each chain's own fact, and is neither the controller nor the key that declared the Types
    assert.deepEqual([ann.recordAuthor, ann.topicAuthor, ben.recordAuthor, ben.topicAuthor], [keys.principal(ANN_POSTER.address), keys.principal(ANN_POSTER.address), keys.principal(BEN_POSTER.address), keys.principal(BEN_POSTER.address)]);
    // Ben's chain knew no mark under this topic, though Ann's already had hers; each holds its own author's only
    assert.notEqual(ben.before, 2);
    assert.deepEqual([ann.mark.status, ann.mark.target, ben.mark.status, ben.mark.target], [2, ann.topic, 2, ben.topic]);
    assert.notEqual((await ann.marked(ben.author)).status, 2);
    assert.notEqual((await ben.marked(ann.author)).status, 2);
  });
});

test("the closed fixture: up, verify and reset use the kept copy; one more registration is a failure", { timeout: 600_000 }, async (t) => {
  if (planError) return t.skip(`artifacts not built: ${planError}`);
  const stateDir = join(tmp, "fixture");
  const common = { name: "types", home };
  // the file's declaring key is also the fixture's owner, so another set is used here: the stranger's
  const given = join(tmp, "strangers.json");
  const theirs = declarationsText(await buildPlan({ key: STRANGER.key, artifacts: "artifacts/prague" }));
  writeFileSync(given, theirs);
  const r = await up({ ...common, stateDir, portRange: PORTS, ttl: 600, artifacts: "artifacts/prague", typeDeclarations: given });
  try {
    rmSync(given);
    const read = () => json(join(stateDir, "efs-deployment.json"));
    assert.deepEqual(read().typeDeclarations.planned, { sha256: declarationsDigest(theirs), set: "other" });
    assert.equal(read().actors.declarationKey, STRANGER.address);
    assert.notEqual(read().controller.owner, STRANGER.address);
    const first = await verify(common);
    assert.equal(first.ok, true, first.failures?.join("\n"));

    await reset(common);
    assert.equal(readFileSync(join(stateDir, RETAINED_FILE), "utf8"), theirs);
    assert.deepEqual(read().typeDeclarations.planned, { sha256: declarationsDigest(theirs), set: "other" });
    assert.equal((await verify(common)).ok, true);

    const dep = read();
    const extra = await buildPlan({ key: BEN.key, artifacts: "artifacts/prague" });
    const register = registrar(dep.rpc.url ?? r.url, dep.chainId ?? DEFAULTS.chainId, { addresses: { descriptorStore: dep.contracts.DescriptorStore.address, registryProxy: dep.registry } }, BEN);
    await register(extra.profile[T.TEXT], extra.profile[T.TEXT].declarationSig, false);
    const crowded = await verify(common).then((v) => v.failures, (e) => [e.message]);
    assert.ok(crowded.some((f) => /catalogCount/.test(f)), crowded.join("\n"));

    writeFileSync(join(stateDir, RETAINED_FILE), text);
    await refused(verify(common), "DECLARATION_INPUT");
    await refused(reset(common), "DECLARATION_INPUT");
  } finally { await down({ ...common, purge: true }); }
  assert.equal(existsSync(join(stateDir, RETAINED_FILE)), false);
});
