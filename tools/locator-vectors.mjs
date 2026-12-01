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
// Solidity. Every row's class, reason and canonical spelling are COMPUTED by `locatorSpelling`, a reference
// implementation of the convention, and its `keyShaped` field by `carriesKey` (tools/locator-key-shape.mjs, the twin
// of the SDK's key-shape rule, which `locatorSpelling` asks first of an admitted locator). The table below states
// what each case of the REST of the convention is expected to be, and the generator fails when the computation
// disagrees with it, when a canonical spelling is not admitted or is not its own canonical spelling. For the cases
// that exist to pin the key-shape rule the table states nothing: no verdict of that rule is typed here, so when the
// twin changes the vectors follow by regeneration and the change shows as a diff of the file. `tools/release.mjs` writes test/vectors/locators.json and
// `pnpm release:check` fails when the committed file is not what the current build produces;
// `test/profiles/FilesLocatorVectors.t.sol` asserts every code against the real `FilesExternalContentRule`, so the
// file cannot drift from the chain. The Type ids are the release's, so the file changes whenever a Files rule's code
// does.
import assert from "node:assert/strict";
import { getAddress, sha256, stringToHex } from "viem";
import { LOCATOR_MAX, SWARM_FILE, filesExternalBody, keys, locatorRefusal, mediaTypeCanonical, mediaTypeRefusal } from "./deploy-plan.mjs";
import { carriesKey } from "./locator-key-shape.mjs";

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
 *  `A-Z a-z 0-9 - . _ ~` written `%XX` in uppercase hex and no byte inside that set encoded. `{ why }` (a never-publish
 *  reason) when it has no one spelling: an escape that is not `%` and two hex digits, or a `.` or `..` segment. */
function onePath(path) {
  const out = [];
  for (const segment of path.split("/")) {
    const bytes = [];
    for (let i = 0; i < segment.length; i++) {
      if (segment[i] !== "%") { bytes.push(segment.charCodeAt(i)); continue; }
      const digits = segment.slice(i + 1, i + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(digits)) return { why: "malformed-escape" };
      bytes.push(parseInt(digits, 16));
      i += 2;
    }
    const text = bytes.map((b) => String.fromCharCode(b)).join("");
    if (text === "." || text === "..") return { why: "dot-segment" };
    out.push(bytes.map((b) => (UNRESERVED.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, "0")}`)).join(""));
  }
  return { path: out.join("/") };
}

/** The fixed tokens of `reason`: which rule put a locator in the never-publish class. */
export const NEVER_PUBLISH_REASONS = {
  "key-shaped": "it may carry the decryption key of an encrypted Swarm reference: one token of it holds 128 or more hex-digit characters, under a scheme other than data: (the rule is convention.neverPublish.keyShaped)",
  pointer: "it names something its owner moves, not fixed bytes: an ENS name, an ipns:// name, an ArNS name, a web3:// name",
  "not-a-reference": "the carrier's authority is not its reference: none at all, userinfo or a port beside it, or text that is neither a reference nor a name",
  "dot-segment": "a path segment is . or .. (plain or escaped): one reader removes it and another asks for it as written",
  "malformed-escape": "a % in the path is not followed by two hex digits, so the path has no bytes to spell",
  "missing-chain-id": "a web3:// URL without its chain id: the same address is another contract on another chain",
  credential: "userinfo in an https URL: a credential in a public record",
  "fragment-only": "nothing is left of it without its fragment",
};
const accepted = (canonical) => ({ class: "accepted", reason: null, canonical });
const never = (reason) => (assert.ok(reason in NEVER_PUBLISH_REASONS, reason), { class: "never-publish", reason, canonical: null });

/** `//<authority>[/<path>][?<query>]` of Arweave, IPFS or Swarm (the fragment already removed): the carrier's own
 *  scheme, no query, the authority in its one spelling, the path in its one spelling. */
function carrierSpelling(scheme, rest) {
  if (!rest.startsWith("//")) return never("not-a-reference");
  let after = rest.slice(2);
  const query = after.indexOf("?");
  if (query >= 0) after = after.slice(0, query);
  const slash = after.indexOf("/");
  const authority = slash < 0 ? after : after.slice(0, slash);
  const path = slash < 0 ? "" : after.slice(slash + 1);
  if (authority === "") return never("not-a-reference");
  // userinfo or a port: the authority is the reference alone
  if (/[@:]/.test(authority)) return never("not-a-reference");
  let head;
  if (scheme === "bzz") {
    // a 128-digit reference never reaches here: the key-shape rule has already answered it
    const reference = authority.replace(/^0x/i, "");
    // not 64 digits: a dotted name is an ENS name (a pointer), anything else is no reference
    if (!/^[0-9A-Fa-f]{64}$/.test(reference)) return never(authority.includes(".") ? "pointer" : "not-a-reference");
    head = `bzz://${reference.toLowerCase()}/`;
  } else if (scheme === "ipfs") {
    const cid = cidV1(authority);
    if (!cid) return never("not-a-reference");
    head = `ipfs://${cid}`;
  } else {
    // anything but a 43-character id is a name (ArNS)
    if (!/^[A-Za-z0-9_-]{43}$/.test(authority)) return never("pointer");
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
 *   never-publish  the rule admits it and an SDK refuses to write it; `reason` is the fixed token of the rule that
 *                  says so (NEVER_PUBLISH_REASONS); it has no canonical spelling;
 *   accepted       the rule admits it; `canonical` is the spelling an SDK writes, the locator itself when it already is.
 * The key-shape rule is asked first, of the whole locator (`carriesKey`, tools/locator-key-shape.mjs); the other
 * reasons follow from the carrier's own spelling rules.
 * An https URL whose path starts `/bzz/<reference>` or `/ipfs/<CID>` is read as a gateway URL of that carrier and
 * given the carrier's own spelling. A gateway URL of another shape cannot be told from an ordinary https URL by its
 * text; the SDK that knows it holds one writes the carrier's own scheme.
 */
export function locatorSpelling(hex) {
  if (locatorRefusal(hex) !== 0) return { class: "refused", reason: null, canonical: null };
  const text = Buffer.from(hex.slice(2), "hex").toString("latin1");
  if (carriesKey(text)) return never("key-shaped");
  const colon = text.indexOf(":");
  const scheme = text.slice(0, colon).toLowerCase();
  let rest = text.slice(colon + 1);
  const fragment = rest.indexOf("#");
  if (fragment >= 0) rest = rest.slice(0, fragment);
  if (rest === "") return never("fragment-only");
  if (scheme === "bzz" || scheme === "ipfs" || scheme === "ar") return carrierSpelling(scheme, rest);
  if (scheme === "ipns") return never("pointer");
  if (scheme === "web3" || scheme === "https") {
    const m = rest.match(/^\/\/([^/?]*)([\s\S]*)$/);
    if (!m || m[1] === "") return never("not-a-reference");
    const [, authority, tail] = m;
    if (scheme === "web3") {
      const a = authority.match(/^(0x[0-9A-Fa-f]{40})(?::([1-9][0-9]*))?$/);
      // not an address: userinfo is no reference, anything else is a name
      if (!a) return never(authority.includes("@") ? "not-a-reference" : "pointer");
      if (!a[2]) return never("missing-chain-id");
      return accepted(`web3://${a[1].toLowerCase()}:${a[2]}${tail}`);
    }
    if (authority.includes("@")) return never("credential");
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
/** The key-shape cases are built from one 64-digit reference and one 64-digit string standing for a decryption key
 *  (made up for this file; it opens nothing). REF128 is the shape of an encrypted reference: the address, then the key. */
const REF = ROOT;
const KEY = "0123456789abcdef".repeat(4);
const REF128 = `${REF}${KEY}`;
/** Every other character in uppercase. */
const MIXED = [...REF128].map((c, i) => (i % 2 ? c.toUpperCase() : c)).join("");
/** Every character written as its percent-escape, so only the decoded text shows the digits. */
const ESCAPED = [...REF128].map((c) => `%${c.charCodeAt(0).toString(16)}`).join("");
/** The 128 digits with a `g` between every 16 of them: one token, no run longer than 16. */
const SPACED = REF128.match(/.{16}/g).join("g");
/** The 64 BYTES the 128 digits spell, each written as an escape (`%b0%93…`): bytes, not text. */
const RAW_BYTES = REF128.match(/../g).map((byte) => `%${byte}`).join("");
/** Every character escaped twice: `%25` and the character's two-digit code, so one decoding leaves `%XX` text. */
const DOUBLE_ESCAPED = [...REF128].map((c) => `%25${c.charCodeAt(0).toString(16)}`).join("");
/** The 128 digits in full-width forms (U+FF10…, U+FF41…), which IDNA maps to ASCII in a host. */
const FULL_WIDTH = [...REF128].map((c) => String.fromCodePoint(c.charCodeAt(0) + 0xfee0)).join("");
/** 60 times the character U+4E2D, percent-encoded: 360 escape digits. */
const CJK = "%E4%B8%AD".repeat(60);
const CID = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const CID_V0 = "QmbWqxBEKC3P8tqsKc98xmWNzrzDtRLMiMPL8wBuTGsMnR";
const IPFS = `ipfs://${CID}`;
const ARWEAVE = "ar://bNbA3TEQVL60xlgCcqdz4ZPHFZ711cZ3hmkpGttDt_U";
const CONTRACT = "0x4e59b44847b379578588920ca78fbf26c0b4956c";
const WEB3 = `web3://${CONTRACT}:31337/docs/kite.txt`;
const SAME = Symbol("the locator is its own canonical spelling");
const A = "accepted", R = "refused", N = "never-publish";
/** In place of an expected class: the case exists to pin the key-shape rule, and its row is whatever is computed. */
const SHAPE = Symbol("computed: no expectation is typed for a key-shape case");
/** `prefix` filled to `n` bytes with `x`, which is not a hex digit (a long run of `a` would be key-shaped). */
const filled = (prefix, n) => `${prefix}${"x".repeat(n - prefix.length)}`;
const KEYED = "128 hex digits in one token";

/** [label, locator (a string, or hex when it has a byte outside 0x21..0x7e), expected class, expected reason (a
 *  never-publish token, else null), expected canonical (SAME, a string, or null), note]. The row written to the file
 *  is computed by `locatorSpelling` and `carriesKey`; these expectations are what it is checked against. A `shape:`
 *  case has SHAPE for its class and no expectation at all: its note says what the locator is, never what the
 *  key-shape rule answers. */
const CASES = [
  // Swarm: one location, many admitted spellings
  ["swarm: the canonical root", SWARM, A, null, SAME, "bzz://, the 64-digit manifest reference in lowercase hex, one slash: the manifest's index document"],
  ["swarm: the bare root", `bzz://${ROOT}`, A, null, SWARM, "admitted, and another record: an SDK writes the slash"],
  ["swarm: uppercase scheme", `BZZ://${ROOT}/`, A, null, SWARM, "the chain folds nothing: an SDK writes the scheme in lowercase"],
  ["swarm: uppercase hex", `bzz://${ROOT.toUpperCase()}/`, A, null, SWARM, "an SDK writes the reference in lowercase hex"],
  ["swarm: uppercase scheme and hex, no slash", `BZZ://${ROOT.toUpperCase()}`, A, null, SWARM, "the three differences at once"],
  ["swarm: a 0x-prefixed reference", `bzz://0x${ROOT}/`, A, null, SWARM, "decided from the convention's words (lowercase hex, no 0x): the digits name the same manifest, so a reader may strip the prefix and an SDK writes it without"],
  ["swarm: a path", `bzz://${ROOT}/assets/kite%20photo.png`, A, null, SAME, "a file inside a collection; the space is %20"],
  ["swarm: a path with a lowercase escape", `bzz://${ROOT}/caf%c3%a9/kite.txt`, A, null, `bzz://${ROOT}/caf%C3%A9/kite.txt`, "an escape is written in uppercase hex"],
  ["swarm: a path with an unescaped parenthesis", `bzz://${ROOT}/kite(1).png`, A, null, `bzz://${ROOT}/kite%281%29.png`, "only A-Z a-z 0-9 - . _ ~ stay bare; ( and ) are admitted by the rule and written %28 and %29"],
  ["swarm: a path with an escaped unreserved byte", `bzz://${ROOT}/kite%2Dphoto%7E1.png`, A, null, `bzz://${ROOT}/kite-photo~1.png`, "no byte inside A-Z a-z 0-9 - . _ ~ is written as an escape"],
  ["swarm: a query", `bzz://${ROOT}/?v=2`, A, null, SWARM, "no query on Arweave, IPFS or Swarm"],
  ["swarm: a fragment", `bzz://${ROOT}/#top`, A, null, SWARM, "no fragment on any carrier"],
  ["swarm: a path, a query and a fragment", `bzz://${ROOT}/assets/kite%20photo.png?v=2#top`, A, null, `bzz://${ROOT}/assets/kite%20photo.png`, "the path stays, the query and the fragment go"],
  // the key-shape cases (convention.neverPublish.keyShaped): what the rule answers is the row's keyShaped, computed
  ["shape: a 128-digit encrypted reference with a slash", `bzz://${REF128}/`, SHAPE, null, null, "the reference of an encrypted upload: the last 64 digits are the decryption key. Whoever reads a record that holds it can read the plaintext, for as long as the chain exists. Encrypt before uploading and publish the public reference of the ciphertext"],
  ["shape: a 128-digit encrypted reference", `bzz://${REF128}`, SHAPE, null, null, `${KEYED}, without the slash`],
  ["shape: a 128-digit encrypted reference with a path", `bzz://${REF128}/path/file`, SHAPE, null, null, `${KEYED}, then a path: an encrypted manifest's reference`],
  ["shape: uppercase hex, with a slash", `bzz://${REF128.toUpperCase()}/`, SHAPE, null, null, `${KEYED}, in uppercase`],
  ["shape: uppercase hex", `bzz://${REF128.toUpperCase()}`, SHAPE, null, null, `${KEYED}, in uppercase`],
  ["shape: uppercase hex, with a path", `bzz://${REF128.toUpperCase()}/path/file`, SHAPE, null, null, `${KEYED}, in uppercase`],
  ["shape: mixed case, with a slash", `bzz://${MIXED}/`, SHAPE, null, null, `${KEYED}, every other one in uppercase`],
  ["shape: mixed case", `bzz://${MIXED}`, SHAPE, null, null, `${KEYED}, every other one in uppercase`],
  ["shape: mixed case, with a path", `bzz://${MIXED}/path/file`, SHAPE, null, null, `${KEYED}, every other one in uppercase`],
  ["shape: a 0x-prefixed 128-digit reference", `bzz://0x${REF128}/`, SHAPE, null, null, "0x and the 128 digits in one token: 129 hex-digit characters with the 0"],
  ["shape: an https gateway URL", `https://gateway.example/bzz/${REF128}/`, SHAPE, null, null, `${KEYED}, as a path segment of a gateway URL`],
  ["shape: a subdomain gateway", `https://${REF128}.bzz.example/`, SHAPE, null, null, `${KEYED}, as a host label (not a valid DNS name: a label is at most 63 bytes)`],
  ["shape: a query value", `https://gateway.example/read?ref=${REF128}`, SHAPE, null, null, `${KEYED}: ? and = are separators, so the value is a token of its own`],
  ["shape: every digit percent-escaped", `https://gateway.example/bzz/${ESCAPED}/`, SHAPE, null, null, "the 128 digits, each written as its percent-escape: only the decoded text shows them"],
  ["shape: a malformed escape beside a fully escaped key", `https://gateway.example/a%zz/bzz/${ESCAPED}/`, SHAPE, null, null, "the same escaped digits after a segment with a malformed escape: %zz is no escape, and it changes nothing about the run of escapes beside it"],
  ["shape: two halves in one token", `https://gateway.example/bzz/${REF}-${KEY}/`, SHAPE, null, null, "the reference and the key joined by -, which is not a separator: 128 hex-digit characters in one token, no run longer than 64"],
  ["shape: digits with other letters between them", `https://gateway.example/bzz/${SPACED}/`, SHAPE, null, null, "a g after every 16 digits: 128 hex-digit characters in one token, no run longer than 16"],
  ["shape: bzz-raw", `bzz-raw://${REF128}`, SHAPE, null, null, `${KEYED}, under another scheme`],
  ["shape: swarm", `swarm://${REF128}`, SHAPE, null, null, `${KEYED}, under another scheme`],
  ["shape: after an IPFS CID", `ipfs://bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy/${REF128}`, SHAPE, null, null, `${KEYED}, as a path segment on another carrier`],
  ["shape: an unrelated 128-digit file name", `https://cdn.example/files/${REF128}.bin`, SHAPE, null, null, "the digits stand for a SHA-512 digest used as a file name: the accepted cost of a rule about shape, because a published key can never be withdrawn"],
  ["shape: 129 hex digits", `bzz://${REF128}0/`, SHAPE, null, null, "one digit more than 128 in one token"],
  ["shape: 192 hex digits", `bzz://${REF128}${REF}/`, SHAPE, null, null, "192 digits in one token"],
  ["shape: 128 digits and a line break", stringToHex(`bzz://${REF128}\n/`), SHAPE, null, null, "refused by the chain for its control byte, and 128 hex digits in one token all the same: the class says what the chain and the convention do, keyShaped what the shape rule says"],
  ["shape: the two halves split by a line feed", stringToHex(`https://gateway.example/bzz/${REF}\n${KEY}/`), SHAPE, null, null, "a line feed between the reference and the key. A URL parser deletes it, so the URL that is fetched holds the 128 digits; the chain refuses the control byte"],
  ["shape: the two halves split by a tab", stringToHex(`https://gateway.example/bzz/${REF}\t${KEY}/`), SHAPE, null, null, "a tab between the reference and the key: deleted by a URL parser, refused by the chain"],
  ["shape: the two halves split by a carriage return and a line feed", stringToHex(`https://gateway.example/bzz/${REF}\r\n${KEY}/`), SHAPE, null, null, "CR LF between the reference and the key: deleted by a URL parser, refused by the chain"],
  ["shape: the two halves split by a carriage return", stringToHex(`https://gateway.example/bzz/${REF}\r${KEY}/`), SHAPE, null, null, "a carriage return alone between the reference and the key: deleted by a URL parser, refused by the chain"],
  ["shape: the 64 bytes, each as an escape", `https://gateway.example/bzz/${RAW_BYTES}/`, SHAPE, null, null, "the bytes the 128 digits spell, written %b0%93…: 64 escapes that are not UTF-8 text, so they count as the hex digits they were written with"],
  ["shape: an escaped e-acute between the two halves", `https://gateway.example/bzz/${REF}%C3%A9${KEY}/`, SHAPE, null, null, "%C3%A9 decodes to U+00E9, which is not a separator: the two halves are one token"],
  ["shape: every digit escaped twice", `https://gateway.example/bzz/${DOUBLE_ESCAPED}/`, SHAPE, null, null, "%25 and the character's code for each digit: one decoding leaves %XX text, whose two digits each are hex-digit characters of one token"],
  ["shape: a full-width host label", stringToHex(`https://${FULL_WIDTH}.gateway.example/`), SHAPE, null, null, "the 128 digits in full-width forms (U+FF10…, U+FF41…) as a host label: the raw text holds no ASCII hex digit, and the parsed URL does, because IDNA maps the label to ASCII. The chain refuses it for its non-ASCII bytes"],
  // the boundaries of the key-shape rule
  ["shape: two tokens of 64 digits", `bzz://${REF}/${KEY}`, SHAPE, null, null, "/ is a separator: a 64-digit root and a 64-digit path segment are two tokens of 64"],
  ["shape: two tokens of 64 digits behind a gateway", `https://gateway.example/bzz/${REF}/${KEY}`, SHAPE, null, null, "the same two tokens of 64 in an https gateway URL"],
  ["shape: an escaped no-break space between the two halves", `https://gateway.example/bzz/${REF}%C2%A0${KEY}/`, SHAPE, null, null, "%C2%A0 decodes to U+00A0, which is whitespace and so a separator: two tokens of 64"],
  ["shape: 127 hex digits in one token", `https://gateway.example/files/${REF128.slice(0, 127)}`, SHAPE, null, null, "one digit short of 128"],
  ["shape: data:", `data:text/plain,${REF128}`, SHAPE, null, null, "128 hex digits under data:, the one exempt scheme: a data: URI holds the bytes themselves. An SDK's other rules for data: are outside this file"],
  ["shape: a long non-ASCII path", `bzz://${REF}/${CJK}`, SHAPE, null, null, "60 times the character U+4E2D, percent-encoded: 360 escape digits that decode to 60 characters of text, none of them a hex digit"],
  ["shape: a long non-ASCII path beside a malformed escape", `bzz://${REF}/a%zz/${CJK}`, SHAPE, null, null, "the same path after a segment with a malformed escape (%zz). Each run of escapes is decoded on its own, so the malformed one changes nothing about the other. Whatever the shape rule answers, the malformed escape in a Swarm path keeps it out of a record"],
  ["shape: a long non-ASCII https path beside a malformed escape", `https://gateway.example/a%zz/${CJK}`, SHAPE, null, null, "the same under https, where the convention leaves the path as the host serves it"],
  // never published for another reason (convention.neverPublish.reasons)
  ["swarm: an ENS name", "bzz://efs.eth/whitepaper.pdf", N, "pointer", null, "a pointer its owner moves, not a location of fixed bytes"],
  ["swarm: userinfo and a port", `bzz://user@${ROOT}:1633/`, N, "not-a-reference", null, "the authority is the reference alone; the convention gives this no spelling"],
  ["swarm: no authority", "bzz:x", N, "not-a-reference", null, "the rule admits any scheme and one byte after the colon; this names no reference"],
  ["swarm: dot segments", `bzz://${ROOT}/assets/../kite.txt`, N, "dot-segment", null, "one reader removes the dot segment and another asks the manifest for it as written: two files behind one locator"],
  ["swarm: an escaped dot segment", `bzz://${ROOT}/assets/%2E%2E/kite.txt`, N, "dot-segment", null, "the same dot segment, escaped"],
  ["swarm: a malformed escape", `bzz://${ROOT}/100%zz.txt`, N, "malformed-escape", null, "% is not followed by two hex digits, so the path has no bytes to spell; a literal % is written %25"],
  ["swarm: a truncated escape", `bzz://${ROOT}/kite%2`, N, "malformed-escape", null, "the same: an escape cut short"],
  // IPFS
  ["ipfs: a CIDv1 in base32", IPFS, A, null, SAME, "ipfs://, the CID as CIDv1 in lowercase base32, nothing after a bare CID"],
  ["ipfs: a CIDv1 with a path", `${IPFS}/hello.txt`, A, null, SAME, "a slash and the path"],
  ["ipfs: a slash after a bare CID", `${IPFS}/`, A, null, IPFS, "nothing after a bare CID"],
  ["ipfs: a CIDv0", `ipfs://${CID_V0}`, A, null, IPFS, "a Qm… CIDv0 is converted to CIDv1 in base32, keeping its multihash: version 1, codec dag-pb (0x70), sha2-256"],
  ["ipfs: a CIDv0 with a path", `ipfs://${CID_V0}/hello.txt`, A, null, `${IPFS}/hello.txt`, "the CID is converted, the path stays"],
  ["ipfs: an ipns name", "ipns://docs.ipfs.tech/concepts/", N, "pointer", null, "a name its owner moves, not a location of fixed bytes"],
  // Arweave
  ["arweave: a 43-character id", ARWEAVE, A, null, SAME, "ar:// and the id exactly as issued (base64url is case-sensitive)"],
  ["arweave: an ArNS name", "ar://ardrive", N, "pointer", null, "a name its owner moves, not a location of fixed bytes"],
  // web3://
  ["web3: a lowercase address and a chain id", WEB3, A, null, SAME, "the contract's address in lowercase hex and the chain id always written"],
  ["web3: a checksummed address", `web3://${getAddress(CONTRACT)}:31337/docs/kite.txt`, A, null, WEB3, "an SDK writes the address in lowercase"],
  ["web3: no chain id", `web3://${CONTRACT}/docs/kite.txt`, N, "missing-chain-id", null, "an SDK refuses to write it: without the chain id the same address is another contract on another chain"],
  ["web3: a name", "web3://efs.eth:1/docs/kite.txt", N, "pointer", null, "never a name: its owner can point it at another contract"],
  // https
  ["https: an uppercase host", "https://Example.COM/Files/kite.txt", A, null, "https://example.com/Files/kite.txt", "the host in lowercase, the rest exactly as the host serves it"],
  ["https: a fragment", "https://example.com/files/kite.txt#top", A, null, "https://example.com/files/kite.txt", "no fragment on any carrier"],
  ["https: a gateway URL of a Swarm root", `https://gateway.example/bzz/${ROOT}/`, A, null, SWARM, "an SDK writes the carrier's own scheme, never an https URL of one gateway"],
  ["https: a gateway URL of an IPFS CID", `https://gateway.example/ipfs/${CID}/hello.txt`, A, null, `${IPFS}/hello.txt`, "an SDK writes the carrier's own scheme, never an https URL of one gateway"],
  ["https: userinfo", "https://kite:secret@example.com/files/kite.txt", N, "credential", null, "a user name and a password in a record that is public for as long as the chain exists"],
  // the rule has no scheme list
  ["a scheme that does not exist yet", "kite+v2-beta.1://anywhere/kite.txt", A, null, SAME, "every scheme letter the grammar allows; the rule has no scheme allowlist, and the convention asks only a lowercase scheme and no fragment"],
  ["the shortest locator", "a:b", A, null, SAME, "a one-letter scheme and one byte after the colon"],
  ["nothing but a fragment", "kite:#top", N, "fragment-only", null, "admitted by the rule (one byte follows the colon); without its fragment nothing is left to write"],
  [`${LOCATOR_MAX} bytes`, filled("https://example.com/", LOCATOR_MAX), A, null, SAME, "the longest locator the rule admits"],
  // refused by the rule
  ["refused: empty", "", R, null, null, "locatorLength is 0"],
  [`refused: ${LOCATOR_MAX + 1} bytes`, filled("https://example.com/", LOCATOR_MAX + 1), R, null, null, "one byte over the bound; the length is judged before the grammar"],
  ["refused: a space", `bzz://${ROOT}/kite photo.png`, R, null, null, "0x20 is outside 0x21..0x7e: write %20"],
  ["refused: a control byte", stringToHex(`bzz://${ROOT}/kite\n.png`), R, null, null, "a line feed: no control byte is ever admitted (the gateway puts the locator in a header)"],
  ["refused: an embedded tab", stringToHex("https://files.example/a\tb.bin"), R, null, null, "never written, key-shaped or not: a URL parser deletes the tab, so the stored string would not be the URL that is fetched. The chain refuses it too"],
  ["refused: an embedded line feed", stringToHex("https://files.example/a\nb.bin"), R, null, null, "never written: a URL parser deletes the line feed. The chain refuses it too"],
  ["refused: an embedded carriage return", stringToHex("https://files.example/a\rb.bin"), R, null, null, "never written: a URL parser deletes the carriage return. The chain refuses it too"],
  ["refused: DEL", stringToHex(`bzz://${ROOT}/kite\u007f.png`), R, null, null, "0x7f is not printable"],
  ["refused: a non-ASCII byte", stringToHex(`bzz://${ROOT}/caf\u00e9.txt`), R, null, null, "UTF-8 bytes are written as escapes: caf%C3%A9.txt"],
  ["refused: no colon", `bzz//${ROOT}`, R, null, null, "the first byte that is not a scheme byte must be a colon"],
  ["refused: a scheme that starts with a digit", "3d://model.glb", R, null, null, "a scheme starts with a letter"],
  ["refused: a byte the scheme grammar does not allow", "b_z://kite", R, null, null, "an underscore before the first colon"],
  ["refused: nothing after the colon", "bzz:", R, null, null, "at least one byte follows the colon"],
  ["refused: nothing before the colon", "://kite", R, null, null, "the scheme is empty"],
];

/** [label, media, note]: the canonical form is computed by `mediaTypeCanonical`, never typed. */
const MEDIA = [
  ["the canonical form", "text/html; charset=utf-8", "its own canonical form: one space after ';', none around '='"],
  ["no space after ';'", "text/html;charset=utf-8", "admitted, never written by an SDK: the chain does not normalize, so this and the canonical form are two records"],
  ["two spaces after ';'", "text/html;  charset=utf-8", "admitted (every byte after the first ';' in 0x20..0x7e), never written by an SDK"],
  ["spaces before a name and after a value", "text/html;   CHARSET=utf-8  ", "spaces and tabs around a parameter are trimmed; the name is lowercased"],
  ["an uppercase parameter name", "text/html; Charset=utf-8", "the parameter's name is lowercased, its value kept"],
  ["spaces around '='", "text/plain; a = b", "its own canonical form: with a space around '=' this is not name=value (RFC 9110 allows none), so the whole parameter list is kept exactly as given; the writer guesses nothing"],
  ["spaces around '=' beside a well-formed parameter", "text/html;charset=utf-8; a = b", "its own canonical form: one parameter that is not name=value keeps the WHOLE list as given, the well-formed one included"],
  ["an uppercase parameter value", "text/html; charset=UTF-8", "its own canonical form: a value is kept as given, so this and charset=utf-8 are two records"],
  ["an empty parameter", "text/plain;", "an empty parameter is dropped"],
  ["an empty parameter after another", "text/html; charset=utf-8;", "an empty parameter is dropped"],
  ["empty parameters around one", "text/plain;;a=b;", "empty parameters are dropped"],
  ["a quoted value", 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"', "its own canonical form: a quoted value keeps its case, its spaces and its quotes"],
  ["a quoted value, an uppercase name", 'video/mp4;Codecs="avc1.42E01E, mp4a.40.2"', "the name is lowercased; the quoted value is kept"],
  ["a ';' inside a quoted value", 'text/plain; title="a;b"; Format=flowed', "a ';' inside quotes does not end the parameter"],
  ["an escaped quote inside a quoted value", 'text/plain; a="x\\"y";b=c', "a backslash escapes the next character inside quotes"],
  ["a parameter that is not name=value", "text/plain; flowed", "its own canonical form: kept exactly as given"],
  ["a parameter that is not name=value, uppercase", "text/plain; Weird", "its own canonical form: kept exactly as given, its case too"],
  ["an unterminated quote", 'text/plain; a="unterminated', "its own canonical form: the whole parameter list is kept as given"],
  ["two parameters, neither spaced", "multipart/mixed;boundary=AaB03x;Charset=UTF-8", "each parameter is written '; name=value'"],
  ["255 bytes that the one spelling would lengthen", "a/b" + ";x=y".repeat(63), "its own canonical form: the one spelling adds a space after each ';' and would be 318 bytes, past the 255-byte bound, so the admitted spelling as given is kept"],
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

  const locators = CASES.map(([label, given, cls, reason, expected, note]) => {
    // the empty locator is "" (hex 0x); a case with a byte outside 0x21..0x7e is given as hex
    const hex = given === "" ? "0x" : hexOf(given);
    const printable = given !== "" && !given.startsWith("0x");
    const ruleCode = locatorRefusal(hex);
    // the row is what the convention's reference implementation and the key-shape twin compute; the table is what
    // the rest of the convention is checked against, and it says nothing about a `shape:` case
    const computed = locatorSpelling(hex);
    // the shape rule reads a string: the locator's bytes as UTF-8 text (every case here is valid UTF-8)
    const keyShaped = carriesKey(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(hex.slice(2), "hex")));
    if (cls !== SHAPE) {
      assert.equal(computed.class, cls, `${label}: the table expects ${cls}, locatorSpelling computes ${computed.class} (${computed.reason})`);
      assert.equal(computed.reason, reason, `${label}: the table expects the reason ${reason}, locatorSpelling computes ${computed.reason}`);
      assert.equal(computed.canonical, expected === SAME ? given : expected, `${label}: the table's canonical spelling differs from locatorSpelling's`);
    }
    assert.equal(ruleCode === 0, computed.class !== R, `${label}: class ${computed.class} with rule code ${ruleCode}`);
    assert.equal(computed.canonical !== null, computed.class === A, `${label}: only an accepted locator has a canonical spelling`);
    assert.equal(computed.reason !== null, computed.class === N, `${label}: only a never-publish locator has a reason`);
    // an admitted key-shaped locator is never published, with that reason and no other; a refused one stays refused
    assert.equal(computed.reason === "key-shaped", keyShaped && ruleCode === 0, `${label}: keyShaped and the reason disagree`);
    if (computed.canonical !== null) {
      assert.equal(locatorRefusal(stringToHex(computed.canonical)), 0, `${label}: the canonical spelling is not admitted`);
      assert.equal(carriesKey(computed.canonical), false, `${label}: the canonical spelling is key-shaped`);
      assert.deepEqual(locatorSpelling(stringToHex(computed.canonical)), accepted(computed.canonical), `${label}: the canonical spelling is not its own canonical spelling`);
    }
    assert.ok(note, `${label}: a note`);
    const row = { label };
    if (printable) row.locator = given;
    return { ...row, locatorHex: hex, length: (hex.length - 2) / 2, ruleCode, class: computed.class, reason: computed.reason, keyShaped, canonical: computed.canonical, note };
  });
  assert.equal(new Set(locators.map((l) => l.locatorHex)).size, locators.length, "two cases with the same locator");
  for (const token of Object.keys(NEVER_PUBLISH_REASONS).filter((t) => t !== "key-shaped")) assert.ok(locators.some((l) => l.reason === token), `no case has the reason ${token}`);

  const media = MEDIA.map(([label, m, note]) => {
    const hex = stringToHex(m);
    const canonical = mediaTypeCanonical(m);
    assert.notEqual(canonical, null, `${label}: an SDK refuses this spelling, so it has no canonical form (not a vector)`);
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
    generator: "tools/locator-vectors.mjs via tools/release.mjs (viem encodeAbiParameters + keccak256 + sha256; the locator law from tools/deploy-plan.mjs locatorRefusal, the media law from mediaTypeRefusal, the media canonical form from mediaTypeCanonical, the key-shape rule from tools/locator-key-shape.mjs carriesKey, the locator convention from locatorSpelling here)",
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
        accepted: "the rule admits it (ruleCode 0) and an SDK may read it. canonical is the spelling an SDK writes for that location: equal to the locator when it already is that spelling. reason is null",
        refused: "the rule refuses it (ruleCode 5 or 6); canonical and reason are null",
        "never-publish": "the rule ADMITS it (ruleCode 0), and an SDK refuses to write it: it has no canonical spelling (canonical is null), reason is the fixed token of the rule that put it there (neverPublish.reasons) and the note says why. The class has more than one reason; test rule by rule",
      },
      keyShaped: "on every case, whatever its class: the verdict of the key-shape rule on the locator (neverPublish.keyShaped), computed by tools/locator-key-shape.mjs carriesKey and never typed. The class says what the chain and the convention do; keyShaped says what the shape rule says. An admitted locator with keyShaped true is never-publish with the reason key-shaped; a locator the chain refuses can be key-shaped too and stays refused",
      neverPublish: {
        keyShaped: {
          reason: "key-shaped",
          rule: "trim the locator. A data: locator is exempt. Delete every tab, line feed and carriage return (URL parsers do). Scan the result and, when it parses as a URL, the parsed URL's href as well (IDNA maps full-width hex digits in a host to ASCII). In each scanned form decode every run of %XX as UTF-8: valid text decodes as decodeURIComponent would give it; bytes that are not text count as the two hex digits each escape was written with. Split on runs of / ? # & = . @ : ; , + or whitespace. The locator is key-shaped when any ONE token holds 128 or more hex-digit characters (0-9 a-f A-F), counted per token and NOT required to be consecutive",
          controlCharacters: "separately from the shape: a locator with an embedded tab, line feed or carriage return is refused on write, key-shaped or not, because the stored string would not be the URL that is fetched. On chain such a locator is refused anyway (ruleCode 6), so its class here is refused",
          decoding: "a run of escapes is decoded as a whole and on its own. An escaped separator separates (%2F, %20, and %C2%A0: U+00A0 is whitespace); an escaped letter that is no separator joins (%C3%A9); a long escaped name in another script is text and holds no hex digit; a run that is not UTF-8 text (the raw bytes of a reference, %b0%93…) counts as its hex digits; a doubly escaped digit (%2562) leaves %62, whose two digits count. A malformed escape (%zz) is no escape: it is left as it is and changes nothing about the runs beside it",
          text: "keyShaped is the verdict on the locator read as UTF-8 text. A case given only as locatorHex is decoded as UTF-8 before the rule is asked",
          why: "128 hex digits are the shape of an encrypted Swarm reference: the 64-digit address, then the 64-digit decryption key. Whoever reads the record can read the plaintext, and a record is public for as long as the chain exists, so a published key can never be withdrawn. The rule is deliberately broad for that reason. The chain admits every such locator: a rule on an immutable contract that refused 128 digits would be evaded by a path, another letter case or a gateway URL",
          cost: "a locator that holds 128 hex digits in one token for another reason is refused too: an https URL whose file name is a SHA-512 digest, for example. That is the accepted cost",
          doesNotDetect: "a key re-encoded another way: as a base32 CID, as base64, split across two tokens",
          sameRule: "the same rule as the v1 SDK, the v1 Explorer and the v2 SDK, pinned here so that every implementation refuses the same locators. The tools twin is tools/locator-key-shape.mjs carriesKey, which mirrors the v2 SDK's carriesEncryptedReference at sdk-v2 main 69fd1f6 (PR efs-project/sdk-v2#40, head 7f38b65) byte for byte in behaviour: the same function as the v1 SDK's containsSwarmKey (efs-project/sdk#12). The cases labelled shape: mirror the SDK's test \"the shared key vectors\". Check an implementation against the keyShaped field of every case",
          order: "asked first, of the whole locator, before any carrier's own rules: a locator that is key-shaped has the reason key-shaped whatever else is wrong with it",
        },
        reasons: NEVER_PUBLISH_REASONS,
      },
      reference: "tools/locator-vectors.mjs locatorSpelling computes the class, the reason and the canonical spelling of every case here (the key-shape rule first, by tools/locator-key-shape.mjs carriesKey), and the generator fails when it disagrees with the table of expectations, which states nothing about the cases labelled shape:. It reads an https URL whose path starts /bzz/<reference> or /ipfs/<CID> as a gateway URL of that carrier; a gateway URL of another shape (a subdomain gateway, an Arweave gateway) cannot be told from an ordinary https URL by its text",
    },
    mediaConvention: {
      status: "a convention, never enforced: the chain never normalizes a media type, so every admitted spelling other than the canonical one is admitted and never written by an SDK, and two spellings are two records",
      rule: "the twin of the v2 SDK's normalizeMediaType (sdk-v2 main 69fd1f6), which is what writes. (1) The type and subtype, everything before the first \";\", with A-Z lowercased and nothing else changed; if the chain's grammar refuses that string an SDK refuses it and it has no canonical form. (2) The parameters are split at each \";\" outside a quoted string. When EVERY non-empty parameter is name=value, the name an RFC 9110 token and the value a token or a quoted string, with no space around the \"=\", each is written \"; name=value\": one space after the \";\", the NAME in lowercase, the VALUE exactly as given (a quoted string keeps its quotes, its case and its spaces), spaces and tabs around a parameter trimmed, an empty parameter dropped. (3) When any parameter is anything else (a bare word, spaces around the \"=\", an unterminated quote), the WHOLE parameter list is kept exactly as given: the writer guesses nothing. (4) When the one spelling would pass 255 bytes, the spelling of step 1 is kept",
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
