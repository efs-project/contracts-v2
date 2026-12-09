// SPDX-License-Identifier: MIT
// A local stand-in for Humanode's Biomapper. It puts Humanode's own mock contracts at the real Testnet 5 addresses
// on a LOCAL anvil, so client and SDK code reads the same addresses with the same calls as on the real chain.
//
//   node integrations/biomapper/standin/standin.mjs --rpc http://127.0.0.1:8545                    install, start a generation
//   node integrations/biomapper/standin/standin.mjs --rpc … --biomap 0xA…,0xB…                     mark accounts as unique humans
//   node integrations/biomapper/standin/standin.mjs --rpc … --new-generation                       start a new generation: nobody is biomapped in it
//   node integrations/biomapper/standin/standin.mjs --rpc … --status 0xA…,0xB…                     print what the chain says
//   node integrations/biomapper/standin/standin.mjs --rpc … --chain 5234 [any of the above]       on an anvil started with --chain-id 5234:
//                                                                                                  the same mock at Humanode MAINNET's addresses
//
// Node built-ins only. It uses anvil's own methods (anvil_setCode, anvil_impersonateAccount, anvil_setBalance), so it
// works only on anvil, and it refuses any RPC that is not a loopback host answering as anvil. It never signs: the
// transactions go out through an impersonated throwaway address that exists only on the local chain.
import { readFileSync } from "node:fs";
import { isIP } from "node:net";

const doc = JSON.parse(readFileSync(new URL("./biomapper-standin.json", import.meta.url), "utf8"));
const SENDER = "0x00000000000000000000000000000000B10A1FEE"; // local only: impersonated, never a key

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(`--${name}`); return i < 0 ? undefined : args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : true; };
const fail = (message) => { console.error(`biomapper-standin: ${message}`); process.exit(1); };
const rpcUrl = opt("rpc");
// --chain: which Humanode chain's addresses the stand-in takes. Without it, Testnet 5's, whatever the chain id (as before)
const dress = opt("chain");
if (dress !== undefined && (typeof dress !== "string" || !/^[0-9]+$/.test(dress) || !doc.chains[dress])) fail(`--chain takes one of ${Object.keys(doc.chains).filter((k) => k !== "note").join(", ")}`);
const addressSet = dress === undefined ? doc.chain : doc.chains[dress];
const { biomapper: BIOMAPPER, biomapperLog: LOG } = addressSet;
/** The mock Biomapper's runtime with its log's address in its immutable (the committed runtime has Testnet 5's). */
function biomapperRuntime(log) {
  let code = doc.runtime.biomapper.slice(2);
  for (const { start, length } of doc.immutables.biomapper.MOCK_BIOMAPPER_LOG) code = code.slice(0, start * 2) + log.slice(2).toLowerCase().padStart(length * 2, "0") + code.slice((start + length) * 2);
  return `0x${code}`;
}
if (biomapperRuntime(doc.chain.biomapperLog).toLowerCase() !== doc.runtime.biomapper.toLowerCase()) fail("biomapper-standin.json: immutables.biomapper does not describe runtime.biomapper. Nothing was sent.");
if (typeof rpcUrl !== "string") fail("--rpc URL is required (a local anvil, for example http://127.0.0.1:8545)");
// loopback only: the literal name localhost, or an IP literal in 127.0.0.0/8 or ::1. A DNS name that merely starts
// with "127." is a network host and is refused.
let parsed;
try { parsed = new URL(rpcUrl); } catch { fail("--rpc is not a URL. Nothing was sent."); }
// the URL parser has already normalised the host: every spelling of ::1 arrives as "::1", decimal and hex IPv4 as dotted
const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
const loopback = host === "localhost" || (isIP(host) === 4 && /^127(\.\d{1,3}){3}$/.test(host)) || host === "::1";
if (!loopback) fail(`${host} is not a loopback host. This tool rewrites contract code with anvil's own methods and is for a local chain only. Nothing was sent.`);

let id = 0;
async function rpc(method, params = []) {
  const res = await fetch(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), redirect: "error" });
  const j = await res.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}
const addresses = (v) => (typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);
const word = (hex) => hex.replace(/^0x/, "").toLowerCase().padStart(64, "0");
const call = async (to, data) => BigInt(await rpc("eth_call", [{ to, data }, "latest"]));
const generationsHead = () => call(LOG, doc.read.selectors.generationsHead);
const generationBiomapping = (account, generation) => call(LOG, doc.read.selectors.generationBiomapping + word(account) + word(generation.toString(16)));

/** The rule for a chain dressed as 5234 (the same sentence as integrations/poll/tools/two-chains.mjs NOT_FOR_BROWSERS;
 *  integrations/poll/test/docs.test.mjs holds the two equal). */
const NOT_FOR_BROWSERS = "A local chain dressed as 5234 is for tools and node tests only, never for a browser app that can reach a real wallet: a wallet asked for chain 5234 switches to the real Humanode mainnet and sends there for real HMND.";

async function send(to, data, what) {
  const block = await rpc("eth_getBlockByNumber", ["latest", false]);
  const tx = { from: SENDER, to, data, gas: "0x7a120" };
  if (block.baseFeePerGas) { tx.maxFeePerGas = `0x${(BigInt(block.baseFeePerGas) * 2n).toString(16)}`; tx.maxPriorityFeePerGas = "0x0"; }
  const hash = await rpc("eth_sendTransaction", [tx]);
  for (let i = 0; i < 300; i++) {
    const receipt = await rpc("eth_getTransactionReceipt", [hash]);
    if (receipt) { if (receipt.status !== "0x1") fail(`${what} reverted (transaction ${hash})`); return receipt; }
    await new Promise((r) => setTimeout(r, 100));
  }
  fail(`${what}: no receipt after 30 s (transaction ${hash}); is the local chain mining?`);
}

const client = await rpc("web3_clientVersion").catch((e) => fail(`${rpcUrl} did not answer: ${e.message}`));
if (!/^anvil\//i.test(client)) fail(`${rpcUrl} answers as "${client}", not anvil. This tool is for a local anvil only. Nothing was sent.`);
const chainId = Number(await rpc("eth_chainId"));
// whatever flags were given: an anvil whose chain id is 5234 is a chain dressed as mainnet
if (chainId === 5234) console.log(`biomapper-standin: ${NOT_FOR_BROWSERS}`);
if (dress !== undefined && chainId !== Number(dress)) fail(`--chain ${dress}: this anvil's chain id is ${chainId}. Start it with --chain-id ${dress}. Nothing was sent.`);
if (dress === undefined && chainId !== doc.chain.chainId) console.log(`biomapper-standin: note: this chain's id is ${chainId}; the addresses are Testnet 5's (${doc.chain.chainId}). A Humanode-shaped local chain is: anvil --hardfork shanghai --chain-id 14853 --base-fee 715000000000000 --gas-limit 60000000`);

// 1. install: the mock's runtime code at the real addresses (their storage starts empty)
for (const [name, address, code] of [["Biomapper", BIOMAPPER, biomapperRuntime(LOG)], ["BiomapperLog", LOG, doc.runtime.biomapperLog]]) {
  const have = await rpc("eth_getCode", [address, "latest"]);
  if (have.toLowerCase() === code.toLowerCase()) continue;
  if (have !== "0x") console.log(`biomapper-standin: ${name} ${address} held other code (${(have.length - 2) / 2} bytes, a fork of the real chain?): replaced by the stand-in; its storage was left as it was`);
  await rpc("anvil_setCode", [address, code]);
  console.log(`biomapper-standin: ${name} stand-in installed at ${address}${dress ? ` (${addressSet.name}'s address)` : ""}`);
}
await rpc("anvil_impersonateAccount", [SENDER]);
await rpc("anvil_setBalance", [SENDER, "0x56bc75e2d63100000000"]);

// 2. a generation must exist before anyone can be biomapped
if ((await generationsHead()) === 0n || opt("new-generation")) {
  await send(BIOMAPPER, doc.control.selectors.initGeneration, "initGeneration");
  console.log(`biomapper-standin: a new generation began at block ${await generationsHead()}; nobody is biomapped in it yet`);
}
const generation = await generationsHead();

// 3. biomap accounts in the current generation (the biotoken is the padded address: one "person" per address)
for (const account of addresses(opt("biomap"))) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(account)) fail(`--biomap: ${account} is not an address`);
  if ((await generationBiomapping(account, generation)) !== 0n) { console.log(`biomapper-standin: ${account} is already biomapped in generation ${generation}`); continue; }
  await send(BIOMAPPER, doc.control.selectors.biomap + word(account) + word(account), `biomap ${account}`);
  console.log(`biomapper-standin: ${account} biomapped at block ${await generationBiomapping(account, generation)} in generation ${generation}`);
}
await rpc("anvil_stopImpersonatingAccount", [SENDER]);

// 4. status
console.log(`biomapper-standin: BiomapperLog ${LOG}: generationsHead() = ${generation}`);
for (const account of [...new Set([...addresses(opt("status")), ...addresses(opt("biomap"))])]) {
  const at = await generationBiomapping(account, generation);
  console.log(`biomapper-standin: generationBiomapping(${account}, ${generation}) = ${at} (${at === 0n ? "not biomapped in this generation" : "a unique human in this generation"})`);
}
