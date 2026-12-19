// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Web3GatewayHarness} from "../harness/doubles/Web3GatewayHarness.sol";
import {CodeScan} from "../../src/lib/CodeScan.sol";
import {EfsWeb3Gateway} from "../../src/periphery/EfsWeb3Gateway.sol";
import {EfsWeb3Content} from "../../src/periphery/EfsWeb3Content.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {Action, ActionKind, FamilyId, Purpose, TypeId} from "../../src/interfaces/Actions.sol";
import {IIndexReads} from "../../src/interfaces/IIndexReads.sol";
import {ILedgerHot} from "../../src/interfaces/ILedgerHot.sol";
import {IFilesPageReader} from "../../src/interfaces/Readers.sol";
import {KeyValue} from "../../src/interfaces/IWeb3Gateway.sol";
import {Status} from "../../src/interfaces/Results.sol";

/// @notice `EfsWeb3Gateway` end to end on the real Files Realm (kernel, registry, generation-1 index, facets, page
///         reader): inline and edited files, a 40 KB chunked file fetched by following `web3-next-chunk` and checked
///         against its sha256, mid-chunk offsets and 416, a 79-chunk depth-7 tree with an escaped name, external
///         locations (307), remote-only (404) and encrypted (as stored) descriptors, the Lens law over two
///         principals (fall-through, mask beats fall-through), listings (JSON, escaping, coverage header, no-pager
///         variant), the reader-side HEAD law (500), gas and the plain-runtime and size gates.
contract EfsWeb3GatewayTest is Web3GatewayHarness {
    function setUp() public {
        _setUpGateway();
    }

    /// The root folder by id with `principal` first in the lens (what `/<principal>/…` meant before the link
    /// grammar): `rest` is `/<names>[?query]`; an existing `lens=` gets `principal,` in front.
    function _u(string memory principal, string memory rest) internal view returns (string memory) {
        bytes memory s = bytes(rest);
        for (uint256 i; i + 5 <= s.length; ++i) {
            if (keccak256(_cut(s, i, i + 5)) == keccak256("lens=")) {
                return string.concat(
                    R, string(_cut(s, 0, i + 5)), principal, ",", string(_cut(s, i + 5, s.length))
                );
            }
        }
        for (uint256 i; i < s.length; ++i) {
            if (s[i] == "?") return string.concat(R, rest, "&lens=", principal);
        }
        return string.concat(R, rest, "?lens=", principal);
    }

    // ---- surface ------------------------------------------------------------------------------------------------

    function test_resolve_mode_and_reader_getters() public view {
        assertEq(gw.resolveMode(), bytes32("5219"));
        assertEq(gw.ledger(), address(r.ledger));
        assertEq(gw.layoutId(), r.hot.layoutId());
        assertEq(gw.facetVersion(), 1);
        assertEq(gw.READS(), address(reads));
        assertEq(gw.VIEWS(), address(views));
        assertEq(gw.PAGER(), address(reader));
        assertEq(bare.PAGER(), address(0));
        assertEq(gw.ROOT_DIRECTORY(), rootDir);
        assertEq(gw.DIRECTORY_TYPE(), typeIds[T_DIRECTORY]);
        // the content server: pinned by address and codehash, bound to the same ledger and facet
        assertEq(gw.CONTENT(), address(content));
        assertEq(gw.CONTENT_CODEHASH(), address(content).codehash);
        assertEq(bare.CONTENT(), address(content));
        assertEq(content.ledger(), address(r.ledger));
        assertEq(content.layoutId(), r.hot.layoutId());
        assertEq(content.facetVersion(), 1);
        assertEq(content.READS(), address(reads));
        assertEq(content.ROOT_TYPE(), typeIds[T_ROOT]);
        assertEq(content.CHILD_TYPE(), typeIds[T_CHILD]);
        assertEq(content.CONTENT_TYPE(), typeIds[T_CONTENT]);
        assertEq(content.EXTERNAL_TYPE(), typeIds[T_EXTERNAL]);
        assertEq(content.BYTES_TYPE(), typeIds[T_BYTES]);
        assertEq(content.SPAN_TYPE(), typeIds[T_SPAN]);
    }

    function test_runtime_is_plain_and_within_budget() public {
        bytes memory code = address(gw).code;
        assertEq(CodeScan.scan(code), 0, "no DELEGATECALL, CALLCODE, SELFDESTRUCT, CREATE, CREATE2");
        emit log_named_uint("EfsWeb3Gateway runtime bytes", code.length);
        assertLe(code.length, 19_660, "the 19,660 B runtime budget");
        // the split's purpose: both halves keep at least 2,500 B of the budget free
        assertLe(code.length, 19_660 - 2_500, "EfsWeb3Gateway headroom");
        code = address(content).code;
        assertEq(
            CodeScan.scan(code), 0, "the content server is plain too: its code can never change"
        );
        emit log_named_uint("EfsWeb3Content runtime bytes", code.length);
        assertLe(code.length, 19_660 - 2_500, "EfsWeb3Content headroom");
    }

    // ---- inline and edited files --------------------------------------------------------------------------------

    function test_inline_file_with_headers_and_offsets() public view {
        Res memory res = _status(_u(P, "/hello.txt"), 200);
        assertEq(res.body, "hello, web3");
        assertEq(res.headers.length, 3, "an inline 200 carries three headers");
        assertEq(_keys(res), "Content-Type, x-efs-record, Content-Length");
        (bool described,) = _header(res, "x-efs-descriptor");
        assertFalse(described, "inline bytes name no descriptor");
        _headerEq(res, "Content-Type", "text/plain; charset=utf-8");
        _headerEq(res, "Content-Length", "11");
        _headerEq(res, "x-efs-record", vm.toString(helloRoot));
        (bool has,) = _header(res, "x-efs-sha256");
        assertFalse(has, "inline bytes have no descriptor");
        res = _status(_u(P, "/hello.txt?offset=7"), 200);
        assertEq(res.body, "web3");
        res = _status(_u(P, "/hello.txt?offset=10"), 200);
        assertEq(res.body, "3");
        _status(_u(P, "/hello.txt?offset=11"), 416);
        _status(_u(P, "/hello.txt?offset=18446744073709551615"), 416);
    }

    function test_edited_file_serves_its_latest_revision() public view {
        Res memory res = _status(_u(P, "/notes.txt"), 200);
        assertEq(res.body, "v2: edited");
        _headerEq(res, "x-efs-record", vm.toString(notesChild));
        _headerEq(res, "Content-Length", "10");
    }

    function test_nested_folders_resolve_by_point_reads() public view {
        assertEq(_status(_u(P, "/docs/sub/leaf.txt"), 200).body, "a leaf");
        Res memory res = _status(_u(P, "/docs/guide.html"), 200);
        assertEq(res.body, "<h1>guide</h1>");
        _headerEq(res, "Content-Type", "text/html; charset=utf-8");
    }

    function test_empty_inline_file_is_served_and_any_offset_is_416() public {
        _file(address(this), rootDir, "empty.txt", "", true);
        Res memory res = _status(_u(P, "/empty.txt"), 200);
        assertEq(res.body.length, 0);
        _headerEq(res, "Content-Length", "0");
        _status(_u(P, "/empty.txt?offset=0"), 200);
        _status(_u(P, "/empty.txt?offset=1"), 416);
    }

    // ---- chunked files ------------------------------------------------------------------------------------------

    function test_chunked_file_is_fetched_by_following_next_chunk() public view {
        Res memory first = _status(_u(P, "/big.bin"), 200);
        assertEq(first.body.length, CHUNK, "one chunk per response");
        _headerEq(first, "Content-Length", "40000");
        _headerEq(first, "Content-Type", "application/octet-stream");
        _headerEq(first, "x-efs-sha256", vm.toString(sha256(bigPayload)));
        _headerEq(first, "web3-next-chunk", _u(P, "/big.bin?offset=8160"));
        (bool has,) = _header(first, "x-efs-cipher");
        assertFalse(has, "plaintext");
        // no declared media type, no cipher: the plain descriptor set, then the gateway's next-chunk link
        assertEq(
            _keys(first),
            "Content-Type, x-efs-record, x-efs-descriptor, Content-Length, x-efs-sha256, web3-next-chunk"
        );
        _headerEq(first, "x-efs-descriptor", vm.toString(bigDescriptor));
        (bytes memory all, uint256 responses) = _fetchAll(_u(P, "/big.bin"));
        assertEq(responses, 5, "five chunks");
        assertEq(keccak256(all), keccak256(bigPayload), "the concatenated bodies are the file");
        assertEq(sha256(all), sha256(bigPayload), "and verify against the descriptor's sha256");
        Res memory last = _get(_u(P, "/big.bin?offset=32640"));
        assertEq(last.body.length, 40_000 - 4 * CHUNK);
        (has,) = _header(last, "web3-next-chunk");
        assertFalse(has, "the last chunk has no next");
    }

    function test_offset_inside_a_chunk_returns_that_chunks_tail() public view {
        uint256 from = 2 * CHUNK + 1000;
        Res memory res = _status(_u(P, string.concat("/big.bin?offset=", vm.toString(from))), 200);
        assertEq(res.body, _slice(bigPayload, from, 3 * CHUNK), "to the end of chunk 2");
        _headerEq(res, "web3-next-chunk", _u(P, "/big.bin?offset=24480"));
        res = _status(_u(P, "/big.bin?offset=39999"), 200);
        assertEq(res.body.length, 1);
        assertEq(res.body[0], bigPayload[39_999]);
        _status(_u(P, "/big.bin?offset=40000"), 416);
        _status(_u(P, "/big.bin?offset=40001"), 416);
        // following from a mid-chunk offset reassembles the tail of the file
        (bytes memory tail,) = _fetchAll(_u(P, "/big.bin?offset=12345"));
        assertEq(keccak256(tail), keccak256(_slice(bigPayload, 12_345, 40_000)));
    }

    function test_deep_tree_of_tiny_chunks_with_an_escaped_name() public view {
        Res memory first = _status(_u(P, "/deep%20tree.bin"), 200);
        assertEq(first.body, _slice(deepPayload, 0, 64));
        _headerEq(first, "web3-next-chunk", _u(P, "/deep%20tree.bin?offset=64"));
        _headerEq(first, "Content-Length", "5000");
        (bytes memory all, uint256 responses) = _fetchAll(_u(P, "/deep%20tree.bin"));
        assertEq(responses, 79, "78 full chunks and an 8-byte tail");
        assertEq(keccak256(all), keccak256(deepPayload));
        Res memory res = _status(_u(P, "/deep%20tree.bin?offset=4999"), 200);
        assertEq(res.body.length, 1, "the last byte of the 8-byte tail");
        assertEq(res.body[0], deepPayload[4999]);
    }

    function test_a_single_chunk_file_is_carrier_0_without_next_chunk() public {
        bytes memory payload = _payload(3_000, "one chunk");
        _store(address(this), rootDir, "one.json", payload, CHUNK);
        Res memory res = _status(_u(P, "/one.json"), 200);
        assertEq(res.body, payload);
        _headerEq(res, "Content-Type", "application/json");
        (bool has,) = _header(res, "web3-next-chunk");
        assertFalse(has);
        assertEq(_status(_u(P, "/one.json?offset=2990"), 200).body, _slice(payload, 2990, 3000));
    }

    // ---- other descriptors ----------------------------------------------------------------------------------

    function test_external_location_is_a_307_with_location() public view {
        Res memory res = _status(_u(P, "/ext.bin"), 307);
        assertEq(res.body.length, 0, "an empty body");
        _headerEq(res, "Location", string(LOCATOR));
        _headerEq(res, "x-efs-sha256", vm.toString(sha256("remote bytes")));
        _headerEq(res, "x-efs-descriptor", vm.toString(extDescriptor));
        _headerEq(res, "x-efs-length", "1234");
        (bool has,) = _header(res, "Content-Length");
        assertFalse(has, "a redirect carries no body length");
        (has,) = _header(res, "Content-Type");
        assertFalse(has, "nor a content type: there is no body");
        (has,) = _header(res, "x-efs-record");
        assertTrue(has);
        (has,) = _header(res, "x-efs-withdrawn");
        assertFalse(has, "its publisher stands behind it");
    }

    /// The redirect's header set, count and order: (a) with a declared media type six headers, (b) without one
    /// five. No `Content-Type` (a redirect has no body), whatever the name's extension.
    function test_a_307_header_set_with_and_without_a_media_type() public {
        bytes32 d = _location("typed.html", LOCATOR, "image/png");
        Res memory res = _status(_u(P, "/typed.html"), 307);
        assertEq(res.headers.length, 6, "a 307 with a media type");
        assertEq(
            _keys(res),
            "x-efs-record, x-efs-descriptor, x-efs-sha256, x-efs-length, Location, x-efs-media-type"
        );
        assertEq(res.headers[0].value, vm.toString(locationRevision));
        assertEq(res.headers[1].value, vm.toString(d));
        assertEq(res.headers[2].value, vm.toString(sha256("remote bytes")));
        assertEq(res.headers[3].value, "1234");
        assertEq(res.headers[4].value, string(LOCATOR));
        assertEq(res.headers[5].value, "image/png");

        d = _location("untyped.html", "bzz://efs.eth/untyped", "");
        res = _status(_u(P, "/untyped.html"), 307);
        assertEq(res.headers.length, 5, "a 307 without a media type");
        assertEq(_keys(res), "x-efs-record, x-efs-descriptor, x-efs-sha256, x-efs-length, Location");
        assertEq(res.headers[1].value, vm.toString(d));
        // the object link and the revision link answer the same set
        Res memory byId = _status(string.concat("/~efs/o/", vm.toString(locationFile)), 307);
        assertEq(keccak256(abi.encode(byId.headers)), keccak256(abi.encode(res.headers)));
        Res memory byRevision =
            _status(string.concat("/~efs/v/", vm.toString(locationRevision)), 307);
        assertEq(keccak256(abi.encode(byRevision.headers)), keccak256(abi.encode(res.headers)));
    }

    /// `x-efs-length` is the location record's word 4, in decimal, whatever its size: an empty file, a length above
    /// 2^32 and the largest the rule admits (2^64 - 1). `x-efs-descriptor` is the location record's id.
    function test_a_307_carries_the_length_word_and_the_descriptor_id() public {
        uint256[3] memory lengths = [uint256(0), 4_294_967_301, type(uint64).max];
        string[3] memory decimal = ["0", "4294967301", "18446744073709551615"];
        string[3] memory names = ["empty.bin", "large.bin", "largest.bin"];
        for (uint256 i; i < lengths.length; ++i) {
            bytes32 digest = sha256(abi.encode("claimed bytes", i));
            bytes32 d = _locationOf(names[i], LOCATOR, "", lengths[i], digest);
            Res memory res = _status(_u(P, string.concat("/", names[i])), 307);
            _headerEq(res, "x-efs-length", decimal[i]);
            _headerEq(res, "x-efs-length", vm.toString(lengths[i]));
            _headerEq(res, "x-efs-descriptor", vm.toString(d));
            _headerEq(res, "x-efs-sha256", vm.toString(digest));
            // the header is the record's own word 4
            (Status st, bytes32[] memory w) = reads.bodyWords(address(r.ledger), d, 4, 1);
            assertEq(uint8(st), uint8(Status.PRESENT));
            assertEq(uint256(w[0]), lengths[i], "word 4 of the location record");
            // and the revision's last word is the id in x-efs-descriptor
            (, bytes memory revision) = _bodyOf(locationRevision);
            assertEq(_lastWord(revision), d, "the revision names that record");
        }
    }

    function _bodyOf(bytes32 id) internal view returns (Status st, bytes memory body) {
        (,, uint32 length,,) = r.hot.recordHeader(id);
        (st, body) = reads.bodySlice(address(r.ledger), id, 0, length);
    }

    function _lastWord(bytes memory b) internal pure returns (bytes32 w) {
        uint256 n = b.length;
        assembly ("memory-safe") {
            w := mload(add(b, n))
        }
    }

    /// (c) A location record with no live occurrence still redirects, and says so: `x-efs-withdrawn: 1`, the last
    /// header, present exactly while the record has no live occurrence. It says no publisher of the record stands
    /// behind it now, not that the bytes are wrong. Another principal's occurrence of the same record takes the
    /// header away again: the mark is the record's, not one publisher's.
    function test_a_withdrawn_location_is_a_307_that_says_so() public {
        bytes memory locator =
            "bzz://c0ffee0000000000000000000000000000000000000000000000000000000001/";
        bytes32 d = _location("lapsed.png", locator, "image/png");
        Res memory before = _status(_u(P, "/lapsed.png"), 307);
        assertEq(before.headers.length, 6);
        (, uint64 first,, uint64 occurrences,) = r.hot.recordHeader(d);
        assertEq(occurrences, 1, "one publisher");

        // the publisher withdraws their occurrence
        Action[] memory w = new Action[](1);
        bytes[] memory none = new bytes[](1);
        w[0].kind = ActionKind.WITHDRAW;
        w[0].target = bytes32(uint256(first));
        _exec(w, none);
        (,,, occurrences,) = r.hot.recordHeader(d);
        assertEq(occurrences, 0, "no live occurrence");

        Res memory res = _status(_u(P, "/lapsed.png"), 307);
        assertEq(res.headers.length, 7, "the fullest 307");
        assertEq(
            _keys(res),
            "x-efs-record, x-efs-descriptor, x-efs-sha256, x-efs-length, Location, x-efs-media-type, x-efs-withdrawn"
        );
        assertEq(res.headers[6].value, "1");
        // everything else is what it was: the location still redirects, byte for byte
        for (uint256 i; i < before.headers.length; ++i) {
            assertEq(res.headers[i].key, before.headers[i].key);
            assertEq(res.headers[i].value, before.headers[i].value);
        }
        _headerEq(res, "Location", string(locator));
        // the same by the object link and by the revision link
        Res memory other = _status(string.concat("/~efs/o/", vm.toString(locationFile)), 307);
        assertEq(keccak256(abi.encode(other.headers)), keccak256(abi.encode(res.headers)));
        other = _status(string.concat("/~efs/v/", vm.toString(locationRevision)), 307);
        assertEq(keccak256(abi.encode(other.headers)), keccak256(abi.encode(res.headers)));

        // a withdrawn location with no media type: six headers, the mark still last
        bytes memory bare =
            "bzz://c0ffee0000000000000000000000000000000000000000000000000000000002/";
        bytes32 d2 = _location("lapsed.bin", bare, "");
        (, first,,,) = r.hot.recordHeader(d2);
        w[0].target = bytes32(uint256(first));
        _exec(w, none);
        Res memory untyped = _status(_u(P, "/lapsed.bin"), 307);
        assertEq(
            _keys(untyped),
            "x-efs-record, x-efs-descriptor, x-efs-sha256, x-efs-length, Location, x-efs-withdrawn"
        );

        // anyone publishes the same location again: a live occurrence, and the header is gone
        Action[] memory a = new Action[](1);
        bytes[] memory b = new bytes[](1);
        b[0] = EfsFiles.externalBody(
            Keys.record(t.bytes_, EfsFiles.bytesBody("")),
            1234,
            sha256("remote bytes"),
            locator,
            "image/png"
        );
        assertEq(Keys.record(t.external_, b[0]), d, "the same record");
        a[0] = EfsFiles.publish(t.external_, b[0]);
        _execAs(alice, a, b);
        (,,, occurrences,) = r.hot.recordHeader(d);
        assertEq(occurrences, 1, "alice stands behind it now");
        res = _status(_u(P, "/lapsed.png"), 307);
        assertEq(
            keccak256(abi.encode(res.headers)),
            keccak256(abi.encode(before.headers)),
            "the redirect of a live location, as before the withdrawal"
        );
        (bool has,) = _header(res, "x-efs-withdrawn");
        assertFalse(has);
        // the other location is still withdrawn
        (has,) = _header(_status(_u(P, "/lapsed.bin"), 307), "x-efs-withdrawn");
        assertTrue(has);
    }

    /// The publisher's own WITHDRAW of the record whose first admission is `first`.
    function _withdraw(uint64 first) internal {
        Action[] memory w = new Action[](1);
        bytes[] memory none = new bytes[](1);
        w[0].kind = ActionKind.WITHDRAW;
        w[0].target = bytes32(uint256(first));
        _exec(w, none);
    }

    /// The mark is for locations only. A `files-content/1` descriptor whose only occurrence is withdrawn is still
    /// served 200 with the same headers, in the same order, and no `x-efs-withdrawn`: its bytes are on the chain,
    /// and a withdrawal erases nothing.
    function test_a_withdrawn_content_descriptor_is_served_unmarked() public {
        _declared("kept.txt", "still here", "text/plain");
        Res memory before = _status(_u(P, "/kept.txt"), 200);
        bytes32 descriptor;
        {
            (bool found, string memory id) = _header(before, "x-efs-descriptor");
            assertTrue(found);
            descriptor = vm.parseBytes32(id);
        }
        (bytes32 typeId, uint64 first,, uint64 occurrences,) = r.hot.recordHeader(descriptor);
        assertEq(typeId, t.content, "a files-content/1 record");
        assertEq(occurrences, 1, "its only occurrence");
        _withdraw(first);
        (,,, occurrences,) = r.hot.recordHeader(descriptor);
        assertEq(occurrences, 0, "no live occurrence");

        Res memory res = _status(_u(P, "/kept.txt"), 200);
        assertEq(res.body, "still here");
        assertEq(res.headers.length, 6);
        assertEq(
            _keys(res),
            "Content-Type, x-efs-record, x-efs-descriptor, X-Content-Type-Options, Content-Length, x-efs-sha256"
        );
        assertEq(
            keccak256(abi.encode(res.headers)),
            keccak256(abi.encode(before.headers)),
            "the same headers as before the withdrawal"
        );
        (bool has,) = _header(res, "x-efs-withdrawn");
        assertFalse(has, "a content descriptor is never marked");
    }

    /// The mark follows the LOCATION record's occurrences and nothing else: withdrawing the revision record's own
    /// occurrence leaves the redirect unmarked while the location's occurrence is live.
    function test_a_withdrawn_revision_leaves_its_live_location_unmarked() public {
        bytes memory locator =
            "bzz://c0ffee0000000000000000000000000000000000000000000000000000000003/";
        bytes32 d = _location("revision.bin", locator, "image/png");
        bytes32 revision = locationRevision;
        Res memory before = _status(_u(P, "/revision.bin"), 307);
        (, uint64 first,, uint64 occurrences,) = r.hot.recordHeader(revision);
        assertEq(occurrences, 1);
        _withdraw(first);
        (,,, occurrences,) = r.hot.recordHeader(revision);
        assertEq(occurrences, 0, "the revision record has no live occurrence");
        (,,, occurrences,) = r.hot.recordHeader(d);
        assertEq(occurrences, 1, "the location record still has its own");

        Res memory res = _status(_u(P, "/revision.bin"), 307);
        assertEq(
            _keys(res),
            "x-efs-record, x-efs-descriptor, x-efs-sha256, x-efs-length, Location, x-efs-media-type"
        );
        assertEq(keccak256(abi.encode(res.headers)), keccak256(abi.encode(before.headers)));
        (bool has,) = _header(res, "x-efs-withdrawn");
        assertFalse(has, "the location is not withdrawn");
        // and the other way round: the location's occurrence withdrawn marks it
        (, first,,,) = r.hot.recordHeader(d);
        _withdraw(first);
        (has,) = _header(_status(_u(P, "/revision.bin"), 307), "x-efs-withdrawn");
        assertTrue(has, "now the location record has no live occurrence");
    }

    function test_external_location_carries_its_declared_media_type() public {
        Res memory res = _status(_u(P, "/ext.bin"), 307);
        _headerEq(res, "x-efs-media-type", string(EXT_MEDIA));
        (bool has,) = _header(res, "X-Content-Type-Options");
        assertFalse(has, "nosniff is for a served body, not a redirect");
        // a location with no media type: no header, the redirect is otherwise the same
        _external("plain.bin", "");
        res = _status(_u(P, "/plain.bin"), 307);
        _headerEq(res, "Location", string(LOCATOR));
        (has,) = _header(res, "x-efs-media-type");
        assertFalse(has, "no declared media type");
        // parameters are carried byte for byte
        _external("clip.mp4", 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"');
        _headerEq(
            _status(_u(P, "/clip.mp4"), 307),
            "x-efs-media-type",
            'video/mp4; codecs="avc1.42E01E, mp4a.40.2"'
        );
    }

    /// Swarm, IPFS and Arweave locations are served alike (docs/LARGE-FILES.md "Carriers"): the gateway reads no
    /// scheme and returns the locator byte for byte, a path, a query, a fragment and every awkward printable byte
    /// included (a locator holds no control byte, so nothing in it can end a header; `%0d%0a` stays six bytes).
    /// The redirect's header set is pinned: six headers, no `Content-Type` whatever the NAME's extension (the
    /// declared media type travels in `x-efs-media-type`), `x-efs-record` naming the revision and
    /// `x-efs-descriptor` the location record.
    function test_a_location_on_any_carrier_is_a_307_with_its_locator_byte_for_byte() public {
        string[7] memory names =
            ["kite.txt", "site.html", "awkward.bin", "ens.pdf", "cid.bin", "upper.bin", "ar.bin"];
        bytes[7] memory locators = [
            bytes("bzz://b09360f92e680471745d7e399f514c590b07609d741203f78ac021f03b4cdc9a/"),
            "bzz://b09360f92e680471745d7e399f514c590b07609d741203f78ac021f03b4cdc9a/assets/kite%20photo.png?v=2#top",
            "bzz://b09360f92e680471745d7e399f514c590b07609d741203f78ac021f03b4cdc9a/\"<>\\^{|};,%0d%0a:@!$&'()*+=[]`~",
            "bzz://efs.eth/whitepaper.pdf",
            "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi/hello.txt",
            "BZZ://B09360F92E680471745D7E399F514C590B07609D741203F78AC021F03B4CDC9A",
            "ar://bNbA3TEQVL60xlgCcqdz4ZPHFZ711cZ3hmkpGttDt_U"
        ];
        for (uint256 i; i < names.length; ++i) {
            bytes32 d = _location(names[i], locators[i], "image/png");
            Res memory res = _status(_u(P, string.concat("/", names[i])), 307);
            assertEq(res.body.length, 0);
            assertEq(
                res.headers.length, 6, "record, descriptor, sha256, length, Location, media type"
            );
            assertEq(
                _keys(res),
                "x-efs-record, x-efs-descriptor, x-efs-sha256, x-efs-length, Location, x-efs-media-type"
            );
            (bool typed,) = _header(res, "Content-Type");
            assertFalse(typed, "no Content-Type on a redirect, whatever the name's extension");
            _headerEq(res, "x-efs-record", vm.toString(locationRevision));
            _headerEq(res, "x-efs-descriptor", vm.toString(d));
            _headerEq(res, "x-efs-sha256", vm.toString(sha256("remote bytes")));
            _headerEq(res, "x-efs-length", "1234");
            _headerEq(res, "Location", string(locators[i]));
            _headerEq(res, "x-efs-media-type", "image/png");
            // the same answer by the file's object link and by the revision link
            res = _status(string.concat("/~efs/o/", vm.toString(locationFile)), 307);
            _headerEq(res, "Location", string(locators[i]));
            res = _status(string.concat("/~efs/v/", vm.toString(locationRevision)), 307);
            _headerEq(res, "Location", string(locators[i]));
            _headerEq(res, "x-efs-record", vm.toString(locationRevision));
        }
    }

    function _locationsOf(bytes32 digest) internal view returns (uint64 count) {
        (, count,,,) = r.g.index
            .postingHeadOf(
                FamilyId.wrap(Keys.familyId("digest")),
                TypeId.wrap(0),
                0,
                keccak256(abi.encode(bytes32(uint256(1)), digest))
            );
    }

    /// A file names ONE descriptor. Another location of the same bytes, published by anyone, joins the digest list
    /// and never changes what the file's path redirects to. (A "latest location wins" gateway fails here; a "first
    /// in the list wins" gateway fails the test above, where `ext.bin`'s `ar://` location is the list's first.)
    function test_another_location_of_the_same_bytes_does_not_change_the_redirect() public {
        Res memory before = _status(_u(P, "/ext.bin"), 307);
        uint64 listed = _locationsOf(sha256("remote bytes"));
        assertEq(listed, 1, "ext.bin's own location");
        Action[] memory a = new Action[](1);
        bytes[] memory b = new bytes[](1);
        bytes memory sentinel = EfsFiles.bytesBody("");
        b[0] = EfsFiles.externalBody(
            Keys.record(t.bytes_, sentinel),
            1234,
            sha256("remote bytes"),
            "bzz://b09360f92e680471745d7e399f514c590b07609d741203f78ac021f03b4cdc9a/",
            EXT_MEDIA
        );
        a[0] = EfsFiles.publish(t.external_, b[0]);
        _exec(a, b);
        assertEq(
            _locationsOf(sha256("remote bytes")),
            listed + 1,
            "the Swarm location is in the same list"
        );
        Res memory afterwards = _status(_u(P, "/ext.bin"), 307);
        _headerEq(afterwards, "Location", string(LOCATOR));
        assertEq(keccak256(abi.encode(afterwards.headers)), keccak256(abi.encode(before.headers)));
    }

    /// Moving a file to another carrier is an edit that names the new location: the same sha256, a new revision.
    /// The path and the file's object link then redirect to Swarm with the CHILD revision in `x-efs-record`, and
    /// the old revision's own link still redirects to Arweave.
    function test_a_file_moved_from_arweave_to_swarm_redirects_to_swarm() public {
        bytes memory swarm =
            "bzz://b09360f92e680471745d7e399f514c590b07609d741203f78ac021f03b4cdc9a/";
        _location("moved.bin", LOCATOR, EXT_MEDIA);
        (bytes32 file, bytes32 root) = (locationFile, locationRevision);
        Action[] memory a = new Action[](1);
        bytes[] memory b = new bytes[](1);
        b[0] = EfsFiles.externalBody(
            Keys.record(t.bytes_, EfsFiles.bytesBody("")),
            1234,
            sha256("remote bytes"),
            swarm,
            EXT_MEDIA
        );
        a[0] = EfsFiles.publish(t.external_, b[0]);
        bytes32 swarmRecord = Keys.record(t.external_, b[0]);
        (Action[] memory ea, bytes[] memory eb, bytes32 child) =
            EfsFiles.editRef(t, file, root, swarmRecord, 1);
        (a, b) = EfsFiles.concat(a, b, ea, eb);
        _exec(a, b);

        Res memory res = _status(_u(P, "/moved.bin"), 307);
        // a child revision's redirect is the same set as a root's, naming the child and the new location record
        assertEq(
            _keys(res),
            "x-efs-record, x-efs-descriptor, x-efs-sha256, x-efs-length, Location, x-efs-media-type"
        );
        _headerEq(res, "Location", string(swarm));
        _headerEq(res, "x-efs-record", vm.toString(child));
        _headerEq(res, "x-efs-descriptor", vm.toString(swarmRecord));
        _headerEq(res, "x-efs-sha256", vm.toString(sha256("remote bytes")));
        _headerEq(res, "x-efs-length", "1234");
        _headerEq(res, "x-efs-media-type", string(EXT_MEDIA));
        res = _status(string.concat("/~efs/o/", vm.toString(file)), 307);
        _headerEq(res, "Location", string(swarm));
        res = _status(string.concat("/~efs/v/", vm.toString(child)), 307);
        _headerEq(res, "Location", string(swarm));
        res = _status(string.concat("/~efs/v/", vm.toString(root)), 307);
        _headerEq(res, "Location", string(LOCATOR));
        _headerEq(res, "x-efs-record", vm.toString(root));
    }

    /// A one-chunk file (carrier 0) named `name` holding `payload`, with media type `media`.
    function _declared(string memory name, bytes memory payload, bytes memory media) internal {
        bytes memory chunk = EfsFiles.bytesBody(payload);
        _contentFile(
            name,
            chunk,
            EfsFiles.contentBody(
                Keys.record(t.bytes_, chunk), 0, payload.length, sha256(payload), media
            )
        );
    }

    function test_a_declared_media_type_is_served_with_nosniff() public {
        _declared("page.bin", "<p>hi</p>", "text/html; charset=utf-8");
        Res memory res = _status(_u(P, "/page.bin"), 200);
        assertEq(res.body, "<p>hi</p>");
        _headerEq(res, "Content-Type", "text/html; charset=utf-8");
        _headerEq(res, "X-Content-Type-Options", "nosniff");
        _headerEq(res, "Content-Length", "9");
        assertEq(res.headers[0].key, "Content-Type", "Content-Type stays the first header");
        assertEq(
            _keys(res),
            "Content-Type, x-efs-record, x-efs-descriptor, X-Content-Type-Options, Content-Length, x-efs-sha256"
        );
        // the declaration beats the extension: an author's text/plain under an .html name stays text
        _declared("note.html", "<script>x</script>", "text/plain; charset=utf-8");
        res = _status(_u(P, "/note.html"), 200);
        _headerEq(res, "Content-Type", "text/plain; charset=utf-8");
        _headerEq(res, "X-Content-Type-Options", "nosniff");
        // a declared type on a span tree is sent with every chunk
        (Action[] memory a, bytes[] memory b, bytes32 descriptor) = EfsFiles.storeContent(
            t, _payload(20_000, "typed"), CHUNK, "application/x.efs-test+octet"
        );
        (Action[] memory fa, bytes[] memory fb,,) = EfsFiles.createFileRef(
            t, p, rootDir, keccak256("typed.bin"), "typed.bin", descriptor, true
        );
        (a, b) = EfsFiles.concat(a, b, fa, fb);
        _publishAll(address(this), a, b);
        res = _status(_u(P, "/typed.bin?offset=8160"), 200);
        _headerEq(res, "Content-Type", "application/x.efs-test+octet");
        _headerEq(res, "X-Content-Type-Options", "nosniff");
    }

    function test_an_empty_media_type_falls_back_to_the_extension_without_nosniff() public {
        _declared("plain.txt", "just text", "");
        Res memory res = _status(_u(P, "/plain.txt"), 200);
        _headerEq(res, "Content-Type", "text/plain; charset=utf-8");
        (bool has,) = _header(res, "X-Content-Type-Options");
        assertFalse(has, "the extension path is unchanged");
        res = _status(_u(P, "/big.bin"), 200);
        _headerEq(res, "Content-Type", "application/octet-stream");
        (has,) = _header(res, "X-Content-Type-Options");
        assertFalse(has);
        // inline (form 0) bytes have no descriptor and so no media type
        res = _status(_u(P, "/hello.txt"), 200);
        (has,) = _header(res, "X-Content-Type-Options");
        assertFalse(has);
    }

    function test_a_descriptor_whose_length_disagrees_with_its_layout_is_500() public {
        // The rules make such a record impossible on a real Realm, so a gateway is built with the two
        // descriptor Types swapped: a files-content/1 record is read as a location, and the reverse.
        EfsWeb3Content.Types memory g = _ct();
        (g.content, g.external_) = (g.external_, g.content);
        EfsWeb3Gateway swapped = _gateway(
            address(reader), address(new EfsWeb3Content(address(r.ledger), address(reads), g))
        );
        _declared("typed.txt", "typed", "text/plain");
        // a content body of 330 bytes read as a location: word 6 (the cipher, 0) as the locator length
        Res memory res = _getFrom(swapped, _u(P, "/typed.txt"));
        assertEq(res.status, 500);
        assertEq(res.body, "malformed location");
        // an external body of 224 + 48 + 24 bytes read as content: shorter than the ten words
        res = _getFrom(swapped, _u(P, "/ext.bin"));
        assertEq(res.status, 500);
        assertEq(res.body, "revision names no descriptor");
    }

    function test_remote_only_content_is_404() public {
        bytes memory sentinel = EfsFiles.bytesBody("");
        _contentFile(
            "remote.bin",
            sentinel,
            EfsFiles.contentBody(Keys.record(t.bytes_, sentinel), 1, 10, sha256("0123456789"), "")
        );
        Res memory res = _status(_u(P, "/remote.bin"), 404);
        assertEq(res.body, "not found: remote-only content");
    }

    function test_encrypted_content_is_served_as_stored() public {
        bytes memory ciphertext = _payload(48, "ciphertext");
        bytes memory chunk = EfsFiles.bytesBody(ciphertext);
        EfsFiles.Content memory c = EfsFiles.Content({
            bytesRef: Keys.record(t.bytes_, chunk),
            version: 1,
            carrier: 0,
            hashAlg: 1,
            length: 48,
            sha256Digest: sha256(ciphertext),
            media: "",
            cipher: 1,
            nonce12: bytes32(bytes12(0x0102030405060708090a0b0c)),
            plaintextLength: 32,
            plaintextSha256OrZero: 0
        });
        _contentFile("secret.bin", chunk, EfsFiles.contentBody(c));
        Res memory res = _status(_u(P, "/secret.bin"), 200);
        assertEq(res.body, ciphertext, "the ciphertext, as stored");
        _headerEq(res, "x-efs-cipher", "1");
        _headerEq(res, "x-efs-sha256", vm.toString(sha256(ciphertext)));
        _headerEq(res, "Content-Length", "48");
        _headerEq(
            res, "x-efs-descriptor", vm.toString(Keys.record(t.content, EfsFiles.contentBody(c)))
        );
    }

    /// (d) The fullest 200: a `files-content/1` descriptor with a declared media type and a cipher, served a
    /// chunk that is not the last. The content server answers its seven headers (all it can hold) and the
    /// gateway adds `web3-next-chunk` in an array of its own: eight, in this order.
    function test_the_fullest_descriptor_200_carries_eight_headers_in_order() public {
        bytes memory ciphertext = _payload(20_000, "sealed");
        (Action[] memory a, bytes[] memory b, bytes32 root, bool isSpan) =
            EfsFiles.chunk(t.bytes_, t.span, ciphertext, CHUNK);
        assertTrue(isSpan, "three chunks under a span root");
        EfsFiles.Content memory c = EfsFiles.Content({
            bytesRef: root,
            version: 1,
            carrier: 2,
            hashAlg: 1,
            length: 20_000,
            sha256Digest: sha256(ciphertext),
            media: "video/mp4",
            cipher: 1,
            nonce12: bytes32(bytes12(0x0102030405060708090a0b0c)),
            plaintextLength: 20_000 - 16,
            plaintextSha256OrZero: 0
        });
        Action[] memory da = new Action[](1);
        bytes[] memory db = new bytes[](1);
        db[0] = EfsFiles.contentBody(c);
        da[0] = EfsFiles.publish(t.content, db[0]);
        bytes32 descriptor = Keys.record(t.content, db[0]);
        (a, b) = EfsFiles.concat(a, b, da, db);
        (Action[] memory fa, bytes[] memory fb, bytes32 file, bytes32 revision) = EfsFiles.createFileRef(
            t, p, rootDir, keccak256("sealed.mp4"), "sealed.mp4", descriptor, true
        );
        (a, b) = EfsFiles.concat(a, b, fa, fb);
        _publishAll(address(this), a, b);

        Res memory res = _status(_u(P, "/sealed.mp4"), 200);
        assertEq(res.body.length, CHUNK, "the first chunk");
        assertEq(res.headers.length, 8, "the fullest 200");
        assertEq(
            _keys(res),
            "Content-Type, x-efs-record, x-efs-descriptor, X-Content-Type-Options, Content-Length, x-efs-sha256, x-efs-cipher, web3-next-chunk"
        );
        assertEq(res.headers[0].value, "video/mp4");
        assertEq(res.headers[1].value, vm.toString(revision));
        assertEq(res.headers[2].value, vm.toString(descriptor));
        assertEq(res.headers[3].value, "nosniff");
        assertEq(res.headers[4].value, "20000");
        assertEq(res.headers[5].value, vm.toString(sha256(ciphertext)));
        assertEq(res.headers[6].value, "1");
        assertEq(res.headers[7].value, _u(P, "/sealed.mp4?offset=8160"));
        // the content server's own answer is exactly its seven: the array it allocates is full, not overrun
        (uint16 status,, KeyValue[] memory h, uint256 next) =
            content.serveRevision(revision, file, "sealed.mp4", 0);
        assertEq(status, 200);
        assertEq(h.length, 7, "MAX_HEADERS: the fullest answer of the content server");
        assertEq(next, CHUNK);
        // the last chunk: the same seven, no next-chunk link
        res = _status(_u(P, "/sealed.mp4?offset=16320"), 200);
        assertEq(res.body.length, 20_000 - 2 * CHUNK);
        assertEq(
            _keys(res),
            "Content-Type, x-efs-record, x-efs-descriptor, X-Content-Type-Options, Content-Length, x-efs-sha256, x-efs-cipher"
        );
        (bytes memory all,) = _fetchAll(_u(P, "/sealed.mp4"));
        assertEq(keccak256(all), keccak256(ciphertext), "the ciphertext, as stored");
    }

    // ---- the Lens law -----------------------------------------------------------------------------------------

    function test_lens_falls_through_to_the_second_principal() public view {
        _status(_u(P, "/alice.txt"), 404);
        assertEq(_status(_u(P, "/alice.txt?lens=", A), 200).body, "alice's own");
        assertEq(
            _status(_u(P, string.concat("/docs/alice-doc.txt?lens=", A)), 200).body, "alice's doc"
        );
        // the path principal is first: p's own entries win over alice's
        assertEq(_status(_u(A, string.concat("/hello.txt?lens=", P)), 200).body, "hello, web3");
        _status(_u(A, "/hello.txt"), 404);
        // the lens is preserved in web3-next-chunk
        Res memory res = _status(_u(P, string.concat("/big.bin?lens=", A)), 200);
        _headerEq(res, "web3-next-chunk", _u(P, string.concat("/big.bin?offset=8160&lens=", A)));
        (bytes memory all,) = _fetchAll(_u(P, string.concat("/big.bin?lens=", A, ",", P)));
        assertEq(keccak256(all), keccak256(bigPayload));
    }

    function test_a_mask_by_an_earlier_principal_wins() public view {
        Res memory res = _status(_u(P, "/gone.txt"), 404);
        assertEq(res.body, "not found: removed");
        _status(_u(P, string.concat("/gone.txt?lens=", A)), 404);
        assertEq(_status(_u(A, "/gone.txt"), 200).body, "alice's gone");
        assertEq(_status(_u(A, string.concat("/gone.txt?lens=", P)), 200).body, "alice's gone");
        // alice hid shared.txt, p bound it afterwards: alice first hides p's entry
        _status(_u(A, string.concat("/shared.txt?lens=", P)), 404);
        assertEq(_status(_u(P, string.concat("/shared.txt?lens=", A)), 200).body, "p's shared");
    }

    function test_a_release_falls_through_again() public {
        (Action[] memory a, bytes[] memory b) = EfsFiles.remove(rootDir, "shared.txt", 2);
        _execAs(alice, a, b);
        assertEq(_status(_u(A, string.concat("/shared.txt?lens=", P)), 200).body, "p's shared");
    }

    function test_unknown_names_and_files_used_as_folders_are_404() public view {
        assertEq(_status(_u(P, "/nope.txt"), 404).body, "not found");
        _status(_u(P, "/docs/nope"), 404);
        _status(_u(P, "/docs/sub/leaf.txt/more"), 404);
        Res memory res = _status(_u(P, "/hello.txt/x"), 404);
        assertEq(res.body, "not found: file used as a folder");
        _status(_u(P, "/Hello.txt"), 404); // byte-exact, case-sensitive
    }

    // ---- directories --------------------------------------------------------------------------------------------

    function test_directory_listing_json_and_coverage_header() public {
        Res memory res = _status(_u(P, "/docs"), 200);
        assertEq(
            res.body,
            '{"entries":[{"name":"sub","kind":"directory"},{"name":"guide.html","kind":"file"}],"complete":true}'
        );
        _headerEq(res, "Content-Type", "application/json");
        _headerEq(res, "x-efs-listing", "complete");
        _headerEq(res, "x-efs-record", vm.toString(docs));
        res = _status(_u(P, string.concat("/docs/?lens=", A)), 200);
        assertEq(
            res.body,
            '{"entries":[{"name":"sub","kind":"directory"},{"name":"guide.html","kind":"file"},{"name":"alice-doc.txt","kind":"file"}],"complete":true}'
        );
        // the root: p's live entries (gone.txt is masked, so not listed)
        res = _status(_u(P, "/"), 200);
        assertEq(
            res.body,
            '{"entries":[{"name":"hello.txt","kind":"file"},{"name":"notes.txt","kind":"file"},{"name":"big.bin","kind":"file"},{"name":"deep tree.bin","kind":"file"},{"name":"ext.bin","kind":"file"},{"name":"docs","kind":"directory"},{"name":"shared.txt","kind":"file"}],"complete":true}'
        );
        assertEq(_status(_u(P, ""), 200).body, res.body, "/<principal> is the root too");
        // names are listed as they are: since files-name/3 no name holds `"`, `\` or a control byte, the characters
        // JSON escapes (the gateway still escapes them, as defence in depth), so admitted punctuation passes through
        _file(address(this), sub, "say 'hi' & {x}.txt", "hi", true);
        res = _status(_u(P, "/docs/sub"), 200);
        assertEq(
            res.body,
            '{"entries":[{"name":"leaf.txt","kind":"file"},{"name":"say \'hi\' & {x}.txt","kind":"file"}],"complete":true}'
        );
        assertEq(_status(_u(P, "/docs/sub/say%20%27hi%27%20%26%20%7Bx%7D.txt"), 200).body, "hi");
    }

    function test_directory_without_a_page_reader() public view {
        Res memory res = _getFrom(bare, _u(P, "/docs"));
        assertEq(res.status, 200);
        assertEq(res.body, "directory");
        _headerEq(res, "Content-Type", "text/plain; charset=utf-8");
        _headerEq(res, "x-efs-record", vm.toString(docs));
        assertEq(_getFrom(bare, _u(P, "/hello.txt")).body, "hello, web3", "files need no pager");
    }

    function test_a_listing_past_the_row_limit_is_partial() public {
        bytes32 many = _folder(rootDir, "many");
        for (uint256 i; i < 65; ++i) {
            _file(address(this), many, string.concat("f", vm.toString(i)), "", true);
        }
        Res memory res = _status(_u(P, "/many"), 200);
        _headerEq(res, "x-efs-listing", "partial");
        assertEq(_count(res.body, '"kind":"file"'), 64, "one page of LISTING_LIMIT rows");
    }

    /// A released stretch (issue 53). A folder where 2,048 files were stated and released and one is kept: the page
    /// reader has eight words of nothing to pass before the one entry. The gateway asks for one page with its
    /// 300,000 reserve. Given too little gas to cross the stretch on that reserve, the reader now stops before the
    /// word it cannot afford and the answer is a short listing that says so: 200, `x-efs-listing: partial`, and
    /// JSON with `"complete":false`. Before issue 53 the reader tested the reserve only at a live entry, walked
    /// into the stretch, ran out of gas, and the same request was `500 listing failed`.
    ///
    /// Measured, every account cold, Prague schedule, one run: the complete listing costs about 348,000 gas; the partial
    /// answer starts at 185,000 gas (it started at 235,000 before, and at 375,000 for a stretch four times as long,
    /// where it now starts at 185,000 too). The request here is given 60% of the complete listing's cost, which sat
    /// inside the old failing band.
    function test_a_listing_across_a_released_stretch_is_partial_not_a_failure() public {
        uint256 released = 2048;
        bytes32 folder = _folder(rootDir, "stretch");
        for (uint256 i; i < released; ++i) {
            _file(address(this), folder, string.concat("s", vm.toString(i)), "", true);
        }
        _file(address(this), folder, "live.txt", "", true);
        for (uint256 from; from < released; from += 32) {
            Action[] memory release = new Action[](32);
            for (uint256 i; i < 32; ++i) {
                (Action[] memory one,) =
                    EfsFiles.remove(folder, bytes(string.concat("s", vm.toString(from + i))), 1);
                release[i] = one[0];
            }
            _exec(release, new bytes[](32));
        }
        (string[] memory resource, KeyValue[] memory params) =
            _parseUrl(string.concat("/~efs/o/", vm.toString(folder)));

        // with gas to spare: the whole folder, which is the one file
        _coolListing();
        uint256 before = gasleft();
        (uint16 status, string memory body, KeyValue[] memory headers) =
            gw.request(resource, params);
        uint256 whole = before - gasleft();
        Res memory res = Res(status, bytes(body), headers);
        assertEq(res.status, 200);
        _headerEq(res, "x-efs-listing", "complete");
        assertEq(_count(res.body, '"kind":"file"'), 1);
        emit log_named_uint("web3 gas: a listing across 2,048 released entries, complete", whole);

        // with 60% of that: a partial listing, not a failure
        _coolListing();
        (status, body, headers) = gw.request{gas: whole * 60 / 100}(resource, params);
        res = Res(status, bytes(body), headers);
        assertEq(res.status, 200, "an answer, not 500 listing failed");
        _headerEq(res, "x-efs-listing", "partial");
        _headerEq(res, "Content-Type", "application/json");
        assertEq(string(res.body), '{"entries":[],"complete":false}');
    }

    /// Every account a listing reads, cooled, so a request pays what a fresh `eth_call` pays.
    function _coolListing() internal {
        address index = ILedgerHot(address(r.ledger)).index();
        vm.cool(address(r.ledger));
        vm.cool(index);
        vm.cool(IIndexReads(index).bitmapStore());
        vm.cool(address(reader));
        vm.cool(address(gw));
        vm.cool(address(content));
        vm.cool(address(reads));
        vm.cool(address(views));
    }

    function test_a_listing_the_pager_refuses_is_500_listing_refused() public {
        IFilesPageReader.DirectoryPage memory page;
        page.q.status = Status.INVALID;
        vm.mockCall(
            address(reader), abi.encodeWithSelector(reader.listDirectory.selector), abi.encode(page)
        );
        assertEq(_status(_u(P, "/docs"), 500).body, "listing refused");
        page.q.status = Status.UNSUPPORTED;
        vm.mockCall(
            address(reader), abi.encodeWithSelector(reader.listDirectory.selector), abi.encode(page)
        );
        assertEq(_status(_u(P, "/docs"), 503).body, "listing unsupported");
        // a pager that reverts is the other body
        vm.mockCallRevert(
            address(reader), abi.encodeWithSelector(reader.listDirectory.selector), "boom"
        );
        assertEq(_status(_u(P, "/docs"), 500).body, "listing failed");
    }

    // ---- gas ----------------------------------------------------------------------------------------------------

    function test_gas_inline_and_chunk_reads_at_depth_3_and_7() public {
        (uint256 inlineGas, Res memory res) = _gasOf(_u(P, "/hello.txt"));
        assertEq(res.status, 200);
        (uint256 depth3, Res memory r3) = _gasOf(_u(P, "/big.bin"));
        assertEq(r3.body.length, CHUNK, "chunk 0 sits at depth 3");
        (uint256 depth1,) = _gasOf(_u(P, "/big.bin?offset=32640"));
        (uint256 depth7, Res memory r7) = _gasOf(_u(P, "/deep%20tree.bin"));
        assertEq(r7.body.length, 64, "chunk 0 sits at depth 7");
        (uint256 listing,) = _gasOf(_u(P, "/"));
        emit log_named_uint("web3 gas: inline file (11 B, one name)", inlineGas);
        emit log_named_uint("web3 gas: 8,160 B chunk at depth 3 (40 KB file)", depth3);
        emit log_named_uint("web3 gas: 7,840 B chunk at depth 1 (40 KB file)", depth1);
        emit log_named_uint("web3 gas: 64 B chunk at depth 7 (5,000 B file)", depth7);
        emit log_named_uint("web3 gas: root listing (7 rows)", listing);
    }

    // ---- helpers ------------------------------------------------------------------------------------------------

    function _u(string memory principal, string memory rest, string memory more)
        internal
        view
        returns (string memory)
    {
        return _u(principal, string.concat(rest, more));
    }

    function _slice(bytes memory s, uint256 from, uint256 to) internal pure returns (bytes memory) {
        return _cut(s, from, to);
    }

    function _count(bytes memory s, bytes memory needle) internal pure returns (uint256 n) {
        for (uint256 i; i + needle.length <= s.length; ++i) {
            bool hit = true;
            for (uint256 j; j < needle.length && hit; ++j) {
                hit = s[i + j] == needle[j];
            }
            if (hit) ++n;
        }
    }
}

/// @notice The gateway's HEAD law on a Realm WITHOUT `FilesFinalValidator`: since design §12.5 the validator refuses a
///         bad HEAD at admission (code 8, `FilesPageReaderTest.test_invalid_heads_are_refused_at_admission`), so a
///         bad HEAD can only be on chain where nothing judged it, and the gateway still answers 500 (defence in depth).
contract EfsWeb3GatewayInvalidHeadsTest is Web3GatewayHarness {
    function setUp() public {
        withoutValidator = true;
        _setUpGateway();
    }

    /// The root folder by id with `principal` first in the lens (what `/<principal>/…` meant before the link
    /// grammar): `rest` is `/<names>[?query]`; an existing `lens=` gets `principal,` in front.
    function _u(string memory principal, string memory rest) internal view returns (string memory) {
        bytes memory s = bytes(rest);
        for (uint256 i; i + 5 <= s.length; ++i) {
            if (keccak256(_cut(s, i, i + 5)) == keccak256("lens=")) {
                return string.concat(
                    R, string(_cut(s, 0, i + 5)), principal, ",", string(_cut(s, i + 5, s.length))
                );
            }
        }
        for (uint256 i; i < s.length; ++i) {
            if (s[i] == "?") return string.concat(R, rest, "&lens=", principal);
        }
        return string.concat(R, rest, "?lens=", principal);
    }

    // ---- the reader-side HEAD law -------------------------------------------------------------------------------

    /// CREATE, PUBLISH name, BIND(HEAD → `headTarget`, or the file subject itself when 0) unless `!withHead`,
    /// BIND(FOLDER, root, name → file): no unit judges the binds of this Realm, so any HEAD target lands.
    function _placeWithHead(string memory name, bytes32 headTarget, bool withHead) internal {
        bytes32 salt = keccak256(bytes(name));
        bytes32 file = EfsFiles.subjectId(p, salt);
        uint256 n = withHead ? 4 : 3;
        Action[] memory a = new Action[](n);
        bytes[] memory b = new bytes[](n);
        a[0] = EfsFiles.create(salt);
        b[1] = bytes(name);
        a[1] = EfsFiles.publish(t.name, b[1]);
        if (withHead) {
            a[2] = EfsFiles.bind(Purpose.HEAD, file, 0, headTarget == 0 ? file : headTarget, 0);
        }
        a[n - 1] = EfsFiles.bind(Purpose.FOLDER, rootDir, keccak256(bytes(name)), file, 0);
        _exec(a, b);
    }

    function test_head_law_violations_are_500() public {
        _placeWithHead("bad.txt", Keys.recordFromHash(t.name, keccak256("bad.txt")), true);
        _placeWithHead("wrong.txt", helloRoot, true);
        _placeWithHead("self.txt", 0, true);
        _placeWithHead("none.txt", 0, false);
        // each reader-side HEAD law breach has its own body
        assertEq(_status(_u(P, "/bad.txt"), 500).body, "HEAD law: target not a revision");
        assertEq(_status(_u(P, "/wrong.txt"), 500).body, "HEAD law: revision of other file");
        assertEq(_status(_u(P, "/self.txt"), 500).body, "HEAD law: target is not a record");
        assertEq(_status(_u(P, "/none.txt"), 404).body, "not found: no revision");
        // the same through the file's object link
        bytes32 bad = EfsFiles.subjectId(p, keccak256("bad.txt"));
        assertEq(
            _status(string.concat("/~efs/o/", vm.toString(bad)), 500).body,
            "HEAD law: target not a revision"
        );
        bytes32 self = EfsFiles.subjectId(p, keccak256("self.txt"));
        assertEq(
            _status(string.concat("/~efs/o/", vm.toString(self)), 500).body,
            "HEAD law: target is not a record"
        );
        bytes32 wrong = EfsFiles.subjectId(p, keccak256("wrong.txt"));
        assertEq(
            _status(string.concat("/~efs/o/", vm.toString(wrong)), 500).body,
            "HEAD law: revision of other file"
        );
    }

    /// The rules make a revision shorter than its words impossible, so the header is mocked: the fourth body.
    function test_a_short_revision_is_500() public {
        vm.mockCall(
            address(r.ledger),
            abi.encodeCall(ILedgerHot.recordHeader, (helloRoot)),
            abi.encode(typeIds[T_ROOT], uint64(1), uint32(63), uint64(1), uint8(0))
        );
        assertEq(_status(_u(P, "/hello.txt"), 500).body, "HEAD law: short revision");
        // a revision link has no HEAD law to break, but a short revision is still a broken invariant
        assertEq(
            _status(string.concat("/~efs/v/", vm.toString(helloRoot)), 500).body, "short revision"
        );
        vm.mockCall(
            address(r.ledger),
            abi.encodeCall(ILedgerHot.recordHeader, (notesChild)),
            abi.encode(typeIds[T_CHILD], uint64(1), uint32(95), uint64(1), uint8(0))
        );
        assertEq(_status(_u(P, "/notes.txt"), 500).body, "HEAD law: short revision");
    }
}
