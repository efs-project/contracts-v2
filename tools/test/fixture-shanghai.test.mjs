// SPDX-License-Identifier: MIT
// A fixture instance on a chain that stops at Shanghai (docs/SHANGHAI-PORT.md), started with the four chain flags a
// consumer's harness passes for a Humanode-like chain: --hardfork shanghai --chain-id 14853 --base-fee
// 715000000000000 --gas-limit 60000000. The genesis, the registration and the seed run there (at that base fee they
// cost more than anvil's default balances, so the instance funds its accounts), every verify check passes, and the
// deployment document says what the chain is: its hardfork, its fee schedule, the planned per-transaction cap, the
// block gas limit and the base fee it was started with. The option checks need no chain.
//
//   node --test tools/test/fixture-shanghai.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { buildPlan, validate } from "../deploy-plan.mjs";
import { DEFAULT_HARDFORK, HARDFORKS, LOCK_SLOT, chainOptions, down, up, verify } from "../efs-fixture.mjs";

const home = mkdtempSync(join(tmpdir(), "efs-fixture-shanghai-"));
const started = [];
const BASE_FEE = "715000000000000";

after(async () => {
  for (const name of started) { try { await down({ name, home }); } catch { /* already gone */ } }
  rmSync(home, { recursive: true, force: true });
});

test("the chain options: defaults unchanged, shanghai's cap a planning parameter, bad values refused", () => {
  assert.equal(DEFAULT_HARDFORK, "osaka");
  assert.deepEqual(chainOptions({}), { hardfork: "osaka", feeSchedule: "prague", baseFee: null, gasLimit: null, txGasCap: 16_777_216, txGasCapPlanned: false, balanceEth: "10000" });
  assert.deepEqual(chainOptions({ hardfork: "prague" }), { hardfork: "prague", feeSchedule: "prague", baseFee: null, gasLimit: null, txGasCap: null, txGasCapPlanned: false, balanceEth: "10000" });
  // shanghai: 30,000,000 unless a flag says otherwise, and never above the block gas limit
  assert.deepEqual(chainOptions({ hardfork: "shanghai" }), { hardfork: "shanghai", feeSchedule: "shanghai", baseFee: null, gasLimit: null, txGasCap: 30_000_000, txGasCapPlanned: true, balanceEth: "10000" });
  assert.equal(chainOptions({ hardfork: "shanghai", gasLimit: "60000000" }).txGasCap, 30_000_000);
  assert.equal(chainOptions({ hardfork: "shanghai", gasLimit: "20000000" }).txGasCap, 20_000_000);
  assert.equal(chainOptions({ hardfork: "shanghai", gasLimit: "60000000", txGasCap: "60000000" }).txGasCap, 60_000_000);
  assert.throws(() => chainOptions({ hardfork: "shanghai", txGasCap: "30000001" }), /at most the block gas limit/);
  assert.throws(() => chainOptions({ hardfork: "osaka", txGasCap: "30000000" }), /applies only where the cap is a planning parameter/);
  // the base fee: decimal wei, no hex, no leading zero; the accounts are funded for 2^31 gas at it
  const c = chainOptions({ hardfork: "shanghai", baseFee: BASE_FEE, gasLimit: 60_000_000 });
  assert.deepEqual([c.baseFee, c.gasLimit], [BASE_FEE, 60_000_000]);
  assert.equal(BigInt(c.balanceEth), (BigInt(BASE_FEE) * 2n ** 31n + 10n ** 18n - 1n) / 10n ** 18n);
  assert.ok(BigInt(c.balanceEth) > 75_500n * 20n, "far above the genesis's cost at that fee (about 75,500 ETH)");
  for (const bad of ["0x28a4f7b7b000", "0715", "-1", "7.15e14", ""]) assert.throws(() => chainOptions({ baseFee: bad }), /--base-fee must be a decimal/, bad);
  assert.equal(chainOptions({ baseFee: "1" }).balanceEth, "10000", "a small base fee keeps anvil's default balances");
  assert.throws(() => chainOptions({ hardfork: "cancun" }), /--hardfork cancun: one of osaka, prague, shanghai/);
  assert.equal(HARDFORKS.shanghai.feeSchedule, "shanghai");
});

test("a Shanghai chain at Humanode's base fee: deployed, verified, and described in the deployment document", { timeout: 600_000 }, async (t) => {
  try { await buildPlan(); } catch (e) { t.skip(`the plan cannot be built from the current artifacts: ${e.message.split("\n")[0]}`); return; }
  const r = await up({ name: "shanghai", home, ttl: 500, hardfork: "shanghai", chainId: 14853, baseFee: BASE_FEE, gasLimit: 60_000_000 });
  started.push("shanghai");
  assert.equal(r.chainId, 14853);
  assert.equal(r.verified.ok, true, "every verify check passed on the Shanghai chain");
  const dep = JSON.parse(readFileSync(r.deployment, "utf8"));
  assert.deepEqual(validate(dep, "efs-deployment-1.schema.json"), []);
  assert.equal(dep.chainId, 14853);
  const { atBlock, snapshot, txGasCapRule, ...chain } = dep.chain;
  assert.deepEqual(chain, { hardfork: "shanghai", feeSchedule: "shanghai", txGasCap: 30_000_000, txGasCapEnforced: false, baseFee: { fixed: BASE_FEE }, blockGasLimit: 60_000_000 });
  assert.match(txGasCapRule, /planning parameter/);
  assert.ok(/^[1-9][0-9]*$/.test(dep.chain.baseFee.fixed), "a decimal string, no leading zero, no hex");
  // what the chain itself says
  const rpc = async (method, params = []) => (await (await fetch(r.rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()).result;
  assert.equal(Number(await rpc("eth_chainId")), 14853);
  const genesis = await rpc("eth_getBlockByNumber", ["0x0", false]);
  assert.equal(BigInt(genesis.baseFeePerGas).toString(), BASE_FEE);
  assert.equal(Number(genesis.gasLimit), 60_000_000);
  // the factory could not come from its presigned transaction (100 gwei a gas, below this base fee)
  assert.equal(dep.factory.method, "anvil_setCode");
  // the publication lock is zero on the deployed Realm, and a second verify agrees
  assert.equal(await rpc("eth_getStorageAt", [typeof dep.ledger === "string" ? dep.ledger : dep.ledger.address ?? dep.ledger.proxy, LOCK_SLOT, "latest"]), `0x${"00".repeat(32)}`);
  const v = await verify({ name: "shanghai", home });
  assert.equal(v.ok, true, JSON.stringify(v.failures?.slice(0, 5)));
});
