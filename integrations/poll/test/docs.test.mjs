// SPDX-License-Identifier: MIT
// The documents quote addresses, code hashes, selectors and gas figures. They must be the ones in the committed
// artifacts and gas table, so that a change of the contracts cannot leave a stale address in front of a reader.
//   node --test integrations/poll/test/docs.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { REAL_MONEY_FLAG } from "../deploy.mjs";
import { buildDigest } from "../tools/build-artifacts.mjs";

const at = (rel) => new URL(rel, import.meta.url);
const text = (rel) => readFileSync(at(rel), "utf8");
const artifacts = JSON.parse(text("../artifacts/poll-artifacts.json"));
const gas = JSON.parse(text("../gas.json"));
const readme = text("../README.md");
const runbook = text("../../../docs/HUMANODE-TESTNET5-RUNBOOK.md");
const design = text("../../../docs/BIOMAPPER-VOTE.md");
const mainnet = text("../../../docs/HUMANODE-MAINNET-POLL-RUNBOOK.md");
const C = artifacts.contracts;
const T5 = C.BiomapperGate.byChain[14853];

test("the README quotes the addresses, code hashes, domain and selectors of the artifacts", () => {
  for (const v of [C.GatedPoll.address, C.GatedPoll.runtimeCodeHash, C.TestGate.address, C.TestGate.runtimeCodeHash, T5.address, T5.runtimeCodeHash, T5.biomapperLog, artifacts.pollDomain]) assert.ok(readme.includes(v), `README.md does not quote ${v}`);
  for (const [signature, selector] of Object.entries(C.GatedPoll.errors)) assert.ok(readme.includes(`\`${signature}\` | \`${selector}\``), `README.md: ${signature} ${selector}`);
  assert.ok(readme.includes(artifacts.pollIdRule.replace("pollDomain", "POLL_DOMAIN")), "README.md does not state the poll id rule as the artifacts do");
  assert.ok(design.includes(artifacts.pollIdRule.replace("pollDomain", "POLL_DOMAIN")), "BIOMAPPER-VOTE.md does not state the poll id rule as the artifacts do");
});

test("the runbook quotes the artifacts' digest and the three addresses, with no placeholder left", () => {
  // the build digest: the file without any deployment recorded in it (before the mainnet run, the file's own sha256)
  const digest = buildDigest(artifacts);
  assert.ok(runbook.includes(digest), `the runbook does not quote sha256 ${digest}`);
  for (const v of [C.GatedPoll.address, C.TestGate.address, T5.address]) assert.ok(runbook.includes(v), `the runbook does not quote ${v}`);
  for (const [name, doc] of [["runbook", runbook], ["README", readme], ["design", design], ["mainnet runbook", mainnet]]) assert.ok(!doc.includes("@@"), `${name}: a placeholder is left`);
});

test("the mainnet runbook: the digest, the commands with every flag, and the measured cost with its arithmetic", () => {
  assert.ok(mainnet.includes(`poll build digest ${buildDigest(artifacts)}`), "the mainnet runbook does not quote the build digest");
  for (const flag of ["--chain-id 5234", "--fixed-base-fee", "--dry-run", "--verify-only", `--${REAL_MONEY_FLAG}`, "--i-understand-this-is-a-live-network"]) assert.ok(mainnet.includes(flag), `the mainnet runbook does not say ${flag}`);
  const n = (x) => x.toLocaleString("en-US");
  const own = gas.mainnetSafeFactory ?? assert.fail("gas.json has no mainnetSafeFactory");
  assert.deepEqual(own.rows.map((r) => r.step), ["BiomapperGate", "GatedPoll"]);
  assert.ok(!/expect-nonce/.test(mainnet), "the mainnet runbook still asks for a nonce");
  // the predicted addresses, in the runbook as in the artifact file
  for (const c of Object.values(artifacts.safeFactory.byChain[5234].contracts)) assert.ok(mainnet.includes(c.address), `the mainnet runbook does not show ${c.address}`);
  assert.ok(mainnet.includes(artifacts.safeFactory.factory.address));
  for (const r of [...own.rows, { gas: own.total.gas, hmnd: own.total.hmnd }]) {
    assert.ok(mainnet.includes(`${n(r.gas)} × 0.000715 = **${r.hmnd}**`), `the mainnet runbook does not show ${n(r.gas)} gas = ${r.hmnd} HMND`);
    assert.equal((r.gas * 0.000715).toFixed(2), r.hmnd, "the HMND figure is not gas × 715,000 gwei");
  }
  for (const never of ["Never create the test gate on mainnet", "Never use a development key", "Never skip step 4"]) assert.ok(mainnet.includes(never), never);
});

test("the README quotes what mainnet's deployment is made of, and the identity rule", () => {
  const route = artifacts.safeFactory.byChain[5234];
  for (const v of [artifacts.safeFactory.factory.address, artifacts.safeFactory.factory.runtimeCodeHash, route.contracts.BiomapperGate.address, route.contracts.BiomapperGate.runtimeCodeHash, route.contracts.GatedPoll.address, route.contracts.GatedPoll.runtimeCodeHash, route.contracts.BiomapperGate.biomapperLog]) assert.ok(readme.includes(v), `README.md does not quote ${v}`);
  assert.match(readme, /A pin by code hash\nalone is refused/);
  assert.match(readme, /two-chains\.mjs start --testnet5-port/);
});

test("the README's gas table is the measured one", () => {
  const row = (step) => gas.rows.find((r) => r.step === step) ?? assert.fail(`gas.json has no row "${step}"`);
  const n = (x) => x.toLocaleString("en-US");
  for (const step of ["deploy GatedPoll", "deploy BiomapperGate", "deploy TestGate", "vote, the first in the poll", "vote, for a choice that has votes", "retract"]) assert.ok(readme.includes(`| ${n(row(step).gas)} |`), `README.md does not quote ${n(row(step).gas)} gas for "${step}"`);
  const within = row("change of vote, both choices in one count word").gas, across = row("change of vote, across count words").gas;
  assert.ok(readme.includes(`| ${n(within)} to ${n(across)} |`), "README.md: the change-of-vote range");
});
