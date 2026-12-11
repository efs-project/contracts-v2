// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {console2} from "forge-std/Test.sol";
import {PricesBase} from "./PricesBase.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {Action, ActionKind, Coordinate, Purpose} from "../../src/interfaces/Actions.sol";
import {Coverage, Status} from "../../src/interfaces/Results.sol";
import {AdmissionRow, Evidence, PublicationView} from "../../src/interfaces/Views.sol";

/// @notice G7 of the on-chain use-case matrix: what the lists generation 1 keeps today cover.
///         (a) `backlink` (purpose, target) when the target is an ADDRESS and when it is a created SUBJECT (a file);
///         (b) from the sha256 of some bytes to a file and its name: the `digest` list, then what follows;
///         (c) everything one author stated, without knowing the subject.
///         Every figure is from a cold Realm (`PricesBase`): a write is one `execute`, a read one call or one stated
///         sequence of calls. Workloads are in each test.
contract KeptListCoverageTest is PricesBase {
    bytes32 internal topic;
    bytes32[] internal xs;

    function setUp() public override {
        super.setUp();
        (Action[] memory a, bytes[] memory b, bytes32 id) =
            EfsTopics.registerWord(_topicTypes(), "coverage");
        _execAs(address(this), a, b);
        topic = id;
        xs = _things(24);
        (a, b,) = EfsTopics.registerWord(_topicTypes(), "hello-alice");
        _execAs(alice, a, b);
        (a, b,) = EfsTopics.registerWord(_topicTypes(), "hello-bob");
        _execAs(bob, a, b);
    }

    function _home(address who) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(who)));
    }

    // ---- (a) ---------------------------------------------------------------------------------------------------------

    /// Workload: Alice states 20 settings, one per thing, each pointing at Bob's address; then one pointing at a file
    /// she created (whose FOLDER entry already points at the file). The measured write is the first of these.
    function test_a_backlink_to_an_address_and_to_a_file_subject() public {
        bytes32 key = EfsTopics.propertyKey("owner");
        bytes32 bobWord = _home(bob);
        uint256 g = _gas1(alice, EfsTopics.property(xs[0], key, bobWord, 0));
        console2.log("write: a setting whose target is an address (first statement)", g);
        Action[] memory a = new Action[](19);
        for (uint256 i = 1; i < 20; ++i) {
            a[i - 1] = EfsTopics.property(xs[i], key, bobWord, 0);
        }
        _execAs(alice, a, new bytes[](19));
        (Coverage c, uint64 count, uint64 live) = _headOf(F_BACKLINK, Purpose.PROPERTY, bobWord);
        assertEq(uint8(c), uint8(Coverage.COMPLETE));
        assertEq(count, 20, "an ADDRESS target is filed");
        assertEq(live, 20);
        _coolAll();
        g = gasleft();
        uint64[] memory e;
        (c, e) = _slice(F_BACKLINK, Purpose.PROPERTY, bobWord, 20);
        g -= gasleft();
        assertEq(uint8(c), uint8(Coverage.COMPLETE));
        assertEq(e.length, 20);
        console2.log("read: backlink page of 20, target an address, raw slice", g);
        _coolAll();
        g = gasleft();
        (,, uint64 targetKind,) = _targetKindOf(e[0]);
        g -= gasleft();
        assertEq(targetKind, 3, "the row says ADDRESS");
        console2.log("read: one backlink entry's admission row (LedgerReads.admission), gas", g);

        // a file subject: the FOLDER entry that names it, and a setting pointing at it
        bytes32 file = _attach(alice, _home(alice), "doc.txt");
        (c, count, live) = _headOf(F_BACKLINK, Purpose.FOLDER, file);
        assertEq(uint8(c), uint8(Coverage.COMPLETE));
        assertEq(count, 1, "the FOLDER entry that names the file is filed under the file subject");
        g = _gas1(bob, EfsTopics.property(xs[0], EfsTopics.propertyKey("see-also"), file, 0));
        console2.log("write: a setting whose target is a file subject (first statement)", g);
        (c, count, live) = _headOf(F_BACKLINK, Purpose.PROPERTY, file);
        assertEq(uint8(c), uint8(Coverage.COMPLETE));
        assertEq(count, 1, "a SUBJECT target is filed");
        (c, e) = _slice(F_BACKLINK, Purpose.PROPERTY, file, 20);
        assertEq(uint8(c), uint8(Coverage.COMPLETE));
        (,, targetKind,) = _targetKindOf(e[0]);
        assertEq(targetKind, 2, "the row says SUBJECT");
    }

    /// One admission row's kind, binding ordinal, target kind and target. Reverts unless the row is PRESENT, so a
    /// refused read is never taken for a row of kind 0.
    function _targetKindOf(uint64 admission)
        internal
        view
        returns (uint8 kind, uint64 ordinal, uint64 targetKind, bytes32 target)
    {
        AdmissionRow memory row = _admission(admission);
        return (row.kind, row.bindingOrdinal, row.targetKind, row.a);
    }

    /// `LedgerReads.admission`, PRESENT or a revert.
    function _admission(uint64 ordinal) internal view returns (AdmissionRow memory row) {
        Status st;
        (st, row) = reads.admission(address(r.ledger), ordinal);
        require(st == Status.PRESENT, "admission row");
    }

    // ---- (b) ---------------------------------------------------------------------------------------------------------

    function _digestKey(bytes memory payload) internal pure returns (bytes32) {
        return keccak256(abi.encode(bytes32(uint256(SHA256)), sha256(payload)));
    }

    /// Workload: Alice stores some bytes in one publication and, in a later publication, makes a file that names
    /// them; Bob stores other bytes and makes his file in the same publication. Each file is at its author's home.
    function test_b_hash_to_file() public {
        bytes memory early = "bytes stored first, the file made later";
        bytes memory together = "bytes stored with their file";
        (Action[] memory a, bytes[] memory b, bytes32 descA) =
            EfsFiles.storeContent(ft, early, 8160, "text/plain");
        _execAs(alice, a, b);
        bytes32 fileA;
        (a, b, fileA,) = EfsFiles.createFileRef(
            ft, _pid(alice), _home(alice), keccak256("a"), "early.txt", descA, true
        );
        _execAs(alice, a, b);
        (Action[] memory ca, bytes[] memory cb, bytes32 descB) =
            EfsFiles.storeContent(ft, together, 8160, "text/plain");
        (Action[] memory fa, bytes[] memory fb, bytes32 fileB,) = EfsFiles.createFileRef(
            ft, _pid(bob), _home(bob), keccak256("b"), "together.txt", descB, true
        );
        (a, b) = EfsFiles.concat(ca, cb, fa, fb);
        _execAs(bob, a, b);

        // step 1: hash -> the descriptor record (the digest list, then the admission row)
        _coolAll();
        uint256 g = gasleft();
        (Coverage c, uint64[] memory e) = _slice(F_DIGEST, 0, _digestKey(together), 20);
        AdmissionRow memory row = _admission(e[0]);
        g -= gasleft();
        assertEq(uint8(c), uint8(Coverage.COMPLETE));
        assertEq(row.a, descB, "the digest entry's admission is the descriptor's PUBLISH");
        console2.log("hash -> descriptor record: digest slice + admission row, gas", g);
        (c, e) = _slice(F_DIGEST, 0, _digestKey(early), 20);
        assertEq(uint8(c), uint8(Coverage.COMPLETE));
        AdmissionRow memory rowA = _admission(e[0]);
        assertEq(rowA.a, descA);

        // step 2: descriptor -> file. No kept list goes there: files-root/1 declares no references (no
        // reference-position entry names the descriptor) and the HEAD statement points at the root record, not at
        // the descriptor (no backlink under any purpose names it)
        // each count of 0 is an answer only because the index vouches for the list (COMPLETE)
        uint64 count;
        (c, count,) = _headOf(F_REFERENCE, typeIds[T_ROOT], descB);
        assertEq(uint8(c), uint8(Coverage.COMPLETE));
        assertEq(count, 0, "no reference-position list from the descriptor to the root record");
        (c, count,) = _headOf(F_BACKLINK, Purpose.HEAD, descB);
        assertEq(uint8(c), uint8(Coverage.COMPLETE));
        assertEq(count, 0, "no backlink to the descriptor");
        (c, count,) = _headOf(F_REFERENCE, typeIds[T_CONTENT], descB);
        assertEq(uint8(c), uint8(Coverage.COMPLETE));
        assertEq(count, 0);

        // only when the file was made in the descriptor's own publication: that publication's other rows
        _coolAll();
        g = gasleft();
        bytes32 root = _rootInPublication(row.publication);
        (Status st, bytes32[] memory w) = reads.bodyWords(address(r.ledger), root, 0, 1);
        g -= gasleft();
        assertEq(uint8(st), uint8(Status.PRESENT));
        assertEq(w[0], fileB, "the root record's word 0 is the file");
        console2.log(
            "descriptor -> file, same publication: evidence + admissions + record headers + body word, gas",
            g
        );
        assertEq(
            _rootInPublication(rowA.publication),
            bytes32(0),
            "Alice's file is in another publication"
        );

        // step 3: file -> its name and folder: the FOLDER entry's backlink, then the binding cell
        _coolAll();
        g = gasleft();
        (c, e) = _slice(F_BACKLINK, Purpose.FOLDER, fileB, 20);
        AdmissionRow memory fr = _admission(e[0]);
        uint64[] memory ords = new uint64[](1);
        ords[0] = fr.bindingOrdinal;
        (Status[] memory cs,, Coordinate[] memory cells,) =
            views.bindingCells(address(r.ledger), ords);
        bytes memory name;
        (st, name) = reads.bodySlice(
            address(r.ledger), EfsFiles.nameRecord(typeIds[T_NAME], cells[0].role), 0, 12
        );
        g -= gasleft();
        assertEq(uint8(c), uint8(Coverage.COMPLETE));
        assertEq(uint8(cs[0]), uint8(Status.PRESENT));
        assertEq(uint8(st), uint8(Status.PRESENT));
        assertEq(cells[0].subject, _home(bob), "the folder");
        assertEq(name, bytes("together.txt"), "the name");
        console2.log(
            "file -> folder and name: backlink slice + admission + bindingCells + name body, gas", g
        );

        // Alice's file: only a walk of every files-root/1 record (unique-by-type), reading each one's form and
        // descriptor words, finds it. One page of that walk over 20 roots:
        for (uint256 i; i < 18; ++i) {
            _attach(alice, _home(alice), bytes(string.concat("f-", vm.toString(i))));
        }
        _coolAll();
        g = gasleft();
        (bytes32 found, uint256 rows) = _scanRoots(descA, 20);
        g -= gasleft();
        assertEq(rows, 20, "a page of 20 roots");
        assertEq(found, fileA, "found by the walk");
        console2.log("descriptor -> file by walking files-root/1: a page of 20 roots, gas", g);
    }

    /// The `files-root/1` record admitted in `publication`, 0 when none: the evidence row (first admission, leaf
    /// count), the publication's admission rows, and each PUBLISH row's record header (its Type). Reverts unless
    /// the evidence row is PRESENT and every leaf's admission row came back, so 0 means "none", never "not read".
    function _rootInPublication(uint64 publication) internal view returns (bytes32) {
        (Status st, Evidence memory ev) = reads.evidence(address(r.ledger), publication);
        require(st == Status.PRESENT, "evidence row");
        (AdmissionRow[] memory rows,,) =
            reads.admissions(address(r.ledger), ev.firstAdmission, ev.leafCount);
        require(rows.length == ev.leafCount, "every admission row of the publication");
        for (uint256 i; i < rows.length; ++i) {
            if (rows[i].kind != ActionKind.PUBLISH) continue;
            (bytes32 t,,,,) = r.hot.recordHeader(rows[i].a);
            if (t == typeIds[T_ROOT]) return rows[i].a;
        }
        return 0;
    }

    /// One page of the walk: the first `n` entries of `unique-by-type(files-root/1)`, each turned into its record
    /// (admission row) and its words 0..2 (file, form, descriptor). Reverts unless the slice's coverage is
    /// COMPLETE and every row and word read is PRESENT, so "not found" means none of these roots names it.
    function _scanRoots(bytes32 desc, uint16 n)
        internal
        view
        returns (bytes32 found, uint256 rows)
    {
        (Coverage c, uint64[] memory e) = _slice(F_UNIQUE, typeIds[T_ROOT], 0, n);
        require(c == Coverage.COMPLETE, "unique-by-type coverage");
        rows = e.length;
        for (uint256 i; i < e.length; ++i) {
            AdmissionRow memory row = _admission(e[i]);
            (Status st, bytes32[] memory w) = reads.bodyWords(address(r.ledger), row.a, 0, 3);
            require(st == Status.PRESENT && w.length == 3, "root words");
            if (uint256(w[1]) == 1 && w[2] == desc && found == 0) found = w[0];
        }
    }

    bytes32 internal F_UNIQUE = Keys.familyId("unique-by-type");
    bytes32 internal F_BY_AUTHOR = Keys.familyId("by-author");

    // ---- (c) ---------------------------------------------------------------------------------------------------------

    /// Workload: one author makes 20 publications, each a `text/1` record and a label pointing at it (a PUBLISH and a
    /// PROPERTY statement), at 20 different subjects.
    function test_c_everything_an_author_stated() public {
        address who = makeAddr("coverage/author");
        bytes32 pid = _pid(who);
        (Action[] memory a, bytes[] memory b,) =
            EfsTopics.registerWord(_topicTypes(), "hello-author");
        _execAs(who, a, b);
        (uint64 nonce0,) = r.hot.nonceOf(pid);
        for (uint256 i; i < 20; ++i) {
            (a, b,) = EfsTopics.label(
                _topicTypes(), xs[i], "en", bytes(string.concat("label ", vm.toString(i))), 0
            );
            _execAs(who, a, b);
        }

        // by-author: the author's records (every PUBLISH/REUSE), keyed by the principal alone; no statement is in it
        (Coverage c, uint64 count,) = _headOf(F_BY_AUTHOR, 0, pid);
        assertEq(uint8(c), uint8(Coverage.COMPLETE));
        assertEq(count, 21, "the word page and the 20 text records");
        _coolAll();
        uint256 g = gasleft();
        uint64[] memory e;
        (c, e) = _slice(F_BY_AUTHOR, 0, pid, 20);
        g -= gasleft();
        assertEq(uint8(c), uint8(Coverage.COMPLETE));
        console2.log("by-author page of 20 (records only), raw slice, gas", g);
        for (uint256 i; i < e.length; ++i) {
            AdmissionRow memory row = _admission(e[i]);
            assertEq(row.kind, ActionKind.PUBLISH, "by-author holds records, not statements");
        }

        // the author's statements: no index list is keyed by the author alone (history needs the position, scope the
        // purpose and subject, role-scope the purpose and role). The ledger's own per-author publication chain gives
        // them: publication by nonce, its admission rows, the BIND rows' binding cells
        _coolAll();
        g = gasleft();
        uint64[] memory ords = new uint64[](20);
        uint256 k;
        for (uint64 i; i < 20; ++i) {
            (Status st, PublicationView memory v) =
                views.publication(address(r.ledger), pid, nonce0 + i);
            require(st == Status.PRESENT, "publication");
            for (uint256 j; j < v.admissions.length; ++j) {
                if (v.admissions[j].kind == ActionKind.BIND) {
                    ords[k++] = v.admissions[j].bindingOrdinal;
                }
            }
        }
        (Status[] memory cs,, Coordinate[] memory cells,) =
            views.bindingCells(address(r.ledger), ords);
        g -= gasleft();
        assertEq(k, 20);
        for (uint256 i; i < 20; ++i) {
            assertEq(uint8(cs[i]), uint8(Status.PRESENT), "binding cell");
        }
        for (uint256 i; i < 20; ++i) {
            assertEq(cells[i].purpose, Purpose.PROPERTY);
            assertEq(cells[i].subject, xs[i]);
        }
        console2.log(
            "an author's statements: 20 publications by nonce (LedgerViews.publication) + bindingCells, gas",
            g
        );
    }
}
