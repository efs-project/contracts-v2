// SPDX-License-Identifier: MIT
// Read-only probe of Biomapper / BiomapperLog on Humanode Testnet 5 and mainnet. eth_call, eth_getCode, eth_getBlockByNumber only.
import { createRequire } from "node:module";
const require = createRequire(new URL("../../../package.json", import.meta.url));
const { createPublicClient, http, parseAbi, keccak256 } = require("viem");
const abi = parseAbi([
  "function generationsHead() view returns (uint256)",
  "function generationsTail() view returns (uint256)",
  "function generationsListItem(uint256 ptr) view returns ((bytes32 generation, uint256 prevPtr, uint256 nextPtr))",
  "function generationBiomapping(address account, uint256 generationPtr) view returns (uint256)",
  "function biomappingsHead(address account) view returns (uint256)",
  "function biomappingsTail(address account) view returns (uint256)",
  "function listAddressesPerGeneration(uint256 generationPtr, address cursor, uint256 maxPageSize) view returns (address nextCursor, address[] biomappedAccounts)",
]);
const nets = [
  { name: "testnet5", id: 14853, rpc: "https://explorer-rpc-http.testnet5.stages.humanode.io", biomapper: "0x82309C161eD219A0f36C5915A4a3e710B1141C7C", log: "0x3f2B3E471b207475519989369d5E4F2cAbd0A39F" },
  { name: "mainnet", id: 5234, rpc: "https://explorer-rpc-http.mainnet.stages.humanode.io", biomapper: "0x45E7F628eFd31774De8299EABC80D73Be3E751B3", log: "0x877Bb6c2d22918563c4688e68b62c2F678Cc0BFD" },
];
for (const n of nets) {
  const c = createPublicClient({ transport: http(n.rpc, { timeout: 30000 }) });
  try {
    const [chainId, head] = [await c.getChainId(), await c.getBlock()];
    console.log(`\n== ${n.name}: chainId ${chainId}, block ${head.number}, time ${new Date(Number(head.timestamp) * 1000).toISOString()}`);
    for (const [k, a] of [["Biomapper", n.biomapper], ["BiomapperLog", n.log]]) {
      const code = await c.getCode({ address: a });
      console.log(`${k} ${a}: code ${code ? (code.length - 2) / 2 : 0} bytes, keccak ${code ? keccak256(code) : "-"}`);
    }
    const r = (functionName, args = []) => c.readContract({ address: n.log, abi, functionName, args });
    const gh = await r("generationsHead"), gt = await r("generationsTail");
    console.log(`generationsHead ${gh}, generationsTail ${gt}`);
    // walk the generations list from the head
    let p = gh, i = 0; const gens = [];
    while (p !== 0n && i++ < 40) { const g = await r("generationsListItem", [p]); let ts = null; try { ts = (await c.getBlock({ blockNumber: p })).timestamp; } catch {} gens.push({ ptr: p, prev: g.prevPtr, next: g.nextPtr, ts }); p = g.prevPtr; }
    for (const g of gens) console.log(`  generation at block ${g.ptr} (${g.ts ? new Date(Number(g.ts) * 1000).toISOString().slice(0, 10) : "?"}) prev ${g.prev} next ${g.next}`);
    // enumerate the current generation's accounts
    try {
      let cursor = "0x0000000000000000000000000000000000000000", all = [], pages = 0;
      do { const [next, accts] = await r("listAddressesPerGeneration", [gh, cursor, 500n]); all.push(...accts); cursor = next; pages++; if (pages === 1) console.log(`  first page: ${accts.length} accounts, next cursor ${next}`); } while (cursor !== "0x0000000000000000000000000000000000000000" && pages < 40);
      console.log(`  listAddressesPerGeneration(head): ${all.length} accounts in ${pages} page(s)${pages >= 40 ? " (stopped at 40 pages)" : ""}`);
      if (all.length) {
        const a = all[0];
        console.log(`  sample ${a}: generationBiomapping(head) ${await r("generationBiomapping", [a, gh])}, biomappingsHead ${await r("biomappingsHead", [a])}, biomappingsTail ${await r("biomappingsTail", [a])}`);
      }
    } catch (e) { console.log(`  listAddressesPerGeneration: ${e.shortMessage ?? e.message}`.slice(0, 300)); }
    const none = "0x000000000000000000000000000000000000dEaD";
    console.log(`  not biomapped ${none}: generationBiomapping(head) ${await r("generationBiomapping", [none, gh])}`);
    const gas = await c.estimateContractGas({ address: n.log, abi, functionName: "generationBiomapping", args: [none, gh] });
    const gas2 = await c.estimateContractGas({ address: n.log, abi, functionName: "generationsHead" });
    console.log(`  eth_estimateGas: generationBiomapping ${gas}, generationsHead ${gas2} (each includes the 21,000 base)`);
  } catch (e) { console.log(`${n.name}: ${e.shortMessage ?? e.message}`.slice(0, 400)); }
}
