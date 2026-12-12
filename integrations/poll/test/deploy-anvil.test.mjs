// SPDX-License-Identifier: MIT
// Local only, on a private throwaway chain. The watchdog owns the child even if the test runner is killed.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { FIXTURE_KEY } from "../../../tools/deploy-plan.mjs";
import { MANIFEST, SENT_JOURNAL, deploy, rpcClient } from "../deploy.mjs";

const childEnv = { PATH: process.env.PATH, NODE_OPTIONS: process.env.NODE_OPTIONS };
const standin = fileURLToPath(new URL("../../biomapper/standin/standin.mjs", import.meta.url));
const read = (out, filename) => JSON.parse(readFileSync(join(out, filename), "utf8"));

async function localNode(t) {
  const host = "127.0.0.1";
  const chainId = String(randomInt(100_000_000, 999_999_999));
  for (let port = 18960; port < 18980; port++) {
    const available = await new Promise((resolve) => {
      const s = createServer();
      s.once("error", () => resolve(false));
      s.listen(port, host, () => s.close(() => resolve(true)));
    });
    if (!available) continue;
    const child = spawn("perl", ["-e", "alarm shift; exec @ARGV", "60", "anvil", "--silent", "--host", host, "--port", String(port), "--chain-id", chainId], { stdio: "ignore", env: childEnv });
    const stopped = new Promise((resolve, reject) => child.once("exit", resolve).once("error", reject));
    t.after(async () => { child.kill(); await stopped; });
    const url = `http://${host}:${port}`;
    const rpc = rpcClient(url, { timeoutMs: 1500 });
    for (let i = 0; i < 100 && child.exitCode === null; i++) {
      await sleep(50);
      const id = await rpc.call("eth_chainId").catch(() => null);
      if (!id) continue;
      assert.equal(Number(id), Number(chainId));
      assert.match(await rpc.call("web3_clientVersion"), /^anvil\//i);
      assert.equal(child.exitCode, null);
      const installed = spawnSync(process.execPath, [standin, "--rpc", url], { timeout: 15_000, env: childEnv, encoding: "utf8" });
      assert.equal(installed.status, 0, installed.stderr);
      return { rpc, url, chainId };
    }
    assert.fail("the owned anvil did not start");
  }
  assert.fail("no free poll test port");
}

test("a local deployment, stop before mining, resume, verify and rediscover without a journal", { timeout: 45_000 }, async (t) => {
  const { rpc, url, chainId } = await localNode(t);
  const dir = mkdtempSync(join(tmpdir(), "efs-poll-anvil-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (out, opts = {}) => deploy({ rpc: url, chainId, out, receiptTimeout: "1", ...opts }, { log: () => {}, env: opts.verifyOnly ? {} : { EFS_DEPLOY_KEY: FIXTURE_KEY } });
  const initial = await rpc.call("evm_snapshot");
  const full = join(dir, "full");
  assert.deepEqual((await run(full)).sent, ["P1", "P2", "P3"]);
  const before = read(full, MANIFEST);
  assert.equal(before.schema, "efs-poll-deployment/1");
  assert.equal(before.rehearsal, true);
  assert.equal(before.verified.atBlock, before.currentScope.readAtBlock);
  assert.ok(before.verified.checks > 10);
  assert.deepEqual(read(full, SENT_JOURNAL).sent.map((x) => [x.state, x.final.blocks]), [["done", 0], ["done", 0], ["done", 0]]);
  assert.equal(await rpc.call("evm_revert", [initial]), true);
  const out = join(dir, "stopped");
  await rpc.call("evm_setAutomine", [false]);
  await assert.rejects(run(out), { code: "NOT_MINED" });
  const [pending] = read(out, SENT_JOURNAL).sent;
  assert.equal(pending.state, "pending");
  await rpc.call("evm_mine");
  await rpc.call("evm_setAutomine", [true]);
  assert.deepEqual((await run(out)).sent, ["P2", "P3"]);
  assert.deepEqual((await run(out, { verifyOnly: true })).sent, []);
  const resumed = read(out, MANIFEST);
  assert.deepEqual(Object.keys(resumed), Object.keys(before));
  assert.equal(resumed.contracts.GatedPoll.transaction.hash, pending.hash);
  const lost = join(dir, "no-journal");
  const height = await rpc.call("eth_blockNumber");
  assert.deepEqual((await run(lost)).sent, []);
  assert.equal(await rpc.call("eth_blockNumber"), height);
  for (const [name, c] of Object.entries(read(lost, MANIFEST).contracts)) {
    assert.equal(c.transaction, null);
    assert.equal(c.address, before.contracts[name].address);
    assert.equal(c.runtimeCodeHash, resumed.contracts[name].runtimeCodeHash);
    assert.ok(resumed.contracts[name].transaction.hash);
  }
});
