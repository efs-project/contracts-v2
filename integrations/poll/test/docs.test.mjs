// SPDX-License-Identifier: MIT
// The documents quote addresses, code hashes, selectors and gas figures. They must be the ones in the committed
// artifacts and gas table, so that a change of the contracts cannot leave a stale address in front of a reader.
//   node --test integrations/poll/test/docs.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { REAL_MONEY_FLAG } from "../deploy.mjs";
import { buildDigest } from "../tools/build-artifacts.mjs";
import { NOT_FOR_BROWSERS } from "../tools/two-chains.mjs";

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
  // the owner checks the file itself, and the PM gives the commit
  assert.ok(mainnet.includes(`shasum -a 256 integrations/poll/artifacts/poll-artifacts.json`) && mainnet.includes("git rev-parse HEAD"));
  assert.ok(mainnet.includes(`--fixed-base-fee ${own.fee.wei}`), "the commands do not state the fee");
});

test("the mainnet runbook's ceiling is gas.json's committed limits times the fee", () => {
  const n = (x) => x.toLocaleString("en-US");
  const own = gas.mainnetSafeFactory;
  const fee = BigInt(own.fee.wei);
  const limits = own.rows.map((r) => BigInt(r.limit));
  for (const r of own.rows) {
    assert.equal(r.limit, Math.ceil((r.estimate * 125) / 100), `${r.step}: the limit is not the estimate × 1.25, rounded up`);
    assert.ok(mainnet.includes(n(r.limit)), `the mainnet runbook does not state the ${r.step} limit ${n(r.limit)}`);
  }
  const total = limits.reduce((a, l) => a + l, 0n);
  assert.equal(Number(total), own.total.limit);
  const most = total * fee; // wei
  const exact = `${most / 10n ** 18n}.${(most % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "")}`;
  assert.equal(exact, "823.04651");
  assert.equal((Number(total) * 0.000715).toFixed(2), own.total.mostHmnd);
  assert.ok(mainnet.includes(`the most this run can spend is ${exact} HMND (${n(Number(total))} gas of limits × 715,000 gwei)`), "the runbook does not show the line the tool prints");
  assert.ok(mainnet.includes(`**The most this run can spend is ${own.total.mostHmnd} HMND** (${n(Number(total))} × 0.000715)`));
  assert.ok(mainnet.includes("**Hold 1,000 HMND in the account.**"));
  assert.ok(mainnet.includes(`**Expected spend: about ${own.total.hmnd} HMND.**`));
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

test("the 5234 stand-in is offered to tools and node tests only, in one sentence, everywhere it is offered", () => {
  const flat = (s) => s.replace(/\s+/g, " ");
  const standinReadme = text("../../biomapper/standin/README.md");
  assert.match(NOT_FOR_BROWSERS, /never for a browser app that can reach a real wallet/);
  assert.ok(flat(readme).includes(NOT_FOR_BROWSERS), "integrations/poll/README.md");
  assert.ok(flat(standinReadme).includes(NOT_FOR_BROWSERS), "integrations/biomapper/standin/README.md");
  // both tools print it: two-chains when it starts, the stand-in when it dresses a chain as 5234
  const standin = text("../../biomapper/standin/standin.mjs");
  assert.ok(standin.includes(`const NOT_FOR_BROWSERS = ${JSON.stringify(NOT_FOR_BROWSERS)};`), "standin.mjs has the same sentence");
  assert.ok(standin.includes('if (chainId === 5234) console.log(`biomapper-standin: ${NOT_FOR_BROWSERS}`);'), "standin.mjs prints it for any node whose chain id is 5234");
  assert.ok(text("../tools/two-chains.mjs").includes("export async function start(o) {\n  say(NOT_FOR_BROWSERS);"), "two-chains.mjs prints it first");
  // no document offers the chain dressed as 5234 to the client
  for (const [name, doc] of [["README.md", readme], ["the stand-in's README", standinReadme], ["BIOMAPPER-VOTE.md", design], ["the mainnet runbook", mainnet]]) {
    assert.doesNotMatch(flat(doc), /two-chain command is for the SDK and client/, name);
  }
});

test("the mainnet runbook's dry-run table: Humanode's own estimates, the 2% stop rule, the hashes the tool prints", () => {
  const own = gas.mainnetSafeFactory;
  const tol = own.realNode.tolerancePercent;
  assert.equal(tol, 2);
  const n = (x) => x.toLocaleString("en-US");
  for (const r of own.rows) {
    // the stop rule's window sits inside the committed limit, so a run the rule lets through is never GAS_ABOVE_LIMIT
    const low = Math.ceil((r.estimateOnHumanode * (100 - tol)) / 100), high = Math.floor((r.estimateOnHumanode * (100 + tol)) / 100);
    assert.ok(high <= r.limit, `${r.step}: the committed limit ${r.limit} is below the stop rule's window`);
    assert.ok(mainnet.includes(`\`${n(r.estimateOnHumanode)} gas, limit ${n(r.limit)} (committed)\`. The estimate must be between ${n(low)} and ${n(high)} |`), `the mainnet runbook's table does not hold ${r.step} to ${n(low)}..${n(high)}`);
  }
  const total = own.rows.reduce((a, r) => a + r.estimateOnHumanode, 0);
  assert.equal(total, own.total.estimateOnHumanode);
  const wei = BigInt(total) * BigInt(own.fee.wei);
  const exact = `${wei / 10n ** 18n}.${(wei % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "")}`;
  assert.ok(mainnet.includes(`\`2 transaction(s), ${n(total)} gas, expected ${exact} HMND\``), "the runbook does not show the cost line the tool prints on Humanode's estimates");
  assert.ok(mainnet.includes(`${n(total)} × 0.000715 = **${own.total.estimateOnHumanodeHmnd}** HMND`));
  assert.ok(mainnet.includes(`(read on ${own.realNode.on} at block ${n(own.realNode.block)}, with no key, nothing sent)`));
  assert.match(mainnet, /more than 2% off \(outside the range in the table\), stop and tell the contracts dev\. Do not send\./);
  // the lines the tool prints before it sends
  const route = artifacts.safeFactory.byChain[5234];
  for (const c of Object.values(route.contracts)) assert.ok(mainnet.includes(`to deploy (the address the artifact file predicts); runtime code hash ${c.runtimeCodeHash}\` |`), `the runbook does not show the runtime code hash ${c.runtimeCodeHash}`);
  const profile = JSON.parse(text("../../../chains/humanode.json")).modules.biomapper;
  assert.ok(mainnet.includes(`| \`poll-deploy: BiomapperLog\` | \`${profile.log}: code hash ${profile.logRuntimeHash} matches the pin\` |`));
});

test("the Testnet 5 runbook says which figure is the node's estimate and which is gas used", () => {
  const n = (x) => x.toLocaleString("en-US");
  const used = ["deploy GatedPoll", "deploy BiomapperGate", "deploy TestGate"].reduce((a, step) => a + gas.rows.find((r) => r.step === step).gas, 0);
  assert.ok(runbook.includes(`${n(used)} gas,\nabout ${Math.round(used * 0.000715)} HMND`), `the Testnet 5 runbook does not state the ${n(used)} gas the rehearsal used`);
  assert.match(runbook, /Testnet 5's own estimate, 1,216,429 gas/);
});

test("CI runs the poll job when the tools it imports or the runbooks it reads change", () => {
  const ci = text("../../../.github/workflows/check.yml");
  const filter = ci.split("\n  poll:\n")[1]?.match(/git diff --quiet "\$BASE" HEAD -- ([^;]+); then/);
  assert.ok(filter, "no poll job change filter");
  const watched = filter[1].split(/\s+/);
  for (const input of [
    "integrations/poll", "integrations/biomapper", "chains", "tools", "docs",
    "src/interfaces", "src/lib", "release/prague/expected.json", "compat/targets.json",
    "foundry.toml", "soldeer.lock", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".node-version", ".github/workflows/check.yml",
  ]) assert.ok(watched.includes(input), `the poll job does not watch ${input}`);
  // what the filter must cover: every file outside integrations/ that the deploy tool imports
  const imports = [...text("../deploy.mjs").matchAll(/from "(\.\.\/\.\.\/[^"]+)"/g)].map((m) => m[1].replace("../../", ""));
  assert.ok(imports.length > 0);
  for (const f of imports) assert.ok(/^(tools|chains)\//.test(f), `deploy.mjs imports ${f}, which the poll job's filter does not watch`);
});
