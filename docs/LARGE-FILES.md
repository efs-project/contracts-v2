# Large files, external locations and `web3://`

Status: adopted 2026-11-24 on James's instruction ("support large on-chain files, even gigabyte files in the
future; Arweave, IPFS, Swarm and others for now; `web3://` designed into the core"). It revises design §12.1.
Nothing persistent is deployed, so the Types below are changed in place and keep their `/1` names.

## The model in one paragraph

A file revision either carries its bytes inline or names one **content descriptor** record. A content descriptor
says "these bytes have this length and this sha256" and where they are: one on-chain record, an on-chain **span
tree** of chunk records, or an external location given as a URI. Every piece is a content-addressed record, so
identical chunks, subtrees and files are stored once. Descriptors with the same sha256 are found together through
the digest index family, so anyone can add another location for the same bytes and a reader may use whichever
answers; the bytes always verify against the sha256, so the location needs no trust.

## Revision bodies (`files-root/1`, `files-child/1`)

```text
files-root/1   [fileSubject, form, …]            refs: none
files-child/1  [parentRecord, fileSubject, form, …]   refs: [ANY] (the parent revision)
form 0 INLINE   the rest of the body is the file's bytes (possibly empty)
form 1 CONTENT  exactly one more word: the id of an existing files-content/1 or files-external/1 record
```

The rule verifies form 1 with one hot read (`recordHeader(id).typeId` is one of the two descriptor Types), so a
revision can never name a descriptor that does not exist. Any other form refuses. The descriptor Type ids are
constructor state of the rules, like the existing sibling ids.

## On-chain bytes

- **`files-bytes/1`** `sha256(payload) ‖ payload`: one chunk. The rule no longer caps the body at 8,192 bytes; the
  Realm's `limits.maxBody` is the only bound, so a chain with cheaper state raises the chunk size by activation
  without a new Type. The empty payload stays the sentinel.
- **`files-span/1`** `[left, right, length]`, refs `[ANY, ANY]`, `refHeaderWords = 3`: a binary node. Each child is a
  `files-bytes/1` record (its payload length is `header.length − 32`, which must be nonzero) or another
  `files-span/1` record (its length is its word 2). The rule requires `length == len(left) + len(right)`, from the
  reference headers the kernel already loaded: no body loads, no extra reads. Two is the widest fan-out the
  acceptor ABI can verify this way (three header words: two child ids and the length). A span's record id commits
  to every chunk under it, and every chunk's sha256 was verified at admission, so a span tree is complete and
  correct by construction.
- **`files-content/1`** is ten words and a media tail, `[bytesRef, version, carrier, hashAlg, length, sha256, cipher,
  nonce12, plaintextLength, plaintextSHA256OrZero] ‖ media`: 320 bytes, then the media type as the rest of the body
  (see "Media types" below); its one reference is `ANY` and the rule checks the Type by
  carrier: `0` one `files-bytes/1` record (length and sha256 verified, as before); `1` the remote sentinel (as
  before); `2` a `files-span/1` root whose word 2 equals `length`. Lengths are bounded by `2^64 − 1`, not 1 MiB.
  For carrier 2 the whole-file sha256 cannot be recomputed on chain, so it is the author's claim exactly as it is
  for an external location; the verified commitment is the span root id, and a reader checks the sha256 after
  reading.

Canonical chunking for SDKs (`efs/chunking/1`, a convention, never enforced): fixed chunk payloads of 8,160 bytes
(a body of 8,192) except the last; the tree over `n` chunks is the chunk itself for `n = 1`, else
`span(tree(first k), tree(rest))` with `k` the largest power of two below `n`. Children are published before
their parents; a publication may carry several levels.

What a gigabyte means: 1 GiB is 131,587 chunks and 131,586 span nodes, depth 18. Measured under the S1 limits, an
8 KB chunk costs about 6.1M gas and a span node about 0.32M, so a gigabyte is on the order of 8 × 10^11 gas today:
the format carries it, the economics of a given chain decide whether anyone pays for it. Nothing in an id or a rule
limits it: record lengths are 32-bit, content lengths 64-bit, ordinals 48-bit. What limits it today is cost and
the per-publication byte limit (two 8 KB chunks per publication under the S1 limits). The levers that do not
change any id are the Realm limits (`maxBody`, `maxBodyBytesPerPublication`) and a cheaper body carrier (code
blobs, capability b6, design Q4): a record id is `keccak(type, body)` whatever stores the body.

## External locations (`files-external/1`)

`[bytesRef (the empty sentinel), version = 2, carrier = 2, hashAlg = 1, length, sha256, locatorLength] ‖ locator ‖
media`: a seven-word head (224 bytes), then the locator, then the media type as the rest of the body. The locator is a URI of 1..2,048 bytes, every byte printable ASCII (0x21..0x7e), starting with an RFC 3986 scheme
(`ALPHA *(ALPHA / DIGIT / "+" / "-" / ".") ":"`) and at least one byte after the colon. **There is no scheme
allowlist**: `ar://`, `ipfs://`, `bzz://`, `web3://`, `https://` and schemes that do not exist yet are all
admitted. A scheme list on an immutable rule is not a security boundary (rendering safety lives in the client),
is trivially evaded and cannot anticipate new schemes; this is the v1 ruling of 2026-06-19 (ADR-0056) carried
over. `length` is bounded by `2^64 − 1`. No remote proof is taken at admission; readers verify the sha256. The media
type is the same field as `files-content/1`'s, checked by the same function.

## Carriers: Arweave, IPFS, Swarm, `web3://`, https

A carrier, in this section, is a network that keeps a file's bytes outside this Realm's records (the word is also
used for the kernel's `carrierKind` and for the `carrier` word of the two descriptors; those are other things). EFS
treats every such network the same way: a location on any of them is one `files-external/1` record, the file's
identity is the descriptor's sha256 and length, and the carrier's own reference is only where to look. No carrier is
preferred by the rule, the kernel, the digest list or the gateway, and a carrier that is reached by a URI and does
not exist yet needs no change to any of them.

| Carrier | Locator | What the carrier's reference commits to | The bytes stay available while | A reader does |
|---|---|---|---|---|
| Arweave | `ar://<id>` | a signature: the id of a transaction or of a bundled data item (ANS-104) is the SHA-256 of its signature, never a hash of the bytes | the endowment funded by the one upfront fee keeps paying miners (the network's design goal, not a guarantee) | fetch, then check length and sha256 |
| IPFS | `ipfs://<CID>[/<path>]` | a tree of blocks over the bytes; the CID changes with the chunker (a one-block raw CID is the hash of the bytes) | some node pins them | fetch, then check length and sha256 |
| Swarm | `bzz://<reference>/[<path>]` | a manifest: the file's name and media type beside the root of its chunk tree | an unexpired postage batch still covers the chunks (rent, paid in xBZZ on Gnosis Chain; anyone who knows the batch id can top it up before it expires, and an expired batch cannot be revived) | fetch, then check length and sha256 |
| Ethereum | `web3://<contract>:<chainId>/<path>` | nothing: the contract answers what it answers | the chain keeps the contract | call, then check length and sha256 |
| the web | `https://<host>/<path>` | nothing | the host serves it | fetch, then check length and sha256 |

**One file, several carriers.** Every location of the same bytes carries the same sha256 in word 5, so the digest
list finds them together (family 15, the list `Keys.digestList(algorithm, sha256)`), whoever published each one. A
reader calls `IndexReads.postingSliceOf(familyId("digest"), 0, 0, keccak256(abi.encode(bytes32(1), sha256)), from,
n)`, which returns admission ordinals; `LedgerReads.admission` turns each into its record id. A publisher who wants
a file on Swarm and on IPFS publishes two records; a reader uses whichever answers and verifies. A file's revision names
ONE descriptor, and that is what its path serves; the other locations are found by the digest, never through the
path. A record is filed once, at its first admission, so the list holds one entry per distinct location record, in
admission order. Measured in `test/integration/FilesLargeFiles.t.sol` (Arweave, IPFS and Swarm locations of one
sha256 from two authors) and `test/periphery/EfsWeb3Gateway.t.sol`.

**The redirect alone is enough to fetch safely.** The `web3://` gateway answers a location with a `307` that carries
the locator (`Location`), the file's length (`x-efs-length`), its sha256 (`x-efs-sha256`), the location record's id
(`x-efs-descriptor`) and the declared media type (`x-efs-media-type`): "The gateway as built" below has the exact
set. A client that follows the redirect to a Swarm, IPFS or Arweave gateway caps the download at `x-efs-length`
before the first byte arrives, stops when the carrier sends more, and hashes what it got; it needs no second read
of the chain. `x-efs-withdrawn: 1` on the redirect says the location record has no live occurrence: no publisher of
the record stands behind it now ("Taking a location back").

**A Swarm file on every local chain.** The fixture seeds `docs/kite.txt` beside `docs/remote.txt` (step `G22.swarm`):
73 bytes at `bzz://b09360f92e680471745d7e399f514c590b07609d741203f78ac021f03b4cdc9a/`, a real public upload of
those bytes, with the media type `text/plain; charset=utf-8`. The fixture never fetches it; an SDK or a client test
can, and checks the length and the sha256 the record states.

**Why the sha256 is the identity and the carrier's reference is not.** A `bzz://` reference is the address of a
manifest, which records the file's name and media type beside the root of its chunk tree, so the same bytes uploaded
under another name or another media type have another reference (so does a file of more than one chunk uploaded at
another erasure-coding level, and an encrypted upload has a new random key each time). An IPFS CID changes with the chunker. An Arweave id is the hash of a
signature. Only the sha256 of the bytes is the same on every carrier, which is what lets one file live on several of
them and lets anyone add a location for bytes they did not publish.

**A location written by someone else needs no trust for a whole read, and all of it for a partial one.** After a
whole-file read the reader checks the sha256, so it does not matter who wrote the locator. A read of a range, or a
stream checked piece by piece against the carrier's own reference (a Swarm chunk tree, an IPFS block tree, an
Arweave data root), proves only that the bytes are what that reference names, and only when the reader checks the
proofs itself instead of trusting an HTTP gateway: it trusts whoever wrote the location. A reader that seeks before
it has the whole file uses a location named by the file's own author, or says the bytes are not yet checked.

**Following a stranger's locator tells a stranger's host who is reading.** Anyone can add a location for any
sha256, and the rule admits every scheme. The sha256 protects the bytes; it does not protect the reader. A reader
tries the descriptor the file's own revision names first, then locations published by authors in its lens, then a
bounded number of others; and from an author outside the lens it follows only locators it resolves through its own
node or chosen gateway (`bzz://`, `ipfs://`, `ar://`), never an `https:`, `http:`, `file:` or `data:` URL. A reader
that runs on a server treats every locator as untrusted input (a locator can name `localhost` or a private
address). A locator is never percent-decoded before it is put in a header or compared.

**What a location costs** (measured, `test/integration/MediaTypeMeasure.t.sol` `test_carrier_*`: one external file
with no media type, the whole publication). The locator's length in storage words is the only difference: an
Arweave locator is 48 bytes (2 words), an IPFS CIDv1 66 and a Swarm root 71 (3 words each).

| Locator | prague | amsterdam |
|---|---:|---:|
| `ar://…` (48 B) | 2,275,752 | 8,558,460 |
| `ipfs://<CIDv1>` (66 B) | 2,299,008 (+23,256) | 8,669,612 (+111,152) |
| `bzz://<root>/` (71 B) | 2,299,068 (+23,316) | 8,669,684 (+111,224) |

**Where this stops.** A new carrier reached by a URI needs nothing. A new FIELD does: the media type is the rest of
the body, so nothing can be appended, and another digest algorithm (`hashAlg` must be 1, and the digest list of
these Types is keyed by sha256) or a binary reference needs a new descriptor Type. The revision rules name exactly
two descriptor Types, so a new one also needs new revision Types, a new HEAD law and new readers. Nothing is
reserved in the record for that. A second commitment to the same bytes (a Swarm chunk-tree root, a BLAKE3 tree, a
CID) is instead a separate record keyed by the same sha256, trusted only from the file's own author: a convention
for a later digest spec, not a field.

**Limits.** 2,048 printable ASCII bytes hold every form above. The edge is a long non-ASCII path: percent-encoded,
1,977 bytes after a Swarm root is about 219 CJK characters. A deeper file is published as its own root.

### Swarm locators

- **A public root**: `bzz://<64 hex digits>/`. The reference is a manifest's address, and an empty path names the
  manifest's index document: the file itself for a single-file upload, the index page of a site. A collection with
  no index document answers 404 there and needs a path. Bee redirects the bare `bzz://<reference>` (the form ENS
  tooling prints) to the form with the slash.
- **A file inside a collection**: `bzz://<64 hex digits>/<path>`, each segment percent-encoded (RFC 3986). A space, a
  non-ASCII byte or a control byte is refused by the general locator law (code 6), never by a Swarm rule.
- **Not a `bzz://` location: a reference from Bee's `/bytes` endpoint.** It is the root of a chunk tree with no
  manifest, `/bzz/` cannot serve it, and it has no URI form today. Upload through `/bzz`.
- **An encrypted reference is 128 hex digits: the address, then the decryption key** (an encrypted manifest's
  reference too, with or without a path after it). The string is a capability: whoever holds it can read the
  plaintext, and a record is public for as long as the chain exists. It must never be put in a record, a log, a
  diagnostic or a URL. The rule admits it, because the rule cannot know what the digits mean and a rule that refused
  128 digits would be evaded by a path, a letter in another case or an https gateway URL (the reasoning of
  ADR-0056). **The SDK refuses to build such a location and a client never shows one**, by the key-shape rule of
  "One spelling per location" below, which every implementation shares. For private bytes, encrypt
  before uploading and publish the public reference of the ciphertext; the location's length and sha256 are then
  the ciphertext's. `files-external/1` has no words for a cipher. What the rules already admit is a pair: a
  `files-content/1` descriptor with the remote carrier (1) and cipher 1 states the nonce and the plaintext length
  for ciphertext of that sha256, and the `files-external/1` locations of the same sha256 meet it in the digest list.
  No reader or gateway interprets that pair yet (the gateway answers a remote-only descriptor 404, and a redirect
  carries no `x-efs-cipher`): an open item, tools/RELEASE.md §15.
- **An access-controlled (ACT) reference** opens nothing without its grant and is not a public location: never
  published either.

### On every carrier: pointers move, and storage ends

- **A pointer its owner moves is not a location of fixed bytes.** A Swarm feed (a feed manifest's reference looks
  exactly like a root, and the chain cannot tell them apart; Bee marks a response served through one with a
  `Swarm-Feed-Index` header) or ENS name (`bzz://name.eth/…`), an `ipns://` name, an Arweave ArNS name, any https
  URL. The bytes behind it change while the descriptor's sha256 does not: once it moves, the location stops
  verifying and a reader treats it as gone. EFS has its own way to change a file (a new revision at the HEAD), so a
  descriptor names fixed bytes.
- **Nothing in the record says how long a location will answer.** A Swarm batch runs out, a pin is dropped, a host
  closes. A location that stops answering is not wrong and is not removed: the record still says where the bytes
  were, and the same bytes can be given a new location by anyone who has them.

### Moving a file to another carrier

An author moves a file by an edit that names the new location: a child revision (`EfsFiles.editRef`) at the file's
HEAD. The sha256 is the same, so a client does not show it as a change to the file. The path and the file's object
link then redirect to the new location; the old revision's own link still redirects to the old one. Measured in
`test/periphery/EfsWeb3Gateway.t.sol` (a file moved from Arweave to Swarm).

### Taking a location back

True of every carrier. The publisher of a location withdraws their own occurrence of the record (a `WITHDRAW`
action; nobody else can, `E_WITHDRAW` code 3). Nothing is erased and the digest list keeps its entry, because a list
entry is never removed. What changes is the record: its `occurrences` falls by one and that admission row reads
`withdrawn`. A reader treats a location whose record has no live occurrence as one nobody stands behind any more
and tries it last. Anyone may publish the same location again (a new occurrence of the same record, no new list
entry). Measured in `test/integration/FilesLargeFiles.t.sol`.

A file whose revision names a location record with no live occurrence still redirects there: the gateway answers
the same `307` and adds `x-efs-withdrawn: 1`, for exactly as long as the RECORD has no live occurrence. The mark is a
fact about the record, whoever published it:

- it means no publisher of the record stands behind it now. It never means the bytes are wrong: they may still be
  there, and they still verify against the sha256 or they do not. A client may use the location, verified as
  always, and ranks it last;
- when two principals published the same location record, one withdrawal shows nothing: the other occurrence is
  live;
- when a file's author named a location record that only someone else published, that other person's withdrawal
  marks the author's file. The author did nothing;
- withdrawing the REVISION record's occurrence marks nothing: only the location record's occurrences count. A
  `files-content/1` descriptor is never marked: its bytes are on the chain.

**So an SDK that writes a file naming a location publishes (or re-publishes) the location record in the same
publication as the revision.** The file's own author then holds an occurrence of the record, and nobody else's
withdrawal can mark the file. Publishing a record that exists costs one more occurrence, not a second record, and
adds no list entry. Measured in `test/periphery/EfsWeb3Gateway.t.sol` (a second principal's occurrence takes the
header away; a withdrawn revision leaves a live location unmarked; a withdrawn content descriptor is served
unmarked).

### One spelling per location (`efs/locators/1`, a convention, never enforced)

A location record is its length, its sha256, its locator and its media type, and the chain compares all of it byte
for byte and folds nothing: `bzz://<ref>` and `bzz://<ref>/` are two records with two ids, so are `BZZ://…` and a
reference in capitals, and so is the same locator with another media type. So that the same location of the same
bytes always gives the same record id (and is stored once), an SDK writes one spelling of the locator, and the media
type in the canonical form of "Media types" below.

**The writer converts a short list of spellings and refuses everything else. It never repairs a locator.** A query, a
fragment, a `0x` prefix, an empty segment, an escaped slash, a dot segment and a malformed escape are refused, never
stripped or fixed: a writer that repaired them would publish a location its caller did not name. The rules are the v2
SDK's writer's (`checkLocator` and `canonicalLocator` at sdk-v2 `e65d0b5`, branch `feat/2026-12-01-swarm-release`),
which the reference in `tools/locator-vectors.mjs` ports function by function:

- **every carrier**: the scheme in lowercase. No fragment: a locator with one is refused. The one spelling must
  itself be publishable: a spelling longer than 2,048 bytes (escaping can lengthen a path, a CIDv0 grows 13 bytes) or
  key-shaped is refused;
- **Arweave, IPFS and Swarm**: the scheme, the id up to the first `/`, then the path. No query. A path is its UTF-8
  bytes, segment by segment: each segment is percent-decoded and written with every byte outside
  `A-Z a-z 0-9 - . _ ~` as `%XX` in uppercase hex and no byte inside that set escaped. Refused: a `.` or `..`
  segment (plain or escaped), an escaped slash inside a segment (`%2F`), an empty segment before the last (`a//b`),
  a malformed escape, escapes that are not UTF-8 text, a backslash. A trailing slash is kept;
- **Swarm**: `bzz://`, the 64-digit manifest reference in lowercase hex, one `/`, then the path. Capitals are
  lowered and a missing slash after the root is written. A `0x` prefix, the `bah5…` CID form, userinfo or a port
  are refused. The path is empty when the manifest's index document is meant, never that document's own name.
  Never a 128-digit reference, an ACT reference, a feed, an ENS name or a `/bytes` reference;
- **IPFS**: `ipfs://`, the CID as CIDv1 in lowercase base32 (`b…`: `bafy…`, `bafk…`). A CID in any multibase the SDK
  reads is converted, keeping its bytes: base32 (`b`, `B`), base58btc (`z`), base36 (`k`, `K`), base16 (`f`, `F`)
  and a `Qm…` CIDv0 (version 1, dag-pb, the same multihash). Nothing after a bare CID, else `/` and the path. Never
  an IPNS name, in `ipns://` form or as a libp2p-key CID: a CIDv1 whose codec is libp2p-key (0x72: `k51…`, or the
  same key spelled `bafz…` or `f0172…`) names an IPNS record, a pointer its owner moves, and is refused in every
  multibase. A content codec (dag-pb, raw and the rest) is unaffected;
- **Arweave**: `ar://` and the 43-character id exactly as issued (base64url is case-sensitive); nothing after a
  bare id, else `/` and the path. Never an ArNS name;
- **`web3://`**: `web3://0x<40 hex>:<chainId>` and the path and query as given. The address in lowercase hex (never
  a name, never `0X`), the chain id always written: a positive number with no leading zero. A URL without a chain
  id is readable and never written;
- **https and http**: the host as the WHATWG URL parser serializes it (the parser `fetch` uses), then everything
  after the authority exactly as given (the path and the query keep their bytes). The parser's host is lowercase;
  the default port is dropped (`:443` on https, `:80` on http; any other port is kept, an empty `host:` dropped); an
  EMPTY userinfo is dropped (`https://@h/` and `https://:@h/` are `https://h/`); escapes in the host are decoded
  (`ex%41mple.com` is `example.com`). So one location is one record however its host was typed. Refused: non-empty
  userinfo, a fragment, a backslash, a URL the platform's parser rejects, no host. **An https URL is never rewritten
  into a carrier's scheme**: `https://gateway.example/bzz/<reference>/` is an https location, and nothing in an
  https path is read as a reference. An uploader that knows it holds a Swarm reference or a CID writes `bzz://` or
  `ipfs://` itself;
- **any other scheme**: the scheme in lowercase, the rest as given, no fragment. An implementation may refuse to
  write a scheme it cannot read (the v2 SDK does: `magnet:`, `ftp:`, an invented scheme): that is its own policy,
  not this convention.

One limit: an SDK handed `bzz://<ref>/kite.txt` cannot know that `kite.txt` is the index document without reading
the manifest, so only the SDK that uploaded the file can promise the empty-path form. A reader accepts every
admitted spelling. Like `efs/chunking/1`, this is what SDKs write, not what the rule checks.

**Vectors.** `test/vectors/locators.json` (`efs/vectors/locators/1`, generated by `tools/locator-vectors.mjs` through
`pnpm release`, checked by `pnpm release:check`, asserted in `test/profiles/FilesLocatorVectors.t.sol` against the
real rule) gives 152 locators, each with the rule's code and one of three classes; `totals` in the file counts them:

- **`accepted`** (62): the rule admits it and an SDK may read it. `canonical` is the spelling an SDK writes for that
  location, equal to the locator when it already is that spelling. A bare root, capitals, a CID in another
  multibase, an uppercase host, a default port and an empty userinfo are accepted, each with its one spelling.
- **`refused`** (20): the rule refuses it (code 5 or 6). No record can hold it.
- **`never-publish`** (70): the rule ADMITS it and an SDK refuses to write it. It has no canonical spelling;
  `reason` is the fixed token of the rule that says so and its note says why.

| `reason` | Means | The name is |
|---|---|---|
| `encrypted-reference` | the key-shape rule below answers yes (`keyShaped` true) | the SDK's `LocatorRule` |
| `mutable-name` | a name its owner can point elsewhere: a `bzz://` name such as `bzz://site.eth`, an IPNS key in CID form under `ipfs://`, an `ipns://` locator, a `web3://` name; by this convention also an Arweave name (the SDK reports `bad-id`) | the SDK's `LocatorRule` |
| `bad-id` | the id after `ipfs://`, `ar://` or `bzz://` is not an id of that carrier (a `0x` prefix, userinfo or a port, no CID, no reference at all) | the SDK's `LocatorRule` |
| `bad-path` | the path after a carrier's id is not a plain encoded path (a query, a fragment, a dot segment, an escaped slash, an empty segment, a malformed escape, escapes that are not UTF-8, a backslash) | the SDK's `LocatorRule` |
| `not-publishable` | readable, but a spelling a writer never publishes: a fragment, a `web3://` URL with no chain id, an http(s) URL with no host, a one spelling longer than 2,048 bytes or key-shaped | the SDK's `LocatorRule` |
| `credential` | userinfo in an `http://` or `https://` URL | this file's (the SDK gives no rule name) |
| `bad-web3` | a `web3://` URL with a bad address or chain id, a from-address, a bad path or query, a fragment | this file's (the SDK gives no rule name) |
| `bad-url` | an http(s) URL with a backslash or one the platform's parser rejects; a `data:` URL with no comma or a payload that does not decode | this file's (the SDK gives no rule name) |

Every case also carries `sdkSupported`: false on the eight cases of a scheme the v2 SDK has no reader for, true on
all others. The reference agrees with the SDK's own writer on every vector and on a probe list of corner cases: a
differential run prints no difference, with one documented exception, the schemes the SDK cannot read, which it
refuses to write as unsupported locators.

**The key-shape rule** (reason `encrypted-reference`; the same rule in the v1 SDK, the v1 Explorer and the v2 SDK.
The tools' twin, `carriesKey`, is alone in `tools/locator-key-shape.mjs` and mirrors the v2 SDK's
`carriesEncryptedReference` at sdk-v2 main `69fd1f6` (PR efs-project/sdk-v2#40, head `7f38b65`), unchanged in
the writer's commit `e65d0b5`: the same function as the v1 SDK's `containsSwarmKey` (efs-project/sdk#12). Every
vector carries its verdict as `keyShaped`, whatever the case's class). A locator is
never published, and never shown, when it may carry the decryption key of an encrypted Swarm reference:

1. trim it; a `data:` locator is exempt;
2. delete every tab, line feed and carriage return (URL parsers do);
3. scan the result and, when it parses as a URL, the parsed URL's `href` as well (IDNA maps full-width hex digits in
   a host to ASCII);
4. in each scanned form decode every run of `%XX` as UTF-8: valid text decodes as `decodeURIComponent` would give
   it; bytes that are not text count as the two hex digits each escape was written with;
5. split on runs of separators;
6. the locator is key-shaped when any one token holds 128 or more hex-digit characters, counted per token and not
   required to be consecutive.

**A separator** is one of the eleven characters `/ ? # & = . @ : ; , +` or a character of JavaScript's `\s` class:
U+0009 to U+000D (tab, line feed, vertical tab, form feed, carriage return), U+0020 (space), U+00A0 (no-break
space), U+1680, U+2000 to U+200A, U+2028 (line separator), U+2029 (paragraph separator), U+202F, U+205F, U+3000 and
U+FEFF. Nothing else separates: not `-` or `_`, not U+0085 (next line), not U+200B (zero-width space), not a letter
of any script. One more fact of the decode: a UTF-8 byte-order mark (`%EF%BB%BF`) at the START of an escape run is
dropped, so it joins what stands on either side of it; anywhere else in a run it decodes to U+FEFF and separates.

So `bzz://<128 digits>`, the same in capitals, behind an https gateway, as a subdomain or a query value,
percent-escaped once or twice, written as 64 escaped bytes, or with its two halves joined by `-`, by an escaped
letter, by an escaped next-line control or zero-width space, or by an escaped byte-order mark are all key-shaped.
`bzz://<ref>/<64 digits>` is two tokens of 64 and an ordinary path; so are two halves with an escaped no-break space
or line separator between them (they decode to separators); and a long escaped name in another script is text and
holds no hex digit. The rule is deliberately broad, because a published key can never be withdrawn: an https URL
whose file name is a SHA-512 digest is refused too, and that is the accepted cost. It does not detect a key
re-encoded another way (as a base32 CID, for example). The chain admits every key-shaped locator of printable
ASCII, for the reason "Swarm locators" gives: the rule cannot know what the digits mean. The key-shape rule is asked
first, of the locator as given, and again of the one spelling: a spelling that is key-shaped is not publishable.

Separately, a locator with an embedded tab, line feed or carriage return is refused on write, key-shaped or not: a
URL parser deletes those bytes, so the stored string would not be the URL that is fetched. The chain refuses such a
locator anyway (code 6).

The file also carries the media type's canonical form for a list of spellings ("Media types" below) and the encoded
`files-external/1` body, Type id and record id of the canonical Swarm, IPFS and Arweave locations and of the seed's
`docs/kite.txt`. The locator bound is in the manifest: `release.json` `constants.files.locator` (`maxLength` 2,048,
the vectors' path and `efs/locators/1`). `tools/deploy-plan.mjs` has the JS twin of the law (`locatorRefusal`), and
its `filesExternalBody` refuses a locator the law refuses.

## Media types

Every content descriptor says what its bytes are: a MIME media type string (RFC 6838 `type/subtype` with optional
parameters), carried as the rest of the descriptor's body. No word stores its length: the record's length already
fixes it, and a length word that must equal `body.length − constant` would carry no information, cost a nonzero
storage word and add a refusal every SDK must mirror.

```text
files-content/1   [bytesRef, version, carrier, hashAlg, length, sha256, cipher, nonce12,
                   plaintextLength, plaintextSHA256OrZero] ‖ media     media = body[320:]
files-external/1  [bytesRef, version, carrier, hashAlg, length, sha256, locatorLength]
                   ‖ locator ‖ media                                  media = body[224 + locatorLength:]
```

- **The tail is final.** Because the media string is the remainder of the body, nothing can ever be appended after
  it: any further field for `files-content/1` or `files-external/1` needs a new Type, not an appended trailing field.
- **Absent is unknown.** An empty tail (a 320-byte content body, a location that ends with its locator) means the
  author did not say; a reader falls back to the name's extension.
- **The grammar** (`FilesProfile.mediaTypeRefusal`, shared by both rules): at most 255 bytes of `type "/" subtype
  [";" parameters]`. `type` and `subtype` are RFC 6838 restricted-names in **lowercase only**: 1..127 bytes, the first
  `a-z` or `0-9`, the rest `a-z`, `0-9` or one of `! # $ & - ^ _ . +`. Exactly one `/` comes before the first `;` (or
  the end). Everything from the first `;` to the end is printable ASCII including space (0x20..0x7e) and is not
  parsed further, so `video/mp4; codecs="avc1.42E01E, mp4a.40.2"` keeps its case and spaces, and `text/plain;` is
  admitted. No space or tab may come before the first `;`. The canonical form is `text/html; charset=utf-8`.
- **Why the chain checks it.** The `web3://` gateway emits the string in an HTTP header, so no control byte (CR, LF,
  NUL, tab) may ever be admitted; and a client compares `type/subtype` byte for byte to decide how to render, so mixed
  case cannot be admitted. Where this is stricter than RFC 6838 / RFC 9110 (uppercase names, whitespace or a tab
  before `;`, a tab after it, `*` wildcards, non-ASCII parameter bytes) the vectors say so case by case.
- **The SDK normalizes and refuses before it builds the plan.** It lowercases the type and subtype, and refuses an
  invalid string (with the grammar's reason) when it builds the plan, so a bad media type is never an on-chain
  revert. The chain never normalizes: `Text/HTML` is refused, not lowercased.
- **One spelling per media type** (a convention, never enforced, like `efs/locators/1`). The chain compares bytes,
  so `text/html;charset=utf-8` and `text/html; charset=utf-8` are both admitted and are two records. An SDK writes
  one form, the one the SDK's `normalizeMediaType` writes: the type and subtype in lowercase; then, when every
  parameter is `name=value` (the name a token, the value a token or a quoted string, no space around the `=`), each
  parameter written `; name=value` with one space after the `;`, the name in lowercase and the value exactly as given
  (a quoted string keeps its case and its quotes), and an empty parameter dropped. When any parameter is anything
  else (a bare word, `a = b`, an unterminated quote) the whole parameter list is kept exactly as given: the writer
  guesses nothing. When the one form would pass 255 bytes the spelling as given is kept. So `text/plain;` is written
  `text/plain`, `text/html; Charset=UTF-8` is written `text/html; charset=UTF-8`, and `text/plain; a = b` stays as
  it is. The JS twin is
  `mediaTypeCanonical` in `tools/deploy-plan.mjs`; `test/vectors/locators.json` `media` has the spellings, each with
  the chain's code and its canonical form.
- **Refusal codes.** `files-content/1`: 2 the body is shorter than 320 bytes, 11 the media tail is longer than 255
  bytes (a body above 575), 12 the grammar. `files-external/1`: 5 `locatorLength` outside 1..2,048 or the body shorter
  than `224 + locatorLength`, 8 the media tail is longer than 255 bytes, 9 the grammar. There is no "length does not
  match" case. The grammar's own reason (1..6) is returned by `mediaTypeRefusal` for a direct call.
- **Encrypted content** (cipher 1): the media type is public metadata about the plaintext. An author who does not want
  to disclose it leaves it empty.
- **Vectors.** `test/vectors/media.json` (`efs/vectors/media/1`, generated by `tools/media-vectors.mjs` through `pnpm
  release`, checked by `pnpm release:check`, asserted in `test/profiles/FilesMediaType.t.sol` against the grammar,
  both rules, `EfsFiles`, `Keys` and the release Type ids): encoded bodies with their Type and record ids, and about
  forty media strings with the grammar's code and each rule's code. Strings with non-printable bytes are hex only.

What it costs (measured 2026-11-25, `test/integration/MediaTypeMeasure.t.sol`, one cooled publication per row, the
whole file: chunk or location, descriptor, CREATE, revision, name, two binds):

| Media type | Small on-chain file, prague | amsterdam | External file, prague | amsterdam |
|---|---:|---:|---:|---:|
| none (empty) | 2,546,193 (−2,824) | 9,194,047 (−2,700) | 2,277,302 (+149) | 8,294,860 (+137) |
| `image/png` (9 B) | 2,569,949 (+20,932) | 9,305,711 (+108,964) | 2,278,530 (+1,377) | 8,296,088 (+1,365) |
| `text/html; charset=utf-8` (24 B) | 2,571,526 (+22,509) | 9,307,300 (+110,553) | 2,302,820 (+25,667) | 8,408,310 (+113,587) |
| the 71-byte Word type | 2,621,387 (+72,370) | 9,533,037 (+336,290) | 2,330,045 (+52,892) | 8,523,443 (+228,720) |

In brackets: the change from the same file before media types (small file 2,549,017 / 9,196,747, external file
2,277,153 / 8,294,723), all measured. It is storage: the tail takes `ceil` of its bytes in new words, and nothing else
changes. With no media type a content descriptor is one (zero) word shorter than before, hence slightly cheaper. The
external file here has an Arweave locator (48 bytes; "Carriers" above measures an IPFS and a Swarm one, each a word
longer). A 48-byte locator ends half way through a word, so a type of up to 16 bytes shares that word and costs an external
descriptor almost nothing.

The rules' own validation (the `accept` frame, `test/profiles/FilesMediaType.t.sol`, measured): `files-content/1`
4,419 gas with no media type, +1,141 for `image/png`, +2,526 for `text/html; charset=utf-8`, +6,473 for the docx type
and +22,297 for the 255-byte maximum; `files-external/1` (the 48-byte Arweave locator) 3,155, +1,119, +2,504, +6,451 and +22,275.
The grammar runs a byte at a time (about 87 gas a byte), far inside the 300,000 acceptor budget.

## `web3://`

Two directions, both in the core design:

1. **EFS content that lives at a `web3://` address** is an external location like any other: a `files-external/1`
   record whose locator is the `web3://` URL. This is the zero-infrastructure location every client type,
   including a contract, can read natively.
2. **EFS content served over `web3://`** is a reader, `EfsWeb3Gateway`: an immutable periphery contract outside
   the execution set that implements the ERC-5219 resource request mode (`resolveMode() = "5219"`,
   `request(string[] resource, KeyValue[] params) → (statusCode, body, headers)`) with ERC-7617 chunked bodies.
   `web3://<gateway>:<chainId>/0x<address>/<name>/…` (a home), `…/~efs/o/<folder id>/<name>/…` (any folder,
   the Realm root included, by its record id) or `…/@<principal>/<word>/…/<name>` (a shared path) walks FOLDER
   bindings by name under a lens (the address's own principal, or the folder's creator; `/@<principal>,…/` or
   `?lens=<principal>,<principal>` names it instead, and a shared path needs one), reads the file's
   HEAD revision, and answers: inline bytes as the body; a `files-content/1` descriptor's bytes, one chunk per
   response with a `web3-next-chunk` header walking the span tree in order; a `files-external/1` descriptor as a
   `307` with `Location: <locator>`; a directory as a listing. It needs no index (names resolve by point reads) and
   no kernel support: every fact it serves is a hot read or a facet read. Being a reader, it can be added, fixed
   and replaced after a freeze.

### The gateway as built (`EfsWeb3Gateway/1` and `EfsWeb3Content/1`)

One grammar, the shared link grammar of the tag spec (§5) and of the SDK (`parseLink`, `@efs/sdk/links`): an optional
lens segment first, then the next path segment decides the kind of path.

| First segment | Path | Meaning | Default lens |
|---|---|---|---|
| `0x` (or `0X`) + exactly 40 hex digits, either case | `/0x<address>[/<name>…][/]` | that address's **home** (its place, `bytes32(uint256(uint160(address)))`, design §12.5) | the address's own author identity, `Keys.principalFor(address, realmOrigin)`: the key principal of a key account, the Realm's contract principal of a contract (a Safe's home shows the Safe's own entries) |
| `~efs` | `/~efs/o/<folder id>[/<name>…][/]` | an **object link** to a folder (`0x` + 64 hex, a `files-directory/1` record id), the Realm root included, then the names below it (a path link) | the folder's creator (the directory record's body word 0, `abi.encode(creator, salt)`) |
| `~efs` | `/~efs/o/<file id>[/]` | an **object link** to a file (`0x` + 64 hex, its created subject id): the file's current HEAD under the lens, served exactly as a named file is; a name after it is `404 not found: file used as a folder` | the file's creator: the principal of the publication that created the subject (`LedgerReads.subjectInfo`) |
| `~efs` | `/~efs/v/<revision id>[/]` | a **revision link**: exactly that `files-root/1` or `files-child/1` record's bytes, whether or not it is anyone's HEAD | none: `lens` is ignored |
| `~efs` | any other `/~efs/…` form | `400 unknown system path` | |
| any other `~<app>` | `/~<app>/…` | an app: `501 apps are not served` (`/~` alone is `400 unknown system path`) | |
| anything else, any other segment starting `0x` or `@` included (`0xsplits`, `0x` and 39, 41 or 64 hex digits, a second `@…` segment) | `/<word>[/<word or name>…][/]` | a **shared path**: the named entries of a registered topic (below). Only `0x` and exactly 40 hex digits is an address, as on the chain (`topic-word/1` rule 6) and in the SDK's links; the gateway runs no word rule, so a segment the chain refuses as a word (`0Xabc`) is a word nobody can register (`404`) | none: a shared path has no owner, so without a lens it is `400 shared path needs a lens: /@<principal>/… or ?lens=` |

**The lens segment.** The first path segment may be `@` followed by 1 to 64 principals separated by `,`, in the forms
`lens` takes and parsed by the same code (`/@` alone and an empty item are `400 malformed principal`, more than 64
`400 too many principals`, a contract account in address form `400`). It applies to the path after it, whatever its
kind: `/@<L>/0x<address>/…`, `/@<L>/~efs/o/<id>/…`, `/@<L>/<word>/…`; on a revision link it is accepted and ignored,
as `lens` is. Only the first segment is a lens; a later `@…` segment is an ordinary name or word. A lens segment and a
nonempty `lens` parameter together are `400 lens given twice`, never a silent pick (an empty `lens=` is no lens, as
before). The lens lives in the path because a page served from EFS loads its styles and pictures by relative links,
which keep the path and drop the query: `/@<L>/humanode/site/index.html` and its `style.css` resolve in the same lens.

**A shared path** `/<w1>/…/<wk>` is the place of a registered topic, by the ids the chain derives
(`EfsTopics.pathId`: the `topic-word/1` page of `w1`, then `topic/1` children by `EfsTopics.childId`), computed from
the segment bytes as given (no case fold, no word rule). A place exists when a record of that id has the place's Type
(`topic-word/1` for one word, `topic/1` below), the test the chain applies to a registered topic; the first word must
be one, else `404 not found`. Each further segment `s` at place `P` reads the lens entry at `(FOLDER, P, keccak256(s))`
(first bound wins, a mask stops, unset and released fall through) and the sub-path, the child place of `P` by `s`:

- a lens entry bound to a directory: the walk continues in that folder, by the folder rules, whatever comes after;
- a lens entry bound to a file, where the link can ask for a file (the last segment, no trailing slash): the file,
  served as a named file is;
- else the sub-path, when it exists: the walk continues there;
- else `404`: `not found: removed` when the lens entry is masked, `not found: file used as a folder` when it is a
  file, `not found` otherwise.

So a lens author's entry wins over a sub-path of the same name wherever it can be what the link asks for: registering
a path is open to anyone, so "sub-path first" would let a stranger shadow the author's file, while an entry outside
the lens never wins, so a stranger's file cannot shadow a sub-path. A path that ends at a place (with or without a
trailing slash) lists it: one page of `FilesPageReader.listDirectory(place, lens…)`, the same JSON as a folder, with
`x-efs-record: <place id>` and `x-efs-listing`; it holds the lens's named entries only, not the sub-paths. Without a
page reader it is `200 directory`. Each segment costs about one head read per lens principal and one `recordHeader`.

Query: `?lens=<principal>,<principal>…` (or the lens segment) replaces the default lens with exactly the listed principals (64 at most), so
another author's entry is served only when the lens names that author (`?lens=<them>,<owner>` puts them first). A
principal is 64 hex digits, `0x` + 64 hex digits, or `0x` + 40 hex digits for a key account (an EOA or an EIP-7702
account); a contract account in address form is `400` (its principal depends on the Realm, so name it by id). Hex is
case-insensitive. `&offset=<n>` (decimal, default 0) is the first byte served. A large file is one chunk per
response; the `web3-next-chunk` header carries the URL of the next one (the request's own path, the lens segment
included, then `?offset=` and, when the lens came from the parameter, `&lens=`; a revision link carries no `lens`), so
an ERC-7617 client streams the whole file. Names are 1..255 bytes, with no cap on their number. A trailing slash is
ignored in a folder walk; on a shared path it asks for a place or a folder. A segment holding `;` (a view; the chain
refuses `;` in names and words) is `501 views are not served`. For each name, and for a file's HEAD, the first principal of the lens with a
live binding wins; a mask stops the walk (`404`); unset and released fall through, so a file whose creator released
their HEAD answers `404 not found: no revision` under the creator's lens, exactly as a named file with no HEAD does.

An object link's id is routed by what it is: a `files-directory/1` record is a folder, a created subject is a file,
and an id that is a record of any other Type (a file revision, a name, a descriptor) is `501 object not served`:
object links are the default way to share, so an existing thing's id is never answered as absent. A revision link to
an existing record that is not a revision, or to a created subject, is `501 object not served` too. Only an id that is
neither a record nor a created subject is `404 not found`; neither link is ever an empty listing. A malformed object
or revision id is `400 malformed id` (a first segment that is not an address is a word, never a malformed id); a revision link without its id or with a segment after it is `400 malformed revision
link` (the SDK's `bad-id`). A home itself carries `x-efs-home: 0x<40 hex>` (lowercase) instead of `x-efs-record`: a
home is an address, never a record; a folder (by id or below a home) carries `x-efs-record`. A bare `/~efs/o/<folder
id>` answers the directory itself, as a home's own path does. A file served by an object link or a revision link has
no name, so without a declared media type its `Content-Type` is `application/octet-stream`. The Realm root's sample
URL is `web3://<gateway>:<chainId>/~efs/o/<root directoryRecordId>/` (`readers.web3Gateway.seedUrl` in
`efs-deployment.json`); `ROOT_DIRECTORY` stays the gateway's configuration (the root's id), never a default. Until
step 4 the first segment was a principal (`/<principal>/…`, the Realm root through that principal's lens) and
`/~home/0x<40 hex>/…` was the home; both are gone.

**Two contracts, one address.** The `web3://` address is `EfsWeb3Gateway`: it parses the URL, routes the first
segment, walks names, applies the lens, selects the HEAD and serves listings. The revision it selects is served by
`EfsWeb3Content` (`IWeb3Content.serveRevision(revision, file, name, offset)`): the reader-side HEAD law against
`file` (0 for a revision link), the inline bytes, a descriptor's chunk found by descending the span tree, a location's
`307`, and every content header; it returns the next chunk's offset and the gateway writes `web3-next-chunk`, so URLs
stay the gateway's. The split is sound because the content server holds no state and has no owner; the gateway
reaches it by `STATICCALL` at an immutable address (`CONTENT`) and records its runtime codehash (`CONTENT_CODEHASH`,
checked on every call: `500 content server changed`, unreachable after EIP-6780 since the server has no
`SELFDESTRUCT`, `CREATE` or `DELEGATECALL`), so it cannot be swapped; and every input it takes is one a URL can name
(`/~efs/v/<revision>?offset=<n>` serves the same bytes), so a direct call reveals nothing the gateway does not. Its
refusals are the same `E_WEB3_STATUS(status, reason)` reverts and pass through `request` as statuses. Sizes (prague,
via-IR): `EfsWeb3Gateway` 16,932 B and `EfsWeb3Content` 9,371 B of the 19,660 B budget (2,728 B and 10,289 B of headroom; the
single gateway was 19,628 B). The split also restored the five distinct 500 bodies merged for size on 2026-11-25:
`HEAD law: target is not a record` (a HEAD whose target is not a record), `HEAD law: target not a revision`, `HEAD
law: short revision`, `HEAD law: revision of other file`, and `listing refused` (the pager answered a status other
than PRESENT; `listing failed` stays for a pager that reverts). Measured in `test/periphery/EfsWeb3GatewayForms.t.sol`,
`EfsWeb3GatewayLinks.t.sol`, `EfsWeb3GatewayHome.t.sol`, `EfsWeb3GatewayUrl.t.sol`, `EfsWeb3GatewayShared.t.sol`
and `EfsWeb3Gateway.t.sol`.

| Status | When |
|---|---|
| 200 | a file's bytes or one chunk of them; a directory as JSON `{"entries":[{"name","kind"}…],"complete":bool}` |
| 307 | the file is a `files-external/1` location: an empty body, `Location` carries the URI byte for byte, `x-efs-length` and `x-efs-sha256` what to expect there, `x-efs-descriptor` the location record, `x-efs-media-type` its declared media type, `x-efs-withdrawn: 1` when its publisher took it back; no `Content-Type` |
| 400 | malformed address, id, lens principal or offset; a revision link without its id or with more after it; an unknown system path; an empty name; too many principals; a lens given twice; a shared path without a lens |
| 404 | no such name or place (a word nobody registered), a hidden (masked) name or HEAD, a file used as a folder, an id that names nothing, no revision, remote-only content |
| 416 | `offset` at or past the end (offset 0 of an empty file is `200`) |
| 500 | a broken Files invariant (wrong Type or length, a missing tree node, a HEAD law breach), a refused or failed listing |
| 501 | a link form not served by this gateway: an app (`/~<app>/…`), a view (`;` in a segment), an object link to an existing object that is neither a folder nor a file (a revision, any other record), or a revision link to an existing object that is not a revision — never `404` |
| 503 | another ledger layout, or a read the facet refuses |

Headers of a 200 that serves a file, in this order: `Content-Type` (a `files-content/1` descriptor's declared media
type when it has one, else from the last name's extension, `application/octet-stream` when there is no name),
`x-efs-record` (the revision record), `x-efs-descriptor` (the `files-content/1` record the revision names; an inline
file has no descriptor and no such header), `X-Content-Type-Options: nosniff` (only with a declared media type, so
a browser cannot upgrade an author's `text/plain` to HTML; the extension path is unchanged and sends none),
`Content-Length` (the whole file), `x-efs-sha256` (the descriptor's digest: for a span tree it is the author's
claim, verify after reading), `x-efs-cipher` (a nonzero cipher word) and, from the gateway, `web3-next-chunk` when
the chunk is not the last. An inline file carries three of them (`Content-Type`, `x-efs-record`, `Content-Length`);
the fullest response carries all eight.

Headers of a 307, exactly these and in this order:

| Header | Value | Present |
|---|---|---|
| `x-efs-record` | the revision record's id | always |
| `x-efs-descriptor` | the id of the `files-external/1` record the revision names | always |
| `x-efs-sha256` | the record's word 5: the sha256 the bytes must have (the author's claim; verify after reading) | always |
| `x-efs-length` | the record's word 4: the file's length in bytes, in decimal, as `Content-Length` is written | always |
| `Location` | the locator, byte for byte | always |
| `x-efs-media-type` | the declared media type | only when the location declares one |
| `x-efs-withdrawn` | `1` | only when the location record has no live occurrence |

A 307 has **no `Content-Type`**: a redirect has no body, and the type guessed from the name could disagree with the
declared media type (until this release a location named `ens.pdf` and declared `image/png` answered `Content-Type:
application/pdf` beside `x-efs-media-type: image/png`).
A client that does not follow the redirect learns the type from `x-efs-media-type`, and falls back to the name's
extension itself when there is none. `x-efs-length` is not `Content-Length`, because the response's own body is
empty. `x-efs-withdrawn: 1` means the location record has no live occurrence: no publisher of the record stands
behind it now. It never means the bytes are wrong ("Taking a location back"): a client may still use the location,
verified by the sha256, and ranks it last. The header counts
are pinned in `test/periphery/EfsWeb3Gateway.t.sol`: a 307 has five to seven headers, a descriptor's 200 five to
eight, an inline 200 three.

A directory's 200 carries `x-efs-record` (or `x-efs-home`), `Content-Type` and `x-efs-listing: complete|partial`. A
descriptor shorter than its words, or a location whose locator length is 0 or runs past the body, is a 500.
`request` never reverts for anything a URL can cause. A directory lists one page of 64 entries; a longer directory
is `partial`.

Measured in the suites (cold storage): an inline file 0.21M gas, an 8,160-byte chunk at tree depth 3 about 1.36M, a
7-entry listing 0.93M (the content server's `STATICCALL` and its own layout check add a few thousand gas to a file
read). A local fixture deploys both contracts (`readers.web3Gateway` in `efs-deployment.json`, with the content
server's address and codehash under `content` and a ready `seedUrl`, the seed root by id) and `verify` reads the four
seed files back through it, following `web3-next-chunk` and checking each location's 307 header by header, reads the sample file by its object link and by its revision
link and `docs/big.bin` chunk by chunk through both, and checks the forms (a shared path without a lens 400, `~home`
an app 501, a principal id first segment a shared path 400, the sample file's revision record as an object link 501, a revision link to the root folder
501, an id that names nothing 404 through both links, a revision link without an id 400, the fixture account's own
empty home).

The shared root has no named path: it is a folder like any other, reached by its id (ruled 2026-11-25 with the link
grammar). A shared path is a registered topic's named entries, never a folder's name.

## What a size costs on chain (measured 2026-11-24)

Measured in `test/integration/FilesLargeFiles.t.sol` on both schedules (`docs/GAS-SCHEDULES.md`); the totals for
whole files are computed from those rows. A chunk is 8,160 file bytes in an 8,192-byte record.

| Row | Today (prague) | After Glamsterdam (amsterdam) |
|---|---:|---:|
| One more chunk in a publication | 6.09M | 28.88M |
| Per 1,000 file bytes | 0.75M | 3.54M |
| One more span node | 0.32M | 1.05M |
| A publication's fixed part | 0.39M | 1.28M |
| The finish (descriptor, revision, name, CREATE, two binds) | 1.50M | 5.31M |
| A two-chunk publication, measured whole | 12.57M | 59.04M |

What bounds one publication: the Realm limits allow 16,384 body bytes (two chunks). Today the 16.78M per-transaction
gas cap allows the same and no more: a third chunk would need 18.7M. After Glamsterdam the cap counts execution gas
only (about 3.8M per chunk, derived), so gas no longer binds per transaction; the total (59M for two chunks) then
has to fit the chain's block limit, which may force one chunk per publication.

| File | Chunks | Publications | Gas today | Gas after Glamsterdam | Wallet prompts, native lane | Prompts with a session |
|---|---:|---:|---:|---:|---:|---:|
| 100 KB | 13 | 7 | 87M | 402M | 7 | 1 |
| 1 MB | 123 | ≈ 64 | 815M | 3.77 billion | ≈ 64 | 1 |
| 10 MB | 1,226 | ≈ 638 | 8.11 billion | 37.5 billion | ≈ 638 | 1 |

A session (`docs/SESSION-LANE.md`) changes the prompt column only: the publications, the gas and the number of
transactions stay the same, plus an estimated 0.17M per publication today (0.8M after Glamsterdam). For scale, at a
60M block gas limit (an assumption, not checked against any chain) a 1 MB file is the gas of about 14 full blocks
today and a 10 MB file about 135. At a gas price of 1 gwei, 1 MB costs about 0.8 ETH today. Span publications are
bounded by gas before the 64-action limit (a span node costs about 0.38M when its children are cold, as they are in a transaction of its own, so about 43 reach the cap and 36 fit with headroom; the 0.32M row above was measured warm), so a client must split by the
gas quote and not only by action and byte counts.

## What changes in the repository

`src/profiles/` (the four rules above, the new `FilesSpanRule`, `FilesTypes`), `src/lib/EfsFiles.sol` (encoders, the
canonical chunker), the Files suites and fixtures, the genesis plan (ten Files Types), and
`src/periphery/EfsWeb3Gateway.sol` and `src/periphery/EfsWeb3Content.sol` with `src/interfaces/IWeb3Gateway.sol` and
`src/interfaces/IWeb3Content.sol`. The kernel, the registry, the index, the readers' laws and the final
validator are untouched.
