// SPDX-License-Identifier: MIT
// Writes artifacts/poll-artifacts.json from this project's forge build (run `forge build` here first).
// The file is what the deploy tool, the SDK and the client read: ABIs, bytecode, selectors, the CREATE2 addresses,
// the runtime code hashes a reader pins a gate by, and poll-id vectors. Nothing here reads a chain.
//   node integrations/poll/tools/build-artifacts.mjs [--check]     --check: fail if the committed file differs
//   node integrations/poll/tools/build-artifacts.mjs --digest [PATH] the sha256 of the committed file (or PATH) without any
//                                                                    deployment; refuses a file recording a rehearsal
//                                                                   recorded in it: the build digest the runbooks quote (no forge needed)
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { concat, encodeAbiParameters, getAddress, getContractAddress, keccak256, numberToHex, pad, stringToHex } from "viem";
import { FACTORY_RUNTIME, FACTORY_RUNTIME_CODEHASH, SAFE_FACTORY as SAFE } from "../../../tools/deploy-plan.mjs";

const here = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(here, "artifacts", "poll-artifacts.json");
const art = (name) => JSON.parse(readFileSync(join(here, "out", `${name}.sol`, `${name}.json`), "utf8"));

/** Arachnid's deterministic deployment proxy: the same address on every chain that has it. */
export const FACTORY = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
export const SALT = keccak256(stringToHex("efs.integrations.poll/1"));
/** Humanode's BiomapperLog by chain id (https://docs.biomapper.hmnd.app/contract-addresses/), for the chains a gate
 *  is published for through Arachnid's proxy at its canonical address. Humanode mainnet (5234) is in SAFE_CHAINS
 *  below: the canonical proxy cannot exist there. */
export const BIOMAPPER_LOG = { 14853: "0x3f2B3E471b207475519989369d5E4F2cAbd0A39F" };
/** The Safe singleton factory (github.com/safe-global/safe-singleton-factory): the same 69-byte runtime as Arachnid's
 *  proxy, created on each chain by Safe's own deployer, at the same address on every chain that has it. */
export const SAFE_FACTORY = getAddress(SAFE.address);
/** The chains where Arachnid's proxy is absent and cannot be created (its presigned transaction offers 100 gwei a gas;
 *  Humanode's fixed base fee is 715,000 gwei), and the Safe singleton factory is there. The contracts go through it
 *  with the same salt, so every address is known before the deployment. The TEST gate is never deployed on these
 *  chains. `factorySeen`: where the factory's code was read on the real chain (eth_getCode, public chain data). */
export const SAFE_CHAINS = {
  5234: { chain: "Humanode mainnet", realMoney: true, biomapperLog: "0x877Bb6c2d22918563c4688e68b62c2F678Cc0BFD", factorySeen: { block: 21041034, runtimeBytes: 69, runtimeCodeHash: FACTORY_RUNTIME_CODEHASH } },
};
/** What the real BiomapperLog is on the chain, read with eth_getCode and eth_getStorageAt (test/fixtures holds the
 *  runtime). It is an EIP-1967 proxy: `runtimeCodeHash` is the proxy's own code, which is what tells it from the
 *  local stand-in at the same address. The implementation behind it can be changed by the proxy's admin; the one
 *  seen at `block` is recorded so that a reader can notice a change, not as something to require. */
export const BIOMAPPER_LOG_PIN = {
  14853: {
    runtimeCodeHash: "0x0ab983579708e4fad917e40fe39d1bbb2d46f655090182bf2eff604aeba9642b", runtimeBytes: 2148, proxy: "EIP-1967",
    seen: { block: 17410219, implementation: "0xC952d69db3dD7926fE181B5012b444D86865016C", implementationRuntimeCodeHash: "0xdf9b5c559ac2f22f9f5188a2594901b54c9d88aa36675df37dfafde0b422780b", admin: "0x5eB55A8b564C2295b2E786F3A9bd9128950D2291" },
  },
  // read 2026-12-09 from https://explorer-rpc-http.mainnet.stages.humanode.io at block 21,040,781 (eth_getCode,
  // eth_getStorageAt of the EIP-1967 slots); Biomapper 0x45E7…51B3 holds the same 2,206-byte proxy code
  5234: {
    runtimeCodeHash: "0x705b7ef234767bd6917de9215955288b677c1ea7110e81e3d422d2b8f29589ad", runtimeBytes: 2206, proxy: "EIP-1967",
    seen: { block: 21040781, implementation: getAddress("0x5ea41fa2d1f2e9c858f995a34c0bb54eb19b9eca"), implementationRuntimeCodeHash: "0x77f85f8de70b72696ad3dfea883fd0b1c8a269331671eca089e5403c09e160bc", admin: getAddress("0xf732e8d18e1ae1f629ff5bdadbb443dc6fbc6621") },
  },
};
export const CHAIN_NAMES = { 14853: "Humanode Testnet 5", 5234: "Humanode mainnet" };
export const POLL_DOMAIN = keccak256(stringToHex("efs.integrations.GatedPoll.poll/1"));

export const create2 = (initcode) => getContractAddress({ opcode: "CREATE2", from: FACTORY, salt: SALT, bytecode: initcode });
/** The same rule through a factory at another address (the Safe singleton factory, SAFE_CHAINS). */
export const create2At = (factory, initcode) => getContractAddress({ opcode: "CREATE2", from: getAddress(factory), salt: SALT, bytecode: initcode });
/** The proxy's runtime code hash, pinned here (the same value as tools/deploy-plan.mjs FACTORY_RUNTIME_CODEHASH and
 *  SAFE_FACTORY.runtimeCodehash; checked below against the runtime Arachnid's presigned transaction carries). The proxy
 *  keeps no state and reads none: its code alone says what it does, so this hash is the whole proof that an address
 *  is the proxy, whoever created it. */
export const PROXY_RUNTIME_CODEHASH = "0x2fa86add0aed31f33a762c9d88e807c475bd51d0f52bd0955754b2608f7e4989";
if (PROXY_RUNTIME_CODEHASH !== FACTORY_RUNTIME_CODEHASH || PROXY_RUNTIME_CODEHASH !== SAFE.runtimeCodehash || keccak256(FACTORY_RUNTIME()) !== PROXY_RUNTIME_CODEHASH) throw new Error("the pinned proxy runtime hash is not the presigned transaction's");
/** The init code a gate is created with: its creation code, then its constructor argument. */
export const gateInitcode = (contracts, log) => concat([contracts.BiomapperGate.creation, encodeAbiParameters([{ type: "address" }], [log])]);
export const pollId = (p) => keccak256(encodeAbiParameters(
  [{ type: "bytes32" }, { type: "bytes32" }, { type: "address" }, { type: "bytes32" }, { type: "uint16" }, { type: "bytes32" }],
  [POLL_DOMAIN, p.author, p.gate, p.scope, p.choices, p.subject]));
/** Runtime code with every immutable reference filled by `word` (32 bytes). */
export function fillImmutables(runtime, refs, word) {
  let code = runtime.slice(2);
  for (const { start, length } of refs) code = code.slice(0, start * 2) + word.slice(2).padStart(length * 2, "0") + code.slice((start + length) * 2);
  return `0x${code}`;
}

/** The canonical signature of an ABI item, tuples spelled out: `vote((bytes32,address,bytes32,uint16,bytes32),uint16)`. */
const typeOf = (i) => (i.type.startsWith("tuple") ? `(${i.components.map(typeOf).join(",")})${i.type.slice(5)}` : i.type);
export const signatureOf = (item) => `${item.name}(${item.inputs.map(typeOf).join(",")})`;
const topicOf = (item) => keccak256(stringToHex(signatureOf(item)));

function describe(name) {
  const a = art(name);
  const fn = a.abi.filter((x) => x.type === "function"), ev = a.abi.filter((x) => x.type === "event"), er = a.abi.filter((x) => x.type === "error");
  // selectors are the hash of the spelled-out signature; the compiler's own list must agree for every function
  const selectors = Object.fromEntries(fn.map((x) => [signatureOf(x), topicOf(x).slice(0, 10)]));
  for (const [sig, id] of Object.entries(a.methodIdentifiers ?? {})) if (selectors[sig] !== `0x${id}`) throw new Error(`${name}: selector of ${sig} is ${selectors[sig]}, the compiler says 0x${id}`);
  if (Object.keys(selectors).length !== Object.keys(a.methodIdentifiers ?? {}).length) throw new Error(`${name}: the function list differs from the compiler's`);
  return {
    abi: a.abi,
    selectors,
    errors: Object.fromEntries(er.map((x) => [signatureOf(x), topicOf(x).slice(0, 10)])),
    events: Object.fromEntries(ev.map((x) => [signatureOf(x), topicOf(x)])),
    creation: a.bytecode.object,
    creationCodeHash: keccak256(a.bytecode.object),
    runtimeBytes: (a.deployedBytecode.object.length - 2) / 2,
    _runtime: a.deployedBytecode.object,
    _refs: Object.values(a.deployedBytecode.immutableReferences ?? {}).flat(),
  };
}

/** A Biomapper gate's entry in `pins.gates`. */
const gatePin = (chainId, g) => ({ chainId: Number(chainId), address: g.address, runtimeCodeHash: g.runtimeCodeHash, kind: "efs.gate.biomapper/1", badge: "verified-humans", biomapperLog: g.biomapperLog, biomapperLogRuntimeCodeHash: BIOMAPPER_LOG_PIN[chainId].runtimeCodeHash, biomapperLogIs: { runtimeBytes: BIOMAPPER_LOG_PIN[chainId].runtimeBytes, proxy: BIOMAPPER_LOG_PIN[chainId].proxy, seen: BIOMAPPER_LOG_PIN[chainId].seen, note: "the hash is of the proxy's own code; its admin can change the implementation, and the one seen at that block is recorded only so that a change can be noticed" } });
const isAddress = (v) => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
const isHash = (v) => typeof v === "string" && /^0x[0-9a-f]{64}$/.test(v);

/** What a deployment on a Safe-factory chain recorded, read from an artifact file: null while every contract of the
 *  chain is only predicted. */
export function recordOf(artifacts, chainId) {
  const e = artifacts?.safeFactory?.byChain?.[chainId];
  if (!e || Object.values(e.contracts).every((c) => c.predicted === true)) return null;
  return { rehearsal: e.rehearsal === true, contracts: Object.fromEntries(Object.entries(e.contracts).map(([k, c]) => [k, { address: c.address, transaction: c.transaction }])) };
}

/** The artifact file with a deployment on a Safe-factory chain written in: each contract's transaction (information
 *  only: the proof is the state) and `predicted: false`. The addresses cannot change: each must be the predicted one,
 *  CREATE2(the Safe factory, salt, its published creation code with the real constructor argument), checked here.
 *  Pure: nothing is read from a chain. */
export function recordDeployment(artifacts, chainId, rec) {
  const out = structuredClone(artifacts);
  const e = out.safeFactory?.byChain?.[chainId];
  if (!e) throw new Error(`chain ${chainId} is not a Safe-factory chain of this artifact file`);
  if (recordOf(out, chainId) !== null) throw new Error(`chain ${chainId} already has a recorded deployment`);
  const c = out.contracts;
  const expect = { BiomapperGate: create2At(SAFE_FACTORY, gateInitcode(c, e.contracts.BiomapperGate.biomapperLog)), GatedPoll: create2At(SAFE_FACTORY, c.GatedPoll.creation) };
  const tx = (t) => (t === null || t === undefined ? null : (() => { if (!isHash(t.hash)) throw new Error("a transaction hash is not 32 bytes of hex"); return { hash: t.hash, block: Number(t.block) }; })());
  for (const [name, address] of Object.entries(expect)) {
    const got = rec.contracts?.[name]?.address;
    if (!isAddress(got) || getAddress(got) !== address || e.contracts[name].address !== address) throw new Error(`${name}: the recorded address ${got} is not CREATE2(Safe factory ${SAFE_FACTORY}, salt, its published creation code) = ${address}`);
    Object.assign(e.contracts[name], { predicted: false, transaction: tx(rec.contracts[name].transaction) });
  }
  if (rec.rehearsal) e.rehearsal = true;
  return out;
}

/** The artifact file as it was before any deployment was written into it: what build() produces from the compiler's
 *  output alone, and what the runbooks' digest is of. */
export function unrecorded(artifacts) {
  const out = structuredClone(artifacts);
  for (const e of Object.values(out.safeFactory?.byChain ?? {})) {
    for (const c of Object.values(e.contracts)) Object.assign(c, { predicted: true, transaction: null });
    delete e.rehearsal;
  }
  return out;
}
export const serialize = (artifacts) => JSON.stringify(artifacts, null, 2) + "\n";

export function build(prior = undefined) {
  const out = { GatedPoll: describe("GatedPoll"), TestGate: describe("TestGate"), BiomapperGate: describe("BiomapperGate") };
  for (const name of ["GatedPoll", "TestGate"]) {
    const c = out[name];
    if (c._refs.length) throw new Error(`${name} has immutables: its code would differ by deployment`);
    c.address = create2(c.creation);
    c.runtime = c._runtime;
    c.runtimeCodeHash = keccak256(c._runtime);
  }
  const g = out.BiomapperGate;
  if (g._refs.length === 0) throw new Error("BiomapperGate has no immutable reference");
  g.constructor = "constructor(address biomapperLog)";
  g.immutables = { BIOMAPPER_LOG: g._refs };
  g.runtimeTemplate = fillImmutables(g._runtime, g._refs, pad("0x00", { size: 32 }));
  g.byChain = Object.fromEntries(Object.entries(BIOMAPPER_LOG).map(([chainId, log]) => {
    const initcode = concat([g.creation, encodeAbiParameters([{ type: "address" }], [log])]);
    const runtime = fillImmutables(g._runtime, g._refs, pad(log, { size: 32 }).toLowerCase());
    return [chainId, { chain: CHAIN_NAMES[chainId], biomapperLog: log, biomapperLogRuntimeCodeHash: BIOMAPPER_LOG_PIN[chainId].runtimeCodeHash, address: create2(initcode), runtime, runtimeCodeHash: keccak256(runtime) }];
  }));
  for (const [chainId, { biomapperLog: log }] of Object.entries(SAFE_CHAINS)) {
    const runtime = fillImmutables(g._runtime, g._refs, pad(log, { size: 32 }).toLowerCase());
    g.byChain[chainId] = { chain: CHAIN_NAMES[chainId], biomapperLog: log, biomapperLogRuntimeCodeHash: BIOMAPPER_LOG_PIN[chainId].runtimeCodeHash, address: create2At(SAFE_FACTORY, gateInitcode({ BiomapperGate: g }, log)), runtime, runtimeCodeHash: keccak256(runtime), deployedThrough: `the Safe singleton factory ${SAFE_FACTORY}: safeFactory.byChain` };
  }
  const safePoll = create2At(SAFE_FACTORY, out.GatedPoll.creation);
  for (const c of Object.values(out)) { delete c._runtime; delete c._refs; }

  const t5 = out.BiomapperGate.byChain[14853];
  const vectors = [
    { name: "plain", poll: { author: pad("0x1111111111111111111111111111111111111111", { size: 32 }), gate: "0x2222222222222222222222222222222222222222", scope: numberToHex(16613195, { size: 32 }), choices: 3, subject: keccak256(stringToHex("efs-poll/1 vector")) } },
    { name: "Testnet 5 Biomapper gate, the generation that began at block 16613195", poll: { author: pad("0x1111111111111111111111111111111111111111", { size: 32 }), gate: t5.address, scope: numberToHex(16613195, { size: 32 }), choices: 3, subject: keccak256(stringToHex("efs-poll/1 vector")) } },
    { name: "the test gate, one choice", poll: { author: pad("0x01", { size: 32 }), gate: out.TestGate.address, scope: keccak256(stringToHex("rehearsal 1")), choices: 1, subject: pad("0x00", { size: 32 }) } },
    { name: "256 choices, a contract principal as author", poll: { author: keccak256(stringToHex("a contract principal")), gate: "0x00000000000000000000000000000000000000aa", scope: pad("0x00", { size: 32 }), choices: 256, subject: keccak256("0x") } },
  ].map((v) => ({ ...v, pollId: pollId(v.poll) }));

  let doc = {
    schema: "efs-poll-artifacts/1",
    what: "GatedPoll (one account, one vote, behind a gate) and its two gates. Outside the EFS release: nothing here is in release/release.json.",
    compiler: { solc: "0.8.37", evmVersion: "shanghai", optimizerRuns: 10000, metadata: "none", project: "integrations/poll" },
    factory: { name: "arachnid", address: FACTORY, salt: SALT, saltPreimage: "efs.integrations.poll/1", rule: "address = CREATE2(factory, salt, creation code followed by the ABI-encoded constructor arguments)" },
    safeFactory: {
      rule: "On a chain listed here Arachnid's proxy cannot exist, and the Safe singleton factory is there: the same 69-byte runtime (runtimeCodeHash below) at its own address. BiomapperGate and GatedPoll go through it with the same salt and the same rule as `factory`, so their addresses are known before the deployment: `predicted: true` says no deployment has been recorded here yet. Whether a contract is deployed is decided only by finding its runtime code hash at its address on that chain, never by this file. The proof of each contract is state anyone can read: the factory's runtime code hash is the proxy's (it keeps and reads no state, so its code is all it is); each contract's address is CREATE2(factory, salt, its published creation code with the constructor argument shown); its runtime code hash matches. Transaction hashes are information, not the proof. The factory is open to anyone: anyone can create these same contracts at these same addresses first, which changes nothing (same code, no constructor state but the gate's BiomapperLog address). The TEST gate is never deployed on these chains by this tool; anyone can create it through the same factory, so a reader never gives it more than its \"test\" badge.",
      factory: { name: "safe-singleton-factory", address: SAFE_FACTORY, runtimeCodeHash: PROXY_RUNTIME_CODEHASH, runtimeBytes: (FACTORY_RUNTIME().length - 2) / 2, source: "github.com/safe-global/safe-singleton-factory: the same runtime as Arachnid's proxy at 0x4e59b44847b379578588920cA78FbF26c0B4956C" },
      byChain: Object.fromEntries(Object.entries(SAFE_CHAINS).map(([chainId, x]) => [chainId, {
        chain: x.chain, realMoney: x.realMoney, testGate: "never deployed on this chain by deploy.mjs: it refuses it", factorySeen: x.factorySeen,
        contracts: {
          BiomapperGate: { address: out.BiomapperGate.byChain[chainId].address, predicted: true, initcodeHash: keccak256(gateInitcode({ BiomapperGate: out.BiomapperGate }, x.biomapperLog)), runtimeCodeHash: out.BiomapperGate.byChain[chainId].runtimeCodeHash, runtimeBytes: out.BiomapperGate.runtimeBytes, constructorArgs: [x.biomapperLog], biomapperLog: x.biomapperLog, biomapperLogRuntimeCodeHash: BIOMAPPER_LOG_PIN[chainId].runtimeCodeHash, transaction: null },
          GatedPoll: { address: safePoll, predicted: true, initcodeHash: out.GatedPoll.creationCodeHash, runtimeCodeHash: out.GatedPoll.runtimeCodeHash, runtimeBytes: out.GatedPoll.runtimeBytes, constructorArgs: [], transaction: null },
        },
      }])),
    },
    pollDomain: POLL_DOMAIN,
    pollIdRule: "pollId = keccak256(abi.encode(pollDomain, bytes32 author, address gate, bytes32 scope, uint16 choices, bytes32 subject))",
    // What a reader may say about a poll. It says "verified humans" only when the poll's chain, counter and gate are
    // all here with these runtime code hashes, and the node is that chain itself (a local chain can carry the same
    // chain id, addresses and code over a stand-in Biomapper). The TEST gate is the same code on every chain.
    pins: {
      identity: "A contract is pinned by its chain, its ADDRESS and its runtime code hash together, never by the code hash alone: creation code can write storage before it returns the same runtime, so a contract with the pinned hash at another address can hold other counts. A pin says where a contract is or will be: it is deployed only where a reader finds the pinned runtime code hash at that address on that chain, never because this file lists it.",
      rule: "\"verified-humans\" needs all of: the chain is listed here; the counter's address and runtime code hash match; the gate's address and runtime code hash match; the code at the gate's biomapperLog has biomapperLogRuntimeCodeHash (the local stand-in at that address does not); the node does not answer web3_clientVersion as anvil or Hardhat; the poll's scope is a generation of that BiomapperLog. A failed read is unknown, never a badge. A gate's KIND() is a courtesy and proves nothing.",
      counters: [
        ...Object.keys(BIOMAPPER_LOG).map((chainId) => ({ chainId: Number(chainId), address: out.GatedPoll.address, runtimeCodeHash: out.GatedPoll.runtimeCodeHash })),
        ...Object.keys(SAFE_CHAINS).map((chainId) => ({ chainId: Number(chainId), address: safePoll, runtimeCodeHash: out.GatedPoll.runtimeCodeHash })),
      ],
      gates: [
        ...[...Object.keys(BIOMAPPER_LOG), ...Object.keys(SAFE_CHAINS)].map((chainId) => gatePin(chainId, out.BiomapperGate.byChain[chainId])),
        { chainId: "any", address: out.TestGate.address, runtimeCodeHash: out.TestGate.runtimeCodeHash, kind: "efs.gate.TEST/1", badge: "test" },
      ],
    },
    contracts: out,
    vectors,
  };
  // a deployment written into the committed file is a fact about a chain, not about the build: carried forward, and
  // checked against this build's bytes (recordDeployment refuses an address the published creation code does not give)
  const committed = prior === undefined ? (existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : null) : prior;
  return carryRecords(doc, committed);
}

/** `doc` (a fresh build) with the deployments `committed` records carried into it. A rehearsal's record is refused:
 *  it must never be committed, and `build-artifacts --check` fails on it. */
export function carryRecords(doc, committed) {
  let out = doc;
  for (const chainId of Object.keys(SAFE_CHAINS)) {
    const rec = recordOf(committed, chainId);
    if (rec === null) continue;
    if (rec.rehearsal) throw new Error(`${OUT}: the deployment recorded for chain ${chainId} is a REHEARSAL's; it must never be committed`);
    out = recordDeployment(out, chainId, rec);
  }
  return out;
}

/** The build digest: sha256 of the artifact file as build() writes it before any deployment is recorded in it. */
export const buildDigest = (artifacts) => createHash("sha256").update(serialize(unrecorded(artifacts))).digest("hex");

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--digest")) {
  // --digest PATH: the digest of another copy of the file (the one a deployment run wrote), which must record no rehearsal
  const at = process.argv[process.argv.indexOf("--digest") + 1];
  const doc = JSON.parse(readFileSync(at && !at.startsWith("--") ? at : OUT, "utf8"));
  try { carryRecords(unrecorded(doc), doc); } catch (e) { console.error(`build-artifacts: ${e.message}`); process.exit(1); }
  console.log(`poll build digest ${buildDigest(doc)}`);
} else if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let text;
  try { text = serialize(build()); } catch (e) { console.error(`build-artifacts: ${e.message}`); process.exit(1); }
  if (process.argv.includes("--check")) {
    if (readFileSync(OUT, "utf8") !== text) { console.error("poll-artifacts.json is not what this build produces: run node integrations/poll/tools/build-artifacts.mjs"); process.exit(1); }
    console.log("poll-artifacts.json matches the build");
  } else {
    writeFileSync(OUT, text);
    const d = JSON.parse(text);
    console.log(`GatedPoll ${d.contracts.GatedPoll.address} ${d.contracts.GatedPoll.runtimeBytes} bytes ${d.contracts.GatedPoll.runtimeCodeHash}`);
    console.log(`TestGate ${d.contracts.TestGate.address} ${d.contracts.TestGate.runtimeBytes} bytes ${d.contracts.TestGate.runtimeCodeHash}`);
    for (const [id, c] of Object.entries(d.contracts.BiomapperGate.byChain)) console.log(`BiomapperGate chain ${id} ${c.address} ${d.contracts.BiomapperGate.runtimeBytes} bytes ${c.runtimeCodeHash}`);
    console.log("errors", JSON.stringify(d.contracts.GatedPoll.errors));
    console.log("vector[0]", d.vectors[0].pollId);
  }
}
