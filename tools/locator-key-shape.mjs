// SPDX-License-Identifier: MIT
// The key-shape rule, alone in this file so that it and its test (tools/test/locator-key-shape.test.mjs) change
// together and nothing else has to: the tools' twin of the SDK's `carriesEncryptedReference`. Node built-ins only.
//
// `carriesKey(locator)` says whether a locator may carry the decryption key of an encrypted Swarm reference (128 hex
// digits: the address, then the key). A locator the chain admits and this rule answers yes for is never published
// by an SDK and never shown by a client (test/vectors/locators.json: class `never-publish`, reason `key-shaped`;
// docs/LARGE-FILES.md "One spelling per location"). tools/locator-vectors.mjs computes the `keyShaped` field of
// every vector from this function and types no verdict of its own.
//
// The rule, in order: trim; a `data:` locator is exempt; decode each well-formed `%XX` on its own (an ASCII byte
// becomes itself; a byte of 0x80 or above becomes `~`, which is neither a hex digit nor a separator; a malformed
// escape is left as it is); split into tokens on any run of `/ ? # & = . @ : ; , +` or whitespace; yes when any ONE
// token holds 128 or more hex-digit characters, counted per token and not required to be consecutive.
//
// Because each escape is decoded on its own, the digits of an escaped non-ASCII byte are never counted: a long
// escaped name is not key-shaped, with or without a malformed escape beside it. (A rule that decodes the whole
// locator and scans the raw text when that fails would count them beside a malformed escape: a false positive this
// rule does not have. An escaped key is caught either way, because each escape is itself two hex digits.)
//
// Deliberately broad, because a published key can never be withdrawn: an https URL with a 128-digit token for
// another reason (a SHA-512 digest as a file name) is refused too. It does not detect a key re-encoded another way
// (as a base32 CID, for example). The chain admits every such locator.
//
// The same rule as the v1 SDK, the v1 Explorer and the v2 SDK. This twin mirrors the v2 SDK's
// `carriesEncryptedReference` at sdk-v2 215beef, byte for byte in behaviour; when the SDK's rule changes, change
// this function and its test, regenerate the vectors (`pnpm release`) and read the diff of their `keyShaped` fields.

/** Whether `locator` (a string) may carry the decryption key of an encrypted Swarm reference. */
export function carriesKey(locator) {
  const trimmed = locator.trim();
  if (/^data:/i.test(trimmed)) return false;
  const decoded = trimmed.replace(/%([0-9a-fA-F]{2})/g, (_, h) => {
    const c = Number.parseInt(h, 16);
    return c < 0x80 ? String.fromCharCode(c) : "~";
  });
  return decoded.split(/[/?#&=.@:;,+\s]+/).some((token) => (token.match(/[0-9a-f]/gi) ?? []).length >= 128);
}
