// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {console2} from "forge-std/Test.sol";
import {TopicReadersBase} from "../readers/TopicReadersBase.sol";
import {ConfigUser, FilesKeeper} from "../../examples/OnchainFiles.sol";
import {FilesPageReader} from "../../src/readers/FilesPageReader.sol";
import {LensReader} from "../../src/readers/LensReader.sol";
import {Action, Place, Purpose} from "../../src/interfaces/Actions.sol";
import {ILedgerReads} from "../../src/interfaces/ILedgerReads.sol";
import {IFilesPageReader} from "../../src/interfaces/Readers.sol";
import {Status} from "../../src/interfaces/Results.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {EfsNative} from "../../src/lib/EfsNative.sol";
import {
    EfsRead,
    E_EFS_HIDDEN,
    E_EFS_NOT_A_FILE,
    E_EFS_NOT_INLINE,
    E_EFS_NO_ENTRY,
    E_EFS_READ,
    E_EFS_TOO_LONG
} from "../../src/lib/EfsRead.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {Keys} from "../../src/lib/Keys.sol";

/// The library's reads behind external calls, so a revert can be expected and a read's gas measured as one call.
contract ReadProbe {
    function read(
        EfsRead.Realm memory r,
        bytes32 place,
        bytes memory name,
        bytes32[] memory authors,
        uint32 maxBytes
    ) external view returns (bytes memory) {
        return EfsRead.read(r, place, name, authors, maxBytes);
    }

    function file(
        EfsRead.Realm memory r,
        bytes32 place,
        bytes memory name,
        bytes32[] memory authors
    ) external view returns (bytes32, bytes32) {
        return EfsRead.file(r, place, name, authors);
    }

    function entry(
        EfsRead.Realm memory r,
        bytes32 place,
        bytes memory name,
        bytes32[] memory authors
    ) external view returns (bytes32, bool) {
        return EfsRead.entry(r, place, name, authors);
    }
}

/// @notice The on-chain acceptance test (James, 2026-12-10: "anything vital to the system must work onchain"): one
///         contract keeps files and folders in EFS as itself, another reads them under a fixed list of authors and
///         uses a value, with no browser and no backend. On record here:
///         - a file saved at a shared place and in the writer's own home, resolved by name, its bytes read and a
///           number from it used in a state change; a second save is a new revision the reader sees;
///         - an author outside the list writing the same name changes nothing, before or after;
///         - each way a read cannot answer has its own revert: no entry, hidden, a folder, too long, bytes not in
///           the record, a refused call;
///         - folder tasks from a contract: make a folder, list it in pages, check a name, rename, move, remove,
///           save the name again; make a shared place and list the places shown;
///         - "is X tagged T by any of these authors", and the list's own verdict.
///         The gas of every write and read is logged (`forge test --match-path test/consumer/OnchainFiles.t.sol
///         -vv`), each from cold accounts, as a call from another contract would pay it.
contract OnchainFilesTest is TopicReadersBase {
    LensReader internal lens;
    FilesPageReader internal files;
    ReadProbe internal probe;
    FilesKeeper internal keeper;
    ConfigUser internal user; // trusts the keeper only; the setting is /apps/market/fee
    ConfigUser internal atHome; // trusts the keeper only; the setting is fee in the keeper's home
    bytes32 internal market; // the shared place /apps/market
    bytes32 internal keeperId;

    function setUp() public override {
        super.setUp();
        lens = new LensReader(address(r.ledger), address(views), address(reads));
        files = new FilesPageReader(
            address(r.ledger),
            address(views),
            address(reads),
            typeIds[T_NAME],
            typeIds[T_ROOT],
            typeIds[T_CHILD]
        );
        probe = new ReadProbe();
        bytes[] memory w = new bytes[](2);
        (w[0], w[1]) = (bytes("apps"), bytes("market"));
        (Action[] memory a, bytes[] memory b, bytes32 id) = EfsTopics.registerPath(_topicTypes(), w);
        _execAs(address(this), a, b);
        market = id;
        keeper = new FilesKeeper(r.ledger, ft, _topicTypes());
        // the author list is made on this Realm, after the keeper has code
        keeperId = EfsNative.principalOf(r.ledger, address(keeper));
        user = new ConfigUser(_realm(), _topicTypes(), _by(keeperId), market, "fee");
        atHome = new ConfigUser(_realm(), _topicTypes(), _by(keeperId), keeper.home(), "fee");
    }

    function _realm() internal view returns (EfsRead.Realm memory) {
        return EfsRead.Realm(
            address(r.ledger),
            ILedgerReads(address(reads)),
            files,
            lens,
            typeIds[T_ROOT],
            typeIds[T_CHILD]
        );
    }

    function _by(bytes32 x) internal pure returns (bytes32[] memory l) {
        l = new bytes32[](1);
        l[0] = x;
    }

    function _by(bytes32 x, bytes32 y) internal pure returns (bytes32[] memory l) {
        l = new bytes32[](2);
        (l[0], l[1]) = (x, y);
    }

    /// Every account a write or a read touches is cold again, as at the start of a transaction.
    function _fresh() internal {
        _cool();
        vm.cool(address(lens));
        vm.cool(address(files));
        vm.cool(address(keeper));
        vm.cool(address(user));
        vm.cool(address(atHome));
        vm.cool(address(probe));
    }

    function _feePosition(bytes32 place) internal pure returns (bytes32) {
        return Keys.position(Purpose.FOLDER, place, keccak256("fee"));
    }

    function _aliceSaves(bytes32 place, bytes memory name, bytes memory document)
        internal
        returns (bytes32 file)
    {
        (Action[] memory a, bytes[] memory b, bytes32 f,) = EfsFiles.createFile(
            ft, _pid(alice), place, keccak256(abi.encode(place, name)), name, document, true
        );
        _execAs(alice, a, b);
        return f;
    }

    // ---- a: one contract saves, another reads and uses the value ------------------------------------------------

    function test_a_contract_saves_a_file_and_another_contract_uses_its_value() public {
        assertEq(keeper.principal(), keeperId, "the keeper writes as the principal the list names");
        vm.expectRevert(abi.encodeWithSelector(E_EFS_NO_ENTRY.selector, _feePosition(market)));
        user.feeBps();

        _fresh();
        uint256 g = gasleft();
        bytes32 file = keeper.save(market, "fee", abi.encode(uint256(250)));
        console2.log("write: save a new 32-byte file at a shared place", g - gasleft());

        _fresh();
        g = gasleft();
        uint256 fee = user.feeBps();
        console2.log("read: resolve the name under 1 author and read 32 bytes", g - gasleft());
        assertEq(fee, 250);
        assertEq(user.charge(20_000), 500, "the value is used");
        assertEq(user.collected(), 500);

        _fresh();
        g = gasleft();
        bytes32 again = keeper.save(market, "fee", abi.encode(uint256(300)));
        console2.log("write: save a new revision of the file", g - gasleft());
        assertEq(again, file, "the same file");
        assertEq(user.feeBps(), 300, "the reader sees the new revision");

        // the same in the keeper's own home, a place that needs no registration
        _fresh();
        g = gasleft();
        keeper.save(keeper.home(), "fee", abi.encode(uint256(75)));
        console2.log("write: save a new 32-byte file in the contract's home", g - gasleft());
        assertEq(atHome.feeBps(), 75);
        assertEq(user.feeBps(), 300, "one place does not move the other");
    }

    // ---- d: only the listed author is read ------------------------------------------------------------------------

    function test_an_author_outside_the_list_writing_the_same_name_changes_nothing() public {
        // the outsider is there first
        _aliceSaves(market, "fee", abi.encode(uint256(9_999)));
        vm.expectRevert(abi.encodeWithSelector(E_EFS_NO_ENTRY.selector, _feePosition(market)));
        user.feeBps();

        bytes32 file = keeper.save(market, "fee", abi.encode(uint256(250)));
        assertEq(user.feeBps(), 250);

        // a reader's list decides: one that ranks the outsider first reads the outsider's file
        ConfigUser other = new ConfigUser(
            _realm(), _topicTypes(), _by(Keys.principal(alice), keeperId), market, "fee"
        );
        assertEq(other.feeBps(), 9_999);
        ConfigUser keeperFirst = new ConfigUser(
            _realm(), _topicTypes(), _by(keeperId, Keys.principal(alice)), market, "fee"
        );
        assertEq(keeperFirst.feeBps(), 250);

        // the outsider points her own HEAD of the keeper's file at another number: the file is the keeper's
        // subject, the revision each reader gets is chosen by its own list
        (, bytes32 revision) = probe.file(_realm(), market, "fee", _by(keeperId));
        (Action[] memory a, bytes[] memory b,) =
            EfsFiles.edit(ft, file, revision, abi.encode(uint256(1)), 0);
        _execAs(alice, a, b);
        assertEq(user.feeBps(), 250);
        assertEq(keeperFirst.feeBps(), 250);

        // the outsider hides the name: nothing for a reader that does not list her, everything for one that ranks
        // her first
        (a, b) = EfsFiles.hide(market, "fee", _rev(alice, Purpose.FOLDER, market, keccak256("fee")));
        _execAs(alice, a, b);
        assertEq(user.feeBps(), 250);
        assertEq(keeperFirst.feeBps(), 250);
        vm.expectRevert(abi.encodeWithSelector(E_EFS_HIDDEN.selector, _feePosition(market)));
        other.feeBps();
    }

    // ---- each way a read cannot answer ----------------------------------------------------------------------------

    function test_each_way_a_read_cannot_answer_has_its_own_revert() public {
        EfsRead.Realm memory rm = _realm();
        bytes32[] memory l = _by(keeperId);
        bytes32 position = _feePosition(market);

        // no entry
        vm.expectRevert(abi.encodeWithSelector(E_EFS_NO_ENTRY.selector, position));
        probe.read(rm, market, "fee", l, 32);

        // longer than the caller allows: refused before the bytes are read
        keeper.save(market, "fee", new bytes(100));
        (, bytes32 revision) = probe.file(rm, market, "fee", l);
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_TOO_LONG.selector, revision, uint256(100), uint256(32))
        );
        probe.read(rm, market, "fee", l, 32);
        assertEq(probe.read(rm, market, "fee", l, 100).length, 100, "the bound is inclusive");

        // a file of no bytes is a file
        keeper.save(market, "empty", "");
        assertEq(probe.read(rm, market, "empty", l, 0).length, 0);

        // hidden by the listed author
        keeper.hide(market, "fee");
        vm.expectRevert(abi.encodeWithSelector(E_EFS_HIDDEN.selector, position));
        probe.read(rm, market, "fee", l, 100);

        // a folder is not a file
        bytes32 folder = keeper.makeFolder(market, "docs");
        vm.expectRevert(
            abi.encodeWithSelector(
                E_EFS_NOT_A_FILE.selector,
                Keys.position(Purpose.FOLDER, market, keccak256("docs")),
                folder
            )
        );
        probe.read(rm, market, "docs", l, 100);
        (bytes32 target, bool isFile) = probe.entry(rm, market, "docs", l);
        assertEq(target, folder);
        assertFalse(isFile);

        // bytes kept in chunks, not in the revision record: named, with the form word
        (Action[] memory a, bytes[] memory b, bytes32 descriptor) =
            EfsFiles.storeContent(ft, new bytes(300), 8160, "");
        _execAs(alice, a, b);
        bytes32 big;
        (a, b, big,) = EfsFiles.createFileRef(
            ft, _pid(alice), market, keccak256("big"), "big", descriptor, true
        );
        _execAs(alice, a, b);
        (, revision) = probe.file(rm, market, "big", _by(Keys.principal(alice)));
        vm.expectRevert(abi.encodeWithSelector(E_EFS_NOT_INLINE.selector, revision, uint256(1)));
        probe.read(rm, market, "big", _by(Keys.principal(alice)), 1_000);

        // no authors: the reader refuses, and the refusal is not turned into "no entry"
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_READ.selector, EfsRead.WHAT_NAME, Status.INVALID)
        );
        probe.read(rm, market, "fee", new bytes32[](0), 100);
    }

    // ---- b: folder tasks from a contract --------------------------------------------------------------------------

    function test_a_contract_makes_lists_renames_moves_and_removes() public {
        bytes32 home = keeper.home();
        _fresh();
        uint256 g = gasleft();
        bytes32 docs = keeper.makeFolder(home, "docs");
        console2.log("write: make a folder", g - gasleft());
        bytes32 a = keeper.save(docs, "a.txt", "alpha");
        keeper.save(docs, "b.txt", "beta");

        // list the folder: one page, then page by page
        _fresh();
        g = gasleft();
        (IFilesPageReader.Row[] memory rows, bytes memory next) = atHome.page(docs, "", 10);
        console2.log("read: list a folder of 2 files (names and revisions)", g - gasleft());
        assertEq(rows.length, 2);
        assertEq(next.length, 0, "the listing is done");
        assertEq(string(rows[0].name), "a.txt");
        assertEq(rows[0].target, a);
        assertEq(string(rows[1].name), "b.txt");
        (rows, next) = atHome.page(docs, "", 1);
        assertEq(rows.length, 1);
        assertTrue(next.length != 0, "there is more");
        (rows, next) = atHome.page(docs, next, 1);
        assertEq(rows.length, 1);
        assertEq(string(rows[0].name), "b.txt");
        if (next.length != 0) {
            // the row limit was met at the last entry: one more call says the listing is done
            (rows, next) = atHome.page(docs, next, 1);
            assertEq(rows.length, 0);
        }
        assertEq(next.length, 0);

        // does a name exist
        _fresh();
        g = gasleft();
        bool there = atHome.has(docs, "a.txt");
        console2.log("read: does a name exist", g - gasleft());
        assertTrue(there);
        assertFalse(atHome.has(docs, "zzz.txt"));

        // rename
        _fresh();
        g = gasleft();
        keeper.move(docs, "a.txt", docs, "c.txt");
        console2.log("write: rename a file", g - gasleft());
        assertFalse(atHome.has(docs, "a.txt"));
        (bytes32 target, bool isFile) = probe.entry(_realm(), docs, "c.txt", _by(keeperId));
        assertEq(target, a, "the same file under the new name");
        assertTrue(isFile);
        assertEq(string(probe.read(_realm(), docs, "c.txt", _by(keeperId), 100)), "alpha");

        // move to another folder
        bytes32 archive = keeper.makeFolder(home, "archive");
        _fresh();
        g = gasleft();
        keeper.move(docs, "c.txt", archive, "c.txt");
        console2.log("write: move a file to another folder", g - gasleft());
        assertFalse(atHome.has(docs, "c.txt"));
        assertTrue(atHome.has(archive, "c.txt"));

        // remove, then save the name again (the entry expects the revision the removal left)
        _fresh();
        g = gasleft();
        keeper.remove(archive, "c.txt");
        console2.log("write: remove a file", g - gasleft());
        assertFalse(atHome.has(archive, "c.txt"));
        keeper.save(archive, "c.txt", "again");
        assertEq(string(probe.read(_realm(), archive, "c.txt", _by(keeperId), 100)), "again");

        // the home lists its two folders
        (rows, next) = atHome.page(home, "", 10);
        assertEq(rows.length, 2);
        assertEq(rows[0].target, docs);
        assertEq(rows[1].target, archive);
        assertEq(rows[0].targetKind, 1, "a folder is a record");
    }

    function test_a_contract_makes_a_shared_place_and_lists_the_places_shown() public {
        (bytes32[] memory shown, bool more) = user.places(market, 16);
        assertEq(shown.length, 0);
        assertFalse(more);

        _fresh();
        uint256 g = gasleft();
        bytes32 reports = keeper.makePlace(market, "reports");
        console2.log("write: make a shared place (register and mark)", g - gasleft());
        assertEq(
            reports,
            EfsTopics.childId(
                _topicTypes().topic, market, EfsTopics.wordPageId(_topicTypes().word, "reports")
            )
        );

        _fresh();
        g = gasleft();
        (shown, more) = user.places(market, 16);
        console2.log("read: list the places shown at a shared place (1 mark)", g - gasleft());
        assertEq(shown.length, 1);
        assertEq(shown[0], reports);
        assertFalse(more);

        // a file inside the new place, and a top-level place
        keeper.save(reports, "q4", "numbers");
        assertEq(string(probe.read(_realm(), reports, "q4", _by(keeperId), 100)), "numbers");
        bytes32 top = keeper.makePlace(Place.ROOT, "onchain");
        ConfigUser atRoot =
            new ConfigUser(_realm(), _topicTypes(), _by(keeperId), Place.ROOT, "fee");
        (shown, more) = atRoot.places(Place.ROOT, 16);
        assertEq(shown.length, 1);
        assertEq(shown[0], top);

        // an outsider's mark is not in the list of a reader that does not name her
        Action[] memory one = new Action[](1);
        bytes[] memory w = new bytes[](1);
        Action[] memory reg;
        bytes[] memory regBodies;
        bytes32 hers;
        (reg, regBodies, hers) = EfsTopics.registerChild(_topicTypes(), market, "spam", true);
        one[0] = EfsTopics.mark(market, hers, 0, 0);
        (Action[] memory a, bytes[] memory b) = EfsFiles.concat(reg, regBodies, one, w);
        _execAs(alice, a, b);
        (shown,) = user.places(market, 16);
        assertEq(shown.length, 1, "still the keeper's one");
    }

    // ---- c: tags --------------------------------------------------------------------------------------------------

    function test_is_a_thing_tagged_by_any_of_these_authors() public {
        bytes32 thing = things[0];
        assertFalse(user.taggedByAny(market, thing));

        // an outsider's tag is no tag for this reader
        _tag(alice, market, thing);
        assertFalse(user.taggedByAny(market, thing));
        assertFalse(user.tagged(market, thing));

        _fresh();
        uint256 g = gasleft();
        keeper.tag(market, thing, true);
        console2.log("write: tag a thing", g - gasleft());

        _fresh();
        g = gasleft();
        bool any = user.taggedByAny(market, thing);
        console2.log("read: is it tagged by any of 1 author", g - gasleft());
        assertTrue(any);
        assertTrue(user.tagged(market, thing));

        // "not this" by the listed author
        keeper.tag(market, thing, false);
        assertFalse(user.taggedByAny(market, thing));
        assertFalse(user.tagged(market, thing));

        // two authors: any of them tags it; the list's own verdict is its first speaker's
        ConfigUser both = new ConfigUser(
            _realm(), _topicTypes(), _by(keeperId, Keys.principal(alice)), market, "fee"
        );
        _fresh();
        vm.cool(address(both));
        g = gasleft();
        any = both.taggedByAny(market, thing);
        console2.log("read: is it tagged by any of 2 authors", g - gasleft());
        assertTrue(any, "the second author tags it");
        assertFalse(both.tagged(market, thing), "the first author says not this");
    }
}
