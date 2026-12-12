// SPDX-License-Identifier: MIT
// The node guard (docs/design/node-guard.md), against a fake node: an HTTP server in this process, on 127.0.0.1 and a
// port from 18950 to 18959, that answers JSON-RPC the way the nodes behind the fault do. No anvil is started.
//
// The fault: a node answers "nothing is there" (`0x`, zero, no log) with no error for a block it does not hold, and
// a public endpoint may put a node that is behind in front of a tool. The rule: an absence is believed only when the
// same batch carries a positive sign that the node holds the block the question was asked at.
//
//   - creationBlock (tools/efs-deploy.mjs): a node that keeps no state below a line; a node that answers the newest
//     state for every block; a block without the creation's log; a batch split between two backends;
//   - the verifier's guard (pinGuard): every state read at one block number, in one batch with the witness; a node
//     that does not hold the block is refused after it was asked again, and its empty answer is never handed on; a
//     block whose hash changed; a read that names another block, or none;
//   - the deployer's guard (headGuard): a head below the highest block of a receipt this client has read is not
//     believed (NODE_BEHIND), and nothing is sent after it; a node that was behind once and caught up is.
//
// The same guards on a real EVM, with a whole deployment behind them, are in efs-deploy.test.mjs.
//
//   node --test tools/test/node-guard.test.mjs
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { inspect } from "node:util";
import { getContractAddress, keccak256, toHex } from "viem";
import { FACTORIES, FACTORY_RUNTIME, FACTORY_RUNTIME_CODEHASH } from "../deploy-plan.mjs";
import { UPGRADED_TOPIC, absenceProbe, creationBlock } from "../efs-deploy.mjs";
import { GUARD_RETRIES, UNPINNED, clients, guardFailure, headGuard, pinGuard, rpcClient } from "../efs-fixture.mjs";

const FACTORY = FACTORIES.arachnid.address;
const WITNESS = { address: FACTORY, runtimeCodehash: FACTORY_RUNTIME_CODEHASH };
const PROXY = "0xe7f5594462e4d955da9d76ba2b4c6c26037a6518";
const NOBODY = "0x00000000000000000000000000000000000a11ce";
const PROXY_CODE = "0x60806040";
const ZERO32 = `0x${"00".repeat(32)}`;
const CHAIN_ID = 31337;
const hex = (n) => `0x${n.toString(16)}`;
const STATE = { eth_call: 1, eth_estimateGas: 1, eth_getCode: 1, eth_getBalance: 1, eth_getTransactionCount: 1, eth_getStorageAt: 2, eth_getBlockByNumber: 0 };

let server = null;
let url = null;
/** What the fake node is, for one test. */
let node = null;
/** Every HTTP envelope the fake node received: a list of calls each. */
let received = [];

/** An honest chain: the factory has code from block 0, the proxy from block `created`, and the creation's log is in
 *  that block. A test bends it. */
const honest = ({ head = 81, created = 45 } = {}) => ({
  head,
  fork: "a",
  contracts: [{ address: FACTORY.toLowerCase(), from: 0, code: FACTORY_RUNTIME() }, { address: PROXY, from: created, code: PROXY_CODE }],
  logs: [{ address: PROXY, blockNumber: created, topics: [UPGRADED_TOPIC, ZERO32] }],
  /** blocks below this line have no state: every state read there is answered empty, with no error */
  noStateBelow: 0,
  /** the node answers every block's state from its head */
  newestForEveryBlock: false,
  receipts: {},
  sent: [],
  /** (call, envelope) => {result} | {error} | undefined: a test's own answer for a call */
  answer: null,
});
const hashOf = (n, fork = node.fork) => keccak256(toHex(`block ${n} of fork ${fork}`));
/** The block a tag names, or null when the node has no such block. */
const blockOf = (tag) => (tag === undefined || tag === "latest" || tag === "pending" ? node.head : Number(tag) <= node.head ? Number(tag) : null);
const codeAt = (address, b) => {
  if (b === null || b < node.noStateBelow) return "0x";
  const at = node.newestForEveryBlock ? node.head : b;
  return node.contracts.find((c) => c.address === address.toLowerCase() && at >= c.from)?.code ?? "0x";
};
const PROBE = /^73([0-9a-f]{40})3b67([0-9a-f]{16})431817602a5760006000f35b60006000fd$/;

function answer(call, envelope) {
  const own = node.answer?.(call, envelope);
  if (own) return own;
  const p = call.params ?? [];
  switch (call.method) {
    case "eth_chainId": return { result: hex(CHAIN_ID) };
    case "eth_blockNumber": return { result: hex(node.head) };
    case "eth_getBlockByNumber": {
      const b = blockOf(p[0]);
      return { result: b === null ? null : { number: hex(b), hash: hashOf(b), timestamp: hex(1_700_000_000 + b), transactions: [] } };
    }
    case "eth_getCode": return { result: codeAt(p[0], blockOf(p[1])) };
    case "eth_getStorageAt": return { result: ZERO32 };
    case "eth_getBalance": case "eth_getTransactionCount": return { result: "0x0" };
    case "eth_getLogs": {
      const [lo, hi] = [Number(p[0].fromBlock), Number(p[0].toBlock)];
      return { result: node.logs.filter((l) => l.blockNumber >= lo && l.blockNumber <= hi && (!p[0].address || l.address === p[0].address.toLowerCase())).map((l, i) => ({ address: l.address, topics: l.topics, data: "0x", blockNumber: hex(l.blockNumber), blockHash: l.blockHash ?? hashOf(l.blockNumber), logIndex: hex(i), removed: false })) };
    }
    case "eth_call": {
      const b = blockOf(p[1]);
      // a call to an account without code succeeds and returns nothing
      if (codeAt(p[0].to, b) === "0x") return { result: "0x" };
      const init = (p[0].data ?? "0x").slice(66);
      const m = p[0].to.toLowerCase() === FACTORY.toLowerCase() ? PROBE.exec(init) : null;
      if (!m) return { result: ZERO32 };
      // the factory runs the creation code: it succeeds only when the target is empty and NUMBER is the block claimed
      const number = node.newestForEveryBlock ? node.head : b;
      if (codeAt(`0x${m[1]}`, b) !== "0x" || BigInt(`0x${m[2]}`) !== BigInt(number)) return { error: { code: 3, message: "execution reverted", data: "0x" } };
      return { result: getContractAddress({ opcode: "CREATE2", from: FACTORY, salt: p[0].data.slice(0, 66), bytecode: `0x${init}` }).toLowerCase() };
    }
    case "eth_getTransactionReceipt": return { result: node.receipts[p[0]] ?? null };
    case "eth_sendRawTransaction": node.sent.push(p[0]); return { result: keccak256(p[0]) };
    default: return { error: { code: -32601, message: `the method ${call.method} does not exist` } };
  }
}

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const parsed = JSON.parse(body);
      const envelope = Array.isArray(parsed) ? parsed : [parsed];
      received.push(envelope.map((c) => ({ method: c.method, params: c.params })));
      if (req.url === "/rpc/path-secret") {
        res.writeHead(307, { location: "/target/path-secret" });
        return res.end();
      }
      const replies = envelope.map((c) => ({ jsonrpc: "2.0", id: c.id, ...answer(c, envelope) }));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(Array.isArray(parsed) ? replies : replies[0]));
    });
  });
  for (let port = 18950; port <= 18959 && url === null; port++) {
    const ok = await new Promise((done) => {
      server.once("error", () => done(false));
      server.listen(port, "127.0.0.1", () => done(true));
    });
    if (ok) url = `http://127.0.0.1:${port}`;
  }
  assert.ok(url, "no free port from 18950 to 18959");
});
after(() => new Promise((done) => { server.closeAllConnections?.(); server.close(done); }));
beforeEach(() => { node = honest(); received = []; });

const methodsOf = (envelope) => envelope.map((c) => c.method);
const allCalls = () => received.flat();
const refused = async (promise, code) => {
  const e = await promise.then((v) => assert.fail(`expected ${code}, but the call answered ${JSON.stringify(v)}`), (x) => x);
  assert.equal(e.code, code, e.message);
  return e;
};

test("rpcClient refuses a 307 without replaying the POST or exposing the provider URL", async () => {
  const rpc = rpcClient(`${url}/rpc/path-secret`);
  const err = await rpc.call("eth_sendRawTransaction", ["0x02f8"]).catch((e) => e);
  assert.deepEqual(received.map(methodsOf), [["eth_sendRawTransaction"]]);
  assert.deepEqual(node.sent, [], "the redirect target never received the transaction");
  assert.equal(err.transport, true);
  assert.doesNotMatch(inspect(err), /127\.0\.0\.1|path-secret/);
});

// ---- creationBlock ---------------------------------------------------------------------------------------------------

const find = async (head = node.head) => {
  const why = [];
  const found = await creationBlock(rpcClient(url), PROXY, head, { witness: WITNESS, why });
  return { found, why: why.join(" | ") };
};

test("creationBlock: an honest node gives the block of the creation, and every empty answer it used had the witness beside it", async () => {
  const { found, why } = await find();
  assert.deepEqual([found.number, found.hash, why], [45, hashOf(45), ""]);
  // every probe is one batch of exactly these three, at one block number
  const probes = received.filter((e) => e.length === 3);
  assert.equal(probes.length, found.probes);
  for (const e of probes) {
    assert.deepEqual(methodsOf(e), ["eth_getCode", "eth_getCode", "eth_getBlockByNumber"]);
    assert.deepEqual([e[0].params[0], e[1].params[0].toLowerCase()], [PROXY, FACTORY.toLowerCase()]);
    assert.ok(/^0x[0-9a-f]+$/.test(e[0].params[1]) && e[0].params[1] === e[1].params[1] && e[1].params[1] === e[2].params[0], "one block number for the three");
  }
  // then the two proofs, each a single request at a block number: the absence at 44 and the log in 45
  const singles = received.filter((e) => e.length === 1).map((e) => e[0]);
  assert.deepEqual(singles.map((c) => c.method), ["eth_call", "eth_getLogs"]);
  assert.deepEqual([singles[0].params[1], singles[1].params[0].fromBlock, singles[1].params[0].toBlock], ["0x2c", "0x2d", "0x2d"]);
  assert.equal(allCalls().some((c) => JSON.stringify(c.params).includes("latest")), false, "nothing is asked at the head");
  // the creation in block 1, right after the factory: block 0 shows the factory and no proxy
  node = honest({ head: 3, created: 1 });
  assert.equal((await find()).found.number, 1);
});

test("creationBlock: a node that keeps no state below a line gives the true block when the creation is above the line", async () => {
  node = honest({ head: 1000, created: 400 });
  node.noStateBelow = 300;
  const { found } = await find();
  assert.deepEqual([found.number, found.hash], [400, hashOf(400)]);
  // the search did meet blocks the node could not speak for, and went on nearer the head
  assert.ok(received.some((e) => e.length === 3 && Number(e[0].params[1]) < 300), "a block below the line was asked");
});

test("creationBlock: below the line the node's empty answer is not believed, and there is no block", async () => {
  node = honest({ head: 1000, created: 200 });
  node.noStateBelow = 300;
  // what the node says by itself: code at 300, none at 299, and no error for either
  const raw = rpcClient(url);
  assert.deepEqual([await raw.call("eth_getCode", [PROXY, hex(300)]), await raw.call("eth_getCode", [PROXY, hex(299)])], [PROXY_CODE, "0x"]);
  const { found, why } = await find();
  assert.equal(found, null);
  assert.match(why, /shows the code in block 300 and cannot say for block 299/);
  // and when the line is at the head itself
  node.noStateBelow = 1000;
  assert.equal((await find()).found, null);
});

test("creationBlock: a node that answers the newest state for every block gives no block", async () => {
  node.newestForEveryBlock = true;
  const { found, why } = await find();
  assert.equal(found, null);
  assert.match(why, /in every block asked, down to block 0/);
});

test("creationBlock: no block without the creation's log in it", async () => {
  // no log at all
  node.logs = [];
  let r = await find();
  assert.equal(r.found, null);
  assert.match(r.why, /eth_getLogs for that block returns no Upgraded event/);
  // a log of another contract, a log of another event, a log said to be in another block or on another fork
  for (const logs of [
    [{ address: NOBODY, blockNumber: 45, topics: [UPGRADED_TOPIC] }],
    [{ address: PROXY, blockNumber: 45, topics: [keccak256(toHex("Other()"))] }],
    [{ address: PROXY, blockNumber: 45, topics: [UPGRADED_TOPIC], blockHash: hashOf(45, "b") }],
  ]) {
    node = honest();
    node.logs = logs;
    // the node returns the log whatever the filter asked for
    node.answer = (c) => (c.method === "eth_getLogs" ? { result: logs.map((l) => ({ address: l.address, topics: l.topics, data: "0x", blockNumber: hex(l.blockNumber), blockHash: l.blockHash ?? hashOf(45) })) } : undefined);
    r = await find();
    assert.equal(r.found, null, JSON.stringify(logs));
  }
  // a node whose eth_getLogs fails
  node = honest();
  node.answer = (c) => (c.method === "eth_getLogs" ? { error: { code: -32000, message: "query returned more than 10000 results" } } : undefined);
  assert.equal((await find()).found, null);
  // the right log is there: the block stands
  node = honest();
  assert.equal((await find()).found.number, 45);
});

test("creationBlock: an error is not an absence, whatever its words", async () => {
  // the node refuses old state with an error: the answer is not taken for "no code"
  for (const message of ["missing trie node", "header not found", "state is not available", "block not found"]) {
    node = honest({ head: 1000, created: 200 });
    node.answer = (c) => (c.method === "eth_getCode" && Number(c.params[1]) < 300 ? { error: { code: -32000, message } } : undefined);
    const { found } = await find();
    assert.equal(found, null, message);
  }
  // the witness alone fails (an error, other code, no code) while the proxy's answer is empty: still no absence
  for (const witness of [{ error: { code: -32000, message: "timeout" } }, { result: "0x00" }, { result: "0x" }]) {
    node = honest({ head: 1000, created: 200 });
    node.answer = (c) => (c.method === "eth_getCode" && Number(c.params[1]) < 300 ? (c.params[0].toLowerCase() === FACTORY.toLowerCase() ? witness : { result: "0x" }) : undefined);
    assert.equal((await find()).found, null, JSON.stringify(witness));
  }
  // the block itself is missing beside an empty answer
  node = honest({ head: 1000, created: 200 });
  node.answer = (c) => (Number(c.params?.[c.method === "eth_getBlockByNumber" ? 0 : 1]) < 300 ? (c.method === "eth_getBlockByNumber" ? { result: null } : c.method === "eth_getCode" && c.params[0] === PROXY ? { result: "0x" } : undefined) : undefined);
  assert.equal((await find()).found, null);
  // the head shows no code at the address
  node = honest();
  node.contracts = node.contracts.slice(0, 1);
  const none = await find();
  assert.equal(none.found, null);
  assert.match(none.why, /does not show code .* in the head block/);
  // a node that cannot be reached is thrown, not answered
  await assert.rejects(creationBlock(rpcClient("http://127.0.0.1:1"), PROXY, 81, { witness: WITNESS }), (e) => e.transport === true);
  // and a witness must be given
  await assert.rejects(creationBlock(rpcClient(url), PROXY, 81), /needs a witness/);
});

test("creationBlock: a batch that a gateway split between two backends does not pass for an absence", async () => {
  // the creation was in block 200. One backend is behind and answers the proxy's code empty for blocks 200 to 299; the
  // witness and the block in the same batch are answered by a backend that has them. The batch says "not yet" at 299
  node = honest({ head: 1000, created: 200 });
  node.answer = (c) => (c.method === "eth_getCode" && c.params[0] === PROXY && Number(c.params[1]) < 300 ? { result: "0x" } : undefined);
  let r = await find();
  assert.equal(r.found, null);
  // the single request to the factory at block 299 is answered by one backend, which has the proxy's code there
  assert.match(r.why, /block 299 looked empty .* in a batch, but a single request did not confirm it/);
  // were that request fooled too, block 300 has no creation log
  node.answer = (c, envelope) => {
    if (c.method === "eth_getCode" && c.params[0] === PROXY && Number(c.params[1]) < 300) return { result: "0x" };
    if (c.method === "eth_call" && envelope.length === 1) return { result: absenceProbe(FACTORY, PROXY, 299).expected.toLowerCase() };
    return undefined;
  };
  r = await find();
  assert.equal(r.found, null);
  assert.match(r.why, /returns no Upgraded event/);
  // a backend that is behind answers the single request from its own head (block 150, before the creation): the
  // creation code compares the block's number with the one asked, so it does not answer for block 299
  node.answer = (c, envelope) => {
    if (c.method === "eth_getCode" && c.params[0] === PROXY && Number(c.params[1]) < 300) return { result: "0x" };
    if (c.method === "eth_call" && envelope.length === 1) return answer({ ...c, params: [c.params[0], hex(150)] }, []);
    return undefined;
  };
  r = await find();
  assert.match(r.why, /a single request did not confirm it/);
});

test("absenceProbe: the creation code names the address and the block, and the address expected follows from both", () => {
  const a = absenceProbe(FACTORY, PROXY, 44);
  const init = a.data.slice(66);
  assert.deepEqual(PROBE.exec(init).slice(1), [PROXY.slice(2), "000000000000002c"]);
  assert.equal(a.expected, getContractAddress({ opcode: "CREATE2", from: FACTORY, salt: a.data.slice(0, 66), bytecode: `0x${init}` }));
  assert.notEqual(a.expected, absenceProbe(FACTORY, PROXY, 45).expected);
  assert.notEqual(a.expected, absenceProbe(FACTORY, NOBODY, 44).expected);
  // the jump lands on the JUMPDEST: byte 0x2a of the creation code
  assert.equal(init.slice(0x2a * 2, 0x2a * 2 + 2), "5b");
});

// ---- the verifier's guard: one block, the witness in every batch --------------------------------------------------------

/** A client pinned to the fake node's head. */
function pinnedClient({ retries = 2 } = {}) {
  const c = clients(url, CHAIN_ID);
  const guard = c.rpc.setGuard(pinGuard({ number: node.head, hash: hashOf(node.head), witness: WITNESS, retries, pauseMs: 1 }));
  return { ...c, guard };
}
/** Every state read the node received was at block `n`, in a batch that began with the witness at `n`. */
function assertAllPinned(n) {
  for (const e of received) {
    const state = e.filter((c) => c.method in STATE);
    if (state.length === 0) { for (const c of e) assert.ok(c.method in UNPINNED, `${c.method} reached the node without a block`); continue; }
    assert.ok(e.length >= 2 && e[0].method === "eth_getCode" && e[0].params[0] === FACTORY && e[0].params[1] === hex(n), `a state read without the witness beside it: ${JSON.stringify(e)}`);
    for (const c of state) assert.equal(c.params[STATE[c.method]], hex(n), `${c.method} reached the node at ${JSON.stringify(c.params[STATE[c.method]])}, not at block ${n}`);
  }
}

test("the verifier's guard: every state read is made at the pinned block, with the witness in the same batch", async () => {
  const { rpc, pub, guard } = pinnedClient();
  // viem's readers, which ask at "latest" by themselves, and the tool's own calls and batches
  assert.equal(await pub.getCode({ address: PROXY }), PROXY_CODE);
  assert.equal(await pub.getCode({ address: NOBODY }), undefined);
  assert.equal(await pub.getStorageAt({ address: PROXY, slot: ZERO32 }), ZERO32);
  assert.equal(await pub.getBalance({ address: NOBODY }), 0n);
  assert.equal(await pub.getTransactionCount({ address: NOBODY }), 0);
  assert.equal((await pub.call({ to: PROXY, data: "0x12345678" })).data, ZERO32);
  assert.equal((await pub.getBlock({ blockNumber: BigInt(node.head) })).hash, hashOf(node.head));
  assert.equal(await rpc.call("eth_call", [{ to: PROXY, data: "0x" }, "latest"]), ZERO32);
  assert.equal(await rpc.call("eth_getCode", [PROXY, hex(node.head)]), PROXY_CODE);
  assert.deepEqual(await rpc.batch([["eth_chainId", []], ["eth_getBlockByNumber", ["latest", false]], ["eth_getStorageAt", [PROXY, ZERO32, "latest"]]]).then((r) => [r[0], r[1].hash, r[2]]), [hex(CHAIN_ID), hashOf(node.head), ZERO32]);
  assert.equal(await rpc.call("eth_chainId"), hex(CHAIN_ID));
  assertAllPinned(node.head);
  // the checker above does fail when a state read reaches the node unpinned: the same read through a client without the guard
  received = [];
  await rpcClient(url).call("eth_getCode", [NOBODY, "latest"]);
  assert.throws(() => assertAllPinned(node.head), /a state read without the witness beside it/);
  // the caller's counts are of its own requests; the witness reads are the guard's
  assert.equal(rpc.counts.eth_getCode, 3);
  assert.deepEqual([guard.stats.batches, guard.stats.witnessReads, guard.stats.askedAgain, guard.stats.unpinned], [10, 10, 0, { eth_chainId: 2 }]);
  assert.deepEqual(guard.stats.pinned, { eth_getCode: 3, eth_getStorageAt: 2, eth_getBalance: 1, eth_getTransactionCount: 1, eth_call: 2, eth_getBlockByNumber: 2 });
});

test("the verifier's guard: a node that does not hold the block is refused after it was asked again, and its empty answer is never handed on", async () => {
  // the backend has no state at the pinned block: every read there is empty, the witness too, and nothing is an error
  node.noStateBelow = node.head + 1;
  const { rpc, pub, guard } = pinnedClient({ retries: 2 });
  // "nobody has code" would be a passing check for an address expected to be empty; it is not answered at all
  const thrown = await pub.getCode({ address: NOBODY }).then((v) => assert.fail(`the empty answer was handed on: ${JSON.stringify(v)}`), (e) => e);
  const e = guardFailure(rpc, thrown);
  assert.equal(e.code, "NODE_LACKS_BLOCK");
  assert.match(e.message, /the node did not hold block 81: asked 3 times for eth_getCode at block 81/);
  assert.match(e.message, /no check that expects something to be absent was passed/);
  assert.deepEqual(e.details, { block: 81, witness: FACTORY, answered: "no code for the factory", attempts: 3 });
  assert.equal(received.length, 3, "asked, and asked again twice");
  // the failure is final: every later read fails the same way and the node is not asked
  await refused(rpc.call("eth_getStorageAt", [PROXY, ZERO32, "latest"]), "NODE_LACKS_BLOCK");
  await refused(rpc.batch([["eth_chainId", []]]), "NODE_LACKS_BLOCK");
  assert.equal(received.length, 3);
  assert.equal(guard.failure, e);
});

test("the verifier's guard: a node that lacked the block once and then has it is asked again and believed", async () => {
  let lacking = 1;
  node.answer = (c, envelope) => {
    if (envelope.indexOf(c) === 0 && lacking > 0) { lacking--; node.noStateBelow = node.head + 1; } else if (envelope.indexOf(c) === 0) node.noStateBelow = 0;
    return undefined;
  };
  const { pub, guard } = pinnedClient({ retries: 2 });
  assert.equal(await pub.getCode({ address: NOBODY }), undefined);
  assert.deepEqual([received.length, guard.stats.askedAgain, guard.failure], [2, 1, null]);
});

test("the verifier's guard: other code at the witness's address, an error for it, or another block is not the block", async () => {
  for (const [witness, said] of [[{ result: "0x6000" }, /it answered code with the hash 0x[0-9a-f]{64} for the factory\./], [{ error: { code: -32000, message: "missing trie node" } }, /it answered an error for the factory's code\./]]) {
    node = honest();
    received = [];
    node.answer = (c, envelope) => (envelope.indexOf(c) === 0 && envelope.length > 1 && c.method === "eth_getCode" ? witness : undefined);
    const { rpc } = pinnedClient({ retries: 1 });
    const e = await refused(rpc.call("eth_getCode", [NOBODY, "latest"]), "NODE_LACKS_BLOCK");
    assert.match(e.message, said);
  }
  // the node has the witness's code but no block of that number
  node = honest();
  node.answer = (c) => (c.method === "eth_getBlockByNumber" ? { result: null } : undefined);
  const { rpc } = pinnedClient({ retries: 1 });
  const e = await refused(rpc.call("eth_getBlockByNumber", ["latest", false]), "NODE_LACKS_BLOCK");
  assert.match(e.message, /it answered the factory's code, but no block of that number\./);
});

test("the verifier's guard: the pinned block with another hash is REORG", async () => {
  const { rpc, pub, guard } = pinnedClient();
  assert.equal(await pub.getCode({ address: PROXY }), PROXY_CODE);
  // the chain reorganises: block 81 is now another block
  node.fork = "b";
  const e = await refused(rpc.call("eth_getBlockByNumber", [hex(node.head), false]), "REORG");
  assert.match(e.message, /block 81 had the hash 0x[0-9a-f]{64} when the checks began and has 0x[0-9a-f]{64} now/);
  assert.deepEqual(e.details, { block: 81, was: hashOf(81, "a"), now: hashOf(81, "b") });
  assert.equal(guard.failure, e);
  await refused(rpc.call("eth_getCode", [PROXY, "latest"]), "REORG");
});

test("the verifier's guard: a read at another block, or a request it does not know to need none, never reaches the node", async () => {
  for (const [method, params] of [["eth_getCode", [PROXY, "0x10"]], ["eth_call", [{ to: PROXY }, "pending"]], ["eth_getStorageAt", [PROXY, ZERO32, "earliest"]], ["eth_getLogs", [{ fromBlock: "0x0", toBlock: "latest" }]], ["eth_gasPrice", []], ["eth_blockNumber", []], ["eth_getTransactionReceipt", [ZERO32]]]) {
    received = [];
    const { rpc } = pinnedClient();
    const e = await refused(rpc.call(method, params), "UNPINNED_READ");
    assert.match(e.message, /pinned to block 81/);
    assert.equal(received.length, 0, `${method} was sent`);
  }
  // a batch that carries its own witness is the deployer's (creationBlock); the verifier's guard refuses it
  const { rpc } = pinnedClient();
  await refused(rpc.batch([["eth_getCode", [PROXY, hex(81)]]], { settled: true }), "UNPINNED_READ");
  // the requests that name no block are listed, each with its reason
  assert.deepEqual(Object.keys(UNPINNED), ["eth_chainId", "eth_accounts", "eth_sendRawTransaction"]);
  for (const reason of Object.values(UNPINNED)) assert.ok(reason.length > 20);
});

// ---- the deployer's guard: the head may not be below what the run has seen ---------------------------------------------

const TX = `0x${"ab".repeat(32)}`;
const receiptAt = (n) => ({ transactionHash: TX, blockNumber: hex(n), blockHash: hashOf(n), status: "0x1" });

test("the deployer's guard: a read at the head travels behind eth_blockNumber, and a read at a block number does not", async () => {
  const rpc = rpcClient(url);
  const guard = rpc.setGuard(headGuard({ mark: 80, pauseMs: 1 }));
  assert.equal(await rpc.call("eth_getCode", [NOBODY, "latest"]), "0x");
  assert.equal(await rpc.call("eth_getTransactionCount", [NOBODY, "pending"]), "0x0");
  assert.equal(await rpc.call("eth_estimateGas", [{ to: PROXY }]).catch((e) => e.rpc.code), -32601);
  assert.deepEqual(await rpc.batch([["eth_getCode", [PROXY, "latest"]], ["eth_getCode", [NOBODY, "latest"]]]), [PROXY_CODE, "0x"]);
  assert.deepEqual(received.map(methodsOf), [["eth_blockNumber", "eth_getCode"], ["eth_blockNumber", "eth_getTransactionCount"], ["eth_blockNumber", "eth_estimateGas"], ["eth_blockNumber", "eth_getCode", "eth_getCode"]]);
  // a block named by number, a receipt, the chain id: as they are
  received = [];
  await rpc.call("eth_getCode", [PROXY, hex(50)]);
  await rpc.call("eth_getTransactionReceipt", [TX]);
  await rpc.call("eth_chainId");
  assert.deepEqual(received.map(methodsOf), [["eth_getCode"], ["eth_getTransactionReceipt"], ["eth_chainId"]]);
  assert.deepEqual([guard.stats.headReads, guard.stats.askedAgain, guard.stats.lowestHead, rpc.counts.eth_blockNumber], [4, 0, 81, undefined]);
});

test("the deployer's guard: the head goes back below a receipt's block, the read is not believed, and nothing is sent after it", async () => {
  const rpc = rpcClient(url);
  const guard = rpc.setGuard(headGuard({ mark: 0, retries: GUARD_RETRIES, pauseMs: 1 }));
  guard.context = () => ({ text: "Nothing was sent for this step.", details: { step: "G7", sentForStep: false } });
  // a transaction of the run is mined in block 81: the receipt raises the mark
  node.receipts[TX] = receiptAt(81);
  assert.equal((await rpc.call("eth_getTransactionReceipt", [TX])).blockNumber, hex(81));
  assert.equal(guard.mark, 81);
  assert.equal(await rpc.call("eth_getCode", [NOBODY, "latest"]), "0x", "the node at the receipt's block is believed");
  // the next request lands on a backend that is at block 79. To it the next step's address is empty: the answer that
  // would have a deployer send the step again
  node.head = 79;
  received = [];
  const e = await refused(rpc.call("eth_getCode", [NOBODY, "latest"]), "NODE_BEHIND");
  assert.match(e.message, /the node is behind: its head is block 79, and this run holds a receipt from block 81\. Asked 6 times for eth_getCode at the head/);
  assert.match(e.message, /Nothing was sent for this step\.$/);
  assert.deepEqual(e.details, { head: 79, mark: 81, attempts: 6, methods: ["eth_getCode"], step: "G7", sentForStep: false });
  assert.equal(received.length, GUARD_RETRIES + 1);
  // the failure is final for this client: the transaction that would follow is refused before it is sent
  await refused(rpc.call("eth_sendRawTransaction", ["0x02f8"]), "NODE_BEHIND");
  await refused(rpc.call("eth_getTransactionCount", [NOBODY, "pending"]), "NODE_BEHIND");
  assert.deepEqual([node.sent.length, allCalls().some((c) => c.method === "eth_sendRawTransaction"), received.length], [0, false, GUARD_RETRIES + 1]);
});

test("the deployer's guard: a node that is behind once and then catches up is asked again, and the run goes on", async () => {
  const rpc = rpcClient(url);
  const guard = rpc.setGuard(headGuard({ mark: 81, pauseMs: 1 }));
  let behind = 2;
  node.answer = (c) => (c.method === "eth_blockNumber" && behind-- > 0 ? { result: hex(80) } : undefined);
  assert.equal(await rpc.call("eth_getCode", [PROXY, "latest"]), PROXY_CODE);
  assert.deepEqual([received.length, guard.stats.askedAgain, guard.stats.lowestHead, guard.failure], [3, 2, 80, null]);
  assert.equal(await rpc.call("eth_sendRawTransaction", ["0x02f8"]), keccak256("0x02f8"));
  assert.equal(node.sent.length, 1);
});

test("the deployer's guard: a node that does not say where its head is is not believed, and a mined transaction it shows raises the mark", async () => {
  const rpc = rpcClient(url);
  const guard = rpc.setGuard(headGuard({ mark: 0, retries: 1, pauseMs: 1 }));
  // a pending transaction the node shows in a block raises the mark as a receipt does
  node.answer = (c) => (c.method === "eth_getTransactionByHash" ? { result: { hash: TX, blockNumber: hex(60) } } : undefined);
  await rpc.call("eth_getTransactionByHash", [TX]);
  assert.equal(guard.mark, 60);
  node.answer = (c) => (c.method === "eth_blockNumber" ? { error: { code: -32601, message: "the method eth_blockNumber does not exist" } } : undefined);
  const e = await refused(rpc.call("eth_getBalance", [NOBODY, "latest"]), "NODE_BEHIND");
  assert.match(e.message, /it did not answer eth_blockNumber/);
  // an allow list without eth_blockNumber cannot carry the guard at all
  assert.throws(() => rpcClient(url, { allow: new Set(["eth_getCode"]) }).setGuard(headGuard()), /eth_blockNumber refused/);
});
