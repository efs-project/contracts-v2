// SPDX-License-Identifier: MIT
// Offline only. Use EFS_AST_DIR and EFS_ARTIFACTS_DIR from the same target (see docs/design/topic-mask-count.md).
import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeFunctionResult, encodeFunctionData, decodeFunctionData, getContractAddress, keccak256, pad, toHex, zeroAddress } from "viem";
import * as fixture from "../efs-fixture.mjs";
import { buildPlan, planDocument, IMPLEMENTATION_SLOT } from "../deploy-plan.mjs";

const options = { key: null, owner: "0x00000000000000000000000000000000000000A1" };
const original = await buildPlan(options);
const plan = await buildPlan({ ...options, readerRehearsal: true });
const additions = [
  ["R12", "R13", "WinnerReader", "winner", "winnerReader", "efs/reader/winner/1", "winnerAtOnce"],
  ["R14", "R16", "TopicMineReaderV2", "topicMineV2", "topicMineReaderV2", "efs/reader/topic-mine/2", "mineV2"],
  ["R15", "R17", "TopicEveryoneReaderV2", "topicEveryoneV2", "topicEveryoneReaderV2", "efs/reader/topic-everyone/2", "everyoneV2"],
];
const step = (id) => plan.steps.find((s) => s.id === id);
const typeId = (type) => plan.profile.find((p) => p.type === type).typeId;
const a = plan.addresses;

test("unsigned rehearsal appends six steps without moving a seed call or replacing /1", () => {
  assert.equal(plan.local.unsigned, true);
  assert.equal(original.steps.at(-1).id, "G22.swarm");
  assert.deepEqual(plan.steps.slice(0, original.steps.length), original.steps);
  assert.deepEqual(plan.steps.slice(original.steps.length).map((s) => s.id), ["R12", "R13", "R14", "R15", "R16", "R17"]);
  for (const [k, v] of Object.entries(original.readers)) assert.deepEqual(plan.readers[k], v);
  for (const [k, v] of Object.entries(original.addresses)) assert.equal(a[k], v);
  assert.notEqual(planDocument(plan).planHash, planDocument(original).planHash);
  const readers = Object.values(plan.readers);
  assert.equal(new Set(readers.map((x) => x.address)).size, 8);
  assert.equal(new Set(readers.map((x) => x.kind)).size, 8);
});

test("planned addresses derive from the initcode; each listing pins its kind, ledger and exact reader", () => {
  for (const [create, list, unit, key, field, label, method] of additions) {
    assert.equal(step(create)?.contract, unit);
    const s = step(create);
    const args = [a.ledgerProxy, a.ledgerViews, a.ledgerReads];
    if (unit === "WinnerReader") args.push(...["files-root/1", "files-child/1", "files-directory/1"].map(typeId));
    assert.deepEqual(s.args, args);
    assert.equal(s.initcodeHash, keccak256("0x" + s.data.slice(66)));
    assert.equal(a[field], getContractAddress({ opcode: "CREATE2", from: plan.factory, salt: s.data.slice(0, 66), bytecodeHash: s.initcodeHash }));
    assert.equal(a[field], s.address);
    const kind = keccak256(toHex(label));
    assert.deepEqual(plan.readers[key], { address: s.address, kind, kindLabel: label, runtimeCodehash: keccak256(plan.units[unit].runtime) });
    assert.equal(s.runtimeCodehash, plan.readers[key].runtimeCodehash);
    const listing = step(list);
    assert.equal(listing.to, a.readerDirectory);
    const call = decodeFunctionData({ abi: plan.local.abis.ReaderDirectory, data: listing.data });
    assert.equal(call.functionName, "list");
    assert.deepEqual(call.args, [a.ledgerProxy, kind, s.address]);
    assert.ok(plan.local.abis[unit].some((x) => x.type === "function" && x.name === method));
    assert.ok(!plan.local.abis[unit].some((x) => ["mine", "everyone"].includes(x.name)));
  }
});

test("an unsigned plan or rehearsal must stop before the first real callback", async () => {
  for (const candidate of [plan, original, { ...plan, local: { ...plan.local, unsigned: false, readerRehearsal: false } }]) {
    await assert.rejects(fixture.runPlanSteps({ plan: candidate, pub: {}, beforeStep: () => assert.fail("started a step"), send: () => assert.fail("sent") }), /unsigned|rehearsal/);
  }
});

test("legacy verifier refuses unmarked candidate entries and remains usable for a legacy document", async () => {
  const { run, document, pub } = fixtureState();
  await run();
  const dep = await document();
  delete dep.unsignedReaderRehearsal;
  const verify = () => fixture.verifyReaderRehearsal({ plan: original, pub, dep });
  await assert.rejects(verify(), /unexpected/);
  dep.readers.listed = dep.readers.listed.slice(0, 5);
  dep.capabilities.readers = dep.capabilities.readers.slice(0, 5);
  for (const [, , unit, , field] of additions) {
    delete dep.readers[field];
    delete dep.contracts[unit];
  }
  await verify();
  dep.readers.topicMineReaderV2 = dep.readers.topicMineReader;
  await assert.rejects(verify(), /unexpected/);
});


test("gas-cap probes never reach an RPC or signer with unsigned rehearsal inputs", async (t) => {
  const docDir = mkdtempSync(join(tmpdir(), "reader-probe-"));
  t.after(() => rmSync(docDir, { recursive: true, force: true }));
  writeFileSync(join(docDir, "expected.json"), "{}");
  const { chainId, realmSalt } = plan;
  const requests = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected RPC"); });
  const rejected = async (planOptions, fields, rpcOptions = { key: null }) => {
    writeFileSync(join(docDir, "efs-deployment.json"), JSON.stringify({ chainId, realmSalt, ...fields }));
    await assert.rejects(fixture.verifyChain({
      url: "http://127.0.0.1:1", chainId, realmSalt, docDir, planOptions, rpcOptions, probeTxGasCap: true,
    }), (e) => e.code === "READER_REHEARSAL");
    assert.equal(requests.mock.callCount(), 0);
  };
  await rejected({ ...options, readerRehearsal: true }, { unsignedReaderRehearsal: true });
  // The invalid client key trips if a signer is even constructed; a legacy verify also builds a signed plan.
  await rejected({}, { unsignedReaderRehearsal: true }, { key: "never construct a signer" });
  await rejected({}, { readers: { winnerReader: {} } }, { key: "never construct a signer" });
  await rejected({ ...options, readerRehearsal: true }, {}, { key: "never construct a signer" });
});

test("neither mode accepts replacing /1 with a candidate or duplicating a legacy row", async () => {
  const { run, document, pub } = fixtureState();
  await run();
  const full = await document();
  for (const expected of [original, plan]) {
    const dep = structuredClone(full);
    if (expected === original) {
      delete dep.unsignedReaderRehearsal;
      dep.readers.listed = dep.readers.listed.slice(0, 5);
      dep.capabilities.readers = dep.capabilities.readers.slice(0, 5);
      for (const [, , unit, , field] of additions) {
        delete dep.readers[field];
        delete dep.contracts[unit];
      }
    }
    const verify = () => fixture.verifyReaderRehearsal({ plan: expected, pub, dep });
    const mine = dep.readers.topicMineReader;
    const wrong = full.readers.topicMineReaderV2;
    dep.readers.topicMineReader = wrong;
    await assert.rejects(verify(), /reader/);
    dep.readers.topicMineReader = { ...mine, address: wrong.address, runtimeCodehash: wrong.runtimeCodehash };
    await assert.rejects(verify(), /reader/);
    dep.readers.topicMineReader = mine;
    dep.readers.listed.push({ ...dep.readers.listed[2] });
    await assert.rejects(verify(), /reader/);
    dep.readers.listed.pop();
    dep.readers.extraReader = { address: a.keysView };
    dep.readers.listed.push({ kind: keccak256(toHex("unrelated")), reader: a.keysView });
    dep.capabilities.readers.push("unrelated");
    await verify();
  }
});

test("no implicit fixture signer or released artifacts for the rehearsal", async () => {
  await assert.rejects(buildPlan({ key: "not a key", readerRehearsal: true }), /unsigned/);
  await assert.rejects(buildPlan({ ...options, readerRehearsal: true, artifacts: "artifacts/prague" }), /Forge/);
});

// Local boundary double, no transports, signing or private keys. The responder uses the actual
// CREATE2 runtimes and decodes the directory calldata independently of step.args.
const physical = keccak256(toHex("efs/index-layout/1:stores:inline-singleton:five-u48:live-bits-in-head"));
const absent = [[], [], [], [], 0];
const listingOf = (r) => [[r.address], [r.runtimeCodehash], [plan.layoutId], [physical], 0];

function fixtureState() {
  const rows = new Map(Object.values(original.readers).map((r) => [r.kind, listingOf(r)]));
  const code = new Map();
  const getters = new Map();
  for (const [create] of additions) {
    const { address, args } = step(create);
    const [LEDGER, VIEWS, READS, ROOT_TYPE, CHILD_TYPE, DIRECTORY_TYPE] = args;
    getters.set(address, { LEDGER, VIEWS, READS, LAYOUT: plan.layoutId, ROOT_TYPE, CHILD_TYPE, DIRECTORY_TYPE });
  }
  const pub = {
    getCode: async ({ address }) => code.get(address),
    getStorageAt: async ({ address, slot }) => {
      const ledger = address === a.ledgerProxy;
      const value = slot === IMPLEMENTATION_SLOT ? (ledger ? a.ledgerImpl : a.registryImpl) : (ledger ? a.ledgerAdmin : a.registryAdmin);
      return pad(value, { size: 32 });
    },
    readContract: async ({ address, functionName, args }) => {
      if (address === a.readerDirectory && functionName === "readers" && args[0] === a.ledgerProxy) return rows.get(args[1]) ?? absent;
      if (getters.has(address)) return getters.get(address)[functionName];
      if (functionName === "describe") return { executionSet: plan.activation.expectedExecutionSet, indexGeneration: 1 };
      if (functionName === "owner") return address === a.controller ? plan.owner : a.controller;
      if (functionName === "pendingOwner") return zeroAddress;
      if (functionName === "frozen") return false;
      throw new Error(`unexpected read: ${address}.${functionName}`);
    },
  };
  const run = async (omit) => {
    const old = new Map(rows), previousCode = new Map(code);
    const before = {
      getCode: async ({ address }) => previousCode.get(address),
      readContract: async ({ args }) => old.get(args[1]) ?? absent,
    };
    for (const [create, list, unit] of additions) {
      const s = step(create);
      code.set(s.address, plan.units[unit].runtime);
      if (list === omit) continue;
      const { args: [ledger, kind, address] } = decodeFunctionData({ abi: plan.local.abis.ReaderDirectory, data: step(list).data });
      assert.equal(ledger, a.ledgerProxy);
      rows.set(kind, listingOf({ address, runtimeCodehash: keccak256(code.get(address)) }));
    }
    return fixture.checkReaderTransition({ plan, before, after: pub });
  };
  const document = () => fixture.deploymentDocument({
    plan, planHash: planDocument(plan).planHash, pub, journal: [], account: { address: plan.owner },
    signer: { signerCapable: false, accounts: 0, signing: false, unsignedSend: false },
    chain: { hardfork: "prague", txGasCap: null }, url: "http://127.0.0.1", factoryMethod: "preexisting",
  });
  return { rows, code, getters, pub, run, document };
}

test("the fixture cannot silently skip R13, R16 or R17, and resumes without another send", async () => {
  const { rows, run } = fixtureState();
  assert.deepEqual(await run(), ["R12", "R13", "R14", "R15", "R16", "R17"]);
  for (const [, , , key] of additions) assert.deepEqual(rows.get(plan.readers[key].kind), listingOf(plan.readers[key]));
  assert.deepEqual(await run(), []);
});

test("a receipt alone cannot turn a missing reader listing into a successful step", async () => {
  for (const [, list] of additions) {
    const { run } = fixtureState();
    await assert.rejects(run(list), /listing/);
  }
});

test("deployment records all three candidates and eight listings without claiming release provenance", async () => {
  const { run, document } = fixtureState();
  await run();
  const d = await document();
  assert.equal(d.releaseDigest, null);
  assert.equal(d.readers.listed.length, 8);
  for (const [, , unit, key, field, label] of additions) {
    assert.equal(d.readers[field].address, a[field]);
    assert.equal(d.readers[field].kindLabel, label);
    assert.equal(d.readers[field].runtimeCodehash, d.contracts[unit].runtimeCodehash);
    assert.ok(d.capabilities.readers.includes(label));
    assert.equal(d.readers.listed.find((r) => r.kind === plan.readers[key].kind)?.reader, a[field]);
  }
  assert.equal(d.readers.winnerReader.directoryType, typeId("files-directory/1"));
});

test("rehearsal verification refuses a dropped or altered reader, duplicate listing or false provenance", async () => {
  const { run, document, pub } = fixtureState();
  await run();
  const dep = await document();
  const verify = (d, expected = plan) => fixture.verifyReaderRehearsal({ plan: expected, pub, dep: d });
  await verify(dep);
  await assert.rejects(verify(dep, original), /unexpected/);
  const changed = async (edit) => {
    const copy = structuredClone(dep);
    edit(copy);
    await assert.rejects(verify(copy), /reader/);
  };
  for (const [, , unit, key, field] of additions) {
    const row = (d) => d.readers.listed.find((r) => r.kind === plan.readers[key].kind);
    await changed((d) => delete d.readers[field]);
    await changed((d) => { d.readers[field].address = a.topicMineReader; });
    await changed((d) => { d.readers[field].runtimeCodehash = plan.readers.topicMine.runtimeCodehash; });
    await changed((d) => { d.readers[field].kind = plan.readers.topicMine.kind; });
    await changed((d) => { d.readers[field].reads = a.ledgerViews; });
    await changed((d) => { d.contracts[unit].address = a.topicMineReader; });
    await changed((d) => { row(d).codehash = plan.readers.topicMine.runtimeCodehash; });
    await changed((d) => { row(d).reader = a.topicMineReader; });
    await changed((d) => { row(d).ordinal = 1; });
    await changed((d) => d.readers.listed.push(row(d)));
    await changed((d) => { d.readers.listed = d.readers.listed.filter((r) => r.kind !== plan.readers[key].kind); });
  }
  await changed((d) => { d.readers.winnerReader.rootType = d.readers.winnerReader.childType; });
  await changed((d) => { d.capabilities.readers.pop(); });
  await changed((d) => { d.releaseDigest = planDocument(original).planHash; });
});

test("a correct document cannot compensate for incorrect code, immutables or directory state", async () => {
  const { run, document, pub, rows, code, getters } = fixtureState();
  await run();
  const dep = await document();
  const verify = () => fixture.verifyReaderRehearsal({ plan, pub, dep });
  for (const [, , , key, field] of additions) {
    const address = a[field];
    const runtime = code.get(address);
    code.set(address, "0x00");
    await assert.rejects(verify(), /reader/);
    code.set(address, runtime);
    for (const [fn, value] of Object.entries(getters.get(address))) {
      if (!value) continue;
      getters.get(address)[fn] = zeroAddress;
      await assert.rejects(verify(), /reader/);
      getters.get(address)[fn] = value;
    }
    const { kind } = plan.readers[key];
    rows.set(kind, absent);
    await assert.rejects(verify(), /reader/);
    rows.set(kind, listingOf(plan.readers[key]));
    await verify();
  }
});

test("keyless local eth_call reproduces all three runtimes, reads their getters and executes each listing", { timeout: 25_000 }, async () => {
  const hardfork = plan.local.artifacts.target;
  assert.ok(["prague", "shanghai"].includes(hardfork));
  const node = spawn("perl", ["-e", "alarm 30; exec @ARGV", "anvil", "--host", "127.0.0.1", "--port", "0",
    "--hardfork", hardfork, "--accounts", "0", "--no-mining", "--disable-default-create2-deployer"],
  { stdio: ["ignore", "pipe", "ignore"] });
  const exited = once(node, "exit");
  try {
    const port = await new Promise((resolve, reject) => {
      let output = "";
      const timer = setTimeout(() => reject(new Error("local Anvil startup timeout")), 5000);
      timer.unref();
      node.stdout.on("data", (chunk) => {
        output = (output + chunk).slice(-512);
        const match = /Listening on 127\.0\.0\.1:(\d+)/.exec(output);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
      node.once("error", reject);
      node.once("exit", () => reject(new Error("local Anvil exited")));
    });
    const rpc = async (method, params = []) => {
      const response = await fetch(`http://127.0.0.1:${port}`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(2500), headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const { error, result } = await response.json();
      assert.equal(error, undefined, JSON.stringify(error));
      return result;
    };
    assert.deepEqual(await rpc("eth_accounts"), []);
    const height = await rpc("eth_blockNumber");
    // Only layoutId() is needed from the ledger constructor dependency: return the planned word.
    const overrides = { [a.ledgerProxy]: { code: "0x7f" + plan.layoutId.slice(2) + "60005260206000f3" } };
    const call = (tx) => rpc("eth_call", [tx, "latest", overrides]);
    overrides[a.readerDirectory] = { code: plan.units.ReaderDirectory.runtime };
    for (const [create, list, unit, , field] of additions) {
      const to = a[field];
      const code = await call({ data: "0x" + step(create).data.slice(66) });
      assert.equal(keccak256(code), step(create).runtimeCodehash);
      overrides[to] = { code };
      const abi = plan.local.abis[unit];
      const pins = { LEDGER: a.ledgerProxy, VIEWS: a.ledgerViews, READS: a.ledgerReads, LAYOUT: plan.layoutId };
      if (unit === "WinnerReader") Object.assign(pins, { ROOT_TYPE: typeId("files-root/1"), CHILD_TYPE: typeId("files-child/1"), DIRECTORY_TYPE: typeId("files-directory/1") });
      for (const [functionName, value] of Object.entries(pins)) {
        const data = await call({ to, data: encodeFunctionData({ abi, functionName }) });
        assert.equal(decodeFunctionResult({ abi, functionName, data }), value);
      }
      assert.equal(await call({ to: step(list).to, data: step(list).data }), "0x");
      assert.equal(await rpc("eth_getCode", [to, "latest"]), "0x");
    }
    assert.equal(await rpc("eth_blockNumber"), height);
  } finally {
    if (node.exitCode === null && node.signalCode === null) node.kill();
    await exited;
  }
});
