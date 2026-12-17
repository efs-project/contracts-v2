// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {console2} from "forge-std/Test.sol";
import {TopicReadersBase} from "../readers/TopicReadersBase.sol";
import {ConfigUser, FilesKeeper} from "../../examples/OnchainFiles.sol";
import {FilesPageReader} from "../../src/readers/FilesPageReader.sol";
import {LensReader} from "../../src/readers/LensReader.sol";
import {Action, Coordinate, Place, Purpose} from "../../src/interfaces/Actions.sol";
import {ILedgerHot} from "../../src/interfaces/ILedgerHot.sol";
import {ILedgerReads} from "../../src/interfaces/ILedgerReads.sol";
import {IFilesPageReader} from "../../src/interfaces/Readers.sol";
import {Status} from "../../src/interfaces/Results.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {EfsNative} from "../../src/lib/EfsNative.sol";
import {
    EfsRead,
    E_EFS_HIDDEN,
    E_EFS_NOT_A_FILE,
    E_EFS_NOT_A_PLACE,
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
///         - a file saved in a folder of the writer's home and in the home itself, resolved by name, its bytes read
///           and a number from it used in a state change; a second save is a new revision the reader sees;
///         - the writer is home-only: a named entry at a shared place or the root is refused before anything is
///           sent (shared places are `OnchainFolders.t.sol`'s);
///         - an author outside the list writing the same name changes nothing, before or after;
///         - each way a read cannot answer has its own revert: no entry, hidden, a folder, too long, bytes not in
///           the record, a refused call;
///         - folder tasks from a contract: make a folder, list it in pages, check a name, rename, move, remove,
///           save the name again; a hidden name has no row in a page; make a shared place (New folder) and list
///           the places shown;
///         - "is X tagged T by any of these authors", and the list's own verdict.
///         The gas of every write and read is logged (`forge test --match-path test/consumer/OnchainFiles.t.sol
///         -vv`), each from cold accounts, as a call from another contract would pay it.
contract OnchainFilesTest is TopicReadersBase {
    LensReader internal lens;
    FilesPageReader internal files;
    ReadProbe internal probe;
    FilesKeeper internal keeper;
    ConfigUser internal user; // trusts the keeper only; the setting is fee in the keeper's folder "config"
    ConfigUser internal atHome; // trusts the keeper only; the setting is fee in the keeper's home
    bytes32 internal market; // the shared place /apps/market (tags and places only)
    bytes32 internal cfg; // the keeper's folder "config", in its home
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
        keeperId = Keys.contractPrincipal(r.hot.realmOrigin(), address(keeper));
        cfg = keeper.makeFolder(keeper.home(), "config");
        user = new ConfigUser(_realm(), _topicTypes(), _by(keeperId), cfg, "fee");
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
        vm.expectRevert(abi.encodeWithSelector(E_EFS_NO_ENTRY.selector, _feePosition(cfg)));
        user.feeBps();

        _fresh();
        uint256 g = gasleft();
        bytes32 file = keeper.save(cfg, "fee", abi.encode(uint256(250)));
        console2.log("write: save a new 32-byte file in a folder", g - gasleft());

        _fresh();
        g = gasleft();
        uint256 fee = user.feeBps();
        console2.log("read: resolve the name under 1 author and read 32 bytes", g - gasleft());
        assertEq(fee, 250);
        assertEq(user.charge(20_000), 500, "the value is used");
        assertEq(user.collected(), 500);

        _fresh();
        g = gasleft();
        bytes32 again = keeper.save(cfg, "fee", abi.encode(uint256(300)));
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
        _aliceSaves(cfg, "fee", abi.encode(uint256(9_999)));
        vm.expectRevert(abi.encodeWithSelector(E_EFS_NO_ENTRY.selector, _feePosition(cfg)));
        user.feeBps();

        bytes32 file = keeper.save(cfg, "fee", abi.encode(uint256(250)));
        assertEq(user.feeBps(), 250);

        // a reader's list decides: one that ranks the outsider first reads the outsider's file
        ConfigUser other = new ConfigUser(
            _realm(), _topicTypes(), _by(Keys.principal(alice), keeperId), cfg, "fee"
        );
        assertEq(other.feeBps(), 9_999);
        ConfigUser keeperFirst = new ConfigUser(
            _realm(), _topicTypes(), _by(keeperId, Keys.principal(alice)), cfg, "fee"
        );
        assertEq(keeperFirst.feeBps(), 250);

        // the outsider points her own HEAD of the keeper's file at another number: the file is the keeper's
        // subject, the revision each reader gets is chosen by its own list
        (, bytes32 revision) = probe.file(_realm(), cfg, "fee", _by(keeperId));
        (Action[] memory a, bytes[] memory b,) =
            EfsFiles.edit(ft, file, revision, abi.encode(uint256(1)), 0);
        _execAs(alice, a, b);
        assertEq(user.feeBps(), 250);
        assertEq(keeperFirst.feeBps(), 250);

        // the outsider hides the name: nothing for a reader that does not list her, everything for one that ranks
        // her first
        (a, b) = EfsFiles.hide(cfg, "fee", _rev(alice, Purpose.FOLDER, cfg, keccak256("fee")));
        _execAs(alice, a, b);
        assertEq(user.feeBps(), 250);
        assertEq(keeperFirst.feeBps(), 250);
        vm.expectRevert(abi.encodeWithSelector(E_EFS_HIDDEN.selector, _feePosition(cfg)));
        other.feeBps();
    }

    // ---- each way a read cannot answer ----------------------------------------------------------------------------

    function test_each_way_a_read_cannot_answer_has_its_own_revert() public {
        EfsRead.Realm memory rm = _realm();
        bytes32[] memory l = _by(keeperId);
        bytes32 position = _feePosition(cfg);

        // no entry
        vm.expectRevert(abi.encodeWithSelector(E_EFS_NO_ENTRY.selector, position));
        probe.read(rm, cfg, "fee", l, 32);

        // longer than the caller allows: refused before the bytes are read
        keeper.save(cfg, "fee", new bytes(100));
        (, bytes32 revision) = probe.file(rm, cfg, "fee", l);
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_TOO_LONG.selector, revision, uint256(100), uint256(32))
        );
        probe.read(rm, cfg, "fee", l, 32);
        assertEq(probe.read(rm, cfg, "fee", l, 100).length, 100, "the bound is inclusive");

        // a file of no bytes is a file
        keeper.save(cfg, "empty", "");
        assertEq(probe.read(rm, cfg, "empty", l, 0).length, 0);

        // hidden by the listed author
        keeper.hide(cfg, "fee");
        vm.expectRevert(abi.encodeWithSelector(E_EFS_HIDDEN.selector, position));
        probe.read(rm, cfg, "fee", l, 100);

        // a folder is not a file
        bytes32 folder = keeper.makeFolder(cfg, "docs");
        vm.expectRevert(
            abi.encodeWithSelector(
                E_EFS_NOT_A_FILE.selector,
                Keys.position(Purpose.FOLDER, cfg, keccak256("docs")),
                folder
            )
        );
        probe.read(rm, cfg, "docs", l, 100);
        (bytes32 target, bool isFile) = probe.entry(rm, cfg, "docs", l);
        assertEq(target, folder);
        assertFalse(isFile);

        // bytes kept in chunks, not in the revision record: named, with the form word
        (Action[] memory a, bytes[] memory b, bytes32 descriptor) =
            EfsFiles.storeContent(ft, new bytes(300), 8160, "");
        _execAs(alice, a, b);
        bytes32 big;
        (a, b, big,) =
            EfsFiles.createFileRef(ft, _pid(alice), cfg, keccak256("big"), "big", descriptor, true);
        _execAs(alice, a, b);
        (, revision) = probe.file(rm, cfg, "big", _by(Keys.principal(alice)));
        vm.expectRevert(abi.encodeWithSelector(E_EFS_NOT_INLINE.selector, revision, uint256(1)));
        probe.read(rm, cfg, "big", _by(Keys.principal(alice)), 1_000);

        // no authors: the reader refuses, and the refusal is not turned into "no entry"
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_READ.selector, EfsRead.WHAT_NAME, Status.INVALID)
        );
        probe.read(rm, cfg, "fee", new bytes32[](0), 100);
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
        (IFilesPageReader.Row[] memory rows, bytes memory next, uint256 skipped) =
            atHome.page(docs, "", 10);
        console2.log("read: list a folder of 2 files (names and revisions)", g - gasleft());
        assertEq(rows.length, 2);
        assertEq(skipped, 0, "no row breaks a law");
        assertEq(next.length, 0, "the listing is done");
        assertEq(string(rows[0].name), "a.txt");
        assertEq(rows[0].target, a);
        assertEq(string(rows[1].name), "b.txt");
        (rows, next,) = atHome.page(docs, "", 1);
        assertEq(rows.length, 1);
        assertTrue(next.length != 0, "there is more");
        (rows, next,) = atHome.page(docs, next, 1);
        assertEq(rows.length, 1);
        assertEq(string(rows[0].name), "b.txt");
        if (next.length != 0) {
            // the row limit was met at the last entry: one more call says the listing is done
            (rows, next,) = atHome.page(docs, next, 1);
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

        // the home lists its three folders (setUp made "config")
        (rows, next,) = atHome.page(home, "", 10);
        assertEq(rows.length, 3);
        assertEq(rows[0].target, cfg);
        assertEq(rows[1].target, docs);
        assertEq(rows[2].target, archive);
        assertEq(rows[1].targetKind, 1, "a folder is a record");
    }

    function test_the_keeper_is_home_only_and_refuses_a_shared_place() public {
        bytes32 home = keeper.home();
        bytes32 docs = keeper.makeFolder(home, "docs");
        keeper.save(docs, "a.txt", "alpha");
        bytes32[2] memory shared = [market, Place.ROOT];
        for (uint256 i; i < 2; ++i) {
            bytes32 at = shared[i];
            bytes memory refused = abi.encodeWithSelector(FilesKeeper.NotHomeOrFolder.selector, at);
            vm.expectRevert(refused);
            keeper.save(at, "fee", "1");
            vm.expectRevert(refused);
            keeper.makeFolder(at, "docs");
            vm.expectRevert(refused);
            keeper.move(docs, "a.txt", at, "a.txt");
            vm.expectRevert(refused);
            keeper.move(at, "a.txt", docs, "b.txt");
            vm.expectRevert(refused);
            keeper.remove(at, "a.txt");
            vm.expectRevert(refused);
            keeper.hide(at, "a.txt");
        }
        // another address's home is not this keeper's home
        bytes32 hers = bytes32(uint256(uint160(alice)));
        vm.expectRevert(abi.encodeWithSelector(FilesKeeper.NotHomeOrFolder.selector, hers));
        keeper.save(hers, "fee", "1");
        // nothing was written at the shared places: no named entry, no mark
        (uint8 state,,) = EfsRead.ownEntry(_realm(), keeperId, market, "fee");
        assertEq(state, 0, "no entry at /apps/market");
        (bytes32[] memory shown,) = user.places(Place.ROOT, 16);
        assertEq(shown.length, 0, "no mark at the root");
    }

    function test_a_hidden_name_has_no_row_in_a_page() public {
        // alice has "shared.txt" in the keeper's folder; the keeper hides that name; a reader ranking the keeper
        // first lists nothing for it (the reader filters the WHITEOUT row), and a lookup says hidden
        bytes32 docs = keeper.makeFolder(keeper.home(), "docs");
        _aliceSaves(docs, "shared.txt", "hers");
        keeper.save(docs, "mine.txt", "mine");
        ConfigUser both = new ConfigUser(
            _realm(), _topicTypes(), _by(keeperId, Keys.principal(alice)), docs, "shared.txt"
        );
        (IFilesPageReader.Row[] memory rows,, uint256 skipped) = both.page(docs, "", 10);
        assertEq(rows.length, 2, "both names before the hide");
        keeper.hide(docs, "shared.txt");
        bytes memory next;
        (rows, next, skipped) = both.page(docs, "", 10);
        assertEq(rows.length, 1, "the hidden name has no row");
        assertEq(string(rows[0].name), "mine.txt");
        assertEq(rows[0].rowKind, 1, "an ENTRY row");
        assertEq(skipped, 0, "a hidden name is not a skipped row: the reader does not return it");
        assertEq(next.length, 0);
        assertFalse(both.has(docs, "shared.txt"), "exists agrees");
        vm.expectRevert(
            abi.encodeWithSelector(
                E_EFS_HIDDEN.selector, Keys.position(Purpose.FOLDER, docs, keccak256("shared.txt"))
            )
        );
        probe.entry(_realm(), docs, "shared.txt", _by(keeperId, Keys.principal(alice)));
    }

    function test_a_contract_makes_a_shared_place_and_lists_the_places_shown() public {
        (bytes32[] memory shown, bool more) = user.places(market, 16);
        assertEq(shown.length, 0);
        assertFalse(more);

        _fresh();
        uint256 g = gasleft();
        bytes32 reports = keeper.makePlace(market, "reports");
        console2.log(
            "write: New folder at a shared place (register, 2 walk marks, the pinned mark)",
            g - gasleft()
        );
        assertEq(
            reports,
            EfsTopics.childId(
                _topicTypes().topic, market, EfsTopics.wordPageId(_topicTypes().word, "reports")
            )
        );
        // made on purpose: the place's own mark is pinned; the walk marked every level above it (number 0)
        (uint8 state,, bytes32 target) =
            EfsRead.own(_realm(), keeperId, Coordinate(Purpose.CHILD_MARK, market, reports));
        assertEq(state, 1);
        assertEq(target, reports);
        assertEq(_strength(market, reports), EfsTopics.PINNED, "the new place is pinned");
        bytes32 apps = EfsTopics.wordPageId(_topicTypes().word, "apps");
        assertEq(_strength(Place.ROOT, apps), 0, "a walk mark at the root");
        assertEq(_strength(apps, market), 0, "a walk mark at /apps");

        _fresh();
        g = gasleft();
        (shown, more) = user.places(market, 16);
        console2.log("read: list the places shown at a shared place (1 mark)", g - gasleft());
        assertEq(shown.length, 1);
        assertEq(shown[0], reports);
        assertFalse(more);

        // a top-level place: the root now shows /apps (the walk) and /onchain (New folder)
        bytes32 top = keeper.makePlace(Place.ROOT, "onchain");
        (shown, more) = user.places(Place.ROOT, 16);
        assertEq(shown.length, 2);
        assertEq(shown[0], apps);
        assertEq(shown[1], top);
        // New folder again where the pin stands adds nothing
        (, uint64 before,) =
            EfsRead.own(_realm(), keeperId, Coordinate(Purpose.CHILD_MARK, Place.ROOT, top));
        keeper.makePlace(Place.ROOT, "onchain");
        (, uint64 afterwards,) =
            EfsRead.own(_realm(), keeperId, Coordinate(Purpose.CHILD_MARK, Place.ROOT, top));
        assertEq(afterwards, before, "no second statement");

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

        // a home and a folder hold no marks: the folder list refuses them, never "none"
        bytes32 home = keeper.home();
        vm.expectRevert(abi.encodeWithSelector(E_EFS_NOT_A_PLACE.selector, home));
        user.places(home, 16);
        vm.expectRevert(abi.encodeWithSelector(E_EFS_NOT_A_PLACE.selector, cfg));
        user.places(cfg, 16);
    }

    /// The number of the keeper's own mark of `child` in `parent`.
    function _strength(bytes32 parent, bytes32 child) internal view returns (uint16 strength) {
        (,,,,,,, strength) = ILedgerHot(address(r.ledger))
            .head(Keys.binding(keeperId, Keys.position(Purpose.CHILD_MARK, parent, child)));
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
        // the tag is data at /apps/market: the walk showed /apps at the root and /apps/market in /apps
        (bytes32[] memory shown,) = user.places(Place.ROOT, 16);
        assertEq(shown.length, 1, "the walk marked /apps");
        (shown,) = user.places(EfsTopics.wordPageId(_topicTypes().word, "apps"), 16);
        assertEq(shown.length, 1);
        assertEq(shown[0], market);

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
