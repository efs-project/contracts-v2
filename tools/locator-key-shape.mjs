// SPDX-License-Identifier: MIT
// The key-shape rule, alone in this file so that it and its test (tools/test/locator-key-shape.test.mjs) change
// together and nothing else has to: the tools' twin of the SDK's `carriesEncryptedReference`. Node built-ins only
// (`URL`, `TextDecoder`).
//
// `carriesKey(locator)` says whether a locator may carry the decryption key of an encrypted Swarm reference (128 hex
// digits: the address, then the key). A locator the chain admits and this rule answers yes for is never published
// by an SDK and never shown by a client (test/vectors/locators.json: class `never-publish`, reason `key-shaped`;
// docs/LARGE-FILES.md "One spelling per location"). tools/locator-vectors.mjs computes the `keyShaped` field of
// every vector from this function and types no verdict of its own.
//
// The rule, in order:
//   1. trim; a `data:` locator is exempt;
//   2. delete every tab, line feed and carriage return (URL parsers do);
//   3. scan the result and, when it parses as a URL, the parsed URL's `href` as well (IDNA maps full-width hex digits
//      in a host to ASCII);
//   4. in each scanned form decode every run of `%XX` as UTF-8: valid text decodes as `decodeURIComponent` would give
//      it; bytes that are not text count as the two hex digits each escape was written with;
//   5. split on runs of separators: one of the eleven characters `/ ? # & = . @ : ; , +`, or a character of
//      JavaScript's `\s` class (U+0009 to U+000D, U+0020, U+00A0, U+1680, U+2000 to U+200A, U+2028, U+2029, U+202F,
//      U+205F, U+3000, U+FEFF). Nothing else separates: not `-` or `_`, not U+0085, not U+200B;
//   6. key-shaped when any ONE token holds 128 or more hex-digit characters, counted per token and not required to
//      be consecutive.
//
// One more fact of step 4: a UTF-8 byte-order mark (`%EF%BB%BF`) at the START of an escape run is dropped by the
// decode, so it joins what stands on either side of it; anywhere else in a run it decodes to U+FEFF, a separator.
//
// Separately: a locator with an embedded tab or line break is refused on write, key-shaped or not, because the
// stored string would not be the URL that is fetched. The chain refuses such a locator anyway (the locator law,
// code 6).
//
// Deliberately broad, because a published key can never be withdrawn: an https URL with a 128-digit token for
// another reason (a SHA-512 digest as a file name) is refused too. It does not detect a key re-encoded another way
// (as a base32 CID, for example). The chain admits every key-shaped locator that holds only printable ASCII.
//
// The same rule as the v1 SDK, the v1 Explorer and the v2 SDK. This twin mirrors the v2 SDK's
// `carriesEncryptedReference` at sdk-v2 main 69fd1f6 (PR efs-project/sdk-v2#40, head 7f38b65), byte for byte in
// behaviour: the same function as the v1 SDK's `containsSwarmKey` (efs-project/sdk#12). The shape cases of
// test/vectors/locators.json mirror the SDK's test "the shared key vectors". When the SDK's rule changes, change
// this function and its test, regenerate the vectors (`pnpm release`) and read the diff of their `keyShaped`
// fields.

/** Whether `locator` (a string) may carry the decryption key of an encrypted Swarm reference. */
export function carriesKey(locator) {
  const trimmed = locator.trim();
  if (/^data:/i.test(trimmed)) return false;
  const joined = trimmed.replace(/[\t\n\r]/g, "");
  const forms = [joined];
  try { forms.push(new URL(joined).href); } catch { /* not a parseable URL: the raw form alone */ }
  return forms.some((form) =>
    decodeEscapeRuns(form).split(/[/?#&=.@:;,+\s]+/).some((token) => (token.match(/[0-9a-f]/gi) ?? []).length >= 128));
}
/** Each run of %XX decoded as UTF-8: valid text as decodeURIComponent would give it; anything else as the hex digits it was written with. Cannot fail. */
function decodeEscapeRuns(text) {
  return text.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
    const bytes = Uint8Array.from(run.slice(1).split("%"), (hex) => Number.parseInt(hex, 16));
    try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(""); }
  });
}
