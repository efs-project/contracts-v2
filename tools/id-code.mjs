// SPDX-License-Identifier: MIT
// The cross-target id-code check of tools/checks.mjs (Node built-ins only; docs/design/compat-targets.md §4): code whose
// hash enters a chain-free id (compat/id-code.json: the 13 rules, whose runtime hash is the Type id's rule codehash and
// whose creation code hash is the descriptor's auxHash, and DescribedTypeRule, whose runtime hash every STRUCTURAL and
// CUSTOM Type id carries) must be the same bytes, runtime AND creation code, in every target's out/ directory.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { codeBytes } from "./opcodes.mjs";

/** The artifact of the src/ unit `name` in the out/ directory `dir` (absolute), found by name: `<dir>/<File>.sol/
 *  <name>.json` whose compilation target is under src/. Null when the unit is not built there. */
export function findUnit(dir, name) {
  if (!existsSync(dir)) return null;
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    if (!d.isDirectory() || !d.name.endsWith(".sol")) continue;
    const path = join(dir, d.name, `${name}.json`);
    if (!existsSync(path)) continue;
    let art;
    try { art = JSON.parse(readFileSync(path, "utf8")); } catch { continue; }
    const ct = art?.metadata?.settings?.compilationTarget;
    const src = art?.ast?.absolutePath ?? (ct ? Object.keys(ct)[0] : "");
    if (String(src).startsWith("src/")) return art;
  }
  return null;
}

/** Compares each unit across `outs` ({ target: absolute out dir }). Returns `pending` (units missing on some target,
 *  with the targets) and `mismatches` ({ unit, a, b, part }: `part` is "runtime" or "creation"). */
export function compareIdCode(outs, units) {
  const pending = [];
  const mismatches = [];
  const targets = Object.keys(outs);
  for (const unit of units) {
    const arts = targets.map((t) => [t, findUnit(outs[t], unit)]);
    const absent = arts.filter(([, a]) => a === null).map(([t]) => t);
    if (absent.length) { pending.push({ unit, targets: absent }); continue; }
    const [t0, a0] = arts[0];
    for (const [t, a] of arts.slice(1)) {
      for (const [part, key] of [["runtime", "deployedBytecode"], ["creation", "bytecode"]]) {
        if (!codeBytes(a0[key]?.object).equals(codeBytes(a[key]?.object))) mismatches.push({ unit, a: t0, b: t, part });
      }
    }
  }
  return { pending, mismatches };
}
