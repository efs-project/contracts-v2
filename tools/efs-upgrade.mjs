// SPDX-License-Identifier: MIT
// EFS upgrade: replace the code behind a deployed Realm's two proxies, through one activation.
//
// A Realm has two proxies (the ledger and the Type registry). The only way to change what is behind them is
// RealmController.activate(ActivationSet), sent by the controller's owner (docs/DESIGN.md §8.3). This command builds
// that call from a deployment manifest and the chain as it is now, creates the new code first, sends the activation,
// checks the result and writes a new manifest. It never touches the index, the Types, the readers or the gateway.
//
//   node tools/efs-upgrade.mjs --deployment FILE --rpc URL --chain-id N --swap LIST --out DIR [options]
//
//   --swap LIST   what to replace, separated by commas: ledger (LedgerCore), control (LedgerControl), ingress
//                 (LedgerIngress), apply (LedgerApply), registry (TypeRegistry); or `none` for an activation that
//                 replaces nothing (the next revision with the same code).
//
// What follows from what (the tool adds these itself and says so):
//   - LedgerControl holds the addresses of the ingress and the apply delegate, so a new ingress or a new apply
//     delegate needs a new LedgerControl;
//   - LedgerCore holds the addresses of all three, so a new one of any of them needs a new LedgerCore.
//   The Type registry stands alone.
//
// The new code comes from the artifact directory (on a network: only this checkout's committed artifacts/). Each
// contract is created through the deployment's CREATE2 factory, so its address follows from its code: code that is
// already live gives the live address, and the tool refuses ("nothing to swap"). `--salt` creates the same code at
// another address; that is how a swap is rehearsed before any fix exists.
//
// Every activation gives the Realm a new revision and a new execution set. A publication built for the old
// execution set is refused afterwards, so the SDK and the client need the manifest this command writes.
//
// Sends nothing with --dry-run (and needs no key). A run that stopped is run again with the same arguments: it first
// looks up each transaction the journal left as sent (mined, reverted, still pending, or unknown to the node) and
// records it, then a contract that is already there is not created again, and an activation that is already live is
// only checked. Once a transaction has gone out, every message that ends the run says so, with its hash. The reads
// that follow a mined transaction are made at the block of its receipt.
// The key: EFS_DEPLOY_KEY or --key-file, never the command line (the deploy tool's rule and its reader). On a
// rehearsal whose node answers a real network's chain id (a fork), only a public development key signs.
//
// Fees and gas limits are the deploy tool's (tools/efs-deploy.mjs feeReader and gasLimitFor), under the fee schedule
// the manifest records (`chain.feeSchedule`) unless --fee-schedule names another. On amsterdam (EIP-8037) a gas limit
// may be above the 2^24 cap, which bounds execution gas only: a contract creation's code deposit is state gas.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { concat, createPublicClient, custom, decodeErrorResult, decodeFunctionResult, defineChain, encodeFunctionData, formatEther, getAddress, getContractAddress, keccak256, pad, size, stringToHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ACTION, DEFAULT_ARTIFACTS, GAS_SCHEDULES, HOT_ABI_ID, IMPLEMENTATION_SLOT, UNITS, artifact, deployData, executionSet, filesDirectoryBody, keys, repoFile, root as REPO_ROOT, runtimeOf, toJSON, useArtifacts, validate } from "./deploy-plan.mjs";
import { COMMITTED_ARTIFACTS, DEFAULT_TX_GAS_CAP, EIP7825_CAP, LIVE_FLAG, REFERENCE_BY_SCHEDULE, estimateCapOf, feeLine, feeReader, gasLimitFor, isDevNode, isLoopback, isPublicDevAccount, isThrottled, readKey, readReference, realKeyOnFork, shownRpc, simulatedStateGas, stateGasOf, staticStateGas } from "./efs-deploy.mjs";
import { EXIT, FixtureError, rpcClient } from "./efs-fixture.mjs";

const ZERO = pad("0x", { size: 32 });
const fail = (code, message, exitCode = EXIT.FAILURE, details) => { throw new FixtureError(code, message, exitCode, details); };
const usage = (code, message) => fail(code, message, EXIT.USAGE);
const n = (x) => BigInt(x).toLocaleString("en-US");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const eth = (wei) => `${formatEther(BigInt(wei))} ETH`;

/** The units this command can replace, in creation order, with the contract each one is. */
export const SWAPPABLE = { ingress: "LedgerIngress", apply: "LedgerApply", control: "LedgerControl", ledger: "LedgerCore", registry: "TypeRegistry" };
const ORDER = Object.keys(SWAPPABLE);
/** The one network this command sends to (an RPC that is not a local anvil or Hardhat node). A rehearsal takes any
 *  chain id. */
export const UPGRADE_NETWORKS = { 11155111: "Sepolia" };
/** The step of the schedule's gas reference (tools/efs-deploy.mjs REFERENCE_BY_SCHEDULE: deploy/gas-amsterdam.json on
 *  amsterdam) that created each unit, for a figure where the node cannot estimate yet. */
const REFERENCE_STEP = { ingress: "G1", apply: "G2", control: "G2c", ledger: "G13", registry: "G14" };
const READ_METHODS = [
  "eth_chainId", "eth_blockNumber", "eth_getBlockByNumber", "eth_getCode", "eth_getBalance", "eth_getTransactionCount", "eth_getStorageAt", "eth_call", "eth_estimateGas", "eth_gasPrice",
  "eth_maxPriorityFeePerGas", "eth_getTransactionReceipt", "eth_getTransactionByHash", "web3_clientVersion", "debug_traceCall", "debug_traceTransaction",
];
const DEFAULTS = { gasMargin: 1.25, feeMultiplier: 2, receiptTimeout: 180, pollMs: 1000 };
/** How often a request the node refuses with its rate limit is asked again (after 2, 4, 6 and 8 polls' pause). */
const THROTTLE_RETRIES = 4;
/** A request's time limit (tools/efs-fixture.mjs rpcClient), in seconds. */
const REQUEST_TIMEOUT_S = 60;

/** The error, or one it wraps (viem wraps), that rpcClient marked as "the node did not answer". */
const unreachableIn = (e) => { for (let x = e; x; x = x.cause) if (x.transport) return x; return null; };
/** The error, or one it wraps, that is the node's rate limit (tools/efs-deploy.mjs isThrottled). */
const throttledIn = (e) => { for (let x = e; x; x = x.cause) if (isThrottled(x)) return x; return null; };
/** A node's failure in a few words: a timeout, a connection error's code, else the node's own message (under viem's
 *  wrappers), else the error's. */
const whyNot = (e) => {
  let answered = null;
  for (let x = e; x && !answered; x = x.cause) if (x.rpc) answered = x;
  const t = unreachableIn(e) ?? answered ?? e;
  if (t.name === "TimeoutError") return `no answer within ${REQUEST_TIMEOUT_S} s`;
  return String(t.cause?.code ?? t.rpc?.message ?? t.shortMessage ?? t.message).slice(0, 300);
};
/** What a run has sent so far, for every message that ends it: "nothing" is said only when it is true. */
function sentWords(ctx) {
  if (!ctx.sent.length) return "Nothing was sent by this run.";
  const last = ctx.sent.at(-1);
  return `This run sent ${ctx.sent.length} transaction(s); the last, ${last.what}, is ${last.hash}, and it may be mined. ${ctx.journalPath} has every one. Run the same command again: it first looks up each transaction the journal holds, then goes on from what the chain has.`;
}

/** What `--swap` asks for, and what follows from it. */
export function swapClosure(list) {
  const asked = String(list).split(",").map((s) => s.trim()).filter(Boolean);
  if (!asked.length) usage("BAD_OPTION", "--swap is empty: give none, or one or more of " + ORDER.join(", "));
  if (asked.includes("none") && asked.length > 1) usage("BAD_OPTION", "--swap none stands alone");
  const set = new Set(asked.filter((x) => x !== "none"));
  for (const x of set) if (!SWAPPABLE[x]) usage("BAD_OPTION", `--swap ${JSON.stringify(x)}: one of none, ${ORDER.join(", ")}`);
  const added = [];
  const add = (x, why) => { if (!set.has(x)) { set.add(x); added.push({ unit: x, why }); } };
  if (set.has("ingress") || set.has("apply")) add("control", "LedgerControl holds the addresses of the ingress and the apply delegate");
  if (set.has("ingress") || set.has("apply") || set.has("control")) add("ledger", "LedgerCore holds the addresses of the ingress, the apply delegate and LedgerControl");
  return { asked, units: ORDER.filter((x) => set.has(x)), added };
}

/** A JSON value as the ABI wants it: every integer a bigint. */
function revive(param, value) {
  if (param.type.endsWith("[]")) return value.map((v) => revive({ ...param, type: param.type.slice(0, -2) }, v));
  if (param.type === "tuple") return Object.fromEntries(param.components.map((c) => [c.name, revive(c, value[c.name])]));
  if (/^u?int\d*$/.test(param.type)) return BigInt(value);
  return value;
}

const art = (name) => artifact(name, { file: UNITS[name] ?? name });
/** The name and arguments of a revert, from every ABI that could have raised it. */
function revertName(data) {
  if (typeof data !== "string" || data.length < 10) return null;
  for (const name of ["RealmController", "LedgerControl", "LedgerCore", "TypeRegistry", "LedgerIngress", "LedgerApply"]) {
    try {
      const e = decodeErrorResult({ abi: art(name).abi, data });
      return `${e.errorName}(${(e.args ?? []).map(String).join(", ")})`;
    } catch { /* not this ABI's */ }
  }
  return `an error this tool cannot name (${data.slice(0, 10)})`;
}

/** Run an upgrade (the CLI's options in camelCase). Throws FixtureError {code, message, exitCode}; every failure after
 *  a transaction went out says so, with its hash. */
export async function upgrade(opts) {
  const ctx = { sent: [], journalPath: null };
  try { return await run(opts, ctx); } catch (e) {
    if (e instanceof FixtureError) throw e;
    // an error this tool does not handle at that point (a node's answer it cannot use, or a fault of its own): its
    // words, and what was sent
    const words = whyNot(e).split(String(opts.rpc)).join(shownRpc(opts.rpc));
    fail("FAILURE", `the run stopped on an error this command does not handle (${words}). ${sentWords(ctx)}`, EXIT.FAILURE, { stack: e.stack });
  }
}

async function run(opts, ctx) {
  const o = { ...opts };
  const log = o.log ?? (() => {});
  // ---- options, before anything is fetched ---------------------------------------------------------------------------
  for (const [k, flag] of [["deployment", "--deployment"], ["rpc", "--rpc (or the EFS_DEPLOY_RPC variable)"], ["chainId", "--chain-id"], ["swap", "--swap"]]) {
    if (o[k] === undefined || o[k] === null || o[k] === "") usage("USAGE", `${flag} is required`);
  }
  if (!o.dryRun && !o.out) usage("USAGE", "--out is required");
  let url;
  try { url = new URL(o.rpc); } catch { usage("BAD_OPTION", "--rpc is not a URL"); }
  if (!["http:", "https:"].includes(url.protocol)) usage("BAD_OPTION", `--rpc must be http or https (got ${url.protocol})`);
  if (url.username || url.password) usage("BAD_OPTION", "--rpc carries credentials (user:password@ before the host, not shown): give the endpoint without them");
  const chainId = Number(o.chainId);
  if (!Number.isSafeInteger(chainId) || chainId < 1) usage("BAD_OPTION", `--chain-id must be a positive integer (got ${JSON.stringify(o.chainId)})`);
  const salt = o.salt === undefined || o.salt === null ? ZERO : String(o.salt).toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(salt)) usage("BAD_OPTION", "--salt must be 0x + 64 hex digits");
  const number = (v, flag, fallback, min) => {
    if (v === undefined || v === null) return fallback;
    const x = Number(v);
    if (!Number.isFinite(x) || x < min) usage("BAD_OPTION", `${flag} must be a number ≥ ${min} (got ${JSON.stringify(v)})`);
    return x;
  };
  const gasMargin = number(o.gasMargin, "--gas-margin", DEFAULTS.gasMargin, 1);
  const feeMultiplier = number(o.feeMultiplier, "--fee-multiplier", DEFAULTS.feeMultiplier, 1);
  const receiptTimeout = number(o.receiptTimeout, "--receipt-timeout", DEFAULTS.receiptTimeout, 1) * 1000;
  const pollMs = number(o.pollMs, "--poll-ms", DEFAULTS.pollMs, 1);
  if (o.priorityFee !== undefined && o.priorityFee !== null && !/^\d+$/.test(String(o.priorityFee))) usage("BAD_OPTION", "--priority-fee takes wei, a whole number");
  const priorityFee = o.priorityFee === undefined || o.priorityFee === null ? null : BigInt(o.priorityFee);
  if (o.fixedBaseFee && priorityFee !== null) usage("BAD_OPTION", "--fixed-base-fee sends with no tip; it cannot be combined with --priority-fee");
  // --fixed-base-fee alone, or with the fee the operator believes the chain has, in wei (the deploy tool's option)
  let statedBaseFee = null;
  if (o.fixedBaseFee !== undefined && o.fixedBaseFee !== null && o.fixedBaseFee !== false && o.fixedBaseFee !== true) {
    if (!/^[0-9]+$/.test(String(o.fixedBaseFee))) usage("BAD_OPTION", `--fixed-base-fee takes no value or a fee in wei (got ${JSON.stringify(o.fixedBaseFee)})`);
    statedBaseFee = BigInt(o.fixedBaseFee);
  }
  if (o.feeSchedule !== undefined && o.feeSchedule !== null && !GAS_SCHEDULES[o.feeSchedule]) usage("BAD_OPTION", `--fee-schedule must be one of ${Object.keys(GAS_SCHEDULES).join(", ")} (got ${JSON.stringify(o.feeSchedule)})`);
  const swap = swapClosure(o.swap);
  if (!existsSync(o.deployment)) usage("BAD_OPTION", `--deployment ${o.deployment}: no such file`);
  const depPath = resolve(o.deployment);
  if (o.out && depPath === resolve(o.out, "efs-deployment.json")) usage("BAD_OPTION", "--out is the directory of --deployment: the new manifest would overwrite the one it was made from. Give another directory.");
  let dep;
  try { dep = JSON.parse(readFileSync(depPath, "utf8")); } catch (e) { usage("BAD_OPTION", `--deployment ${o.deployment} is not JSON (${e.message})`); }
  const schemaErrors = validate(dep, "efs-deployment-1.schema.json");
  if (schemaErrors.length) usage("BAD_OPTION", `--deployment ${o.deployment} is not a deployment manifest: ${schemaErrors.slice(0, 3).join("; ")}`);
  if (dep.chainId !== chainId) usage("BAD_OPTION", `--deployment describes chain ${dep.chainId}, --chain-id is ${chainId}`);
  // the fee schedule: the one the deployment was made under, unless --fee-schedule names another
  const feeSchedule = o.feeSchedule ?? dep.chain?.feeSchedule;
  if (!GAS_SCHEDULES[feeSchedule]) usage("BAD_OPTION", `--deployment records fee schedule ${JSON.stringify(dep.chain?.feeSchedule)}, which this command does not price: give --fee-schedule ${Object.keys(GAS_SCHEDULES).join(" or ")}`);
  const reservoir = GAS_SCHEDULES[feeSchedule].freshSlot.stateGas > 0;
  const txGasCap = o.txGasCap === undefined || o.txGasCap === null ? DEFAULT_TX_GAS_CAP[feeSchedule] ?? EIP7825_CAP : Math.floor(number(o.txGasCap, "--tx-gas-cap", 0, 21000));
  const txGasCapSource = o.txGasCap === undefined || o.txGasCap === null ? `the default for fee schedule ${feeSchedule}` : "--tx-gas-cap";

  // ---- the node: a rehearsal (a loopback anvil or Hardhat) or a network ------------------------------------------------
  const loopbackHost = isLoopback(o.rpc);
  // the rules for a network, checked before anything is fetched from a host that is not loopback, and again once a
  // loopback node has said what it is
  const networkRules = (whyNetwork, untouched) => {
    if (!o.dryRun && !o.live) fail("LIVE_NETWORK", `${shownRpc(o.rpc)} ${whyNetwork}: this would send transactions to a network. ${untouched} Rehearse on a local anvil first; to send for real, pass --${LIVE_FLAG}. --dry-run reads the chain and sends nothing.`, EXIT.USAGE);
    if (!UPGRADE_NETWORKS[chainId]) usage("BAD_OPTION", `--chain-id ${chainId} is refused on ${shownRpc(o.rpc)}, which ${whyNetwork}: this command sends to a network only on ${Object.entries(UPGRADE_NETWORKS).map(([id, name]) => `${name} (${id})`).join(", ")}. ${untouched}`);
  };
  if (!loopbackHost) networkRules("is not a loopback address", "Nothing was fetched or sent.");
  const rpc = rpcClient(o.rpc, { allow: new Set(o.dryRun ? READ_METHODS : [...READ_METHODS, "eth_sendRawTransaction"]), timeoutMs: REQUEST_TIMEOUT_S * 1000 });
  // one request: a node that does not answer ends the run, saying what this run has sent; a rate limit is asked again
  // a few times; any other error is the caller's
  const reach = async (f) => {
    for (let attempt = 0; ; attempt++) {
      try { return await f(); } catch (e) {
        if (e instanceof FixtureError) throw e;
        if (unreachableIn(e)) fail("NODE_UNREACHABLE", `the node at ${shownRpc(o.rpc)} did not answer (${whyNot(e)}). ${sentWords(ctx)}`);
        if (!throttledIn(e)) throw e;
        if (attempt >= THROTTLE_RETRIES) fail("RATE_LIMITED", `the node at ${shownRpc(o.rpc)} answered ${attempt + 1} times in a row with its rate limit (${whyNot(e)}). ${sentWords(ctx)}`);
        await sleep(pollMs * 2 * (attempt + 1));
      }
    }
  };
  const client = await reach(() => rpc.call("web3_clientVersion").catch((e) => { if (e.transport || isThrottled(e)) throw e; return null; }));
  const rehearsal = loopbackHost && isDevNode(client);
  const whyNetwork = rehearsal ? null : !loopbackHost ? "is not a loopback address"
    : `is a loopback address, but its node ${client ? `answers web3_clientVersion with ${JSON.stringify(String(client).slice(0, 80))}` : "does not answer web3_clientVersion"}, not as anvil or Hardhat, so it is treated as a network`;
  if (loopbackHost && !rehearsal) networkRules(whyNetwork, "Nothing was sent.");
  const seenChain = Number(await reach(() => rpc.call("eth_chainId")));
  if (seenChain !== chainId) fail("WRONG_CHAIN", `the node at ${shownRpc(o.rpc)} is chain ${seenChain}, --chain-id is ${chainId}. Nothing was sent.`, EXIT.MISMATCH);

  // ---- the artifacts: on a network only the committed set, each unit checked against release/release.json --------------
  let artifactsDir = o.artifacts ?? DEFAULT_ARTIFACTS;
  if (!rehearsal) {
    const chosen = o.artifacts ?? process.env.EFS_ARTIFACTS_DIR ?? "artifacts";
    if (resolve(REPO_ROOT, chosen) !== COMMITTED_ARTIFACTS) usage("BAD_OPTION", `${o.artifacts ? `--artifacts ${o.artifacts}` : `$EFS_ARTIFACTS_DIR (${chosen})`} is refused on ${shownRpc(o.rpc)}: an upgrade on a network is made only from this checkout's committed artifacts/ directory. Nothing was sent.`);
    artifactsDir = COMMITTED_ARTIFACTS;
  }
  let source;
  try { source = useArtifacts(artifactsDir); } catch (e) { fail("ARTIFACTS", `the artifacts cannot be read: ${e.message}`); }
  if (!rehearsal && !(source.mode === "release" && source.checkedAgainstRelease && source.repoRoot === REPO_ROOT)) fail("ARTIFACTS", `${source.dir} was read as ${source.mode} artifacts${source.checkedAgainstRelease ? "" : " not checked against release/release.json"}; an upgrade on a network needs this checkout's committed artifacts/. Nothing was sent.`);
  const releasePath = join(REPO_ROOT, "release/release.json");
  // the release digest as a deployment manifest records it: sha256 of release/release.json
  const releaseDigest = existsSync(releasePath) ? `0x${createHash("sha256").update(readFileSync(releasePath)).digest("hex")}` : null;

  const chain = defineChain({ id: chainId, name: `efs-upgrade-${chainId}`, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [o.rpc] } } });
  const pub = createPublicClient({ chain, transport: custom({ request: ({ method, params }) => rpc.call(method, params) }, { retryCount: 0 }), pollingInterval: pollMs });
  // `at`: a block number (a bigint) to read at; else the latest block
  const atBlock = (at) => (at === undefined || at === null ? {} : { blockNumber: BigInt(at) });
  const read = (address, name, functionName, args = [], at = null) => reach(() => pub.readContract({ address, abi: art(name).abi, functionName, args, ...atBlock(at) }));
  const codeAt = async (address, at = null) => (await reach(() => pub.getCode({ address, ...atBlock(at) }))) ?? "0x";
  const slot = async (address, s, at = null) => getAddress(`0x${(await reach(() => pub.getStorageAt({ address, slot: s, ...atBlock(at) }))).slice(26)}`);
  // a read straight after a mined transaction, at the block of its receipt: a node behind a load balancer can answer
  // from a backend that has not reached that block yet, with an error ("header not found") or with what it has. Such
  // a read is asked again for up to `lagMs`; then the run stops, saying what is known.
  const lagMs = Math.min(30_000, receiptTimeout);
  const settled = async (what, block, f, { done = () => true } = {}) => {
    let last = null;
    let lastError = null;
    for (const t0 = Date.now(); ;) {
      try { last = await f(); lastError = null; if (done(last)) return last; } catch (e) {
        if (e instanceof FixtureError) throw e;
        lastError = e;
      }
      if (Date.now() - t0 >= lagMs) {
        if (lastError) fail("NODE_LAGS", `${what}: the node does not serve ${block === null ? "the latest block" : `block ${block}, the block of the receipt,`} after ${Math.round(lagMs / 1000)} s (${whyNot(lastError)}). A node behind a load balancer can answer from a backend that is behind. ${sentWords(ctx)}`);
        return last;
      }
      await sleep(pollMs);
    }
  };

  // ---- an earlier run's journal: what became of each transaction it left as sent ----------------------------------------
  // looked up before the chain is read, so that the plan starts from what the chain has after them
  const mined = (t, r) => Object.assign(t, { status: BigInt(r.status) === 1n ? "success" : "reverted", blockNumber: Number(r.blockNumber), gasUsed: Number(BigInt(r.gasUsed)), effectiveGasPrice: r.effectiveGasPrice ? BigInt(r.effectiveGasPrice).toString() : null });
  ctx.journalPath = o.out ? join(o.out, "upgrade-journal.json") : null;
  if (!o.dryRun && ctx.journalPath && existsSync(ctx.journalPath)) {
    let old;
    try { old = JSON.parse(readFileSync(ctx.journalPath, "utf8")); } catch (e) { fail("OUT_IN_USE", `${ctx.journalPath} is not a journal this command can read (${e.message}). Give an empty --out. Nothing was sent.`, EXIT.CONFLICT); }
    if (old.chainId === chainId && same(old.ledger, dep.ledger)) {
      // every transaction of a journal is the controller owner's (the run refuses any other signer)
      let signer = null;
      for (const t of (old.transactions ?? []).filter((x) => x.status === "sent" || x.status === "unknown")) {
        for (const t0 = Date.now(); ;) {
          const r = await reach(() => rpc.call("eth_getTransactionReceipt", [t.hash]));
          if (r && r.blockNumber) {
            mined(t, r);
            delete t.note;
            log(`efs-upgrade: an earlier run's ${t.what} (${t.hash}) was mined in block ${t.blockNumber}: ${t.status}`);
            break;
          }
          const inPool = await reach(() => rpc.call("eth_getTransactionByHash", [t.hash]));
          if (!inPool) {
            // not known to this node: dropped, or never arrived. The next transaction of this run takes the first
            // unused nonce, so if that is still this one's, at most one of the two can ever be mined.
            signer ??= getAddress(await read(getAddress(dep.controller.address), "RealmController", "owner"));
            const used = Number(await reach(() => rpc.call("eth_getTransactionCount", [signer, "latest"])));
            t.status = "unknown";
            t.note = used > t.nonce
              ? `not known to the node, and nonce ${t.nonce} is used: by another transaction, or by this one on a node that does not serve its receipt`
              : `not known to the node (dropped, or it never arrived), and nonce ${t.nonce} is not used yet: a transaction of a later run takes that nonce, so at most one of them can be mined`;
            log(`efs-upgrade: an earlier run's ${t.what} (${t.hash}) is ${t.note}`);
            break;
          }
          if (Date.now() - t0 > receiptTimeout) {
            writeFileSync(ctx.journalPath, toJSON(old));
            fail("NOT_MINED", `an earlier run's ${t.what}, ${t.hash}, is still waiting to be mined after ${receiptTimeout / 1000} s (the node knows it${inPool.blockNumber ? `, in block ${Number(inPool.blockNumber)}, but serves no receipt for it yet` : ""}). Nothing was sent by this run. Run the same command again: it waits for that transaction first.`);
          }
          await sleep(pollMs);
        }
      }
      writeFileSync(ctx.journalPath, toJSON(old));
    }
  }

  // ---- the Realm as the manifest describes it, and as the chain has it --------------------------------------------------
  const ledger = getAddress(dep.ledger);
  const registry = getAddress(dep.registry);
  const controller = getAddress(dep.controller.address);
  const factory = getAddress(dep.factory.address);
  const reads = getAddress(dep.readers.ledgerReads);
  for (const [what, address] of [["the ledger proxy", ledger], ["the Type registry proxy", registry], ["the controller", controller], ["the CREATE2 factory", factory], ["LedgerReads", reads]]) {
    if ((await codeAt(address)) === "0x") fail("STATE_MISMATCH", `${what} of the manifest (${address}) holds no code on chain ${chainId}: this manifest is not a deployment on this chain. Nothing was sent.`, EXIT.MISMATCH);
  }
  const setParam = art("RealmController").abi.find((x) => x.type === "function" && x.name === "activate").inputs[0];
  const liveSet = revive(setParam, dep.activation.set);
  if (!same(executionSet(liveSet, ledger), dep.activation.executionSet)) fail("STATE_MISMATCH", `the manifest's activation set does not give its own execution set (${dep.activation.executionSet}): the manifest was edited, or it was written by another release line. Nothing was sent.`, EXIT.MISMATCH);
  const describe = (at = null) => read(reads, "LedgerReads", "describe", [ledger], at);
  const before = await describe();
  const layoutId = JSON.parse(readFileSync(repoFile("vectors/layout.json"), "utf8")).layoutId;
  if (!same(layoutId, before.layoutId)) fail("LAYOUT_CHANGED", `the artifacts are built for storage layout ${layoutId}, and the Realm has ${before.layoutId}. A layout change replaces every contract that reads the ledger's storage (readers, facets, the index decoder) and is outside this command. Nothing was sent.`);
  if (!same(HOT_ABI_ID, before.hotAbiId)) fail("HOT_ABI_CHANGED", `the artifacts have hot ABI ${HOT_ABI_ID}, and the Realm has ${before.hotAbiId}. The index is built for one hot ABI, so this needs a new index generation and is outside this command. Nothing was sent.`);
  const liveRevision = Number(before.revision);
  const manifestRevision = Number(dep.activation.revision);
  const newRevision = manifestRevision + 1;
  if (before.frozen) fail("FROZEN", "the Realm is frozen: its controller is gone and nothing can be activated. Nothing was sent.");
  if (await read(controller, "RealmController", "retired")) fail("RETIRED", `the controller ${controller} is retired (the Realm moved to a successor): use the successor's manifest. Nothing was sent.`);
  const owner = getAddress(await read(controller, "RealmController", "owner"));
  // `live`: the five units as the manifest has them, the state this upgrade starts from (a run that is repeated after
  // its activation still plans from there, and then finds the chain one revision on). `onChain`: what the chain has now.
  const onChain = { ingress: getAddress(before.ingress), apply: getAddress(before.applyDelegate), control: getAddress(await read(ledger, "LedgerCore", "CONTROL")), ledger: getAddress(before.ledgerImpl), registry: getAddress(before.registryImpl) };
  const live = {};
  for (const unit of ORDER) {
    const address = dep.contracts[SWAPPABLE[unit]]?.address;
    if (!address) usage("BAD_OPTION", `--deployment ${o.deployment} names no ${SWAPPABLE[unit]}`);
    live[unit] = getAddress(address);
    if ((await codeAt(live[unit])) === "0x") fail("STATE_MISMATCH", `${SWAPPABLE[unit]} of the manifest (${live[unit]}) holds no code on chain ${chainId}. Nothing was sent.`, EXIT.MISMATCH);
  }

  // ---- the signer -------------------------------------------------------------------------------------------------------
  const key = o.dryRun ? readKey({ keyFile: o.keyFile, env: o.env ?? process.env, optional: true }) : readKey({ keyFile: o.keyFile, env: o.env ?? process.env });
  const account = key === null ? null : privateKeyToAccount(key);
  // a rehearsal that answers a real network's chain id (a fork): only a public key signs there
  const forkKey = realKeyOnFork({ rehearsal, chainId, address: account?.address, rpc: o.rpc });
  if (forkKey) fail("REAL_KEY_ON_FORK", forkKey, EXIT.USAGE);
  if (account && !same(account.address, owner)) fail("OWNER", `the signing key's address ${account.address} is not the controller's owner (${owner}): only the owner can activate. Nothing was sent.`, EXIT.MISMATCH);
  if (account && !rehearsal && isPublicDevAccount(account.address)) fail("PUBLIC_KEY", `the signing key is one of the public anvil/hardhat accounts (${account.address}); it is refused on a network. Nothing was sent.`, EXIT.USAGE);
  const sender = owner;

  // ---- the new units: initcode, address and runtime, in creation order ---------------------------------------------------
  const store = getAddress(await read(registry, "TypeRegistry", "DESCRIPTOR_STORE"));
  const signatureStore = getAddress(await read(live.ingress, "LedgerIngress", "SIGNATURE_STORE"));
  const chainHash = async (address) => keccak256(await codeAt(address));
  const hashes = {};
  for (const unit of ORDER) hashes[unit] = await chainHash(live[unit]);
  const next = { ...live };
  const nextHash = { ...hashes };
  const shape = {
    ingress: () => ({ args: [signatureStore], immutables: (self) => ({ SELF: self, SIGNATURE_STORE: signatureStore }) }),
    apply: () => ({ args: [], immutables: (self) => ({ SELF: self }) }),
    control: () => ({ args: [next.ingress, next.apply, ZERO], immutables: (self) => ({ SELF: self, INGRESS: next.ingress, INGRESS_CODEHASH: nextHash.ingress, APPLY: next.apply, APPLY_CODEHASH: nextHash.apply, PREDECESSOR_LAYOUT_ID: ZERO }) }),
    ledger: () => ({ args: [next.ingress, next.apply, next.control, HOT_ABI_ID], immutables: () => ({ INGRESS: next.ingress, INGRESS_CODEHASH: nextHash.ingress, APPLY: next.apply, APPLY_CODEHASH: nextHash.apply, CONTROL: next.control, CONTROL_CODEHASH: nextHash.control, HOT_ABI_ID }) }),
    registry: () => ({ args: [store], immutables: () => ({ DESCRIPTOR_STORE: store }) }),
  };
  // what the artifacts would put at each live address: a unit whose code differs and is not swapped is worth a line
  const drift = {};
  for (const unit of ORDER) {
    const s = shape[unit]();
    let wouldBe;
    try { wouldBe = keccak256(runtimeOf(SWAPPABLE[unit], s.immutables(live[unit]))); } catch (e) { fail("ARTIFACTS", `${SWAPPABLE[unit]}: ${e.message}`); }
    drift[unit] = !same(wouldBe, hashes[unit]);
  }
  const units = [];
  for (const unit of swap.units) {
    const name = SWAPPABLE[unit];
    const s = shape[unit]();
    const initcode = deployData(name, s.args);
    const address = getContractAddress({ opcode: "CREATE2", from: factory, salt, bytecode: initcode });
    if (same(address, live[unit])) {
      fail("NOTHING_TO_SWAP", `${name}: the artifacts give exactly the code that is live at ${live[unit]}, so there is nothing to swap. A fix changes the code, and with it the address. (To rehearse a swap of the same code, give --salt 0x… : the same code at another address.) Nothing was sent.`, EXIT.USAGE);
    }
    const runtime = runtimeOf(name, s.immutables(address));
    const runtimeCodehash = keccak256(runtime);
    const onChain = await codeAt(address);
    if (onChain !== "0x" && !same(onChain, runtime)) fail("CODE_MISMATCH", `${name}: ${address} already holds code, and it is not the code these artifacts create there. Nothing was sent.`, EXIT.MISMATCH);
    units.push({ unit, contract: name, address, replaces: live[unit], salt, initcodeHash: keccak256(initcode), initcodeBytes: size(initcode), runtimeCodehash, runtimeBytes: size(runtime), runtime, data: concat([salt, initcode]), created: onChain !== "0x" });
    next[unit] = address;
    nextHash[unit] = runtimeCodehash;
  }

  // ---- the activation set: the live one with the next revision and the new components ---------------------------------
  const setJson = structuredClone(dep.activation.set);
  setJson.revision = newRevision;
  Object.assign(setJson.components, {
    ledgerImpl: next.ledger, ledgerImplCodehash: nextHash.ledger, registryImpl: next.registry, registryImplCodehash: nextHash.registry,
    ingress: next.ingress, ingressCodehash: nextHash.ingress, applyDelegate: next.apply, applyCodehash: nextHash.apply,
  });
  setJson.migrationScope = [];
  setJson.migration = "0x";
  setJson.expectedExecutionSet = ZERO;
  const set = revive(setParam, setJson);
  set.expectedExecutionSet = setJson.expectedExecutionSet = executionSet(set, ledger);
  const activateData = encodeFunctionData({ abi: art("RealmController").abi, functionName: "activate", args: [set] });

  // ---- where the chain stands: before the activation, or already after it -----------------------------------------------
  const activated = liveRevision === newRevision && same(before.executionSet, set.expectedExecutionSet);
  if (!activated) {
    if (liveRevision !== manifestRevision || !same(before.executionSet, dep.activation.executionSet)) {
      fail("STATE_MISMATCH", `the manifest describes revision ${manifestRevision} (execution set ${dep.activation.executionSet}); the chain is at revision ${liveRevision} (${before.executionSet}). The manifest is not the Realm's live state: use the manifest of the last upgrade. Nothing was sent.`, EXIT.MISMATCH);
    }
    for (const unit of ORDER) if (!same(onChain[unit], live[unit])) fail("STATE_MISMATCH", `${SWAPPABLE[unit]}: the manifest names ${live[unit]}, the chain has ${onChain[unit]}. Nothing was sent.`, EXIT.MISMATCH);
    if (Number(before.phase) !== 0) fail("NOT_IDLE", "the ledger is not idle (a publication or a build is running). Nothing was sent.");
  }

  log(`efs-upgrade: chain ${chainId}${UPGRADE_NETWORKS[chainId] ? ` (${UPGRADE_NETWORKS[chainId]})` : ""} at ${shownRpc(o.rpc)}${client ? ` (${client})` : ""}${rehearsal ? ", a rehearsal" : ""}`);
  log(`efs-upgrade: ledger ${ledger}, controller ${controller}, owner ${owner}${account ? "" : " (no key: a dry run)"}`);
  log(`efs-upgrade: revision ${manifestRevision} → ${newRevision}; swap: ${swap.units.length ? swap.units.map((u) => SWAPPABLE[u]).join(", ") : "nothing (the same code, the next revision)"}`);
  for (const a of swap.added) log(`efs-upgrade:   ${SWAPPABLE[a.unit]} is added: ${a.why}`);
  for (const unit of ORDER) if (drift[unit] && !swap.units.includes(unit)) log(`efs-upgrade:   note: the artifacts' ${SWAPPABLE[unit]} is not the code live at ${live[unit]}, and it is not being swapped`);
  for (const unit of swap.units) if (!drift[unit]) log(`efs-upgrade:   note: ${SWAPPABLE[unit]} is the same code as the live one${salt === ZERO ? "" : ", at another address (--salt)"}${swap.asked.includes(unit) ? "" : "; only what it points at changes"}`);

  // ---- fees and gas: the deploy tool's rules (tools/efs-deploy.mjs feeReader, gasLimitFor) ------------------------------
  const fees = await reach(() => feeReader(rpc, { rpc: o.rpc, rehearsal, whyNetwork, fixedBaseFee: !!o.fixedBaseFee, statedBaseFee, priorityFee, feeMultiplier }));
  const fee = fees.start;
  const blockGasLimit = fees.first.gasLimit;
  const schedule = GAS_SCHEDULES[feeSchedule];
  const referencePath = join(REPO_ROOT, REFERENCE_BY_SCHEDULE[feeSchedule] ?? REFERENCE_BY_SCHEDULE.prague);
  let reference = {};
  try { if (existsSync(referencePath)) reference = Object.fromEntries(readReference(referencePath, null).steps); } catch { /* no per-step figures: estimates only */ }
  const referenceName = referencePath.split("/").slice(-2).join("/");
  // a rate limit is asked again (reach), and is never taken for a revert or a cap
  const estimate = async (call, overrides) => {
    try { return { gas: Number(BigInt(await reach(() => rpc.call("eth_estimateGas", overrides ? [call, "latest", overrides] : [call, "latest"])))), error: null, cap: null }; } catch (e) {
      if (e instanceof FixtureError) throw e;
      return { gas: null, error: e.rpc?.data ? revertName(typeof e.rpc.data === "string" ? e.rpc.data : e.rpc.data?.data) : e.rpc?.message ?? e.message, cap: estimateCapOf(e) };
    }
  };
  // the state gas of one step on a reservoir schedule: the node's simulation where it serves debug_traceCall, else a
  // creation's account and code deposit (a lower bound, so the execution part read from an estimate is never too
  // small), else none (the whole estimate counts as execution gas)
  const stateOf = async (u, call) => {
    if (!reservoir) return null;
    const simulated = call ? await reach(() => simulatedStateGas(rpc, call, schedule)) : null;
    if (simulated) return simulated;
    return u ? staticStateGas({ kind: "CREATE2", runtimeBytes: u.runtimeBytes }, schedule) : { stateGas: 0, basis: "none known: all of it counted as execution gas" };
  };
  // a first figure for every step: the node's estimate when it can give one (a contract whose constructor reads a
  // contract that does not exist yet cannot be estimated before that one is created; a node that takes a state
  // override can still estimate the activation), else the deployment's reference for the same contract
  const pendingCode = Object.fromEntries(units.filter((u) => !u.created).map((u) => [u.address, { code: u.runtime }]));
  const rows = [];
  for (const u of units) {
    if (u.created) { rows.push({ id: u.unit, what: `create ${u.contract}`, address: u.address, gas: 0, basis: "already created" }); continue; }
    const overrides = Object.fromEntries(Object.entries(pendingCode).filter(([a]) => a !== u.address));
    const first = await estimate({ from: sender, to: factory, data: u.data }, Object.keys(overrides).length ? overrides : null);
    const ref = reference[REFERENCE_STEP[u.unit]] ?? null;
    const st = await stateOf(u, null);
    rows.push({ id: u.unit, what: `create ${u.contract}`, address: u.address, gas: first.gas ?? ref, basis: first.gas !== null ? "eth_estimateGas" : ref !== null ? `the deployment's reference (${referenceName} ${REFERENCE_STEP[u.unit]})` : "unknown", ...(st ? { stateGas: st.stateGas, stateBasis: st.basis } : {}) });
  }
  if (activated) rows.push({ id: "activate", what: `activate revision ${newRevision}`, address: controller, gas: 0, basis: "already live" });
  else {
    const call = { from: sender, to: controller, data: activateData };
    const first = await estimate(call, Object.keys(pendingCode).length ? pendingCode : null);
    if (first.gas === null && !Object.keys(pendingCode).length) fail("ACTIVATION_WOULD_REVERT", `the activation would revert: ${first.error}. Nothing was sent by this run.`);
    const ref = reference.G20b ?? null;
    const st = await stateOf(null, Object.keys(pendingCode).length ? null : call);
    rows.push({ id: "activate", what: `activate revision ${newRevision}`, address: controller, gas: first.gas ?? ref, basis: first.gas !== null ? "eth_estimateGas" : ref !== null ? `the deployment's reference (${referenceName} G20b: an activation that replaces nothing; a swap costs a little more)` : "unknown", ...(st ? { stateGas: st.stateGas, stateBasis: st.basis } : {}) });
  }
  // each step's gas limit as it would be signed now, and a step that cannot fit one transaction, before anything is sent
  const overCap = [];
  for (const r of rows) {
    if (!r.gas) continue;
    const limit = gasLimitFor({ reservoir, cap: txGasCap, blockGasLimit, estimate: r.gas, margin: gasMargin, state: r.stateGas ?? null });
    if (limit.ok) Object.assign(r, { gasLimit: Number(limit.gas), limitRule: limit.rule });
    else overCap.push({ id: r.id, what: r.what, detail: limit.detail });
  }
  const totalGas = rows.reduce((s, r) => s + (r.gas ?? 0), 0);
  const expectedWei = BigInt(totalGas) * fee.expected;
  // the balance the run asks for: the estimate × the margin at the most a transaction offers, and at least what each
  // transaction's funds check needs at its turn (its gas limit × maxFeePerGas, after the steps before it were paid)
  let requiredGas = BigInt(Math.ceil(totalGas * gasMargin));
  let paid = 0n;
  for (const r of rows) {
    if (!r.gas) continue;
    const need = paid + BigInt(r.gasLimit ?? r.gas);
    if (need > requiredGas) requiredGas = need;
    paid += BigInt(r.gas);
  }
  const requiredWei = requiredGas * fee.ceiling;
  const balance = BigInt(await reach(() => rpc.call("eth_getBalance", [sender, "latest"])));
  log(`efs-upgrade: fee schedule ${feeSchedule}; gas limits: ${reservoir ? `the EIP-8037 state-gas reservoir: the ${n(txGasCap)} cap (${txGasCapSource}) bounds execution gas only; a limit may be above it, at most the block gas limit ${n(blockGasLimit)}` : `each limit is eth_estimateGas × ${gasMargin}, at most ${n(txGasCap < Number(blockGasLimit) ? txGasCap : blockGasLimit)} (${txGasCapSource}, and the block gas limit ${n(blockGasLimit)}); a step whose estimate is above it is not sent`}`);
  log(`efs-upgrade: fee ${feeLine(fee)} (tip from ${fees.tipSource})`);
  for (const r of rows) log(`  ${r.id.padEnd(9)} ${r.what.padEnd(26)} ${r.address} ${r.gas === null ? "(no estimate)".padStart(11) : n(r.gas).padStart(11)} gas${r.gasLimit ? `, limit ${n(r.gasLimit)}` : ""} (${r.basis})`);
  log(`efs-upgrade: about ${n(totalGas)} gas, ${eth(expectedWei)} at ${fee.expected} wei per gas (${fee.mode}); the run asks for a balance of ${eth(requiredWei)}; the owner has ${eth(balance)}`);
  const wouldStop = [];
  if (overCap.length) {
    const message = `${overCap.length} step(s) cannot fit one transaction: ${overCap.map((x) => `${x.what}: ${x.detail}`).join("; ")}${reservoir ? "" : ` (--tx-gas-cap ${n(txGasCap)}: ${txGasCapSource})`}. Each would be refused at its turn, after the steps before it were paid for, so the run does not start.`;
    if (!o.dryRun) fail("GAS_CAP", `${message} Nothing was sent.`, EXIT.FAILURE, { steps: overCap, cap: txGasCap, blockGasLimit: blockGasLimit.toString() });
    log(`efs-upgrade: WOULD STOP: ${message}`);
    wouldStop.push("GAS_CAP");
  }
  if (!activated && balance < requiredWei) {
    if (o.dryRun) { log(`efs-upgrade: WOULD STOP: the owner has ${eth(balance)}; this run asks for ${eth(requiredWei)}`); wouldStop.push("BALANCE"); }
  }
  const summary = {
    rpc: shownRpc(o.rpc), rehearsal, client, chainId, ledger, controller, owner, factory, salt, artifacts: source.dir, artifactsMode: source.mode, releaseDigest,
    feeSchedule, gasLimitRule: reservoir ? "reservoir" : "capped", txGasCap, txGasCapSource, blockGasLimit: Number(blockGasLimit), fee: { mode: fee.mode, line: feeLine(fee), tipSource: fees.tipSource },
    fromRevision: manifestRevision, toRevision: newRevision, fromExecutionSet: dep.activation.executionSet, toExecutionSet: set.expectedExecutionSet,
    swap: { asked: swap.asked, units: swap.units.map((u) => SWAPPABLE[u]), added: swap.added.map((a) => SWAPPABLE[a.unit]) },
    notSwappedButDifferent: ORDER.filter((u) => drift[u] && !swap.units.includes(u)).map((u) => SWAPPABLE[u]),
    units: units.map(({ runtime, data, ...u }) => u), estimate: { steps: rows, gas: totalGas, costWei: expectedWei.toString(), requiredBalanceWei: requiredWei.toString(), feePerGasWei: fee.expected.toString(), feeMode: fee.mode, reference: existsSync(referencePath) ? referenceName : null },
    balanceWei: balance.toString(), alreadyActivated: activated, wouldStop,
  };
  if (o.dryRun) {
    log("efs-upgrade: dry run: nothing was sent");
    return { ok: true, dryRun: true, sent: 0, ...summary };
  }
  if (!activated && balance < requiredWei) fail("BALANCE", `the owner ${owner} has ${eth(balance)}; this run asks for ${eth(requiredWei)} (the estimate × ${gasMargin}, and at least each transaction's gas limit after the ones before it, at ${fee.ceiling} wei per gas, the most a transaction offers). Nothing was sent.`);

  // ---- the journal: one per --out, for one upgrade ------------------------------------------------------------------------
  mkdirSync(o.out, { recursive: true });
  const journalPath = ctx.journalPath;
  let journal = { schema: "efs-upgrade-journal/1", chainId, ledger, toRevision: newRevision, toExecutionSet: set.expectedExecutionSet, transactions: [] };
  if (existsSync(journalPath)) {
    const old = JSON.parse(readFileSync(journalPath, "utf8"));
    if (old.chainId !== chainId || !same(old.ledger, ledger) || !same(old.toExecutionSet, set.expectedExecutionSet)) fail("OUT_IN_USE", `${journalPath} is the journal of another upgrade (to execution set ${old.toExecutionSet}). Give an empty --out. Nothing was sent.`, EXIT.CONFLICT);
    journal = old;
  }
  const save = () => writeFileSync(journalPath, toJSON(journal));
  save();
  // nothing of this account may be waiting: a transaction an earlier run sent is given time to be mined first
  const counts = async () => [Number(await reach(() => rpc.call("eth_getTransactionCount", [sender, "latest"]))), Number(await reach(() => rpc.call("eth_getTransactionCount", [sender, "pending"])))];
  for (const t0 = Date.now(); ;) {
    const [latest, pending] = await counts();
    if (pending <= latest) break;
    if (Date.now() - t0 > receiptTimeout) fail("PENDING", `the owner ${owner} has ${pending - latest} transaction(s) waiting to be mined. Nothing was sent by this run. Run the same command again when they are mined.`);
    await sleep(pollMs);
  }
  // the receipt of a transaction this run sent. A node that drops out and comes back, or answers with its rate limit,
  // is asked again; one that does not answer for `lagMs` in a row ends the run (NODE_UNREACHABLE), and one that answers
  // with no receipt until --receipt-timeout ends it as NOT_MINED. Both say the transaction went out.
  const receiptOf = async (hash, what) => {
    let downSince = null;
    let lastError = null;
    for (const t0 = Date.now(); ;) {
      try {
        const r = await rpc.call("eth_getTransactionReceipt", [hash]);
        downSince = null;
        if (r && r.blockNumber) return r;
      } catch (e) {
        lastError = whyNot(e);
        if (e.transport) {
          downSince ??= Date.now();
          if (Date.now() - downSince >= lagMs) fail("NODE_UNREACHABLE", `${what}: the node at ${shownRpc(o.rpc)} has not answered for ${Math.round((Date.now() - downSince) / 1000)} s (${lastError}) while this run waited for the receipt of ${hash}. ${sentWords(ctx)}`);
        }
      }
      if (Date.now() - t0 > receiptTimeout) fail("NOT_MINED", `${what}: ${hash} was sent and has no receipt after ${receiptTimeout / 1000} s${lastError ? ` (the node's last error: ${lastError})` : ""}. It is in ${journalPath}. Run the same command again: it waits for a transaction that is still pending, and goes on from what the chain has.`);
      await sleep(pollMs);
    }
  };
  let sent = 0;
  const send = async (id, what, to, data, u = null) => {
    const call = { from: sender, to, data };
    const est = await estimate(call);
    if (est.gas === null && est.cap !== null) fail("ESTIMATE_CAP", `${what} was not sent: the node refuses to estimate it (${est.error}): it caps eth_estimateGas below what this step needs. Run the same command again against an endpoint of chain ${chainId} without the cap.${sent ? ` ${sent} transaction(s) of this run were mined before it; the run goes on from what the chain has.` : ""}`);
    if (est.gas === null) fail("WOULD_REVERT", `${what} would revert: ${est.error}. It was not sent.${sent ? ` ${sent} transaction(s) of this run were mined before it; run the same command again once the cause is removed.` : ""}`);
    const st = await stateOf(u, call);
    const { block, fee: feeNow } = await reach(() => fees.now());
    const limit = gasLimitFor({ reservoir, cap: txGasCap, blockGasLimit: block.gasLimit, estimate: est.gas, margin: gasMargin, state: st?.stateGas ?? null });
    if (!limit.ok) fail("GAS_CAP", `${what} was not sent: ${limit.detail}${reservoir ? "" : ` (--tx-gas-cap ${n(txGasCap)}: ${txGasCapSource})`}; block gas limit ${n(block.gasLimit)}. It cannot fit one transaction.`);
    const gas = limit.gas;
    const have = BigInt(await reach(() => rpc.call("eth_getBalance", [sender, "latest"])));
    if (have < gas * feeNow.ceiling) fail("BALANCE", `${what} was not sent: a transaction of ${n(gas)} gas offering ${feeNow.ceiling} wei a gas needs ${eth(gas * feeNow.ceiling)}; the owner holds ${eth(have)}. Fund ${owner} and run the same command again.`);
    const nonce = Number(await reach(() => rpc.call("eth_getTransactionCount", [sender, "latest"])));
    const raw = await account.signTransaction({ chainId, to, data, value: 0n, gas, nonce, ...feeNow.tx });
    const hash = keccak256(raw);
    const entry = { id, what, hash, nonce, gasLimit: gas.toString(), gasLimitRule: limit.rule, estimate: est.gas, ...(st ? { plannedStateGas: st.stateGas, plannedStateBasis: st.basis } : {}), maxFeePerGas: (feeNow.tx.maxFeePerGas ?? feeNow.tx.gasPrice).toString(), status: "sent" };
    journal.transactions.push(entry);
    save();
    try { await rpc.call("eth_sendRawTransaction", [raw]); } catch (e) {
      if (e.transport) fail("NODE_UNREACHABLE", `${what}: the node did not answer eth_sendRawTransaction (${whyNot(e)}); ${hash} may or may not have reached it. It is in ${journalPath}. Run the same command again: it looks that transaction up first.`);
      const words = e.rpc?.message ?? e.message;
      // the node holds it already (an answer to the same bytes sent twice): it is out, and is waited for like any other
      if (/already known|already imported|known transaction/i.test(words)) log(`efs-upgrade: ${what}: the node already holds ${hash} (${words}); waiting for its receipt`);
      else {
        entry.status = "refused";
        entry.error = words;
        save();
        // the node refused these bytes. Another transaction of the owner may hold the nonce ("nonce too low", "replacement
        // transaction underpriced"): an earlier run's, still pending or just mined, or one sent from elsewhere
        const nonceTaken = /nonce too low|replacement|already used|nonce.*(used|taken)/i.test(words);
        fail("SEND_REFUSED", `${what}: the node refused ${hash} (${words}), so this transaction is not in its pool.${nonceTaken ? ` The node says nonce ${nonce} of ${owner} is held by another transaction: an earlier run's, still pending or just mined, or one sent from elsewhere.` : ""} ${sentWords(ctx)}${ctx.sent.length ? "" : " Run the same command again: it reads the chain and the journal first, and goes on from what the chain has."}`);
      }
    }
    sent++;
    ctx.sent.push({ what, hash });
    const r = await receiptOf(hash, what);
    mined(entry, r);
    entry.effectiveGasPrice ??= fee.expected.toString();
    // on a reservoir schedule: the state gas it drew, from the node's state diff where it serves one (best effort)
    if (reservoir) {
      const drawn = await reach(() => stateGasOf(rpc, hash, schedule));
      if (drawn) Object.assign(entry, { stateGas: drawn.stateGas, executionGas: entry.gasUsed - drawn.stateGas });
    }
    save();
    if (entry.status !== "success") fail("TX_REVERTED", `${what}: ${hash} was mined and reverted (block ${entry.blockNumber}, ${n(entry.gasUsed)} gas). The Realm is unchanged by it.`);
    log(`efs-upgrade: ${what}: ${hash}, block ${entry.blockNumber}, ${n(entry.gasUsed)} gas (limit ${n(gas)}${entry.stateGas !== undefined ? `; state ${n(entry.stateGas)}, execution ${n(entry.executionGas)}` : ""})`);
    return entry;
  };

  // ---- create, then activate ----------------------------------------------------------------------------------------------
  for (const u of units) {
    if ((await codeAt(u.address)) === "0x") {
      const created = await send(u.unit, `create ${u.contract}`, factory, u.data, u);
      // read at the block of the receipt; empty there is asked again (a backend that is behind), other code is final
      const made = await settled(`${u.contract} at ${u.address}`, created.blockNumber, () => codeAt(u.address, created.blockNumber), { done: (code) => code !== "0x" });
      if (made === "0x") fail("NODE_LAGS", `${u.contract}: ${created.hash} was mined with success in block ${created.blockNumber}, but the node shows no code at ${u.address} in that block after ${Math.round(lagMs / 1000)} s. A node behind a load balancer can answer from a backend that has not reached the block. The activation was not sent; the Realm is unchanged. ${sentWords(ctx)}`);
      if (!same(made, u.runtime)) fail("CODE_MISMATCH", `${u.contract}: the code created at ${u.address} (read at block ${created.blockNumber}, the block of ${created.hash}) is not the code these artifacts give (${keccak256(made)} against ${u.runtimeCodehash}). The activation was not sent; the Realm is unchanged.`, EXIT.MISMATCH);
    } else log(`efs-upgrade: ${u.contract} is already at ${u.address}`);
  }
  // the tests' switch (a rehearsal only): stop here, as a run that was interrupted between the creations and the activation
  if (o.testStopBeforeActivate && rehearsal && !activated) fail("TEST_STOP", "stopped before the activation (the tests' switch)");
  const activation = activated ? null : await send("activate", `activate revision ${newRevision}`, controller, activateData);
  if (activated) log(`efs-upgrade: revision ${newRevision} is already live`);

  // ---- check what the chain has now ---------------------------------------------------------------------------------------
  // at the block of this run's activation (a node behind a load balancer may still answer "latest" from a backend
  // that has not seen it); at the latest block when the activation was live before this run
  const at = activation ? activation.blockNumber : null;
  const where = at === null ? "the latest block" : `block ${at}, the block of the activation ${activation.hash}`;
  const rd = (address, name, functionName, args = []) => settled(`${name}.${functionName}`, at, () => read(address, name, functionName, args, at));
  const after = await settled("LedgerReads.describe", at, () => describe(at));
  const failures = [];
  let checks = 0;
  const eq = (what, got, want) => { checks++; if (!same(typeof got === "bigint" ? got.toString() : got, typeof want === "bigint" ? want.toString() : want)) failures.push(`${what}: chain ${got} != expected ${want}`); };
  eq("revision", Number(after.revision), newRevision);
  eq("executionSet", after.executionSet, set.expectedExecutionSet);
  eq("ledger executionSet()", await rd(ledger, "LedgerCore", "executionSet"), set.expectedExecutionSet);
  eq("ledgerImpl", after.ledgerImpl, next.ledger);
  eq("ledgerImplCodehash", after.ledgerImplCodehash, nextHash.ledger);
  eq("ingress", after.ingress, next.ingress);
  eq("ingressCodehash", after.ingressCodehash, nextHash.ingress);
  eq("applyDelegate", after.applyDelegate, next.apply);
  eq("applyCodehash", after.applyCodehash, nextHash.apply);
  eq("registryImpl", after.registryImpl, next.registry);
  eq("registryImplCodehash", after.registryImplCodehash, nextHash.registry);
  eq("ledger proxy implementation slot", await settled("the ledger proxy's implementation slot", at, () => slot(ledger, IMPLEMENTATION_SLOT, at)), next.ledger);
  eq("registry proxy implementation slot", await settled("the registry proxy's implementation slot", at, () => slot(registry, IMPLEMENTATION_SLOT, at)), next.registry);
  eq("LedgerCore.CONTROL", await rd(ledger, "LedgerCore", "CONTROL"), next.control);
  eq("LedgerCore.CONTROL_CODEHASH", await rd(ledger, "LedgerCore", "CONTROL_CODEHASH"), nextHash.control);
  eq("LedgerCore.INGRESS", await rd(ledger, "LedgerCore", "INGRESS"), next.ingress);
  eq("LedgerCore.APPLY", await rd(ledger, "LedgerCore", "APPLY"), next.apply);
  eq("registry activeRevision", Number(await rd(registry, "TypeRegistry", "activeRevision")), newRevision);
  eq("registry implementation()", await rd(registry, "TypeRegistry", "implementation"), next.registry);
  eq("registry ledger()", await rd(registry, "TypeRegistry", "ledger"), ledger);
  // what an activation must not move
  for (const k of ["realmId", "layoutId", "hotAbiId", "index", "indexCodehash", "indexGeneration", "indexManifestHash", "controller", "controllerCodehash", "controllerOwner", "steward", "registry", "capabilities", "acceptedChainId", "limitsProfileId", "domainSeparator", "catalogCount", "admissions", "records", "bindings", "publications"]) eq(`unchanged ${k}`, after[k], before[k]);
  eq("not frozen", after.frozen, false);
  eq("idle", Number(after.phase), 0);
  eq("controller owner", await rd(controller, "RealmController", "owner"), owner);
  // what was written before is still there: the root folder's record
  const directoryType = dep.typeIds?.["files-directory/1"];
  if (dep.root?.directoryRecordId && directoryType) eq("the root folder's record", (await rd(ledger, "LedgerCore", "recordHeader", [dep.root.directoryRecordId]))[0], directoryType);
  // the write path under the new execution set: one small publication by the owner, simulated (eth_call), never sent
  let simulated = null;
  if (directoryType) {
    const principal = keys.principal(owner);
    const body = filesDirectoryBody(principal, keccak256(stringToHex(`efs-upgrade/check/${newRevision}`)));
    const actions = [{ kind: ACTION.PUBLISH, typeId: directoryType, bodyHashOrRecordId: keccak256(body), purpose: ZERO, subject: ZERO, role: ZERO, target: ZERO, expectedRevision: 0n, saltOrStrength: ZERO }];
    try {
      const [nonce] = await rd(ledger, "LedgerCore", "nonceOf", [principal]);
      const context = { nonce, deadline: 0n, expectedExecutionSet: set.expectedExecutionSet, expectedAcceptanceProfile: await rd(next.ingress, "LedgerIngress", "acceptanceProfileOf", [ledger, actions]) };
      const data = encodeFunctionData({ abi: art("LedgerCore").abi, functionName: "execute", args: [actions, [body], context, "0x"] });
      const sim = await reach(() => pub.call({ account: owner, to: ledger, data, ...atBlock(at) }));
      [simulated] = decodeFunctionResult({ abi: art("LedgerCore").abi, functionName: "execute", data: sim.data });
      eq("a simulated publication under the new execution set", Number(simulated), Number(after.publications) + 1);
    } catch (e) {
      if (e instanceof FixtureError) throw e;
      checks++;
      failures.push(`a simulated publication under the new execution set: ${e.shortMessage ?? e.message}`);
    }
  }

  // ---- the new manifest, and what this run did -----------------------------------------------------------------------------
  const tx = Object.fromEntries(journal.transactions.filter((t) => t.status === "success").map((t) => [t.id, t]));
  const record = {
    schema: "efs-upgrade/1", ...summary,
    transactions: journal.transactions.map(({ what, ...t }) => ({ ...t, what, feeWei: t.gasUsed === undefined || t.effectiveGasPrice === undefined || t.effectiveGasPrice === null ? null : (BigInt(t.gasUsed) * BigInt(t.effectiveGasPrice)).toString() })),
    gasUsed: journal.transactions.reduce((s, t) => s + (t.status === "success" ? t.gasUsed : 0), 0),
    verified: { ok: failures.length === 0, checks, failures, at: at === null ? "latest" : at },
  };
  record.feeWei = record.transactions.reduce((s, t) => s + BigInt(t.status === "success" && t.feeWei !== null ? t.feeWei : 0), 0n).toString();
  writeFileSync(join(o.out, "efs-upgrade.json"), toJSON(record));
  const paths = { record: join(o.out, "efs-upgrade.json"), journal: journalPath, manifest: null };
  if (failures.length) {
    log(`efs-upgrade: FAILED: ${failures.length} of ${checks} checks, read at ${where}:\n  ${failures.join("\n  ")}`);
    log(`efs-upgrade: a node behind a load balancer can answer a read from a backend that is behind, and so show the state before the activation. ${activation ? `The activation ${activation.hash} is mined (block ${at}). ` : ""}Run the same command again: once the activation is live it sends nothing and checks again. Failures that stay are real; ${join(o.out, "efs-upgrade.json")} has what was done.`);
    return { ok: false, sent, ...summary, verified: record.verified, transactions: record.transactions, gasUsed: record.gasUsed, feeWei: record.feeWei, ...paths };
  }
  const manifest = structuredClone(dep);
  manifest.activation = { ...dep.activation, revision: newRevision, executionSet: set.expectedExecutionSet, txHash: tx.activate?.hash ?? null, blockNumber: tx.activate?.blockNumber ?? Number(after.revisionBlock), set: setJson };
  for (const u of units) manifest.contracts[u.contract] = { address: u.address, runtimeCodehash: u.runtimeCodehash, initcodeHash: u.initcodeHash, step: `upgrade-r${newRevision}`, salt: u.salt, replaces: u.replaces, txHash: tx[u.unit]?.hash ?? null, blockNumber: tx[u.unit]?.blockNumber ?? null };
  Object.assign(manifest.proxies.ledger, { implementation: next.ledger, expectedImplementation: next.ledger });
  Object.assign(manifest.proxies.registry, { implementation: next.registry, expectedImplementation: next.registry });
  manifest.upgrades = [...(dep.upgrades ?? []), {
    revision: newRevision, executionSet: set.expectedExecutionSet, fromRevision: manifestRevision, fromExecutionSet: dep.activation.executionSet,
    swapped: units.map((u) => ({ contract: u.contract, address: u.address, replaces: u.replaces })), releaseDigest, txHash: tx.activate?.hash ?? null, blockNumber: manifest.activation.blockNumber,
  }];
  const errs = validate(JSON.parse(toJSON(manifest)), "efs-deployment-1.schema.json");
  if (errs.length) fail("MANIFEST", `the new manifest does not validate against schemas/efs-deployment-1.schema.json: ${errs.join("; ")}. The upgrade is on the chain; ${paths.record} has what was done.`);
  paths.manifest = join(o.out, "efs-deployment.json");
  writeFileSync(paths.manifest, toJSON(manifest));
  log(`efs-upgrade: OK: revision ${newRevision}, execution set ${set.expectedExecutionSet}; ${checks} checks; ${n(record.gasUsed)} gas, ${eth(record.feeWei)} paid by this journal's transactions`);
  log(`efs-upgrade: the new manifest is ${paths.manifest}. The SDK and the client need it: the old execution set is refused from now on.`);
  return { ok: true, sent, ...summary, verified: record.verified, transactions: record.transactions, gasUsed: record.gasUsed, feeWei: record.feeWei, simulatedPublication: simulated === null ? null : Number(simulated), ...paths };
}

// ---- CLI -----------------------------------------------------------------------------------------------------------

const VALUES = ["deployment", "rpc", "chain-id", "swap", "salt", "key-file", "artifacts", "out", "fee-schedule", "gas-margin", "fee-multiplier", "priority-fee", "tx-gas-cap", "receipt-timeout", "poll-ms"];
const FLAGS = ["dry-run", "json", LIVE_FLAG];
/** A flag that may be followed by a value (the deploy tool's). */
const OPTIONAL = ["fixed-base-fee"];
const USAGE = `usage: node tools/efs-upgrade.mjs --deployment FILE --rpc URL --chain-id N --swap LIST --out DIR [options]
  --deployment FILE     the Realm's current manifest (efs-deployment.json of the deployment, or of the last upgrade)
  --rpc URL             the JSON-RPC endpoint; else the EFS_DEPLOY_RPC variable
  --chain-id N          the chain the manifest is on
  --swap LIST           none, or one or more of ingress, apply, control, ledger, registry, separated by commas.
                        A new ingress or apply delegate brings a new LedgerControl; any of the three brings a new
                        LedgerCore. The registry stands alone.
  --out DIR             where the journal, efs-upgrade.json and the new efs-deployment.json go (not the directory of
                        --deployment)
  --key-file PATH       the owner's key (mode 600, outside the repository); else the EFS_DEPLOY_KEY variable. Never
                        on the command line. Not needed with --dry-run
  --fee-schedule prague|amsterdam   how the chain prices gas (default: the manifest's chain.feeSchedule; a
                        Sepolia deployment records amsterdam)
  --priority-fee WEI    the tip every transaction offers. Required on an RPC that is not a local anvil or Hardhat
                        node when blocks carry a base fee (1 gwei, 1000000000, suits Sepolia); on a rehearsal the
                        node's eth_maxPriorityFeePerGas, else 0
  --fee-multiplier X    maxFeePerGas = base fee × X + tip (default ${DEFAULTS.feeMultiplier})
  --fixed-base-fee [WEI]   the base fee is a constant of the chain, changed only by an upgrade: the chain's current
                        base fee is offered with no tip (the larger of it and WEI, when WEI is given). Not for a
                        chain whose base fee moves block by block, as Sepolia's does
  --gas-margin X        each gas limit is at least the node's estimate × X (default ${DEFAULTS.gasMargin})
  --tx-gas-cap N        the per-transaction cap (default ${n(EIP7825_CAP)}, EIP-7825). prague: no gas limit is above it
                        and a step whose estimate is above it is not sent. amsterdam (EIP-8037): it bounds execution
                        gas only; a limit may be above it, at most the block gas limit (tools/efs-deploy.mjs gasLimitFor)
  --artifacts DIR       a rehearsal only: the artifact directory (default $EFS_ARTIFACTS_DIR, else out/). On a network
                        only this checkout's committed artifacts/
  --salt 0x…            the CREATE2 salt of the new contracts (default zero). Another salt puts the same code at
                        another address: how a swap is rehearsed
  --dry-run             read the chain, print what would be done, send nothing
  --json                the result as one JSON line on stdout (the log goes to stderr)
  --${LIVE_FLAG}   needed to SEND to an RPC that is not a local anvil or Hardhat node
                        (then only to Sepolia, 11155111)
  exit: 0 ok, 1 a check after the activation failed or the chain is not what the manifest says, 2 usage, 3 --out
  holds another upgrade's journal, 5 any other failure`;

function parseCli(argv) {
  if (!argv.length || argv.includes("--help") || argv.includes("-h")) throw new FixtureError("USAGE", USAGE, EXIT.USAGE);
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") continue;
    const k = a.startsWith("--") ? a.slice(2) : null;
    if (k && FLAGS.includes(k)) { o[k] = true; continue; }
    if (k && OPTIONAL.includes(k)) { o[k] = argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[++i] : true; continue; }
    // never echo what may be a key
    const shown = /key/i.test(a) ? a.split("=")[0] : /[0-9a-fA-F]{64}/.test(a) && k !== "salt" ? "(an argument of 64 hex digits, not shown)" : a;
    if (!k || !VALUES.includes(k)) throw new FixtureError("USAGE", `unknown option ${JSON.stringify(shown)}${/key/i.test(a) ? " (the signing key is never given on the command line: use EFS_DEPLOY_KEY or --key-file)" : ""}\n${USAGE}`, EXIT.USAGE);
    if (argv[i + 1] === undefined || argv[i + 1].startsWith("--")) throw new FixtureError("USAGE", `${a} needs a value`, EXIT.USAGE);
    o[k] = argv[++i];
  }
  return o;
}

async function main() {
  const json = process.argv.includes("--json");
  const log = json ? (...a) => console.error(...a) : (...a) => console.log(...a);
  try {
    const o = parseCli(process.argv.slice(2));
    // the key and the RPC URL leave this process's environment once read
    const env = { EFS_DEPLOY_KEY: process.env.EFS_DEPLOY_KEY };
    const rpc = o.rpc ?? process.env.EFS_DEPLOY_RPC;
    delete process.env.EFS_DEPLOY_KEY;
    delete process.env.EFS_DEPLOY_RPC;
    const result = await upgrade({
      env, rpc, deployment: o.deployment, chainId: o["chain-id"], swap: o.swap, salt: o.salt, keyFile: o["key-file"], artifacts: o.artifacts, out: o.out,
      feeSchedule: o["fee-schedule"], gasMargin: o["gas-margin"], feeMultiplier: o["fee-multiplier"], priorityFee: o["priority-fee"], txGasCap: o["tx-gas-cap"], receiptTimeout: o["receipt-timeout"], pollMs: o["poll-ms"],
      fixedBaseFee: o["fixed-base-fee"], dryRun: o["dry-run"], live: o[LIVE_FLAG], log,
    });
    if (json) process.stdout.write(`${JSON.stringify(result, (_, v) => (typeof v === "bigint" ? v.toString() : v))}\n`);
    process.exitCode = result.ok ? EXIT.OK : EXIT.MISMATCH;
  } catch (e) {
    if (e instanceof FixtureError) {
      if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: e.code, message: e.message })}\n`);
      console.error(`efs-upgrade: ${e.code}: ${e.message}`);
      process.exitCode = e.exitCode;
    } else {
      console.error(`efs-upgrade: FAILURE: ${e.stack ?? e.message}`);
      process.exitCode = EXIT.FAILURE;
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
