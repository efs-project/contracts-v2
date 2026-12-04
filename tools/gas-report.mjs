// SPDX-License-Identifier: MIT
// gas/report.json: the §14 rows the Files recipe suite measures, on every fee schedule. It runs
// test/integration/FilesRecipes.t.sol with `--json -vv` once per schedule (tools/gas-runs.mjs): `shanghai` on the
// default profile (the release bytes, out/), `prague` on the same source built for Prague (out/prague) and
// `amsterdam` under the amsterdam profile (EIP-8037/8038, out/amsterdam), each target in its own output directory,
// and reads the suite's `log_named_uint` lines: "<label> gas" (gasleft delta around
// `execute`, no intrinsic cost), "<label> frame gas" (the callee frame) and, under amsterdam, "<label> frame state
// gas". It adds the fixture's transaction receipts (the release bytes on the fixture's chain, intrinsic included) from a fixture instance's journal
// (<state dir>/fixture.json): --fixture <name>, else $EFS_FIXTURE_NAME, else the one chain instance this checkout
// has leased (tools/fixture-registry.mjs); --fixture-state <path> names the journal file directly.
//
//   node tools/gas-report.mjs [--skip-amsterdam 1] [--skip-prague 1] [--fixture <name> | --fixture-state <path>]
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs, root, toJSON } from "./deploy-plan.mjs";
import { list as leases, lookup } from "./fixture-registry.mjs";
import { ALARM, RUNS, measured, runEnv } from "./gas-runs.mjs";

const o = parseArgs(process.argv.slice(2), ["skip-amsterdam", "skip-prague", "fixture", "fixture-state"]);
const MEASURED = measured(o);
const SUITE = "test/integration/FilesRecipes.t.sol";
const git = (...args) => { try { return execFileSync("git", args, { cwd: root }).toString().trim(); } catch { return null; } };

function run(profile, suite = SUITE) {
  const env = runEnv(profile);
  const r = spawnSync("perl", ["-e", `alarm ${ALARM}; exec @ARGV`, "forge", "test", "--match-path", suite, "--json", "-vv"], { cwd: root, env, encoding: "utf8", timeout: ALARM * 1000, maxBuffer: 256 << 20 });
  const start = r.stdout.indexOf("{");
  assert.ok(start >= 0, `forge test (${profile}) printed no JSON (exit ${r.status}): ${r.stderr.slice(-3000)}`);
  const json = JSON.parse(r.stdout.slice(start));
  const out = {};
  Object.defineProperty(out, "raw", { value: {}, enumerable: false });
  for (const result of Object.values(json)) {
    for (const [test, res] of Object.entries(result.test_results)) {
      assert.equal(res.status, "Success", `${profile}: ${test} ${res.status} ${res.reason ?? ""}`);
      out.raw[test] = res.decoded_logs ?? [];
      for (const line of res.decoded_logs ?? []) {
        const m = line.match(/^(.*?) (frame state gas|frame gas|gas): (-?\d+)$/);
        if (!m) continue;
        const key = `${test}\u0000${m[1]}`;
        out[key] ??= {};
        const field = { gas: "gas", "frame gas": "frameGas", "frame state gas": "frameStateGas" }[m[2]];
        out[key][field] ??= Number(m[3]); // a label logged twice in one test keeps its first measurement
      }
    }
  }
  return out;
}

// §14 rows with the suite's step that measures each (conditions are the suite's, recorded per row)
const ROWS = [
  { row: "Root seed (PUBLISH files-directory/1), first write of the principal", test: "test_root_seed()", label: "recipe root seed (PUBLISH directory)", design: null },
  { row: "Native 1-leaf PUBLISH, steady", test: "test_child_parents_through_the_kernel()", label: "recipe publish directory", design: { prague: "≈ 0.50M", amsterdam: "≈ 1.66M" }, conditions: "files-directory/1, 64-byte body (two words, as the design row's 41 B / 2 words); the author has published before" },
  { row: "M1 create folder (PUBLISH dir, PUBLISH name, BIND FOLDER), native", test: "test_recipes_folder_file_edit_move_remove_restore_hide()", label: "recipe create folder", design: { prague: "≈ 1.2M", amsterdam: "≈ 4.0M" }, conditions: "first placement in the root folder (a fresh scope, not steady)" },
  { row: "M1 create file (5 leaves), native, no guard", test: "test_recipes_folder_file_edit_move_remove_restore_hide()", label: "recipe create file", design: { prague: "≈ 1.5M", amsterdam: "≈ 5.4M" }, conditions: "first placement in a fresh folder; 18-byte inline document" },
  { row: "Edit (PUBLISH child + BIND HEAD rebind)", test: "test_recipes_folder_file_edit_move_remove_restore_hide()", label: "recipe edit", design: { prague: "≈ 0.76M", amsterdam: "≈ 2.45M" } },
  { row: "Rename / move (PUBLISH name + RELEASE + BIND), native", test: "test_recipes_folder_file_edit_move_remove_restore_hide()", label: "recipe rename + move", design: { prague: "≈ 1.0M", amsterdam: "≈ 3.2M" } },
  { row: "Remove (RELEASE from BOUND; target word kept, no clear)", test: "test_recipes_folder_file_edit_move_remove_restore_hide()", label: "recipe remove", design: { prague: "≈ 0.38M", amsterdam: "≈ 1.07M" } },
  { row: "Restore (BIND to a released key, same target)", test: "test_recipes_folder_file_edit_move_remove_restore_hide()", label: "recipe restore", design: { prague: "≈ 0.40M", amsterdam: "≈ 1.18M" } },
  { row: "RELEASE from mask, native", test: "test_mask_then_release_then_restore_a_placement()", label: "recipe release a hidden placement", design: { prague: "≈ 0.38M", amsterdam: "≈ 1.07M" } },
  { row: "Hide (UNBIND from BOUND: a mask, which stops the lens search)", test: "test_recipes_folder_file_edit_move_remove_restore_hide()", label: "recipe hide", design: { prague: "≈ 0.38M", amsterdam: "≈ 1.07M" } },
  { row: "Restore a released placement (BIND from RELEASED; §14 'Move-back' analog)", test: "test_mask_then_release_then_restore_a_placement()", label: "recipe restore a released placement", design: { prague: "≈ 0.41M", amsterdam: "≈ 1.2M" }, conditions: "same target, not a different old target" },
  { row: "WITHDRAW, native", test: "test_bind_before_its_parent_and_name_then_a_withdrawn_parent_stays_valid()", label: "recipe withdraw the directory occurrence", design: { prague: "≈ 0.40M", amsterdam: "≈ 1.1M" } },
];

// one run per measured schedule; a skipped schedule's cells are null. shanghai is the release bytes and always runs.
const by = Object.fromEntries(Object.keys(RUNS).map((name) => [name, MEASURED.includes(name) ? run(name) : null]));
const { prague, amsterdam, shanghai } = by;
const pick = (m, r) => (m ? m[`${r.test}\u0000${r.label}`] ?? null : null);
const rows = ROWS.map((r) => ({ row: r.row, source: { suite: SUITE, test: r.test, label: r.label }, conditions: r.conditions ?? "as the suite runs it", prague: pick(prague, r), amsterdam: pick(amsterdam, r), shanghai: pick(shanghai, r), designEstimate: r.design }));
for (const r of rows) assert.ok(r.shanghai, `${r.row}: no shanghai measurement for "${r.source.label}" in ${r.source.test}`);
const covered = new Set(ROWS.map((r) => `${r.test}\u0000${r.label}`));
const supplementary = Object.keys(shanghai).filter((k) => !covered.has(k)).sort().map((k) => {
  const [test, label] = k.split("\u0000");
  return { source: { suite: SUITE, test, label }, prague: prague?.[k] ?? null, amsterdam: amsterdam?.[k] ?? null, shanghai: shanghai[k] };
});

// the fixture's receipts (real transactions of the release bytes on the instance's anvil, whose hardfork the journal
// records; intrinsic + calldata included, refunds applied: the publication lock's clear refunds 19,900 a publication)
let fixture = null;
function fixtureState() {
  if (o["fixture-state"]) return resolve(root, o["fixture-state"]);
  const name = o.fixture ?? process.env.EFS_FIXTURE_NAME;
  if (name) {
    const l = lookup(name);
    assert.ok(l, `no fixture instance named ${name} (node tools/efs-fixture.mjs list)`);
    return l.journal ?? join(l.stateDir, "fixture.json");
  }
  const own = leases({ kind: "chain" }).filter((l) => l.checkout === root);
  assert.ok(own.length <= 1, `${own.length} fixture instances from this checkout (${own.map((l) => l.name).join(", ")}): pass --fixture <name>`);
  return own[0] ? own[0].journal ?? join(own[0].stateDir, "fixture.json") : null;
}
const statePath = fixtureState();
if (statePath && existsSync(statePath)) {
  const st = JSON.parse(readFileSync(statePath, "utf8"));
  const by = (p) => st.journal.filter((j) => p(j.id));
  const sum = (xs) => xs.reduce((s, j) => s + j.gasUsed, 0);
  fixture = {
    hardfork: st.hardfork ?? "prague", feeSchedule: st.feeSchedule ?? "prague", chainId: st.chainId, startedAt: st.startedAt, instance: st.name ?? null,
    rows: [
      { row: "Genesis code deposit (every CREATE2 of G1–G19 + RealmGenesis.run)", gasUsed: sum(by((id) => /^G(1[0-9]?|2c?|[3-9])(\.|$)/.test(id) && !id.startsWith("G11"))), transactions: by((id) => /^G(1[0-9]?|2c?|[3-9])(\.|$)/.test(id) && !id.startsWith("G11")).length },
      { row: `Descriptor blobs (G11, ${by((id) => id.startsWith("G11.")).length} DescriptorStore.put)`, gasUsed: sum(by((id) => id.startsWith("G11."))), transactions: by((id) => id.startsWith("G11.")).length },
      { row: "Readers and views (R0 KeysView, R1 LensReader, R2 FilesPageReader, R3–R4 ReaderDirectory.list, R5a EfsWeb3Content, R5 EfsWeb3Gateway, R6 TopicMineReader, R7 TopicEveryoneReader, R8 TopicLookupReader, R9–R11 ReaderDirectory.list)", gasUsed: sum(by((id) => /^R[0-9]+a?$/.test(id))), transactions: by((id) => /^R[0-9]+a?$/.test(id)).length },
      { row: "Activation (genesis, G20)", gasUsed: sum(by((id) => id === "G20")), design: { prague: "≈ 1.1–1.9M", amsterdam: "≈ 3.5–4.3M" } },
      { row: "Activation (the guard capability b0, same code, G20b)", gasUsed: sum(by((id) => id === "G20b")) },
      ...by((id) => id.startsWith("G21.")).map((j) => ({ row: `Described registration, NATIVE (${j.id})`, gasUsed: j.gasUsed, design: { prague: "≈ 0.30M", amsterdam: "≈ 1.55M" } })),
      ...by((id) => id.startsWith("G22.")).map((j) => ({ row: `Seed ${j.label}`, gasUsed: j.gasUsed })),
    ],
    journal: st.journal,
  };
}

// reads: the fixture's eth_estimateGas rows (the release bytes on the instance's chain) and the 1,000-entry traversal
// of test/readers/LargeDirectory.t.sol on the default profile (shanghai, the release bytes). Reads cost the same on
// every schedule but for cold-account prices, so they are measured once.
const LARGE = "test/readers/LargeDirectory.t.sol";
const large = run("shanghai", LARGE).raw;
const largeRows = Object.entries(large).sort().map(([test, logs]) => {
  const nums = (re) => logs.map((l) => l.match(re)).find(Boolean)?.slice(1).map(Number) ?? null;
  const head = logs.map((l) => l.match(/^(.*) pages \(calls\), rows (\d+) (\d+)$/)).find(Boolean);
  assert.ok(head, `${LARGE}:${test}: no summary line`);
  const [maxGas, totalGas] = nums(/^ {2}max gas per page, total gas (\d+) (\d+)$/);
  const [maxBytes, totalBytes] = nums(/^ {2}max returndata bytes per page, total (\d+) (\d+)$/);
  const pages = [];
  for (let i = 0; i < logs.length; i++) {
    const m = logs[i].match(/ page, rows, scanStatus (\d+) (\d+) (\d+)$/);
    const g = logs[i + 1]?.match(/^ {2}gas, returndata bytes (\d+) (\d+)$/);
    if (m && g) pages.push({ page: Number(m[1]), rows: Number(m[2]), scanStatus: Number(m[3]), gas: Number(g[1]), returndataBytes: Number(g[2]) });
  }
  return { row: `Read: 1,000-entry filtered folder through FilesPageReader.listDirectory (${head[1]})`, source: { suite: LARGE, test }, schedule: "shanghai", shanghai: { calls: Number(head[2]), rows: Number(head[3]), maxGasPerPage: maxGas, totalGas, maxReturndataBytesPerPage: maxBytes, totalReturndataBytes: totalBytes, pages } };
});
const fixtureReads = fixture ? JSON.parse(readFileSync(statePath, "utf8")).reads ?? [] : [];
/** The fee schedule of the fixture's chain (its journal's, since the Shanghai port; "prague" for osaka and prague). */
const FIXTURE_SCHEDULE = fixture?.feeSchedule ?? "prague";
const readRows = [
  ...fixtureReads.map((r) => ({ row: r.row, source: { fixture: "the fixture instance's journal (fixture.json) reads", to: r.to, function: r.function }, schedule: FIXTURE_SCHEDULE, [FIXTURE_SCHEDULE]: { estimateGas: r.estimateGas, calldataBytes: r.calldataBytes, returndataBytes: r.returndataBytes, rpcCalls: r.rpcCalls }, note: r.note })),
  ...largeRows,
];

const report = {
  schema: "efs-gas-report/1",
  measurement: { commit: git("rev-parse", "HEAD"), dirtyFiles: (git("status", "--porcelain") || "").split("\n").filter(Boolean).length, date: new Date().toISOString(), foundry: execFileSync("forge", ["--version"]).toString().split("\n")[0].trim() },
  method: {
    suite: SUITE,
    ...Object.fromEntries(Object.keys(RUNS).map((name) => [name, by[name] ? RUNS[name].how : "skipped"])),
    gas: "gasleft() delta around ILedger.execute inside the test (excludes the 21,000 intrinsic and calldata cost)",
    frameGas: "vm.lastFrameGas().gasTotalUsed of the execute call frame",
    frameStateGas: "vm.lastFrameGas().gasStateUsed (EIP-8037 state gas; absent when 0, i.e. always under prague and shanghai)",
  },
  rows,
  supplementary,
  reads: readRows,
  fixtureReceipts: fixture,
  notCovered: [
    "fresh / rewritten / cleared slot counts, code bytes and accounts per row (needs a state-diff pass; §14 columns)",
    "tx.gas below and above 2^24 on amsterdam (the suite does not vary tx.gas)",
    "read rows on prague and amsterdam (reads are unrepriced; measured once, on the release bytes), confirm and recovery reads, LensReader.headsAt at 64 principals; the cold pin's call count is printed by `efs-fixture.mjs verify`",
    "20-edit staged save, signed lane, guards, CUSTOM registration, policy activation, freeze, kernel upgrade",
  ],
};
mkdirSync(join(root, "gas"), { recursive: true });
writeFileSync(join(root, "gas/report.json"), toJSON(report));
console.log(`gas-report: gas/report.json (${rows.length} §14 rows, ${readRows.length} read rows, ${supplementary.length} supplementary steps, ${MEASURED.join(" + ")}${fixture ? `, ${fixture.journal.length} fixture receipts` : ""})`);
for (const r of readRows) console.log(`  ${r.row.slice(0, 110)}: ${JSON.stringify({ ...r[r.schedule], pages: undefined })}`);
for (const r of rows) console.log(`  ${r.row.padEnd(78)} shanghai ${String(r.shanghai.gas).padStart(9)}${r.prague ? `  prague ${String(r.prague.gas).padStart(9)}` : ""}${r.amsterdam ? `  amsterdam ${String(r.amsterdam.gas).padStart(9)} (state ${r.amsterdam.frameStateGas ?? 0})` : ""}`);
