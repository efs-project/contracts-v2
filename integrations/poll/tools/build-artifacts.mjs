// SPDX-License-Identifier: MIT
// Writes artifacts/poll-artifacts.json from this project's forge build (run `forge build` here first).
// The file is what the deploy tool, the SDK and the client read: ABIs, bytecode, selectors, the CREATE2 addresses,
// the runtime code hashes a reader pins a gate by, and poll-id vectors. Nothing here reads a chain.
//   node integrations/poll/tools/build-artifacts.mjs [--check]     --check: fail if the committed file differs
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { concat, encodeAbiParameters, getContractAddress, keccak256, numberToHex, pad, stringToHex } from "viem";

const here = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(here, "artifacts", "poll-artifacts.json");
const art = (name) => JSON.parse(readFileSync(join(here, "out", `${name}.sol`, `${name}.json`), "utf8"));

/** Arachnid's deterministic deployment proxy: the same address on every chain that has it. */
export const FACTORY = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
export const SALT = keccak256(stringToHex("efs.integrations.poll/1"));
/** Humanode's BiomapperLog by chain id (https://docs.biomapper.hmnd.app/contract-addresses/), for the chains a gate
 *  is published for. Humanode mainnet (5234) is not one: nothing is planned there, and it has no Arachnid proxy. */
export const BIOMAPPER_LOG = { 14853: "0x3f2B3E471b207475519989369d5E4F2cAbd0A39F" };
/** What the real BiomapperLog is on the chain, read with eth_getCode and eth_getStorageAt (test/fixtures holds the
 *  runtime). It is an EIP-1967 proxy: `runtimeCodeHash` is the proxy's own code, which is what tells it from the
 *  local stand-in at the same address. The implementation behind it can be changed by the proxy's admin; the one
 *  seen at `block` is recorded so that a reader can notice a change, not as something to require. */
export const BIOMAPPER_LOG_PIN = {
  14853: {
    runtimeCodeHash: "0x0ab983579708e4fad917e40fe39d1bbb2d46f655090182bf2eff604aeba9642b", runtimeBytes: 2148, proxy: "EIP-1967",
    seen: { block: 17410219, implementation: "0xC952d69db3dD7926fE181B5012b444D86865016C", implementationRuntimeCodeHash: "0xdf9b5c559ac2f22f9f5188a2594901b54c9d88aa36675df37dfafde0b422780b", admin: "0x5eB55A8b564C2295b2E786F3A9bd9128950D2291" },
  },
};
export const CHAIN_NAMES = { 14853: "Humanode Testnet 5" };
export const POLL_DOMAIN = keccak256(stringToHex("efs.integrations.GatedPoll.poll/1"));

export const create2 = (initcode) => getContractAddress({ opcode: "CREATE2", from: FACTORY, salt: SALT, bytecode: initcode });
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

export function build() {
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
  for (const c of Object.values(out)) { delete c._runtime; delete c._refs; }

  const t5 = out.BiomapperGate.byChain[14853];
  const vectors = [
    { name: "plain", poll: { author: pad("0x1111111111111111111111111111111111111111", { size: 32 }), gate: "0x2222222222222222222222222222222222222222", scope: numberToHex(16613195, { size: 32 }), choices: 3, subject: keccak256(stringToHex("efs-poll/1 vector")) } },
    { name: "Testnet 5 Biomapper gate, the generation that began at block 16613195", poll: { author: pad("0x1111111111111111111111111111111111111111", { size: 32 }), gate: t5.address, scope: numberToHex(16613195, { size: 32 }), choices: 3, subject: keccak256(stringToHex("efs-poll/1 vector")) } },
    { name: "the test gate, one choice", poll: { author: pad("0x01", { size: 32 }), gate: out.TestGate.address, scope: keccak256(stringToHex("rehearsal 1")), choices: 1, subject: pad("0x00", { size: 32 }) } },
    { name: "256 choices, a contract principal as author", poll: { author: keccak256(stringToHex("a contract principal")), gate: "0x00000000000000000000000000000000000000aa", scope: pad("0x00", { size: 32 }), choices: 256, subject: keccak256("0x") } },
  ].map((v) => ({ ...v, pollId: pollId(v.poll) }));

  return {
    schema: "efs-poll-artifacts/1",
    what: "GatedPoll (one account, one vote, behind a gate) and its two gates. Outside the EFS release: nothing here is in release/release.json.",
    compiler: { solc: "0.8.37", evmVersion: "shanghai", optimizerRuns: 10000, metadata: "none", project: "integrations/poll" },
    factory: { name: "arachnid", address: FACTORY, salt: SALT, saltPreimage: "efs.integrations.poll/1", rule: "address = CREATE2(factory, salt, creation code followed by the ABI-encoded constructor arguments)" },
    pollDomain: POLL_DOMAIN,
    pollIdRule: "pollId = keccak256(abi.encode(pollDomain, bytes32 author, address gate, bytes32 scope, uint16 choices, bytes32 subject))",
    // What a reader may say about a poll. It says "verified humans" only when the poll's chain, counter and gate are
    // all here with these runtime code hashes, and the node is that chain itself (a local chain can carry the same
    // chain id, addresses and code over a stand-in Biomapper). The TEST gate is the same code on every chain.
    pins: {
      rule: "\"verified-humans\" needs all of: the chain is listed here; the counter's address and runtime code hash match; the gate's address and runtime code hash match; the code at the gate's biomapperLog has biomapperLogRuntimeCodeHash (the local stand-in at that address does not); the node does not answer web3_clientVersion as anvil or Hardhat; the poll's scope is a generation of that BiomapperLog. A failed read is unknown, never a badge. A gate's KIND() is a courtesy and proves nothing.",
      counters: Object.keys(BIOMAPPER_LOG).map((chainId) => ({ chainId: Number(chainId), address: out.GatedPoll.address, runtimeCodeHash: out.GatedPoll.runtimeCodeHash })),
      gates: [
        ...Object.entries(out.BiomapperGate.byChain).map(([chainId, g]) => ({ chainId: Number(chainId), address: g.address, runtimeCodeHash: g.runtimeCodeHash, kind: "efs.gate.biomapper/1", badge: "verified-humans", biomapperLog: g.biomapperLog, biomapperLogRuntimeCodeHash: BIOMAPPER_LOG_PIN[chainId].runtimeCodeHash, biomapperLogIs: { runtimeBytes: BIOMAPPER_LOG_PIN[chainId].runtimeBytes, proxy: BIOMAPPER_LOG_PIN[chainId].proxy, seen: BIOMAPPER_LOG_PIN[chainId].seen, note: "the hash is of the proxy's own code; its admin can change the implementation, and the one seen at that block is recorded only so that a change can be noticed" } })),
        { chainId: "any", address: out.TestGate.address, runtimeCodeHash: out.TestGate.runtimeCodeHash, kind: "efs.gate.TEST/1", badge: "test" },
      ],
    },
    contracts: out,
    vectors,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const text = JSON.stringify(build(), null, 2) + "\n";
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
