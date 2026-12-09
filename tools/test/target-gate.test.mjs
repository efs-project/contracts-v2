// SPDX-License-Identifier: MIT
// The per-target bytes gate of tools/checks.mjs (docs/design/compat-targets.md §6): the reachability walk of
// tools/opcodes.mjs finds an opcode a target lacks where it is reachable code and not where it is push data or after a
// halt, and checks.mjs refuses a crafted src/ unit that reaches TSTORE when it checks the shanghai target. The id-code
// check (tools/id-code.mjs) reports a doctored runtime or creation code of an id-bearing unit, naming which.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { codeBytes, missingOpcodes, reachable } from "../opcodes.mjs";
import { compareIdCode } from "../id-code.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const targets = JSON.parse(readFileSync(join(root, "compat/targets.json"), "utf8"));
const shanghai = missingOpcodes(targets.shanghai);

test("compat/targets.json: shanghai lacks BLOBHASH, BLOBBASEFEE, TLOAD, TSTORE and MCOPY; prague lacks nothing", () => {
  assert.deepEqual(shanghai, [0x49, 0x4a, 0x5c, 0x5d, 0x5e]);
  assert.deepEqual(missingOpcodes(targets.prague), []);
  assert.equal(targets.prague.evmVersion, "prague");
  assert.equal(targets.shanghai.evmVersion, "shanghai");
});

test("a reachable TSTORE, MCOPY or BLOBHASH is found, with its pc", () => {
  // PUSH1 1 PUSH1 0 TSTORE STOP
  assert.deepEqual(reachable(codeBytes("0x600160005d00"), shanghai), [{ op: 0x5d, pc: 4 }]);
  // PUSH1 0x20 PUSH1 0 PUSH1 0x40 MCOPY STOP
  assert.deepEqual(reachable(codeBytes("0x6020600060405e00"), shanghai), [{ op: 0x5e, pc: 6 }]);
  // PUSH1 0 BLOBHASH STOP
  assert.deepEqual(reachable(codeBytes("0x60004900"), shanghai), [{ op: 0x49, pc: 2 }]);
  // the prague target lacks nothing
  assert.deepEqual(reachable(codeBytes("0x600160005d00"), missingOpcodes(targets.prague)), []);
});

test("push data and bytes after a halt are not code; a JUMPDEST makes the bytes after it reachable", () => {
  // PUSH2 0x5c5d STOP: the opcodes are push data
  assert.deepEqual(reachable(codeBytes("0x615c5d00"), shanghai), []);
  // STOP TLOAD: after a halt, unreachable (a data section)
  assert.deepEqual(reachable(codeBytes("0x005c"), shanghai), []);
  // INVALID 0x5e: the CBOR trailer or a constant after INVALID
  assert.deepEqual(reachable(codeBytes("0xfe5e"), shanghai), []);
  // STOP JUMPDEST PUSH1 0 TLOAD: a jump target, reachable again
  assert.deepEqual(reachable(codeBytes("0x005b60005c"), shanghai), [{ op: 0x5c, pc: 4 }]);
});

test("unlinked library placeholders read as an address, not as code", () => {
  const placeholder = "__$" + "a".repeat(34) + "$__";
  // PUSH20 <placeholder> STOP
  assert.deepEqual(reachable(codeBytes(`0x73${placeholder}00`), shanghai), []);
});

test("checks.mjs refuses a src/ unit that reaches TSTORE on the shanghai target", () => {
  const dir = `out/.target-gate-test-${process.pid}`;
  const unit = join(root, dir, "Crafted.sol");
  mkdirSync(unit, { recursive: true });
  try {
    const art = {
      abi: [],
      bytecode: { object: "0x6080604052600080fd" },
      deployedBytecode: { object: "0x600160005d00", immutableReferences: {} },
      metadata: { settings: { compilationTarget: { "src/core/Crafted.sol": "Crafted" } } },
    };
    writeFileSync(join(unit, "Crafted.json"), JSON.stringify(art));
    const env = { ...process.env, FOUNDRY_PROFILE: "shanghai", FOUNDRY_OUT: dir };
    const r = spawnSync(process.execPath, ["tools/checks.mjs"], { cwd: root, encoding: "utf8", env });
    assert.notEqual(r.status, 0, `checks.mjs passed a reachable TSTORE:\n${r.stdout}`);
    assert.match(r.stderr, /Crafted\.json: the shanghai target lacks opcode 0x5d, reachable at pc 4 of its runtime code/);
  } finally {
    rmSync(join(root, dir), { recursive: true, force: true });
  }
});

// ---- the cross-target id-code check (tools/id-code.mjs, compat/id-code.json) ------------------------------------------

const unitArt = (runtime, creation, src = "src/profiles/X.sol") => ({
  abi: [],
  bytecode: { object: creation },
  deployedBytecode: { object: runtime, immutableReferences: {} },
  metadata: { settings: { compilationTarget: { [src]: "X" } } },
});
/** Two out/ directories, `prague` and `shanghai`, each holding unit `name` with the given artifacts. */
function twoOuts(name, prague, shanghai) {
  const base = join(root, `out/.id-code-test-${process.pid}-${name}`);
  for (const [t, art] of [["prague", prague], ["shanghai", shanghai]]) {
    mkdirSync(join(base, t, `${name}.sol`), { recursive: true });
    if (art) writeFileSync(join(base, t, `${name}.sol`, `${name}.json`), JSON.stringify(art));
  }
  return { base, outs: { prague: join(base, "prague"), shanghai: join(base, "shanghai") } };
}

test("compat/id-code.json names the 13 rules and DescribedTypeRule", () => {
  const { units } = JSON.parse(readFileSync(join(root, "compat/id-code.json"), "utf8"));
  assert.equal(units.length, 14);
  assert.ok(units.includes("DescribedTypeRule"));
});

test("id code: equal runtime and creation code passes; a missing unit is pending", () => {
  const { base, outs } = twoOuts("Same", unitArt("0x6001", "0x6002"), unitArt("0x6001", "0x6002"));
  try {
    assert.deepEqual(compareIdCode(outs, ["Same"]), { pending: [], mismatches: [] });
    assert.deepEqual(compareIdCode(outs, ["Absent"]).pending, [{ unit: "Absent", targets: ["prague", "shanghai"] }]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("id code: a doctored runtime is reported as a runtime difference", () => {
  const { base, outs } = twoOuts("Rt", unitArt("0x6001", "0x6002"), unitArt("0x6003", "0x6002"));
  try {
    assert.deepEqual(compareIdCode(outs, ["Rt"]).mismatches, [{ unit: "Rt", a: "prague", b: "shanghai", part: "runtime" }]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("id code: a doctored creation code (the auxHash) is reported as a creation difference", () => {
  const { base, outs } = twoOuts("Init", unitArt("0x6001", "0x6002"), unitArt("0x6001", "0x6004"));
  try {
    assert.deepEqual(compareIdCode(outs, ["Init"]).mismatches, [{ unit: "Init", a: "prague", b: "shanghai", part: "creation" }]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("id code: a unit is found by name, and only when compiled from src/", () => {
  const { base, outs } = twoOuts("T", unitArt("0x6001", "0x6002", "test/T.sol"), unitArt("0x6001", "0x6002"));
  try {
    assert.deepEqual(compareIdCode(outs, ["T"]).pending, [{ unit: "T", targets: ["prague"] }]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
