// SPDX-License-Identifier: MIT
// The smoke send (`node tools/efs-deploy.mjs smoke-send`; docs/design/node-guard.md): one zero-value transfer from the
// signer to itself, through the deployer's own send path.
//
//   - a fake node (an HTTP server in this file, on 127.0.0.1): what is printed before anything is sent, with the cost
//     equal to the gas times the node's own fee; the record's fields and its two durations; every named stop, and
//     whether a transaction had gone out; a node that is a network (it does not call itself anvil): the confirmation
//     flag is required, after the figures are printed, and a public key, a wrong chain id and an undecided finality
//     rule are refused;
//   - a local anvil, started here under a watchdog and stopped by its own pid: the transfer is mined, the record is
//     written, the sender's nonce went up by one and its balance fell by exactly the fee; no journal is written and
//     one that exists is not touched.
//
// The only key that signs is the public fixture key. Ports 18940 to 18944.
//
//   node --test tools/test/efs-deploy-smoke.test.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { getAddress, keccak256, parseTransaction, recoverTransactionAddress, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { FIXTURE_KEY } from "../deploy-plan.mjs";
import { LIVE_FLAG, smokeSend } from "../efs-deploy.mjs";
import { procInfo, procMatches } from "../fixture-registry.mjs";

const TOOL = resolve(fileURLToPath(import.meta.url), "../../efs-deploy.mjs");
const OWNER = privateKeyToAccount(FIXTURE_KEY).address;
const env = { EFS_DEPLOY_KEY: FIXTURE_KEY };
// a key that is not one of the public ones, made here; nothing is ever signed with it (every case that uses it is
// refused before a transaction is built)
const OTHER_KEY = keccak256(toHex("efs-deploy-smoke.test: a key that signs nothing"));
const OTHER = privateKeyToAccount(OTHER_KEY).address;
const tmp = mkdtempSync(join(tmpdir(), "efs-deploy-smoke-test-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (n) => `0x${BigInt(n).toString(16)}`;
const GWEI = 10n ** 9n;
// a chain id no profile names: the fake node's, where a case does not say otherwise
const FAKE_ID = 3133712;
const servers = [];
let anvil = null;

after(async () => {
  for (const s of servers) await new Promise((r) => s.close(r));
  // only the anvil this file started, and only while that pid is still that process
  if (anvil && procMatches(anvil)) {
    process.kill(anvil.pid, "SIGTERM");
    for (let i = 0; i < 50 && procInfo(anvil.pid); i++) await sleep(100);
    if (procInfo(anvil.pid)) process.kill(anvil.pid, "SIGKILL");
  }
  rmSync(tmp, { recursive: true, force: true });
});

const refused = async (promise, code) => {
  const e = await promise.then(() => null, (x) => x);
  assert.ok(e, `expected ${code}, but the call succeeded`);
  assert.equal(e.code, code, e.message);
  return e;
};

/**
 * A node as far as the smoke send asks one: `s` is its state, and each field can be a value or, where noted, a
 * function of the state. A transaction it takes is mined in the block after the head, `receiptAfterMs` later; with
 * `growMs` the head then grows by a block every so many milliseconds; `pendingExtra` is how many more transactions
 * of the sender the node holds as pending.
 */
async function fakeNode(over = {}) {
  const s = {
    chainId: FAKE_ID, client: "anvil/v1.8.3 (a fake, for efs-deploy-smoke.test)", head: 10, baseFee: 7n * GWEI, tip: GWEI, balance: 10n ** 18n, nonce: 4, pendingExtra: 0,
    receiptAfterMs: 0, growMs: null, finalized: (x) => x.head, blockHash: (n) => keccak256(toHex(`block ${n}`)), blockNumber: (x) => x.head, receipt: (x, r) => r, send: () => null,
    raw: null, hash: null, sentAt: null, block: null, seen: [], ...over,
  };
  const answer = (c) => {
    s.seen.push(c.method);
    const p = c.params ?? [];
    const mined = () => s.sentAt !== null && Date.now() - s.sentAt >= s.receiptAfterMs;
    if (mined() && s.head < s.block) s.head = s.block;
    if (mined() && s.growMs !== null) s.head = Math.max(s.head, s.block + Math.floor((Date.now() - s.sentAt - s.receiptAfterMs) / s.growMs));
    switch (c.method) {
      case "eth_chainId": return { result: hex(s.chainId) };
      case "web3_clientVersion": return { result: s.client };
      case "eth_blockNumber": return { result: hex(s.blockNumber(s)) };
      case "eth_maxPriorityFeePerGas": return { result: hex(s.tip) };
      case "eth_getBalance": return { result: hex(s.balance) };
      case "eth_getTransactionCount": return { result: hex(s.nonce + (mined() ? 1 : 0) + (p[1] === "pending" ? s.pendingExtra : 0)) };
      case "eth_getBlockByNumber": {
        if (p[0] === "finalized") { const f = s.finalized(s); return typeof f === "number" ? { result: { number: hex(f), hash: s.blockHash(f) } } : f; }
        const n = p[0] === "latest" || p[0] === "pending" ? s.head : Number(p[0]);
        return { result: n > s.head ? null : { number: hex(n), hash: s.blockHash(n), gasLimit: hex(30_000_000), ...(s.baseFee === null ? {} : { baseFeePerGas: hex(s.baseFee) }) } };
      }
      case "eth_sendRawTransaction": {
        const refusal = s.send(s);
        if (refusal) return refusal;
        s.raw = p[0];
        s.hash = keccak256(p[0]);
        s.sentAt = Date.now();
        s.block = s.head + 1;
        return { result: s.hash };
      }
      case "eth_getTransactionReceipt":
        return { result: s.receipt(s, mined() && p[0] === s.hash ? { transactionHash: s.hash, blockNumber: hex(s.block), blockHash: s.blockHash(s.block), status: "0x1", gasUsed: "0x5208", effectiveGasPrice: hex(s.baseFee + (s.fixed ? 0n : s.tip)), type: "0x2", from: OWNER, to: OWNER } : null) };
      case "eth_getTransactionByHash": return { result: p[0] === s.hash ? { hash: s.hash, blockNumber: mined() ? hex(s.block) : null } : null };
      default: return { error: { code: -32601, message: `the fake node has no ${c.method}` } };
    }
  };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const j = JSON.parse(body);
      const one = (c) => ({ jsonrpc: "2.0", id: c.id, ...answer(c) });
      res.setHeader("content-type", "application/json");
      // one connection a request: the next fake node takes this port, and a kept connection would meet it half closed
      res.setHeader("connection", "close");
      res.end(JSON.stringify(Array.isArray(j) ? j.map(one) : one(j)));
    });
  });
  let url = null;
  for (let port = 18940; port <= 18944 && url === null; port++) {
    url = await new Promise((done) => {
      server.once("error", () => done(null));
      server.listen(port, "127.0.0.1", () => done(`http://127.0.0.1:${port}`));
    });
  }
  assert.ok(url, "no free port from 18940 to 18944");
  servers.push(server);
  return { s, url, close: () => new Promise((r) => { servers.splice(servers.indexOf(server), 1); server.close(r); }) };
}
const lost = (dir) => !existsSync(dir) || readdirSync(dir).length === 0;

test("what is printed before anything is sent, and the record: its fields and the two durations", async () => {
  // depth 0 (the rule of a rehearsal): the receipt comes after 150 ms
  let node = await fakeNode({ receiptAfterMs: 150 });
  const lines = [];
  try {
    const dir = join(tmp, "record");
    const r = await smokeSend({ rpc: node.url, chainId: FAKE_ID, env, out: dir, log: (l) => lines.push(l) });
    const fee = 8n * GWEI; // the node's base fee and tip
    assert.deepEqual([r.ok, r.command, r.sent, r.file], [true, "smoke-send", true, join(dir, `smoke-send-${FAKE_ID}.json`)]);
    // printed before the send: the chain, the sender and its balance, the gas, the fee a gas as the chain reports it,
    // the cost, and the sentence about real funds
    const text = lines.join("\n");
    assert.match(text, /^efs-deploy smoke-send: chain 3133712 at http:\/\/127\.0\.0\.1:\d+ \(anvil\/v1\.8\.3 \(a fake, for efs-deploy-smoke\.test\)\)$/m);
    assert.match(text, new RegExp(`^efs-deploy smoke-send: sender ${OWNER}, balance 1 \\(1000000000000000000 wei\\), nonce 4$`, "m"));
    assert.match(text, new RegExp(`^efs-deploy smoke-send: one transfer of 0 from the sender to itself: gas 21,000; fee a gas as the chain reports it: 8000000000 wei \\(8 gwei\\): .*; cost ${21000n * fee} wei \\(0\\.000168\\), at most ${21000n * 15n * GWEI} wei at the fee offered$`, "m"));
    assert.match(text, /^efs-deploy smoke-send: This spends real funds when the chain is a main network: the fee is paid from the sender's balance and does not come back\.$/m);
    const printed = lines.findIndex((l) => /spends real funds/.test(l));
    assert.ok(printed >= 0 && lines.slice(0, printed + 1).every((l) => !/transaction 0x/.test(l)));
    // after: the hash, the block, the gas used and the fee paid
    assert.match(text, new RegExp(`^efs-deploy smoke-send: transaction ${node.s.hash} in block 11 \\(${node.s.blockHash(11)}\\): gas used 21,000, fee paid ${21000n * fee} wei \\(0\\.000168\\) at 8000000000 wei a gas$`, "m"));
    // the transaction itself: from the sender to the sender, nothing in it
    const tx = parseTransaction(node.s.raw);
    assert.deepEqual([await recoverTransactionAddress({ serializedTransaction: node.s.raw }), getAddress(tx.to), tx.value ?? 0n, tx.gas, tx.nonce, tx.chainId, tx.data ?? "0x", tx.type], [OWNER, OWNER, 0n, 21000n, 4, FAKE_ID, "0x", "eip1559"]);
    assert.deepEqual([tx.maxFeePerGas, tx.maxPriorityFeePerGas], [15n * GWEI, GWEI]);
    // the record
    const rec = JSON.parse(readFileSync(r.file, "utf8"));
    assert.deepEqual(rec, r.record);
    assert.deepEqual(Object.keys(rec), ["schema", "chainId", "sender", "transactionHash", "blockNumber", "blockHash", "transactionType", "status", "gasUsed", "effectiveGasPriceWei", "feePaidWei", "finality", "finalizedBlockSeen", "headBlockSeen", "secondsFromSendToReceipt", "secondsFromReceiptToFinal"]);
    assert.deepEqual({ ...rec, finality: null, secondsFromSendToReceipt: null, secondsFromReceiptToFinal: null }, {
      schema: "efs-smoke-send/1", chainId: FAKE_ID, sender: OWNER, transactionHash: node.s.hash, blockNumber: 11, blockHash: node.s.blockHash(11), transactionType: "eip1559", status: "success",
      gasUsed: 21000, effectiveGasPriceWei: fee.toString(), feePaidWei: (21000n * fee).toString(), finality: null, finalizedBlockSeen: null, headBlockSeen: 11, secondsFromSendToReceipt: null, secondsFromReceiptToFinal: null,
    });
    // depth 0 reads no finalized block: the receipt is read again once at the head, and that head is what it saw
    assert.deepEqual(rec.finality, { rule: "depth", blocks: 0, source: "chains/local.json (a rehearsal is a local chain)" });
    assert.ok(rec.secondsFromSendToReceipt >= 0.15 && rec.secondsFromSendToReceipt < 5, String(rec.secondsFromSendToReceipt));
    assert.ok(rec.secondsFromReceiptToFinal >= 0 && rec.secondsFromReceiptToFinal < 5);
    // no key, and nothing that is not on the chain: no endpoint, no file path
    const file = readFileSync(r.file, "utf8");
    assert.ok(!file.includes(FIXTURE_KEY.slice(2)) && !file.includes("127.0.0.1") && !text.includes(FIXTURE_KEY.slice(2)));
    assert.deepEqual(readdirSync(dir), [`smoke-send-${FAKE_ID}.json`], "no journal, nothing else");
    // a second send writes over its own earlier record, and over nothing else
    const again = await smokeSend({ rpc: node.url, chainId: FAKE_ID, env, out: dir });
    assert.notEqual(again.record.transactionHash, rec.transactionHash);
    writeFileSync(join(dir, "other.json"), "{\"schema\":\"efs-deploy-journal/1\"}");
    const sends = node.s.seen.length;
    assert.match((await refused(smokeSend({ rpc: node.url, chainId: FAKE_ID, env, smokeOut: join(dir, "other.json") }), "BAD_OPTION")).message, /exists and is not the record of an earlier smoke send .* Nothing was fetched or sent\./);
    assert.equal(node.s.seen.length, sends, "nothing was fetched");
    rmSync(join(dir, "other.json"));
    assert.equal(node.s.seen.filter((m) => m === "eth_sendRawTransaction").length, 2);
  } finally { await node.close(); }

  // the final rule: the finalized block reaches the receipt's block 200 ms after the receipt
  let reached = null;
  node = await fakeNode({ finalized: (x) => { if (x.block === null || x.head < x.block) return x.head - 2; reached ??= Date.now(); return Date.now() - reached >= 200 ? x.block : x.block - 1; } });
  try {
    const r = await smokeSend({ rpc: node.url, chainId: FAKE_ID, env, smokeOut: join(tmp, "final", "record.json"), finality: "final" });
    assert.equal(r.file, join(tmp, "final", "record.json"));
    assert.deepEqual([r.record.finality.rule, r.record.finality.source, r.record.finalizedBlockSeen, r.record.headBlockSeen, r.record.blockNumber], ["final", "--finality (a rehearsal)", 11, null, 11]);
    assert.ok(r.record.secondsFromReceiptToFinal >= 0.2 && r.record.secondsFromReceiptToFinal < 5, String(r.record.secondsFromReceiptToFinal));
    // the wait reads the tag behind eth_blockNumber, with the block of the receipt's number and the receipt
    assert.ok(node.s.seen.filter((m) => m === "eth_getBlockByNumber").length >= 4);
  } finally { await node.close(); }

  // a depth of 2: done when the head is two blocks past the receipt's (the head grows a block every 150 ms)
  node = await fakeNode({ growMs: 150 });
  try {
    const r = await smokeSend({ rpc: node.url, chainId: FAKE_ID, env, out: join(tmp, "depth"), finality: "2" });
    assert.deepEqual([r.record.finality.rule, r.record.finality.blocks, r.record.finalizedBlockSeen, r.record.blockNumber], ["depth", 2, null, 11]);
    assert.ok(r.record.headBlockSeen >= 13, String(r.record.headBlockSeen));
    assert.ok(r.record.secondsFromReceiptToFinal >= 0.25 && r.record.secondsFromReceiptToFinal < 5, String(r.record.secondsFromReceiptToFinal));
  } finally { await node.close(); }
});

test("every named stop says whether a transaction was sent", async () => {
  const stop = async (over, options, code) => {
    const node = await fakeNode(over);
    const dir = join(tmp, `stop-${code}-${Math.random().toString(16).slice(2, 8)}`);
    try {
      const e = await refused(smokeSend({ rpc: node.url, chainId: FAKE_ID, env, out: dir, ...options }), code);
      assert.ok(lost(dir), `${code}: no record is written`);
      return { e, s: node.s };
    } finally { await node.close(); }
  };
  // FUNDS: the balance is below the gas times the fee offered; nothing is signed or sent
  let { e, s } = await stop({ balance: 21000n * 15n * GWEI - 1n }, {}, "FUNDS");
  assert.match(e.message, new RegExp(`^the sender ${OWNER} holds 314999999999999 wei, and one transfer of 21,000 gas at the fee offered \\(15000000000 wei a gas\\) needs 315000000000000 wei: short by 1 wei\\. Nothing was sent\\.$`));
  assert.deepEqual([e.details.sent, s.raw], [false, null]);
  // PENDING: a transaction of the sender is still in the node's pool; nothing is sent on top of it
  ({ e, s } = await stop({ pendingExtra: 1 }, {}, "PENDING"));
  assert.match(e.message, new RegExp(`^the sender ${OWNER} has 1 transaction\\(s\\) pending on this node \\(nonce 4 mined, 5 pending\\): .* Wait for them\\. Nothing was sent\\.$`));
  assert.deepEqual([e.exitCode, e.details.sent, s.raw], [3, false, null]);
  // REFUSED: the node does not take it
  ({ e, s } = await stop({ send: () => ({ error: { code: -32000, message: "transaction underpriced" } }) }, {}, "REFUSED"));
  assert.match(e.message, /^the node refused the transaction \(transaction underpriced\)\. Nothing was sent\.$/);
  assert.equal(e.details.sent, false);
  // NOT_MINED: taken, and no receipt within the timeout
  ({ e, s } = await stop({ receiptAfterMs: 60_000 }, { receiptTimeout: "1", pollMs: "50" }, "NOT_MINED"));
  assert.match(e.message, new RegExp(`^the transaction ${s.hash} was sent, and the node shows no receipt for it after 1 s\\. It may still be mined: it is from ${OWNER} at nonce 4, and until it is mined or replaced that nonce is taken\\. No record was written\\.`));
  assert.equal(e.details.sent, true);
  // NOT_FINAL: mined, and the finalized block does not reach its block within the bound
  ({ e, s } = await stop({ finalized: () => 3 }, { finality: "final", finalityWait: "0.3" }, "NOT_FINAL"));
  assert.match(e.message, new RegExp(`^the transaction ${s.hash} was sent and is mined in block 11, but that block was not final after 0\\.\\d s \\(the bound: 0\\.3 s \\(--finality-wait\\)\\): the node's finalized block must be at or past block 11, and its finalized block is 3\\. Nothing more was sent, and nothing needs sending again\\. No record was written\\.`));
  assert.deepEqual([e.details.sent, e.details.hash, e.details.blockNumber], [true, s.hash, 11]);
  // NO_FINALITY_TAG: the node errors on the tag
  ({ e, s } = await stop({ finalized: () => ({ error: { code: -32602, message: "unknown block tag" } }) }, { finality: "final" }, "NO_FINALITY_TAG"));
  assert.match(e.message, new RegExp(`^the transaction ${s.hash} was sent and is mined in block 11, but the node does not answer eth_getBlockByNumber\\("finalized"\\) \\(asked 6 times, the node answered it with an error \\(unknown block tag\\)\\)\\. .* Nothing more was sent, and nothing needs sending again\\. No record was written\\.`));
  assert.equal(e.details.sent, true);
  // DROPPED_BY_REORG: after the first receipt, the block of that number has another hash and the receipt is gone
  let shown = 0;
  ({ e, s } = await stop({ finalized: () => 3, receipt: (x, r) => (r && shown++ === 0 ? r : null), blockHash: (n) => keccak256(toHex(`block ${n}${n === 11 && shown > 0 ? " again" : ""}`)) }, { finality: "final", finalityWait: "5" }, "DROPPED_BY_REORG"));
  assert.match(e.message, new RegExp(`^the transaction ${s.hash} was sent and was mined in block 11 \\(${keccak256(toHex("block 11"))}\\), and that block is no longer part of the chain: block 11 now has the hash ${keccak256(toHex("block 11 again"))}, and the node shows no receipt for the transaction\\. It was dropped by a reorganisation, and may be mined again by itself: it is still signed and valid at nonce 4\\. Nothing more was sent\\. No record was written\\.`));
  assert.equal(e.details.sent, true);
  // NODE_BEHIND: after the receipt in block 11 the node answers a head of 9; its answers are not used
  let after = false;
  ({ e, s } = await stop({ finalized: () => 3, receipt: (x, r) => { if (r) after = true; return r; }, blockNumber: (x) => (after ? 9 : x.head) }, { finality: "final" }, "NODE_BEHIND"));
  assert.match(e.message, new RegExp(`its head is block 9, and this run holds a receipt from block 11\\..*The transaction ${s.hash} had been sent, and nothing was sent after it\\.`));
  assert.deepEqual([e.details.sent, e.details.hash, s.seen.filter((m) => m === "eth_sendRawTransaction").length], [true, s.hash, 1]);
  // a dry run prints and sends nothing
  const node = await fakeNode();
  try {
    const lines = [];
    const r = await smokeSend({ rpc: node.url, chainId: FAKE_ID, env, out: join(tmp, "dry"), dryRun: true, log: (l) => lines.push(l) });
    assert.deepEqual([r.ok, r.sent, r.dryRun, r.costWei, r.gas, node.s.raw], [true, false, true, (21000n * 8n * GWEI).toString(), 21000, null]);
    assert.ok(lines.some((l) => /dry run: nothing was sent/.test(l)));
    assert.ok(lost(join(tmp, "dry")));
  } finally { await node.close(); }
});

test("a node that is a network: the figures first, then the confirmation flag is required; a public key, another chain id and an undecided rule are refused", async () => {
  // Humanode Testnet 5's id and fee model (a fixed base fee, no tip), from a node that does not call itself anvil
  const base = 715_000n * GWEI;
  const node = await fakeNode({ chainId: 14853, client: "humanode-peer/1.0 (a fake)", baseFee: base, fixed: true, balance: 10n ** 20n });
  try {
    const net = { rpc: node.url, chain: "humanode-testnet5", out: join(tmp, "net") };
    // the public fixture key: refused once the node has said it is not anvil or Hardhat (two reads), unsent
    const k = await refused(smokeSend({ ...net, env, live: true }), "PUBLIC_KEY");
    assert.match(k.message, /is one of the 20 public anvil\/hardhat accounts/);
    assert.equal(node.s.raw, null);
    // without the flag: everything is read and printed, with the cost at the node's own fee, and nothing is sent
    const lines = [];
    const e = await refused(smokeSend({ ...net, env: { EFS_DEPLOY_KEY: OTHER_KEY }, log: (l) => lines.push(l) }), "LIVE_NETWORK");
    assert.match(e.message, new RegExp(`is a loopback address, but its node answers web3_clientVersion with "humanode-peer/1\\.0 \\(a fake\\)", not as anvil or Hardhat, so it is treated as a network .*: this would send one transaction to chain 14853 and spend up to ${21000n * base} wei of the sender's funds\\. Nothing was sent\\. To send it, run the same command with --${LIVE_FLAG}\\.$`));
    assert.equal(e.exitCode, 2);
    const text = lines.join("\n");
    assert.match(text, /^efs-deploy smoke-send: chain 14853 \(Humanode Testnet 5, chains\/humanode-testnet5\.json\) at /m);
    assert.match(text, new RegExp(`^efs-deploy smoke-send: sender ${OTHER}, balance 100 \\(100000000000000000000 wei\\), nonce 4$`, "m"));
    assert.match(text, new RegExp(`gas 21,000; fee a gas as the chain reports it: ${base} wei \\(715,000 gwei\\): fixed base fee .*; cost ${21000n * base} wei \\(15\\.015\\), at most ${21000n * base} wei at the fee offered$`, "m"));
    assert.match(text, /This spends real funds when the chain is a main network/);
    assert.match(text, /the transfer is done by the rule final \(the node's finalized block is at or past the receipt's block\), from chains\/humanode-testnet5\.json; one wait lasts at most 600 s/);
    assert.equal(node.s.raw, null);
    assert.ok(!text.includes(OTHER_KEY.slice(2)) && !e.message.includes(OTHER_KEY.slice(2)));
    // with the flag and too little: FUNDS, still unsent (nothing is signed with this key anywhere in this file)
    node.s.balance = 21000n * base - 1n;
    const f = await refused(smokeSend({ ...net, env: { EFS_DEPLOY_KEY: OTHER_KEY }, live: true }), "FUNDS");
    assert.match(f.message, /short by 1 wei\. Nothing was sent\.$/);
    assert.equal(node.s.raw, null);
    // the profile's chain id is the node's, or nothing goes on
    node.s.chainId = 5234;
    const c = await refused(smokeSend({ ...net, env: { EFS_DEPLOY_KEY: OTHER_KEY }, live: true }), "CHAIN_ID");
    assert.match(c.message, /--chain-id is 14853, but .* answers chain 5234\. Nothing was sent\./);
    node.s.chainId = 14853;
    // a flag may not contradict the profile here either
    assert.match((await refused(smokeSend({ ...net, env: { EFS_DEPLOY_KEY: OTHER_KEY }, live: true, priorityFee: "1" }), "BAD_OPTION")).message, /--priority-fee 1 contradicts chains\/humanode-testnet5\.json/);
    // a host that is not loopback (this test carries its requests to the fake node; nothing leaves the machine): the
    // same figures are read and printed, then the same refusal without the flag
    const carried = globalThis.fetch;
    globalThis.fetch = (url, init) => carried(node.url, init);
    try {
      node.s.balance = 10n ** 20n;
      const far = [];
      const x = await refused(smokeSend({ rpc: "https://rpc.example.org/v2/SECRET", chain: "humanode-testnet5", out: join(tmp, "net"), env: { EFS_DEPLOY_KEY: OTHER_KEY }, log: (l) => far.push(l) }), "LIVE_NETWORK");
      assert.match(x.message, new RegExp(`^https://rpc\\.example\\.org \\(path and query withheld\\) is not a loopback address: this would send one transaction to chain 14853 and spend up to ${21000n * base} wei of the sender's funds\\. Nothing was sent\\. To send it, run the same command with --${LIVE_FLAG}\\.$`));
      assert.ok(far.some((l) => /This spends real funds/.test(l)) && far.some((l) => new RegExp(`cost ${21000n * base} wei`).test(l)));
      assert.ok(!far.join("\n").includes("SECRET") && !x.message.includes("SECRET"));
      assert.equal(node.s.raw, null);
    } finally { globalThis.fetch = carried; }
    assert.ok(lost(join(tmp, "net")));
  } finally { await node.close(); }
  // off loopback nothing is fetched before the refusals; an undecided rule takes no send, and no chain is built in
  const real = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => { fetched++; throw Object.assign(new Error("the test forbids any request"), { cause: { code: "ECONNREFUSED" } }); };
  try {
    const live = { rpc: "https://rpc.example.org/v2/SECRET", live: true };
    await refused(smokeSend({ ...live, chain: "humanode-testnet5", env }), "PUBLIC_KEY");
    const u = await refused(smokeSend({ ...live, chain: "sepolia", priorityFee: "1000000000", env: { EFS_DEPLOY_KEY: OTHER_KEY } }), "FINALITY_UNDECIDED");
    assert.match(u.message, /chains\/sepolia\.json states no rule yet for when a mined step is done/);
    // that refusal needs no key, so it is decided before any key is read: with no key at all, and with a key file
    // that does not exist, the answer is the same and never BAD_KEY
    await refused(smokeSend({ ...live, chain: "sepolia", priorityFee: "1000000000", env: {} }), "FINALITY_UNDECIDED");
    await refused(smokeSend({ ...live, chain: "sepolia", priorityFee: "1000000000", env: {}, keyFile: join(tmpdir(), "efs-smoke-test-no-such-key-file") }), "FINALITY_UNDECIDED");
    assert.match((await refused(smokeSend({ ...live, env: { EFS_DEPLOY_KEY: OTHER_KEY } }), "USAGE")).message, /--chain NAME or --chain-id N is required/);
    assert.match((await refused(smokeSend({ ...live, chainId: 1, env: { EFS_DEPLOY_KEY: OTHER_KEY } }), "BAD_OPTION")).message, /no profile names chain 1 /);
    assert.match((await refused(smokeSend({ live: true, chain: "humanode-testnet5", env: { EFS_DEPLOY_KEY: OTHER_KEY } }), "USAGE")).message, /--rpc \(or the EFS_DEPLOY_RPC variable\) is required/);
    assert.match((await refused(smokeSend({ ...live, chain: "humanode-testnet5", env: {} }), "BAD_KEY")).message, /no signing key/);
    assert.equal(fetched, 0);
  } finally { globalThis.fetch = real; }
});

test("on a local anvil: the transfer is mined, the record is written, the nonce went up by one and the balance fell by exactly the fee; no journal is touched", { timeout: 120_000 }, async () => {
  const CHAIN_ID = 3133713;
  let url = null;
  const rpc = async (method, params = []) => {
    const j = await (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
    if (j.error) throw new Error(`${method}: ${j.error.message}`);
    return j.result;
  };
  for (const port of [18940, 18941, 18942, 18943, 18944]) {
    const fd = openSync(join(tmp, `anvil-${port}.log`), "w");
    // perl execs anvil, so the pid is anvil's own and it ends after 300 s whatever happens to this test
    const child = spawn("perl", ["-e", "alarm 300; exec @ARGV", "anvil", "--host", "127.0.0.1", "--port", String(port), "--chain-id", String(CHAIN_ID)], { detached: true, stdio: ["ignore", fd, fd] });
    closeSync(fd);
    child.unref();
    url = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 200 && child.exitCode === null; i++) {
      await sleep(50);
      const p = procInfo(child.pid);
      if (!p || !/^(\S*\/)?anvil\s/.test(p.command)) continue;
      try { if (Number(await rpc("eth_chainId")) === CHAIN_ID) { anvil = p; break; } } catch { /* not listening yet */ }
    }
    if (anvil) break;
    try { process.kill(child.pid, "SIGKILL"); } catch { /* it never started: the port was taken */ }
  }
  assert.ok(anvil, "anvil did not start on any port from 18940 to 18944");
  const state = async () => ({ nonce: Number(await rpc("eth_getTransactionCount", [OWNER, "latest"])), balance: BigInt(await rpc("eth_getBalance", [OWNER, "latest"])) });

  // a directory that holds a deployment's journal: the smoke send writes beside it and leaves it as it is
  const dir = join(tmp, "anvil");
  mkdirSync(dir, { recursive: true });
  const journal = JSON.stringify({ schema: "efs-deploy-journal/1", note: "not the smoke send's to touch" });
  writeFileSync(join(dir, "journal.json"), journal);
  const before = await state();
  const r = await smokeSend({ rpc: url, chainId: CHAIN_ID, env, out: dir });
  const now = await state();
  const rec = JSON.parse(readFileSync(join(dir, `smoke-send-${CHAIN_ID}.json`), "utf8"));
  assert.deepEqual([r.ok, r.sent, r.file], [true, true, join(dir, `smoke-send-${CHAIN_ID}.json`)]);
  assert.equal(now.nonce, before.nonce + 1, "the sender's nonce went up by one");
  assert.equal(before.balance - now.balance, BigInt(rec.feePaidWei), "the balance fell by exactly the fee");
  // the record is the receipt's
  const receipt = await rpc("eth_getTransactionReceipt", [rec.transactionHash]);
  const sentTx = await rpc("eth_getTransactionByHash", [rec.transactionHash]);
  assert.deepEqual([rec.chainId, rec.sender, rec.blockNumber, rec.blockHash, rec.status, rec.gasUsed, rec.effectiveGasPriceWei, rec.transactionType],
    [CHAIN_ID, OWNER, Number(receipt.blockNumber), receipt.blockHash, "success", 21000, BigInt(receipt.effectiveGasPrice).toString(), "eip1559"]);
  assert.equal(rec.feePaidWei, (21000n * BigInt(receipt.effectiveGasPrice)).toString());
  assert.deepEqual([sentTx.from.toLowerCase(), sentTx.to.toLowerCase(), BigInt(sentTx.value), sentTx.input, Number(sentTx.gas)], [OWNER.toLowerCase(), OWNER.toLowerCase(), 0n, "0x", 21000]);
  assert.deepEqual(rec.finality, { rule: "depth", blocks: 0, source: "chains/local.json (a rehearsal is a local chain)" });
  assert.ok(rec.secondsFromSendToReceipt >= 0 && rec.secondsFromReceiptToFinal >= 0);
  // no journal of its own, and the one that was there is byte for byte the same
  assert.deepEqual(readdirSync(dir).sort(), ["journal.json", `smoke-send-${CHAIN_ID}.json`]);
  assert.equal(readFileSync(join(dir, "journal.json"), "utf8"), journal);

  // the command line: the same send, one JSON object on stdout, and no key in anything it prints
  const cli = spawnSync(process.execPath, [TOOL, "smoke-send", "--rpc", url, "--chain-id", String(CHAIN_ID), "--smoke-out", join(tmp, "cli", "record.json"), "--json"], { encoding: "utf8", env: { ...process.env, EFS_DEPLOY_KEY: FIXTURE_KEY } });
  assert.equal(cli.status, 0, cli.stderr);
  const out = JSON.parse(cli.stdout);
  assert.deepEqual([out.ok, out.command, out.sent, out.record.transactionHash.length, (await state()).nonce], [true, "smoke-send", true, 66, before.nonce + 2]);
  assert.match(cli.stderr, /efs-deploy smoke-send: This spends real funds when the chain is a main network/);
  assert.ok(!cli.stdout.includes(FIXTURE_KEY.slice(2)) && !cli.stderr.includes(FIXTURE_KEY.slice(2)));
  assert.deepEqual(JSON.parse(readFileSync(join(tmp, "cli", "record.json"), "utf8")), out.record);
  // a key on the command line is refused as for a deployment, and the help names the command
  const bad = spawnSync(process.execPath, [TOOL, "smoke-send", "--rpc", url, "--chain-id", String(CHAIN_ID), "--key", FIXTURE_KEY], { encoding: "utf8" });
  assert.equal(bad.status, 2);
  assert.ok(!bad.stderr.includes(FIXTURE_KEY.slice(2)));
  const help = spawnSync(process.execPath, [TOOL, "--help"], { encoding: "utf8" });
  assert.match(help.stderr, /node tools\/efs-deploy\.mjs smoke-send --key-file .* --rpc URL --chain NAME/);
});
