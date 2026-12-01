// SPDX-License-Identifier: MIT
// The key-shape rule's twin (tools/locator-key-shape.mjs `carriesKey`), alone in this file so that the rule and its
// test change together: when the SDK's rule changes, edit the function, edit the verdicts typed HERE, regenerate the
// vectors and read the diff of their `keyShaped` fields. The verdicts below are for the rule at sdk-v2 215beef.
// tools/locator-vectors.mjs types no verdict: every `keyShaped` in test/vectors/locators.json is this function's.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { carriesKey } from "../locator-key-shape.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const vectors = JSON.parse(readFileSync(join(root, "test/vectors/locators.json"), "utf8"));
const REF = "b09360f92e680471745d7e399f514c590b07609d741203f78ac021f03b4cdc9a";
const KEY = "0123456789abcdef".repeat(4);
const ref128 = REF + KEY;
const escaped = [...ref128].map((c) => `%${c.charCodeAt(0).toString(16)}`).join("");
const cjk = "%E4%B8%AD".repeat(60);

/** The verdict typed here for each `shape:` vector, by label. */
const SHAPE_VERDICTS = {
  "shape: a 128-digit encrypted reference with a slash": true,
  "shape: a 128-digit encrypted reference": true,
  "shape: a 128-digit encrypted reference with a path": true,
  "shape: uppercase hex, with a slash": true,
  "shape: uppercase hex": true,
  "shape: uppercase hex, with a path": true,
  "shape: mixed case, with a slash": true,
  "shape: mixed case": true,
  "shape: mixed case, with a path": true,
  "shape: a 0x-prefixed 128-digit reference": true,
  "shape: an https gateway URL": true,
  "shape: a subdomain gateway": true,
  "shape: a query value": true,
  "shape: every digit percent-escaped": true,
  "shape: a malformed escape beside a fully escaped key": true,
  "shape: two halves in one token": true,
  "shape: digits with other letters between them": true,
  "shape: bzz-raw": true,
  "shape: swarm": true,
  "shape: after an IPFS CID": true,
  "shape: an unrelated 128-digit file name": true,
  "shape: 129 hex digits": true,
  "shape: 192 hex digits": true,
  "shape: 128 digits and a line break": true,
  "shape: two tokens of 64 digits": false,
  "shape: 127 hex digits in one token": false,
  "shape: data:": false,
  "shape: a long non-ASCII path": false,
  "shape: a long non-ASCII path beside a malformed escape": false,
};

test("carriesKey: every vector's keyShaped is the twin's verdict, and the shape cases are the ones typed here", () => {
  const text = (l) => Buffer.from(l.locatorHex.slice(2), "hex").toString("latin1");
  for (const l of vectors.locators) {
    assert.equal(l.keyShaped, carriesKey(text(l)), l.label);
    if (l.locator !== undefined) assert.equal(carriesKey(l.locator), l.keyShaped, l.label);
    // an admitted key-shaped locator is never published, for that reason; a refused one stays refused
    assert.equal(l.reason === "key-shaped", l.keyShaped && l.ruleCode === 0, l.label);
    if (l.keyShaped) assert.ok(l.class === "never-publish" || l.class === "refused", l.label);
    // nothing outside the shape cases is key-shaped: no canonical spelling, no ordinary locator
    if (!l.label.startsWith("shape: ")) assert.equal(l.keyShaped, false, l.label);
  }
  const shape = vectors.locators.filter((l) => l.label.startsWith("shape: "));
  assert.deepEqual(Object.fromEntries(shape.map((l) => [l.label, l.keyShaped])), SHAPE_VERDICTS);
  // what the class is, where the shape rule says no (the rest of the convention decides)
  assert.deepEqual(Object.fromEntries(shape.filter((l) => !l.keyShaped).map((l) => [l.label, [l.class, l.reason]])), {
    "shape: two tokens of 64 digits": ["accepted", null],
    "shape: 127 hex digits in one token": ["accepted", null],
    "shape: data:": ["accepted", null],
    "shape: a long non-ASCII path": ["accepted", null],
    "shape: a long non-ASCII path beside a malformed escape": ["never-publish", "malformed-escape"],
  });
  // and where it says yes: never published when the chain admits it, refused when the chain refuses it
  for (const l of shape.filter((x) => x.keyShaped)) assert.deepEqual([l.class, l.reason, l.canonical], l.ruleCode === 0 ? ["never-publish", "key-shaped", null] : ["refused", null, null], l.label);
  assert.equal(vectors.convention.neverPublish.keyShaped.reason, "key-shaped");
});

test("carriesKey: the cases of the rule, typed", () => {
  for (const locator of [
    `bzz://${ref128}/`, `bzz://${ref128}`, `bzz://${ref128}/path/file`,
    `bzz://${ref128.toUpperCase()}/`, `BZZ://${ref128.toUpperCase()}`,
    `bzz://0x${ref128}/`, `bzz-raw://${ref128}`, `swarm://${ref128}`,
    `https://gateway.example/bzz/${ref128}/`, `https://${ref128}.bzz.example/`, `https://gateway.example/read?ref=${ref128}`,
    `https://gateway.example/bzz/${escaped}/`, `https://gateway.example/bzz/${escaped.toUpperCase()}/`,
    `https://gateway.example/a%zz/bzz/${escaped}/`, `https://gateway.example/a%/bzz/${escaped}/%4`,
    `https://gateway.example/bzz/${REF}-${KEY}/`, `https://gateway.example/bzz/${ref128.match(/.{16}/g).join("g")}/`,
    `ipfs://bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy/${ref128}`,
    `https://cdn.example/files/${ref128}.bin`, `bzz://${ref128}0/`, `bzz://${ref128}${REF}/`,
    `  bzz://${ref128}/  `, `bzz://${ref128}\n/`, `https://gateway.example/#${ref128}`, `kite:${ref128}`,
    `https://gateway.example/${REF}%2D${KEY}`,
  ]) assert.equal(carriesKey(locator), true, locator);
  for (const locator of [
    `bzz://${REF}/${KEY}`, `bzz://${REF}/`, `https://gateway.example/files/${ref128.slice(0, 127)}`,
    `data:text/plain,${ref128}`, `DATA:text/plain,${ref128}`, `  data:,${ref128}`,
    `bzz://${REF}/${cjk}`, `bzz://${REF}/${cjk.toLowerCase()}`, `bzz://${REF}/a%zz/${cjk}`,
    `https://gateway.example/${REF}.${KEY}`, `https://gateway.example/${REF}+${KEY}`, `https://gateway.example/${REF}%2F${KEY}`,
    `https://gateway.example/?a=${REF}&b=${KEY}`, `https://example.com/${"x".repeat(2000)}`, "",
  ]) assert.equal(carriesKey(locator), false, locator);
});

test("carriesKey: the decoding, step by step", () => {
  // an ASCII escape becomes its byte, a byte of 0x80 or above becomes ~ (neither a digit nor a separator), a
  // malformed escape stays, and the decoded text is not decoded again
  const digits = (n) => "a".repeat(n);
  assert.equal(carriesKey(`x:${digits(127)}`), false);
  assert.equal(carriesKey(`x:${digits(128)}`), true);
  assert.equal(carriesKey(`x:${digits(127)}%61`), true, "%61 is a");
  assert.equal(carriesKey(`x:${digits(126)}%2561`), true, "decoded once: %2561 becomes %61, whose 6 and 1 count (decoded twice it would be one a, 127 in all)");
  assert.equal(carriesKey(`x:${digits(125)}%2561`), false, "and 125 with those two is 127");
  assert.equal(carriesKey(`x:${digits(126)}%zz`), false, "a malformed escape adds no digit: %, z, z");
  assert.equal(carriesKey(`x:${digits(127)}%zz1`), true, "and hides none: the 1 after it counts");
  assert.equal(carriesKey(`x:${digits(64)}%E4${digits(64)}`), true, "a high byte becomes ~, which does not split the token");
  assert.equal(carriesKey(`x:${digits(64)}%2F${digits(64)}`), false, "an escaped / is a separator once decoded");
  assert.equal(carriesKey(`x:${digits(64)}%20${digits(64)}`), false, "an escaped space too");
  assert.equal(carriesKey(`x:${digits(127)}%C3`), false, "the escape of a high byte adds no digit");
});

test("carriesKey against a whole-locator decode: one vector differs, and two corners outside the vectors", () => {
  // the variant that decodes the whole locator and scans the raw text when that throws
  const wholeString = (locator) => {
    const trimmed = locator.trim();
    if (/^data:/i.test(trimmed)) return false;
    let decoded = trimmed;
    try { decoded = decodeURIComponent(trimmed); } catch { /* the raw text */ }
    return decoded.split(/[/?#&=.@:;,+\s]+/).some((token) => (token.match(/[0-9a-f]/gi) ?? []).length >= 128);
  };
  const differing = vectors.locators.filter((l) => l.locator !== undefined && wholeString(l.locator) !== carriesKey(l.locator));
  assert.deepEqual(differing.map((l) => [l.label, l.keyShaped]), [["shape: a long non-ASCII path beside a malformed escape", false]]);
  // an escaped key is caught by both, with or without a malformed escape: each escape is itself two hex digits
  for (const locator of [`https://gateway.example/bzz/${escaped}/`, `https://gateway.example/a%zz/bzz/${escaped}/`]) assert.deepEqual([wholeString(locator), carriesKey(locator)], [true, true]);
  // not in the vectors: an escaped non-ASCII space between the two halves. A whole-locator decode turns it into
  // whitespace, a separator, and sees two tokens of 64; this rule turns its bytes into ~ and sees one token of 128.
  // So this rule is not a subset of that one: here it answers yes where the other answers no
  for (const space of ["%C2%A0", "%E2%80%A8"]) assert.deepEqual([wholeString(`https://gateway.example/${REF}${space}${KEY}`), carriesKey(`https://gateway.example/${REF}${space}${KEY}`)], [false, true], space);
});
