// SPDX-License-Identifier: MIT
// A deployment step is done only when its block is final (tools/efs-deploy.mjs; docs/design/node-guard.md). One local
// anvil that this file starts on 127.0.0.1 under a watchdog and stops by its own pid, behind a fetch that can answer
// a request itself: the "node" of each case is that anvil with one thing changed (where its finalized block is,
// whether it answers the tag, what code it shows), or the anvil really taken back to an earlier state, which is a
// reorganisation as a tool sees one.
//
//   - the rule comes from the chain's profile: a rehearsal runs by chains/local.json's (depth 0); Sepolia's is
//     undecided, and a run there that would send is refused while a dry run is not;
//   - depth 0: nothing waits and nothing more is read (as before);
//   - final: a step waits while the finalized block is behind its receipt's block and is done when it catches up;
//     never within the bound: NOT_FINAL, and no later step is sent; a node that errors on the tag: NO_FINALITY_TAG;
//   - a transaction whose block is dropped: DROPPED_BY_REORG, and after --resume the step is sent again only if the
//     chain does not show it (dropped for good: sent again; mined again in another block: not sent);
//   - a depth above 0 waits that many blocks;
//   - a transaction that calls a contract is not sent when its target does not hold the planned code (TARGET_CODE);
//   - a whole deployment by the final rule: every receipt read again before the manifest, the verify block final.
//
// The signing key is the public fixture key. Ports 18945 to 18949.
//
//   node --test tools/test/efs-deploy-final.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { keccak256, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loadChain } from "../chains.mjs";
import { DEFAULTS, FACTORIES, FACTORY_RUNTIME, FIXTURE_KEY, IMPLEMENTATION_SLOT, buildPlan } from "../deploy-plan.mjs";
import { deploy, plannedTargets, readAgain, ruleWords, targetFault } from "../efs-deploy.mjs";
import { procInfo, procMatches } from "../fixture-registry.mjs";

const CHAIN_ID = 3133711;
const OWNER = privateKeyToAccount(FIXTURE_KEY).address;
const SALT = DEFAULTS.realmSalt;
const tmp = mkdtempSync(join(tmpdir(), "efs-deploy-final-test-"));
const env = { EFS_DEPLOY_KEY: FIXTURE_KEY };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let anvil = null; // {pid, startTime, command}
let url = null;
let base = null; // snapshot id of the chain with the factory and nothing else
let planError = null;
let plan = null;

const rpc = async (method, params = []) => {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await res.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
};
/** Back to the chain with the factory only. */
async function fresh() {
  assert.equal(await rpc("evm_revert", [base]), true);
  base = await rpc("evm_snapshot");
}
const options = (more = {}) => ({ rpc: url, chainId: CHAIN_ID, owner: OWNER, realmSalt: SALT, env, ...more });
const refused = async (promise, code) => {
  const e = await promise.then(() => null, (x) => x);
  assert.ok(e, `expected ${code}, but the call succeeded`);
  assert.equal(e.code, code, e.message);
  return e;
};
const journalOf = (dir) => JSON.parse(readFileSync(join(dir, "journal.json"), "utf8"));
/** The plan's steps up to and with `id`, without the factory step: what a run with --stop-after id goes through. */
const stepsTo = (id) => { const s = plan.steps.filter((x) => x.kind !== "FACTORY"); return s.slice(0, s.findIndex((x) => x.id === id) + 1); };

/** A fetch that records every JSON-RPC envelope sent to the anvil, and can answer a call itself: `answers` has a
 *  function per method, of the call and its envelope, that returns {result} or {error}, or nothing for the anvil's
 *  own answer. `ask` asks the anvil directly, unrecorded. */
function watch(answers = {}) {
  const real = globalThis.fetch;
  const envelopes = [];
  const post = async (body) => (await real(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
  const ask = async (method, params = []) => (await post({ jsonrpc: "2.0", id: 1, method, params })).result;
  globalThis.fetch = async (to, init) => {
    if (String(to) !== url) return real(to, init);
    const body = JSON.parse(init.body);
    const calls = Array.isArray(body) ? body : [body];
    envelopes.push(calls.map((c) => ({ method: c.method, params: c.params ?? [] })));
    if (!calls.some((c) => answers[c.method])) return real(to, init);
    const replies = [];
    for (const c of calls) {
      const a = answers[c.method] ? await answers[c.method](c, calls) : undefined;
      replies.push(a ? { jsonrpc: "2.0", id: c.id, ...a } : await post(c));
    }
    return new Response(JSON.stringify(Array.isArray(body) ? replies : replies[0]), { headers: { "content-type": "application/json" } });
  };
  const sends = () => envelopes.flat().filter((c) => c.method === "eth_sendRawTransaction").length;
  const asksFor = (tag) => envelopes.flat().filter((c) => c.method === "eth_getBlockByNumber" && c.params[0] === tag).length;
  return { envelopes, ask, post, sends, asksFor, restore: () => { globalThis.fetch = real; } };
}
/** An answer for eth_getBlockByNumber that changes only the `finalized` tag: `where(ask)` gives the block to show. */
const finalizedIs = (w, where) => async (c) => (c.params[0] === "finalized" ? { result: await where(w().ask) } : undefined);
const atGenesis = (ask) => ask("eth_getBlockByNumber", ["0x0", false]);
const atHead = (ask) => ask("eth_getBlockByNumber", ["latest", false]);

before(async () => {
  try { plan = await buildPlan(); } catch (e) { planError = e.message.split("\n")[0]; return; }
  for (const port of [18945, 18946, 18947, 18948, 18949]) {
    const fd = openSync(join(tmp, `anvil-${port}.log`), "w");
    // perl execs anvil, so the pid is anvil's own and it ends after 900 s whatever happens to this test
    const child = spawn("perl", ["-e", "alarm 900; exec @ARGV", "anvil", "--host", "127.0.0.1", "--port", String(port), "--chain-id", String(CHAIN_ID), "--hardfork", "prague", "--gas-limit", "60000000", "--disable-default-create2-deployer"], { detached: true, stdio: ["ignore", fd, fd] });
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
  assert.ok(anvil, "anvil did not start on any port from 18945 to 18949");
  await rpc("anvil_setCode", [FACTORIES.arachnid.address, FACTORY_RUNTIME()]);
  base = await rpc("evm_snapshot");
});

after(async () => {
  // only the anvil this file started, and only while that pid is still that process
  if (anvil && procMatches(anvil)) {
    process.kill(anvil.pid, "SIGTERM");
    for (let i = 0; i < 50 && procInfo(anvil.pid); i++) await sleep(100);
    if (procInfo(anvil.pid)) process.kill(anvil.pid, "SIGKILL");
  }
  rmSync(tmp, { recursive: true, force: true });
});

test("the rule is the profile's: undecided refuses a run that would send and lets a dry run through; a flag may not contradict a profile", async () => {
  const real = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => { fetched++; throw Object.assign(new Error("the test forbids any request"), { cause: { code: "ECONNREFUSED" } }); };
  try {
    assert.deepEqual(loadChain("sepolia").finality, { rule: "undecided" });
    // a key that is not one of the public ones, made here and used for nothing: the run is refused before it could sign
    const someKey = keccak256(toHex("efs-deploy-final.test: a key that signs nothing"));
    const live = { rpc: "https://rpc.example.org/v2/SECRET", chain: "sepolia", realmSalt: SALT, out: join(tmp, "live"), live: true, priorityFee: "1000000000", env: { EFS_DEPLOY_KEY: someKey } };
    const e = await refused(deploy(live), "FINALITY_UNDECIDED");
    assert.match(e.message, /^chain 11155111 is refused on https:\/\/rpc\.example\.org \(path[^)]* withheld\): chains\/sepolia\.json states no rule yet for when a mined step is done \(finality\.rule undecided\), and a run that would send needs one\. The confirmation depth must be decided and written there, reviewed like code, before anyone deploys to this chain\. Nothing was fetched or sent\. --dry-run reads the chain and sends nothing/);
    assert.equal(e.exitCode, 2);
    assert.ok(!e.message.includes(someKey.slice(2)) && !e.message.includes("SECRET"));
    assert.equal(fetched, 0, "refused before anything is fetched");
    assert.ok(!existsSync(join(tmp, "live", "journal.json")));
    // the refusal needs no key, so it is decided before any key is read: with no key at all, and with a key file
    // that does not exist, the answer is the same and never BAD_KEY
    await refused(deploy({ ...live, env: {} }), "FINALITY_UNDECIDED");
    await refused(deploy({ ...live, env: {}, keyFile: join(tmp, "no-such-key-file") }), "FINALITY_UNDECIDED");
    // --resume and --stop-after are runs that would send, too
    await refused(deploy({ ...live, resume: true }), "FINALITY_UNDECIDED");
    await refused(deploy({ ...live, stopAfter: "G1" }), "FINALITY_UNDECIDED");
    // no flag decides it for a network: the profile does
    assert.match((await refused(deploy({ ...live, finality: "12" }), "BAD_OPTION")).message, /--finality 12 contradicts chains\/sepolia\.json, whose finality rule is undecided: on .*the chain profile decides/);
    assert.match((await refused(deploy({ ...live, chain: "humanode-testnet5", priorityFee: undefined, finality: "0" }), "BAD_OPTION")).message, /--finality 0 contradicts chains\/humanode-testnet5\.json, whose finality rule is final /);
    assert.match((await refused(deploy({ ...live, finality: "soon" }), "BAD_OPTION")).message, /--finality takes "final" .* or a confirmation depth in blocks \(got "soon"\)/);
    assert.match((await refused(deploy({ ...live, finalityWait: "-1" }), "BAD_OPTION")).message, /--finality-wait must be a number/);
    assert.equal(fetched, 0);
    // a dry run sends nothing and is not refused by the rule: it goes on to the node (which this test keeps away)
    const dry = await refused(deploy({ rpc: live.rpc, chain: "sepolia", realmSalt: SALT, owner: "0x000000000000000000000000000000000000dEaD", dryRun: true, priorityFee: "1000000000", env: {} }), "NODE_UNREACHABLE");
    assert.match(dry.message, /eth_chainId/);
    assert.equal(fetched, 1);
    // the words for each rule
    assert.match(ruleWords({ rule: "final" }), /^final \(the node's finalized block is at or past the receipt's block\)$/);
    assert.match(ruleWords({ rule: "depth", blocks: 0 }), /^depth 0 \(the chain does not reorganise: done at the first receipt\)$/);
    assert.match(ruleWords({ rule: "depth", blocks: 12 }), /^depth 12 \(the head is 12 blocks past the receipt's block\)$/);
  } finally { globalThis.fetch = real; }
});

test("depth 0, the rule of every rehearsal: a step is done at its first receipt, nothing waits and nothing more is read; a local chain dressed as Sepolia still runs", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  await fresh();
  const out = join(tmp, "depth0");
  const lines = [];
  const w = watch();
  try {
    const r = await deploy(options({ out, stopAfter: "G3", log: (l) => lines.push(l) }));
    assert.deepEqual([r.ok, r.partial, r.sent], [true, true, stepsTo("G3").length]);
    assert.deepEqual(r.finality, { rule: "depth", blocks: 0, waitMs: 600_000, source: "chains/local.json (a rehearsal is a local chain)" });
    assert.ok(lines.some((l) => /^efs-deploy: a step is done by the rule depth 0 \(the chain does not reorganise: done at the first receipt\), from chains\/local\.json \(a rehearsal is a local chain\)$/.test(l)), lines.join("\n"));
    // as before: no read of the finalized tag, and no receipt is read again beside its block
    assert.equal(w.asksFor("finalized"), 0);
    assert.equal(w.envelopes.filter((e) => e.some((c) => c.method === "eth_getTransactionReceipt") && e.some((c) => c.method === "eth_getBlockByNumber")).length, 0);
    for (const s of stepsTo("G3")) {
      const e = journalOf(out).steps[s.id];
      assert.deepEqual([e.state, e.transactions.length, e.transactions[0].state, "final" in e], ["done", 1, "mined", false], s.id);
    }
  } finally { w.restore(); }
  // the same anvil answering as chain 11155111 and named sepolia, as the amsterdam rehearsal names its fork: a
  // rehearsal, so chains/local.json's rule, and the profile's "undecided" refuses nothing
  await fresh();
  await rpc("anvil_setChainId", [11155111]);
  try {
    const r = await deploy({ rpc: url, chain: "sepolia", owner: OWNER, realmSalt: SALT, env, out: join(tmp, "dressed"), stopAfter: "G1", feeSchedule: "prague" });
    assert.deepEqual([r.ok, r.rehearsal, r.sent, r.finality.rule, r.finality.blocks], [true, true, 1, "depth", 0]);
    assert.match(r.finality.source, /^chains\/local\.json/);
  } finally { await rpc("anvil_setChainId", [CHAIN_ID]); }
});

test("final: a step waits while the finalized block is behind its receipt's block, and is done when it has caught up", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  await fresh();
  const out = join(tmp, "lags");
  // the finalized block is the genesis block for two answers out of three, then the head
  let asked = 0;
  const events = [];
  const w = watch({
    eth_getBlockByNumber: async (c) => {
      if (c.params[0] !== "finalized") return undefined;
      const lagging = ++asked % 3 !== 0;
      events.push(lagging ? "behind" : "caught up");
      return { result: await (lagging ? atGenesis : atHead)(w.ask) };
    },
    eth_sendRawTransaction: async () => { events.push("send"); return undefined; },
  });
  try {
    const r = await deploy(options({ out, stopAfter: "G3", finality: "final" }));
    const steps = stepsTo("G3");
    assert.deepEqual([r.ok, r.partial, r.sent, r.finality.rule, r.finality.source], [true, true, steps.length, "final", "--finality (a rehearsal)"]);
    // each step: sent, found not final twice, then final; the next send comes only after that
    assert.deepEqual(events, steps.flatMap(() => ["send", "behind", "behind", "caught up"]));
    const j = journalOf(out);
    for (const s of steps) {
      const e = j.steps[s.id];
      assert.equal(e.state, "done", s.id);
      assert.deepEqual([e.final.rule, e.final.block, e.final.seen >= e.final.block], ["final", e.transactions[0].blockNumber, true], s.id);
    }
    // the tag travels behind eth_blockNumber, in one batch with the block of the receipt's number and the receipt
    const waitBatches = w.envelopes.filter((e) => e.some((c) => c.method === "eth_getBlockByNumber" && c.params[0] === "finalized"));
    assert.equal(waitBatches.length, 3 * steps.length);
    for (const e of waitBatches) assert.deepEqual(e.map((c) => c.method), ["eth_blockNumber", "eth_getBlockByNumber", "eth_getBlockByNumber", "eth_getTransactionReceipt"]);
  } finally { w.restore(); }
});

test("final: a finalized block that never reaches the receipt's block is NOT_FINAL, no later step is sent, and --resume checks the same thing before going on", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  await fresh();
  const out = join(tmp, "never");
  let w = watch({ eth_getBlockByNumber: finalizedIs(() => w, atGenesis) });
  try {
    const e = await refused(deploy(options({ out, stopAfter: "G3", finality: "final", finalityWait: "0.4" })), "NOT_FINAL");
    const tx = journalOf(out).steps.G1.transactions[0];
    assert.match(e.message, new RegExp(`^step G1 \\(.*\\): not final after 0\\.\\d s \\(the bound: 0\\.4 s \\(--finality-wait\\)\\): the node's finalized block must be at or past block ${tx.blockNumber}, and its finalized block is 0\\. The step is in the journal as mined, not done, and nothing further was sent\\. Run again with --resume: it checks the same thing before it goes on \\(--finality-wait SECONDS waits longer\\)\\.$`));
    assert.deepEqual([e.details.step, e.details.seen, e.details.need, e.details.finality.rule], ["G1", 0, tx.blockNumber, "final"]);
    assert.equal(w.sends(), 1, "the step after the one that is not final was not sent");
    const j = journalOf(out);
    assert.deepEqual([j.steps.G1.state, tx.state, tx.status, Object.keys(j.steps)], ["mined", "mined", "success", ["G1"]]);
    assert.equal(j.runs.at(-1).outcome, "NOT_FINAL");
    // again, the node unchanged: the same stop, and nothing is sent
    const again = await refused(deploy(options({ out, stopAfter: "G3", finality: "final", finalityWait: "0.3", resume: true })), "NOT_FINAL");
    assert.match(again.message, /^step G1 /);
    assert.equal(w.sends(), 1);
    assert.equal(journalOf(out).steps.G1.state, "mined");
  } finally { w.restore(); }
  // the finalized block catches up: the run goes on, and G1 is not sent a second time
  w = watch({ eth_getBlockByNumber: finalizedIs(() => w, atHead) });
  try {
    const r = await deploy(options({ out, stopAfter: "G3", finality: "final", resume: true }));
    assert.deepEqual([r.ok, r.sent, w.sends()], [true, stepsTo("G3").length - 1, stepsTo("G3").length - 1]);
    const j = journalOf(out);
    assert.deepEqual(stepsTo("G3").map((s) => [j.steps[s.id].state, j.steps[s.id].transactions.length]), stepsTo("G3").map(() => ["done", 1]));
    assert.equal(j.steps.G1.final.rule, "final");
  } finally { w.restore(); }
});

test("final: a node that answers the finalized tag with an error is NO_FINALITY_TAG, not a silent pass", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  for (const [name, answer] of [["error", { error: { code: -32602, message: "invalid block tag: finalized" } }], ["no block", { result: null }]]) {
    await fresh();
    const out = join(tmp, `no-tag-${name.replace(" ", "-")}`);
    const w = watch({ eth_getBlockByNumber: async (c) => (c.params[0] === "finalized" ? answer : undefined) });
    try {
      const e = await refused(deploy(options({ out, stopAfter: "G3", finality: "final" })), "NO_FINALITY_TAG");
      assert.match(e.message, /^step G1 \(.*\): the node does not answer eth_getBlockByNumber\("finalized"\): asked 6 times, the node answered it with (an error \(invalid block tag: finalized\)|no block)\. --finality \(a rehearsal\) says a step on this chain is done only when its block is final, and the finalized block is how that is read, so nothing is taken as final without it\. The step is in the journal as mined, not done, and nothing further was sent\. Run again with --resume against a node of chain \d+ that answers the finalized tag\.$/);
      assert.equal(w.asksFor("finalized"), 6);
      assert.equal(w.sends(), 1);
      assert.equal(journalOf(out).steps.G1.state, "mined");
    } finally { w.restore(); }
  }
});

test("a block dropped by a reorganisation: DROPPED_BY_REORG; after --resume the step is sent again only if the chain does not show it", { timeout: 180_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const steps = stepsTo("G3");
  // `again`: after the block is taken away, is the same transaction mined again in another block?
  for (const again of [false, true]) {
    await fresh();
    const out = join(tmp, `reorg-${again ? "moved" : "gone"}`);
    const snap = await rpc("evm_snapshot");
    let raw = null, mined = null, dropped = false;
    let w = watch({
      eth_sendRawTransaction: async (c) => { raw ??= c.params[0]; return undefined; },
      eth_getTransactionReceipt: async (c) => { const r = await w.ask("eth_getTransactionReceipt", c.params); if (r && !dropped) mined ??= r; return { result: r }; },
      // the finalized block stays behind; at the first look for it after G1's receipt, the chain really loses G1's
      // block: the anvil is taken back to before it, and another block takes that number
      eth_getBlockByNumber: async (c) => {
        if (c.params[0] !== "finalized") return undefined;
        if (mined && !dropped) {
          dropped = true;
          assert.equal(await w.ask("evm_revert", [snap]), true);
          await w.ask("evm_mine");
          if (again) {
            // the same transaction, mined again one block later (anvil mines it a moment after taking it)
            const sent = await w.post({ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [raw] });
            assert.equal(sent.result, keccak256(raw), JSON.stringify(sent.error));
            for (let i = 0; i < 100 && !(await w.ask("eth_getTransactionReceipt", [sent.result])); i++) await sleep(20);
          }
        }
        return { result: await atGenesis(w.ask) };
      },
    });
    let hash;
    try {
      const e = await refused(deploy(options({ out, stopAfter: "G3", finality: "final", finalityWait: "5" })), "DROPPED_BY_REORG");
      hash = keccak256(raw);
      const B = Number(mined.blockNumber);
      assert.equal(mined.transactionHash, hash);
      const now = again ? await rpc("eth_getTransactionReceipt", [hash]) : await rpc("eth_getBlockByNumber", [mined.blockNumber, false]);
      assert.notEqual(again ? now.blockHash : now.hash, mined.blockHash);
      assert.match(e.message, new RegExp(`^step G1 \\(.*\\): ${hash} was mined in block ${B} \\(${mined.blockHash}\\), and that block is no longer part of the chain: ${again
        ? `the node now shows the transaction in block ${B + 1} \\(${now.blockHash}\\)`
        : `block ${B} now has the hash ${now.hash}, and the node shows no receipt for the transaction`}\\. The transaction was dropped by a reorganisation\\. The step is in the journal as mined, not done, and nothing further was sent\\. The journal holds it as pending again\\. Run again with --resume: the step is judged afresh from the chain, and is sent again only if the chain does not show it\\.$`));
      assert.equal(w.sends(), 1);
      const j = journalOf(out);
      const tx = j.steps.G1.transactions[0];
      assert.deepEqual([j.steps.G1.state, tx.state, tx.blockNumber, tx.status, j.runs.at(-1).outcome], ["pending", "pending", undefined, undefined, "DROPPED_BY_REORG"]);
      assert.deepEqual([tx.reorganised.length, tx.reorganised[0].blockNumber, tx.reorganised[0].blockHash], [1, B, mined.blockHash]);
    } finally { w.restore(); }
    // --resume on a node whose finalized block follows its head: the chain decides whether G1 goes out again
    const lines = [];
    w = watch({ eth_getBlockByNumber: finalizedIs(() => w, atHead) });
    try {
      const r = await deploy(options({ out, stopAfter: "G3", finality: "final", resume: true, log: (l) => lines.push(l) }));
      assert.equal(r.ok, true);
      const sentG1 = w.envelopes.flat().filter((c) => c.method === "eth_sendRawTransaction" && c.params[0] === raw).length;
      const j = journalOf(out);
      if (again) {
        // the chain shows it, in its new block: not sent again
        assert.deepEqual([r.sent, w.sends(), sentG1], [steps.length - 1, steps.length - 1, 0]);
        assert.ok(lines.some((l) => new RegExp(`G1: ${hash} from the earlier run was mined in block`).test(l)), lines.join("\n"));
        assert.deepEqual(j.steps.G1.transactions.map((x) => [x.state, x.blockHash === mined.blockHash]), [["mined", false]]);
      } else {
        // the chain does not show it: its nonce is free, and the step is sent again
        assert.deepEqual([r.sent, w.sends()], [steps.length, steps.length]);
        assert.ok(lines.some((l) => new RegExp(`G1: ${hash} from the earlier run is unknown to the node \\(dropped: its nonce 0 is free\\)`).test(l)), lines.join("\n"));
        assert.equal(j.steps.G1.transactions.at(-1).state, "mined");
      }
      assert.deepEqual(steps.map((s) => j.steps[s.id].state), steps.map(() => "done"));
      for (const s of steps) assert.notEqual(await rpc("eth_getCode", [s.address, "latest"]), "0x", s.id);
    } finally { w.restore(); }
  }
});

test("a receipt is believed gone only beside another block of its number; a node that shows neither, or errors, says nothing", async () => {
  const tx = { hash: `0x${"11".repeat(32)}`, blockNumber: 7, blockHash: `0x${"aa".repeat(32)}` };
  const other = `0x${"bb".repeat(32)}`;
  const head = { result: { number: "0x9", hash: `0x${"cc".repeat(32)}` } };
  const node = (block, receipt) => ({ batch: async (reqs, opts) => {
    assert.deepEqual([reqs.map(([m, p]) => `${m}(${p[0]})`), opts], [["eth_getBlockByNumber(latest)", "eth_getBlockByNumber(0x7)", `eth_getTransactionReceipt(${tx.hash})`], { settled: true }]);
    return [head, block, receipt];
  } });
  const blk = (hash) => ({ result: { number: "0x7", hash } });
  const rec = (blockNumber, blockHash) => ({ result: { blockNumber, blockHash, status: "0x1" } });
  const state = async (block, receipt) => { const r = await readAgain(node(block, receipt), "latest", [tx]); assert.equal(r.at.number, 9); return r.verdicts[0]; };
  assert.deepEqual(await state(blk(tx.blockHash), rec("0x7", tx.blockHash)), { state: "same" });
  assert.deepEqual(await state(blk(other), rec("0x8", other)), { state: "moved", now: { blockNumber: 8, blockHash: other } });
  assert.deepEqual(await state(blk(other), { result: null }), { state: "gone", now: { blockNumber: 7, blockHash: other } });
  // no positive sign that the block is gone: nothing is concluded
  for (const [block, receipt] of [
    [blk(tx.blockHash), { result: null }], // the journal's own block, and no receipt: a lagging index, not a reorganisation
    [{ result: null }, { result: null }], // neither
    [{ error: { code: -32000, message: "header not found" } }, { result: null }],
    [blk(other), { error: { code: -32000, message: "transaction indexing is in progress" } }],
    [blk(other), rec("0x7", tx.blockHash)], // the receipt and the block disagree
  ]) assert.equal((await state(block, receipt)).state, "cannot say");
  // a tag the node does not answer
  for (const t of [{ error: { code: -32602, message: "unknown tag" } }, { result: null }]) {
    const r = await readAgain({ batch: async () => [t, blk(tx.blockHash), rec("0x7", tx.blockHash)] }, "finalized", [tx]);
    assert.equal(r.at.number, null);
  }
});

test("a depth above 0 waits that many blocks past the receipt's block; a head that does not get there is NOT_FINAL", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  await fresh();
  const steps = stepsTo("G3");
  // nobody mines: the head stays at the receipt's block
  const stuck = join(tmp, "depth-stuck");
  const w = watch();
  try {
    const e = await refused(deploy(options({ out: stuck, stopAfter: "G3", finality: "2", finalityWait: "0.3" })), "NOT_FINAL");
    const B = journalOf(stuck).steps.G1.transactions[0].blockNumber;
    assert.match(e.message, new RegExp(`the node's head must be at or past block ${B + 2}, and its head is ${B}\\.`));
    assert.equal(w.sends(), 1);
    assert.equal(w.asksFor("finalized"), 0, "a depth rule reads the head, not the finalized tag");
  } finally { w.restore(); }
  // blocks keep coming: each step is done two blocks after its own
  const miner = setInterval(() => { rpc("evm_mine").catch(() => {}); }, 100);
  try {
    const r = await deploy(options({ out: stuck, stopAfter: "G3", finality: "2", resume: true }));
    assert.deepEqual([r.ok, r.sent, r.finality.rule, r.finality.blocks], [true, steps.length - 1, "depth", 2]);
    const j = journalOf(stuck);
    for (const s of steps) {
      const e = j.steps[s.id];
      assert.deepEqual([e.state, e.final.rule, e.final.blocks, e.final.block, e.final.seen >= e.final.block], ["done", "depth", 2, e.transactions.at(-1).blockNumber + 2, true], s.id);
    }
  } finally { clearInterval(miner); }
});

test("a transaction that calls a contract is not sent to an address without the planned code: TARGET_CODE", { timeout: 180_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  // every step's transaction goes to an address the plan names code for; the two proxies also name an implementation
  const factory = { ...FACTORIES.arachnid, kind: "arachnid", pinnedRuntimeCodehash: FACTORIES.arachnid.runtimeCodehash };
  const targets = plannedTargets(plan, factory);
  for (const s of plan.steps.filter((x) => x.kind !== "FACTORY")) {
    const to = s.kind === "CREATE2" ? factory.address : s.kind === "EXECUTE" ? plan.addresses.ledgerProxy : s.to;
    assert.ok(targets.get(to.toLowerCase())?.runtimeCodehash, `${s.id} calls ${to}, which the plan names no code for`);
  }
  const a = plan.addresses;
  assert.deepEqual([targets.get(a.ledgerProxy.toLowerCase()).implementation.address, targets.get(a.registryProxy.toLowerCase()).implementation.address], [a.ledgerImpl, a.registryImpl]);
  assert.equal(targets.get(a.descriptorStore.toLowerCase()).implementation, undefined);

  // the first step that calls a contract of the plan is G11.0, a call of the DescriptorStore
  const first = plan.steps.find((s) => s.kind === "CALL");
  assert.deepEqual([first.id, first.to], ["G11.0", a.descriptorStore]);
  const before = stepsTo("G11.0").length - 1;
  await fresh();
  const out = join(tmp, "target");
  // the node shows no code at the DescriptorStore from the moment G11.0's transaction is being prepared (its gas
  // estimate is the first request that names it as a target): as after a reorganisation that dropped its creation
  let armed = false;
  let w = watch({
    eth_estimateGas: async (c) => { if (String(c.params[0].to).toLowerCase() === a.descriptorStore.toLowerCase()) armed = true; return undefined; },
    eth_getCode: async (c) => (armed && c.params[0].toLowerCase() === a.descriptorStore.toLowerCase() ? { result: "0x" } : undefined),
  });
  try {
    const e = await refused(deploy(options({ out, stopAfter: "G11.0" })), "TARGET_CODE");
    assert.match(e.message, new RegExp(`^step G11\\.0 \\(.*\\) was not sent: DescriptorStore at ${a.descriptorStore} holds no code, not the planned code \\(hash 0x[0-9a-f]{64}\\)\\. A transaction to an address without the planned code is mined and does nothing, or does something else; a creation that a reorganisation dropped leaves exactly that\\. Nothing was sent for this step\\. Run again with --resume: every step is judged afresh from the chain, and what is missing is sent again\\.$`));
    assert.deepEqual([e.details.step, e.details.to], ["G11.0", a.descriptorStore]);
    assert.equal(w.sends(), before, "every step before it was sent, and the call was not");
    const j = journalOf(out);
    assert.deepEqual([j.steps["G11.0"].transactions.length, j.steps["G11.0"].failure.at, j.runs.at(-1).outcome], [0, "target code", "TARGET_CODE"]);
    // the read is the last before the send would be: at the head, behind eth_blockNumber
    const last = w.envelopes.at(-1);
    assert.deepEqual(last.map((c) => [c.method, c.params.at(-1)]), [["eth_blockNumber", undefined], ["eth_getCode", "latest"]]);
  } finally { w.restore(); }
  // an honest node: the call goes out, after the same read
  w = watch();
  try {
    const r = await deploy(options({ out, stopAfter: "G11.0", resume: true }));
    assert.deepEqual([r.ok, r.sent, w.sends()], [true, 1, 1]);
    const i = w.envelopes.findIndex((e) => e.some((c) => c.method === "eth_sendRawTransaction"));
    const reads = w.envelopes.slice(0, i).filter((e) => e.length === 2 && e[1].method === "eth_getCode" && e[1].params[0].toLowerCase() === a.descriptorStore.toLowerCase());
    assert.ok(reads.length >= 1, "the DescriptorStore's code was read before the send");
  } finally { w.restore(); }

  // a proxy: its own code, the implementation it names, and that implementation's code, in one batch
  const proxy = targets.get(a.ledgerProxy.toLowerCase());
  const slotOf = (addr) => `0x${"00".repeat(12)}${addr.slice(2).toLowerCase()}`;
  const node = (answers) => ({ batch: async (reqs) => {
    assert.deepEqual(reqs, [["eth_getCode", [a.ledgerProxy, "latest"]], ["eth_getStorageAt", [a.ledgerProxy, IMPLEMENTATION_SLOT, "latest"]], ["eth_getCode", [a.ledgerImpl, "latest"]]]);
    return answers;
  } });
  const pcode = "0x6001", icode = "0x6002";
  const fake = { ...proxy, runtimeCodehash: keccak256(pcode), implementation: { ...proxy.implementation, runtimeCodehash: keccak256(icode) } };
  assert.equal(await targetFault(node([pcode, slotOf(a.ledgerImpl), icode]), fake), null);
  assert.match(await targetFault(node(["0x", slotOf(a.ledgerImpl), icode]), fake), /^LedgerProxy at 0x[0-9a-fA-F]{40} holds no code, not the planned code/);
  assert.match(await targetFault(node([icode, slotOf(a.ledgerImpl), icode]), fake), /^LedgerProxy at 0x[0-9a-fA-F]{40} holds code with the hash 0x[0-9a-f]{64}, not the planned code/);
  assert.match(await targetFault(node([pcode, slotOf(a.registryImpl), icode]), fake), new RegExp(`^LedgerProxy at ${a.ledgerProxy} names the implementation ${a.registryImpl}, not the planned LedgerCore at ${a.ledgerImpl}$`));
  assert.match(await targetFault(node([pcode, `0x${"00".repeat(32)}`, icode]), fake), /names the implementation 0x0000000000000000000000000000000000000000, not the planned/);
  assert.match(await targetFault(node([pcode, slotOf(a.ledgerImpl), "0x"]), fake), new RegExp(`^LedgerCore at ${a.ledgerImpl}, the implementation LedgerProxy names, holds no code, not the planned code`));
});

test("a whole deployment by the final rule: every receipt is read again before the manifest, and the block the checks read is final", { timeout: 600_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  await fresh();
  const out = join(tmp, "whole-final");
  const all = plan.steps.filter((x) => x.kind !== "FACTORY").length;
  let w = watch({ eth_getBlockByNumber: finalizedIs(() => w, atHead) });
  try {
    const r = await deploy(options({ out, finality: "final" }));
    assert.deepEqual([r.ok, r.sent, r.verified.ok], [true, all, true]);
    const j = journalOf(out);
    const last = Math.max(...Object.values(j.steps).flatMap((e) => e.transactions.map((x) => x.blockNumber)));
    assert.deepEqual(j.final, { rule: "final", tag: "finalized", lastBlock: last, seen: j.final.seen, receiptsReadAgain: all });
    assert.ok(j.final.seen >= last);
    assert.deepEqual([r.finality.rule, r.finality.receiptsReadAgain, r.finality.lastBlock], ["final", all, last]);
    assert.deepEqual([r.verified.final.block, r.verified.final.finalized >= r.verified.block.number], [r.verified.block.number, true]);
    assert.ok(existsSync(join(out, "efs-deployment.json")));
    // the receipts go in batches of forty, each behind eth_blockNumber and the finalized block
    const again = w.envelopes.filter((e) => e.filter((c) => c.method === "eth_getTransactionReceipt").length > 1);
    assert.deepEqual(again.map((e) => e.filter((c) => c.method === "eth_getTransactionReceipt").length), [40, all - 40]);
    for (const e of again) assert.deepEqual(e.slice(0, 2).map((c) => [c.method, c.params[0]]), [["eth_blockNumber", undefined], ["eth_getBlockByNumber", "finalized"]]);
  } finally { w.restore(); }
  // the same directory on a node whose finalized block is far behind: no manifest is written again, nothing is sent
  w = watch({ eth_getBlockByNumber: finalizedIs(() => w, atGenesis) });
  try {
    const e = await refused(deploy(options({ out, finality: "final", finalityWait: "0.3", resume: true })), "NOT_FINAL");
    assert.match(e.message, /^the last transaction of the deployment \(block \d+\): not final after .*Every step is on the chain; no manifest was written, and nothing was sent\. Run again with --resume/);
    assert.equal(w.sends(), 0);
  } finally { w.restore(); }
  // the journal names a block the chain does not have for one transaction (as after a reorganisation between two
  // runs): --resume reads every mined transaction again first, finds it elsewhere, and takes the chain's word
  const j = journalOf(out);
  const real = j.steps.G5.transactions[0].blockHash;
  j.steps.G5.transactions[0].blockHash = `0x${"ab".repeat(32)}`;
  writeFileSync(join(out, "journal.json"), JSON.stringify(j, null, 2));
  const lines = [];
  w = watch({ eth_getBlockByNumber: finalizedIs(() => w, atHead) });
  try {
    const r = await deploy(options({ out, finality: "final", resume: true, log: (l) => lines.push(l) }));
    assert.deepEqual([r.ok, r.sent, w.sends(), r.verified.ok], [true, 0, 0, true]);
    assert.ok(lines.some((l) => /G5: 0x[0-9a-f]{64} was in block \d+ \(0xabab.*\) when the journal was written and is not there now \(the node shows it in block \d+\): dropped by a reorganisation\. The step is judged afresh from the chain/.test(l)), lines.join("\n"));
    const tx = journalOf(out).steps.G5.transactions[0];
    assert.deepEqual([tx.state, tx.blockHash, tx.reorganised.length], ["mined", real, 1]);
  } finally { w.restore(); }
});
