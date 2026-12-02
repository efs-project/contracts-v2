// SPDX-License-Identifier: MIT
// The key-shape rule's twin (tools/locator-key-shape.mjs `carriesKey`), alone in this file so that the rule and its
// test change together: when the SDK's rule changes, edit the function, edit the verdicts typed HERE, regenerate the
// vectors and read the diff of their `keyShaped` fields. The verdicts below are for the rule at sdk-v2 main 69fd1f6
// (PR efs-project/sdk-v2#40, head 7f38b65; the v1 SDK's `containsSwarmKey`, efs-project/sdk#12), and the shape cases
// mirror the SDK's test "the shared key vectors".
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
const rawBytes = ref128.match(/../g).map((byte) => `%${byte}`).join("");
const doubleEscaped = [...ref128].map((c) => `%25${c.charCodeAt(0).toString(16)}`).join("");
const fullWidth = [...ref128].map((c) => String.fromCodePoint(c.charCodeAt(0) + 0xfee0)).join("");
/** A vector's locator as the string the rule reads: its bytes as UTF-8 text. */
const text = (l) => new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(l.locatorHex.slice(2), "hex"));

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
  "shape: the two halves split by a line feed": true,
  "shape: the two halves split by a tab": true,
  "shape: the two halves split by a carriage return and a line feed": true,
  "shape: the two halves split by a carriage return": true,
  "shape: the 64 bytes, each as an escape": true,
  "shape: an escaped e-acute between the two halves": true,
  "shape: every digit escaped twice": true,
  "shape: a full-width host label": true,
  "shape: an escaped byte-order mark between the two halves": true,
  "shape: an escaped next-line control between the two halves": true,
  "shape: an escaped zero-width space between the two halves": true,
  "shape: two tokens of 64 digits": false,
  "shape: two tokens of 64 digits behind a gateway": false,
  "shape: an escaped no-break space between the two halves": false,
  "shape: an escaped line separator between the two halves": false,
  "shape: 127 hex digits in one token": false,
  "shape: data:": false,
  "shape: a long non-ASCII path": false,
  "shape: a long non-ASCII path beside a malformed escape": false,
  "shape: a long non-ASCII https path beside a malformed escape": false,
};

test("carriesKey: every vector's keyShaped is the twin's verdict, and the shape cases are the ones typed here", () => {
  for (const l of vectors.locators) {
    assert.equal(l.keyShaped, carriesKey(text(l)), l.label);
    if (l.locator !== undefined) assert.equal(carriesKey(l.locator), l.keyShaped, l.label);
    // an admitted key-shaped locator is never published, for that reason; a refused one stays refused
    assert.equal(l.reason === "encrypted-reference", l.keyShaped && l.ruleCode === 0, l.label);
    if (l.keyShaped) assert.ok(l.class === "never-publish" || l.class === "refused", l.label);
    // nothing outside the shape cases is key-shaped: no canonical spelling, no ordinary locator
    if (!l.label.startsWith("shape: ")) assert.equal(l.keyShaped, false, l.label);
  }
  const shape = vectors.locators.filter((l) => l.label.startsWith("shape: "));
  assert.deepEqual(Object.fromEntries(shape.map((l) => [l.label, l.keyShaped])), SHAPE_VERDICTS);
  // what the class is, where the shape rule says no (the rest of the convention decides)
  assert.deepEqual(Object.fromEntries(shape.filter((l) => !l.keyShaped).map((l) => [l.label, [l.class, l.reason]])), {
    "shape: two tokens of 64 digits": ["accepted", null],
    "shape: two tokens of 64 digits behind a gateway": ["accepted", null],
    "shape: an escaped no-break space between the two halves": ["accepted", null],
    "shape: an escaped line separator between the two halves": ["accepted", null],
    "shape: 127 hex digits in one token": ["accepted", null],
    "shape: data:": ["accepted", null],
    "shape: a long non-ASCII path": ["accepted", null],
    "shape: a long non-ASCII path beside a malformed escape": ["never-publish", "bad-path"],
    "shape: a long non-ASCII https path beside a malformed escape": ["accepted", null],
  });
  // the six the chain refuses whatever their shape: a control byte or a non-ASCII byte (the locator law, code 6)
  assert.deepEqual(shape.filter((l) => l.keyShaped && l.ruleCode !== 0).map((l) => [l.label, l.ruleCode]), [
    ["shape: 128 digits and a line break", 6], ["shape: the two halves split by a line feed", 6], ["shape: the two halves split by a tab", 6],
    ["shape: the two halves split by a carriage return and a line feed", 6], ["shape: the two halves split by a carriage return", 6], ["shape: a full-width host label", 6],
  ]);
  // the write rule beside the shape rule: an embedded tab or line break is refused by the chain and is not key-shaped
  const embedded = vectors.locators.filter((l) => l.label.startsWith("refused: an embedded "));
  assert.deepEqual(embedded.map((l) => [text(l), l.ruleCode, l.class, l.keyShaped]), ["\t", "\n", "\r"].map((brk) => [`https://files.example/a${brk}b.bin`, 6, "refused", false]));
  // and where it says yes: never published when the chain admits it, refused when the chain refuses it
  for (const l of shape.filter((x) => x.keyShaped)) assert.deepEqual([l.class, l.reason, l.canonical], l.ruleCode === 0 ? ["never-publish", "encrypted-reference", null] : ["refused", null, null], l.label);
  assert.equal(vectors.convention.neverPublish.keyShaped.reason, "encrypted-reference");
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
    // a tab, a line feed, a carriage return are deleted before the scan, as a URL parser deletes them
    ...["\n", "\t", "\r\n", "\r"].map((brk) => `https://gateway.example/bzz/${REF}${brk}${KEY}/`),
    // the 64 bytes as escapes (not UTF-8 text: counted as their hex digits), an escaped letter that is no separator,
    // every digit escaped twice, and full-width digits in a host (seen in the parsed URL)
    `https://gateway.example/bzz/${rawBytes}/`, `https://gateway.example/bzz/${REF}%C3%A9${KEY}/`,
    `https://gateway.example/bzz/${doubleEscaped}/`, `https://${fullWidth}.gateway.example/`,
  ]) assert.equal(carriesKey(locator), true, locator);
  for (const locator of [
    `bzz://${REF}/${KEY}`, `bzz://${REF}/`, `https://gateway.example/files/${ref128.slice(0, 127)}`,
    `data:text/plain,${ref128}`, `DATA:text/plain,${ref128}`, `  data:,${ref128}`,
    `bzz://${REF}/${cjk}`, `bzz://${REF}/${cjk.toLowerCase()}`, `bzz://${REF}/a%zz/${cjk}`,
    `https://gateway.example/${REF}.${KEY}`, `https://gateway.example/${REF}+${KEY}`, `https://gateway.example/${REF}%2F${KEY}`,
    `https://gateway.example/?a=${REF}&b=${KEY}`, `https://example.com/${"x".repeat(2000)}`, "",
    `https://gateway.example/a%zz/${cjk}`, `https://gateway.example/bzz/${REF}/${KEY}`,
    // an escaped no-break space (and a line separator) decodes to whitespace: a separator, two tokens of 64
    `https://gateway.example/bzz/${REF}%C2%A0${KEY}/`, `https://gateway.example/bzz/${REF}%E2%80%A8${KEY}/`,
    // full-width digits in a PATH are not mapped by a URL parser: only a host is
    `https://gateway.example/bzz/${fullWidth}/`,
    ...["\t", "\n", "\r"].map((brk) => `https://files.example/a${brk}b.bin`),
  ]) assert.equal(carriesKey(locator), false, locator);
});

test("carriesKey: the decoding, step by step", () => {
  // every run of %XX is decoded as UTF-8: text becomes text, bytes that are not text count as the hex digits they
  // were written with, a malformed escape is no escape, and the decoded text is not decoded again
  const digits = (n) => "a".repeat(n);
  assert.equal(carriesKey(`x:${digits(127)}`), false);
  assert.equal(carriesKey(`x:${digits(128)}`), true);
  assert.equal(carriesKey(`x:${digits(127)}%61`), true, "%61 is a");
  assert.equal(carriesKey(`x:${digits(126)}%2561`), true, "decoded once: %2561 becomes %61, whose 6 and 1 count (decoded twice it would be one a, 127 in all)");
  assert.equal(carriesKey(`x:${digits(125)}%2561`), false, "and 125 with those two is 127");
  assert.equal(carriesKey(`x:${digits(126)}%zz`), false, "a malformed escape adds no digit: %, z, z");
  assert.equal(carriesKey(`x:${digits(127)}%zz1`), true, "and the 1 after it counts");
  assert.equal(carriesKey(`x:${digits(64)}%2F${digits(64)}`), false, "an escaped / is a separator once decoded");
  assert.equal(carriesKey(`x:${digits(64)}%20${digits(64)}`), false, "an escaped space too");
  assert.equal(carriesKey(`x:${digits(64)}%C2%A0${digits(64)}`), false, "and an escaped no-break space: U+00A0 is whitespace");
  // a separator is the listed punctuation or a character of JavaScript's \s class, and nothing else
  for (const sep of ["/", "?", "#", "&", "=", ".", "@", ":", ";", ",", "+", " ", "%0B", "%0C", "%E1%9A%80", "%E2%80%80", "%E2%80%8A", "%E2%80%A8", "%E2%80%A9", "%E2%80%AF", "%E2%81%9F", "%E3%80%80"]) assert.equal(carriesKey(`x:${digits(64)}${sep}${digits(64)}`), false, `${sep} separates`);
  for (const joiner of ["-", "_", "~", "!", "$", "(", "*", "%C2%85", "%E2%80%8B", "%E2%80%8C", "%E2%81%A0", "%C3%A9", "%E4%B8%AD"]) assert.equal(carriesKey(`x:${digits(64)}${joiner}${digits(64)}`), true, `${joiner} does not separate`);
  // a byte-order mark at the START of an escape run is dropped by the decode, so it joins; after another escape in
  // the same run it decodes to U+FEFF, which is in \s and separates
  assert.equal(carriesKey(`x:${digits(64)}%EF%BB%BF${digits(64)}`), true, "a leading BOM is dropped");
  assert.equal(carriesKey(`x:${digits(63)}%61%EF%BB%BF${digits(64)}`), false, "a BOM inside a run is U+FEFF, a separator");
  assert.equal(carriesKey(`x:${digits(64)}%C3%A9${digits(64)}`), true, "an escaped e-acute is a letter: one token");
  assert.equal(carriesKey(`x:${digits(126)}%C3`), true, "%C3 alone is not text: it counts as its two digits, c and 3");
  assert.equal(carriesKey(`x:${digits(125)}%C3`), false, "125 and those two is 127");
  assert.equal(carriesKey(`x:${digits(126)}%E4%B8%AD`), false, "a whole character is text and adds no digit");
  assert.equal(carriesKey(`x:${digits(64)}\t${digits(64)}`), true, "a tab is deleted, not a separator");
  assert.equal(carriesKey(`x:${digits(64)} ${digits(64)}`), false, "a space inside is a separator");
});
