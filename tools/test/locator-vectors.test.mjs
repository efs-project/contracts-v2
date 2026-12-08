// SPDX-License-Identifier: MIT
// The locator law's JS twin, the media type's canonical form and the committed locator vectors
// (test/vectors/locators.json). The Solidity side (test/profiles/FilesLocatorVectors.t.sol) holds every code to the
// real rule; this side holds the twin to an independent statement of the law, the canonical forms to values typed
// here, the bound to one place, and the committed file to the committed plan and seed. The key-shape rule has a
// test of its own (locator-key-shape.test.mjs). Nothing here needs a build.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { stringToHex } from "viem";
import { LOCATOR_MAX, README_FILE, SEED_FOLDER, SEED_VERSION, SWARM_FILE, filesExternalBody, keys, locatorRefusal, mediaTypeCanonical, mediaTypeRefusal, remoteLocator, root } from "../deploy-plan.mjs";
import { carriesKey } from "../locator-key-shape.mjs";
import { NEVER_PUBLISH_REASONS, cidV1, locatorSpelling, locatorVectors, sdkSupported } from "../locator-vectors.mjs";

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
  // the v2 SDK's own cases (sdk-v2 main 69fd1f6, packages/sdk/test/media.test.ts), then this file's
  for (const [given, want] of [
    ["text/html;charset=utf-8", "text/html; charset=utf-8"],
    ["text/html; charset=utf-8", "text/html; charset=utf-8"],
    ["text/html;   CHARSET=utf-8  ", "text/html; charset=utf-8"],
    ["text/plain;", "text/plain"],
    ["text/plain;;a=b;", "text/plain; a=b"],
    ['video/mp4;Codecs="avc1.42E01E, mp4a.40.2"', 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"'],
    ['text/plain; a="x;y"; B=c', 'text/plain; a="x;y"; b=c'],
    ['text/plain; a="x\\"y";b=c', 'text/plain; a="x\\"y"; b=c'],
    ["text/plain; Weird", "text/plain; Weird"],
    ['text/plain; a="unterminated', 'text/plain; a="unterminated'],
    ["text/plain; a = b", "text/plain; a = b"],
    ["a/b" + ";x=y".repeat(63), "a/b" + ";x=y".repeat(63)],
    ["text/html;  charset=utf-8", "text/html; charset=utf-8"],
    ["text/html; Charset=utf-8", "text/html; charset=utf-8"],
    ["text/html;charset=utf-8; a = b", "text/html;charset=utf-8; a = b"],
    ["text/html; charset=UTF-8", "text/html; charset=UTF-8"],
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
  // an SDK refuses what the grammar refuses even with its type lowercased: no canonical form
  for (const refused of ["text /html", "text", "text/html; charset=utf-8\n", "/html"]) assert.equal(mediaTypeCanonical(refused), null, JSON.stringify(refused));
  // every one of these is in the vectors, with the form computed there
  for (const m of vectors.media) assert.equal(m.canonical, mediaTypeCanonical(m.media), m.label);
  assert.equal(mediaTypeRefusal(stringToHex("Text/HTML")), 2, "the chain refuses an uppercase type");
});

test("a CID in any multibase the SDK reads becomes its CIDv1 in base32, the same bytes", () => {
  const V1 = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
  const HEX = "01701220c3c4733ec8affd06cf9e9ff50ffc6bcd2ec85a6170004bb709669c31de94391a";
  // a CIDv0: the pair every IPFS CID converter shows (dag-pb, sha2-256, the same multihash)
  assert.equal(cidV1("QmbWqxBEKC3P8tqsKc98xmWNzrzDtRLMiMPL8wBuTGsMnR"), V1);
  assert.equal(cidV1(V1), V1);
  // sha2-256 of the empty string as a dag-pb CID: 0x01 0x70 0x12 0x20 ‖ e3b0…b855
  assert.equal(cidV1("QmdfTbBqBPQ7VNxZEYEj14VmRuZBkqFbiwReogJgS1zR1n"), "bafybeihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku");
  // the other multibases: base16 in both cases, uppercase base32, and base58btc and base36 as the vectors spell them
  assert.equal(cidV1(`f${HEX}`), V1);
  assert.equal(cidV1(`F${HEX.toUpperCase()}`), V1);
  assert.equal(cidV1(V1.toUpperCase()), V1);
  const spelled = (label) => vectors.locators.find((l) => l.label === label).locator.slice("ipfs://".length);
  for (const [label, prefix] of [["ipfs: a CIDv1 in base58btc", "z"], ["ipfs: a CIDv1 in base36", "k"], ["ipfs: a CIDv1 in uppercase base36", "K"]]) {
    assert.equal(spelled(label)[0], prefix, label);
    assert.equal(cidV1(spelled(label)), V1, label);
  }
  // a base58btc CIDv1 that this file did not build: it converts to a b… CID
  assert.match(cidV1("zdj7WhuEjrB52m1BisYCtmjH1hSKa7yZ3jEZ9JcXaFRD51wVz"), /^bafy[a-z2-7]+$/);
  // an IPNS key (codec libp2p-key, 0x72) is a well-formed CID, so cidV1 converts it; that it is no LOCATION is
  // locatorSpelling's rule, in every multibase
  const IPNS = ["k51qzi5uqu5dg6lcd99r9gmb963kgugjinxxggwy7o93oagk3f2eg3qcjh7127", "bafzaajaiaejcaaabaibqibiga4eascqlbqgq4dyqcejbgfavcylrqgi2dmob2hq7", "f0172002408011220000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"];
  for (const key of IPNS) {
    assert.equal(cidV1(key), IPNS[1], key);
    assert.deepEqual(locatorSpelling(stringToHex(`ipfs://${key}`)), { class: "never-publish", reason: "mutable-name", canonical: null }, key);
    assert.deepEqual(locatorSpelling(stringToHex(`ipfs://${key}/a?b`)), { class: "never-publish", reason: "mutable-name", canonical: null }, "the key is refused before the path is looked at");
  }
  // a content codec is unaffected: raw (0x55) with an identity multihash
  assert.deepEqual(locatorSpelling(stringToHex("ipfs://f01550000")), { class: "accepted", reason: null, canonical: "ipfs://bafkqaaa" });
  // not a CID: nothing, a short one, a name, a digit outside the alphabet, digits in the wrong case for the prefix,
  // bytes that are not a whole CIDv1 (version 0, a truncated multihash, a byte too many)
  for (const bad of ["", "Qm", "b", "example.com", "QmbWqxBEKC3P8tqsKc98xmWNzrzDtRLMiMPL8wBuTGsMn0", `b${V1.slice(1).toUpperCase()}`, `B${V1.slice(1)}`, "bafy1", `f${HEX.toUpperCase()}`, `F${HEX}`, "f00", "f0170", `f${HEX.slice(0, -2)}`, `f${HEX}00`, `f02${HEX.slice(2)}`]) assert.equal(cidV1(bad), null, bad);
});

test("an http(s) host is written as the URL parser serializes it; the rest is kept as given", () => {
  const written = (locator) => locatorSpelling(stringToHex(locator));
  const one = { class: "accepted", reason: null, canonical: "https://example.com/A?x=Y" };
  for (const given of ["https://example.com/A?x=Y", "https://@example.com/A?x=Y", "https://:@example.com/A?x=Y", "https://example.com:443/A?x=Y", "https://ex%41mple.com/A?x=Y", "HTTPS://@Example.COM:443/A?x=Y", "https://example.com:0443/A?x=Y"]) assert.deepEqual(written(given), one, given);
  for (const [given, want] of [
    ["http://example.com:80/a", "http://example.com/a"], ["https://example.com:8443/a", "https://example.com:8443/a"],
    // 443 is not http's default, 80 is not https's: kept
    ["http://example.com:443/a", "http://example.com:443/a"], ["https://example.com:80/a", "https://example.com:80/a"],
    // an empty port is dropped; a host keeps its trailing dot; an IPv6 host and a non-ASCII name take their one form
    ["https://example.com:/", "https://example.com/"], ["https://example.com./a", "https://example.com./a"],
    ["https://[2001:DB8::1]:8443/a", "https://[2001:db8::1]:8443/a"], ["https://[0:0:0:0:0:0:0:1]:443/a", "https://[::1]/a"],
    ["https://b%C3%BCcher.example/a", "https://xn--bcher-kva.example/a"], ["https://127.1/a", "https://127.0.0.1/a"],
    // everything after the authority is kept exactly: the path's dot segments, its escapes, the query
    ["https://Example.com/./a/../B%2f?Q=%zz", "https://example.com/./a/../B%2f?Q=%zz"],
  ]) assert.deepEqual(written(given), { class: "accepted", reason: null, canonical: want }, given);
  // credentials are refused, an empty userinfo is not one; a host the parser rejects is no URL
  for (const given of ["https://user@example.com/", "https://:pass@example.com/", "https://@@example.com/", "http://kite:secret@example.com/"]) assert.equal(written(given).reason, "credential", given);
  for (const given of ["https://ex%2Fample.com/a", "https://example.com:65536/a", "https://1.2.3.4.5/a"]) assert.equal(written(given).reason, "bad-url", given);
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
    assert.equal(typeof l.keyShaped, "boolean", l.label);
    assert.equal(l.sdkSupported, sdkSupported(l.locatorHex), l.label);
    if (l.locator !== undefined) assert.equal(stringToHex(l.locator), l.locatorHex, l.label);
    // the one spelling is itself publishable: admitted, its own spelling, and not key-shaped
    if (l.canonical !== null) assert.deepEqual(locatorSpelling(stringToHex(l.canonical)), { class: "accepted", reason: null, canonical: l.canonical }, l.label);
  }
  // every reason token has a case and no other token appears; five are the SDK's LocatorRule names, three this file's
  const reasons = new Set(vectors.locators.map((l) => l.reason).filter(Boolean));
  assert.deepEqual([...reasons].sort(), Object.keys(NEVER_PUBLISH_REASONS).sort());
  assert.deepEqual(Object.keys(vectors.convention.neverPublish.reasons), Object.keys(NEVER_PUBLISH_REASONS));
  assert.deepEqual(Object.entries(NEVER_PUBLISH_REASONS).filter(([, r]) => r.sdk).map(([token]) => token), ["encrypted-reference", "mutable-name", "bad-id", "bad-path", "not-publishable"]);
  assert.deepEqual(Object.entries(NEVER_PUBLISH_REASONS).filter(([, r]) => !r.sdk).map(([token]) => token), ["credential", "bad-web3", "bad-url"]);
  for (const [token, r] of Object.entries(vectors.convention.neverPublish.reasons)) assert.equal(r.means, NEVER_PUBLISH_REASONS[token].means, token);
  // sdkSupported is false exactly on the admitted cases of a scheme the SDK has no reader for
  const noReader = vectors.locators.filter((l) => !l.sdkSupported);
  assert.deepEqual([...new Set(noReader.map((l) => Buffer.from(l.locatorHex.slice(2), "hex").toString("latin1").split(":")[0].toLowerCase()))].sort(), ["a", "bzz-raw", "coap+tcp", "ftp", "kite", "kite+v2-beta.1", "magnet", "swarm"]);
  for (const l of noReader) assert.equal(l.ruleCode, 0, l.label);
  // the totals the file states are its own counts
  const count = (pick) => vectors.locators.filter(pick).length;
  assert.deepEqual(vectors.totals, {
    locators: vectors.locators.length,
    accepted: count((l) => l.class === "accepted"), neverPublish: count((l) => l.class === "never-publish"), refused: count((l) => l.class === "refused"),
    keyShaped: count((l) => l.keyShaped), keyShapedAdmitted: count((l) => l.keyShaped && l.ruleCode === 0), sdkUnsupported: noReader.length,
    byReason: Object.fromEntries(Object.keys(NEVER_PUBLISH_REASONS).map((token) => [token, count((l) => l.reason === token)])),
  });
  // the bound: tools/deploy-plan.mjs, the vectors and the manifest say the same number
  assert.equal(vectors.rule.maxLength, LOCATOR_MAX);
  assert.deepEqual(json("release/release.json").constants.files.locator, { maxLength: LOCATOR_MAX, spec: 'docs/LARGE-FILES.md "Carriers"', vectors: "test/vectors/locators.json", convention: "efs/locators/1" });
  // the file is the generator's output for the committed plan (release:check compares it with the build's)
  assert.deepEqual(locatorVectors(json("deploy/plan.json")), vectors);
});

test("the seed has a Swarm file, directly after the web3:// one, and the sample deployment carries it", () => {
  const plan = json("deploy/plan.json");
  assert.equal(plan.seed.version, SEED_VERSION);
  assert.deepEqual(plan.seed.files.map((f) => f.name), [README_FILE.name, "big.bin", "remote.txt", "kite.txt"]);
  assert.deepEqual([plan.seed.folder.name, README_FILE.name, plan.seed.files[0].length], [SEED_FOLDER, "README.md", Buffer.byteLength(README_FILE.text)], "the sample folder and its inline file");
  assert.ok(!/0x[0-9a-fA-F]{8}/.test(README_FILE.text) && /^[\x0a\x20-\x7e]+$/.test(README_FILE.text), "plain ASCII words, and no object id: the library is seeded later");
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
  // remote.txt names the deployment's own gateway on the plan's own chain, by a revision link, in the canonical
  // spelling (the address in lowercase); the revision is published in remote.txt's step, before the location
  assert.match(remote.locator, /^web3:\/\/0x[0-9a-f]{40}:[1-9][0-9]*\/~efs\/v\/0x[0-9a-f]{64}$/);
  const revision = remote.locator.slice(-66);
  assert.equal(remote.locator, remoteLocator({ gateway: plan.gateway.address, chainId: plan.chainId, revision }));
  assert.equal(remote.locator, `${plan.gateway.urlBase.toLowerCase()}~efs/v/${revision}`, "under the gateway's own URL base");
  assert.deepEqual(locatorSpelling(stringToHex(remote.locator)), { class: "accepted", reason: null, canonical: remote.locator }, "the seed writes the canonical spelling");
  assert.equal(remoteLocator({ gateway: plan.gateway.address, chainId: 14853, revision }).split("/")[2], `${plan.gateway.address.toLowerCase()}:14853`, "the chain id is the deployment's, never a constant");
  assert.throws(() => remoteLocator({ gateway: plan.gateway.address, chainId: 0, revision }));
  const remoteStep = plan.steps.find((s) => s.id === "G22.remote");
  const linked = remoteStep.bodies.findIndex((b, i) => Number(remoteStep.actions[i].kind) === 1 && keys.record(remoteStep.actions[i].typeId, b) === revision);
  const location = remoteStep.bodies.findIndex((b) => b.includes(stringToHex(remote.locator).slice(2)));
  assert.ok(linked > 0 && location > linked, "the revision the locator names is published in this step, before the location record");
  assert.equal(remoteStep.actions[linked].typeId, remoteStep.actions.at(-4).typeId, "it is a files-root/1 record, as the HEAD revision is");
  assert.equal(remoteStep.bodies[linked].slice(2, 66), remote.subjectId.slice(2), "of remote.txt's own subject");
  assert.equal(BigInt(`0x${remoteStep.bodies[linked].slice(66, 130)}`), 0n, "form 0: the bytes inline");
  assert.equal(Buffer.from(remoteStep.bodies[linked].slice(130), "hex").toString("utf8"), remote.text, "holding the text the location record claims");
  assert.notEqual(revision, remote.headRecordId, "and it is not the HEAD: the HEAD is the location");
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
  assert.deepEqual(deployment.capabilities.seedFiles, [README_FILE.name, "big.bin", "remote.txt", "kite.txt"]);
  assert.equal(deployment.seed.files[3].externalRecordId, kite.externalRecordId);
});
