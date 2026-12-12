// SPDX-License-Identifier: MIT
// Fake 5234 on loopback. Never relay a signature: "11" repeated is the existing fake network test's dummy.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { keccak256, parseTransaction } from "viem";
import { FACTORY_RUNTIME } from "../../../tools/deploy-plan.mjs";
import { ARTIFACTS, MANIFEST, NETWORKS, SENT_JOURNAL, deploy, parseCli, planOf } from "../deploy.mjs";
import { SAFE_FACTORY } from "../tools/build-artifacts.mjs";
import { block, blockHash, fakeNode, hex } from "./fake-node.mjs";

const artifacts = JSON.parse(readFileSync(ARTIFACTS, "utf8"));
const gate = artifacts.contracts.BiomapperGate.byChain[5234];
const plan = planOf(artifacts, gate.biomapperLog, { safe: true });
const factory = SAFE_FACTORY.toLowerCase();
const proxy = readFileSync(new URL("./fixtures/biomapperlog-5234.runtime.hex", import.meta.url), "utf8").trim();
const env = { EFS_DEPLOY_KEY: `0x${"11".repeat(32)}` };
const fee = "715000000000000";
const timing = { pollMs: 1, guardPauseMs: 1 };

async function fixture(t) {
  const out = mkdtempSync(join(tmpdir(), "efs-poll-guard-"));
  const journal = join(out, SENT_JOURNAL);
  const state = {
    head: 16, sent: [], calls: [], receipts: {}, txs: {},
    code: { [factory]: FACTORY_RUNTIME(), [gate.biomapperLog.toLowerCase()]: proxy },
    entries: () => JSON.parse(readFileSync(journal, "utf8")).sent, journal,
  };
  const { server, url } = await fakeNode((method, params, batch) => {
    state.calls.push(method);
    const tag = params[0];
    const handlers = {
      web3_clientVersion: () => "humanode/v135",
      eth_chainId: () => hex(5234),
      eth_blockNumber: () => hex(state.head),
      eth_getBlockByNumber: () => ({ ...block(tag, state.head, state.final), gasLimit: "0x3938700", baseFeePerGas: hex(BigInt(fee)) }),
      eth_getCode: () => state.code[tag.toLowerCase()] ?? "0x",
      eth_getBalance: () => hex(10n ** 24n),
      eth_estimateGas: () => hex(200_000),
      eth_getTransactionCount: () => hex(state.sent.length),
      eth_sendRawTransaction: () => {
        const hash = keccak256(tag);
        const { data } = parseTransaction(tag);
        const s = plan.find((x) => x.data === data);
        state.sent.push(s.id);
        ++state.head;
        state.code[s.address.toLowerCase()] = s.contract === "BiomapperGate" ? gate.runtime : artifacts.contracts.GatedPoll.runtime;
        state.receipts[hash] = { transactionHash: hash, blockNumber: hex(state.head), blockHash: blockHash(state.head), status: "0x1", gasUsed: hex(200_000), to: SAFE_FACTORY, effectiveGasPrice: hex(BigInt(fee)) };
        state.txs[hash] = { hash, to: SAFE_FACTORY, input: data };
        return hash;
      },
      eth_getTransactionReceipt: () => state.receipts[tag] ?? null,
      eth_getTransactionByHash: () => state.txs[tag] ?? null,
    };
    return { [method]: () => state.intercept ? state.intercept(method, params, batch, handlers[method]) : handlers[method]() };
  });
  t.after(() => { server.close(); rmSync(out, { recursive: true, force: true }); });
  state.run = (options = {}, keys = env) => deploy({
    rpc: url, chainId: "5234", live: true, realMoney: true, fixedBaseFee: fee,
    out, finalityWait: "0", receiptTimeout: "1", ...options,
  }, { timing, log: () => {}, env: keys });
  state.stop = async (code, ...args) => {
    let err;
    try { await state.run(...args); } catch (e) { err = e; }
    assert.equal(err?.code, code, err?.message ?? "run succeeded");
    assert.ok(!existsSync(join(out, MANIFEST)));
    return err;
  };
  return state;
}

test("a damaged journal is not an empty journal: refuse before the key or any send and preserve the bytes", async (t) => {
  const n = await fixture(t);
  for (const bad of ["", '{"sent":[', "{}", '{"schema":"efs-poll-sent/1","sent":{}}', '{"schema":"efs-poll-sent/1","sent":[{"state":"mined"}]}']) {
    writeFileSync(n.journal, bad);
    await n.stop("BAD_JOURNAL", {}, {});
    await n.stop("BAD_JOURNAL");
    assert.equal(readFileSync(n.journal, "utf8"), bad);
    assert.deepEqual(n.sent, []);
  }
});

test("a mined step stays mined until final, including on resume, before the next send", async (t) => {
  const n = await fixture(t);
  n.final = 16;
  const e = await n.stop("NOT_FINAL");
  assert.match(e.message, /mined, not done/);
  assert.deepEqual(n.entries().map((x) => [x.state, x.blockHash]), [["mined", blockHash(17)]]);
  await n.stop("NOT_FINAL", {}, {});
  assert.deepEqual(n.sent, ["P3"]);
  n.final = 17;
  await n.stop("NOT_FINAL");
  assert.deepEqual(n.entries().map((x) => x.state), ["done", "mined"]);
  assert.deepEqual(n.sent, ["P3", "P1"]);
});

test("a resumed depth wait records the required head, not just the mining block", async (t) => {
  const n = await fixture(t);
  const profile = NETWORKS[5234];
  const original = profile.finality;
  t.after(() => { profile.finality = original; });
  profile.finality = { rule: "depth", blocks: 2 };
  await n.stop("NOT_FINAL");
  n.head = 19;
  await n.stop("NOT_FINAL");
  assert.deepEqual(n.entries()[0].final, { rule: "depth", blocks: 2, block: 19, seen: 19 });
});

test("a retry uses only the newest entry of a signed hash, retaining earlier evidence unchanged", async (t) => {
  const n = await fixture(t);
  n.final = 16;
  await n.stop("NOT_FINAL");
  const [entry] = n.entries();
  const old = { ...entry, blockHash: blockHash(99) };
  writeFileSync(n.journal, JSON.stringify({ schema: "efs-poll-sent/1", sent: [old, entry] }));
  n.final = 17;
  await n.stop("NOT_FINAL");
  assert.deepEqual(n.entries()[0], old);
  assert.deepEqual(n.entries().map((x) => x.state), ["mined", "done", "mined"]);
  n.final = 18;
  await n.stop("VERIFY_FAILED"); // receipt reconciliation reaches the on-chain checks
  assert.deepEqual(n.entries()[0], old);
  assert.deepEqual(n.sent, ["P3", "P1"]);
});

test("a rollback after mining: an empty code answer below the new receipt cannot decide a send", async (t) => {
  const n = await fixture(t);
  n.intercept = (m, [a], batch, next) => {
    if (m === "eth_blockNumber" && n.sent.length) return "0x10";
    if (m === "eth_getCode" && n.sent.length) return "0x";
    return next();
  };
  const e = await n.stop("NODE_BEHIND");
  assert.equal(e.details.mark, 17);
  assert.equal(e.details.sentForStep, true);
  assert.match(e.message, /P3.*had been sent/);
  assert.deepEqual(n.sent, ["P3"]);
});

test("resume uses the journal mark even for dry-run and verify-only: never redeploy on a behind node", async (t) => {
  const n = await fixture(t);
  await n.stop("VERIFY_FAILED"); // the fake deliberately cannot execute eth_call
  assert.deepEqual(n.entries().map((x) => x.state), ["done", "done"]);
  n.head = 17;
  delete n.code[plan[1].address.toLowerCase()];
  for (const options of [{}, { dryRun: true }, { verifyOnly: true }]) {
    const e = await n.stop("NODE_BEHIND", options);
    assert.equal(e.details.mark, 18);
  }
  assert.deepEqual(n.sent, ["P3", "P1"]);
});

test("an empty answer contradicting a completed journal entry never triggers another deployment", async (t) => {
  const n = await fixture(t);
  await n.stop("VERIFY_FAILED");
  delete n.code[plan[0].address.toLowerCase()];
  await n.stop("WRONG_CODE");
  assert.deepEqual(n.sent, ["P3", "P1"]);
});

test("a journal changed before signing cannot be overwritten", async (t) => {
  const n = await fixture(t);
  n.intercept = (m, params, batch, next) => {
    if (m === "eth_getBalance") writeFileSync(n.journal, '{"sent":[');
    return next();
  };
  await n.stop("BAD_JOURNAL");
  assert.deepEqual(n.sent, []);
  assert.equal(readFileSync(n.journal, "utf8"), '{"sent":[');
});

test("recover a pending or legacy transaction mined while stopped before sending the counter", async (t) => {
  const n = await fixture(t);
  n.intercept = (m, params, batch, next) => m === "eth_getTransactionReceipt" ? null : next();
  await n.stop("NOT_MINED");
  const [entry] = n.entries();
  assert.equal(entry.state, "pending");
  // Even with code, an advanced nonce, and the transaction visible in a block, the receipt still lags.
  n.txs[entry.hash].blockNumber = hex(17);
  const lag = await n.stop("RECEIPTS_UNREAD");
  assert.match(lag.message, /block 17/);
  assert.ok(lag.message.includes(entry.hash));
  assert.deepEqual(n.sent, ["P3"]);
  assert.equal(n.entries()[0].state, "pending");
  // Unknown at this node is not evidence of a drop. This legacy journal does not pin a sender.
  delete n.txs[entry.hash];
  const unknown = await n.stop("RECEIPTS_UNREAD", {}, {});
  assert.match(unknown.message, /reconcile/i);
  assert.deepEqual(n.sent, ["P3"]);
  assert.deepEqual(n.entries(), [entry]);
  n.intercept = null;
  n.final = 16;
  for (const state of ["pending", undefined]) {
    writeFileSync(n.journal, JSON.stringify({ schema: "efs-poll-sent/1", sent: [{ ...entry, state }] }));
    await n.stop("NOT_FINAL", {}, {});
    assert.equal(n.entries()[0].state, "mined");
    assert.deepEqual(n.sent, ["P3"]);
  }
});

test("a local receipt left mined is reconciled before considering another deployment", async (t) => {
  const n = await fixture(t);
  n.final = 16;
  await n.stop("NOT_FINAL");
  const [entry] = n.entries();
  writeFileSync(n.journal, JSON.stringify({ schema: "efs-poll-sent/1", sent: [{ ...entry, rehearsal: true }] }));
  n.intercept = (m, params, batch, next) => m === "web3_clientVersion" ? "anvil/v1.8.3" : next();
  delete n.code[plan[0].address.toLowerCase()];
  await n.stop("WRONG_CODE", {}, {});
  assert.equal(n.entries()[0].state, "done");
  assert.deepEqual(n.entries()[0].final, { rule: "depth", blocks: 0, block: 17, seen: 17 });
  assert.deepEqual(n.sent, ["P3"]);
});

test("a paid revert followed by a missing factory reports the submitted hash and receipt state", async (t) => {
  const n = await fixture(t);
  n.intercept = (m, [a], batch, next) => {
    if (m === "eth_getTransactionReceipt") return { ...next(), status: "0x0" };
    if (m === "eth_getCode" && a.toLowerCase() === factory && n.sent.length) return "0x";
    return next();
  };
  const e = await n.stop("TARGET_CODE");
  const [entry] = n.entries();
  assert.equal(entry.status, "reverted");
  assert.equal(entry.state, "mined");
  assert.doesNotMatch(e.message, /nothing was sent/i);
  assert.ok(e.message.includes(entry.hash));
  assert.match(e.message, /reverted/i);
  assert.deepEqual(n.sent, ["P3"]);
});

test("the manifest cannot use a different confirmation than the journal, even if a later reread matches", async (t) => {
  const n = await fixture(t);
  n.intercept = (m, params, batch, next) =>
    m === "eth_getTransactionReceipt" && batch.some((r) => r.method === "eth_getTransactionByHash")
      ? { ...next(), blockNumber: "0x10", blockHash: blockHash(16) } : next();
  await n.stop("DROPPED_BY_REORG");
  assert.deepEqual(n.sent, ["P3", "P1"]);
});

test("a reorg found on resume stops before another send and preserves the earlier receipt", async (t) => {
  const n = await fixture(t);
  n.final = 16;
  await n.stop("NOT_FINAL");
  const [entry] = n.entries();
  n.receipts[entry.hash].blockHash = blockHash(99);
  await n.stop("DROPPED_BY_REORG");
  assert.deepEqual(n.sent, ["P3"]);
  assert.equal(n.entries()[0].reorganised[0].blockHash, blockHash(17));
});

test("a silent gap at confirmation cannot remove a known successful transaction from the manifest", async (t) => {
  const n = await fixture(t);
  n.intercept = (m, params, batch, next) =>
    m === "eth_getTransactionReceipt" && batch.some((r) => r.method === "eth_getTransactionByHash") ? null : next();
  await n.stop("RECEIPTS_UNREAD");
  assert.deepEqual(n.sent, ["P3", "P1"]);
  assert.deepEqual(n.entries().map((x) => x.status), ["success", "success"]);
});

test("no finalized tag is not final, even with a receipt", async (t) => {
  const n = await fixture(t);
  n.intercept = (m, [tag], batch, next) => m === "eth_getBlockByNumber" && tag === "finalized" ? null : next();
  await n.stop("NO_FINALITY_TAG", { finalityWait: "2" });
  assert.deepEqual(n.sent, ["P3"]);
  assert.equal(n.entries()[0].state, "mined");
});

test("a changed receipt hash at the same height puts a step back to pending", async (t) => {
  const n = await fixture(t);
  n.intercept = (m, params, batch, next) =>
    m === "eth_getTransactionReceipt" && batch.length > 1 ? { ...next(), blockHash: blockHash(99) } : next();
  const e = await n.stop("DROPPED_BY_REORG");
  assert.doesNotMatch(e.message, /as mined, not done/);
  assert.match(e.message, /pending again/);
  const [entry] = n.entries();
  assert.equal(entry.state, "pending");
  assert.equal(entry.reorganised[0].blockHash, blockHash(17));
  assert.deepEqual(n.sent, ["P3"]);
});

test("manifest requires every receipt again; a missing first receipt cannot erase two sends", async (t) => {
  const n = await fixture(t);
  n.intercept = (m, [h], batch, next) =>
    m === "eth_getTransactionReceipt" && n.sent.length === 2 && h === Object.keys(n.receipts)[0] &&
      batch.some((x) => x.method === "eth_getBlockByNumber") ? null : next();
  const e = await n.stop("RECEIPTS_UNREAD");
  assert.deepEqual(n.sent, ["P3", "P1"]);
  assert.doesNotMatch(e.message, /nothing was sent/i);
  assert.match(e.message, /nothing further was sent/i);
});

test("an empty witness during pinned verification cannot pass or deny earlier sends", async (t) => {
  const n = await fixture(t);
  n.intercept = (m, [a, tag], batch, next) => m === "eth_getCode" && a.toLowerCase() === factory && tag === "0x12" ? "0x" : next();
  const e = await n.stop("NODE_LACKS_BLOCK");
  assert.deepEqual(n.sent, ["P3", "P1"]);
  assert.doesNotMatch(e.message, /nothing was sent/i);
});

test("undecided refuses before a key or a nonexistent key file, even on loopback", async (t) => {
  const n = await fixture(t);
  assert.equal(parseCli(["--finality-wait", "7"]).finalityWait, "7");
  const profile = NETWORKS[5234];
  const original = profile.finality;
  t.after(() => { profile.finality = original; });
  profile.finality = { rule: "undecided" };
  for (const options of [{}, { keyFile: n.journal + ".does-not-exist" }, { verifyOnly: true }]) await n.stop("FINALITY_UNDECIDED", options, {});
  assert.ok(n.calls.every((m) => ["eth_chainId", "web3_clientVersion"].includes(m)));
});

test("stated fee and committed block gas limit are checked before a key", async (t) => {
  const n = await fixture(t);
  await n.stop("FEE_MOVED", { fixedBaseFee: "1" }, {});
  n.intercept = (m, params, batch, next) => m === "eth_getBlockByNumber" ? { ...next(), gasLimit: "0x10" } : next();
  await n.stop("GAS_CAP", {}, {});
  assert.deepEqual(n.sent, []);
});

test("the last factory check before signing rejects a replaced target", async (t) => {
  const n = await fixture(t);
  n.intercept = (m, [a], batch, next) =>
    m === "eth_getCode" && a.toLowerCase() === factory && n.calls.includes("eth_getBalance") ? "0x1234" : next();
  await n.stop("TARGET_CODE");
  assert.deepEqual(n.sent, []);
});

test("an error in the last code read is not absence", async (t) => {
  const n = await fixture(t);
  n.intercept = (m, [a], batch, next) => {
    if (m === "eth_getCode" && a.toLowerCase() !== factory && n.calls.includes("eth_getBalance")) throw new Error("cannot read code");
    return next();
  };
  await assert.rejects(n.run(), /cannot read code/);
  assert.deepEqual(n.sent, []);
});
