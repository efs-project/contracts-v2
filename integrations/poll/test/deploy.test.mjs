// SPDX-License-Identifier: MIT
// deploy.mjs against a fake node on 127.0.0.1 that answers as a network would (it does not say it is anvil): what the
// tool refuses, what it shows, and the one transaction it signs. No chain, no real key: the signer here is a constant
// that is nobody's account.   node --test integrations/poll/test/deploy.test.mjs
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { keccak256, parseTransaction, recoverTransactionAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { FACTORY_RUNTIME, FIXTURE_KEY } from "../../../tools/deploy-plan.mjs";
import { ARTIFACTS, MANIFEST, PollDeployError, deploy, parseCli, planOf } from "../deploy.mjs";

const artifacts = JSON.parse(readFileSync(ARTIFACTS, "utf8"));
const T5 = artifacts.contracts.BiomapperGate.byChain[14853];
const FACTORY = artifacts.factory.address.toLowerCase();
const LOG = T5.biomapperLog.toLowerCase();
// the real BiomapperLog's runtime, read from Testnet 5 with eth_getCode: public chain data
const LOG_CODE = readFileSync(new URL("./fixtures/biomapperlog-14853.runtime.hex", import.meta.url), "utf8").trim();
const NOBODY = `0x${"11".repeat(32)}`; // a constant, not a secret: the test's signer
const LIVE = { live: true };
const HUMANODE_FEE = 715_000n * 10n ** 9n;

let server, url, node;
const fresh = () => ({ chainId: 14853, client: "Frontier/v1.0", code: { [FACTORY]: FACTORY_RUNTIME(), [LOG]: LOG_CODE }, latest: 0, pending: 0, balance: 10n ** 24n, baseFee: HUMANODE_FEE, raw: [], calls: [], receipt: null, onSend: null });
const DEPLOYED = { [FACTORY]: FACTORY_RUNTIME(), [LOG]: LOG_CODE, [artifacts.contracts.GatedPoll.address.toLowerCase()]: artifacts.contracts.GatedPoll.runtime, [artifacts.contracts.TestGate.address.toLowerCase()]: artifacts.contracts.TestGate.runtime, [T5.address.toLowerCase()]: T5.runtime };
before(async () => {
  node = fresh();
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const { id, method, params } = JSON.parse(body);
      node.calls.push(method);
      const answer = {
        eth_chainId: () => `0x${node.chainId.toString(16)}`,
        web3_clientVersion: () => node.client,
        eth_getCode: () => node.code[params[0].toLowerCase()] ?? "0x",
        eth_getTransactionCount: () => `0x${(params[1] === "pending" ? node.pending : node.latest).toString(16)}`,
        eth_getBlockByNumber: () => ({ number: "0x10", gasLimit: "0x3938700", baseFeePerGas: node.baseFee === null ? null : `0x${node.baseFee.toString(16)}` }),
        eth_gasPrice: () => "0x1",
        eth_estimateGas: () => "0xa0000",
        eth_getBalance: () => `0x${node.balance.toString(16)}`,
        eth_sendRawTransaction: () => { node.raw.push(params[0]); node.onSend?.(); return keccak256(params[0]); },
        eth_getTransactionReceipt: () => node.receipt,
        eth_blockNumber: () => "0x10",
      }[method];
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(answer ? { jsonrpc: "2.0", id, result: answer() } : { jsonrpc: "2.0", id, error: { code: -32601, message: `no ${method}` } }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const UNUSED = join(tmpdir(), `efs-poll-unused-${process.pid}`);
const run = async (options, { env = {}, set = {} } = {}) => {
  node = { ...fresh(), ...set };
  const lines = [];
  try { return { result: await deploy({ rpc: url, chainId: "14853", out: UNUSED, ...options }, { env, log: (l) => lines.push(l) }), lines }; } catch (e) {
    if (!(e instanceof PollDeployError)) throw e;
    return { error: e, lines };
  }
};
const refused = async (code, options, extra) => {
  const { error, lines } = await run(options, extra);
  assert.equal(error?.code, code, `expected ${code}, got ${error ? `${error.code}: ${error.message}` : "success"}`);
  assert.deepEqual(node.raw, [], "a transaction was sent");
  return { error, lines };
};

test("a key on the command line is refused and never repeated", () => {
  assert.throws(() => parseCli([NOBODY.slice(2)]), (e) => e.code === "USAGE" && !e.message.includes("1111"));
  assert.throws(() => parseCli(["--owner"]), (e) => e.code === "USAGE");
  assert.throws(() => parseCli(["--key", "x"]), (e) => e.code === "USAGE");
  // a key pasted after any option, with or without 0x, is refused there and not printed back
  for (const option of ["rpc", "chain-id", "key-file", "owner", "out", "priority-fee", "gas-margin", "fee-multiplier", "receipt-timeout", "biomapper-log", "fixed-base-fee"]) {
    for (const value of [NOBODY, NOBODY.slice(2), NOBODY.toUpperCase().replace("0X", "0x")]) {
      assert.throws(() => parseCli([`--${option}`, value]), (e) => e.code === "BAD_OPTION" && e.exitCode === 2 && !/1{8}/.test(e.message) && /not shown/.test(e.message), `--${option}`);
    }
  }
});

test("a caller that skips the command line still gets nothing key-shaped back", async () => {
  const key = `0x${"ab".repeat(32)}`;
  for (const options of [{ chainId: key }, { priorityFee: key, live: true }, { fixedBaseFee: key, live: true }, { keyFile: `/nowhere/${key.slice(2)}`, live: true, fixedBaseFee: true }, { owner: key, dryRun: true }, { gasMargin: key, live: true }]) {
    const { error } = await run(options);
    assert.ok(error, JSON.stringify(Object.keys(options)));
    assert.ok(!/(ab){8}/i.test(error.message), `${Object.keys(options)}: ${error.message}`);
  }
  // 64 hex digits that are not a valid key (zero, or not below the curve's order): refused without the library's text
  for (const bad of ["00".repeat(32), "ff".repeat(32)]) {
    const { error } = await refused("BAD_KEY", { ...LIVE, fixedBaseFee: true }, { env: { EFS_DEPLOY_KEY: bad } });
    assert.match(error.message, /not a valid key/);
    assert.ok(!/f{16}|0{16}|[0-9]{40}/.test(error.message), error.message);
  }
});

test("off loopback: an unknown chain and a missing live flag are refused before anything is fetched", async () => {
  await assert.rejects(deploy({ rpc: "https://rpc.example", chainId: "1", out: "x" }, { env: {} }), (e) => e.code === "BAD_OPTION" && /Nothing was fetched or sent/.test(e.message));
  // the list of networks: Humanode mainnet (5234) is one since the owner's ruling of 2026-12-09, and sending there also
  // needs the real-money flag (test/deploy-mainnet.test.mjs); an unlisted chain is still refused as above
  await assert.rejects(deploy({ rpc: "https://rpc.example", chainId: "5234", out: "x", live: true }, { env: {} }), (e) => e.code === "REAL_MONEY" && /Nothing was fetched or sent/.test(e.message));
  await assert.rejects(deploy({ rpc: "https://rpc.example", chainId: "1", out: "x", live: true }, { env: {} }), (e) => e.code === "BAD_OPTION");
  await assert.rejects(deploy({ rpc: "https://rpc.example/v2/SECRETSECRETSECRETSECRET", chainId: "14853", out: "x" }, { env: {} }), (e) => e.code === "LIVE_NETWORK" && !e.message.includes("SECRET"));
  await assert.rejects(deploy({ rpc: "http://127.evil.example", chainId: "14853", out: "x" }, { env: {} }), (e) => e.code === "LIVE_NETWORK");
  await assert.rejects(deploy({ rpc: "https://user:pass@rpc.example", chainId: "14853", out: "x" }, { env: {} }), (e) => e.code === "BAD_OPTION" && !e.message.includes("pass@"));
});

test("a loopback port whose node is not anvil or Hardhat gets the rules of a network", async () => {
  const { error } = await refused("LIVE_NETWORK", {}, { env: { EFS_DEPLOY_KEY: NOBODY } });
  assert.match(error.message, /Frontier/);
  // and only the chains this tool knows: a local node of some other network is refused even with the live flag
  const other = await refused("BAD_OPTION", { ...LIVE, fixedBaseFee: true, chainId: "31337" }, { env: { EFS_DEPLOY_KEY: NOBODY }, set: { chainId: 31337 } });
  assert.match(other.error.message, /chain 31337 is refused/);
});

test("the node must answer the chain id that was given", async () => {
  const { error } = await run({ chainId: "14853", dryRun: true, owner: privateKeyToAccount(NOBODY).address }, { set: { chainId: 5234 } });
  assert.equal(error.code, "WRONG_CHAIN");
});

test("anvil's public accounts are refused on a network", async () => {
  const { error } = await refused("BAD_KEY", { ...LIVE, fixedBaseFee: true }, { env: { EFS_DEPLOY_KEY: FIXTURE_KEY } });
  assert.match(error.message, /anvil's public accounts/);
  assert.ok(!error.message.includes(FIXTURE_KEY.slice(2, 20)));
});

test("the key file must be private; the key is given one way", async () => {
  const dir = mkdtempSync(join(tmpdir(), "efs-poll-key-"));
  try {
    const path = join(dir, "deploy.key");
    writeFileSync(path, `${NOBODY}\n`);
    chmodSync(path, 0o644);
    const { error } = await refused("BAD_KEY", { ...LIVE, fixedBaseFee: true, keyFile: path });
    assert.match(error.message, /readable by other users/);
    chmodSync(path, 0o600);
    await refused("BAD_KEY", { ...LIVE, fixedBaseFee: true, keyFile: path }, { env: { EFS_DEPLOY_KEY: NOBODY } });
    await refused("BAD_KEY", { ...LIVE, fixedBaseFee: true });
    writeFileSync(path, "not a key\n");
    const bad = await refused("BAD_KEY", { ...LIVE, fixedBaseFee: true, keyFile: path });
    assert.match(bad.error.message, /not 64 hex digits/);
    // a good file gets as far as the cost, and the dry run sends nothing
    writeFileSync(path, `${NOBODY.slice(2)}\n`);
    const { result } = await run({ dryRun: true, fixedBaseFee: true, keyFile: path });
    assert.equal(result.sender, privateKeyToAccount(NOBODY).address);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a dry run with --owner needs no key, shows the cost in eHMND at the chain's fee, and sends nothing", async () => {
  const owner = privateKeyToAccount(NOBODY).address;
  const { result, lines } = await run({ dryRun: true, owner, fixedBaseFee: true }, { set: { balance: 0n } });
  assert.deepEqual(node.raw, []);
  assert.ok(!node.calls.includes("eth_sendRawTransaction"));
  assert.equal(result.fee.expected, HUMANODE_FEE);
  assert.equal(result.fee.ceiling, HUMANODE_FEE);
  const estimate = 0xa0000n, limit = (estimate * 1250n + 999n) / 1000n;
  assert.equal(result.expected, 3n * estimate * HUMANODE_FEE);
  assert.equal(result.required, 3n * limit * HUMANODE_FEE);
  assert.equal(result.short, result.required);
  const text = lines.join("\n");
  assert.match(text, /Humanode Testnet 5, chain 14853/);
  assert.match(text, /715,000 gwei expected/);
  assert.match(text, /eHMND/);
  assert.match(text, /WARNING: the balance 0 eHMND is/);
  assert.match(text, /dry run: nothing was sent/);
  assert.ok(!existsSync(join(UNUSED, MANIFEST)));
});

test("the planned addresses on Testnet 5 are the published ones", () => {
  const plan = planOf(artifacts, T5.biomapperLog);
  assert.equal(plan[0].address, artifacts.contracts.GatedPoll.address);
  assert.equal(plan[1].address, artifacts.contracts.TestGate.address);
  assert.equal(plan[2].address, T5.address);
  assert.equal(plan[2].runtimeCodeHash, T5.runtimeCodeHash);
  assert.equal(keccak256(T5.runtime), T5.runtimeCodeHash);
  assert.ok(T5.runtime.toLowerCase().includes(T5.biomapperLog.slice(2).toLowerCase()), "the gate's code does not hold the log's address");
});

test("fee rules on a network", async () => {
  const env = { EFS_DEPLOY_KEY: NOBODY };
  await refused("BAD_OPTION", { ...LIVE, fixedBaseFee: true, priorityFee: "1" }, { env });
  const none = await refused("BAD_OPTION", { ...LIVE }, { env });
  assert.match(none.error.message, /--fixed-base-fee .* or --priority-fee/);
  await refused("BAD_OPTION", { ...LIVE, fixedBaseFee: true }, { env, set: { baseFee: null } });
  // a stated fee below the chain's never lowers the offer; one above raises the ceiling only
  const low = await run({ dryRun: true, fixedBaseFee: "1" }, { env });
  assert.equal(low.result.fee.ceiling, HUMANODE_FEE);
  const high = await run({ dryRun: true, fixedBaseFee: (2n * HUMANODE_FEE).toString() }, { env });
  assert.equal(high.result.fee.expected, HUMANODE_FEE);
  assert.equal(high.result.fee.ceiling, 2n * HUMANODE_FEE);
});

test("refusals that read the chain: funds, pending transactions, factory, BiomapperLog, foreign code", async () => {
  const env = { EFS_DEPLOY_KEY: NOBODY };
  const go = { ...LIVE, fixedBaseFee: true };
  await refused("INSUFFICIENT_FUNDS", go, { env, set: { balance: 10n ** 18n } });
  await refused("PENDING", go, { env, set: { pending: 1 } });
  await refused("NO_FACTORY", go, { env, set: { code: { [LOG]: LOG_CODE } } });
  await refused("BAD_FACTORY", go, { env, set: { code: { [FACTORY]: "0x6001", [LOG]: LOG_CODE } } });
  await refused("NO_BIOMAPPER", go, { env, set: { code: { [FACTORY]: FACTORY_RUNTIME() } } });
  // code at BiomapperLog's address that is not Humanode's proxy (the local stand-in, say): refused on a network
  const fake = await refused("BAD_BIOMAPPER", go, { env, set: { code: { [FACTORY]: FACTORY_RUNTIME(), [LOG]: "0x6000" } } });
  assert.match(fake.error.message, /not 0x0ab98357/);
  await refused("BAD_BIOMAPPER", { dryRun: true, owner: privateKeyToAccount(NOBODY).address, fixedBaseFee: true }, { set: { code: { [FACTORY]: FACTORY_RUNTIME(), [LOG]: "0x6000" } } });
  await refused("WRONG_CODE", go, { env, set: { code: { [FACTORY]: FACTORY_RUNTIME(), [LOG]: LOG_CODE, [artifacts.contracts.GatedPoll.address.toLowerCase()]: "0x6002" } } });
  await refused("BAD_OPTION", { ...go, biomapperLog: "0x00000000000000000000000000000000000000AA" }, { env });
  await refused("NOT_DEPLOYED", { verifyOnly: true });
  await refused("BAD_OPTION", { dryRun: true, verifyOnly: true });
  await refused("BAD_OPTION", { ...go, owner: privateKeyToAccount(NOBODY).address }, { env });
});

test("with the live flag it signs one transaction for Humanode and stops when it is not mined", async () => {
  const { error } = await run({ ...LIVE, fixedBaseFee: true, receiptTimeout: "1" }, { env: { EFS_DEPLOY_KEY: NOBODY } });
  assert.equal(error.code, "NOT_MINED");
  assert.equal(node.raw.length, 1, "it went on after a transaction that was not mined");
  const tx = parseTransaction(node.raw[0]);
  assert.equal(tx.type, "eip1559");
  assert.equal(tx.chainId, 14853);
  assert.equal(tx.nonce, 0);
  assert.equal(tx.to.toLowerCase(), FACTORY);
  assert.equal(tx.value ?? 0n, 0n);
  assert.equal(tx.maxFeePerGas, HUMANODE_FEE);
  assert.equal(tx.maxPriorityFeePerGas ?? 0n, 0n);
  assert.equal(tx.gas, (0xa0000n * 1250n + 999n) / 1000n);
  assert.equal(tx.data, artifacts.factory.salt + artifacts.contracts.GatedPoll.creation.slice(2));
  assert.equal(await recoverTransactionAddress({ serializedTransaction: node.raw[0] }), privateKeyToAccount(NOBODY).address);
});

test("a transaction that reverts, or leaves no code, stops the run after that one transaction", async () => {
  const env = { EFS_DEPLOY_KEY: NOBODY };
  const mined = (status) => ({ status, gasUsed: "0x9c400", blockNumber: "0x11", effectiveGasPrice: `0x${HUMANODE_FEE.toString(16)}` });
  let r = await run({ ...LIVE, fixedBaseFee: true }, { env, set: { receipt: mined("0x0") } });
  assert.equal(r.error?.code, "REVERTED");
  assert.equal(node.raw.length, 1);
  r = await run({ ...LIVE, fixedBaseFee: true }, { env, set: { receipt: mined("0x1") } });
  assert.equal(r.error?.code, "WRONG_CODE");
  assert.match(r.error.message, /holds no code/);
  assert.equal(node.raw.length, 1);
  r = await run({ ...LIVE, fixedBaseFee: true }, { env, set: { receipt: { blockNumber: "0x11" } } });
  assert.equal(r.error?.code, "ODD_RECEIPT");
  assert.equal(node.raw.length, 1);
});

test("when the checks fail no deployment file is written", async () => {
  // everything is there with the right code, but this node answers no eth_call: every read check fails
  const out = mkdtempSync(join(tmpdir(), "efs-poll-out-"));
  try {
    const { error, lines } = await run({ verifyOnly: true, out }, { set: { code: DEPLOYED } });
    assert.equal(error?.code, "VERIFY_FAILED");
    assert.match(error.message, /was not written/);
    assert.ok(lines.some((l) => /already deployed, code hash matches/.test(l)));
    assert.equal(lines.filter((l) => /^ {2}ok /.test(l)).length, 4, "the three code-hash checks and the BiomapperLog pin should pass");
    assert.ok(lines.some((l) => /^ {2}ok {3}BiomapperLog at .* is Humanode's proxy/.test(l)));
    assert.ok(!existsSync(join(out, MANIFEST)));
    assert.deepEqual(node.raw, []);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("the BiomapperLog pin is the hash of the code read from Testnet 5", () => {
  assert.equal(keccak256(LOG_CODE), T5.biomapperLogRuntimeCodeHash);
  const pin = artifacts.pins.gates.find((g) => g.chainId === 14853);
  assert.equal(pin.biomapperLogRuntimeCodeHash, T5.biomapperLogRuntimeCodeHash);
  assert.equal(pin.biomapperLogIs.runtimeBytes, (LOG_CODE.length - 2) / 2);
  assert.equal(pin.address, T5.address);
  // Testnet 5's counter; Humanode mainnet's, through the Safe factory, is checked in test/deploy-mainnet.test.mjs
  assert.deepEqual(artifacts.pins.counters.filter((x) => x.chainId !== 5234), [{ chainId: 14853, address: artifacts.contracts.GatedPoll.address, runtimeCodeHash: artifacts.contracts.GatedPoll.runtimeCodeHash }]);
});
