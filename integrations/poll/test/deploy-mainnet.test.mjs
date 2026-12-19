// SPDX-License-Identifier: MIT
// deploy.mjs on Humanode mainnet (5234), against a fake node on 127.0.0.1 that answers as Humanode's own node would
// (it does not say it is anvil): the route through the Safe singleton factory, the predicted addresses, the TEST gate
// that must never be deployed there, the real-money flag, and the record written after a deployment. The full run,
// with the contracts executed, is the rehearsal on a local anvil dressed as 5234 (tools/integration.mjs).
//   node --test integrations/poll/test/deploy-mainnet.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { block, blockHash, fakeNode } from "./fake-node.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { concat, encodeAbiParameters, getAddress, getContractAddress, keccak256, parseTransaction } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { FACTORY_RUNTIME, FIXTURE_KEY } from "../../../tools/deploy-plan.mjs";
import { ARTIFACTS, COMMITTED_LIMITS, PollDeployError, REAL_MONEY, REAL_MONEY_FLAG, SAFE_ROUTE, SENT_JOURNAL, checkRealMoneyRoute, deploy, parseCli, planOf, refuseTestGate } from "../deploy.mjs";
import { PROXY_RUNTIME_CODEHASH, SAFE_FACTORY, buildDigest, carryRecords, recordDeployment, recordOf, serialize, unrecorded } from "../tools/build-artifacts.mjs";

const artifacts = JSON.parse(readFileSync(ARTIFACTS, "utf8"));
const ROUTE = artifacts.safeFactory.byChain[5234];
// the committed file records the 5234 deployment; PLAIN is the same file as the build writes it, with nothing recorded
const PLAIN = unrecorded(artifacts);
// the transactions the owner's run sent on 5234, as the committed file records them
const RECORDED = {
  BiomapperGate: { hash: "0x693d035b9214186ac703e49f1ae97b0fcc39bcd878d88cee973495fd85682d4a", block: 21114275 },
  GatedPoll: { hash: "0x03647698c5f644e12e84ba02f0a2b8d146444b438e20aef57421fe222bf69f54", block: 21114280 },
};
const LOG = getAddress(ROUTE.contracts.BiomapperGate.biomapperLog);
// the real BiomapperLog's runtime on Humanode mainnet, read with eth_getCode (public chain data)
const LOG_CODE = readFileSync(new URL("./fixtures/biomapperlog-5234.runtime.hex", import.meta.url), "utf8").trim();
const NOBODY = `0x${"11".repeat(32)}`; // a constant, not a secret: the test's signer
const SENDER = privateKeyToAccount(NOBODY).address;
const HUMANODE_FEE = 715_000n * 10n ** 9n;
const STATED = "715000000000000";
const GO = { live: true, realMoney: true, fixedBaseFee: STATED };
const DRY = { dryRun: true, owner: null, fixedBaseFee: STATED };
const LIMIT = COMMITTED_LIMITS[5234];
const ENV = { EFS_DEPLOY_KEY: NOBODY };
const TG = artifacts.contracts.TestGate.creation.slice(2).toLowerCase();
// the two addresses, worked out here without the tool's helpers: CREATE2(Safe factory, salt, init code)
const GATE_INIT = concat([artifacts.contracts.BiomapperGate.creation, encodeAbiParameters([{ type: "address" }], [LOG])]);
const AT = {
  BiomapperGate: getContractAddress({ opcode: "CREATE2", from: "0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7", salt: keccak256(new TextEncoder().encode("efs.integrations.poll/1")), bytecode: GATE_INIT }),
  GatedPoll: getContractAddress({ opcode: "CREATE2", from: "0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7", salt: keccak256(new TextEncoder().encode("efs.integrations.poll/1")), bytecode: artifacts.contracts.GatedPoll.creation }),
};
const RUNTIME = { BiomapperGate: artifacts.contracts.BiomapperGate.byChain[5234].runtime, GatedPoll: artifacts.contracts.GatedPoll.runtime };

let server, url, node;
const baseCode = () => ({ [LOG.toLowerCase()]: LOG_CODE, [SAFE_FACTORY.toLowerCase()]: FACTORY_RUNTIME() });
const fresh = () => ({ chainId: 5234, client: "humanode/v135.1/fc-rpc-2.0.0-dev", code: baseCode(), latest: 0, pending: 0, balance: 10n ** 24n, baseFee: HUMANODE_FEE, estimate: 200_000n, raw: [], calls: [], receipts: {}, txs: {}, onSend: null, onEstimate: null });
before(async () => {
  node = fresh();
  ({ server, url } = await fakeNode((method, params) => {
    node.calls.push(method);
    return {
      eth_chainId: () => `0x${node.chainId.toString(16)}`,
      web3_clientVersion: () => node.client,
      eth_getCode: () => node.code[params[0].toLowerCase()] ?? "0x",
      eth_getTransactionCount: () => `0x${(params[1] === "pending" ? node.pending : node.latest).toString(16)}`,
      eth_getBlockByNumber: () => ({ ...block(params[0], 17), gasLimit: "0x3938700", ...(node.baseFee === null ? {} : { baseFeePerGas: `0x${node.baseFee.toString(16)}` }) }),
      eth_estimateGas: () => { node.onEstimate?.(); return `0x${node.estimate.toString(16)}`; },
      eth_getBalance: () => `0x${node.balance.toString(16)}`,
      eth_sendRawTransaction: () => { const h = keccak256(params[0]); const t = parseTransaction(params[0]); node.raw.push(params[0]); node.txs[h] = { hash: h, to: t.to, input: t.data }; node.onSend?.(params[0], h); return h; },
      eth_getTransactionReceipt: () => node.receipts[params[0]] ?? null,
      eth_getTransactionByHash: () => node.txs[params[0]] ?? null,
      eth_blockNumber: () => "0x11",
    };
  }));
});
after(() => server.close());

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const outDir = () => { const d = mkdtempSync(join(tmpdir(), "efs-poll-5234-")); dirs.push(d); return d; };
const run = async (options, { env = {}, set = {} } = {}) => {
  node = { ...fresh(), ...set };
  const lines = [];
  try { return { result: await deploy({ rpc: url, chainId: "5234", out: outDir(), ...options }, { env, log: (l) => lines.push(l) }), lines }; } catch (e) {
    if (!(e instanceof PollDeployError)) throw e;
    return { error: e, lines };
  }
};
const refused = async (code, options, extra) => {
  const r = await run(options, extra);
  assert.equal(r.error?.code, code, `expected ${code}, got ${r.error ? `${r.error.code}: ${r.error.message}` : "success"}`);
  assert.deepEqual(node.raw, [], "a transaction was sent");
  return r;
};
/** Every transaction a test made the tool sign: never the TEST gate's bytes. */
const noTestGate = () => { for (const raw of node.raw) assert.ok(!parseTransaction(raw).data.toLowerCase().includes(TG), "a TEST gate transaction was signed"); };
/** A node on which each transaction is mined at once, with the contract it creates; `lose` names a contract someone
 *  else creates first, so that this run's creation of it reverts. */
const mining = ({ lose = null } = {}) => ({
  onSend: (raw, hash) => {
    const data = parseTransaction(raw).data;
    const name = data.endsWith(GATE_INIT.slice(2)) ? "BiomapperGate" : "GatedPoll";
    node.code[AT[name].toLowerCase()] = RUNTIME[name];
    node.receipts[hash] = { status: name === lose ? "0x0" : "0x1", to: SAFE_FACTORY, gasUsed: name === "GatedPoll" ? "0xa33fc" : "0x3ab9f", blockHash: blockHash(17), blockNumber: "0x11", effectiveGasPrice: `0x${HUMANODE_FEE.toString(16)}` };
    node.latest += 1; node.pending += 1;
  },
});

test("the 5234 entry: the Safe factory pinned, both addresses the predicted ones, the deployment recorded", () => {
  assert.equal(REAL_MONEY[5234], "Humanode mainnet");
  assert.equal(SAFE_ROUTE[5234].realMoney, true);
  assert.equal(artifacts.safeFactory.factory.address, "0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7");
  assert.equal(artifacts.safeFactory.factory.runtimeCodeHash, keccak256(FACTORY_RUNTIME()));
  assert.equal(PROXY_RUNTIME_CODEHASH, "0x2fa86add0aed31f33a762c9d88e807c475bd51d0f52bd0955754b2608f7e4989");
  assert.equal(artifacts.factory.salt, keccak256(new TextEncoder().encode("efs.integrations.poll/1")));
  for (const name of ["BiomapperGate", "GatedPoll"]) {
    const c = ROUTE.contracts[name];
    assert.equal(c.address, AT[name], `${name}: not CREATE2(Safe factory, salt, init code)`);
    assert.equal(c.predicted, false);
    assert.deepEqual(c.transaction, RECORDED[name]);
    // before the record the build wrote the same address, as a prediction
    assert.equal(PLAIN.safeFactory.byChain[5234].contracts[name].address, AT[name]);
    assert.equal(PLAIN.safeFactory.byChain[5234].contracts[name].predicted, true);
    assert.equal(PLAIN.safeFactory.byChain[5234].contracts[name].transaction, null);
  }
  assert.equal(ROUTE.contracts.BiomapperGate.initcodeHash, keccak256(GATE_INIT));
  assert.equal(ROUTE.contracts.GatedPoll.initcodeHash, keccak256(artifacts.contracts.GatedPoll.creation));
  assert.deepEqual(recordOf(artifacts, 5234), { rehearsal: false, contracts: { BiomapperGate: { address: AT.BiomapperGate, transaction: RECORDED.BiomapperGate }, GatedPoll: { address: AT.GatedPoll, transaction: RECORDED.GatedPoll } } });
  assert.equal(recordOf(PLAIN, 5234), null);
  // the committed file is the build plus that record and nothing else: the build digest is the one the runbook quotes
  assert.equal(buildDigest(artifacts), "f4c5baa2a9212947b57cc9397344ef0241ee6ea1da51899d9eaf088a25d8a1f6");
  assert.equal(serialize(carryRecords(PLAIN, artifacts)), readFileSync(ARTIFACTS, "utf8"), "the committed file is not the build with its own record carried");
  assert.ok(!("TestGate" in ROUTE.contracts));
  // the review's cross-check values
  assert.equal(ROUTE.contracts.GatedPoll.runtimeCodeHash, "0x762ca740fd15bd78ebc75ef66de3c3f440cd33ef61f8e33242c5c5c8246571c9");
  assert.equal(ROUTE.contracts.GatedPoll.runtimeBytes, 2852);
  assert.equal(ROUTE.contracts.BiomapperGate.runtimeCodeHash, "0x33e4ce92e5f1c5bcb5b5c3529ebefaa1d1309e98acb9111305a42bab06e9734b");
  assert.equal(ROUTE.contracts.BiomapperGate.runtimeBytes, 841);
  assert.equal(ROUTE.contracts.BiomapperGate.biomapperLogRuntimeCodeHash, keccak256(LOG_CODE));
  // pins: address AND code hash, the predicted addresses; the gate pin is the one the gate's byChain entry gives
  assert.deepEqual(artifacts.pins.counters.find((x) => x.chainId === 5234), { chainId: 5234, address: AT.GatedPoll, runtimeCodeHash: ROUTE.contracts.GatedPoll.runtimeCodeHash });
  const gp = artifacts.pins.gates.find((x) => x.chainId === 5234);
  assert.equal(gp.address, AT.BiomapperGate);
  assert.equal(gp.runtimeCodeHash, ROUTE.contracts.BiomapperGate.runtimeCodeHash);
  assert.equal(artifacts.contracts.BiomapperGate.byChain[5234].address, AT.BiomapperGate);
  assert.match(artifacts.pins.identity, /never by the code hash alone/);
  assert.match(artifacts.pins.identity, /deployed only where a reader finds the pinned runtime code hash at that address/);
});

test("the real-money flag: required to send on 5234, rehearsals included, and refused anywhere else", async () => {
  assert.equal(parseCli([`--${REAL_MONEY_FLAG}`]).realMoney, true);
  await assert.rejects(deploy({ rpc: "https://rpc.example", chainId: "5234", out: "x", live: true, fixedBaseFee: STATED }, { env: ENV }), (e) => e.code === "REAL_MONEY" && e.exitCode === 2);
  const r = await refused("REAL_MONEY", { fixedBaseFee: STATED }, { env: { EFS_DEPLOY_KEY: FIXTURE_KEY }, set: { client: "anvil/v1.8.3" } });
  assert.deepEqual(node.calls, [], "something was fetched");
  assert.match(r.error.message, /real money/);
  await assert.rejects(deploy({ rpc: url, chainId: "14853", out: "x", dryRun: true, realMoney: true }, { env: {} }), (e) => e.code === "BAD_OPTION");
  // the own-factory options are gone: the route has no factory to deploy and no nonce to expect
  for (const gone of ["--expect-nonce", "--factory", "--deploy-own-factory"]) assert.throws(() => parseCli([gone, "1"]), (e) => e.code === "USAGE" && /unknown option/.test(e.message));
  const dry = await run({ ...DRY, owner: SENDER });
  assert.equal(dry.error, undefined, dry.error?.message);
});

test("the dry run prints the two predicted addresses, two transactions and their cost", async () => {
  const { result, lines } = await run({ ...DRY, owner: SENDER }, { set: { balance: 0n } });
  assert.deepEqual(node.raw, []);
  assert.deepEqual(result.plan.map((s) => [s.contract, s.address]), [["BiomapperGate", AT.BiomapperGate], ["GatedPoll", AT.GatedPoll]]);
  const text = lines.join("\n");
  assert.match(text, /through the Safe singleton factory: two contracts/);
  assert.match(text, new RegExp(`P3 {2}BiomapperGate ${AT.BiomapperGate} {2}to deploy \\(the address the artifact file predicts\\)`));
  assert.match(text, new RegExp(`P1 {2}GatedPoll {5}${AT.GatedPoll} {2}to deploy \\(the address the artifact file predicts\\)`));
  assert.ok(!/TestGate|P2 /.test(text), "the dry run shows a TEST gate");
  // said before anything is sent: each step's runtime code hash, and that the BiomapperLog there is the pinned one
  for (const s of result.plan) assert.ok(lines.some((l) => l.startsWith(`${s.id}  ${s.contract}`) && l.endsWith(`; runtime code hash ${keccak256(RUNTIME[s.contract])}`)), `${s.contract}: no runtime code hash line`);
  assert.ok(lines.includes(`BiomapperLog ${LOG}: code hash ${keccak256(LOG_CODE)} matches the pin (chains/humanode.json and ${ARTIFACTS})`), "no line says the BiomapperLog matched its pin");
  assert.match(text, /cost: 2 transaction\(s\)/);
  assert.match(text, /715,000 gwei expected/);
  assert.match(text, /WARNING: the balance 0 HMND is 823\.04651 HMND short of 823\.04651 HMND/);
  assert.match(text, /dry run: nothing was sent/);
  // the limits are the committed ones, not the estimate times a margin; the most the run can spend is limits × stated fee
  assert.deepEqual(result.plan.map((s) => s.gas), [LIMIT.BiomapperGate, LIMIT.GatedPoll]);
  assert.deepEqual([LIMIT.BiomapperGate, LIMIT.GatedPoll], [304_025n, 847_089n]);
  assert.equal(result.most, (304_025n + 847_089n) * HUMANODE_FEE);
  assert.equal(result.required, result.most);
  assert.ok(lines.includes("the most this run can spend is 823.04651 HMND (1,151,114 gas of limits × 715,000 gwei); the balance must cover it"), text);
});

test("with every flag it sends the gate, then the counter, to the Safe factory, and nothing else", async () => {
  const { error } = await run(GO, { env: ENV, set: mining() });
  // the fake node answers no eth_call: the deployment is done, the read-backs fail
  assert.equal(error?.code, "VERIFY_FAILED");
  assert.equal(node.raw.length, 2);
  const [gate, poll] = node.raw.map((r) => parseTransaction(r));
  for (const [tx, nonce] of [[gate, 0], [poll, 1]]) {
    assert.equal(getAddress(tx.to), SAFE_FACTORY);
    assert.equal(tx.chainId, 5234);
    assert.equal(tx.nonce, nonce);
    assert.equal(tx.maxFeePerGas, HUMANODE_FEE);
    assert.equal(tx.maxPriorityFeePerGas ?? 0n, 0n);
    assert.equal(tx.value ?? 0n, 0n);
  }
  assert.equal(gate.data, concat([artifacts.factory.salt, GATE_INIT]));
  assert.equal(poll.data, concat([artifacts.factory.salt, artifacts.contracts.GatedPoll.creation]));
  noTestGate();
});

test("resume: the gate is there, so only the counter is sent", async () => {
  const code = { ...baseCode(), [AT.BiomapperGate.toLowerCase()]: RUNTIME.BiomapperGate };
  const { error, lines } = await run({ ...GO, receiptTimeout: "1" }, { env: ENV, set: { code } });
  assert.equal(error?.code, "NOT_MINED");
  assert.equal(node.raw.length, 1);
  assert.equal(parseTransaction(node.raw[0]).data, concat([artifacts.factory.salt, artifacts.contracts.GatedPoll.creation]));
  assert.ok(lines.some((l) => l.includes(`P3  BiomapperGate ${AT.BiomapperGate}  already deployed, code hash matches`)));
  // and when someone else created both first (the factory is open to anyone): nothing to send, nothing refused
  const both = { ...code, [AT.GatedPoll.toLowerCase()]: RUNTIME.GatedPoll };
  const r = await run({ ...DRY, owner: SENDER }, { set: { code: both } });
  assert.ok(r.lines.some((l) => /everything is already deployed/.test(l)));
  assert.deepEqual(node.raw, []);
});

test("the factory must be the proxy, at the Safe factory's address, before anything is sent", async () => {
  const none = await refused("NO_FACTORY", { ...GO }, { env: ENV, set: { code: { [LOG.toLowerCase()]: LOG_CODE } } });
  assert.match(none.error.message, /the Safe singleton factory 0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7 has no code/);
  // Arachnid's proxy at its own address is no help on this route
  await refused("NO_FACTORY", { ...DRY, owner: SENDER }, { set: { code: { [LOG.toLowerCase()]: LOG_CODE, "0x4e59b44847b379578588920ca78fbf26c0b4956c": FACTORY_RUNTIME() } } });
  await refused("BAD_FACTORY", { ...GO }, { env: ENV, set: { code: { ...baseCode(), [SAFE_FACTORY.toLowerCase()]: "0x6000" } } });
  await refused("BAD_FACTORY", { verifyOnly: true }, { set: { code: { ...baseCode(), [SAFE_FACTORY.toLowerCase()]: `${FACTORY_RUNTIME()}00` } } });
  // a predicted address holding other code
  await refused("WRONG_CODE", { ...GO }, { env: ENV, set: { code: { ...baseCode(), [AT.GatedPoll.toLowerCase()]: "0x6002" } } });
});

test("the guards of the Testnet 5 route hold here too", async () => {
  await refused("BAD_KEY", GO, { env: { EFS_DEPLOY_KEY: FIXTURE_KEY } });
  await refused("WRONG_CHAIN", { ...DRY, owner: SENDER }, { set: { chainId: 14853 } });
  await refused("LIVE_NETWORK", { realMoney: true, fixedBaseFee: STATED }, { env: ENV });
  await refused("NO_BIOMAPPER", GO, { env: ENV, set: { code: { [SAFE_FACTORY.toLowerCase()]: FACTORY_RUNTIME() } } });
  const fake = await refused("BAD_BIOMAPPER", GO, { env: ENV, set: { code: { ...baseCode(), [LOG.toLowerCase()]: "0x6000" } } });
  assert.match(fake.error.message, /not 0x705b7ef2/);
  await refused("INSUFFICIENT_FUNDS", GO, { env: ENV, set: { balance: 10n ** 18n } });
  await refused("PENDING", GO, { env: ENV, set: { pending: 1 } });
  await refused("BAD_OPTION", { ...GO, biomapperLog: "0x00000000000000000000000000000000000000AA" }, { env: ENV });
  await refused("NOT_DEPLOYED", { verifyOnly: true });
});

test("the fee: stated with a value, paid exactly, never above, never legacy", async () => {
  // no stated fee, or a bare --fixed-base-fee: refused before anything is fetched, dry runs included
  for (const fixedBaseFee of [undefined, true, "0"]) {
    const r = await refused("FEE_REQUIRED", { ...GO, fixedBaseFee }, { env: ENV });
    assert.deepEqual(node.calls, []);
    assert.equal(r.error.exitCode, 2);
  }
  await refused("FEE_REQUIRED", { dryRun: true, owner: SENDER });
  // the chain asks more than was stated: refused, nothing sent (a dry run too)
  const up = await refused("FEE_MOVED", GO, { env: ENV, set: { baseFee: HUMANODE_FEE + 1n } });
  assert.match(up.error.message, /above the 715,000 gwei you stated/);
  await refused("FEE_MOVED", { ...DRY, owner: SENDER }, { set: { baseFee: HUMANODE_FEE * 6n } });
  // blocks with no base fee: never a legacy transaction
  await refused("NO_BASE_FEE", GO, { env: ENV, set: { baseFee: null } });
  // the chain asks less: the transaction still offers exactly the stated fee, with no tip
  const { error } = await run(GO, { env: ENV, set: { ...mining(), baseFee: HUMANODE_FEE / 2n } });
  assert.equal(error?.code, "VERIFY_FAILED");
  for (const raw of node.raw) { const t = parseTransaction(raw); assert.equal(t.maxFeePerGas, HUMANODE_FEE); assert.equal(t.maxPriorityFeePerGas ?? 0n, 0n); assert.equal(t.type, "eip1559"); }
});

test("the gas limit is the committed one; an estimate above it is refused", async () => {
  const over = await refused("GAS_ABOVE_LIMIT", GO, { env: ENV, set: { estimate: LIMIT.BiomapperGate + 1n } });
  assert.match(over.error.message, /above the committed limit of 304,025/);
  await refused("GAS_ABOVE_LIMIT", { ...DRY, owner: SENDER }, { set: { estimate: LIMIT.GatedPoll + 1n } });
  // what is signed carries exactly the committed limits
  await run(GO, { env: ENV, set: mining() });
  assert.deepEqual(node.raw.map((r) => parseTransaction(r).gas), [LIMIT.BiomapperGate, LIMIT.GatedPoll]);
  // the balance must cover limits × stated fee, to the wei
  await refused("INSUFFICIENT_FUNDS", GO, { env: ENV, set: { balance: (LIMIT.BiomapperGate + LIMIT.GatedPoll) * HUMANODE_FEE - 1n } });
  const enough = await run(GO, { env: ENV, set: { ...mining(), balance: (LIMIT.BiomapperGate + LIMIT.GatedPoll) * HUMANODE_FEE } });
  assert.equal(enough.error?.code, "VERIFY_FAILED");
  assert.equal(node.raw.length, 2);
});

test("real-money chains are fixed in the tool; the artifact file must agree", () => {
  assert.deepEqual(REAL_MONEY, { 5234: "Humanode mainnet" });
  assert.ok(Object.isFrozen(REAL_MONEY));
  assert.doesNotThrow(() => checkRealMoneyRoute(artifacts));
  const without = structuredClone(artifacts); delete without.safeFactory.byChain[5234];
  assert.throws(() => checkRealMoneyRoute(without), (e) => e.code === "BAD_ARTIFACTS");
  const notMoney = structuredClone(artifacts); notMoney.safeFactory.byChain[5234].realMoney = false;
  assert.throws(() => checkRealMoneyRoute(notMoney), (e) => e.code === "BAD_ARTIFACTS");
  const extra = structuredClone(artifacts); extra.safeFactory.byChain[1] = { ...extra.safeFactory.byChain[5234] };
  assert.throws(() => checkRealMoneyRoute(extra), (e) => e.code === "BAD_ARTIFACTS");
});

test("an edited salt is refused before any send: the addresses are computed with the constant", () => {
  const edited = structuredClone(artifacts);
  edited.factory.salt = keccak256(new TextEncoder().encode("efs.integrations.poll/2"));
  assert.throws(() => planOf(edited, LOG, { safe: true }), (e) => e.code === "BAD_ARTIFACTS" && /factory\.salt/.test(e.message));
  assert.throws(() => planOf(edited, LOG), (e) => e.code === "BAD_ARTIFACTS");
});

test("a rehearsal of 5234 signs only with a public development key", async () => {
  const r = await refused("BAD_KEY", { ...GO, live: false }, { env: ENV, set: { client: "anvil/v1.8.3" } });
  assert.match(r.error.message, /valid on the real chain/);
  assert.ok(!/1{16}/.test(r.error.message));
  // the public fixture key is fine there (and refused on the network: the guards test)
  const ok = await run({ ...GO, live: false, receiptTimeout: "1" }, { env: { EFS_DEPLOY_KEY: FIXTURE_KEY }, set: { client: "anvil/v1.8.3" } });
  assert.equal(ok.error?.code, "NOT_MINED");
});

test("losing the race: someone else creates the gate first; the contract is the pinned one, the run goes on", async () => {
  const { error, lines } = await run(GO, { env: ENV, set: mining({ lose: "BiomapperGate" }) });
  assert.equal(error?.code, "VERIFY_FAILED", error?.message); // the fake node answers no eth_call; everything before it ran
  assert.equal(node.raw.length, 2, "it did not go on to the counter");
  assert.ok(lines.some((l) => /^P3 {2}BiomapperGate created by someone else first: .* the contract is the pinned one; this transaction 0x[0-9a-f]{64} reverted in block 17 and its fee was spent/.test(l)), lines.join("\n"));
  // created after this run read the chain and before it signed: nothing is sent for it, the counter is
  const onEstimate = () => { node.code[AT.BiomapperGate.toLowerCase()] = RUNTIME.BiomapperGate; };
  const r2 = await run(GO, { env: ENV, set: { ...mining(), onEstimate } });
  assert.equal(r2.error?.code, "VERIFY_FAILED");
  assert.equal(node.raw.length, 1);
  assert.equal(parseTransaction(node.raw[0]).data, concat([artifacts.factory.salt, artifacts.contracts.GatedPoll.creation]));
  assert.ok(r2.lines.some((l) => /^P3 {2}BiomapperGate created by someone else first/.test(l)));
  // a revert with no contract at the address is still a refusal
  const lost = { onSend: (raw, hash) => { node.receipts[hash] = { status: "0x0", to: SAFE_FACTORY, gasUsed: "0x10", blockHash: blockHash(17), blockNumber: "0x11", effectiveGasPrice: `0x${HUMANODE_FEE.toString(16)}` }; node.latest += 1; node.pending += 1; } };
  const r3 = await run(GO, { env: ENV, set: lost });
  assert.equal(r3.error?.code, "REVERTED");
  assert.equal(node.raw.length, 1);
});

test("every transaction is journalled before the node is asked, and the node's answer is written into the entry", async () => {
  const out = outDir();
  node = fresh();
  // what is on disk at the moment the node receives the transaction
  let atSend = null;
  node.onSend = (raw, hash) => { atSend = { hash, journal: JSON.parse(readFileSync(join(out, SENT_JOURNAL), "utf8")) }; };
  let error;
  try { await deploy({ rpc: url, chainId: "5234", out, ...GO, receiptTimeout: "1" }, { env: ENV, log: () => {} }); } catch (e) { error = e; }
  assert.equal(error?.code, "NOT_MINED");
  assert.deepEqual(atSend.journal.sent.map((e) => [e.hash, e.node]), [[atSend.hash, "not answered yet"]], "the entry was not on disk when the node was asked");
  const j = JSON.parse(readFileSync(join(out, SENT_JOURNAL), "utf8"));
  assert.deepEqual(j.sent.map((e) => [e.chainId, e.rehearsal, e.step, e.contract, e.address, e.hash, e.nonce, e.node]), [[5234, false, "P3", "BiomapperGate", AT.BiomapperGate, keccak256(node.raw[0]), 0, "took it"]]);
});

test("a transaction the node refuses stays in the journal, marked refused", async () => {
  const out = outDir();
  node = fresh();
  node.onSend = () => { throw new Error("txpool is full"); };
  let error;
  try { await deploy({ rpc: url, chainId: "5234", out, ...GO }, { env: ENV, log: () => {} }); } catch (e) { error = e; }
  assert.equal(error?.code, "SEND");
  const j = JSON.parse(readFileSync(join(out, SENT_JOURNAL), "utf8"));
  // the node may have taken it all the same: the hash is kept, and a written file records it only if the chain confirms it
  assert.deepEqual(j.sent.map((e) => [e.step, e.hash, e.node]), [["P3", keccak256(node.raw[0]), "refused"]]);
  assert.match(j.sent[0].nodeRefused, /txpool is full/);
});

test("the TEST gate can never be planned or signed for 5234", () => {
  assert.deepEqual(planOf(artifacts, LOG, { safe: true }).map((s) => s.contract), ["BiomapperGate", "GatedPoll"]);
  assert.throws(() => refuseTestGate(artifacts, [{ contract: "TestGate" }]), (e) => e.code === "TEST_GATE_REFUSED");
  // by its bytes, whatever a step is called
  assert.throws(() => refuseTestGate(artifacts, [{ contract: "GatedPoll", initcode: artifacts.contracts.TestGate.creation }]), (e) => e.code === "TEST_GATE_REFUSED");
  assert.throws(() => refuseTestGate(artifacts, [{ contract: "x", data: artifacts.factory.salt + artifacts.contracts.TestGate.creation.slice(2) }]), (e) => e.code === "TEST_GATE_REFUSED");
  assert.doesNotThrow(() => refuseTestGate(artifacts, planOf(artifacts, LOG, { safe: true })));
});

test("verify-only proves the deployment from state alone, before any read of the contracts", async () => {
  const code = { ...baseCode(), [AT.BiomapperGate.toLowerCase()]: RUNTIME.BiomapperGate, [AT.GatedPoll.toLowerCase()]: RUNTIME.GatedPoll };
  const { error, lines } = await run({ verifyOnly: true }, { set: { code } });
  // this node answers no eth_call: the state-alone checks pass, the reads fail
  assert.equal(error?.code, "VERIFY_FAILED");
  const ok = lines.filter((l) => /^ {2}ok /.test(l)).join("\n");
  assert.match(ok, new RegExp(`Safe singleton factory at ${SAFE_FACTORY}: runtime code hash ${PROXY_RUNTIME_CODEHASH}`));
  assert.match(ok, new RegExp(`BiomapperGate at ${AT.BiomapperGate}, the committed address: CREATE2\\(Safe factory, the file's salt, the file's creation code, BiomapperLog ${LOG}\\), init code hash ${keccak256(GATE_INIT)}`));
  assert.match(ok, new RegExp(`GatedPoll at ${AT.GatedPoll}, the committed address: CREATE2`));
  assert.match(ok, /is Humanode's proxy: runtime code hash 0x705b7ef2/);
  assert.match(error.message, /BiomapperGate.BIOMAPPER_LOG/);
  assert.deepEqual(node.raw, []);
});

test("the record: transactions only, the predicted addresses or nothing, and removing it gives back the build's file", () => {
  const rec = { rehearsal: false, contracts: { BiomapperGate: { address: AT.BiomapperGate, transaction: { hash: `0x${"02".repeat(32)}`, block: 6 } }, GatedPoll: { address: AT.GatedPoll, transaction: { hash: `0x${"03".repeat(32)}`, block: 7 } } } };
  const doc = recordDeployment(PLAIN, 5234, rec);
  assert.equal(doc.safeFactory.byChain[5234].contracts.GatedPoll.predicted, false);
  assert.deepEqual(doc.safeFactory.byChain[5234].contracts.BiomapperGate.transaction, { hash: `0x${"02".repeat(32)}`, block: 6 });
  assert.deepEqual(doc.pins, artifacts.pins, "a record changed a pin");
  assert.deepEqual(recordOf(doc, 5234), rec);
  assert.equal(serialize(unrecorded(doc)), serialize(PLAIN), "removing the record does not give back the build's file");
  assert.equal(serialize(unrecorded(JSON.parse(readFileSync(ARTIFACTS, "utf8")))), serialize(PLAIN));
  // carried forward by the build when committed
  assert.equal(serialize(carryRecords(unrecorded(doc), doc)), serialize(doc));
  assert.throws(() => recordDeployment(PLAIN, 5234, { ...rec, contracts: { ...rec.contracts, GatedPoll: { address: AT.BiomapperGate, transaction: null } } }), /is not CREATE2/);
  assert.throws(() => recordDeployment(doc, 5234, rec), /already has a recorded deployment/);
  // the committed file holds a record, so a second one is refused
  assert.throws(() => recordDeployment(artifacts, 5234, rec), /already has a recorded deployment/);
  assert.throws(() => recordDeployment(PLAIN, 14853, rec), /not a Safe-factory chain/);
});

test("a rehearsal's record can never be committed: the build refuses it", () => {
  const rec = { rehearsal: true, contracts: { BiomapperGate: { address: AT.BiomapperGate, transaction: null }, GatedPoll: { address: AT.GatedPoll, transaction: null } } };
  const doc = recordDeployment(PLAIN, 5234, rec);
  assert.equal(doc.safeFactory.byChain[5234].rehearsal, true);
  assert.throws(() => carryRecords(unrecorded(doc), doc), /REHEARSAL's; it must never be committed/);
  // the real one is carried
  assert.doesNotThrow(() => carryRecords(unrecorded(doc), recordDeployment(PLAIN, 5234, { ...rec, rehearsal: false })));
});
