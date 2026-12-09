// SPDX-License-Identifier: MIT
// Read-only: when were the current generation's Testnet 5 accounts biomapped, what did a proveUniqueness transaction cost, CORS, old-state reads.
import { createRequire } from "node:module";
const require = createRequire(new URL("../../../package.json", import.meta.url));
const { createPublicClient, http, parseAbi, formatEther } = require("viem");
const abi = parseAbi([
  "function generationsHead() view returns (uint256)",
  "function generationBiomapping(address account, uint256 generationPtr) view returns (uint256)",
  "function listAddressesPerGeneration(uint256 generationPtr, address cursor, uint256 maxPageSize) view returns (address nextCursor, address[] biomappedAccounts)",
]);
for (const n of [
  { name: "testnet5", rpc: "https://explorer-rpc-http.testnet5.stages.humanode.io", biomapper: "0x82309C161eD219A0f36C5915A4a3e710B1141C7C", log: "0x3f2B3E471b207475519989369d5E4F2cAbd0A39F" },
  { name: "mainnet", rpc: "https://explorer-rpc-http.mainnet.stages.humanode.io", biomapper: "0x45E7F628eFd31774De8299EABC80D73Be3E751B3", log: "0x877Bb6c2d22918563c4688e68b62c2F678Cc0BFD" },
]) {
  const c = createPublicClient({ transport: http(n.rpc, { timeout: 30000 }) });
  const r = (functionName, args = []) => c.readContract({ address: n.log, abi, functionName, args });
  const gh = await r("generationsHead");
  const [, accts] = await r("listAddressesPerGeneration", [gh, "0x0000000000000000000000000000000000000000", 500n]);
  const rows = [];
  for (const a of accts) rows.push([a, await r("generationBiomapping", [a, gh])]);
  rows.sort((x, y) => (x[1] < y[1] ? -1 : 1));
  console.log(`\n== ${n.name}: ${rows.length} accounts in the generation that began at block ${gh}`);
  const show = n.name === "testnet5" ? rows : [rows[0], rows[rows.length - 1]];
  for (const [a, b] of show) { const blk = await c.getBlock({ blockNumber: b, includeTransactions: true }); console.log(`  ${a} biomapped at block ${b} (${new Date(Number(blk.timestamp) * 1000).toISOString()})`);
    for (const t of blk.transactions) if (t.to && t.to.toLowerCase() === n.biomapper.toLowerCase()) { const rc = await c.getTransactionReceipt({ hash: t.hash }); console.log(`    tx ${t.hash} from ${t.from} selector ${t.input.slice(0, 10)} input ${(t.input.length - 2) / 2} bytes value ${formatEther(t.value)} gasUsed ${rc.gasUsed} effectiveGasPrice ${rc.effectiveGasPrice / 10n ** 9n} gwei fee ${formatEther(rc.gasUsed * rc.effectiveGasPrice)} status ${rc.status} logs ${rc.logs.length}`); }
  }
  // old-state read: the same call at the generation's first block and 1,000,000 blocks back
  for (const back of [1000n, 100000n, 1000000n]) { const head = await c.getBlockNumber(); try { const v = await c.readContract({ address: n.log, abi, functionName: "generationsHead", blockNumber: head - back }); console.log(`  eth_call at head-${back}: generationsHead ${v}`); } catch (e) { console.log(`  eth_call at head-${back}: ${(e.shortMessage ?? e.message).slice(0, 160)}`); } }
  // CORS
  const res = await fetch(n.rpc, { method: "POST", headers: { "content-type": "application/json", origin: "https://example.org" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) });
  console.log(`  CORS: POST with Origin -> access-control-allow-origin: ${res.headers.get("access-control-allow-origin")}`);
  const pre = await fetch(n.rpc, { method: "OPTIONS", headers: { origin: "https://example.org", "access-control-request-method": "POST", "access-control-request-headers": "content-type" } });
  console.log(`  CORS preflight: ${pre.status} allow-origin ${pre.headers.get("access-control-allow-origin")} allow-headers ${pre.headers.get("access-control-allow-headers")}`);
}
for (const u of ["https://testnet5.biomapper.hmnd.app/", "https://mainnet.biomapper.hmnd.app/"]) { try { const r = await fetch(u, { redirect: "follow" }); const t = await r.text(); console.log(`${u}: HTTP ${r.status}, ${t.length} bytes, title ${(t.match(/<title>([^<]*)/) ?? [])[1]}`); } catch (e) { console.log(`${u}: ${e.message}`); } }
