// SPDX-License-Identifier: MIT
// Locator vectors for `files-external/1` (docs/LARGE-FILES.md "External locations", "Carriers" and "One spelling per
// location"): what the rule does with a locator, and what an SDK does with it. Each case carries the rule's refusal
// code, one of three classes (accepted: the rule admits it and an SDK may read it; refused: the rule refuses it;
// never-publish: the rule ADMITS it and an SDK refuses to write it) and, for an accepted locator, the one spelling an
// SDK writes for that location (`efs/locators/1`). It also carries the media type's canonical form for a list of
// spellings, and encoded `files-external/1` bodies with their release Type id and record ids.
//
// Computed here in JS (viem's ABI encoder, keccak256 and sha256; the locator law is `locatorRefusal` in
// tools/deploy-plan.mjs, written from the rule's NatSpec, and the media law is `mediaTypeRefusal` there), never by
// Solidity. Every class and canonical spelling is stated twice: by hand in the table below and by `locatorSpelling`,
// a reference implementation of the convention; the generator fails when the two disagree, when a canonical spelling
// is not admitted or is not its own canonical spelling. `tools/release.mjs` writes test/vectors/locators.json and
// `pnpm release:check` fails when the committed file is not what the current build produces;
// `test/profiles/FilesLocatorVectors.t.sol` asserts every code against the real `FilesExternalContentRule`, so the
// file cannot drift from the chain. The Type ids are the release's, so the file changes whenever a Files rule's code
// does.
import assert from "node:assert/strict";
import { getAddress, sha256, stringToHex } from "viem";
import { LOCATOR_MAX, SWARM_FILE, filesExternalBody, keys, locatorRefusal, mediaTypeCanonical, mediaTypeRefusal } from "./deploy-plan.mjs";

// ---- the convention, as code ----------------------------------------------------------------------------------------

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B32 = "abcdefghijklmnopqrstuvwxyz234567";
/** base58btc → bytes; null when a character is outside the alphabet. */
function base58Decode(s) {
  let n = 0n;
  for (const c of s) {
    const d = B58.indexOf(c);
    if (d < 0) return null;
    n = n * 58n + BigInt(d);
  }
  let hex = n === 0n ? "" : n.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  return Buffer.concat([Buffer.alloc(s.match(/^1*/)[0].length), Buffer.from(hex, "hex")]);
}
/** bytes → RFC 4648 base32, lowercase, no padding. */
function base32Encode(bytes) {
  let bits = "";
  for (const b of bytes) bits += b.toString(2).padStart(8, "0");
  let out = "";
  for (let i = 0; i < bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5).padEnd(5, "0"), 2)];
  return out;
}
/** RFC 4648 base32 (lowercase, no padding) → bytes; null when a character is outside the alphabet. */
function base32Decode(s) {
  let bits = "";
  for (const c of s) {
    const d = B32.indexOf(c);
    if (d < 0) return null;
    bits += d.toString(2).padStart(5, "0");
  }
  const out = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
}
/** A CID as CIDv1 in lowercase base32, or null when the text is neither a CIDv0 nor a lowercase base32 CIDv1. A CIDv0
 *  (`Qm…`: the base58btc of a sha2-256 multihash, 0x12 0x20 and 32 bytes) becomes version 1, codec dag-pb (0x70),
 *  the same multihash: the bytes 0x01 0x70 ‖ multihash, base32, after the multibase prefix `b`. */
export function cidV1(text) {
  if (/^Qm[1-9A-HJ-NP-Za-km-z]{44}$/.test(text)) {
    const multihash = base58Decode(text);
    if (!multihash || multihash.length !== 34 || multihash[0] !== 0x12 || multihash[1] !== 0x20) return null;
    return `b${base32Encode(Buffer.concat([Buffer.from([0x01, 0x70]), multihash]))}`;
  }
  if (!/^b[a-z2-7]+$/.test(text)) return null;
  const bytes = base32Decode(text.slice(1));
  // version 1, then a codec and a multihash (at least a code, a length and one byte); the text is its own encoding
  if (!bytes || bytes.length < 5 || bytes[0] !== 0x01 || `b${base32Encode(bytes)}` !== text) return null;
  return text;
}

const UNRESERVED = /^[A-Za-z0-9\-._~]$/;
/** A path in the one spelling: segment by segment, each `%XX` decoded to its byte, then every byte outside
 *  `A-Z a-z 0-9 - . _ ~` written `%XX` in uppercase hex and no byte inside that set encoded. `{ why }` when it has no
 *  one spelling: an escape that is not `%` and two hex digits, or a `.` or `..` segment. */
function onePath(path) {
  const out = [];
  for (const segment of path.split("/")) {
    const bytes = [];
    for (let i = 0; i < segment.length; i++) {
      if (segment[i] !== "%") { bytes.push(segment.charCodeAt(i)); continue; }
      const digits = segment.slice(i + 1, i + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(digits)) return { why: "a malformed percent-escape" };
      bytes.push(parseInt(digits, 16));
      i += 2;
    }
    const text = bytes.map((b) => String.fromCharCode(b)).join("");
    if (text === "." || text === "..") return { why: "a dot segment" };
    out.push(bytes.map((b) => (UNRESERVED.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, "0")}`)).join(""));
  }
  return { path: out.join("/") };
}

const accepted = (canonical) => ({ class: "accepted", canonical });
const never = (why) => ({ class: "never-publish", canonical: null, why });

/** `//<authority>[/<path>][?<query>]` of Arweave, IPFS or Swarm (the fragment already removed): the carrier's own
 *  scheme, no query, the authority in its one spelling, the path in its one spelling. */
function carrierSpelling(scheme, rest) {
  if (!rest.startsWith("//")) return never("no authority");
  let after = rest.slice(2);
  const query = after.indexOf("?");
  if (query >= 0) after = after.slice(0, query);
  const slash = after.indexOf("/");
  const authority = slash < 0 ? after : after.slice(0, slash);
  const path = slash < 0 ? "" : after.slice(slash + 1);
  if (authority === "") return never("no authority");
  if (/[@:]/.test(authority)) return never("userinfo or a port: the authority is the reference alone");
  let head;
  if (scheme === "bzz") {
    const reference = authority.replace(/^0x/i, "");
    if (/^[0-9A-Fa-f]{128}$/.test(reference)) return never("a 128-digit encrypted reference: it carries its decryption key");
    if (!/^[0-9A-Fa-f]{64}$/.test(reference)) return never("not a 64-digit reference: a name its owner moves, or another form");
    head = `bzz://${reference.toLowerCase()}/`;
  } else if (scheme === "ipfs") {
    const cid = cidV1(authority);
    if (!cid) return never("not a CID");
    head = `ipfs://${cid}`;
  } else {
    if (!/^[A-Za-z0-9_-]{43}$/.test(authority)) return never("not a 43-character id: a name its owner moves");
    head = `ar://${authority}`;
  }
  const p = onePath(path);
  if (p.why) return never(p.why);
  // Swarm always writes the slash (an empty path names the manifest's index document); IPFS and Arweave write
  // nothing after a bare reference
  return accepted(scheme === "bzz" ? `${head}${p.path}` : p.path === "" ? head : `${head}/${p.path}`);
}

/**
 * The reference implementation of `efs/locators/1` (docs/LARGE-FILES.md "One spelling per location"): the class of a
 * locator and, when accepted, the one spelling an SDK writes for that location. `hex` is the locator's bytes.
 *   refused        the rule refuses it (`locatorRefusal` is 5 or 6);
 *   never-publish  the rule admits it and an SDK refuses to write it (`why` says why); it has no canonical spelling;
 *   accepted       the rule admits it; `canonical` is the spelling an SDK writes, the locator itself when it already is.
 * An https URL whose path starts `/bzz/<reference>` or `/ipfs/<CID>` is read as a gateway URL of that carrier and
 * given the carrier's own spelling. A gateway URL of another shape cannot be told from an ordinary https URL by its
 * text; the SDK that knows it holds one writes the carrier's own scheme.
 */
export function locatorSpelling(hex) {
  if (locatorRefusal(hex) !== 0) return { class: "refused", canonical: null };
  const text = Buffer.from(hex.slice(2), "hex").toString("latin1");
  const colon = text.indexOf(":");
  const scheme = text.slice(0, colon).toLowerCase();
  let rest = text.slice(colon + 1);
  const fragment = rest.indexOf("#");
  if (fragment >= 0) rest = rest.slice(0, fragment);
  if (rest === "") return never("nothing but a fragment after the scheme");
  if (scheme === "bzz" || scheme === "ipfs" || scheme === "ar") return carrierSpelling(scheme, rest);
  if (scheme === "ipns") return never("a name its owner moves, not a location of fixed bytes");
  if (scheme === "web3" || scheme === "https") {
    const m = rest.match(/^\/\/([^/?]*)([\s\S]*)$/);
    if (!m || m[1] === "") return never("no authority");
    const [, authority, tail] = m;
    if (scheme === "web3") {
      const a = authority.match(/^(0x[0-9A-Fa-f]{40})(?::([1-9][0-9]*))?$/);
      if (!a) return never("the contract is not an address: a name its owner moves, or userinfo");
      if (!a[2]) return never("no chain id: the same address is another contract on another chain");
      return accepted(`web3://${a[1].toLowerCase()}:${a[2]}${tail}`);
    }
    if (authority.includes("@")) return never("userinfo: a credential in a public record");
    const gateway = tail.match(/^\/(bzz|ipfs)\/([\s\S]*)$/);
    if (gateway) return carrierSpelling(gateway[1], `//${gateway[2]}`);
    return accepted(`https://${authority.toLowerCase()}${tail}`);
  }
  // any other scheme: the scheme in lowercase and no fragment
  return accepted(`${scheme}:${rest}`);
}

// ---- the cases ------------------------------------------------------------------------------------------------------

const ROOT = "b09360f92e680471745d7e399f514c590b07609d741203f78ac021f03b4cdc9a";
const SWARM = `bzz://${ROOT}/`;
/** 128 digits: the reference, then 64 digits standing for a decryption key (made up for this file; it opens nothing). */
const ENCRYPTED = `${ROOT}${"0123456789abcdef".repeat(4)}`;
const CID = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const CID_V0 = "QmbWqxBEKC3P8tqsKc98xmWNzrzDtRLMiMPL8wBuTGsMnR";
const IPFS = `ipfs://${CID}`;
const ARWEAVE = "ar://bNbA3TEQVL60xlgCcqdz4ZPHFZ711cZ3hmkpGttDt_U";
const CONTRACT = "0x4e59b44847b379578588920ca78fbf26c0b4956c";
const WEB3 = `web3://${CONTRACT}:31337/docs/kite.txt`;
const SAME = Symbol("the locator is its own canonical spelling");
const A = "accepted", R = "refused", N = "never-publish";
const filled = (prefix, n) => `${prefix}${"a".repeat(n - prefix.length)}`;

/** [label, locator (a string, or hex when it has a byte outside 0x21..0x7e), class, canonical (SAME, a string, or
 *  null), note]. */
const CASES = [
  // Swarm: one location, many admitted spellings
  ["swarm: the canonical root", SWARM, A, SAME, "bzz://, the 64-digit manifest reference in lowercase hex, one slash: the manifest's index document"],
  ["swarm: the bare root", `bzz://${ROOT}`, A, SWARM, "admitted, and another record: an SDK writes the slash"],
  ["swarm: uppercase scheme", `BZZ://${ROOT}/`, A, SWARM, "the chain folds nothing: an SDK writes the scheme in lowercase"],
  ["swarm: uppercase hex", `bzz://${ROOT.toUpperCase()}/`, A, SWARM, "an SDK writes the reference in lowercase hex"],
  ["swarm: uppercase scheme and hex, no slash", `BZZ://${ROOT.toUpperCase()}`, A, SWARM, "the three differences at once"],
  ["swarm: a 0x-prefixed reference", `bzz://0x${ROOT}/`, A, SWARM, "decided from the convention's words (lowercase hex, no 0x): the digits name the same manifest, so a reader may strip the prefix and an SDK writes it without"],
  ["swarm: a path", `bzz://${ROOT}/assets/kite%20photo.png`, A, SAME, "a file inside a collection; the space is %20"],
  ["swarm: a path with a lowercase escape", `bzz://${ROOT}/caf%c3%a9/kite.txt`, A, `bzz://${ROOT}/caf%C3%A9/kite.txt`, "an escape is written in uppercase hex"],
  ["swarm: a path with an unescaped parenthesis", `bzz://${ROOT}/kite(1).png`, A, `bzz://${ROOT}/kite%281%29.png`, "only A-Z a-z 0-9 - . _ ~ stay bare; ( and ) are admitted by the rule and written %28 and %29"],
  ["swarm: a path with an escaped unreserved byte", `bzz://${ROOT}/kite%2Dphoto%7E1.png`, A, `bzz://${ROOT}/kite-photo~1.png`, "no byte inside A-Z a-z 0-9 - . _ ~ is written as an escape"],
  ["swarm: a query", `bzz://${ROOT}/?v=2`, A, SWARM, "no query on Arweave, IPFS or Swarm"],
  ["swarm: a fragment", `bzz://${ROOT}/#top`, A, SWARM, "no fragment on any carrier"],
  ["swarm: a path, a query and a fragment", `bzz://${ROOT}/assets/kite%20photo.png?v=2#top`, A, `bzz://${ROOT}/assets/kite%20photo.png`, "the path stays, the query and the fragment go"],
  // Swarm: admitted by the rule, never written
  ["swarm: a 128-digit encrypted reference", `bzz://${ENCRYPTED}`, N, null, "the last 64 digits are the decryption key: whoever reads the record can read the plaintext, for as long as the chain exists. Never put in a record, a log or a URL. Encrypt before uploading and publish the public reference of the ciphertext"],
  ["swarm: a 128-digit encrypted reference with a slash", `bzz://${ENCRYPTED}/`, N, null, "it carries its decryption key, with or without the slash"],
  ["swarm: a 128-digit encrypted reference with a path", `bzz://${ENCRYPTED}/assets/kite.png`, N, null, "it carries its decryption key: an encrypted manifest's reference too"],
  ["swarm: a 0x-prefixed 128-digit reference", `bzz://0x${ENCRYPTED}/`, N, null, "it carries its decryption key under any spelling"],
  ["swarm: an ENS name", "bzz://efs.eth/whitepaper.pdf", N, null, "a pointer its owner moves, not a location of fixed bytes"],
  ["swarm: userinfo and a port", `bzz://user@${ROOT}:1633/`, N, null, "the authority is the reference alone; the convention gives this no spelling"],
  ["swarm: no authority", "bzz:x", N, null, "the rule admits any scheme and one byte after the colon; this names no reference"],
  ["swarm: dot segments", `bzz://${ROOT}/assets/../kite.txt`, N, null, "one reader removes the dot segment and another asks the manifest for it as written: two files behind one locator"],
  ["swarm: an escaped dot segment", `bzz://${ROOT}/assets/%2E%2E/kite.txt`, N, null, "the same dot segment, escaped"],
  ["swarm: a malformed escape", `bzz://${ROOT}/100%zz.txt`, N, null, "% is not followed by two hex digits, so the path has no bytes to spell; a literal % is written %25"],
  ["swarm: a truncated escape", `bzz://${ROOT}/kite%2`, N, null, "the same: an escape cut short"],
  // IPFS
  ["ipfs: a CIDv1 in base32", IPFS, A, SAME, "ipfs://, the CID as CIDv1 in lowercase base32, nothing after a bare CID"],
  ["ipfs: a CIDv1 with a path", `${IPFS}/hello.txt`, A, SAME, "a slash and the path"],
  ["ipfs: a slash after a bare CID", `${IPFS}/`, A, IPFS, "nothing after a bare CID"],
  ["ipfs: a CIDv0", `ipfs://${CID_V0}`, A, IPFS, "a Qm… CIDv0 is converted to CIDv1 in base32, keeping its multihash: version 1, codec dag-pb (0x70), sha2-256"],
  ["ipfs: a CIDv0 with a path", `ipfs://${CID_V0}/hello.txt`, A, `${IPFS}/hello.txt`, "the CID is converted, the path stays"],
  ["ipfs: an ipns name", "ipns://docs.ipfs.tech/concepts/", N, null, "a name its owner moves, not a location of fixed bytes"],
  // Arweave
  ["arweave: a 43-character id", ARWEAVE, A, SAME, "ar:// and the id exactly as issued (base64url is case-sensitive)"],
  ["arweave: an ArNS name", "ar://ardrive", N, null, "a name its owner moves, not a location of fixed bytes"],
  // web3://
  ["web3: a lowercase address and a chain id", WEB3, A, SAME, "the contract's address in lowercase hex and the chain id always written"],
  ["web3: a checksummed address", `web3://${getAddress(CONTRACT)}:31337/docs/kite.txt`, A, WEB3, "an SDK writes the address in lowercase"],
  ["web3: no chain id", `web3://${CONTRACT}/docs/kite.txt`, N, null, "an SDK refuses to write it: without the chain id the same address is another contract on another chain"],
  ["web3: a name", "web3://efs.eth:1/docs/kite.txt", N, null, "never a name: its owner can point it at another contract"],
  // https
  ["https: an uppercase host", "https://Example.COM/Files/kite.txt", A, "https://example.com/Files/kite.txt", "the host in lowercase, the rest exactly as the host serves it"],
  ["https: a fragment", "https://example.com/files/kite.txt#top", A, "https://example.com/files/kite.txt", "no fragment on any carrier"],
  ["https: a gateway URL of a Swarm root", `https://gateway.example/bzz/${ROOT}/`, A, SWARM, "an SDK writes the carrier's own scheme, never an https URL of one gateway"],
  ["https: a gateway URL of an IPFS CID", `https://gateway.example/ipfs/${CID}/hello.txt`, A, `${IPFS}/hello.txt`, "an SDK writes the carrier's own scheme, never an https URL of one gateway"],
  ["https: a gateway URL of a 128-digit Swarm reference", `https://gateway.example/bzz/${ENCRYPTED}/`, N, null, "it carries its decryption key, behind a gateway as anywhere"],
  // the rule has no scheme list
  ["a scheme that does not exist yet", "kite+v2-beta.1://anywhere/kite.txt", A, SAME, "every scheme letter the grammar allows; the rule has no scheme allowlist, and the convention asks only a lowercase scheme and no fragment"],
  ["the shortest locator", "a:b", A, SAME, "a one-letter scheme and one byte after the colon"],
  [`${LOCATOR_MAX} bytes`, filled("https://example.com/", LOCATOR_MAX), A, SAME, "the longest locator the rule admits"],
  // refused by the rule
  ["refused: empty", "", R, null, "locatorLength is 0"],
  [`refused: ${LOCATOR_MAX + 1} bytes`, filled("https://example.com/", LOCATOR_MAX + 1), R, null, "one byte over the bound; the length is judged before the grammar"],
  ["refused: a space", `bzz://${ROOT}/kite photo.png`, R, null, "0x20 is outside 0x21..0x7e: write %20"],
  ["refused: a control byte", stringToHex(`bzz://${ROOT}/kite\n.png`), R, null, "a line feed: no control byte is ever admitted (the gateway puts the locator in a header)"],
  ["refused: DEL", stringToHex(`bzz://${ROOT}/kite\u007f.png`), R, null, "0x7f is not printable"],
  ["refused: a non-ASCII byte", stringToHex(`bzz://${ROOT}/caf\u00e9.txt`), R, null, "UTF-8 bytes are written as escapes: caf%C3%A9.txt"],
  ["refused: no colon", `bzz//${ROOT}`, R, null, "the first byte that is not a scheme byte must be a colon"],
  ["refused: a scheme that starts with a digit", "3d://model.glb", R, null, "a scheme starts with a letter"],
  ["refused: a byte the scheme grammar does not allow", "b_z://kite", R, null, "an underscore before the first colon"],
  ["refused: nothing after the colon", "bzz:", R, null, "at least one byte follows the colon"],
  ["refused: nothing before the colon", "://kite", R, null, "the scheme is empty"],
];

/** [label, media, note]: the canonical form is computed by `mediaTypeCanonical`, never typed. */
const MEDIA = [
  ["the canonical form", "text/html; charset=utf-8", "its own canonical form: one space after ';', none around '='"],
  ["no space after ';'", "text/html;charset=utf-8", "admitted, never written by an SDK: the chain does not normalize, so this and the canonical form are two records"],
  ["two spaces after ';'", "text/html;  charset=utf-8", "admitted (every byte after the first ';' in 0x20..0x7e), never written by an SDK"],
  ["an uppercase parameter name", "text/html; Charset=utf-8", "the parameter's name is lowercased, its value kept"],
  ["spaces around '='", "text/html; charset = utf-8", "no space around '='"],
  ["an uppercase parameter value", "text/html; charset=UTF-8", "its own canonical form: a value is kept as given, so this and charset=utf-8 are two records"],
  ["an empty parameter", "text/plain;", "an empty parameter is dropped"],
  ["an empty parameter after another", "text/html; charset=utf-8;", "an empty parameter is dropped"],
  ["a quoted value", 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"', "its own canonical form: a quoted value keeps its case, its spaces and its quotes"],
  ["a ';' inside a quoted value", 'text/plain; title="a;b"; Format=flowed', "a ';' inside quotes does not end the parameter"],
  ["a parameter that is not name=value", "text/plain; flowed", "its own canonical form: kept as given"],
  ["two parameters, neither spaced", "multipart/mixed;boundary=AaB03x;Charset=UTF-8", "each parameter is written '; name=value'"],
  ["no parameters", "image/png", "its own canonical form"],
  ["empty", "", "unknown media type: the empty string is admitted and is its own canonical form"],
  ["uppercase type and subtype", "Text/HTML", "REFUSED by the chain, which never lowercases: an SDK lowercases the type and subtype before it builds the plan"],
  ["uppercase type with a parameter", "Text/HTML;Charset=utf-8", "refused as given; its canonical form is admitted"],
];

const hexOf = (m) => (m.startsWith("0x") ? m : stringToHex(m));
/** The `E_FILES_REFUSED` code `files-external/1` gives a media tail (0: admitted), as tools/media-vectors.mjs has it. */
const externalMediaCode = (hex) => ((hex.length - 2) / 2 > 255 ? 8 : mediaTypeRefusal(hex) ? 9 : 0);

/** The document, for the release's Type ids (`plan.profile`) and the seed's Swarm file (`plan.seed`). */
export function locatorVectors(plan) {
  const id = (type) => plan.profile.find((p) => p.type === type).typeId;
  const T = { external: id("files-external/1"), bytes: id("files-bytes/1") };
  const sentinel = keys.record(T.bytes, sha256("0x"));

  const locators = CASES.map(([label, given, cls, expected, note]) => {
    // the empty locator is "" (hex 0x); a case with a byte outside 0x21..0x7e is given as hex
    const hex = given === "" ? "0x" : hexOf(given);
    const printable = given !== "" && !given.startsWith("0x");
    const ruleCode = locatorRefusal(hex);
    const canonical = expected === SAME ? given : expected;
    const computed = locatorSpelling(hex);
    assert.equal(computed.class, cls, `${label}: the table says ${cls}, locatorSpelling says ${computed.class}`);
    assert.equal(computed.canonical, canonical, `${label}: the table's canonical spelling differs from locatorSpelling's`);
    assert.equal(ruleCode === 0, cls !== R, `${label}: class ${cls} with rule code ${ruleCode}`);
    assert.equal(canonical !== null, cls === A, `${label}: only an accepted locator has a canonical spelling`);
    if (canonical !== null) {
      assert.equal(locatorRefusal(stringToHex(canonical)), 0, `${label}: the canonical spelling is not admitted`);
      assert.deepEqual(locatorSpelling(stringToHex(canonical)), accepted(canonical), `${label}: the canonical spelling is not its own canonical spelling`);
    }
    assert.ok(note, `${label}: a note`);
    const row = { label };
    if (printable) row.locator = given;
    return { ...row, locatorHex: hex, length: (hex.length - 2) / 2, ruleCode, class: cls, canonical, note };
  });
  assert.equal(new Set(locators.map((l) => l.locatorHex)).size, locators.length, "two cases with the same locator");

  const media = MEDIA.map(([label, m, note]) => {
    const hex = stringToHex(m);
    const canonical = mediaTypeCanonical(m);
    assert.equal(mediaTypeRefusal(stringToHex(canonical)), 0, `${label}: the canonical form is not admitted`);
    assert.equal(mediaTypeCanonical(canonical), canonical, `${label}: the canonical form is not its own canonical form`);
    return { label, media: m, mediaHex: hex, ruleCode: externalMediaCode(hex), grammarCode: mediaTypeRefusal(hex), canonical, note };
  });

  const remote = { length: 1234, sha256: sha256(stringToHex("remote bytes")), media: "" };
  const encoding = [
    ["the canonical Swarm root", { ...remote, locator: SWARM }],
    ["the canonical IPFS CID", { ...remote, locator: IPFS }],
    ["the canonical Arweave id", { ...remote, locator: ARWEAVE }],
    ["the fixture seed's docs/kite.txt (a Swarm root and a media type)", { length: SWARM_FILE.length, sha256: SWARM_FILE.sha256, locator: SWARM_FILE.locator, media: SWARM_FILE.media }],
  ].map(([label, x]) => {
    const inputs = { sentinel, length: x.length, sha256: x.sha256, locator: x.locator, locatorHex: stringToHex(x.locator), media: x.media, mediaHex: stringToHex(x.media) };
    assert.deepEqual(locatorSpelling(inputs.locatorHex), accepted(x.locator), `${label}: not the canonical spelling`);
    assert.equal(mediaTypeCanonical(x.media), x.media, `${label}: not the canonical media type`);
    const body = filesExternalBody(inputs);
    return { label, type: "files-external/1", inputs, body, bodyLength: (body.length - 2) / 2, typeId: T.external, recordId: keys.record(T.external, body) };
  });
  const seeded = plan.seed.files.find((f) => f.name === SWARM_FILE.name);
  assert.equal(encoding.at(-1).recordId, seeded.externalRecordId, "the seed's Swarm location is not the encoded one");

  return {
    schema: "efs/vectors/locators/1",
    generator: "tools/locator-vectors.mjs via tools/release.mjs (viem encodeAbiParameters + keccak256 + sha256; the locator law from tools/deploy-plan.mjs locatorRefusal, the media law from mediaTypeRefusal, the media canonical form from mediaTypeCanonical, the locator convention from locatorSpelling here)",
    spec: "docs/LARGE-FILES.md \"External locations\", \"Carriers\", \"One spelling per location\"; FilesExternalContentRule",
    rule: {
      law: "a locator is a URI of 1..2,048 bytes, every byte printable ASCII (0x21..0x7e), beginning with an RFC 3986 scheme (ALPHA *(ALPHA / DIGIT / \"+\" / \"-\" / \".\")) and a colon, with at least one byte after the colon. There is no scheme allowlist. The chain compares bytes and folds nothing: two spellings of one location are two records with two ids",
      maxLength: LOCATOR_MAX,
      ruleCodes: { 0: "admitted", 5: "the locator's length is outside 1..2,048 (or the body is shorter than 224 + locatorLength)", 6: "the grammar: a byte outside 0x21..0x7e, no scheme before the first colon, or nothing after that colon" },
      order: "the length is judged first (5), then the grammar (6)",
    },
    convention: {
      id: "efs/locators/1",
      status: "a convention, never enforced: what an SDK writes, not what the rule checks. A reader accepts every admitted spelling",
      why: "a location record is its length, its sha256, its locator and its media type, compared byte for byte; one spelling per location gives the same location of the same bytes the same record id, stored once",
      rules: {
        everyCarrier: "the scheme in lowercase and no fragment",
        "arweave, ipfs and swarm": "the carrier's own scheme, never an https URL of one gateway; no query; a path is its UTF-8 bytes, segment by segment, with every byte outside A-Z a-z 0-9 - . _ ~ written %XX in uppercase hex and no byte inside that set encoded",
        swarm: "bzz://, the 64-digit manifest reference in lowercase hex (no 0x, not the bah5… CID form), one /, then the path. The path is empty when the manifest's index document is meant, never that document's own name. Never a 128-digit reference, an ACT reference, a feed, an ENS name or a /bytes reference",
        ipfs: "ipfs://, the CID as CIDv1 in lowercase base32 (b…: bafy…, bafk…; a Qm… CIDv0 or another base is converted, keeping its multihash), nothing after a bare CID, else / and the path; never ipns://",
        arweave: "ar:// and the 43-character id exactly as issued (base64url is case-sensitive); never an ArNS name",
        web3: "the contract's address in lowercase hex (never a name) and the chain id always written: web3://0x<40 hex>:<chainId>/<path>",
        https: "the host in lowercase, the rest exactly as the host serves it",
      },
      limit: "an SDK handed bzz://<ref>/kite.txt cannot know that kite.txt is the manifest's index document without reading the manifest, so only the SDK that uploaded the file can promise the empty-path form. Nor can the text tell a Swarm feed or an access-controlled (ACT) reference from a public root: the SDK that made the reference knows",
      classes: {
        accepted: "the rule admits it (ruleCode 0) and an SDK may read it. canonical is the spelling an SDK writes for that location: equal to the locator when it already is that spelling",
        refused: "the rule refuses it (ruleCode 5 or 6); canonical is null",
        "never-publish": "the rule ADMITS it (ruleCode 0), and an SDK refuses to write it: it has no canonical spelling (canonical is null) and the note says why. A client never shows a 128-digit Swarm reference",
      },
      reference: "tools/locator-vectors.mjs locatorSpelling computes the class and the canonical spelling of every case here, and the generator fails when it disagrees with the table. It reads an https URL whose path starts /bzz/<reference> or /ipfs/<CID> as a gateway URL of that carrier; a gateway URL of another shape (a subdomain gateway, an Arweave gateway) cannot be told from an ordinary https URL by its text",
    },
    mediaConvention: {
      status: "a convention, never enforced: the chain never normalizes a media type, so every admitted spelling other than the canonical one is admitted and never written by an SDK, and two spellings are two records",
      rule: "the type and subtype in lowercase; each parameter written \"; name=value\" (one space after the \";\", none around the \"=\"), the parameter's NAME in lowercase and its VALUE as given (a quoted string keeps its case and its quotes); an empty parameter is dropped; a parameter that is not name=value is kept as given",
      ruleCode: "the E_FILES_REFUSED code files-external/1 gives the spelling as its media tail: 0 admitted, 8 longer than 255 bytes, 9 not a media type",
      grammarCode: "FilesProfile.mediaTypeRefusal for the same bytes (0 admitted, 1..6 as test/vectors/media.json grammar.grammarCodes)",
      canonical: "tools/deploy-plan.mjs mediaTypeCanonical of the spelling, computed, never typed; always admitted. An SDK canonicalizes, then refuses what the grammar refuses",
    },
    declarationKey: plan.owner,
    typeIds: { "files-bytes/1": T.bytes, "files-external/1": T.external },
    locators,
    media,
    encoding,
  };
}

// `node tools/locator-vectors.mjs` writes test/vectors/locators.json alone from the current build (`pnpm release`
// writes it too, and `pnpm release:check` compares it).
if (import.meta.url === `file://${process.argv[1]}`) {
  const { writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { buildPlan, root, toJSON } = await import("./deploy-plan.mjs");
  const out = join(root, "test/vectors/locators.json");
  const doc = locatorVectors(await buildPlan());
  writeFileSync(out, toJSON(doc));
  const count = (c) => doc.locators.filter((l) => l.class === c).length;
  console.log(`locator vectors: wrote ${out} (${doc.locators.length} locators: ${count("accepted")} accepted, ${count("never-publish")} never-publish, ${count("refused")} refused; ${doc.media.length} media spellings, ${doc.encoding.length} encodings)`);
}
