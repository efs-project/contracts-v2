// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Test} from "forge-std/Test.sol";
import {PollEffect as E} from "../src/PollEffect.sol";
import {GatedPoll} from "../src/GatedPoll.sol";
import {ILedgerHot} from "../../../src/interfaces/ILedgerHot.sol";
import {ILedgerReads} from "../../../src/interfaces/ILedgerReads.sol";
import {AdmissionRow, Evidence} from "../../../src/interfaces/Views.sol";
import {Status} from "../../../src/interfaces/Results.sol";
import {ActionKind} from "../../../src/interfaces/Actions.sol";
import {Keys} from "../../../src/lib/Keys.sol";

contract PollEffectTest is Test {
    bytes32 internal constant ROOT = 0xc0cd1cb0ae8a822b60380bdc63e7359005c642c9c5b758f436e1bc8ef7bad41c;
    bytes32 internal constant CHILD = 0xac734de0aa9841fab3eb4903db9ac72ff7fcdb722838b85978106322acf04120;
    bytes32 internal constant CONTENT = 0xca1cd7e79576ec700b74d301e12f0ada3c15fe92727cfd1ca6853dda1bbb5dfe;
    bytes32 internal constant CHUNK = 0x9e6efb2374eb521d6f32e828be5cfc1b801c3d139bd0d65fe20c03123bb938f0;

    function _context() private pure returns (E.Context memory) {
        return E.Context(LEDGER, READS, E.FileTypes(ROOT, CHILD, CONTENT, CHUNK));
    }

    ILedgerHot constant LEDGER = ILedgerHot(address(0x101));
    ILedgerReads constant READS = ILedgerReads(address(0x102));
    string constant BASE = ".positives[0]";
    string constant CONTENT_PATH = ".positives[0].content";
    bytes4 constant TALLY = GatedPoll.tally.selector;
    string json;

    function setUp() public {
        json = vm.readFile("vectors/poll-effect.json");
        vm.chainId(14853);
        vm.mockCall(address(LEDGER), abi.encodeCall(LEDGER.realmId, ()), abi.encode(_b(".positives[0].words.realm")));
    }

    function _b(string memory path) private view returns (bytes32) {
        return vm.parseJsonBytes32(json, path);
    }

    function _words(string memory path) private view returns (E.Effect memory e, bytes32[] memory values) {
        string memory w = string.concat(path, ".words.");
        e.realm = _b(string.concat(w, "realm"));
        e.subject = _b(string.concat(w, "subject"));
        e.key = _b(string.concat(w, "key"));
        e.valueKind = uint8(vm.parseJsonUint(json, string.concat(w, "valueKind")));
        e.scope = uint8(vm.parseJsonUint(json, string.concat(w, "scope")));
        e.round = _b(string.concat(w, "round"));
        e.count.chainId = vm.parseUint(vm.parseJsonString(json, string.concat(w, "countChainId")));
        e.count.counter = vm.parseJsonAddress(json, string.concat(w, "counter"));
        e.count.gate = vm.parseJsonAddress(json, string.concat(w, "gate"));
        e.count.scope = _b(string.concat(w, "countScope"));
        values = vm.parseJsonBytes32Array(json, string.concat(w, "values"));
    }

    function _proof(string memory path) private view returns (E.Proof memory p) {
        p.file = _b(string.concat(CONTENT_PATH, ".fileSubject"));
        p.data = vm.parseJsonBytes(json, string.concat(path, ".fileHex"));
        (, p.values) = _words(path);
    }

    function _publisher(bytes32 revision, bytes32 t) private {
        vm.mockCall(
            address(LEDGER),
            abi.encodeCall(LEDGER.recordHeader, (revision)),
            abi.encode(t, uint64(51), uint32(1237), uint64(2), uint8(0))
        );
        AdmissionRow memory row;
        row.kind = ActionKind.PUBLISH;
        row.a = revision;
        row.publication = 14;
        row.leaf = 1;
        vm.mockCall(
            address(READS), abi.encodeCall(READS.admission, (address(LEDGER), 51)), abi.encode(Status.PRESENT, row)
        );
        Evidence memory ev;
        ev.principalId = _b(".positives[0].author");
        ev.firstAdmission = 50;
        ev.leafCount = 3;
        vm.mockCall(
            address(READS), abi.encodeCall(READS.evidence, (address(LEDGER), 14)), abi.encode(Status.PRESENT, ev)
        );
    }

    function _prepare(E.Effect memory e, E.Proof memory p) private {
        for (uint256 i; i < p.values.length; i++) {
            vm.mockCall(
                address(LEDGER),
                abi.encodeCall(LEDGER.recordHeader, (p.values[i])),
                abi.encode(e.valueKind == 1 ? bytes32("type") : bytes32(0), uint64(1), uint32(10), uint64(1), uint8(0))
            );
            vm.mockCall(
                address(LEDGER),
                abi.encodeCall(LEDGER.subjectCreatedAt, (p.values[i])),
                abi.encode(uint64(e.valueKind == 2 ? 4 : 0))
            );
        }
        if (e.count.counter != address(0)) vm.etch(e.count.counter, type(GatedPoll).runtimeCode);
    }

    function read(bytes32 revision, E.Effect calldata e, E.Proof calldata p) external view returns (E.Result memory) {
        return E.read(_context(), revision, e, p);
    }

    function _inline(E.Proof memory p) private pure returns (bytes32) {
        return Keys.record(ROOT, bytes.concat(abi.encode(p.file, uint256(0)), p.data));
    }

    function _base() private returns (bytes32 r, E.Effect memory e, E.Proof memory p) {
        (e,) = _words(BASE);
        p = _proof(BASE);
        r = _b(".positives[0].content.form0.revisionId");
        _publisher(r, ROOT);
        _prepare(e, p);
    }

    function test_shared_vectors_and_release_pins() public {
        assertEq(sha256(bytes(json)), 0x1114d72aeebf42d3fcf36c10704fcc5fd9b2a80db4564815d6b5316501a05512);
        string memory expected = vm.readFile("../../release/prague/expected.json");
        assertEq(ROOT, vm.parseJsonBytes32(expected, '.typeIds["files-root/1"]'));
        assertEq(CHILD, vm.parseJsonBytes32(expected, '.typeIds["files-child/1"]'));
        assertEq(CONTENT, vm.parseJsonBytes32(expected, '.typeIds["files-content/1"]'));
        assertEq(CHUNK, vm.parseJsonBytes32(expected, '.typeIds["files-bytes/1"]'));
        assertEq(E.COUNTER_HASH, keccak256(type(GatedPoll).runtimeCode));
        for (uint256 i; i < 4; i++) {
            string memory path = string.concat(".positives[", vm.toString(i), "]");
            (E.Effect memory e,) = _words(path);
            E.Proof memory p = _proof(path);
            bytes32 r = _inline(p);
            _publisher(r, ROOT);
            _prepare(e, p);
            assertEq(E.commitment(e, p.values), _b(string.concat(path, ".c")));
            if (i == 3) {
                vm.expectRevert(E.UnsupportedCount.selector);
                this.read(r, e, p);
            } else {
                E.Result memory result = this.read(r, e, p);
                assertEq(result.pollId, _b(string.concat(path, ".pollId")));
                assertEq(result.value, p.values[0]);
                assertEq(result.total, 0);
            }
        }
    }

    function test_root_and_child_inline_and_single_chunk() public {
        (bytes32 r, E.Effect memory e, E.Proof memory p) = _base();
        bytes32 id = _b(".positives[0].pollId");
        assertEq(this.read(r, e, p).pollId, id);
        p.parent = r;
        bytes32 child = Keys.record(CHILD, bytes.concat(abi.encode(r, p.file, uint256(0)), p.data));
        _publisher(child, CHILD);
        assertEq(this.read(child, e, p).pollId, id);
        p.content = true;
        p.media = bytes("application/json");
        bytes32 descriptor = _b(".positives[0].content.form1carrier0.descriptorId");
        child = Keys.record(CHILD, abi.encode(r, p.file, uint256(1), descriptor));
        _publisher(child, CHILD);
        assertEq(this.read(child, e, p).pollId, id);
        p.parent = 0;
        r = _b(".positives[0].content.form1carrier0.revisionId");
        _publisher(r, ROOT);
        assertEq(this.read(r, e, p).pollId, id);
        p.data[110] ^= bytes1(0x01);
        vm.expectRevert(E.WrongRevision.selector);
        this.read(r, e, p);
    }

    function test_shared_negatives_before_any_tally() public {
        (bytes32 r, E.Effect memory e, E.Proof memory p) = _base();
        vm.expectCall(e.count.counter, abi.encodePacked(TALLY), uint64(0));
        for (uint256 i; i < 8; i++) {
            (E.Effect memory bad, bytes32[] memory values) = _words(string.concat(".negatives[", vm.toString(i), "]"));
            if (bad.count.counter != e.count.counter) {
                vm.expectCall(bad.count.counter, abi.encodePacked(TALLY), uint64(0));
            }
            p.values = values;
            vm.expectRevert(E.WrongCommitment.selector);
            this.read(r, bad, p);
        }
        p = _proof(BASE);
        for (uint256 i = 8; i < 10; i++) {
            p.data = vm.parseJsonBytes(json, string.concat(".negatives[", vm.toString(i), "].fileHex"));
            vm.expectRevert(E.WrongRevision.selector);
            this.read(r, e, p);
        }
        p = _proof(BASE);
        vm.chainId(vm.parseUint(vm.parseJsonString(json, ".negatives[10].contractChainId")));
        vm.expectRevert(E.UnsupportedCount.selector);
        this.read(r, e, p);
    }

    function test_first_publisher_not_adopter() public {
        (bytes32 r, E.Effect memory e, E.Proof memory p) = _base();
        vm.prank(address(uint160(uint256(_b(".negatives[11].adoptedBy")))));
        E.Result memory result = this.read(r, e, p);
        assertEq(result.pollId, _b(".positives[0].pollId"));
        assertNotEq(result.pollId, _b(".negatives[11].pollIdIfY"));
    }

    function test_new_revision_proves_words_not_display_text() public {
        (, E.Effect memory e, E.Proof memory p) = _base();
        p.data = vm.parseJsonBytes(json, ".negatives[8].fileHex");
        bytes32 r = _inline(p);
        _publisher(r, ROOT);
        E.Result memory result = this.read(r, e, p);
        assertNotEq(result.pollId, _b(".positives[0].pollId"));
        assertEq(result.value, p.values[0]);
        p.data[33] = bytes1("F");
        r = _inline(p);
        _publisher(r, ROOT);
        vm.expectRevert(E.WrongCommitment.selector);
        this.read(r, e, p);
    }

    function test_tallies_empty_and_tie_and_corrupt() public {
        (bytes32 r, E.Effect memory e, E.Proof memory p) = _base();
        bytes32 id = _b(".positives[0].pollId");
        for (uint256 i; i < 2; i++) {
            string memory path = string.concat(".tally[", vm.toString(i), "].");
            string[] memory input = vm.parseJsonStringArray(json, string.concat(path, "counts"));
            uint64[] memory counts = new uint64[](input.length);
            uint256 total;
            for (uint256 j; j < input.length; j++) {
                counts[j] = uint64(vm.parseUint(input[j]));
                total += counts[j];
            }
            vm.mockCall(e.count.counter, TALLY, abi.encode(id, counts, total));
            E.Result memory result = this.read(r, e, p);
            assertEq(result.value, _b(string.concat(path, "value")));
            assertEq(result.winner, vm.parseJsonUint(json, string.concat(path, "winner")));
            assertEq(result.total, total);
        }
        uint64[] memory empty = new uint64[](4);
        vm.mockCall(e.count.counter, TALLY, abi.encode(bytes32(0), empty, 0));
        vm.expectRevert(E.BadTally.selector);
        this.read(r, e, p);
        vm.mockCall(e.count.counter, TALLY, abi.encode(id, empty, 1));
        vm.expectRevert(E.BadTally.selector);
        this.read(r, e, p);
        vm.mockCall(e.count.counter, TALLY, abi.encode(id, new uint64[](3), 0));
        vm.expectRevert(E.BadTally.selector);
        this.read(r, e, p);
    }

    function test_unavailable_values_missing_evidence_and_wrong_code_are_not_empty() public {
        (bytes32 r, E.Effect memory e, E.Proof memory p) = _base();
        vm.expectCall(e.count.counter, abi.encodePacked(TALLY), uint64(0));
        vm.etch(e.count.counter, hex"00");
        vm.expectRevert(E.UnsupportedCount.selector);
        this.read(r, e, p);
        vm.etch(e.count.counter, type(GatedPoll).runtimeCode);
        vm.mockCall(
            address(LEDGER), abi.encodeCall(LEDGER.recordHeader, (p.values[3])), abi.encode(bytes32(0), 0, 0, 0, 0)
        );
        vm.expectRevert(E.BadValue.selector);
        this.read(r, e, p);
        _prepare(e, p);
        Evidence memory none;
        vm.mockCall(
            address(READS), abi.encodeCall(READS.evidence, (address(LEDGER), 14)), abi.encode(Status.UNKNOWN, none)
        );
        vm.expectRevert(E.UnknownPublisher.selector);
        this.read(r, e, p);
    }

    function test_bounds_and_wrong_target() public {
        (bytes32 r, E.Effect memory e, E.Proof memory p) = _base();
        vm.expectCall(e.count.counter, abi.encodePacked(TALLY), uint64(0));
        e.subject = bytes32("other");
        vm.expectRevert(E.WrongCommitment.selector);
        this.read(r, e, p);
        p.values = new bytes32[](257);
        vm.expectRevert(E.InvalidEffect.selector);
        this.read(r, e, p);
        p.values = new bytes32[](1);
        vm.expectRevert(E.InvalidEffect.selector);
        this.read(r, e, p);
        p = _proof(BASE);
        p.data = new bytes(65537);
        vm.expectRevert(E.WrongRevision.selector);
        this.read(r, e, p);
    }

    function test_remote_span_cipher_and_external_descriptors_do_not_project() public {
        (, E.Effect memory e, E.Proof memory p) = _base();
        p.content = true;
        p.media = "application/json";
        vm.expectCall(e.count.counter, abi.encodePacked(TALLY), uint64(0));
        for (uint256 i; i < 4; ++i) {
            bytes memory descriptor = vm.parseJsonBytes(json, ".positives[0].content.form1carrier0.descriptorBody");
            // Even with the same bytesRef and claimed digest, another carrier, cipher or Type cannot pass.
            if (i < 2) descriptor[95] = bytes1(uint8(i + 1));
            if (i == 2) descriptor[223] = 0x01;
            bytes32 t = i == 3
                ? vm.parseJsonBytes32(vm.readFile("../../release/prague/expected.json"), '.typeIds["files-external/1"]')
                : CONTENT;
            bytes32 r = Keys.record(ROOT, abi.encode(p.file, uint256(1), Keys.record(t, descriptor)));
            vm.expectRevert(E.WrongRevision.selector);
            this.read(r, e, p);
        }
    }

    function test_no_vote_when_a_subject_is_missing_or_an_address_is_too_wide() public {
        (E.Effect memory e,) = _words(".positives[1]");
        E.Proof memory p = _proof(".positives[1]");
        bytes32 r = _inline(p);
        _prepare(e, p);
        _publisher(r, ROOT);
        vm.expectCall(e.count.counter, abi.encodePacked(TALLY), uint64(0));
        vm.mockCall(address(LEDGER), abi.encodeCall(LEDGER.subjectCreatedAt, (p.values[1])), abi.encode(uint64(0)));
        vm.expectRevert(E.BadValue.selector);
        this.read(r, e, p);

        (e,) = _words(".positives[2]");
        p = _proof(".positives[2]");
        p.values[1] = bytes32(uint256(1) << 160);
        bytes memory hexCommit = bytes(vm.toString(E.commitment(e, p.values)));
        for (uint256 i; i < 64; ++i) {
            p.data[33 + i] = hexCommit[2 + i];
        }
        r = _inline(p);
        _publisher(r, ROOT);
        vm.expectRevert(E.BadValue.selector);
        this.read(r, e, p);
    }
}
