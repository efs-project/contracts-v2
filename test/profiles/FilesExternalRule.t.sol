// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {IAcceptor, RefHeader} from "../../src/interfaces/IAcceptor.sol";
import {FilesExternalContentRule} from "../../src/profiles/FilesExternalContentRule.sol";
import {FilesUnitBase} from "./FilesUnitBase.sol";

/// @notice `files-external/1` (docs/LARGE-FILES.md): the structural locator law — a URI of 1..2,048 printable ASCII
///         bytes starting with an RFC 3986 scheme and at least one byte after the colon, with no scheme allowlist —
///         the 7-word head (the media type, the body's tail, is `FilesMediaType.t.sol`), the empty-sentinel reference and the context check; a fuzzed differential against a
///         byte-at-a-time reference of the law.
contract FilesExternalRuleTest is FilesUnitBase {
    FilesExternalContentRule internal ext;

    bytes32 internal constant BYTES_TYPE = keccak256("test/files/bytes-type");
    bytes32 internal constant BYTES_REF = keccak256("a files-bytes/1 record");
    bytes32 internal constant EMPTY = sha256("");
    string internal constant AR = "ar://AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

    function setUp() public override {
        super.setUp();
        ext = new FilesExternalContentRule();
    }

    function _external(uint256 length, bytes memory uri) internal pure returns (bytes memory) {
        return _external(length, uri, 2);
    }

    function _external(uint256 length, bytes memory uri, uint256 carrier)
        internal
        pure
        returns (bytes memory)
    {
        return bytes.concat(
            abi.encode(
                BYTES_REF, uint256(2), carrier, uint256(1), length, sha256("hello"), uri.length
            ),
            uri
        );
    }

    function _sentinel() internal pure returns (RefHeader[] memory) {
        return _header(BYTES_TYPE, 32, EMPTY, 0, 0);
    }

    function _ext(bytes memory b, uint8 code) internal {
        if (code == 0) _accepts(ext, _ctx(), b, _one(BYTES_REF), _sentinel());
        else _refuses(ext, _ctx(), b, _one(BYTES_REF), _sentinel(), code);
    }

    function _uri(bytes memory uri, uint8 code) internal {
        _ext(_external(5, uri), code);
    }

    /// `n` bytes: `a:` then `x`s.
    function _long(uint256 n) internal pure returns (bytes memory u) {
        u = new bytes(n);
        u[0] = "a";
        u[1] = ":";
        for (uint256 i = 2; i < n; ++i) {
            u[i] = "x";
        }
    }

    // ---- accepted: any scheme ----------------------------------------------------------------------------------

    function test_locators_of_every_scheme_are_admitted() public {
        _uri(bytes(AR), 0);
        _uri("ipfs://QmYwAPJzv5CZsnAzt8auVZRnGi2C2ZWfQ7eFMbB7xq4GoH/hello.txt", 0);
        _uri("ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi", 0);
        _uri("bzz://2477cc8584cc61091b5cc084cdcdb45bf3c6210c263b0143f030cf7d750e894d/", 0);
        _uri("web3://0x5a985f13345e820aa9618826b85f74c3986e1463:1/path/index.html", 0);
        _uri("https://example.org/a?b=c#d", 0);
        _uri("data:text/plain,hi", 0);
        // schemes that do not exist yet, with every scheme character class
        _uri("coap+tcp://host/x", 0);
        _uri("x-y.z9:1", 0);
        _uri("Z:z", 0);
        _uri("a:b", 0); // the shortest scheme with one byte after the colon
        // the printable boundaries 0x21 and 0x7e anywhere after the scheme
        _uri("a:!~!~", 0);
        _uri("a:\"#$%&'()*+,-./0123456789:;<=>?@[\\]^_`{|}~", 0);
    }

    /// Swarm (docs/LARGE-FILES.md "Carriers"). The rule reads no scheme, so every `bzz://` form is admitted; which
    /// of them an author should publish is the SDK's rule, never the chain's.
    function test_swarm_locators_are_admitted_in_every_form() public {
        string memory ref = "b09360f92e680471745d7e399f514c590b07609d741203f78ac021f03b4cdc9a";
        // a public manifest root: the recommended spelling ends with a slash, and the bare form is admitted too
        _uri(bytes(string.concat("bzz://", ref, "/")), 0);
        _uri(bytes(string.concat("bzz://", ref)), 0);
        // a file inside a collection, an escaped name, a query and a fragment
        _uri(bytes(string.concat("bzz://", ref, "/index.html")), 0);
        _uri(bytes(string.concat("bzz://", ref, "/assets/img/kite%20photo.png")), 0);
        _uri(bytes(string.concat("bzz://", ref, "/docs/a.txt?download=1#top")), 0);
        // a feed manifest's reference has the shape of a root: the chain cannot tell a pointer that moves from one
        // that never does. The descriptor's sha256 is what stays fixed; a feed that moved no longer verifies.
        _uri("bzz://4c8f6e1c0f2b5d3a9e7b1a6d8c4f2e0b7a5d3c1e9f8b6a4d2c0e8f6a4b2d0c1e/", 0);
        // an ENS name in place of the reference
        _uri("bzz://efs.eth/whitepaper.pdf", 0);
        // case is not folded: these are admitted, and each is a different record from its lowercase spelling
        _uri(bytes(string.concat("BZZ://", ref, "/")), 0);
        _uri("bzz://B09360F92E680471745D7E399F514C590B07609D741203F78AC021F03B4CDC9A/", 0);
        // an ENCRYPTED reference is 128 hex digits: the address and then the decryption key. It is a capability:
        // whoever holds the string can read the plaintext, and a record is public for ever. The rule admits it
        // because it cannot know what the digits mean (the same key hides as easily in a path, in another case or
        // behind an https gateway URL); the SDK refuses to build it and a client never shows it.
        _uri(bytes(string.concat("bzz://", ref, ref)), 0);
        _uri(bytes(string.concat("bzz://", ref, ref, "/")), 0);
        // a locator is not length-checked against any carrier's reference size
        _uri("bzz://b09360f9/", 0);
        // nor parsed as a URI: every one of these is admitted, and each belongs to the SDK's "never written" class
        _uri("bzz:x", 0); // no authority
        _uri("bzz:/x", 0);
        _uri(bytes(string.concat("bzz:///", ref)), 0); // an empty authority
        _uri(bytes(string.concat("bzz://user@", ref, ":1633/x")), 0); // userinfo and a port
        _uri(bytes(string.concat("bzz://", ref, "/a/../b/./c")), 0); // dot segments are not removed
        _uri(bytes(string.concat("bzz://", ref, "/%zz")), 0); // a malformed escape
        _uri(bytes(string.concat("bzz://", ref, "/trailing%")), 0);
        _uri(bytes(string.concat("bzz://0x", ref, "/")), 0); // a 0x prefix (Bee would read it as a name)
    }

    /// The 2,048-byte bound holds for a Swarm locator with a long path as for any other: 71 bytes of root, then
    /// 1,977 path bytes.
    function test_a_swarm_locator_at_the_length_bound() public {
        bytes memory root =
            "bzz://b09360f92e680471745d7e399f514c590b07609d741203f78ac021f03b4cdc9a/";
        assertEq(root.length, 71);
        bytes memory path = new bytes(1_977);
        for (uint256 i; i < path.length; ++i) {
            path[i] = i % 64 == 63 ? bytes1("/") : bytes1("a");
        }
        _uri(bytes.concat(root, path), 0);
        _uri(bytes.concat(root, path, "a"), 5); // 2,049 bytes
    }

    function test_swarm_locators_are_refused_only_by_the_general_law() public {
        string memory ref = "b09360f92e680471745d7e399f514c590b07609d741203f78ac021f03b4cdc9a";
        _uri(bytes(string.concat("bzz://", ref, "/a b.txt")), 6); // a raw space: escape it
        _uri(bytes(string.concat("bzz://", ref, "/caf", string(hex"c3a9"), ".txt")), 6); // raw UTF-8: escape it
        _uri(bytes.concat("bzz://", bytes(ref), "/", hex"0a"), 6); // a newline
        _uri("bzz:", 6); // nothing after the colon
        _uri(bytes(string.concat(" bzz://", ref, "/")), 6); // a leading space
    }

    function test_locator_lengths_and_word_boundaries() public {
        // every length across the first three words (the printable check runs a word at a time)
        for (uint256 n = 3; n <= 97; ++n) {
            _uri(_long(n), 0);
        }
        _uri(_long(2_048), 0); // the inclusive maximum
        (bool ok,) = _call(ext, _ctx(), _external(5, _long(2_048)), _one(BYTES_REF), _sentinel());
        assertTrue(ok);
    }

    function test_locator_gas_worst_cases() public {
        // a full-length locator, and a full-length scheme (the scheme scan is the byte-at-a-time part)
        bytes memory longScheme = new bytes(2_048);
        for (uint256 i; i < 2_046; ++i) {
            longScheme[i] = "a";
        }
        longScheme[2_046] = ":";
        longScheme[2_047] = "x";
        bytes[2] memory uris = [_long(2_048), longScheme];
        string[2] memory labels = ["2,048-byte locator", "2,046-byte scheme"];
        for (uint256 i; i < 2; ++i) {
            bytes memory body = _external(5, uris[i]);
            RefHeader[] memory sentinel = _sentinel(); // computed before the prank (sha256 is a call)
            vm.prank(address(stub));
            uint256 before = gasleft();
            bytes4 got = ext.accept(_ctx(), body, _one(BYTES_REF), sentinel);
            uint256 used = before - gasleft();
            assertEq(got, IAcceptor.accept.selector);
            assertLt(used, 300_000, "inside the closure default acceptor budget");
            emit log_named_uint(string.concat("files-external/1 accept gas, ", labels[i]), used);
        }
    }

    function test_external_domains_inclusive_bounds() public {
        _ext(_external(type(uint64).max, bytes(AR)), 0); // the length bound is inclusive
        _ext(_external(0, bytes(AR)), 0);
        assertEq(_external(5, bytes(AR)).length, 272, "seven words and 48 locator bytes");
    }

    // ---- refused: the locator law ------------------------------------------------------------------------------

    function test_malformed_locators_are_refused() public {
        _uri("", 5); // empty
        _uri(_long(2_049), 5); // one byte over
        _uri("https://example.org/a b", 6); // a space
        _uri(" https://example.org", 6);
        _uri("https://example.org/\n", 6); // a control byte
        _uri(bytes.concat("a:x", hex"00"), 6); // NUL
        _uri(bytes.concat("a:x", hex"7f"), 6); // DEL
        _uri(bytes.concat("a:caf", hex"c3a9"), 6); // non-ASCII (UTF-8 e-acute)
        _uri(bytes.concat("a:x", hex"80"), 6);
        _uri(bytes.concat("a:x", hex"ff"), 6);
        _uri("example.org/path", 6); // no colon
        _uri("abc", 6);
        _uri("1http://x", 6); // a scheme starting with a digit
        _uri("+a:x", 6);
        _uri(":x", 6); // an empty scheme
        _uri("https:", 6); // nothing after the colon
        _uri("a:", 6);
        _uri("ht_tp://x", 6); // a byte outside the scheme alphabet before the colon
        _uri("ht%74p://x", 6);
        _uri("a/b:c", 6);
    }

    function test_a_bad_byte_in_any_lane_is_refused() public {
        uint8[5] memory bad = [0x20, 0x7f, 0x80, 0x00, 0x09];
        uint16[9] memory at = [2, 5, 31, 32, 33, 63, 64, 1_000, 2_047];
        for (uint256 i; i < bad.length; ++i) {
            for (uint256 j; j < at.length; ++j) {
                bytes memory u = _long(2_048);
                u[at[j]] = bytes1(bad[i]);
                _uri(u, 6);
            }
        }
        // the last byte of a short locator, in every lane of the tail word
        for (uint256 n = 3; n <= 40; ++n) {
            bytes memory u = _long(n);
            u[n - 1] = 0x20;
            _uri(u, 6);
        }
    }

    function test_the_first_colon_in_every_lane() public {
        // "a" + "b"s + ":" + "x"s: valid iff the colon is not the last byte; a second colon never matters
        // each case's memory is released before the next (nothing outlives it): about 7,000 calls would otherwise
        // grow memory past the test's gas
        uint256 free;
        assembly ("memory-safe") {
            free := mload(0x40)
        }
        for (uint256 n = 2; n <= 70; ++n) {
            for (uint256 c = 1; c < n; ++c) {
                assembly ("memory-safe") {
                    mstore(0x40, free)
                }
                bytes memory u = new bytes(n);
                for (uint256 i; i < n; ++i) {
                    u[i] = i == 0
                        ? bytes1("a")
                        : i < c ? bytes1("b") : i == c ? bytes1(":") : bytes1("x");
                }
                _uri(u, c + 1 < n ? 0 : 6);
                if (c + 1 < n) {
                    u[n - 1] = ":"; // a later colon in the last lane
                    _uri(u, 0);
                    u[c - 1 == 0 ? 0 : c - 1] = c == 1 ? bytes1("1") : bytes1("_"); // a bad byte before it
                    _uri(u, 6);
                }
            }
        }
    }

    function testFuzz_locator_law_matches_the_reference(bytes memory uri) public {
        if (uri.length > 2_100) {
            assembly ("memory-safe") {
                mstore(uri, 2100)
            }
        }
        bool want = uri.length >= 1 && uri.length <= 2_048 && _reference(uri);
        uint8 code = uri.length == 0 || uri.length > 2_048 ? 5 : 6;
        _uri(uri, want ? 0 : code);
    }

    function testFuzz_prefixed_locators_match_the_reference(bytes memory tail, uint8 mode) public {
        // mostly printable inputs, so the scheme and colon branches are reached
        bytes memory head = mode % 4 == 0
            ? bytes("web3:")
            : mode % 4 == 1 ? bytes("x+1.-") : mode % 4 == 2 ? bytes("bzz://") : bytes("");
        bytes memory uri = bytes.concat(head, tail);
        for (uint256 i; i < uri.length; ++i) {
            if (mode & 0x80 != 0) uri[i] = bytes1(uint8(0x21 + uint8(uri[i]) % 0x5e));
        }
        if (uri.length > 2_048) {
            assembly ("memory-safe") {
                mstore(uri, 2048)
            }
        }
        bool want = uri.length >= 1 && _reference(uri);
        _uri(uri, want ? 0 : (uri.length == 0 ? 5 : 6));
    }

    /// The law one byte at a time.
    function _reference(bytes memory u) internal pure returns (bool) {
        for (uint256 i; i < u.length; ++i) {
            uint8 c = uint8(u[i]);
            if (c < 0x21 || c > 0x7e) return false;
        }
        if (!_isAlpha(uint8(u[0]))) return false;
        for (uint256 i = 1; i < u.length; ++i) {
            uint8 c = uint8(u[i]);
            if (c == 0x3a) return i + 1 < u.length;
            if (!_isAlpha(c) && !(c >= 0x30 && c <= 0x39) && c != 0x2b && c != 0x2d && c != 0x2e) {
                return false;
            }
        }
        return false;
    }

    function _isAlpha(uint8 c) internal pure returns (bool) {
        return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
    }

    // ---- refused: the head and the reference -------------------------------------------------------------------

    // L test_invalid_external_and_sentinel_fail_closed, test_new_type_does_not_reinterpret_old_type_or_descriptor
    function test_external_invalid_domains() public {
        _ext(_external(uint256(type(uint64).max) + 1, bytes(AR)), 4);
        bytes memory b = _external(5, bytes(AR));
        b[63] = 0x01;
        _ext(b, 4); // version 1 under the external Type
        _ext(_external(5, bytes(AR), 3), 4); // the retired ipfs carrier
        _ext(_external(5, bytes(AR), 0), 4);
        _ext(_external(5, bytes(AR), 1), 4);
        b = _external(5, bytes(AR));
        b[127] = 0x02;
        _ext(b, 4); // another hash algorithm
        // the prototype's v1 descriptor (352 bytes) is not reinterpreted: version 1 is refused
        bytes memory v1 = abi.encode(
            BYTES_REF,
            uint256(1),
            uint256(1),
            uint256(1),
            uint256(5),
            sha256("hello"),
            uint256(1),
            uint256(0),
            bytes32(0),
            uint256(5),
            sha256("hello")
        );
        _ext(v1, 4);
    }

    function test_external_locator_length_and_the_media_tail() public {
        bytes memory b = _external(5, bytes(AR));
        // bytes after the locator are the media type, judged by its grammar ("x" has no "/")
        _ext(bytes.concat(b, "x"), 9);
        _ext(bytes.concat(b, "text/plain"), 0);
        // a locator length past the body
        b[223] = bytes1(uint8(b[223]) + 1);
        _ext(b, 5);
        // a shorter locator length leaves the locator's last byte ("A") as the media type: refused
        b[223] = bytes1(uint8(b[223]) - 2);
        _ext(b, 9);
        _ext(new bytes(223), 2);
        // a length word claiming a 2,049-byte locator that is present
        _ext(_external(5, bytes.concat(_long(2_048), "x")), 5);
    }

    function test_external_requires_the_empty_sentinel() public {
        bytes memory b = _external(5, bytes(AR));
        _refuses(ext, _ctx(), b, _one(BYTES_REF), _header(BYTES_TYPE, 33, sha256("x"), 0, 0), 7);
        _refuses(ext, _ctx(), b, _one(BYTES_REF), _header(BYTES_TYPE, 32, sha256("x"), 0, 0), 7);
        RefHeader[] memory h = _sentinel();
        h[0].firstAdmission = 0;
        _refuses(ext, _ctx(), b, _one(BYTES_REF), h, 7);
        b[31] = bytes1(uint8(b[31]) ^ 1);
        _ext(b, 3);
        _refuses(ext, _ctx(), _external(5, bytes(AR)), _none(), h, 1);
    }

    function test_external_context_is_authenticated() public {
        _contextIsAuthenticated(ext, _external(5, bytes(AR)), _one(BYTES_REF), _sentinel());
    }

    function test_external_rule_is_a_plain_runtime() public {
        _codeChecks(address(ext), "FilesExternalContentRule");
    }
}
