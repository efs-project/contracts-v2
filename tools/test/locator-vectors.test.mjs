// SPDX-License-Identifier: MIT
// The locator law's JS twin, the media type's canonical form and the committed locator vectors
// (test/vectors/locators.json). The Solidity side (test/profiles/FilesLocatorVectors.t.sol) holds every code to the
// real rule; this side holds the twin to an independent statement of the law, the canonical forms to values typed
// here, the key-shape rule (`carriesKey`) to every vector and to cases typed here, the bound to one place, and the
// committed file to the committed plan and seed. Nothing here needs a build.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { stringToHex } from "viem";
import { LOCATOR_MAX, SEED_VERSION, SWARM_FILE, carriesKey, filesExternalBody, locatorRefusal, mediaTypeCanonical, mediaTypeRefusal, root } from "../deploy-plan.mjs";
import { NEVER_PUBLISH_REASONS, cidV1, locatorSpelling, locatorVectors } from "../locator-vectors.mjs";

const json = (rel) => JSON.parse(readFileSync(join(root, rel), "utf8"));
const vectors = json("test/vectors/locators.json");
const ROOT = "b09360f92e680471745d7e399f514c590b07609d741203f78ac021f03b4cdc9a";

/** The law stated another way: the length, then one pattern over the bytes read as Latin-1. */
function lawByPattern(bytes) {
  if (bytes.length === 0 || bytes.length > 2048) return 5;
  return /^[A-Za-z][A-Za-z0-9+.-]*:[\x21-\x7e]+$/.test(bytes.toString("latin1")) && bytes.every((c) => c >= 0x21 && c <= 0x7e) ? 0 : 6;
}

test("locatorRefusal is the rule's law: listed cases, the bound, and a differential against the pattern", () => {
  const code = (s) => locatorRefusal(stringToHex(s));
  for (const [s, want] of [["a:b", 0], [`bzz://${ROOT}/`, 0], ["a+b-c.1:x", 0], ["A:B", 0], ["a::", 0], ["a:b c", 6], ["a:", 6], [":a", 6], ["1a:b", 6], ["a_b:c", 6], ["ab", 6], ["a", 6], ["a/b:c", 6]]) assert.equal(code(s), want, JSON.stringify(s));
  assert.equal(locatorRefusal("0x"), 5, "empty");
  assert.equal(LOCATOR_MAX, 2048);
  assert.equal(code(`a:${"x".repeat(LOCATOR_MAX - 2)}`), 0, "the bound itself");
  assert.equal(code(`a:${"x".repeat(LOCATOR_MAX - 1)}`), 5, "one byte over");
  // a long scheme, and the colon as the last byte of a 32-byte word and of the locator
  assert.equal(code(`${"a".repeat(31)}:x`), 0);
  assert.equal(code(`${"a".repeat(31)}:`), 6);
  assert.equal(code("a".repeat(64)), 6, "no colon at all");
  // 20,000 strings from a small alphabet (so schemes, colons and bad bytes all occur), a fixed sequence
  const alphabet = [0x61, 0x5a, 0x33, 0x2b, 0x2d, 0x2e, 0x3a, 0x3a, 0x2f, 0x5f, 0x20, 0x7e, 0x7f, 0x21, 0x0a, 0x80];
  let state = 0x2545f491;
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
  for (let i = 0; i < 20_000; i++) {
    const bytes = Buffer.from(Array.from({ length: next() % 9 }, () => alphabet[next() % alphabet.length]));
    assert.equal(locatorRefusal(`0x${bytes.toString("hex")}`), lawByPattern(bytes), `0x${bytes.toString("hex")}`);
  }
});

test("filesExternalBody refuses a locator the law refuses", () => {
  const inputs = { sentinel: `0x${"11".repeat(32)}`, length: 1, sha256: `0x${"22".repeat(32)}` };
  assert.ok(filesExternalBody({ ...inputs, locator: `bzz://${ROOT}/` }).startsWith("0x"));
  for (const locator of ["", "no colon", "bzz:", `bzz://${ROOT}/kite photo.png`, `a:${"x".repeat(LOCATOR_MAX - 1)}`]) {
    assert.throws(() => filesExternalBody({ ...inputs, locator }), /the locator law refuses/, JSON.stringify(locator.slice(0, 40)));
  }
});

test("mediaTypeCanonical: the SDK's one spelling, case by case", () => {
  for (const [given, want] of [
    ["text/html; charset=utf-8", "text/html; charset=utf-8"],
    ["text/html;charset=utf-8", "text/html; charset=utf-8"],
    ["text/html;  charset=utf-8", "text/html; charset=utf-8"],
    ["text/html; Charset=utf-8", "text/html; charset=utf-8"],
    ["text/html; charset = utf-8", "text/html; charset=utf-8"],
    ["text/html; charset=UTF-8", "text/html; charset=UTF-8"],
    ["text/plain;", "text/plain"],
    ["text/html; charset=utf-8;", "text/html; charset=utf-8"],
    ['video/mp4; codecs="avc1.42E01E, mp4a.40.2"', 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"'],
    ['text/plain; title="a;b"; Format=flowed', 'text/plain; title="a;b"; format=flowed'],
    ["text/plain; flowed", "text/plain; flowed"],
    ["multipart/mixed;boundary=AaB03x;Charset=UTF-8", "multipart/mixed; boundary=AaB03x; charset=UTF-8"],
    ["image/png", "image/png"],
    ["", ""],
    ["Text/HTML", "text/html"],
    ["Text/HTML;Charset=utf-8", "text/html; charset=utf-8"],
  ]) {
    assert.equal(mediaTypeCanonical(given), want, JSON.stringify(given));
    assert.equal(mediaTypeCanonical(want), want, `${JSON.stringify(want)} is its own canonical form`);
    assert.equal(mediaTypeRefusal(stringToHex(want)), 0, `${JSON.stringify(want)} is admitted`);
  }
  // every one of these is in the vectors, with the form computed there
  for (const m of vectors.media) assert.equal(m.canonical, mediaTypeCanonical(m.media), m.label);
  assert.equal(mediaTypeRefusal(stringToHex("Text/HTML")), 2, "the chain refuses an uppercase type");
});

test("a CIDv0 becomes its CIDv1 in base32 (dag-pb, sha2-256, the same multihash)", () => {
  // the pair every IPFS CID converter shows, and the bytes spelled out
  assert.equal(cidV1("QmbWqxBEKC3P8tqsKc98xmWNzrzDtRLMiMPL8wBuTGsMnR"), "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi");
  assert.equal(cidV1("bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi"), "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi");
  // sha2-256 of the empty string as a dag-pb CID: 0x01 0x70 0x12 0x20 ‖ e3b0…b855
  assert.equal(cidV1("QmdfTbBqBPQ7VNxZEYEj14VmRuZBkqFbiwReogJgS1zR1n"), "bafybeihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku");
  for (const bad of ["", "Qm", "example.com", "QmbWqxBEKC3P8tqsKc98xmWNzrzDtRLMiMPL8wBuTGsMn0", "BAFYBEIGDYRZT5SFP7UDM7HU76UH7Y26NF3EFUYLQABF3OCLGTQY55FBZDI", "bafy1"]) assert.equal(cidV1(bad), null, bad);
});

test("carriesKey: the key-shape rule on every vector, and on cases typed here", () => {
  const REF = ROOT;
  const KEY = "0123456789abcdef".repeat(4);
  const ref128 = REF + KEY;
  const escaped = [...ref128].map((c) => `%${c.charCodeAt(0).toString(16)}`).join("");
  // every vector with a printable locator: the rule's answer is the reason, and nothing else is
  let keyed = 0;
  for (const l of vectors.locators) {
    if (l.locator === undefined) continue;
    assert.equal(carriesKey(l.locator), l.reason === "key-shaped", l.label);
    if (l.reason === "key-shaped") keyed++;
  }
  assert.ok(keyed >= 20, `${keyed} key-shaped vectors`);
  // the cases of the rule, typed: never published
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
    `  bzz://${ref128}/  `, `https://gateway.example/#${ref128}`, `kite:${ref128}`,
    `https://gateway.example/${REF}%2D${KEY}`,
  ]) assert.equal(carriesKey(locator), true, locator);
  // and the boundaries: not key-shaped
  for (const locator of [
    `bzz://${REF}/${KEY}`, `bzz://${REF}/`, `https://gateway.example/files/${ref128.slice(0, 127)}`,
    `data:text/plain,${ref128}`, `DATA:text/plain,${ref128}`, `  data:,${ref128}`,
    `bzz://${REF}/${"%E4%B8%AD".repeat(60)}`, `bzz://${REF}/${"%e4%b8%ad".repeat(60)}`,
    `bzz://${REF}/a%zz/${"%E4%B8%AD".repeat(60)}`,
    `https://gateway.example/${REF}.${KEY}`, `https://gateway.example/${REF}+${KEY}`, `https://gateway.example/${REF}%2F${KEY}`,
    `https://gateway.example/?a=${REF}&b=${KEY}`, `https://example.com/${"x".repeat(2000)}`, "",
  ]) assert.equal(carriesKey(locator), false, locator);
  // the decoding, step by step: an ASCII escape becomes its byte, a byte of 0x80 or above becomes ~ (neither a digit
  // nor a separator), a malformed escape stays, and the decoded text is not decoded again
  const digits = (n) => "a".repeat(n);
  assert.equal(carriesKey(`x:${digits(127)}%61`), true, "%61 is a");
  assert.equal(carriesKey(`x:${digits(126)}%2561`), true, "decoded once: %2561 becomes %61, whose 6 and 1 count (decoded twice it would be one a, 127 in all)");
  assert.equal(carriesKey(`x:${digits(125)}%2561`), false, "and 125 with those two is 127");
  assert.equal(carriesKey(`x:${digits(126)}%zz`), false, "a malformed escape adds no digit: %, z, z");
  assert.equal(carriesKey(`x:${digits(127)}%zz1`), true, "and hides none: the 1 after it counts");
  assert.equal(carriesKey(`x:${digits(64)}%E4${digits(64)}`), true, "a high byte becomes ~, which does not split the token");
  assert.equal(carriesKey(`x:${digits(64)}%2F${digits(64)}`), false, "an escaped / is a separator once decoded");
  assert.equal(carriesKey(`x:${digits(64)}%20${digits(64)}`), false, "an escaped space too");
  assert.equal(carriesKey(`x:${digits(127)}%C3`), false, "the escape of a high byte adds no digit");
  // every reason token is in the vectors, and only those
  assert.deepEqual([...new Set(vectors.locators.map((l) => l.reason).filter(Boolean))].sort(), Object.keys(NEVER_PUBLISH_REASONS).sort());
  assert.deepEqual(vectors.convention.neverPublish.reasons, NEVER_PUBLISH_REASONS);
  assert.equal(vectors.convention.neverPublish.keyShaped.reason, "key-shaped");
});

test("the committed vectors: three classes, the bound in one place, and what the committed plan and seed give", () => {
  assert.equal(vectors.schema, "efs/vectors/locators/1");
  assert.deepEqual(Object.keys(vectors.convention.classes), ["accepted", "refused", "never-publish"]);
  for (const l of vectors.locators) {
    assert.ok(["accepted", "refused", "never-publish"].includes(l.class), l.label);
    assert.equal(l.ruleCode, locatorRefusal(l.locatorHex), l.label);
    assert.equal(l.class === "refused", l.ruleCode !== 0, l.label);
    assert.equal(l.canonical === null, l.class !== "accepted", l.label);
    assert.equal(l.reason === null, l.class !== "never-publish", l.label);
    assert.deepEqual({ class: l.class, reason: l.reason, canonical: l.canonical }, locatorSpelling(l.locatorHex), l.label);
    if (l.locator !== undefined) assert.equal(stringToHex(l.locator), l.locatorHex, l.label);
  }
  // every key-shaped case is admitted on chain and never written
  const keyed = vectors.locators.filter((l) => l.reason === "key-shaped");
  assert.equal(keyed.length, 23);
  // the one case here on which a whole-locator decode (raw text scanned when it throws) would answer otherwise
  const wholeString = (locator) => {
    let decoded = locator;
    try { decoded = decodeURIComponent(locator); } catch { /* the raw text */ }
    return !/^data:/i.test(locator) && decoded.split(/[/?#&=.@:;,+\s]+/).some((token) => (token.match(/[0-9a-f]/gi) ?? []).length >= 128);
  };
  const differing = vectors.locators.filter((l) => l.locator !== undefined && wholeString(l.locator) !== carriesKey(l.locator));
  assert.deepEqual(differing.map((l) => [l.label, l.reason]), [["not key-shaped: a long non-ASCII path beside a malformed escape", "malformed-escape"]]);
  for (const l of keyed) assert.deepEqual([l.class, l.ruleCode, l.canonical], ["never-publish", 0, null], l.label);
  // the bound: tools/deploy-plan.mjs, the vectors and the manifest say the same number
  assert.equal(vectors.rule.maxLength, LOCATOR_MAX);
  assert.deepEqual(json("release/release.json").constants.files.locator, { maxLength: LOCATOR_MAX, spec: 'docs/LARGE-FILES.md "Carriers"', vectors: "test/vectors/locators.json", convention: "efs/locators/1" });
  // the file is the generator's output for the committed plan (release:check compares it with the build's)
  assert.deepEqual(locatorVectors(json("deploy/plan.json")), vectors);
});

test("the seed has a Swarm file, directly after the web3:// one, and the sample deployment carries it", () => {
  const plan = json("deploy/plan.json");
  assert.equal(plan.seed.version, SEED_VERSION);
  assert.deepEqual(plan.seed.files.map((f) => f.name), ["readme.txt", "big.bin", "remote.txt", "kite.txt"]);
  const seedSteps = plan.steps.filter((s) => s.id.startsWith("G22.")).map((s) => s.id);
  assert.deepEqual(seedSteps.slice(-2), ["G22.remote", "G22.swarm"]);
  assert.equal(plan.steps.at(-1).id, "G22.swarm", "the last step of the plan");
  const [remote, kite] = plan.seed.files.slice(2);
  assert.deepEqual([kite.locator, kite.media, kite.length, kite.sha256, kite.text, kite.form], [SWARM_FILE.locator, SWARM_FILE.media, 73, SWARM_FILE.sha256, SWARM_FILE.text, 1]);
  assert.equal(Buffer.from(kite.text, "utf8").length, 73, "73 bytes, no trailing newline");
  assert.equal(kite.sentinelRecordId, remote.sentinelRecordId, "the one empty-bytes sentinel");
  assert.notEqual(kite.externalRecordId, remote.externalRecordId);
  assert.deepEqual(locatorSpelling(stringToHex(kite.locator)), { class: "accepted", reason: null, canonical: kite.locator }, "the seed writes the canonical spelling");
  assert.equal(carriesKey(kite.locator), false);
  assert.equal(carriesKey(remote.locator), false);
  // G22.swarm publishes the location and the file; the sentinel is referenced, not published again
  const swarm = plan.steps.at(-1);
  assert.deepEqual(swarm.actions.map((a) => a.kind), [1, 5, 1, 1, 3, 3]);
  assert.equal(swarm.actions[0].typeId, plan.profile.find((p) => p.type === "files-external/1").typeId);
  // the vectors' last encoding is that record, and so are the sample documents
  assert.equal(vectors.encoding.at(-1).recordId, kite.externalRecordId);
  const expected = json("release/expected.json");
  assert.equal(expected.seedVersion, SEED_VERSION);
  assert.deepEqual(expected.files[3], kite);
  assert.equal(expected.records.filter((r) => r.id === kite.sentinelRecordId).length, 1, "the sentinel is listed once");
  assert.ok(expected.records.some((r) => r.id === kite.externalRecordId));
  const deployment = json("release/efs-deployment.json");
  assert.deepEqual(deployment.capabilities.seedFiles, ["readme.txt", "big.bin", "remote.txt", "kite.txt"]);
  assert.equal(deployment.seed.files[3].externalRecordId, kite.externalRecordId);
});
