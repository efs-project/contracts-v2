// SPDX-License-Identifier: MIT
// The documents quote addresses, code hashes, selectors and gas figures. They must be the ones in the committed
// artifacts and gas table, so that a change of the contracts cannot leave a stale address in front of a reader.
//   node --test integrations/poll/test/docs.test.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const at = (rel) => new URL(rel, import.meta.url);
const text = (rel) => readFileSync(at(rel), "utf8");
const artifacts = JSON.parse(text("../artifacts/poll-artifacts.json"));
const gas = JSON.parse(text("../gas.json"));
const readme = text("../README.md");
const runbook = text("../../../docs/HUMANODE-TESTNET5-RUNBOOK.md");
const design = text("../../../docs/BIOMAPPER-VOTE.md");
const C = artifacts.contracts;
const T5 = C.BiomapperGate.byChain[14853];

test("the README quotes the addresses, code hashes, domain and selectors of the artifacts", () => {
  for (const v of [C.GatedPoll.address, C.GatedPoll.runtimeCodeHash, C.TestGate.address, C.TestGate.runtimeCodeHash, T5.address, T5.runtimeCodeHash, T5.biomapperLog, artifacts.pollDomain]) assert.ok(readme.includes(v), `README.md does not quote ${v}`);
  for (const [signature, selector] of Object.entries(C.GatedPoll.errors)) assert.ok(readme.includes(`\`${signature}\` | \`${selector}\``), `README.md: ${signature} ${selector}`);
  assert.ok(readme.includes(artifacts.pollIdRule.replace("pollDomain", "POLL_DOMAIN")), "README.md does not state the poll id rule as the artifacts do");
  assert.ok(design.includes(artifacts.pollIdRule.replace("pollDomain", "POLL_DOMAIN")), "BIOMAPPER-VOTE.md does not state the poll id rule as the artifacts do");
});

test("the runbook quotes the artifacts' digest and the three addresses, with no placeholder left", () => {
  const digest = createHash("sha256").update(readFileSync(at("../artifacts/poll-artifacts.json"))).digest("hex");
  assert.ok(runbook.includes(digest), `the runbook does not quote sha256 ${digest}`);
  for (const v of [C.GatedPoll.address, C.TestGate.address, T5.address]) assert.ok(runbook.includes(v), `the runbook does not quote ${v}`);
  for (const [name, doc] of [["runbook", runbook], ["README", readme], ["design", design]]) assert.ok(!doc.includes("@@"), `${name}: a placeholder is left`);
});

test("the README's gas table is the measured one", () => {
  const row = (step) => gas.rows.find((r) => r.step === step) ?? assert.fail(`gas.json has no row "${step}"`);
  const n = (x) => x.toLocaleString("en-US");
  for (const step of ["deploy GatedPoll", "deploy BiomapperGate", "deploy TestGate", "vote, the first in the poll", "vote, for a choice that has votes", "retract"]) assert.ok(readme.includes(`| ${n(row(step).gas)} |`), `README.md does not quote ${n(row(step).gas)} gas for "${step}"`);
  const within = row("change of vote, both choices in one count word").gas, across = row("change of vote, across count words").gas;
  assert.ok(readme.includes(`| ${n(within)} to ${n(across)} |`), "README.md: the change-of-vote range");
});
