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

// ---- the convention, as code: a port of the v2 SDK's writer ---------------------------------------------------------
//
// The SDK is what writes, so the reference agrees with it: `locatorSpelling` is a port of the v2 SDK's `checkLocator`
// and `canonicalLocator` (sdk-v2 e65d0b5 on branch feat/2026-12-01-swarm-release, packages/sdk/src/content/locator.ts
// and carriers.ts), function by function. A differential run of the two over every vector and a probe list must print no difference; the one
// documented exception is a scheme the SDK has no reader for (NO_READER below).

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz";
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
/** A big-number base decode (base58btc, base36), leading zero digits kept as zero bytes; null on a foreign digit. */
function baseN(s, alphabet) {
  const radix = BigInt(alphabet.length);
  let n = 0n;
  for (const c of s) {
    const v = alphabet.indexOf(c);
    if (v < 0) return null;
    n = n * radix + BigInt(v);
  }
  const out = [];
  while (n > 0n) {
    out.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const c of s) {
    if (c !== alphabet[0]) break;
    out.unshift(0);
  }
  return Uint8Array.from(out);
}
/** RFC 4648 base32 (lowercase alphabet), no padding; null on a foreign digit or nonzero trailing bits. */
function unbase32(s) {
  const out = [];
  let acc = 0;
  let bits = 0;
  for (const c of s) {
    const v = BASE32.indexOf(c);
    if (v < 0) return null;
    acc = ((acc << 5) | v) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      out.push((acc >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return bits >= 5 || (acc & ((1 << bits) - 1)) !== 0 ? null : Uint8Array.from(out);
}
/** RFC 4648 base32, lowercase, no padding. */
function base32(bytes) {
  let out = "";
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = ((acc << 8) | b) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(acc << (5 - bits)) & 31];
  return out;
}
/** An unsigned LEB128 varint at `at` (at most 9 bytes, minimal), or null. */
function varint(b, at) {
  let value = 0;
  for (let i = 0; i < 9 && at + i < b.length; i++) {
    const byte = b[at + i];
    value += (byte & 0x7f) * 2 ** (7 * i);
    if ((byte & 0x80) === 0) return byte === 0 && i > 0 ? null : { value, next: at + i + 1 };
  }
  return null;
}
/** The codec of whole CIDv1 bytes (version 1, a codec, then one multihash: code, length, digest, and nothing after),
 *  or null. */
function cidV1Codec(b) {
  const version = varint(b, 0);
  if (version?.value !== 1) return null;
  const codec = varint(b, version.next);
  const code = codec && varint(b, codec.next);
  const len = code && varint(b, code.next);
  return codec && len && len.next + len.value === b.length ? codec.value : null;
}
/** The libp2p-key codec: a CID naming an IPNS key, a record its owner can move (not content). */
const LIBP2P_KEY = 0x72;
/**
 * A CID in any multibase the SDK reads, as `{ v1, codec }`: its CIDv1 in lowercase base32 (`b…`) and its codec, or
 * null when it is not a well-formed CID. The multibases: base32 (`b`, `B`), base58btc (`z`), base36 (`k`, `K`),
 * base16 (`f`, `F`), or a CIDv0 (`Qm…`: the base58btc of a sha2-256 multihash, which becomes version 1, codec dag-pb
 * 0x70, the same multihash). A base's digits are in the case of its prefix (`B…` all uppercase, `b…` all lowercase).
 * The SDK's `parseCid`.
 */
function parseCid(cid) {
  if (cid.startsWith("Qm")) {
    if (!/^Qm[1-9A-HJ-NP-Za-km-z]{44}$/.test(cid)) return null;
    const multihash = baseN(cid, BASE58);
    if (multihash?.length !== 34 || multihash[0] !== 0x12 || multihash[1] !== 0x20) return null;
    return { v1: `b${base32(Uint8Array.from([0x01, 0x70, ...multihash]))}`, codec: 0x70 };
  }
  const base = cid[0];
  const digits = cid.slice(1);
  const bytes =
    base === "b" || base === "B" ? unbase32(base === "B" ? digits.toLowerCase() : digits)
    : base === "z" ? baseN(digits, BASE58)
    : base === "k" || base === "K" ? baseN(base === "K" ? digits.toLowerCase() : digits, BASE36)
    : (base === "f" || base === "F") && /^([0-9a-fA-F]{2})+$/.test(digits) ? Uint8Array.from(digits.match(/../g), (h) => Number.parseInt(h, 16))
    : null;
  if ((base === "b" || base === "k" || base === "f") && digits !== digits.toLowerCase()) return null;
  if ((base === "B" || base === "K" || base === "F") && digits !== digits.toUpperCase()) return null;
  const codec = bytes && digits.length > 0 ? cidV1Codec(bytes) : null;
  return bytes && codec !== null ? { v1: `b${base32(bytes)}`, codec } : null;
}
/** A CID as its CIDv1 in lowercase base32, or null when it is not a well-formed CID (the SDK's `canonicalCid`). It
 *  converts any well-formed CID, an IPNS key's too: that such a CID is not a location is `locatorSpelling`'s rule. */
export function cidV1(cid) {
  return parseCid(cid)?.v1 ?? null;
}

/**
 * The path after a carrier's id in its one spelling, or null when a writer refuses it (the SDK's `encodePath`). It
 * must be empty or start with `/` and hold no `?`, `#` or `\`. Segment by segment: the segment is percent-decoded as
 * UTF-8 (a malformed escape or bytes that are not text refuse it), then written with every byte outside
 * `A-Z a-z 0-9 - . _ ~` as `%XX` in uppercase hex and no byte inside that set escaped. A `.` or `..` segment (plain
 * or escaped), an escaped `/` inside a segment and an empty segment before the last are refused. Nothing is repaired.
 */
function encodePath(rest) {
  if (rest === "") return "";
  if (!rest.startsWith("/") || /[?#\\]/.test(rest)) return null;
  const segs = rest.slice(1).split("/");
  const out = [];
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    let decoded;
    try { decoded = decodeURIComponent(seg); } catch { return null; }
    if (decoded === "." || decoded === ".." || decoded.includes("/") || (seg === "" && i < segs.length - 1)) return null;
    out.push(encodeURIComponent(decoded).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`));
  }
  return `/${out.join("/")}`;
}

/**
 * The fixed tokens of `reason`: which rule put a locator in the never-publish class. `sdk` says whether the name is
 * the v2 SDK's exported `LocatorRule` (what its `checkLocator` reports as `rule`) or this file's own, for a refusal
 * the SDK reports with no rule name.
 */
export const NEVER_PUBLISH_REASONS = {
  "encrypted-reference": { sdk: true, means: "it may carry the decryption key of an encrypted Swarm reference: the key-shape rule answers yes (convention.neverPublish.keyShaped; the keyShaped field), under any scheme but data:" },
  "mutable-name": { sdk: true, means: "it names something its owner can point elsewhere, not fixed bytes: a bzz:// name such as bzz://site.eth, an IPNS key in CID form under ipfs://, an ipns:// locator and a web3:// name (the SDK's rule for all four), and by this convention an Arweave name (the SDK reports bad-id)" },
  "bad-id": { sdk: true, means: "the id after ipfs://, ar:// or bzz:// is not an id of that carrier: not 64 hex digits (a 0x prefix, userinfo or a port beside it, nothing at all), not a well-formed CID, not a 43-character Arweave id" },
  "bad-path": { sdk: true, means: "the path after a carrier's id is not a plain encoded path: a query or a fragment, a . or .. segment (plain or escaped), an escaped slash inside a segment, an empty segment, a malformed escape, escapes that are not UTF-8 text, a backslash. The writer refuses; it repairs nothing" },
  "not-publishable": { sdk: true, means: "readable, but a spelling a writer never publishes: a fragment (on https://, http://, data: or a scheme with no carrier rules), a web3:// URL with no chain id, an http(s) URL with no host, or a locator whose one spelling is longer than 2,048 bytes or key-shaped" },
  credential: { sdk: false, means: "userinfo in an http:// or https:// URL: a credential in a public record. The SDK refuses it as malformed with no rule name" },
  "bad-web3": { sdk: false, means: "a web3:// URL the SDK refuses with no rule name: a host that is not 0x and 40 hex digits, a chain id that is 0, has a leading zero or is not a number, a from-address (userinfo), a bad path or query, a fragment" },
  "bad-url": { sdk: false, means: "an http://, https:// or data: URL the SDK refuses as malformed with no rule name: a backslash, a URL the platform's parser rejects, a data: URL with no comma or with a payload that does not decode" },
};
/** Schemes the v2 SDK reads (and so writes). Every other scheme has no reader there: `sdkSupported` false. */
const SDK_SCHEMES = new Set(["bzz", "ipfs", "ar", "https", "http", "web3", "data"]);
const accepted = (canonical) => ({ class: "accepted", reason: null, canonical });
const never = (reason) => (assert.ok(reason in NEVER_PUBLISH_REASONS, reason), { class: "never-publish", reason, canonical: null });

/** The id and the one spelling of an ipfs://, ar:// or bzz:// locator after `<scheme>:` (the SDK's `parseCarrier` and
 *  each carrier's `idOf` and `canonical`): an optional `//`, the id up to the first `/`, then the path. A bad id is
 *  reported before a bad path. */
function carrierSpelling(scheme, rest) {
  const body = rest.replace(/^\/\//, "");
  const slash = body.indexOf("/");
  const id = slash < 0 ? body : body.slice(0, slash);
  const path = encodePath(slash < 0 ? "" : body.slice(slash));
  // a bare "/" after an id names the id itself: ipfs:// and ar:// drop it
  const tail = (p) => (p === "/" ? "" : p);
  if (scheme === "bzz") {
    // a 128-digit reference never reaches here: the key-shape rule has already answered it
    if (!/^[0-9a-fA-F]{64}$/.test(id)) return never(!/^[0-9a-fA-F]+$/.test(id) && /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(id) ? "mutable-name" : "bad-id");
    if (path === null) return never("bad-path");
    // Swarm always writes the slash after the root (an empty path names the manifest's index document)
    return accepted(`bzz://${id.toLowerCase()}/${path.replace(/^\//, "")}`);
  }
  if (scheme === "ipfs") {
    const cid = parseCid(id);
    if (cid === null) return never("bad-id");
    // an IPNS key in CID form (k51…, or the same key in any other multibase) names a record its owner moves
    if (cid.codec === LIBP2P_KEY) return never("mutable-name");
    if (path === null) return never("bad-path");
    return accepted(`ipfs://${cid.v1}${tail(path)}`);
  }
  if (!/^[A-Za-z0-9_-]{43}$/.test(id)) {
    // the SDK reports every such id as bad-id. This convention names the reason for a name (an ArNS name is 1 to 51
    // of these characters): a pointer its owner moves
    return never(/^[A-Za-z0-9_-]{1,51}$/.test(id) ? "mutable-name" : "bad-id");
  }
  if (path === null) return never("bad-path");
  return accepted(`ar://${id}${tail(path)}`);
}

/** A web3:// locator (the SDK's `parseWeb3Url`, then the writer's own pattern): `web3://0x<40 hex>:<chainId><rest>`,
 *  the address written in lowercase, the chain id always present, the path and query as given. */
function web3Spelling(text, rest) {
  const m = /^web3:\/\/([^/?#]*)(.*)$/is.exec(text);
  if (!m) return never("bad-web3");
  const authority = m[1];
  const pathQuery = m[2] || "/";
  if (authority.includes("@")) return never("bad-web3");
  const am = /^(0x[0-9a-fA-F]{40})(?::([0-9]+))?$/.exec(authority);
  if (!am) {
    const name = /^[^:]+/.exec(authority)?.[0] ?? authority;
    // a host that starts 0x and is not an address is malformed; anything else is a name (the SDK: unsupported)
    return never(/^0x/i.test(name) ? "bad-web3" : "mutable-name");
  }
  const chainId = am[2] === undefined ? 1 : Number(am[2]);
  if (!Number.isSafeInteger(chainId) || chainId <= 0 || (am[2] !== undefined && /^0\d/.test(am[2]))) return never("bad-web3");
  if (!web3PathQuery(pathQuery)) return never("bad-web3");
  // readable; a writer also wants the chain id written
  const w = /^\/\/(0x[0-9a-fA-F]{40}):([1-9][0-9]*)(.*)$/s.exec(rest);
  return w ? accepted(`web3://${w[1].toLowerCase()}:${w[2]}${w[3]}`) : never("not-publishable");
}
/** Whether a web3:// path and query parse (the SDK's `parsePathQuery`): no fragment, every segment, key and value
 *  percent-decodes, no empty key. */
function web3PathQuery(pathQuery) {
  if (!pathQuery.startsWith("/") || pathQuery.includes("#")) return false;
  const decodes = (x) => { try { decodeURIComponent(x); return true; } catch { return false; } };
  const q = pathQuery.indexOf("?");
  const path = q < 0 ? pathQuery : pathQuery.slice(0, q);
  const query = q < 0 ? "" : pathQuery.slice(q + 1);
  if (path !== "/" && !path.slice(1).split("/").every(decodes)) return false;
  if (query === "") return true;
  return query.split("&").every((pair) => {
    const eq = pair.indexOf("=");
    const key = eq < 0 ? pair : pair.slice(0, eq);
    return key !== "" && decodes(key) && decodes(eq < 0 ? "" : pair.slice(eq + 1));
  });
}

/** An http:// or https:// locator: the URL the platform's parser accepts, with no backslash, no credentials and no
 *  fragment, written with its host as that parser (WHATWG URL, the one fetch uses) serializes it and everything
 *  after the authority exactly as given. The parser's host: lowercase; the default port dropped (443 on https, 80 on
 *  http; any other port kept, an empty one dropped); an EMPTY userinfo dropped; escapes in the host decoded; an IPv4
 *  or IPv6 address in its one form; a non-ASCII name in its xn-- form. It is never rewritten into a carrier's
 *  scheme: a gateway URL is an https location. */
function httpSpelling(scheme, text, rest) {
  if (/[\\\s]/.test(text)) return never("bad-url");
  let url;
  try { url = new URL(text); } catch { return never("bad-url"); }
  if (url.protocol !== "https:" && url.protocol !== "http:") return never("bad-url");
  if (url.username !== "" || url.password !== "") return never("credential");
  if (rest.includes("#")) return never("not-publishable");
  const m = /^\/\/([^/?#]+)(.*)$/s.exec(rest);
  return m ? accepted(`${scheme}://${url.host.toLowerCase()}${m[2]}`) : never("not-publishable");
}

/** A data: locator: `data:<meta>,<payload>` whose payload decodes (base64 when the meta ends `;base64`, else
 *  percent-decoding), with no fragment, written as given. */
function dataSpelling(rest) {
  const d = /^([^,]*),(.*)$/s.exec(rest);
  if (!d) return never("bad-url");
  try {
    if (/;base64$/i.test(d[1])) atob(d[2]);
    else decodeURIComponent(d[2]);
  } catch { return never("bad-url"); }
  return rest.includes("#") ? never("not-publishable") : accepted(`data:${rest}`);
}

/**
 * The reference implementation of `efs/locators/1` (docs/LARGE-FILES.md "One spelling per location"): the class of a
 * locator and, when accepted, the one spelling an SDK writes for that location. `hex` is the locator's bytes.
 *   refused        the rule refuses it (`locatorRefusal` is 5 or 6);
 *   never-publish  the rule admits it and an SDK refuses to write it; `reason` is the fixed token of the rule that
 *                  says so (NEVER_PUBLISH_REASONS); it has no canonical spelling;
 *   accepted       the rule admits it; `canonical` is the spelling an SDK writes, the locator itself when it already is.
 * A port of the v2 SDK's writer (`checkLocator(x).ok ? canonicalLocator(x) : null`): the writer never repairs a
 * locator, it refuses. In order: the key-shape rule, of the whole locator (`carriesKey`); then the scheme's own rules;
 * then the one spelling must itself be publishable (at most 2,048 bytes and not key-shaped).
 * A scheme the SDK has no reader for keeps the convention's spelling (the scheme in lowercase, no fragment): that an
 * implementation refuses to write a scheme it cannot read is its own policy, not this convention (`sdkSupported`).
 */
export function locatorSpelling(hex) {
  if (locatorRefusal(hex) !== 0) return { class: "refused", reason: null, canonical: null };
  const text = Buffer.from(hex.slice(2), "hex").toString("latin1");
  if (carriesKey(text)) return never("encrypted-reference");
  const colon = text.indexOf(":");
  const scheme = text.slice(0, colon).toLowerCase();
  const rest = text.slice(colon + 1);
  const spelled =
    scheme === "bzz" || scheme === "ipfs" || scheme === "ar" ? carrierSpelling(scheme, rest)
    : scheme === "https" || scheme === "http" ? httpSpelling(scheme, text, rest)
    : scheme === "web3" ? web3Spelling(text, rest)
    : scheme === "data" ? dataSpelling(rest)
    // no carrier rules: an ipns:// name is a pointer its owner moves; any other scheme is written in lowercase, as given
    : scheme === "ipns" ? never("mutable-name")
    : rest.includes("#") ? never("not-publishable")
    : accepted(`${scheme}:${rest}`);
  // the one spelling must itself be publishable: escaping can lengthen a path, a CIDv0 grows 13 bytes
  if (spelled.canonical !== null && (spelled.canonical.length > LOCATOR_MAX || carriesKey(spelled.canonical))) return never("not-publishable");
  return spelled;
}
/** Whether the v2 SDK has a reader for the locator's scheme. False only for an admitted locator of a scheme the
 *  convention has a spelling for and the SDK cannot read (`magnet:`, `ftp:`, an invented scheme). */
export function sdkSupported(hex) {
  if (locatorRefusal(hex) !== 0) return true;
  const text = Buffer.from(hex.slice(2), "hex").toString("latin1");
  const scheme = text.slice(0, text.indexOf(":")).toLowerCase();
  return SDK_SCHEMES.has(scheme) || scheme === "ipns";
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
/** The one spelling of five https locators that differ only in how their host is written. */
const HTTPS_ONE = "https://example.com/A?x=Y";
const A = "accepted", R = "refused", N = "never-publish";
/** In place of an expected class: the case exists to pin the key-shape rule, and its row is whatever is computed. */
const SHAPE = Symbol("computed: no expectation is typed for a key-shape case");
/** `prefix` filled to `n` bytes with `x`, which is not a hex digit (a long run of `a` would be key-shaped). */
const filled = (prefix, n) => `${prefix}${"x".repeat(n - prefix.length)}`;
const KEYED = "128 hex digits in one token";
/** The same CID in the other multibases the SDK reads, built from its bytes (a big-number encode for base58btc and
 *  base36; leading zero bytes do not occur: a CIDv1 starts 0x01). */
const CID_BYTES = unbase32(CID.slice(1));
const toBaseN = (bytes, alphabet) => {
  let n = BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
  let out = "";
  for (const radix = BigInt(alphabet.length); n > 0n; n /= radix) out = alphabet[Number(n % radix)] + out;
  return out;
};
const CID_HEX = Buffer.from(CID_BYTES).toString("hex");
/** One IPNS key (a CIDv1 whose codec is libp2p-key, 0x72) in three multibases. A made-up key: its digest counts 00 to 1f. */
const IPNS_KEY = "k51qzi5uqu5dg6lcd99r9gmb963kgugjinxxggwy7o93oagk3f2eg3qcjh7127";
const IPNS_KEY_BASE32 = "bafzaajaiaejcaaabaibqibiga4eascqlbqgq4dyqcejbgfavcylrqgi2dmob2hq7";
const IPNS_KEY_BASE16 = "f0172002408011220000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const CID_BASE58 = `z${toBaseN(CID_BYTES, BASE58)}`;
const CID_BASE36 = `k${toBaseN(CID_BYTES, BASE36)}`;

/** [label, locator (a string, or hex when it has a byte outside 0x21..0x7e), expected class, expected reason (a
 *  never-publish token, else null), expected canonical (SAME, a string, or null), note]. The row written to the file
 *  is computed by `locatorSpelling` and `carriesKey`; these expectations are what it is checked against. A `shape:`
 *  case has SHAPE for its class and no expectation at all: its note says what the locator is, never what the
 *  key-shape rule answers. */
const CASES = [
  // Swarm: the spellings a writer accepts, and the one it writes
  ["swarm: the canonical root", SWARM, A, null, SAME, "bzz://, the 64-digit manifest reference in lowercase hex, one slash: the manifest's index document"],
  ["swarm: the bare root", `bzz://${ROOT}`, A, null, SWARM, "admitted, and another record: an SDK writes the slash"],
  ["swarm: uppercase scheme", `BZZ://${ROOT}/`, A, null, SWARM, "the chain folds nothing: an SDK writes the scheme in lowercase"],
  ["swarm: uppercase hex", `bzz://${ROOT.toUpperCase()}/`, A, null, SWARM, "an SDK writes the reference in lowercase hex"],
  ["swarm: uppercase scheme and hex, no slash", `BZZ://${ROOT.toUpperCase()}`, A, null, SWARM, "the three differences at once"],
  ["swarm: no slashes after the scheme", `bzz:${ROOT}`, A, null, SWARM, "the // after the scheme is optional to the SDK's parser; the one spelling has it"],
  ["swarm: a path", `bzz://${ROOT}/assets/kite%20photo.png`, A, null, SAME, "a file inside a collection; the space is %20"],
  ["swarm: a path that ends in a slash", `bzz://${ROOT}/assets/`, A, null, SAME, "an empty LAST segment is kept: a folder inside a collection"],
  ["swarm: a path with a lowercase escape", `bzz://${ROOT}/caf%c3%a9/kite.txt`, A, null, `bzz://${ROOT}/caf%C3%A9/kite.txt`, "an escape is written in uppercase hex"],
  ["swarm: a path with an unescaped parenthesis", `bzz://${ROOT}/kite(1).png`, A, null, `bzz://${ROOT}/kite%281%29.png`, "only A-Z a-z 0-9 - . _ ~ stay bare; ( and ) are admitted by the rule and written %28 and %29"],
  ["swarm: a path with a plus sign", `bzz://${ROOT}/kite+photo.png`, A, null, `bzz://${ROOT}/kite%2Bphoto.png`, "+ is outside the bare set and is written %2B"],
  ["swarm: a path with a tilde", `bzz://${ROOT}/~kite/photo.png`, A, null, SAME, "~ is in the bare set"],
  ["swarm: a path with an escaped unreserved byte", `bzz://${ROOT}/kite%2Dphoto%7E1.png`, A, null, `bzz://${ROOT}/kite-photo~1.png`, "no byte inside A-Z a-z 0-9 - . _ ~ is written as an escape"],
  // Swarm: admitted by the chain, refused by a writer. Nothing is repaired
  ["swarm: a 0x-prefixed reference", `bzz://0x${ROOT}/`, N, "bad-id", null, "not 64 hex digits: the writer refuses the prefix, it does not strip it"],
  ["swarm: a query", `bzz://${ROOT}/?v=2`, N, "bad-path", null, "no query on Arweave, IPFS or Swarm: the writer refuses it, it does not strip it"],
  ["swarm: a fragment", `bzz://${ROOT}/#top`, N, "bad-path", null, "no fragment on any carrier: refused, not stripped"],
  ["swarm: a path, a query and a fragment", `bzz://${ROOT}/assets/kite%20photo.png?v=2#top`, N, "bad-path", null, "refused for its query and fragment; the same path without them is accepted"],
  ["swarm: an escaped slash inside a segment", `bzz://${ROOT}/assets%2Fkite.png`, N, "bad-path", null, "%2F would be a slash inside one segment: two readers split the path differently"],
  ["swarm: an empty segment", `bzz://${ROOT}/assets//kite.png`, N, "bad-path", null, "an empty segment before the last"],
  ["swarm: two slashes after the root", `bzz://${ROOT}//`, N, "bad-path", null, "an empty segment before the last"],
  ["swarm: dot segments", `bzz://${ROOT}/assets/../kite.txt`, N, "bad-path", null, "one reader removes the dot segment and another asks the manifest for it as written: two files behind one locator"],
  ["swarm: an escaped dot segment", `bzz://${ROOT}/assets/%2E%2E/kite.txt`, N, "bad-path", null, "the same dot segment, escaped"],
  ["swarm: a malformed escape", `bzz://${ROOT}/100%zz.txt`, N, "bad-path", null, "% is not followed by two hex digits, so the path has no bytes to spell; a literal % is written %25"],
  ["swarm: a truncated escape", `bzz://${ROOT}/kite%2`, N, "bad-path", null, "the same: an escape cut short"],
  ["swarm: an escape that is not UTF-8", `bzz://${ROOT}/caf%E9.txt`, N, "bad-path", null, "%E9 alone is Latin-1, not UTF-8 text: a path is its UTF-8 bytes (caf%C3%A9.txt)"],
  ["swarm: a backslash in the path", `bzz://${ROOT}/assets\\kite.png`, N, "bad-path", null, "a backslash is a path separator to some tools and a letter to others"],
  ["swarm: an ENS name", "bzz://efs.eth/whitepaper.pdf", N, "mutable-name", null, "a pointer its owner moves, not a location of fixed bytes: name the 64-digit root"],
  ["swarm: userinfo and a port", `bzz://user@${ROOT}:1633/`, N, "bad-id", null, "the id is the reference alone"],
  ["swarm: no reference", "bzz:x", N, "bad-id", null, "the rule admits any scheme and one byte after the colon; this names no reference"],
  ["swarm: a path longer than 2,048 bytes in its one spelling", `bzz://${ROOT}/${"(".repeat(LOCATOR_MAX - SWARM.length)}`, N, "not-publishable", null, "2,048 bytes as given, and three times the path once each ( is written %28: the one spelling must itself fit a record"],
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
  ["shape: an escaped line separator between the two halves", `https://gateway.example/bzz/${REF}%E2%80%A8${KEY}/`, SHAPE, null, null, "%E2%80%A8 decodes to U+2028, which is in JavaScript's \\s class and so a separator"],
  ["shape: an escaped byte-order mark between the two halves", `https://gateway.example/bzz/${REF}%EF%BB%BF${KEY}/`, SHAPE, null, null, "%EF%BB%BF is a UTF-8 byte-order mark at the start of its escape run: the decode drops it, so nothing stands between the two halves"],
  ["shape: an escaped next-line control between the two halves", `https://gateway.example/bzz/${REF}%C2%85${KEY}/`, SHAPE, null, null, "%C2%85 decodes to U+0085 (NEL), which is not in JavaScript's \\s class: it does not separate"],
  ["shape: an escaped zero-width space between the two halves", `https://gateway.example/bzz/${REF}%E2%80%8B${KEY}/`, SHAPE, null, null, "%E2%80%8B decodes to U+200B, which is not in JavaScript's \\s class: it does not separate"],
  ["shape: 127 hex digits in one token", `https://gateway.example/files/${REF128.slice(0, 127)}`, SHAPE, null, null, "one digit short of 128"],
  ["shape: data:", `data:text/plain,${REF128}`, SHAPE, null, null, "128 hex digits under data:, the one exempt scheme: a data: URI holds the bytes themselves. An SDK's other rules for data: are outside this file"],
  ["shape: a long non-ASCII path", `bzz://${REF}/${CJK}`, SHAPE, null, null, "60 times the character U+4E2D, percent-encoded: 360 escape digits that decode to 60 characters of text, none of them a hex digit"],
  ["shape: a long non-ASCII path beside a malformed escape", `bzz://${REF}/a%zz/${CJK}`, SHAPE, null, null, "the same path after a segment with a malformed escape (%zz). Each run of escapes is decoded on its own, so the malformed one changes nothing about the other. Whatever the shape rule answers, the malformed escape in a Swarm path keeps it out of a record"],
  ["shape: a long non-ASCII https path beside a malformed escape", `https://gateway.example/a%zz/${CJK}`, SHAPE, null, null, "the same under https, where the convention leaves the path as the host serves it"],
  // IPFS
  ["ipfs: a CIDv1 in base32", IPFS, A, null, SAME, "ipfs://, the CID as CIDv1 in lowercase base32, nothing after a bare CID"],
  ["ipfs: a CIDv1 with a path", `${IPFS}/hello.txt`, A, null, SAME, "a slash and the path"],
  ["ipfs: a slash after a bare CID", `${IPFS}/`, A, null, IPFS, "nothing after a bare CID"],
  ["ipfs: a path that ends in a slash", `${IPFS}/docs/`, A, null, SAME, "an empty last segment after a path is kept"],
  ["ipfs: a CIDv0", `ipfs://${CID_V0}`, A, null, IPFS, "a Qm… CIDv0 is converted to CIDv1 in base32, keeping its multihash: version 1, codec dag-pb (0x70), sha2-256"],
  ["ipfs: a CIDv0 with a path", `ipfs://${CID_V0}/hello.txt`, A, null, `${IPFS}/hello.txt`, "the CID is converted, the path stays"],
  ["ipfs: a CIDv1 in base16", `ipfs://f${CID_HEX}`, A, null, IPFS, "multibase f: converted to base32, the same bytes"],
  ["ipfs: a CIDv1 in uppercase base16", `ipfs://F${CID_HEX.toUpperCase()}`, A, null, IPFS, "multibase F, its digits in uppercase: converted"],
  ["ipfs: a CIDv1 in uppercase base32", `ipfs://${CID.toUpperCase()}`, A, null, IPFS, "multibase B, its digits in uppercase: converted"],
  ["ipfs: a CIDv1 in base58btc", `ipfs://${CID_BASE58}`, A, null, IPFS, "multibase z: converted"],
  ["ipfs: a CIDv1 in base36", `ipfs://${CID_BASE36}`, A, null, IPFS, "multibase k: converted"],
  ["ipfs: a CIDv1 in uppercase base36", `ipfs://${CID_BASE36.toUpperCase()}`, A, null, IPFS, "multibase K, its digits in uppercase: converted"],
  ["ipfs: a base32 CID in mixed case", `ipfs://b${CID.slice(1).toUpperCase()}`, N, "bad-id", null, "a base's digits are in the case of its prefix: b with uppercase digits is no CID"],
  ["ipfs: not a CID", "ipfs://example.com/intro.html", N, "bad-id", null, "a DNS name where the CID belongs"],
  ["ipfs: a CIDv0 whose one spelling passes 2,048 bytes", `ipfs://${CID_V0}/${"x".repeat(LOCATOR_MAX - 8 - CID_V0.length)}`, N, "not-publishable", null, "2,048 bytes as given; the CIDv1 is 13 bytes longer, so the one spelling does not fit a record"],
  ["ipfs: an IPNS key in CID form", `ipfs://${IPNS_KEY}`, N, "mutable-name", null, "a k51… key is a well-formed CIDv1 whose codec is libp2p-key (0x72): it names an IPNS record, a pointer its owner moves, not content. Never an IPNS name, in ipns:// form or as a libp2p-key CID"],
  ["ipfs: the same IPNS key in base32", `ipfs://${IPNS_KEY_BASE32}`, N, "mutable-name", null, "the codec decides, not the multibase: the same key spelled bafz…"],
  ["ipfs: the same IPNS key in base16", `ipfs://${IPNS_KEY_BASE16}`, N, "mutable-name", null, "the same key spelled f0172…: version 1, codec 0x72"],
  ["ipfs: an ipns name", "ipns://docs.ipfs.tech/concepts/", N, "mutable-name", null, "a name its owner moves, not a location of fixed bytes. The convention forbids it, and the SDK refuses it with the same rule"],
  // Arweave
  ["arweave: a 43-character id", ARWEAVE, A, null, SAME, "ar:// and the id exactly as issued (base64url is case-sensitive)"],
  ["arweave: a slash after a bare id", `${ARWEAVE}/`, A, null, ARWEAVE, "nothing after a bare id"],
  ["arweave: an id with a path", `${ARWEAVE}/assets/kite.png`, A, null, SAME, "a path inside a manifest"],
  ["arweave: an uppercase scheme", `AR${ARWEAVE.slice(2)}`, A, null, ARWEAVE, "the scheme in lowercase; the id's case is kept"],
  ["arweave: an ArNS name", "ar://ardrive", N, "mutable-name", null, "a name its owner moves, not a location of fixed bytes. The SDK reports it as bad-id: to it, anything that is not a 43-character id is a bad id"],
  // web3://
  ["web3: a lowercase address and a chain id", WEB3, A, null, SAME, "the contract's address in lowercase hex and the chain id always written"],
  ["web3: a checksummed address", `web3://${getAddress(CONTRACT)}:31337/docs/kite.txt`, A, null, WEB3, "an SDK writes the address in lowercase"],
  ["web3: a query", `${WEB3}?version=2`, A, null, SAME, "the path and the query are written as given"],
  ["web3: no chain id", `web3://${CONTRACT}/docs/kite.txt`, N, "not-publishable", null, "readable (ERC-6860 reads it as chain 1), and never written: without the chain id the same address is another contract on another chain"],
  ["web3: a name", "web3://efs.eth:1/docs/kite.txt", N, "mutable-name", null, "never a name: its owner can point it at another contract"],
  ["web3: chain id 0", `web3://${CONTRACT}:0/docs/kite.txt`, N, "bad-web3", null, "a chain id is a positive number"],
  ["web3: a chain id with a leading zero", `web3://${CONTRACT}:01/docs/kite.txt`, N, "bad-web3", null, "one spelling per chain id: no leading zero"],
  ["web3: two colons", `web3://${CONTRACT}:1:2/docs/kite.txt`, N, "bad-web3", null, "the host is an address and one chain id"],
  ["web3: an 0X prefix", `web3://0X${CONTRACT.slice(2)}:1/docs/kite.txt`, N, "bad-web3", null, "the address is 0x and 40 hex digits; 0X is refused, not folded"],
  ["web3: a from-address", `web3://user@${CONTRACT}:1/docs/kite.txt`, N, "bad-web3", null, "userinfo is a from-address to ERC-6860, which the SDK does not read; it reports an unsupported locator, with no rule name"],
  ["web3: a fragment", `${WEB3}#top`, N, "bad-web3", null, "no fragment on any carrier: refused (the SDK: a bad path or query), not stripped"],
  // https and http
  ["https: an uppercase host", "https://Example.COM/Files/kite.txt", A, null, "https://example.com/Files/kite.txt", "the host as the URL parser writes it (lowercase), everything after it exactly as given"],
  ["https: an uppercase scheme", "HTTPS://example.com/Files/kite.txt", A, null, "https://example.com/Files/kite.txt", "the scheme in lowercase"],
  ["https: a query", "https://example.com/files/kite.txt?download=1", A, null, SAME, "a query is part of what the host serves: kept as given"],
  ["https: a port that is not the default", "https://example.com:8443/a", A, null, SAME, "a port other than the scheme's default is part of the host and is kept"],
  ["https: the default port", "https://example.com:443/A?x=Y", A, null, HTTPS_ONE, "443 is https's default port: the URL parser drops it, so one location is one record"],
  ["https: an empty userinfo", "https://@example.com/A?x=Y", A, null, HTTPS_ONE, "an empty userinfo carries no credential: the URL parser drops it"],
  ["https: an empty user name and password", "https://:@example.com/A?x=Y", A, null, HTTPS_ONE, "both empty: dropped, like the lone @"],
  ["https: an escape in the host", "https://ex%41mple.com/A?x=Y", A, null, HTTPS_ONE, "the URL parser decodes escapes in a host: %41 is A, and the host is written in lowercase"],
  ["https: every host difference at once", "HTTPS://@Example.COM:443/A?x=Y", A, null, HTTPS_ONE, "the scheme and the host in lowercase, the empty userinfo and the default port dropped; the path and the query keep their case"],
  ["https: no path", "https://example.com", A, null, SAME, "written as given: no slash is added"],
  ["https: a gateway URL of a Swarm root", `https://gateway.example/bzz/${ROOT}/`, A, null, SAME, "an https location like any other: the writer does not rewrite a gateway URL into the carrier's scheme. An uploader that knows it holds a Swarm reference writes bzz://"],
  ["https: a gateway URL of an IPFS CID", `https://gateway.example/ipfs/${CID}/hello.txt`, A, null, SAME, "an https location like any other; an uploader that knows it holds a CID writes ipfs://"],
  ["https: a path that only looks like a gateway's", "https://example.com/bzz/readme.txt", A, null, SAME, "nothing in an https path is read as a carrier's reference"],
  ["https: a fragment", "https://example.com/files/kite.txt#top", N, "not-publishable", null, "no fragment on any carrier: refused, not stripped"],
  ["https: no host", "https:///files/kite.txt", N, "not-publishable", null, "a URL parser reads the first segment as the host; a writer wants the host written after the two slashes"],
  ["https: userinfo", "https://kite:secret@example.com/files/kite.txt", N, "credential", null, "a user name and a password in a record that is public for as long as the chain exists"],
  ["https: a backslash", "https://example.com/files\\kite.txt", N, "bad-url", null, "a backslash is a slash to a browser and a letter to other tools: the stored string would not be one URL"],
  ["http: the default port", "http://example.com:80/a", A, null, "http://example.com/a", "80 is http's default port: dropped"],
  ["http: a plain http URL", "http://example.com/files/kite.txt", A, null, SAME, "http is written as https is: the host in lowercase, the rest as given. Whether a reader fetches plain http is the reader's policy"],
  ["http: userinfo", "http://kite:secret@example.com/", N, "credential", null, "a credential, as under https"],
  // data:
  ["data: a short text", "data:text/plain,hi", A, null, SAME, "a data: URL holds the bytes themselves: written as given"],
  ["data: no comma", "data:text/plain", N, "bad-url", null, "a data: URL is its media type, a comma and the payload"],
  // schemes the SDK has no reader for (sdkSupported false): the convention still has a spelling
  ["a scheme that does not exist yet", "kite+v2-beta.1://anywhere/kite.txt", A, null, SAME, "every scheme letter the grammar allows; the rule has no scheme allowlist, and the convention asks only a lowercase scheme and no fragment. The SDK has no reader for it and refuses to write it: its own policy"],
  ["the shortest locator", "a:b", A, null, SAME, "a one-letter scheme and one byte after the colon"],
  ["magnet:", "magnet:?xt=urn:btih:c12fe1c06bba254a9dc9f519b335aa7c1367a88a", A, null, SAME, "no reader in the SDK; the convention writes it as given"],
  ["ftp: with an uppercase scheme", "FTP://files.example/kite.txt", A, null, "ftp://files.example/kite.txt", "the scheme in lowercase; nothing else is touched (the host's case too: the convention knows no rule for this scheme)"],
  ["coap+tcp:", "coap+tcp://sensor.example/kite", A, null, SAME, "a scheme with a + in it"],
  ["an unknown scheme with a fragment", "kite:#top", N, "not-publishable", null, "no fragment on any carrier: refused, not stripped"],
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
    assert.equal(computed.reason === "encrypted-reference", keyShaped && ruleCode === 0, `${label}: keyShaped and the reason disagree`);
    if (computed.canonical !== null) {
      assert.equal(locatorRefusal(stringToHex(computed.canonical)), 0, `${label}: the canonical spelling is not admitted`);
      assert.equal(carriesKey(computed.canonical), false, `${label}: the canonical spelling is key-shaped`);
      assert.deepEqual(locatorSpelling(stringToHex(computed.canonical)), accepted(computed.canonical), `${label}: the canonical spelling is not its own canonical spelling`);
    }
    assert.ok(note, `${label}: a note`);
    const row = { label };
    if (printable) row.locator = given;
    return { ...row, locatorHex: hex, length: (hex.length - 2) / 2, ruleCode, class: computed.class, reason: computed.reason, keyShaped, sdkSupported: sdkSupported(hex), canonical: computed.canonical, note };
  });
  assert.equal(new Set(locators.map((l) => l.locatorHex)).size, locators.length, "two cases with the same locator");
  // every token has a case (the key rule's cases are computed, so its token is not required to have one here)
  for (const token of Object.keys(NEVER_PUBLISH_REASONS).filter((t) => t !== "encrypted-reference")) assert.ok(locators.some((l) => l.reason === token), `no case has the reason ${token}`);
  const count = (pick) => locators.filter(pick).length;
  const totals = {
    locators: locators.length,
    accepted: count((l) => l.class === A), neverPublish: count((l) => l.class === N), refused: count((l) => l.class === R),
    keyShaped: count((l) => l.keyShaped), keyShapedAdmitted: count((l) => l.keyShaped && l.ruleCode === 0),
    sdkUnsupported: count((l) => !l.sdkSupported),
    byReason: Object.fromEntries(Object.keys(NEVER_PUBLISH_REASONS).map((token) => [token, count((l) => l.reason === token)])),
  };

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
      writer: "the writer never repairs a locator: it converts the few spellings listed under rules (letter case, a CID's multibase, the slash after a Swarm root, percent-escapes) and REFUSES everything else. A query, a fragment, a 0x prefix, an empty segment, an escaped slash, a dot segment or a malformed escape is refused, never stripped or fixed. The reference here is a port of the v2 SDK's writer (checkLocator and canonicalLocator at sdk-v2 e65d0b5, branch feat/2026-12-01-swarm-release), and a differential run of the two over every case of this file shows no difference",
      rules: {
        everyCarrier: "the scheme in lowercase; no fragment (a locator with a fragment is refused); the one spelling must itself be publishable: at most 2,048 bytes and not key-shaped",
        "arweave, ipfs and swarm": "the scheme, an optional //, the id up to the first /, then the path. No query. A path is its UTF-8 bytes, segment by segment: each segment is percent-decoded as UTF-8 and written with every byte outside A-Z a-z 0-9 - . _ ~ as %XX in uppercase hex and no byte inside that set escaped. Refused: a . or .. segment (plain or escaped), an escaped slash inside a segment, an empty segment before the last, a malformed escape, escapes that are not UTF-8 text, a backslash. An empty LAST segment (a trailing slash) is kept",
        swarm: "bzz://, the 64-digit manifest reference in lowercase hex, one /, then the path. Uppercase digits are lowered and a missing slash after the root is written; a 0x prefix, the bah5… CID form, userinfo or a port are refused (bad-id). The path is empty when the manifest's index document is meant, never that document's own name. Never a 128-digit reference, an ACT reference, a feed, an ENS name or a /bytes reference",
        ipfs: "ipfs://, the CID as CIDv1 in lowercase base32 (b…: bafy…, bafk…). A CID in any multibase the SDK reads is converted, keeping its bytes: base32 (b, B), base58btc (z), base36 (k, K), base16 (f, F) and a Qm… CIDv0 (which becomes version 1, dag-pb, the same multihash). A base's digits are in the case of its prefix. Nothing after a bare CID (a lone / is dropped), else / and the path. Never an IPNS name, in ipns:// form or as a libp2p-key CID: a CIDv1 whose codec is libp2p-key (0x72: k51…, or the same key as bafz… or f0172…) names an IPNS record, a pointer its owner moves, and is refused (mutable-name) in every multibase. A content codec (dag-pb, raw and the rest) is unaffected",
        arweave: "ar:// and the 43-character id exactly as issued (base64url is case-sensitive); nothing after a bare id (a lone / is dropped), else / and the path. Never an ArNS name",
        web3: "web3://0x<40 hex>:<chainId> and the path and query as given: the address in lowercase hex (never a name, never 0X), the chain id always written, a positive number with no leading zero. No fragment",
        "https and http": "the host as the WHATWG URL parser serializes it (the parser fetch uses), then everything after the authority exactly as given: the path and the query keep their bytes. The parser's host: lowercase; the default port dropped (:443 on https, :80 on http; any other port kept; an empty port, host:, dropped); an EMPTY userinfo dropped (https://@h/ and https://:@h/ are https://h/); escapes in the host decoded (ex%41mple.com is example.com). Refused: non-empty userinfo (credential), a fragment, a backslash, a URL the platform's parser rejects, no host. An https URL is never rewritten into a carrier's scheme: a gateway URL (https://gateway.example/bzz/<reference>/) is an https location. An uploader that knows it holds a Swarm reference or a CID writes bzz:// or ipfs://",
        data: "written as given: a media type, a comma and a payload that decodes; no fragment",
        "any other scheme": "the scheme in lowercase, the rest as given; no fragment. The convention knows no further rule for a scheme it has no carrier rules for",
      },
      sdkSupported: "true on every case but those of a scheme the v2 SDK has no reader for (magnet:, ftp:, coap+tcp:, a:b, an invented scheme). For those the convention still has a spelling, so their class is the convention's (accepted, or never-publish for a fragment); the SDK refuses to write them as unsupported locators. An implementation may refuse to write a scheme it cannot read: that is its own policy, not this convention",
      limit: "an SDK handed bzz://<ref>/kite.txt cannot know that kite.txt is the manifest's index document without reading the manifest, so only the SDK that uploaded the file can promise the empty-path form. Nor can the text tell a Swarm feed or an access-controlled (ACT) reference from a public root: the SDK that made the reference knows",
      classes: {
        accepted: "the rule admits it (ruleCode 0) and an SDK may read it. canonical is the spelling an SDK writes for that location: equal to the locator when it already is that spelling. reason is null",
        refused: "the rule refuses it (ruleCode 5 or 6); canonical and reason are null",
        "never-publish": "the rule ADMITS it (ruleCode 0), and an SDK refuses to write it: it has no canonical spelling (canonical is null), reason is the fixed token of the rule that put it there (neverPublish.reasons) and the note says why. The class has more than one reason; test rule by rule",
      },
      keyShaped: "on every case, whatever its class: the verdict of the key-shape rule on the locator (neverPublish.keyShaped), computed by tools/locator-key-shape.mjs carriesKey and never typed. The class says what the chain and the convention do; keyShaped says what the shape rule says. An admitted locator with keyShaped true is never-publish with the reason encrypted-reference; a locator the chain refuses can be key-shaped too and stays refused",
      neverPublish: {
        keyShaped: {
          reason: "encrypted-reference",
          rule: "trim the locator. A data: locator is exempt. Delete every tab, line feed and carriage return (URL parsers do). Scan the result and, when it parses as a URL, the parsed URL's href as well (IDNA maps full-width hex digits in a host to ASCII). In each scanned form decode every run of %XX as UTF-8: valid text decodes as decodeURIComponent would give it; bytes that are not text count as the two hex digits each escape was written with. Split on runs of separators. The locator is key-shaped when any ONE token holds 128 or more hex-digit characters (0-9 a-f A-F), counted per token and NOT required to be consecutive",
          separators: "a separator is one of the eleven characters / ? # & = . @ : ; , + or a character of JavaScript's \\s class: U+0009 to U+000D (tab, line feed, vertical tab, form feed, carriage return), U+0020 (space), U+00A0 (no-break space), U+1680, U+2000 to U+200A, U+2028 (line separator), U+2029 (paragraph separator), U+202F, U+205F, U+3000 and U+FEFF. Nothing else separates: not - or _, not U+0085 (next line), not U+200B (zero-width space), not a letter of any script",
          byteOrderMark: "a UTF-8 byte-order mark (%EF%BB%BF) at the START of an escape run is dropped by the decode, so it joins what stands on either side of it (<64 digits>%EF%BB%BF<64 digits> is one token of 128). Anywhere else in a run it decodes to U+FEFF, which is in \\s and separates",
          controlCharacters: "separately from the shape: a locator with an embedded tab, line feed or carriage return is refused on write, key-shaped or not, because the stored string would not be the URL that is fetched. On chain such a locator is refused anyway (ruleCode 6), so its class here is refused",
          decoding: "a run of escapes is decoded as a whole and on its own. An escaped separator separates (%2F, %20, %C2%A0, %E2%80%A8); an escaped character that is no separator joins (%C3%A9, %C2%85, %E2%80%8B); a long escaped name in another script is text and holds no hex digit; a run that is not UTF-8 text (the raw bytes of a reference, %b0%93…) counts as its hex digits; a doubly escaped digit (%2562) leaves %62, whose two digits count. A malformed escape (%zz) is no escape: it is left as it is and changes nothing about the runs beside it",
          text: "keyShaped is the verdict on the locator read as UTF-8 text. A case given only as locatorHex is decoded as UTF-8 before the rule is asked",
          why: "128 hex digits are the shape of an encrypted Swarm reference: the 64-digit address, then the 64-digit decryption key. Whoever reads the record can read the plaintext, and a record is public for as long as the chain exists, so a published key can never be withdrawn. The rule is deliberately broad for that reason. The chain admits every such locator: a rule on an immutable contract that refused 128 digits would be evaded by a path, another letter case or a gateway URL",
          cost: "a locator that holds 128 hex digits in one token for another reason is refused too: an https URL whose file name is a SHA-512 digest, for example. That is the accepted cost",
          doesNotDetect: "a key re-encoded another way: as a base32 CID, as base64, split across two tokens",
          sameRule: "the same rule as the v1 SDK, the v1 Explorer and the v2 SDK, pinned here so that every implementation refuses the same locators. The tools twin is tools/locator-key-shape.mjs carriesKey, which mirrors the v2 SDK's carriesEncryptedReference at sdk-v2 main 69fd1f6 (PR efs-project/sdk-v2#40, head 7f38b65) byte for byte in behaviour: the same function as the v1 SDK's containsSwarmKey (efs-project/sdk#12). The cases labelled shape: mirror the SDK's test \"the shared key vectors\". Check an implementation against the keyShaped field of every case",
          order: "asked first, of the whole locator, before any scheme's own rules: an admitted locator that is key-shaped has the reason encrypted-reference whatever else is wrong with it. The one spelling of an accepted locator is asked again, and a key-shaped spelling is not-publishable",
        },
        reasons: Object.fromEntries(Object.entries(NEVER_PUBLISH_REASONS).map(([token, r]) => [token, { means: r.means, name: r.sdk ? "the v2 SDK's LocatorRule (what checkLocator reports as rule)" : "this file's own: the SDK refuses these with no rule name" }])),
        reasonsNote: "five tokens are the v2 SDK's exported LocatorRule names, so an implementation tests rule by rule against the same names; three are this file's own, for refusals the SDK reports with no rule. One case differs from the SDK's report, and its note says so: an Arweave name is mutable-name here and bad-id to the SDK",
      },
      totals: "totals at the top level counts the cases: by class, by reason token, key-shaped (and of those, admitted by the chain) and sdkSupported false. test/profiles/FilesLocatorVectors.t.sol counts the cases itself and requires the same numbers",
      reference: "tools/locator-vectors.mjs locatorSpelling computes the class, the reason and the canonical spelling of every case here (the key-shape rule first, by tools/locator-key-shape.mjs carriesKey), and the generator fails when it disagrees with the table of expectations, which states nothing about the cases labelled shape:. It is a port of the v2 SDK's writer and is held to it by a differential run",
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
    totals,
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
