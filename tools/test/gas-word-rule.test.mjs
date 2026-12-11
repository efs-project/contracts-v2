// SPDX-License-Identifier: MIT
// The gas model's terms for a topic word's bytes (gas/model.json constants.wordRule, the top-level wordRule;
// tools/gas-plan.mjs NOT_PLAIN, wordOf, wordRuleCost), tied to the two things they stand on:
//
//  - test/profiles/TopicNfcVectors.t.sol GRAMMAR_GAS_CEILING, the ceiling on one call of the word rule's check for any
//    admitted word. wordRule.wideByteBound prices a word a planner cannot class as plain, by its bytes; it has to cover
//    a check that costs the ceiling. Raising the ceiling without regenerating the model fails here.
//  - tools/unicode/18.0.0, the Unicode data the chain's tables are generated from. A word is priced as plain only when
//    no scalar of it can make the rule take a segment apart; the class a planner computes (one regular expression) has
//    to name every such scalar.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { GRAMMAR_CEILING, grammarCeilingOf } from "../gas-fit.mjs";
import { NOT_PLAIN, wordOf, wordRuleCost } from "../gas-plan.mjs";
import { MAYBE_START_18, UNICODE } from "../unicode/derive.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (f) => readFileSync(join(root, f), "utf8");
const ceiling = () => grammarCeilingOf(read(GRAMMAR_CEILING.file));

test("the ceiling is read from the Solidity source, and a source without it is refused", () => {
  assert.equal(grammarCeilingOf("    uint256 internal constant GRAMMAR_GAS_CEILING = 2_600_000;\n"), 2_600_000);
  assert.throws(() => grammarCeilingOf("uint256 internal constant OTHER = 1;"), /declares no GRAMMAR_GAS_CEILING/);
  assert.ok(ceiling() >= 1_000_000, "the ceiling of the committed test");
});

test("wideByteBound covers a word whose check costs the ceiling, in every constants object of the committed model", (t) => {
  const model = JSON.parse(read("gas/model.json"));
  if (!Object.values(model.profiles).every((p) => p.constants.wordRule)) return t.skip("gas/model.json has no wordRule yet (regenerate with pnpm run gas:model)");
  const C = ceiling();
  for (const [pair, p] of Object.entries(model.profiles)) {
    // The registration the ceiling implies: an ASCII word of 255 bytes with its own check replaced by one that costs
    // the ceiling. The model prices the ASCII word by its ASCII terms (the ASCII check inside them), so the wide terms
    // alone have to reach the ceiling: wideFixed + wideByteBound × 255. The state-gas part of a split holds none of
    // the check (it writes no state) and is not asked.
    const objs = { constants: p.constants, "floor.kernel": p.floor.kernel, ...(p.split ? { "split.executionGas": p.split.executionGas } : {}) };
    for (const [name, c] of Object.entries(objs)) {
      const w = c.wordRule;
      assert.ok(w.wideFixed + w.wideByteBound * 255 >= C,
        `${pair} ${name}: wideFixed ${w.wideFixed} + wideByteBound ${w.wideByteBound} × 255 = ${w.wideFixed + w.wideByteBound * 255} is under ${GRAMMAR_CEILING.name} ${C}: regenerate gas/model.json`);
      // and the planner's price of a 255-byte word it cannot class is those terms over the ASCII ones
      const unclassed = { asciiBytes: 0, scalars: 85, plain: false };
      assert.ok(wordRuleCost(c, 255, unclassed) - wordRuleCost(c, 255, undefined) >= C, `${pair} ${name}: the planner's price`);
    }
    const b = p.fit.wordRule.byteBound;
    assert.equal(b.ceiling, C, `${pair}: the model was fitted with the ceiling ${b.ceiling}, the source says ${C}: regenerate gas/model.json`);
    assert.ok(p.constants.wordRule.wideByteBound >= b.byDearest, `${pair}: the bound is not under the dearest word measured`);
  }
});

/** General_Category and combining class of every assigned scalar, and the scalars with NFC_Quick_Check = Maybe. */
function unicode() {
  const dir = `tools/unicode/${UNICODE}`;
  const gc = new Map();
  const ccc = new Map();
  let first = null;
  for (const line of read(`${dir}/UnicodeData.txt`).split("\n")) {
    if (!line) continue;
    const f = line.split(";");
    const cp = parseInt(f[0], 16);
    if (f[1].endsWith(", First>")) { first = cp; continue; }
    for (let c = f[1].endsWith(", Last>") ? first : cp; c <= cp; c++) { gc.set(c, f[2]); ccc.set(c, Number(f[3])); }
  }
  const maybe = [];
  for (const line of read(`${dir}/DerivedNormalizationProps.txt`).split("\n")) {
    const m = line.match(/^([0-9A-F]+)(?:\.\.([0-9A-F]+))?\s*;\s*NFC_QC\s*;\s*M\b/);
    if (!m) continue;
    for (let c = parseInt(m[1], 16); c <= parseInt(m[2] ?? m[1], 16); c++) maybe.push(c);
  }
  return { gc, ccc, maybe };
}
const U = (c) => `U+${c.toString(16).toUpperCase().padStart(4, "0")}`;

test("no scalar that can make the rule take a segment apart is plain: every combining class and every NFC_Quick_Check = Maybe of the chain's Unicode", () => {
  const { gc, ccc, maybe } = unicode();
  assert.ok(maybe.length > 100 && gc.size > 100_000, "the data was read");
  const dear = new Set([...maybe, ...[...ccc].filter(([, v]) => v !== 0).map(([c]) => c), ...MAYBE_START_18]);
  const missed = [...dear].filter((c) => !NOT_PLAIN.test(String.fromCodePoint(c)));
  assert.deepEqual(missed.map(U), [], "scalars the planner would class as plain");
  // the two that are letters, not marks, are named in the class (a mark is matched by its category)
  const letters = maybe.filter((c) => !gc.get(c).startsWith("M") && !(c >= 0x1160 && c <= 0x11ff) && !(c >= 0xd7b0 && c <= 0xd7ff));
  assert.deepEqual(letters.map(U), ["U+16D67", "U+16D68"], "the NFC_Quick_Check = Maybe scalars that are neither marks nor jamo");
  for (const c of letters) assert.equal(wordOf(String.fromCodePoint(c)).wide.plain, false, U(c));
});

test("ordinary letters are plain, and a word with a mark, a jamo or an unassigned scalar is not", () => {
  for (const w of ["caf\u00e9", "\u65e5\u672c\u8a9e", "\ud55c\uad6d\uc5b4", "ti\u1ebfng-vi\u1ec7t", "\u{20000}", "\u043c\u043e\u0441\u043a\u0432\u0430"]) assert.equal(wordOf(w).wide.plain, true, w);
  // a joiner is never plain (the rule judges it by its neighbours); a flag's tag characters are (they cost less than a letter)
  for (const w of ["\u{1f469}\u200d\u{1f4bb}", "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645", "\u0915\u094d\u200d\u0937"]) assert.equal(wordOf(w).wide.plain, false, "a word with a joiner");
  assert.equal(wordOf("\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}").wide.plain, true, "a flag of tag characters");
  for (const w of ["x\u0301", "\u1ecd\u0300", "\uac01\u11a8", "\u0e19\u0e49\u0e32", "\u{16127}", "\u{16d68}", "\u{e0fff}"]) assert.equal(wordOf(w).wide.plain, false, [...w].map((c) => U(c.codePointAt(0))).join(" "));
});
