// SPDX-License-Identifier: MIT
// EFS upgrade: replace the code behind a deployed Realm's two proxies, through one activation.
//
// A Realm has two proxies (the ledger and the Type registry). The only way to change what is behind them is
// RealmController.activate(ActivationSet), sent by the controller's owner (docs/DESIGN.md §8.3). This command builds
// that call from a deployment manifest and the chain as it is now, creates the new code first, sends the activation,
// checks the result and writes a new manifest. It never touches the Types, the readers or the gateway.
//
// `--swap index` replaces the index generation: the laws (FilesFinalValidator) and the lists. The new generation is
// built for the Realm's Types. It carries a store of the live index when the live index's manifest declares every
// family the new generation keeps there with the same id, from admission 1, under the same recipe; then its two
// contracts are created through the factory and one `buildUnits` call moves its frontier. Otherwise the store is fresh:
// an IndexDeployer creates it, the reads contract and the generation, one per transaction, and `buildUnits` folds the whole history
// into it, one transaction per walk, before the activation (docs/INDEX-BUILD.md §3.5; docs/design/upgrade-map.md).
// The chain makes the same choice: a generation that carries a store it may not carry never becomes ready.
//
//   node tools/efs-upgrade.mjs --deployment FILE --rpc URL --chain-id N --swap LIST --out DIR [options]
//
//   --swap LIST   what to replace, separated by commas: ledger (LedgerCore), control (LedgerControl), ingress
//                 (LedgerIngress), apply (LedgerApply), registry (TypeRegistry), index (a new index generation); or
//                 `none` for an activation that replaces nothing (the next revision with the same code).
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
// Sends nothing with --dry-run (and needs no key). A run that stopped is run again with the same arguments: a
// contract that is already there is not created again, and an activation that is already live is only checked.
// The key: EFS_DEPLOY_KEY or --key-file, never the command line (the deploy tool's rule and its reader).
//
// Fees and gas limits are the deploy tool's (tools/efs-deploy.mjs feeReader and gasLimitFor), under the fee schedule
// the manifest records (`chain.feeSchedule`) unless --fee-schedule names another. On amsterdam (EIP-8037) a gas limit
// may be above the 2^24 cap, which bounds execution gas only: a contract creation's code deposit is state gas.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { concat, createPublicClient, custom, decodeErrorResult, decodeEventLog, decodeFunctionResult, defineChain, encodeAbiParameters, encodeEventTopics, encodeFunctionData, formatEther, formatTransaction, getAddress, getContractAddress, keccak256, pad, recoverTransactionAddress, serializeTransaction, size, stringToHex, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ACTION, BITMAP_FAMILIES, DEFAULT_ARTIFACTS, GAS_SCHEDULES, HOT_ABI_ID, IMPLEMENTATION_SLOT, POSTING_FAMILIES, T, TYPE_NAMES, UNITS, WORK_MODEL, artifact, familyId, familySlots, indexParts, validatorArgs, deployData as artifactDeployData, executionSet as artifactExecutionSet, filesDirectoryBody, keys, releaseUnitsOf, repoFile, root as REPO_ROOT, runtimeOf as artifactRuntimeOf, toJSON, useArtifacts, validate } from "./deploy-plan.mjs";
import { chainById } from "./chains.mjs";
import { EIP7825_CAP, LIVE_FLAG, committedArtifacts, estimateCapOf, feeLine, feeReader, gasLimitFor, isDevNode, isLoopback, isPublicDevAccount, readKey, readReference, referenceOf, shownRpc, simulatedStateGas, stateGasOf, staticStateGas } from "./efs-deploy.mjs";
import { TARGETS, artifactTargetOf, artifactsDirOf, pairKey } from "./targets.mjs";
import { EXIT, FixtureError, rpcClient } from "./efs-fixture.mjs";

const ZERO = pad("0x", { size: 32 });
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const fail = (code, message, exitCode = EXIT.FAILURE, details) => { throw new FixtureError(code, message, exitCode, details); };
const usage = (code, message) => fail(code, message, EXIT.USAGE);
const n = (x) => BigInt(x).toLocaleString("en-US");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
// LedgerControl derives this signing commitment from the activated index, even for a retained store.
const obligationsOf = ({ index, indexCodehash, indexManifestHash }) => keccak256(encodeAbiParameters(
  [{ type: "address" }, { type: "bytes32" }, { type: "bytes32" }],
  [index, indexCodehash, indexManifestHash],
));
const eth = (wei) => `${formatEther(BigInt(wei))} ETH`;

/** The units this command can replace, in creation order, with the contract each one is. */
export const SWAPPABLE = { ingress: "LedgerIngress", apply: "LedgerApply", control: "LedgerControl", ledger: "LedgerCore", registry: "TypeRegistry" };
const ORDER = Object.keys(SWAPPABLE);
/** THE HOLD. While this is true the command runs only as a rehearsal: against a loopback host whose node answers
 *  web3_clientVersion as anvil or Hardhat (the deploy tool's test: efs-deploy.mjs isLoopback and isDevNode). Every
 *  other run is refused (NETWORK_HOLD) before anything beyond web3_clientVersion is asked of the node, and before
 *  anything at all is asked of a host that is not loopback: a dry run too, --i-understand-this-is-a-live-network too,
 *  whatever the other options. A node that cannot be asked, or does not answer as anvil or Hardhat, is refused.
 *  Why: the command can send real transactions and has been rehearsed on local chains only; no run of it against a
 *  network has been reviewed. Who lifts it: the integration owner, by a reviewed commit that sets it to false, and
 *  only after James's yes for that network. No flag, variable or option lifts it. The commit that lifts it also
 *  brings back the tests the hold made unreachable (tools/test/efs-upgrade.test.mjs, "the hold is set": the Sepolia
 *  target refusal and the schedule refusal). */
export const NETWORK_HOLD = true;
/** The one network this command sends to (an RPC that is not a local anvil or Hardhat node) once NETWORK_HOLD is
 *  lifted. A rehearsal takes any chain id. */
export const UPGRADE_NETWORKS = { 11155111: "Sepolia" };
/** The step of the pair's gas reference (tools/efs-deploy.mjs referenceOf: deploy/gas-amsterdam.json on
 *  prague/amsterdam) that created each unit, for a figure where the node cannot estimate yet. */
const REFERENCE_STEP = { ingress: "G1", apply: "G2", control: "G2c", ledger: "G13", registry: "G14", validator: "G12", decoder: "G7", reads: "G19a", index: "G19" };
const NOT_MAINTAINED = 2n ** 64n - 1n;
const READ_METHODS = [
  "eth_chainId", "eth_blockNumber", "eth_getBlockByNumber", "eth_getCode", "eth_getBalance", "eth_getTransactionCount", "eth_getStorageAt", "eth_call", "eth_estimateGas", "eth_gasPrice",
  "eth_maxPriorityFeePerGas", "eth_getTransactionReceipt", "web3_clientVersion", "debug_traceCall", "debug_traceTransaction",
];
const DEFAULTS = { gasMargin: 1.25, feeMultiplier: 2, receiptTimeout: 180, pollMs: 1000, buildUnits: 64 };

/** The most units one `buildUnits(uint32)` call takes. */
const MAX_BUILD_UNITS = 2 ** 32 - 1;

/** The one resumable build this command can drive (src/index/IndexProfiles.sol BUILD, release.json
 *  shared.indexProfiles.build): the call, what a unit is, and where a generation keeps its position. The index has no
 *  getter for the position inside a publication, so it is read from storage, by this decoder. A generation that counts
 *  other units or keeps its position another way has another profile and another selector, and is refused: before
 *  anything is sent when its artifact has no such call, and at every read when its storage does not agree with what it
 *  answers itself. The slots are vectors/layout.json's `efs.index.gen` (checked by tools/test/efs-upgrade.test.mjs). */
export const BUILD_PROFILE = {
  name: "efs/index-build/2:buildUnits:leaf-or-ancestor:resumable:progress@0:walk@2",
  signature: "buildUnits(uint32)",
  progressSlot: "0xb5c0d2a68acfe73ade1091b3f74f29317622b434abd8d361aeac70e6ad780e00",
  walkSlot: "0xb5c0d2a68acfe73ade1091b3f74f29317622b434abd8d361aeac70e6ad780e02",
};
BUILD_PROFILE.id = keccak256(stringToHex(BUILD_PROFILE.name));

/** The position of a build from its two words: the last whole publication and its last admission, and, when the build
 *  stands inside the next one, the last admission folded (`partThrough`, else 0) and the next ancestor of the action
 *  after it (`walkAt`, else 0). Null when the words cannot be such a position. */
export function decodeBuildPosition(progressWord, walkWord) {
  const word = BigInt(progressWord);
  const field = (offset, bytes) => (word >> BigInt(8 * offset)) & ((1n << BigInt(8 * bytes)) - 1n);
  const p = { lastProcessed: field(0, 6), lastPublication: field(6, 6), liveStarted: field(12, 1), stage: field(13, 1), partThrough: field(14, 6), walkAt: BigInt(walkWord) };
  const sound = word >> 160n === 0n && p.liveStarted <= 1n && p.stage >= 1n && p.stage <= 4n && p.lastPublication <= p.lastProcessed
    && (p.partThrough === 0n ? p.walkAt === 0n : p.partThrough >= p.lastProcessed);
  return sound ? p : null;
}

/** What `--swap` asks for, and what follows from it. */
export function swapClosure(list) {
  const asked = String(list).split(",").map((s) => s.trim()).filter(Boolean);
  if (!asked.length) usage("BAD_OPTION", "--swap is empty: give none, or one or more of index, " + ORDER.join(", "));
  if (asked.includes("none") && asked.length > 1) usage("BAD_OPTION", "--swap none stands alone");
  const set = new Set(asked.filter((x) => x !== "none"));
  // `index` is no unit behind a proxy: it is a new index generation, planned on its own (upgrade(), "a new index generation")
  const index = set.delete("index");
  for (const x of set) if (!SWAPPABLE[x]) usage("BAD_OPTION", `--swap ${JSON.stringify(x)}: one of none, index, ${ORDER.join(", ")}`);
  const added = [];
  const add = (x, why) => { if (!set.has(x)) { set.add(x); added.push({ unit: x, why }); } };
  if (set.has("ingress") || set.has("apply")) add("control", "LedgerControl holds the addresses of the ingress and the apply delegate");
  if (set.has("ingress") || set.has("apply") || set.has("control")) add("ledger", "LedgerCore holds the addresses of the ingress, the apply delegate and LedgerControl");
  return { asked, units: ORDER.filter((x) => set.has(x)), added, index };
}

/** A JSON value as the ABI wants it: every integer a bigint. */
function revive(param, value) {
  if (param.type.endsWith("[]")) return value.map((v) => revive({ ...param, type: param.type.slice(0, -2) }, v));
  if (param.type === "tuple") return Object.fromEntries(param.components.map((c) => [c.name, revive(c, value[c.name])]));
  if (/^u?int\d*$/.test(param.type)) return BigInt(value);
  return value;
}

const noEvidence = (why) => fail("ACTIVATION_EVIDENCE", `Cannot verify the activation: ${why}. Preserve the journal and check the revision and receipt before retrying.`, EXIT.MISMATCH);
const claimsActivation = (t) => t.id === "activate" && !["reverted", "refused"].includes(t.status);

function quantity(x) {
  if (typeof x !== "string" || !/^0x(0|[1-9a-f][0-9a-f]*)$/i.test(x)) noEvidence("missing or malformed gas or fee quantity");
  return BigInt(x);
}

// The same transfer floor as efs-deploy.lowerBound, including for the transactions
// outside the two receipts we inspect. With no transactions left, no gas can remain.
const TX_FLOOR = 21_000n;
const fitsRemainder = (gas, count) => count === 0 ? gas === 0n : gas >= TX_FLOOR * BigInt(count);

/** The cumulative delta gives this transaction's gas. The signed fee terms give its price. */
function activationCost(block, index, tx, receipt, prior) {
  const total = quantity(block.gasUsed);
  const cumulative = quantity(receipt.cumulativeGasUsed);
  const gas = quantity(receipt.gasUsed);
  if (gas < TX_FLOOR || gas > quantity(tx.gas) || gas > BigInt(Number.MAX_SAFE_INTEGER) || prior + gas !== cumulative ||
      !fitsRemainder(total - cumulative, block.transactions.length - index - 1)) noEvidence("receipt gas disagrees with the cumulative delta or block total");
  const price = quantity(tx.gasPrice);
  if (tx.type === "0x2") {
    const base = quantity(block.baseFeePerGas);
    const tip = quantity(tx.maxPriorityFeePerGas);
    const cap = quantity(tx.maxFeePerGas);
    if (cap < base || tip > cap || price !== (base + tip < cap ? base + tip : cap)) noEvidence("gas price disagrees with the signed fee terms and block base fee");
  }
  if (quantity(receipt.effectiveGasPrice) !== price) noEvidence("receipt price differs from the transaction");
  return { gasUsed: Number(gas), effectiveGasPrice: price.toString() };
}

/** One expanded block and at most two receipts. The journal can identify a send, never prove it succeeded. */
async function activationEvidence({ rpc, chainId, ledger, controller, owner, activateData, after, transactions, receipt, abi }) {
  const blockNumber = Number(after.revisionBlock);
  const height = toHex(after.revisionBlock);
  const block = await rpc.call("eth_getBlockByNumber", [height, true]);
  const hash32 = (x) => typeof x === "string" && /^0x[0-9a-f]{64}$/i.test(x) && !same(x, ZERO);
  if (!Number.isSafeInteger(blockNumber) || block?.number !== height || !hash32(block.hash) || !Array.isArray(block.transactions)) noEvidence(`missing or inconsistent block ${height}`);
  const candidates = block.transactions.filter((t) => same(t?.to, controller) && same(t.from, owner) && same(t.input, activateData) && t.value === "0x0");
  if (candidates.length !== 1) noEvidence(`expected one direct owner activation in block ${height}, found ${candidates.length}`);
  const [tx] = candidates;
  const index = block.transactions.indexOf(tx);
  const here = (x, i = index) => x?.blockNumber === height && same(x.blockHash, block.hash) && x.transactionIndex === toHex(i);
  if (!here(tx) || !hash32(tx.hash) || !["0x0", "0x2"].includes(tx.type) || tx.chainId !== toHex(chainId)) noEvidence("wrong transaction position, hash, type or chain");
  let raw, signer;
  try {
    const signed = formatTransaction(tx);
    if (signed.type === "eip1559") delete signed.gasPrice; // mined price, not part of the signed envelope
    raw = serializeTransaction({ ...signed, data: tx.input }, signed);
    signer = await recoverTransactionAddress({ serializedTransaction: raw });
  } catch { noEvidence("invalid signed transaction"); }
  if (!same(keccak256(raw), tx.hash) || !same(signer, owner)) noEvidence("transaction hash or signature mismatch");

  const r = receipt ?? await rpc.call("eth_getTransactionReceipt", [tx.hash]);
  const belongs = (x) => here(x) && same(x.transactionHash, tx.hash);
  if (!belongs(r) || r.status !== "0x1" || !same(r.from, owner) || !same(r.to, controller)) noEvidence(`missing or inconsistent receipt for ${tx.hash}`);
  const [topic] = encodeEventTopics({ abi, eventName: "Activated" });
  const events = Array.isArray(r.logs) ? r.logs.filter((l) => same(l?.address, ledger) && same(l.topics?.[0], topic)) : [];
  const [event] = events;
  // Two indexed arguments; the three data words end with the uint16 flags.
  if (events.length !== 1 || !belongs(event) || event.removed !== false || event.topics.length !== 3 || !/^0x[0-9a-f]{128}0{60}[0-9a-f]{4}$/i.test(event.data)) noEvidence("missing or inconsistent ledger Activated log");
  let args;
  try { ({ args } = decodeEventLog({ abi, topics: event.topics, data: event.data })); } catch { noEvidence("malformed Activated log"); }
  if (args.revision !== after.revision || !same(args.executionSet, after.executionSet) || args.activationBlock !== after.revisionBlock || args.admissionHigh !== after.revisionAdmissionHigh) noEvidence("Activated differs from the ledger revision");

  let prior = 0n;
  if (index > 0) {
    const prev = block.transactions[index - 1];
    if (!here(prev, index - 1) || !hash32(prev.hash) || same(prev.hash, tx.hash)) noEvidence("inconsistent preceding transaction");
    const previous = await rpc.call("eth_getTransactionReceipt", [prev.hash]);
    if (!here(previous, index - 1) || !same(previous.transactionHash, prev.hash)) noEvidence("missing or inconsistent preceding receipt");
    prior = quantity(previous.cumulativeGasUsed);
    const used = quantity(previous.gasUsed);
    if (used < TX_FLOOR || !fitsRemainder(prior - used, index - 1)) noEvidence("inconsistent preceding cumulative gas");
  }
  const mined = { blockNumber, ...activationCost(block, index, tx, r, prior) };
  const claims = transactions.filter((t) => same(t.hash, tx.hash) || claimsActivation(t));
  // A refused broadcast can precede a byte-identical retry. Keep those attempts
  // for diagnosis, but require exactly one final sent/success row to bill.
  const entry = claims.at(-1);
  for (const attempt of claims) {
    if (attempt.id !== "activate" || typeof attempt.hash !== "string" || !same(attempt.hash, tx.hash) ||
        attempt.nonce !== Number(tx.nonce) || attempt.gasLimit !== BigInt(tx.gas).toString() ||
        attempt.maxFeePerGas !== BigInt(tx.maxFeePerGas ?? tx.gasPrice).toString()) noEvidence("journal contradicts the signed activation");
    if (attempt !== entry) {
      if (attempt.status !== "refused" || Object.keys(mined).some((k) => k in attempt)) noEvidence("conflicting activation attempts");
    } else if (!["sent", "success"].includes(entry.status) ||
        Object.entries(mined).some(([k, v]) => (entry.status === "success" || k in entry) && entry[k] !== v)) noEvidence("journal contradicts the mined activation");
  }
  return { txHash: tx.hash, blockNumber, entry, receipt: r };
}

/** The name and arguments of a revert, from every ABI that could have raised it. */
function revertName(data, art) {
  if (typeof data !== "string" || data.length < 10) return null;
  for (const name of ["RealmController", "LedgerControl", "LedgerCore", "TypeRegistry", "LedgerIngress", "LedgerApply", "RealmIndex"]) {
    try {
      const e = decodeErrorResult({ abi: art(name).abi, data });
      return `${e.errorName}(${(e.args ?? []).map(String).join(", ")})`;
    } catch { /* not this ABI's */ }
  }
  return `an error this tool cannot name (${data.slice(0, 10)})`;
}

/** The kernel's one refusal a build can answer: the generation has not folded every publication yet. The kernel checks
 *  it after the families (LedgerControl), so a generation that can never be ready is refused by another reason. */
const BEHIND = "E_INDEX_NOT_READY(8)";

const PRESENT = 2; // Status.PRESENT (src/interfaces/Results.sol)
/** The deployment file's index against what the kernel recorded for the file's revision (its revision row, read by
 *  LedgerReads.revisionAt: the index address and the manifest hash the activation pinned). A file whose index is not
 *  the Realm's would plan the new generation from the wrong index: every creation and the deployer's run would be
 *  paid for before the build stalled. Refused here, before anything is sent. `row` is revisionAt's [status, row]. */
function staleIndexCheck(dep, revision, [status, row]) {
  const fileIndex = dep.index?.address ?? null;
  const fileHash = dep.index?.manifestHash ?? null;
  if (Number(status) !== PRESENT) fail("STALE_DEPLOYMENT", `--deployment describes revision ${revision}, and the chain has no such revision (LedgerReads.revisionAt status ${status}): the file is not this Realm's. Nothing was sent.`, EXIT.MISMATCH);
  const chainIndex = row.components.index;
  const chainHash = row.components.indexManifestHash;
  const wrong = [];
  if (!fileIndex || !same(fileIndex, chainIndex)) wrong.push(`the index: the file names ${fileIndex}, the chain has ${getAddress(chainIndex)}`);
  if (!fileHash || !same(fileHash, chainHash)) wrong.push(`the index manifest hash: the file has ${fileHash}, the chain has ${chainHash}`);
  if (wrong.length) fail("STALE_DEPLOYMENT", `--deployment is stale or edited: at its revision ${revision} ${wrong.join("; ")}. Use the manifest the last deployment or upgrade wrote. Nothing was sent.`, EXIT.MISMATCH, { revision, file: { index: fileIndex, manifestHash: fileHash }, chain: { index: getAddress(chainIndex), manifestHash: chainHash } });
}

/** The steps of a plan that have no gas figure (neither the node's estimate nor the gas reference), each with why. The
 *  total gas, the cost and the balance the run asks for leave them out; the output says so by name. */
function notPricedOf(rows, buildUnits) {
  const why = {
    build: `each walk reads the new generation and its stores, which exist only after the earlier steps, and how many walks of at most ${buildUnits} units the history needs shows only as the build goes`,
    activate: "the activation is refused until the new generation is built, so the node cannot estimate it before the build, and the gas reference has no figure for it",
  };
  const step = "IndexDeployer.step calls the deployer, which an earlier step of this run creates: the node cannot estimate a call into code that is not on the chain yet";
  return rows.filter((r) => r.gas === null || r.gas === undefined).map((r) => ({
    id: r.id, what: r.what,
    why: why[r.id] ?? (r.id.startsWith("step-") ? step : r.what.startsWith("create ") ? "the node could not estimate this creation and the gas reference has no figure for it" : "it cannot be estimated before the earlier steps of this run exist"),
  }));
}

/** The refusal of every run that is not a rehearsal while NETWORK_HOLD is set. */
function heldRefusal(rpcUrl, why, untouched) {
  fail("NETWORK_HOLD", `${shownRpc(rpcUrl)} ${why}, so it is not a rehearsal (a loopback anvil or Hardhat node), and this command is held to rehearsals. The hold is in the code (NETWORK_HOLD in tools/efs-upgrade.mjs), not an option: no flag lifts it, only a reviewed commit does. ${untouched}`, EXIT.USAGE);
}

/** Under NETWORK_HOLD, on a loopback host: the node's web3_clientVersion, which must name anvil or Hardhat
 *  (efs-deploy.mjs isDevNode). It fails closed: a call that fails, times out or answers anything else is refused. */
async function rehearsalClient(rpcUrl, rpc) {
  let client;
  try { client = await rpc.call("web3_clientVersion"); } catch (e) {
    heldRefusal(rpcUrl, `is a loopback address, but its node could not be asked what it is (web3_clientVersion: ${e.rpc?.message ?? e.cause?.code ?? e.name})`, "Nothing was sent.");
  }
  if (!isDevNode(client)) heldRefusal(rpcUrl, `is a loopback address, but its node ${typeof client === "string" ? `answers web3_clientVersion with ${JSON.stringify(client.slice(0, 80))}` : "does not answer web3_clientVersion with a name"}, not as anvil or Hardhat`, "Nothing was sent.");
  return client;
}

export async function upgrade(opts) {
  const o = { ...opts };
  const log = o.log ?? (() => {});
  // ---- options, before anything is fetched ---------------------------------------------------------------------------
  // the hold first, whatever else is given: a host that is not loopback is never asked anything
  if (NETWORK_HOLD && o.rpc !== undefined && o.rpc !== null && o.rpc !== "" && !isLoopback(o.rpc)) heldRefusal(o.rpc, "is not a loopback address", "Nothing was fetched or sent.");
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
  const buildUnits = number(o.buildUnits, "--build-units", DEFAULTS.buildUnits, 1);
  if (!Number.isInteger(buildUnits) || buildUnits > MAX_BUILD_UNITS) usage("BAD_OPTION", `--build-units takes an integer from 1 to ${MAX_BUILD_UNITS}`);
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
  const schemaErrors = validate(dep, dep?.schema === "efs-deployment/1" ? "efs-deployment-1.schema.json" : "efs-deployment-2.schema.json");
  if (schemaErrors.length) usage("BAD_OPTION", `--deployment ${o.deployment} is not a deployment manifest: ${schemaErrors.slice(0, 3).join("; ")}`);
  if (dep.chainId !== chainId) usage("BAD_OPTION", `--deployment describes chain ${dep.chainId}, --chain-id is ${chainId}`);
  // the fee schedule: the one the deployment was made under, unless --fee-schedule names another
  const feeSchedule = o.feeSchedule ?? dep.chain?.feeSchedule;
  if (!GAS_SCHEDULES[feeSchedule]) usage("BAD_OPTION", `--deployment records fee schedule ${JSON.stringify(dep.chain?.feeSchedule)}, which this command does not price: give --fee-schedule ${Object.keys(GAS_SCHEDULES).join(" or ")}`);
  const reservoir = GAS_SCHEDULES[feeSchedule].freshSlot.stateGas > 0;
  // the target the deployment runs: its manifest says (efs-deployment/2); a manifest written before targets
  // (efs-deployment/1) needs --target. The artifacts must be built for it (below)
  const target = dep.chain?.target ?? o.target ?? null;
  if (target === null) usage("BAD_OPTION", `--deployment ${o.deployment} is ${dep.schema}, written before build targets, so it does not say which target's bytecode the chain runs: give --target ${Object.keys(TARGETS).join(" or ")}`);
  if (!TARGETS[target]) usage("BAD_OPTION", `target ${JSON.stringify(target)}: one of ${Object.keys(TARGETS).join(", ")}`);
  if (dep.chain?.target && o.target && o.target !== dep.chain.target) usage("BAD_OPTION", `--target ${o.target}: --deployment records target ${dep.chain.target}`);
  // the cap: --tx-gas-cap, else the chain profile's when the deployment's schedule is the profile's, else the
  // schedule's protocol cap (EIP-7825's 2^24)
  const profile = chainById(chainId);
  const profileCap = profile && profile.schedule === feeSchedule ? profile.txGasCap.cap : null;
  const txGasCap = o.txGasCap === undefined || o.txGasCap === null ? profileCap ?? GAS_SCHEDULES[feeSchedule].txGasCap ?? EIP7825_CAP : Math.floor(number(o.txGasCap, "--tx-gas-cap", 0, 21000));
  const txGasCapSource = o.txGasCap === undefined || o.txGasCap === null ? (profileCap !== null ? `chains/${profile.shortName}.json` : `the default for fee schedule ${feeSchedule}`) : "--tx-gas-cap";

  // ---- the node: a rehearsal (a loopback anvil or Hardhat) or a network ------------------------------------------------
  const loopbackHost = isLoopback(o.rpc);
  // the rules for a network, checked before anything is fetched from a host that is not loopback, and again once a
  // loopback node has said what it is
  const networkRules = (whyNetwork, untouched) => {
    if (!o.dryRun && !o.live) fail("LIVE_NETWORK", `${shownRpc(o.rpc)} ${whyNetwork}: this would send transactions to a network. ${untouched} Rehearse on a local anvil first; to send for real, pass --${LIVE_FLAG}. --dry-run reads the chain and sends nothing.`, EXIT.USAGE);
    if (!UPGRADE_NETWORKS[chainId]) usage("BAD_OPTION", `--chain-id ${chainId} is refused on ${shownRpc(o.rpc)}, which ${whyNetwork}: this command sends to a network only on ${Object.entries(UPGRADE_NETWORKS).map(([id, name]) => `${name} (${id})`).join(", ")}. ${untouched}`);
    // the bytes and the prices are the chain profile's, never the manifest's or a flag's alone: a /1 manifest with
    // --target, or an edited /2 one, may not swap another target's code into a Realm (efs-deploy refuses the same)
    if (!profile) usage("BAD_OPTION", `--chain-id ${chainId} is refused on ${shownRpc(o.rpc)}, which ${whyNetwork}: no chain profile in chains/ names it. ${untouched}`);
    if (target !== profile.target) usage("BAD_OPTION", `target ${target} (${dep.chain?.target ? "--deployment's chain.target" : "--target"}) is refused on ${shownRpc(o.rpc)}, which ${whyNetwork}: chains/${profile.shortName}.json runs the ${profile.target} target. ${untouched}`);
    if (feeSchedule !== profile.schedule) usage("BAD_OPTION", `fee schedule ${feeSchedule} (${o.feeSchedule ? "--fee-schedule" : "--deployment's chain.feeSchedule"}) is refused on ${shownRpc(o.rpc)}, which ${whyNetwork}: chains/${profile.shortName}.json prices the ${profile.schedule} schedule. ${untouched}`);
  };
  if (!loopbackHost) networkRules("is not a loopback address", "Nothing was fetched or sent.");
  const rpc = rpcClient(o.rpc, { allow: new Set(o.dryRun ? READ_METHODS : [...READ_METHODS, "eth_sendRawTransaction"]), timeoutMs: 60_000 });
  let transportContext = "Nothing was sent by this call.";
  const reach = async (f) => { try { return await f(); } catch (e) { if (e.transport) fail("NODE_UNREACHABLE", `the node at ${shownRpc(o.rpc)} did not answer (${e.cause?.code ?? e.message}). ${transportContext}`); throw e; } };
  const client = NETWORK_HOLD ? await rehearsalClient(o.rpc, rpc) : await reach(() => rpc.call("web3_clientVersion").catch((e) => { if (e.transport) throw e; return null; }));
  const rehearsal = loopbackHost && isDevNode(client);
  const whyNetwork = rehearsal ? null : !loopbackHost ? "is not a loopback address"
    : `is a loopback address, but its node ${client ? `answers web3_clientVersion with ${JSON.stringify(String(client).slice(0, 80))}` : "does not answer web3_clientVersion"}, not as anvil or Hardhat, so it is treated as a network`;
  if (loopbackHost && !rehearsal) networkRules(whyNetwork, "Nothing was sent.");
  const seenChain = Number(await reach(() => rpc.call("eth_chainId")));
  if (seenChain !== chainId) fail("WRONG_CHAIN", `the node at ${shownRpc(o.rpc)} is chain ${seenChain}, --chain-id is ${chainId}. Nothing was sent.`, EXIT.MISMATCH);

  // ---- the artifacts: on a network only the committed set, each unit checked against release/release.json --------------
  let artifactsDir = o.artifacts ?? DEFAULT_ARTIFACTS;
  if (!rehearsal) {
    const committed = committedArtifacts(target);
    const chosen = o.artifacts ?? process.env.EFS_ARTIFACTS_DIR ?? committed;
    if (resolve(REPO_ROOT, chosen) !== committed) usage("BAD_OPTION", `${o.artifacts ? `--artifacts ${o.artifacts}` : `$EFS_ARTIFACTS_DIR (${chosen})`} is refused on ${shownRpc(o.rpc)}: an upgrade on a network is made only from this checkout's committed ${artifactsDirOf(target)}/ directory (the deployment's ${target} target). Nothing was sent.`);
    artifactsDir = committed;
  }
  // the artifact-target refusal: bytes built for another target than the deployment's are never swapped in (on a
  // rehearsal a set that does not say its target is allowed)
  const artifactTarget = existsSync(resolve(REPO_ROOT, artifactsDir)) ? artifactTargetOf(artifactsDir) : null;
  if (artifactTarget !== target && (!rehearsal || artifactTarget !== null)) usage("ARTIFACT_TARGET", `${artifactsDir} ${artifactTarget === null ? "does not say which target it was built for" : `was built for the ${artifactTarget} target`}, and the deployment runs the ${target} target: its code would not be the chain's. Nothing was sent.`);
  let source;
  try { source = useArtifacts(artifactsDir); } catch (e) { fail("ARTIFACTS", `the artifacts cannot be read: ${e.message}`); }
  if (!rehearsal && !(source.mode === "release" && source.checkedAgainstRelease && source.repoRoot === REPO_ROOT)) fail("ARTIFACTS", `${source.dir} was read as ${source.mode} artifacts${source.checkedAgainstRelease ? "" : " not checked against release/release.json"}; an upgrade on a network needs this checkout's committed artifacts/. Nothing was sent.`);
  // The loader may have seen a different file. Use the same captured bytes for the digest and this run's checks.
  let releaseDigest = null;
  let releaseUnits = null;
  let releaseBuild = null;
  if (artifactTarget === target && source.checkedAgainstRelease) {
    let bytes;
    try {
      bytes = readFileSync(join(source.repoRoot, "release/release.json"));
      const release = JSON.parse(bytes.toString("utf8"));
      releaseUnits = releaseUnitsOf(release, target);
      releaseBuild = release.shared?.indexProfiles?.build ?? null;
    } catch (e) { fail("ARTIFACTS", `the selected release/release.json cannot be read: ${e.message}. Nothing was sent.`); }
    if (!releaseUnits) fail("ARTIFACTS", `the captured release/release.json has no units for target ${target}. Nothing was sent.`);
    releaseDigest = `0x${createHash("sha256").update(bytes).digest("hex")}`;
  }
  if (releaseDigest === null) log(`efs-upgrade: WARNING: ${source.mode} artifacts at ${source.dir} are not checked against release/release.json for this target; the upgrade's releaseDigest is null.`);
  const checked = new WeakSet();
  const art = (name) => {
    const a = artifact(name, { file: UNITS[name] ?? name });
    if (releaseUnits && !checked.has(a)) {
      const unit = releaseUnits[name];
      if (!unit) fail("ARTIFACTS", `${name}: captured release/release.json has no such unit. Nothing was sent.`);
      if (keccak256(a.runtime) !== unit.runtimeHash) fail("ARTIFACTS", `${name}: runtime differs from captured release/release.json. Nothing was sent.`);
      if (keccak256(a.bytecode) !== unit.initcodeHash) fail("ARTIFACTS", `${name}: creation code differs from captured release/release.json. Nothing was sent.`);
      checked.add(a);
    }
    return a;
  };
  // The deploy-plan helpers consume the same cached unit synchronously; keep their layout and encoding rules.
  const checkFirst = (f, names) => (...args) => {
    for (const name of names ?? [args[0]]) art(name);
    return f(...args);
  };
  const deployData = checkFirst(artifactDeployData);
  const runtimeOf = checkFirst(artifactRuntimeOf);
  // executionSet reads the activation components from RealmController and the limits tuple from RealmGenesis.
  const executionSet = checkFirst(artifactExecutionSet, ["RealmController", "RealmGenesis"]);

  const chain = defineChain({ id: chainId, name: `efs-upgrade-${chainId}`, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [o.rpc] } } });
  const pub = createPublicClient({ chain, transport: custom({ request: ({ method, params }) => rpc.call(method, params) }), pollingInterval: pollMs });
  const read = (address, name, functionName, args = []) => reach(() => pub.readContract({ address, abi: art(name).abi, functionName, args }));
  const codeAt = async (address) => (await reach(() => pub.getCode({ address }))) ?? "0x";
  const slot = async (address, s) => getAddress(`0x${(await reach(() => pub.getStorageAt({ address, slot: s }))).slice(26)}`);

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
  const describe = () => read(reads, "LedgerReads", "describe", [ledger]);
  const before = await describe();
  const layoutId = JSON.parse(readFileSync(repoFile("vectors/layout.json"), "utf8")).layoutId;
  if (!same(layoutId, before.layoutId)) fail("LAYOUT_CHANGED", `the artifacts are built for storage layout ${layoutId}, and the Realm has ${before.layoutId}. A layout change replaces every contract that reads the ledger's storage (readers, facets, the index decoder) and is outside this command. Nothing was sent.`);
  if (!same(HOT_ABI_ID, before.hotAbiId)) fail("HOT_ABI_CHANGED", `the artifacts have hot ABI ${HOT_ABI_ID}, and the Realm has ${before.hotAbiId}. The index is built for one hot ABI, so this needs a new index generation and is outside this command. Nothing was sent.`);
  const liveRevision = Number(before.revision);
  const manifestRevision = Number(dep.activation.revision);
  const newRevision = manifestRevision + 1;
  if (before.frozen) fail("FROZEN", "the Realm is frozen: its controller is gone and nothing can be activated. Nothing was sent.");
  // the file's index against the kernel's record of the file's revision, before any plan is made from it
  staleIndexCheck(dep, manifestRevision, await read(reads, "LedgerReads", "revisionAt", [ledger, manifestRevision]));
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

  // ---- a new index generation (--swap index) ----------------------------------------------------------------------------
  // The generation is built for this Realm's Types and pins a FilesFinalValidator of these artifacts. It carries a
  // store of the index the manifest names when that index's manifest declares every family the new generation keeps
  // there with the same id, from admission 1, under the same recipe (IndexReads._carriedCheck; docs/INDEX-BUILD.md
  // §3.5), and gets a fresh store otherwise. Carrying both stores, its two contracts are plain CREATE2. With a fresh
  // store they are created with it by one IndexDeployer, one creation per transaction (IndexDeployer.step;
  // docs/DESIGN.md §10.1: created in one call they were 92.4% of what one transaction may use), and the generation then
  // folds the whole history into the fresh store (`buildUnits`), one transaction per walk, before it can be activated.
  // Everything is planned from the manifest's index, so the same command after the activation plans the same thing.
  let ix = null;
  if (swap.index) {
    // this command drives one kind of build (BUILD_PROFILE): another kind is refused before anything is sent
    const calls = art("RealmIndex").abi.filter((x) => x.type === "function").map((x) => `${x.name}(${x.inputs.map((i) => i.type).join(",")})`);
    if (!calls.includes(BUILD_PROFILE.signature)) fail("BUILD_PROFILE", `the artifacts' RealmIndex has no ${BUILD_PROFILE.signature}: its build is not ${BUILD_PROFILE.name}, the one this command can drive. Use the upgrade command of the checkout those artifacts come from. Nothing was sent.`, EXIT.MISMATCH);
    if (releaseDigest !== null && !same(releaseBuild, BUILD_PROFILE.id)) fail("BUILD_PROFILE", `release/release.json names the index build ${releaseBuild ?? "(none)"}, and this command drives ${BUILD_PROFILE.id} (${BUILD_PROFILE.name}). Nothing was sent.`, EXIT.MISMATCH);
    const ids = TYPE_NAMES.map((t) => dep.typeIds?.[t]);
    const missing = TYPE_NAMES.filter((_, i) => !ids[i]);
    if (missing.length) fail("STATE_MISMATCH", `--deployment names no Type id for ${missing.join(", ")}: this release's index is built for those Types. Nothing was sent.`, EXIT.MISMATCH);
    if (!dep.index?.address || !dep.index?.reads?.address) usage("BAD_OPTION", `--deployment ${o.deployment} names no index and reads contract`);
    const liveIndex = getAddress(dep.index.address);
    const liveReads = getAddress(dep.index.reads.address);
    for (const [what, address] of [["the index", liveIndex], ["the index's reads contract", liveReads]]) {
      if ((await codeAt(address)) === "0x") fail("STATE_MISMATCH", `${what} of the manifest (${address}) holds no code on chain ${chainId}. Nothing was sent.`, EXIT.MISMATCH);
    }
    // the copy of that index's manifest the new generation is deployed with: its reads contract's manifest(), with the
    // reads contract's address and codehash (IIndexReads.liveManifestCopy); its hash is what the kernel recorded
    const manifestOut = art("IndexReads").abi.find((x) => x.type === "function" && x.name === "manifest").outputs;
    const theirs = await read(liveReads, "IndexReads", "manifest");
    const liveCopy = encodeAbiParameters([...manifestOut, { type: "address" }, { type: "bytes32" }], [...theirs, liveReads, await chainHash(liveReads)]);
    if (!same(keccak256(liveCopy), dep.index.manifestHash)) fail("STATE_MISMATCH", `the manifest of the index ${liveIndex}, read from its reads contract ${liveReads}, hashes to ${keccak256(liveCopy)}; --deployment records ${dep.index.manifestHash}. Nothing was sent.`, EXIT.MISMATCH);
    // The hash above pins the previous reader's runtime, including its immutable topic Types.
    // Changing either would reinterpret ancestors, even if the replacement rebuilt every store.
    const [topic, word] = await read(liveReads, "IndexReads", "topicTypes");
    for (const [t, pinned] of [[T.TOPIC, topic], [T.TOPIC_WORD, word]]) {
      if (!same(ids[t], pinned)) fail("STALE_DEPLOYMENT", `--deployment names ${ids[t]} for ${TYPE_NAMES[t]}, but the index at revision ${manifestRevision} uses ${pinned}. Nothing was sent.`, EXIT.MISMATCH);
    }
    const livePosting = getAddress(await read(liveIndex, "RealmIndex", "postingStore"));
    const liveBitmap = getAddress(await read(liveIndex, "RealmIndex", "bitmapStore"));
    // The shared generation helper uses IndexReads' manifest ABI and RealmIndex's immutable layout.
    const generationOf = (parts, reads) => checkFirst(parts.generation, ["IndexReads", "RealmIndex"])(reads);
    const create2Unit = async (unit, name, args, immutables, unitSalt, replaces) => {
      const initcode = deployData(name, args);
      const address = getContractAddress({ opcode: "CREATE2", from: factory, salt: unitSalt, bytecode: initcode });
      let runtime;
      try { runtime = runtimeOf(name, typeof immutables === "function" ? immutables(address) : immutables); } catch (e) { fail("ARTIFACTS", `${name}: ${e.message}`); }
      const have = await codeAt(address);
      if (have !== "0x" && !same(have, runtime)) fail("CODE_MISMATCH", `${name}: ${address} already holds code, and it is not the code these artifacts create there. Nothing was sent.`, EXIT.MISMATCH);
      return { unit, contract: name, address, replaces, salt: unitSalt, initcodeHash: keccak256(initcode), initcodeBytes: size(initcode), runtimeCodehash: keccak256(runtime), runtimeBytes: size(runtime), runtime, data: concat([unitSalt, initcode]), created: have !== "0x" };
    };
    // the validator and the decoder are code-addressed at salt 0: the same code is the contract that is already there
    const validator = await create2Unit("validator", "FilesFinalValidator", validatorArgs(ids), {}, ZERO, dep.contracts.FilesFinalValidator?.address ?? null);
    const decoder = await create2Unit("decoder", "IndexReplayDecoder", [], { LAYOUT_ID: layoutId }, ZERO, dep.contracts.IndexReplayDecoder?.address ?? null);
    // one that is the contract the manifest already names is no step of this run and keeps its manifest entry
    const changed = (u) => !u.replaces || !same(u.address, u.replaces);
    // which stores can be carried: the families this generation keeps in each, against the live manifest
    const name = Object.fromEntries([...POSTING_FAMILIES, ...BITMAP_FAMILIES].map((f) => [familyId(f).toLowerCase(), f]));
    const shape = indexParts({ ledger, decoder: decoder.address, posting: { address: livePosting, runtimeCodehash: ZERO }, bitmap: { address: liveBitmap, runtimeCodehash: ZERO }, ids, validator, liveCopy });
    const notCarried = (storeAddress) => shape.families
      .filter((f) => same(f.store, storeAddress) && BigInt(f.fromAdmission) !== NOT_MAINTAINED)
      .filter((f) => !theirs[1].some((t) => same(t.familyId, f.familyId) && same(t.store, storeAddress) && BigInt(t.fromAdmission) === 1n && same(t.recipe, f.recipe)
        && Number(t.kind) === f.kind && Number(t.universe) === f.universe && Number(t.shape) === f.shape && Number(t.liveSemantics) === f.liveSemantics))
      .map((f) => name[f.familyId.toLowerCase()] ?? f.familyId);
    const why = { posting: notCarried(livePosting), bitmap: notCarried(liveBitmap) };
    // the tests' switch (a rehearsal only): a fresh store although the live index keeps its families the same way
    const forced = (rehearsal && o.testFreshStores) || [];
    const fresh = { posting: why.posting.length > 0 || forced.includes("posting"), bitmap: why.bitmap.length > 0 || forced.includes("bitmap") };
    for (const k of forced) if (!why[k].length) why[k] = ["(nothing: the tests' switch)"];
    const stored = async (address) => ({ address, runtimeCodehash: await chainHash(address) });
    if (!fresh.posting && !fresh.bitmap) {
      const posting = await stored(livePosting);
      const bitmap = await stored(liveBitmap);
      const parts = indexParts({ ledger, decoder: decoder.address, posting, bitmap, ids, validator, liveCopy });
      const readsUnit = await create2Unit("reads", "IndexReads", parts.readsArgs, parts.readsImmutables, salt, liveReads);
      const generation = generationOf(parts, readsUnit);
      const indexUnit = await create2Unit("index", "RealmIndex", generation.args, generation.immutables, salt, liveIndex);
      units.push(...[validator, decoder].filter(changed), readsUnit, indexUnit);
      ix = { generation: indexUnit.address, codehash: indexUnit.runtimeCodehash, manifestHash: generation.manifestHash, reads: readsUnit, posting, bitmap, fresh, why, parts, replaces: liveIndex, deployer: null, creates: [] };
    } else {
      const count = (fresh.posting ? 1 : 0) + (fresh.bitmap ? 1 : 0);
      const plan = {
        hotAbiId: HOT_ABI_ID, decoder: decoder.address,
        // the plan names each creation code by its hash (zero: the store is carried); the code goes with its step
        postingInitcodeHash: fresh.posting ? keccak256(art("PostingStore").bytecode) : ZERO, postingFamilies: POSTING_FAMILIES.map(familyId), posting: fresh.posting ? ZERO_ADDRESS : livePosting,
        bitmapInitcodeHash: fresh.bitmap ? keccak256(art("BitmapStore").bytecode) : ZERO, bitmapFamilies: BITMAP_FAMILIES.map(familyId), bitmap: fresh.bitmap ? ZERO_ADDRESS : liveBitmap,
        readsInitcodeHash: keccak256(art("IndexReads").bytecode), generationInitcodeHash: keccak256(art("RealmIndex").bytecode),
        units: shape.units, specs: shape.specs, work: WORK_MODEL, topicTypeId: ids[T.TOPIC], topicWordTypeId: ids[T.TOPIC_WORD], liveManifest: liveCopy,
      };
      const runAbi = art("IndexDeployer").abi;
      const planHash = keccak256(encodeAbiParameters([runAbi.find((x) => x.type === "function" && x.name === "step").inputs[0]], [plan]));
      const deployer = await create2Unit("deployer", "IndexDeployer", [ledger, planHash], { LEDGER: ledger, PLAN_HASH: planHash }, salt, null);
      // the deployer creates by its own nonces: the fresh stores, then the reads contract, then the generation
      const at = (nonce) => getContractAddress({ opcode: "CREATE", from: deployer.address, nonce: BigInt(nonce) });
      const generationAddress = at(count + 2);
      let nonce = 1;
      const freshStore = (contract, families, capacity, more = {}) => {
        const address = at(nonce++);
        const runtime = runtimeOf(contract, { LEDGER: ledger, INITIAL_WRITER: generationAddress, ...more, ...familySlots(families, capacity) });
        return { contract, address, runtime, runtimeCodehash: keccak256(runtime) };
      };
      const posting = fresh.posting ? freshStore("PostingStore", POSTING_FAMILIES, 17) : await stored(livePosting);
      const bitmap = fresh.bitmap ? freshStore("BitmapStore", BITMAP_FAMILIES, 4, { FAMILY_LIVE_SCOPE: familyId("live-scope") }) : await stored(liveBitmap);
      const parts = indexParts({ ledger, decoder: decoder.address, posting, bitmap, ids, validator, liveCopy });
      const readsAddress = at(nonce++);
      const readsRuntime = runtimeOf("IndexReads", parts.readsImmutables(readsAddress));
      const reads = { contract: "IndexReads", address: readsAddress, runtime: readsRuntime, runtimeCodehash: keccak256(readsRuntime) };
      const generation = generationOf(parts, reads);
      const generationRuntime = runtimeOf("RealmIndex", generation.immutables(generationAddress));
      units.push(...[validator, decoder].filter(changed), deployer);
      ix = {
        generation: generationAddress, codehash: keccak256(generationRuntime), manifestHash: generation.manifestHash, reads, posting, bitmap, fresh, why, parts, replaces: liveIndex, deployer: deployer.address,
        creates: [...(fresh.posting ? [posting] : []), ...(fresh.bitmap ? [bitmap] : []), reads, { contract: "RealmIndex", address: generationAddress, runtime: generationRuntime, runtimeCodehash: keccak256(generationRuntime) }],
      };
      // one step of the deployer per creation, in the deployer's order: each carries the plan and its own creation code
      for (const c of ix.creates) {
        c.id = `step-${{ PostingStore: "posting", BitmapStore: "bitmap", IndexReads: "reads", RealmIndex: "generation" }[c.contract]}`;
        c.data = encodeFunctionData({ abi: runAbi, functionName: "step", args: [plan, art(c.contract).bytecode] });
      }
    }
    if (same(ix.generation, getAddress(before.index)) && Number(before.revision) === manifestRevision) fail("NOTHING_TO_SWAP", `the index: the artifacts give exactly the generation that is live at ${ix.generation}. Nothing was sent.`);
    for (const s of ["posting", "bitmap"]) log(`efs-upgrade: the ${s} store is ${fresh[s] ? `FRESH, built from the whole history: the live index does not keep ${why[s].join(", ")} as this generation does (another recipe, or not from admission 1)` : `carried (${ix[s].address})`}`);
  }

  // ---- the activation set: the live one with the next revision and the new components ---------------------------------
  const setJson = structuredClone(dep.activation.set);
  setJson.revision = newRevision;
  Object.assign(setJson.components, {
    ledgerImpl: next.ledger, ledgerImplCodehash: nextHash.ledger, registryImpl: next.registry, registryImplCodehash: nextHash.registry,
    ingress: next.ingress, ingressCodehash: nextHash.ingress, applyDelegate: next.apply, applyCodehash: nextHash.apply,
  });
  if (ix) Object.assign(setJson.components, { index: ix.generation, indexCodehash: ix.codehash, indexManifestHash: ix.manifestHash });
  setJson.migrationScope = [];
  setJson.migration = "0x";
  setJson.expectedExecutionSet = ZERO;
  const set = revive(setParam, setJson);
  set.expectedExecutionSet = setJson.expectedExecutionSet = executionSet(set, ledger);
  const activateData = encodeFunctionData({ abi: art("RealmController").abi, functionName: "activate", args: [set] });

  // ---- where the chain stands: before the activation, or already after it -----------------------------------------------
  const activated = liveRevision === newRevision && same(before.executionSet, set.expectedExecutionSet);
  if (activated) {
    // Recovery is read-only. The recorded component hashes do not check the bytes the
    // endpoint serves today, in particular the children created by IndexDeployer.step.
    for (const c of [...units, ...(ix?.creates ?? [])]) {
      if (!same(await codeAt(c.address), c.runtime)) fail("CODE_MISMATCH", `${c.contract}: the revision is already live but ${c.address} does not hold the expected runtime. Nothing was sent.`, EXIT.MISMATCH);
    }
  } else {
    if (liveRevision !== manifestRevision || !same(before.executionSet, dep.activation.executionSet)) {
      fail("STATE_MISMATCH", `the manifest describes revision ${manifestRevision} (execution set ${dep.activation.executionSet}); the chain is at revision ${liveRevision} (${before.executionSet}). The manifest is not the Realm's live state: use the manifest of the last upgrade. Nothing was sent.`, EXIT.MISMATCH);
    }
    if (!same(before.indexObligations, obligationsOf(liveSet.components))) fail("STATE_MISMATCH", "the live ledger's indexObligations disagree with its activation. Nothing was sent.", EXIT.MISMATCH);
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
  const referencePath = join(REPO_ROOT, referenceOf(pairKey(target, feeSchedule)));
  let reference = {};
  try { if (existsSync(referencePath)) reference = Object.fromEntries(readReference(referencePath, null).steps); } catch { /* no per-step figures: estimates only */ }
  const referenceName = referencePath.split("/").slice(-2).join("/");
  const estimate = async (call, overrides) => {
    try { return { gas: Number(BigInt(await rpc.call("eth_estimateGas", overrides ? [call, "latest", overrides] : [call, "latest"]))), error: null, cap: null }; } catch (e) {
      if (e.transport) fail("NODE_UNREACHABLE", `the node at ${shownRpc(o.rpc)} did not answer eth_estimateGas (${e.cause?.code ?? e.message}).`);
      return { gas: null, error: e.rpc?.data ? revertName(typeof e.rpc.data === "string" ? e.rpc.data : e.rpc.data?.data, art) : e.rpc?.message ?? e.message, cap: estimateCapOf(e) };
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
  // the generation's own steps: the deployer's steps (when a store is fresh) and the build. None can be estimated
  // before the contracts it calls exist, so each is estimated when it is sent; the balance this run asks for does not
  // count them, and a step that cannot be paid stops the run at its turn (the same command then goes on from there)
  const built = async () => ix !== null && (await codeAt(ix.generation)) !== "0x" && (await read(ix.generation, "RealmIndex", "replayReadiness")).ready;
  let indexReady = ix === null ? true : activated || (await built());
  const activateCall = { from: sender, to: controller, data: activateData };
  const unbuilt = { gas: null, error: "the generation is not built yet", cap: null };
  let first = null;
  if (!activated) {
    first = indexReady ? await estimate(activateCall, Object.keys(pendingCode).length ? pendingCode : null) : unbuilt;
    // a publication landed after the generation was found ready: the build has more to do, and no price yet
    if (ix && indexReady && first.error === BEHIND && !(await built())) [indexReady, first] = [false, unbuilt];
    if (first.gas === null && !Object.keys(pendingCode).length && indexReady) fail("ACTIVATION_WOULD_REVERT", `the activation would revert: ${first.error}. Nothing was sent by this run.`);
  }
  if (ix && !activated) {
    for (const c of ix.deployer ? ix.creates : []) {
      const there = (await codeAt(c.address)) !== "0x";
      rows.push({ id: c.id, what: `IndexDeployer.step: ${c.contract}`, address: ix.deployer, gas: there ? 0 : null, basis: there ? "already created" : "estimated when it is sent" });
    }
    rows.push({ id: "build", what: ix.deployer ? "build from history" : "build (moves the frontier)", address: ix.generation, gas: indexReady ? 0 : null, basis: indexReady ? "already built" : `estimated when it is sent: walks of at most ${buildUnits} units (--build-units)` });
  }
  if (activated) rows.push({ id: "activate", what: `activate revision ${newRevision}`, address: controller, gas: 0, basis: "already live" });
  else {
    const ref = reference.G20b ?? null;
    const st = await stateOf(null, Object.keys(pendingCode).length ? null : activateCall);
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
  const notPriced = notPricedOf(rows, buildUnits);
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
  for (const r of rows) log(`  ${r.id.padEnd(9)} ${r.what.padEnd(26)} ${r.address} ${r.gas === null || r.gas === undefined ? "NOT PRICED".padStart(11) : n(r.gas).padStart(11)} gas${r.gasLimit ? `, limit ${n(r.gasLimit)}` : ""} (${r.basis})`);
  for (const r of notPriced) log(`efs-upgrade: NOT PRICED: ${r.id} (${r.what}): ${r.why}. It is estimated when it is sent.`);
  log(`efs-upgrade: about ${n(totalGas)} gas${notPriced.length ? ` for the priced steps only, EXCLUDING ${notPriced.length} step(s) not priced (${notPriced.map((r) => r.id).join(", ")})` : ""}, ${eth(expectedWei)} at ${fee.expected} wei per gas (${fee.mode}); the run asks for a balance of ${eth(requiredWei)}${notPriced.length ? " (not counting them)" : ""}; the owner has ${eth(balance)}`);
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
    swap: { asked: swap.asked, units: swap.units.map((u) => SWAPPABLE[u]), added: swap.added.map((a) => SWAPPABLE[a.unit]), index: swap.index },
    index: ix === null ? null : { generation: ix.generation, runtimeCodehash: ix.codehash, manifestHash: ix.manifestHash, reads: ix.reads.address, posting: ix.posting.address, bitmap: ix.bitmap.address, fresh: ix.fresh, notCarried: ix.why, deployer: ix.deployer, replaces: ix.replaces },
    notSwappedButDifferent: ORDER.filter((u) => drift[u] && !swap.units.includes(u)).map((u) => SWAPPABLE[u]),
    units: units.map(({ runtime, data, ...u }) => u), estimate: { steps: rows, gas: totalGas, costWei: expectedWei.toString(), requiredBalanceWei: requiredWei.toString(), feePerGasWei: fee.expected.toString(), feeMode: fee.mode, reference: existsSync(referencePath) ? referenceName : null, notPriced, totalExcludes: notPriced.map((r) => r.id) },
    balanceWei: balance.toString(), alreadyActivated: activated, wouldStop,
  };
  if (o.dryRun) {
    log("efs-upgrade: dry run: nothing was sent");
    return { ok: true, dryRun: true, sent: 0, ...summary };
  }
  if (!activated && balance < requiredWei) fail("BALANCE", `the owner ${owner} has ${eth(balance)}; this run asks for ${eth(requiredWei)} (the estimate × ${gasMargin}, and at least each transaction's gas limit after the ones before it, at ${fee.ceiling} wei per gas, the most a transaction offers). Nothing was sent.`);

  // ---- the journal: one per --out, for one upgrade ------------------------------------------------------------------------
  mkdirSync(o.out, { recursive: true });
  const journalPath = join(o.out, "upgrade-journal.json");
  let journal = { schema: "efs-upgrade-journal/1", chainId, ledger, toRevision: newRevision, toExecutionSet: set.expectedExecutionSet, transactions: [] };
  if (existsSync(journalPath)) {
    const old = JSON.parse(readFileSync(journalPath, "utf8"));
    if (old.chainId !== chainId || !same(old.ledger, ledger) || !same(old.toExecutionSet, set.expectedExecutionSet)) fail("OUT_IN_USE", `${journalPath} is the journal of another upgrade (to execution set ${old.toExecutionSet}). Give an empty --out. Nothing was sent.`, EXIT.CONFLICT);
    journal = old;
  }
  const save = () => writeFileSync(journalPath, toJSON(journal));
  if (!activated && journal.transactions.some(claimsActivation)) noEvidence("a journaled activation is not live; will not resend it");
  if (!existsSync(journalPath)) save();
  // nothing of this account may be waiting: a transaction an earlier run sent is given time to be mined first
  const counts = async () => [Number(await reach(() => rpc.call("eth_getTransactionCount", [sender, "latest"]))), Number(await reach(() => rpc.call("eth_getTransactionCount", [sender, "pending"])))];
  for (const t0 = Date.now(); ;) {
    const [latest, pending] = await counts();
    if (pending <= latest) break;
    if (Date.now() - t0 > receiptTimeout) fail("PENDING", `the owner ${owner} has ${pending - latest} transaction(s) waiting to be mined. Nothing was sent by this run. Run the same command again when they are mined.`);
    await sleep(pollMs);
  }
  const receiptOf = async (hash, what) => {
    for (const t0 = Date.now(); ;) {
      const r = await reach(() => rpc.call("eth_getTransactionReceipt", [hash]));
      if (r && r.blockNumber) return r;
      if (Date.now() - t0 > receiptTimeout) fail("NOT_MINED", `${what}: ${hash} was sent and has no receipt after ${receiptTimeout / 1000} s. It is in ${journalPath}. Run the same command again: it waits for a transaction that is still pending, and goes on from what the chain has.`);
      await sleep(pollMs);
    }
  };
  let sent = 0;
  // A private class distinguishes our pre-sign sizing refusal from any later failure (even a
  // caller's log callback throwing an error with the same code after a mined transaction).
  class StepGasCap extends FixtureError {}
  // the other two ends a build step may go on from, once the chain says why (the loop below); never anything else
  class StepWouldRevert extends FixtureError { reason = null; }
  class StepReverted extends FixtureError {}
  const noteReceipt = async (entry, r) => {
    const { hash } = entry;
    Object.assign(entry, { status: BigInt(r.status) === 1n ? "success" : "reverted", blockNumber: Number(r.blockNumber), gasUsed: Number(BigInt(r.gasUsed)), effectiveGasPrice: r.effectiveGasPrice ? BigInt(r.effectiveGasPrice).toString() : fee.expected.toString() });
    // on a reservoir schedule: the state gas it drew, from the node's state diff where it serves one (best effort)
    if (reservoir) {
      const drawn = await reach(() => stateGasOf(rpc, hash, schedule));
      if (drawn) Object.assign(entry, { stateGas: drawn.stateGas, executionGas: entry.gasUsed - drawn.stateGas });
    }
    save();
  };
  const recordReceipt = async (entry, r) => {
    const { what, hash, gasLimit: gas } = entry;
    await noteReceipt(entry, r);
    if (entry.status !== "success") throw new StepReverted("TX_REVERTED", `${what}: ${hash} was mined and reverted (block ${entry.blockNumber}, ${n(entry.gasUsed)} gas). The Realm is unchanged by it.`);
    log(`efs-upgrade: ${what}: ${hash}, block ${entry.blockNumber}, ${n(entry.gasUsed)} gas (limit ${n(gas)}${entry.stateGas !== undefined ? `; state ${n(entry.stateGas)}, execution ${n(entry.executionGas)}` : ""})`);
    return entry;
  };
  const send = async (id, what, to, data, u = null) => {
    const call = { from: sender, to, data };
    const est = await estimate(call);
    if (est.gas === null && est.cap !== null) throw new StepGasCap("ESTIMATE_CAP", `${what} was not sent: the node refuses to estimate it (${est.error}): it caps eth_estimateGas below what this step needs. Run the same command again against an endpoint of chain ${chainId} without the cap.${sent ? ` ${sent} transaction(s) of this run were mined before it; the run goes on from what the chain has.` : ""}`);
    if (est.gas === null) throw Object.assign(new StepWouldRevert("WOULD_REVERT", `${what} would revert: ${est.error}. It was not sent.${sent ? ` ${sent} transaction(s) of this run were mined before it; run the same command again once the cause is removed.` : ""}`), { reason: est.error });
    const st = await stateOf(u, call);
    const { block, fee: feeNow } = await reach(() => fees.now());
    const limit = gasLimitFor({ reservoir, cap: txGasCap, blockGasLimit: block.gasLimit, estimate: est.gas, margin: gasMargin, state: st?.stateGas ?? null });
    if (!limit.ok) throw new StepGasCap("GAS_CAP", `${what} was not sent: ${limit.detail}${reservoir ? "" : ` (--tx-gas-cap ${n(txGasCap)}: ${txGasCapSource})`}; block gas limit ${n(block.gasLimit)}. It cannot fit one transaction.`);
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
      if (e.transport) fail("NODE_UNREACHABLE", `${what}: the node did not answer eth_sendRawTransaction (${e.cause?.code ?? e.message}); ${hash} may or may not have reached it. It is in ${journalPath}. Run the same command again.`);
      entry.status = "refused";
      entry.error = e.rpc?.message ?? e.message;
      save();
      fail("SEND_REFUSED", `${what}: the node refused the transaction (${entry.error}). Nothing of it is on the chain.`);
    }
    sent++;
    transportContext = `Verification failed after broadcast of ${what} (${hash}). Preserve ${journalPath} and retry with the same arguments.`;
    const r = await receiptOf(hash, what);
    // Leave an activation at "sent" until its revision and receipt agree.
    if (id === "activate") {
      if (r.status !== "0x0") return r;
      if (!same(r.transactionHash, hash) || !same((await describe()).executionSet, before.executionSet)) noEvidence("reported revert disagrees with the send or the ledger");
    }
    return recordReceipt(entry, r);
  };

  // ---- create, then activate ----------------------------------------------------------------------------------------------
  for (const u of activated ? [] : units) {
    if ((await codeAt(u.address)) === "0x") {
      await send(u.unit, `create ${u.contract}`, factory, u.data, u);
      const made = await codeAt(u.address);
      if (!same(made, u.runtime)) fail("CODE_MISMATCH", `${u.contract}: the code created at ${u.address} is not the code these artifacts give (${keccak256(made)} against ${u.runtimeCodehash}). The activation was not sent; the Realm is unchanged.`, EXIT.MISMATCH);
    } else log(`efs-upgrade: ${u.contract} is already at ${u.address}`);
  }
  // the generation: the deployer's steps (with a fresh store), one creation each and in its order, then the build,
  // until the generation says it is ready. A creation that is already there is not sent again: the deployer takes the
  // next step whoever sent the ones before, so a run that stopped part way goes on from the first one missing.
  if (ix && !activated) {
    for (const c of ix.creates) {
      if ((await codeAt(c.address)) === "0x") await send(c.id, `IndexDeployer.step: ${c.contract}`, ix.deployer, c.data);
      const made = await codeAt(c.address);
      if (!same(made, c.runtime)) fail("CODE_MISMATCH", `${c.contract}: the code the deployer created at ${c.address} is not the code these artifacts give (${keccak256(made)} against ${c.runtimeCodehash}). The activation was not sent; the Realm is unchanged.`, EXIT.MISMATCH);
    }
  }
  // The position of the build, both words and the generation's own answer from one block: a public RPC may serve each
  // request from another node, and a build anybody may continue moves between two requests.
  const position = async () => {
    const block = await reach(() => rpc.call("eth_blockNumber"));
    const word = (slot) => reach(() => rpc.call("eth_getStorageAt", [ix.generation, slot, block]));
    const [progress, walk] = [await word(BUILD_PROFILE.progressSlot), await word(BUILD_PROFILE.walkSlot)];
    const [processed, publication, gapped] = await reach(() => pub.readContract({ address: ix.generation, abi: art("RealmIndex").abi, functionName: "progress", blockNumber: BigInt(block) }));
    const p = decodeBuildPosition(progress, walk);
    if (!p || p.lastProcessed !== processed || p.lastPublication !== publication || (p.partThrough !== 0n) !== gapped) fail("BUILD_PROFILE", `the generation at ${ix.generation} does not keep its build position as ${BUILD_PROFILE.name} does (storage ${progress}, ${walk}; progress() answers ${processed}, ${publication}, ${gapped}, at block ${Number(block)}). This command cannot follow its build. The activation was not sent; the Realm is unchanged.`, EXIT.MISMATCH);
    return p;
  };
  const samePosition = (a, b) => a.lastProcessed === b.lastProcessed && a.partThrough === b.partThrough && a.walkAt === b.walkAt;
  const where = (p) => (p.partThrough === 0n ? `after admission ${p.lastProcessed}` : `inside publication ${p.lastPublication + 1n}, after admission ${p.partThrough}${p.walkAt === 0n ? "" : ", part way up a topic"}`);
  let walk = 0;
  let budget = buildUnits;
  const buildToReady = async () => {
    while (!(await built())) {
      const from = await position();
      const history = (await describe()).admissions;
      walk++;
      let entry = null;
      while (entry === null) {
        try {
          entry = await send(`build-${walk}`, `build the generation (walk ${walk}, ${where(from)}, at most ${budget} unit${budget === 1 ? "" : "s"})`, ix.generation, encodeFunctionData({ abi: art("RealmIndex").abi, functionName: "buildUnits", args: [budget] }));
        } catch (e) {
          // Anybody may continue the build, and publications go on landing: a walk estimated against one state and
          // mined against another may need more gas than it was given. It reverted whole, so nothing is lost; the next
          // walk is estimated from where the build stands now. With neither changed, the revert is about the build.
          if (e instanceof StepReverted && (!samePosition(from, await position()) || (await describe()).admissions !== history)) {
            log(`efs-upgrade: the history or the build moved while walk ${walk} was on its way; going on ${where(await position())}`);
            break;
          }
          // Too large for one transaction, or for the node's own estimate: refused before it was signed, so half the
          // units are safe to try. A build that only moves its frontier (every store carried) does the same work for any
          // number of units, and any other error is about the build itself: neither is tried again.
          if (!(e instanceof StepGasCap) || !ix.deployer) throw e;
          if (budget === 1) throw new StepGasCap(e.code, `One unit of the build, ${where(from)}, does not fit. The activation was not sent; the Realm is unchanged. ${e.message}`);
          budget = Math.floor(budget / 2);
          log(`efs-upgrade: walk ${walk} does not fit; trying ${budget} unit${budget === 1 ? "" : "s"}`);
        }
      }
      if (entry !== null && !(await built()) && samePosition(from, await position())) fail("BUILD_STALLED", `the build of ${ix.generation} did not move from ${where(from)} and the generation is not ready (its carried check may be failing: IndexReads.carriedCheck). The activation was not sent; the Realm is unchanged.`);
      // a walk that took under half the cap leaves room for twice the units
      if (entry !== null && budget < buildUnits && BigInt(entry.executionGas ?? entry.gasUsed) * 2n < BigInt(txGasCap)) budget = Math.min(buildUnits, budget * 2);
    }
  };
  if (ix && !activated) await buildToReady();
  // the tests' switch (a rehearsal only): stop here, as a run that was interrupted between the creations and the activation
  if (o.testStopBeforeActivate && rehearsal && !activated) fail("TEST_STOP", "stopped before the activation (the tests' switch)");
  // A publication may land between the last walk and the activation. The kernel then refuses the activation (the
  // generation is behind), the generation says it is not ready, and the build goes on from there. A mined revert names
  // no reason: if there was another one, the next estimate does. Every other refusal is final.
  let receipt = null;
  while (!activated && receipt === null) {
    try {
      receipt = await send("activate", `activate revision ${newRevision}`, controller, activateData);
    } catch (e) {
      const behind = e instanceof StepReverted || (e instanceof StepWouldRevert && e.reason === BEHIND);
      if (!ix || !behind || (await built())) throw e;
      log("efs-upgrade: a publication landed after the build was ready; building it before the activation");
      await buildToReady();
    }
  }
  if (activated) log(`efs-upgrade: revision ${newRevision} is already live`);

  // ---- check what the chain has now ---------------------------------------------------------------------------------------
  const after = await describe();
  if (Number(after.revision) !== newRevision || !same(after.executionSet, set.expectedExecutionSet) || !same(after.controller, controller) || !same(after.controllerOwner, owner)) noEvidence("the intended revision, controller or owner is not live");
  const activation = await reach(() => activationEvidence({ rpc, chainId, ledger, controller, owner, activateData, after, transactions: journal.transactions, receipt, abi: art("LedgerControl").abi }));
  if (activation.entry?.status === "sent") await recordReceipt(activation.entry, activation.receipt);
  const failures = [];
  let checks = 0;
  const eq = (what, got, want) => { checks++; if (!same(typeof got === "bigint" ? got.toString() : got, typeof want === "bigint" ? want.toString() : want)) failures.push(`${what}: chain ${got} != expected ${want}`); };
  /** For what other writers may move while this runs: it may have grown, and it may not have shrunk. */
  const atLeast = (what, got, least) => { checks++; if (BigInt(got) < BigInt(least)) failures.push(`${what}: chain ${got} is less than ${least}`); };
  eq("revision", Number(after.revision), newRevision);
  eq("executionSet", after.executionSet, set.expectedExecutionSet);
  eq("ledger executionSet()", await read(ledger, "LedgerCore", "executionSet"), set.expectedExecutionSet);
  eq("ledgerImpl", after.ledgerImpl, next.ledger);
  eq("ledgerImplCodehash", after.ledgerImplCodehash, nextHash.ledger);
  eq("ingress", after.ingress, next.ingress);
  eq("ingressCodehash", after.ingressCodehash, nextHash.ingress);
  eq("applyDelegate", after.applyDelegate, next.apply);
  eq("applyCodehash", after.applyCodehash, nextHash.apply);
  eq("registryImpl", after.registryImpl, next.registry);
  eq("registryImplCodehash", after.registryImplCodehash, nextHash.registry);
  eq("ledger proxy implementation slot", await slot(ledger, IMPLEMENTATION_SLOT), next.ledger);
  eq("registry proxy implementation slot", await slot(registry, IMPLEMENTATION_SLOT), next.registry);
  eq("LedgerCore.CONTROL", await read(ledger, "LedgerCore", "CONTROL"), next.control);
  eq("LedgerCore.CONTROL_CODEHASH", await read(ledger, "LedgerCore", "CONTROL_CODEHASH"), nextHash.control);
  eq("LedgerCore.INGRESS", await read(ledger, "LedgerCore", "INGRESS"), next.ingress);
  eq("LedgerCore.APPLY", await read(ledger, "LedgerCore", "APPLY"), next.apply);
  eq("registry activeRevision", Number(await read(registry, "TypeRegistry", "activeRevision")), newRevision);
  eq("registry implementation()", await read(registry, "TypeRegistry", "implementation"), next.registry);
  eq("registry ledger()", await read(registry, "TypeRegistry", "ledger"), ledger);
  const indexObligations = obligationsOf(set.components);
  eq("indexObligations", after.indexObligations, indexObligations);
  // what an activation must not move
  // the index: the new generation, one generation on, caught up with every admission; or untouched
  if (ix) {
    eq("index", after.index, ix.generation);
    eq("indexCodehash", after.indexCodehash, ix.codehash);
    eq("indexManifestHash", after.indexManifestHash, ix.manifestHash);
    // the kernel's indexGeneration is the revision that activated the index (LedgerControl: indexGeneration = set.revision)
    eq("indexGeneration", Number(after.indexGeneration), newRevision);
    atLeast("the generation's frontier", (await read(ix.generation, "RealmIndex", "progress"))[0], after.admissions);
    eq("the generation's reads contract", (await read(ix.generation, "RealmIndex", "readsContract"))[0], ix.reads.address);
    eq("the generation's posting store", await read(ix.generation, "RealmIndex", "postingStore"), ix.posting.address);
    eq("the generation's bitmap store", await read(ix.generation, "RealmIndex", "bitmapStore"), ix.bitmap.address);
  }
  for (const k of [...(ix ? [] : ["index", "indexCodehash", "indexGeneration", "indexManifestHash"]), "realmId", "layoutId", "hotAbiId", "controller", "controllerCodehash", "controllerOwner", "steward", "registry", "capabilities", "acceptedChainId", "limitsProfileId", "domainSeparator"]) eq(`unchanged ${k}`, after[k], before[k]);
  // the Realm is open while this runs: others may have written since it started, and nothing may have gone
  for (const k of ["catalogCount", "admissions", "records", "bindings", "publications"]) atLeast(`${k} kept`, after[k], before[k]);
  eq("not frozen", after.frozen, false);
  eq("idle", Number(after.phase), 0);
  eq("controller owner", await read(controller, "RealmController", "owner"), owner);
  // what was written before is still there: the root folder's record
  const directoryType = dep.typeIds?.["files-directory/1"];
  if (dep.root?.directoryRecordId && directoryType) eq("the root folder's record", (await read(ledger, "LedgerCore", "recordHeader", [dep.root.directoryRecordId]))[0], directoryType);
  // the write path under the new execution set: one small publication by the owner, simulated (eth_call), never sent
  let simulated = null;
  if (directoryType) {
    try {
      // the identity the owner writes as here: the one it settled, else the one its first write may name (DESIGN §7.6)
      const [, [who]] = await read(reads, "LedgerReads", "authorsOf", [ledger, [owner]]);
      const principal = who.keyBasis !== 0 || (who.contractBasis === 0 && who.mayStartAsKey) ? who.keyPrincipal : who.contractPrincipal;
      const body = filesDirectoryBody(principal, keccak256(stringToHex(`efs-upgrade/check/${newRevision}`)));
      const actions = [{ kind: ACTION.PUBLISH, typeId: directoryType, bodyHashOrRecordId: keccak256(body), purpose: ZERO, subject: ZERO, role: ZERO, target: ZERO, expectedRevision: 0n, saltOrStrength: ZERO }];
      const [nonce] = await read(ledger, "LedgerCore", "nonceOf", [principal]);
      const ctx = { nonce, deadline: 0n, expectedExecutionSet: set.expectedExecutionSet, expectedAcceptanceProfile: await read(next.ingress, "LedgerIngress", "acceptanceProfileOf", [ledger, actions]), expectedPrincipal: principal };
      const data = encodeFunctionData({ abi: art("LedgerCore").abi, functionName: "execute", args: [actions, [body], ctx, "0x"] });
      const sim = await pub.call({ account: owner, to: ledger, data });
      [simulated] = decodeFunctionResult({ abi: art("LedgerCore").abi, functionName: "execute", data: sim.data });
      atLeast("a simulated publication under the new execution set", simulated, after.publications + 1n);
    } catch (e) {
      checks++;
      failures.push(`a simulated publication under the new execution set: ${e.shortMessage ?? e.message}`);
    }
  }

  // ---- the new manifest, and what this run did -----------------------------------------------------------------------------
  // A send whose reply or receipt was lost may have been mined and paid for: the chain is asked once more for it.
  const isMined = (t) => t.status === "success" || t.status === "reverted";
  const minedHashes = () => new Set(journal.transactions.filter(isMined).map((t) => t.hash.toLowerCase()));
  for (const t of journal.transactions) {
    if (isMined(t) || minedHashes().has(t.hash.toLowerCase())) continue;
    const r = await reach(() => rpc.call("eth_getTransactionReceipt", [t.hash]));
    if (r?.blockNumber && same(r.transactionHash, t.hash)) await noteReceipt(t, r);
  }
  const tx = Object.fromEntries(journal.transactions.filter((t) => t.status === "success").map((t) => [t.id, t]));
  // what was paid: every mined transaction once, a reverted one too. One that was sent and has no receipt has no known
  // cost: the totals leave it out, and totalExcludes names it.
  const paidOnce = [...new Map(journal.transactions.filter(isMined).map((t) => [t.hash.toLowerCase(), t])).values()];
  const unresolved = journal.transactions.filter((t) => t.status === "sent" && !minedHashes().has(t.hash.toLowerCase())).map((t) => t.hash);
  const record = {
    schema: "efs-upgrade/1", ...summary,
    transactions: journal.transactions.map(({ what, ...t }) => ({ ...t, what, feeWei: t.gasUsed === undefined ? null : (BigInt(t.gasUsed) * BigInt(t.effectiveGasPrice)).toString() })),
    gasUsed: paidOnce.reduce((s, t) => s + t.gasUsed, 0),
    feeWei: paidOnce.reduce((s, t) => s + BigInt(t.gasUsed) * BigInt(t.effectiveGasPrice), 0n).toString(),
    totalExcludes: unresolved,
    verified: { ok: failures.length === 0, checks, failures },
  };
  writeFileSync(join(o.out, "efs-upgrade.json"), toJSON(record));
  const paths = { record: join(o.out, "efs-upgrade.json"), journal: journalPath, manifest: null };
  if (failures.length) {
    log(`efs-upgrade: FAILED: ${failures.length} of ${checks} checks:\n  ${failures.join("\n  ")}`);
    return { ok: false, sent, ...summary, verified: record.verified, transactions: record.transactions, gasUsed: record.gasUsed, feeWei: record.feeWei, totalExcludes: record.totalExcludes, ...paths };
  }
  const manifest = structuredClone(dep);
  manifest.activation = { ...dep.activation, revision: newRevision, executionSet: set.expectedExecutionSet, txHash: activation.txHash, blockNumber: activation.blockNumber, set: setJson };
  for (const u of units) manifest.contracts[u.contract] = { address: u.address, runtimeCodehash: u.runtimeCodehash, initcodeHash: u.initcodeHash, step: `upgrade-r${newRevision}`, salt: u.salt, replaces: u.replaces, txHash: tx[u.unit]?.hash ?? null, blockNumber: tx[u.unit]?.blockNumber ?? null };
  if (ix) {
    const step = `upgrade-r${newRevision}`;
    for (const c of ix.creates) manifest.contracts[c.contract] = { address: c.address, runtimeCodehash: c.runtimeCodehash, step, createdBy: ix.deployer, txHash: tx[c.id]?.hash ?? null, blockNumber: tx[c.id]?.blockNumber ?? null };
    manifest.index = {
      ...dep.index, address: ix.generation, runtimeCodehash: ix.codehash, reads: { address: ix.reads.address, runtimeCodehash: ix.reads.runtimeCodehash }, generation: Number(after.indexGeneration), manifestHash: ix.manifestHash,
      stores: { posting: ix.posting.address, bitmap: ix.bitmap.address }, families: JSON.parse(toJSON(ix.parts.families)), units: JSON.parse(toJSON(ix.parts.units)), digestSpecs: JSON.parse(toJSON(ix.parts.specs)), workModel: JSON.parse(toJSON(WORK_MODEL)),
      replaces: ix.replaces, freshStores: Object.keys(ix.fresh).filter((k) => ix.fresh[k]),
    };
  }
  manifest.index.indexObligations = indexObligations;
  Object.assign(manifest.proxies.ledger, { implementation: next.ledger, expectedImplementation: next.ledger });
  Object.assign(manifest.proxies.registry, { implementation: next.registry, expectedImplementation: next.registry });
  manifest.upgrades = [...(dep.upgrades ?? []), {
    revision: newRevision, executionSet: set.expectedExecutionSet, fromRevision: manifestRevision, fromExecutionSet: dep.activation.executionSet,
    swapped: units.map((u) => ({ contract: u.contract, address: u.address, replaces: u.replaces })), releaseDigest, txHash: activation.txHash, blockNumber: activation.blockNumber,
    // Later publications advance progress but do not change the build captured by this revision.
    ...(ix ? { index: { address: ix.generation, replaces: ix.replaces, freshStores: Object.keys(ix.fresh).filter((k) => ix.fresh[k]), builtThrough: Number(after.revisionAdmissionHigh) } } : {}),
  }];
  // the manifest keeps its own schema version (a deployment written before targets stays efs-deployment/1)
  const manifestSchema = `efs-deployment-${String(manifest.schema).split("/")[1]}.schema.json`;
  const errs = validate(JSON.parse(toJSON(manifest)), manifestSchema);
  if (errs.length) fail("MANIFEST", `the new manifest does not validate against schemas/${manifestSchema}: ${errs.join("; ")}. The upgrade is on the chain; ${paths.record} has what was done.`);
  paths.manifest = join(o.out, "efs-deployment.json");
  writeFileSync(paths.manifest, toJSON(manifest));
  log(`efs-upgrade: OK: revision ${newRevision}, execution set ${set.expectedExecutionSet}; ${checks} checks; ${unresolved.length ? "at least " : ""}${n(record.gasUsed)} gas, ${eth(record.feeWei)} paid by this journal's transactions${unresolved.length ? `, EXCLUDING ${unresolved.length} sent transaction(s) with no receipt (${unresolved.join(", ")}): run the same command again to look for them` : ""}`);
  log(`efs-upgrade: the new manifest is ${paths.manifest}. The SDK and the client need it: the old execution set is refused from now on.`);
  return { ok: true, sent, ...summary, verified: record.verified, transactions: record.transactions, gasUsed: record.gasUsed, feeWei: record.feeWei, totalExcludes: record.totalExcludes, simulatedPublication: simulated === null ? null : Number(simulated), ...paths };
}

// ---- CLI -----------------------------------------------------------------------------------------------------------

const VALUES = ["deployment", "rpc", "chain-id", "target", "swap", "salt", "key-file", "artifacts", "out", "fee-schedule", "gas-margin", "fee-multiplier", "priority-fee", "tx-gas-cap", "receipt-timeout", "poll-ms", "build-units"];
const FLAGS = ["dry-run", "json", LIVE_FLAG];
/** A flag that may be followed by a value (the deploy tool's). */
const OPTIONAL = ["fixed-base-fee"];
const USAGE = `usage: node tools/efs-upgrade.mjs --deployment FILE --rpc URL --chain-id N --swap LIST --out DIR [options]
  --deployment FILE     the Realm's current manifest (efs-deployment.json of the deployment, or of the last upgrade)
  --rpc URL             the JSON-RPC endpoint; else the EFS_DEPLOY_RPC variable
  --chain-id N          the chain the manifest is on
  --swap LIST           none, or one or more of index, ingress, apply, control, ledger, registry, separated by commas.
                        A new ingress or apply delegate brings a new LedgerControl; any of the three brings a new
                        LedgerCore. The registry stands alone. index: a new index generation (the laws, the lists):
                        it carries a store of the live index when that index keeps every family the same way, and
                        builds a fresh store from the whole history otherwise
  --build-units N       most units per walk (1-${MAX_BUILD_UNITS}, default ${DEFAULTS.buildUnits}). A unit is one admitted action, or one
                        ancestor of a tag's topic. A walk too large for one transaction is tried again at half the
                        units, down to 1; the build goes on from where the last walk stopped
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
                        only this checkout's committed artifacts/<target>/. A set built for another target than the
                        deployment's is refused (ARTIFACT_TARGET)
  --target prague|shanghai   the target the deployment runs, for a manifest written before targets (efs-deployment/1);
                        an efs-deployment/2 manifest names it
  --salt 0x…            the CREATE2 salt of the new contracts (default zero). Another salt puts the same code at
                        another address: how a swap is rehearsed
  --dry-run             read the chain, print what would be done, send nothing
  --json                the result as one JSON line on stdout (the log goes to stderr)
  --${LIVE_FLAG}   needed to SEND to an RPC that is not a local anvil or Hardhat node
                        (then only to Sepolia, 11155111). While NETWORK_HOLD is set in this file, every RPC that
                        is not a loopback anvil or Hardhat node is refused (NETWORK_HOLD), with this flag and
                        with --dry-run too; a reviewed commit lifts it, no flag does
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
      env, rpc, deployment: o.deployment, chainId: o["chain-id"], swap: o.swap, target: o.target, salt: o.salt, keyFile: o["key-file"], artifacts: o.artifacts, out: o.out,
      feeSchedule: o["fee-schedule"], gasMargin: o["gas-margin"], feeMultiplier: o["fee-multiplier"], priorityFee: o["priority-fee"], txGasCap: o["tx-gas-cap"], receiptTimeout: o["receipt-timeout"], pollMs: o["poll-ms"], buildUnits: o["build-units"],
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
