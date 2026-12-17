// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {console2} from "forge-std/Test.sol";
import {TopicReadersBase} from "../readers/TopicReadersBase.sol";
import {PayoutBoard, PropertyKeeper} from "../../examples/OnchainProperties.sol";
import {LensReader} from "../../src/readers/LensReader.sol";
import {Action, FamilyId, Purpose, TypeId} from "../../src/interfaces/Actions.sol";
import {IIndexReads} from "../../src/interfaces/IIndexReads.sol";
import {ILedgerHot} from "../../src/interfaces/ILedgerHot.sol";
import {ILedgerReads} from "../../src/interfaces/ILedgerReads.sol";
import {
    AuthorRow,
    Cursor,
    Entry,
    IFilesPageReader,
    ITopicEveryoneReader,
    Selection,
    TopicPageInfo
} from "../../src/interfaces/Readers.sol";
import {Coverage, Qualified, Status} from "../../src/interfaces/Results.sol";
import {AdmissionRow, Evidence} from "../../src/interfaces/Views.sol";
import {EfsNative} from "../../src/lib/EfsNative.sol";
import {
    EfsProperties,
    E_EFS_NOT_AN_ADDRESS,
    E_EFS_NOT_A_SUBJECT,
    E_EFS_NOT_TEXT,
    E_EFS_NO_PROPERTY,
    E_EFS_PROPERTY_HIDDEN
} from "../../src/lib/EfsProperties.sol";
import {EfsRead, E_EFS_READ, E_EFS_TOO_LONG} from "../../src/lib/EfsRead.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {Keys} from "../../src/lib/Keys.sol";

/// The library's reads behind external calls, so a revert can be expected and a read's gas measured as one call.
contract PropertyProbe {
    function value(EfsRead.Realm memory r, bytes32 s, bytes32 k, bytes32[] memory l)
        external
        view
        returns (bool, bytes32, bytes32, uint8)
    {
        return EfsProperties.value(r, s, k, l);
    }

    function addressOf(EfsRead.Realm memory r, bytes32 s, bytes32 k, bytes32[] memory l)
        external
        view
        returns (address)
    {
        return EfsProperties.addressOf(r, s, k, l);
    }

    function subjectOf(EfsRead.Realm memory r, bytes32 s, bytes32 k, bytes32[] memory l)
        external
        view
        returns (bytes32)
    {
        return EfsProperties.subjectOf(r, s, k, l);
    }

    function text(
        EfsRead.Realm memory r,
        bytes32 textType,
        bytes32 s,
        bytes32 k,
        bytes32[] memory l,
        uint32 maxBytes
    ) external view returns (bytes memory) {
        return EfsProperties.text(r, textType, s, k, l, maxBytes);
    }

    function label(
        EfsRead.Realm memory r,
        bytes32 textType,
        bytes32 s,
        bytes memory language,
        bytes32[] memory l,
        uint32 maxBytes
    ) external view returns (bytes memory) {
        return EfsProperties.label(r, textType, s, language, l, maxBytes);
    }

    function list(EfsRead.Realm memory r, bytes32 s, bytes32[] memory l, uint32 budget)
        external
        view
        returns (Entry[] memory rows, Cursor memory next, bool more)
    {
        Cursor memory start;
        return EfsProperties.list(r, s, l, start, budget);
    }

    function listFrom(
        EfsRead.Realm memory r,
        bytes32 s,
        bytes32[] memory l,
        Cursor memory c,
        uint32 budget
    ) external view returns (Entry[] memory rows, Cursor memory next, bool more) {
        return EfsProperties.list(r, s, l, c, budget);
    }
}

/// @notice Properties from a contract (James, 2026-12-10: properties are "guaranteed onchain bits of data everyone
///         including contracts can rely on... The display name of a node is a property."). One contract sets a
///         display name and an address-valued property on a shared place and on a file it saved; another reads both
///         under a fixed list of authors and acts on them (pays the payee, stores the name). On record here:
///         - an author outside the list setting the same keys changes nothing; a change is seen;
///         - taking a value back makes it not found (or falls through to the next author); "not this" by the first
///           author hides a later author's value;
///         - each wrong-kind read, a text longer than the caller allows, and a value that is a record of another
///           Type each have their own revert;
///         - listing a subject's properties under named authors (keys come back as hashes);
///         - what the index keeps for properties and what it does not (the report's questions a to d).
///         The gas of every write and read is logged (`forge test --match-path test/consumer/OnchainProperties.t.sol
///         -vv`), each from cold accounts, as a call from another contract would pay it.
contract OnchainPropertiesTest is TopicReadersBase {
    LensReader internal lens;
    PropertyProbe internal probe;
    PropertyKeeper internal keeper;
    PayoutBoard internal board; // trusts the keeper only
    bytes32 internal market; // the shared place /apps/market
    bytes32 internal keeperId;
    bytes32 internal textType;
    bytes32 internal payeeKey;
    bytes32 internal enKey;
    address internal payee1 = makeAddr("payee-1");
    address internal payee2 = makeAddr("payee-2");
    address internal payee3 = makeAddr("payee-3");

    function setUp() public override {
        super.setUp();
        lens = new LensReader(address(r.ledger), address(views), address(reads));
        probe = new PropertyProbe();
        bytes[] memory w = new bytes[](2);
        (w[0], w[1]) = (bytes("apps"), bytes("market"));
        (Action[] memory a, bytes[] memory b, bytes32 id) = EfsTopics.registerPath(_topicTypes(), w);
        _execAs(address(this), a, b);
        market = id;
        textType = _topicTypes().text;
        payeeKey = EfsTopics.propertyKey("payee");
        enKey = EfsTopics.labelKey("en");
        keeper = new PropertyKeeper(r.ledger, ft, _topicTypes());
        // the author list is made on this Realm, after the keeper has code
        keeperId = Keys.contractPrincipal(r.hot.realmOrigin(), address(keeper));
        board = new PayoutBoard(_realm(), textType, _by(keeperId));
        vm.deal(address(this), 100 ether);
    }

    function _realm() internal view returns (EfsRead.Realm memory) {
        return EfsRead.Realm(
            address(r.ledger),
            ILedgerReads(address(reads)),
            IFilesPageReader(address(0)),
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

    function _fresh() internal {
        _cool();
        vm.cool(address(lens));
        vm.cool(address(keeper));
        vm.cool(address(board));
        vm.cool(address(probe));
    }

    function _pos(bytes32 subject, bytes32 key) internal pure returns (bytes32) {
        return Keys.position(Purpose.PROPERTY, subject, key);
    }

    function _word(address a) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(a)));
    }

    /// `who` (an outside key account) sets an English label and a payee on `subject`.
    function _aliceSets(address who, bytes32 subject, bytes memory name, address to) internal {
        (Action[] memory a, bytes[] memory b,) = EfsTopics.label(
            _topicTypes(), subject, "en", name, _rev(who, Purpose.PROPERTY, subject, enKey)
        );
        _execAs(who, a, b);
        Action[] memory one = new Action[](1);
        one[0] = EfsProperties.setAddress(
            subject, payeeKey, to, _rev(who, Purpose.PROPERTY, subject, payeeKey)
        );
        _execAs(who, one, new bytes[](1));
    }

    // ---- a contract sets, another reads and acts ------------------------------------------------------------------

    function test_a_contract_names_a_place_and_a_file_and_another_contract_acts_on_them() public {
        vm.expectRevert(abi.encodeWithSelector(E_EFS_NO_PROPERTY.selector, _pos(market, payeeKey)));
        board.payee(market);
        vm.expectRevert(abi.encodeWithSelector(E_EFS_NO_PROPERTY.selector, _pos(market, enKey)));
        board.nameOf(market);

        // (a) a shared place
        _fresh();
        uint256 g = gasleft();
        keeper.setLabel(market, "en", "Market");
        console2.log("write: set a label on a shared place (publish text/1 + bind)", g - gasleft());
        _fresh();
        g = gasleft();
        keeper.setAddress(market, "payee", payee1);
        console2.log("write: set an address property on a shared place", g - gasleft());

        // (b) a file the keeper saved in its home (the only place it saves a file)
        vm.expectRevert(abi.encodeWithSelector(PropertyKeeper.NotMyHome.selector, market));
        keeper.save(market, "report", "q4 numbers");
        bytes32 file = keeper.save(keeper.home(), "report", "q4 numbers");
        _fresh();
        g = gasleft();
        keeper.setLabel(file, "en", "Q4 report");
        console2.log("write: set a label on a file", g - gasleft());
        _fresh();
        g = gasleft();
        keeper.setAddress(file, "payee", payee2);
        console2.log("write: set an address property on a file", g - gasleft());

        // the reader reads both, on both subjects
        _fresh();
        g = gasleft();
        address to = board.payee(market);
        console2.log("read: an address property under 1 author", g - gasleft());
        assertEq(to, payee1);
        _fresh();
        g = gasleft();
        bytes memory name = board.nameOf(market);
        console2.log("read: a label of 6 bytes under 1 author (header only)", g - gasleft());
        assertEq(string(name), "Market");
        assertEq(board.payee(file), payee2);
        assertEq(string(board.nameOf(file)), "Q4 report");
        (bool found, bytes32 author, bytes32 v, uint8 kind) =
            probe.value(_realm(), market, payeeKey, _by(keeperId));
        assertTrue(found);
        assertEq(author, keeperId);
        assertEq(v, _word(payee1));
        assertEq(kind, 3);

        // ... and acts: pays the payee each property names, stores the display name
        _fresh();
        g = gasleft();
        board.pay{value: 1 ether}(market);
        console2.log("act: pay the payee a property names (read + transfer)", g - gasleft());
        board.pay{value: 2 ether}(file);
        assertEq(payee1.balance, 1 ether);
        assertEq(payee2.balance, 2 ether);
        assertEq(board.paid(payee1), 1 ether);
        _fresh();
        g = gasleft();
        board.remember(file);
        console2.log("act: store a display name's hash (read + sstore)", g - gasleft());
        assertTrue(board.sameName(file));

        // a change is seen
        _fresh();
        g = gasleft();
        keeper.setAddress(market, "payee", payee3);
        console2.log("write: change an address property", g - gasleft());
        assertEq(board.payee(market), payee3);
        board.pay{value: 1 ether}(market);
        assertEq(payee3.balance, 1 ether);
        assertEq(payee1.balance, 1 ether, "the old payee gets nothing more");
        _fresh();
        g = gasleft();
        keeper.setLabel(file, "en", "Q4 report (final)");
        console2.log("write: change a label", g - gasleft());
        assertEq(string(board.nameOf(file)), "Q4 report (final)");
        assertFalse(board.sameName(file), "the stored name no longer matches");
        // the language tag is folded: "EN" is the key "en"
        assertEq(string(probe.label(_realm(), textType, market, "EN", _by(keeperId), 64)), "Market");
    }

    // ---- only the listed author is read --------------------------------------------------------------------------

    function test_an_author_outside_the_list_setting_the_same_keys_changes_nothing() public {
        _aliceSets(alice, market, "Spam", alice);
        vm.expectRevert(abi.encodeWithSelector(E_EFS_NO_PROPERTY.selector, _pos(market, payeeKey)));
        board.payee(market);

        keeper.setLabel(market, "en", "Market");
        keeper.setAddress(market, "payee", payee1);
        assertEq(board.payee(market), payee1);
        assertEq(string(board.nameOf(market)), "Market");

        // after, too
        _aliceSets(alice, market, "Spam 2", bob);
        assertEq(board.payee(market), payee1);
        assertEq(string(board.nameOf(market)), "Market");

        // the reader's list decides: one that ranks her first reads hers
        PayoutBoard hers = new PayoutBoard(_realm(), textType, _by(Keys.principal(alice), keeperId));
        assertEq(hers.payee(market), bob);
        assertEq(string(hers.nameOf(market)), "Spam 2");
    }

    /// A label is the value of the author the list decides for. Where that value is not a text there is no usable
    /// label: the read reverts with the reason and that author, and a later author's label is not shown in its
    /// place (a reader who wants one asks with a list of its own).
    function test_a_label_is_the_winners_value_or_nothing() public {
        keeper.setLabel(market, "en", "Market");
        // alice binds the label key to an address: a value, and no text
        Action[] memory one = new Action[](1);
        one[0] = EfsProperties.setAddress(market, enKey, alice, 0);
        _execAs(alice, one, new bytes[](1));
        bytes32 aliceId = Keys.principal(alice);

        vm.expectRevert(
            abi.encodeWithSelector(
                E_EFS_NOT_TEXT.selector,
                _pos(market, enKey),
                aliceId,
                _word(alice),
                uint8(3),
                bytes32(0)
            )
        );
        probe.label(_realm(), textType, market, "en", _by(aliceId, keeperId), 64);
        // the keeper's label is there for a list that asks the keeper
        assertEq(string(probe.label(_realm(), textType, market, "en", _by(keeperId), 64)), "Market");
        assertEq(
            string(probe.label(_realm(), textType, market, "en", _by(keeperId, aliceId), 64)),
            "Market"
        );
    }

    /// A property key is its ASCII bytes, hashed: the chain folds nothing and reads no syntax in it, so a key with
    /// colons is one key. The role below is what any other writer derives for the same bytes
    /// (`keccak256(abi.encode(keccak256("efs/property-key/1"), keccak256(key)))`), and a contract may hold it as a
    /// constant.
    function test_a_key_with_colons_is_one_key() public {
        bytes32 role = EfsTopics.propertyKey("game:equipment:shirt");
        assertEq(role, 0xd8226b66e9962a531999041e777a6383242d15faabb2af8127d9db968f3dd63d);
        assertTrue(role != EfsTopics.propertyKey("game:equipment"));
        assertTrue(role != EfsTopics.propertyKey("Game:Equipment:Shirt"), "no fold on chain");
        keeper.setAddress(market, "game:equipment:shirt", payee1);
        assertEq(probe.addressOf(_realm(), market, role, _by(keeperId)), payee1);
    }

    // ---- taking back, and "not this" ------------------------------------------------------------------------------

    function test_taking_back_and_not_this() public {
        keeper.setAddress(market, "payee", payee1);
        bytes32 position = _pos(market, payeeKey);

        // RELEASE: the keeper says nothing, so there is nothing for its only reader
        _fresh();
        uint256 g = gasleft();
        keeper.release(market, payeeKey);
        console2.log("write: take a property back (release)", g - gasleft());
        vm.expectRevert(abi.encodeWithSelector(E_EFS_NO_PROPERTY.selector, position));
        board.payee(market);
        (bool found,,,) = probe.value(_realm(), market, payeeKey, _by(keeperId));
        assertFalse(found);
        // set again: the write expects the revision the release left
        keeper.setAddress(market, "payee", payee1);
        assertEq(board.payee(market), payee1);

        // two authors: the keeper first, then alice
        _aliceSets(alice, market, "Hers", payee2);
        PayoutBoard both = new PayoutBoard(_realm(), textType, _by(keeperId, Keys.principal(alice)));
        assertEq(both.payee(market), payee1, "the first author decides");

        // the keeper takes its value back: the list falls through to alice
        keeper.release(market, payeeKey);
        assertEq(both.payee(market), payee2);

        // the keeper says "not this": alice's value is hidden from this list
        _fresh();
        g = gasleft();
        keeper.deny(market, payeeKey);
        console2.log("write: say not this about a property (unbind)", g - gasleft());
        vm.expectRevert(abi.encodeWithSelector(E_EFS_PROPERTY_HIDDEN.selector, position));
        both.payee(market);
        (found,,,) = probe.value(_realm(), market, payeeKey, _by(keeperId, Keys.principal(alice)));
        assertFalse(found);
        vm.expectRevert(abi.encodeWithSelector(E_EFS_PROPERTY_HIDDEN.selector, position));
        both.pay{value: 1}(market);
        // anyOf counts "not this" for nothing: alice's value is still hers
        Selection[] memory all = both.payees(market);
        assertEq(all.length, 1);
        assertEq(all[0].principalId, Keys.principal(alice));
        assertEq(all[0].target, _word(payee2));
        // and a listing under the same list has no payee row, but alice's label (nobody above her spoke) stays
        (Entry[] memory rows,) = both.properties(market, 16);
        assertEq(rows.length, 1);
        assertEq(rows[0].role, enKey);

        // taking the "not this" back shows alice's value again
        keeper.release(market, payeeKey);
        assertEq(both.payee(market), payee2);
    }

    // ---- each way a read cannot answer ----------------------------------------------------------------------------

    function test_each_wrong_kind_read_has_its_own_revert() public {
        EfsRead.Realm memory rm = _realm();
        bytes32[] memory l = _by(keeperId);
        bytes32 file = keeper.save(keeper.home(), "report", "q4");
        bytes32 textRecord = keeper.setLabel(market, "en", "Market");
        keeper.setAddress(market, "payee", payee1);
        keeper.set(market, "latest", file);
        keeper.set(market, "readme", market); // a record, of the topic/1 Type
        bytes32 latestKey = EfsTopics.propertyKey("latest");
        bytes32 readmeKey = EfsTopics.propertyKey("readme");

        // the right reads
        assertEq(probe.subjectOf(rm, market, latestKey, l), file);
        assertEq(probe.addressOf(rm, market, payeeKey, l), payee1);
        assertEq(string(probe.text(rm, textType, market, enKey, l, 6)), "Market", "inclusive");

        // an address read as text and as a subject
        bytes32 p = _pos(market, payeeKey);
        vm.expectRevert(
            abi.encodeWithSelector(
                E_EFS_NOT_TEXT.selector, p, keeperId, _word(payee1), uint8(3), bytes32(0)
            )
        );
        probe.text(rm, textType, market, payeeKey, l, 64);
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_NOT_A_SUBJECT.selector, p, _word(payee1), uint8(3))
        );
        probe.subjectOf(rm, market, payeeKey, l);

        // a text record read as an address and as a subject
        p = _pos(market, enKey);
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_NOT_AN_ADDRESS.selector, p, textRecord, uint8(1))
        );
        probe.addressOf(rm, market, enKey, l);
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_NOT_A_SUBJECT.selector, p, textRecord, uint8(1))
        );
        probe.subjectOf(rm, market, enKey, l);

        // a file subject read as an address and as text
        p = _pos(market, latestKey);
        vm.expectRevert(abi.encodeWithSelector(E_EFS_NOT_AN_ADDRESS.selector, p, file, uint8(2)));
        probe.addressOf(rm, market, latestKey, l);
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_NOT_TEXT.selector, p, keeperId, file, uint8(2), bytes32(0))
        );
        probe.text(rm, textType, market, latestKey, l, 64);

        // a record of another Type is not text
        p = _pos(market, readmeKey);
        vm.expectRevert(
            abi.encodeWithSelector(
                E_EFS_NOT_TEXT.selector, p, keeperId, market, uint8(1), _topicTypes().topic
            )
        );
        probe.text(rm, textType, market, readmeKey, l, 64);

        // longer than the caller allows: refused from the header, before the bytes are read
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_TOO_LONG.selector, textRecord, uint256(6), uint256(5))
        );
        probe.text(rm, textType, market, enKey, l, 5);

        // a key nobody on the list has set, and no authors at all (the reader's refusal, not "no property")
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_NO_PROPERTY.selector, _pos(market, keccak256("x")))
        );
        probe.addressOf(rm, market, keccak256("x"), l);
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_READ.selector, EfsRead.WHAT_STATEMENT, Status.INVALID)
        );
        probe.addressOf(rm, market, payeeKey, new bytes32[](0));
    }

    function test_a_long_text_is_refused_before_it_is_read() public {
        bytes memory long = new bytes(100);
        for (uint256 i; i < long.length; ++i) {
            long[i] = bytes1(uint8(0x61 + (i % 26)));
        }
        bytes32 textRecord = keeper.setLabel(market, "en", long);
        bytes32[] memory l = _by(keeperId);

        _fresh();
        uint256 g = gasleft();
        bytes memory got = probe.text(_realm(), textType, market, enKey, l, 255);
        console2.log("read: a label of 100 bytes under 1 author (header + slice)", g - gasleft());
        assertEq(got, long);

        // the example's bound is 64 bytes
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_TOO_LONG.selector, textRecord, uint256(100), uint256(64))
        );
        board.nameOf(market);
        _fresh();
        g = gasleft();
        try probe.text(_realm(), textType, market, enKey, l, 64) {
            revert("not refused");
        } catch {}
        console2.log("read: the same label refused at 64 bytes (header only)", g - gasleft());

        // the word boundary: exactly 32 bytes comes from the header's first word
        keeper.setLabel(market, "en", "abcdefghijklmnopqrstuvwxyz012345");
        assertEq(
            string(probe.text(_realm(), textType, market, enKey, l, 32)),
            "abcdefghijklmnopqrstuvwxyz012345"
        );
        keeper.setLabel(market, "en", "abcdefghijklmnopqrstuvwxyz0123456");
        assertEq(
            string(probe.text(_realm(), textType, market, enKey, l, 33)),
            "abcdefghijklmnopqrstuvwxyz0123456"
        );
    }

    // ---- every author, and a subject's properties -----------------------------------------------------------------

    function test_every_listed_author_and_a_subjects_properties() public {
        keeper.setLabel(market, "en", "Market");
        keeper.setAddress(market, "payee", payee1);
        _aliceSets(alice, market, "Hers", payee2);
        Action[] memory one = new Action[](1);
        one[0] = EfsTopics.property(market, EfsTopics.propertyKey("colour"), _word(payee3), 0);
        _execAs(alice, one, new bytes[](1));

        PayoutBoard both = new PayoutBoard(_realm(), textType, _by(keeperId, Keys.principal(alice)));
        _fresh();
        vm.cool(address(both));
        uint256 g = gasleft();
        Selection[] memory all = both.payees(market);
        console2.log("read: every listed author's value of one key (2 authors)", g - gasleft());
        assertEq(all.length, 2);
        assertEq(all[0].principalId, keeperId);
        assertEq(all[0].target, _word(payee1));
        assertEq(all[1].principalId, Keys.principal(alice));
        assertEq(all[1].target, _word(payee2));

        // a subject nobody gave a property: an empty page, not a revert
        (Entry[] memory none, bool moreOfNone) =
            board.properties(keccak256("a subject with no properties"), 16);
        assertEq(none.length, 0);
        assertFalse(moreOfNone);

        // (a) the keys a named author set at a subject, as the list decides each
        _fresh();
        g = gasleft();
        (Entry[] memory rows, bool more) = board.properties(market, 16);
        console2.log("read: list a subject's properties under 1 author (2 keys)", g - gasleft());
        assertFalse(more);
        assertEq(rows.length, 2);
        assertEq(rows[0].role, enKey, "rows in the author's first-statement order");
        assertEq(rows[0].selection.targetKind, 1);
        assertEq(rows[1].role, payeeKey);
        assertEq(rows[1].selection.target, _word(payee1));

        // two authors: a key both set appears once, under the first; alice's own key is hers
        _fresh();
        vm.cool(address(both));
        g = gasleft();
        (rows, more) = both.properties(market, 16);
        console2.log("read: list a subject's properties under 2 authors (3 keys)", g - gasleft());
        assertEq(rows.length, 3);
        assertEq(rows[0].selection.principalId, keeperId);
        assertEq(rows[1].selection.principalId, keeperId);
        assertEq(rows[2].role, EfsTopics.propertyKey("colour"));
        assertEq(rows[2].selection.principalId, Keys.principal(alice));

        // paging: one statement scanned per page, five in all (the keeper's 2, alice's 3), 3 rows
        bytes32[] memory l = _by(keeperId, Keys.principal(alice));
        Cursor memory c;
        uint256 total;
        uint256 pages;
        for (more = true; more; ++pages) {
            (rows, c, more) = probe.listFrom(_realm(), market, l, c, 1);
            total += rows.length;
        }
        assertEq(total, 3);
        assertEq(pages, 5, "one page per statement scanned");
    }

    // ---- what the index keeps for properties (report questions a to d) --------------------------------------------

    /// (b) and (c): the public lists of a place (`place`, family 6) and of a position (`position-authors`, family 20)
    /// are kept only for TAG, FOLDER and CHILD_MARK. For a property every reader of them refuses (INVALID, as data):
    /// none answers "nobody" or zero from a list the index does not keep.
    function test_finding_no_public_list_of_a_subjects_properties_or_of_a_keys_authors() public {
        keeper.setAddress(market, "payee", payee1);
        _aliceSets(alice, market, "Hers", payee2);
        bytes32 position = _pos(market, payeeKey);

        // (c) everyone who set `payee` on /apps/market: two authors did; no list of them is kept, so the read refuses
        (TopicPageInfo memory info, AuthorRow[] memory authors) =
            lookup.byName(position, _unbound(), "", 64);
        assertEq(uint8(info.q.status), uint8(Status.INVALID), "byName refuses a PROPERTY position");
        assertEq(authors.length, 0);
        (Qualified memory q,, uint64 statements, uint64 yes) =
            lookup.authorCount(position, _unbound());
        assertEq(uint8(q.status), uint8(Status.INVALID), "authorCount refuses it too");
        assertEq(statements, 0);
        assertEq(yes, 0);

        // (b) every key anyone set on /apps/market: `everyone` and `placeCount` both refuse the purpose
        (info,) = pager.everyone(
            ITopicEveryoneReader.PlaceQuery(Purpose.PROPERTY, market, false, false, 0),
            _by(keeperId),
            _unbound(),
            "",
            0,
            0,
            0
        );
        assertEq(uint8(info.q.status), uint8(Status.INVALID));
        uint64 positionsEver;
        (q,, positionsEver,) = lookup.placeCount(Purpose.PROPERTY, market, false, _unbound());
        assertEq(uint8(q.status), uint8(Status.INVALID), "placeCount refuses PROPERTY");
        assertEq(positionsEver, 0);
    }

    /// (a, by key) and (d): two lists the index does keep for every purpose, readable by a contract only through the
    /// index's raw posting reads (no reader serves them): `role-scope` (family 16, key (author, purpose, role)): the
    /// subjects a named author set one key on; `backlink` (family 5, key (purpose, target)): every statement whose
    /// value is the target. Entries are never removed: a contract re-reads each head to know what stands now.
    function test_finding_role_scope_and_backlink_are_kept_but_raw_only() public {
        bytes32 file = keeper.save(keeper.home(), "report", "q4");
        keeper.setAddress(market, "payee", payee1);
        keeper.setAddress(file, "payee", payee1);
        _aliceSets(alice, market, "Hers", payee1);
        IIndexReads idx = IIndexReads(ILedgerHot(address(r.ledger)).index());

        // role-scope: the subjects the keeper set `payee` on (binding ordinals, first statement order)
        FamilyId roleScope = FamilyId.wrap(Keys.familyId("role-scope"));
        bytes32 rsKey = Keys.roleScope(keeperId, Purpose.PROPERTY, payeeKey);
        (Coverage c, uint64[] memory entries,) =
            idx.postingSliceOf(roleScope, TypeId.wrap(0), 0, rsKey, 0, 16);
        assertEq(uint8(c), uint8(Coverage.COMPLETE));
        assertEq(entries.length, 2);
        assertEq(_subjectOfBinding(entries[0]), market);
        assertEq(_subjectOfBinding(entries[1]), file);

        // backlink: every PROPERTY statement whose value is payee1 (admission ordinals)
        FamilyId backlink = FamilyId.wrap(Keys.familyId("backlink"));
        _fresh();
        uint256 g = gasleft();
        (c, entries,) =
            idx.postingSliceOf(backlink, TypeId.wrap(Purpose.PROPERTY), 0, _word(payee1), 0, 16);
        console2.log("read: raw backlink slice, 3 entries (no reader)", g - gasleft());
        assertEq(uint8(c), uint8(Coverage.COMPLETE));
        assertEq(entries.length, 3);
        (bytes32 who, bytes32 subject, bytes32 key) = _statementOfAdmission(entries[0]);
        assertEq(who, keeperId);
        assertEq(subject, market);
        assertEq(key, payeeKey);
        (who, subject,) = _statementOfAdmission(entries[2]);
        assertEq(who, Keys.principal(alice));

        // the keeper moves its market payee: the entry stays, the live count falls
        keeper.setAddress(market, "payee", payee2);
        uint64 count;
        uint64 live;
        (c, count, live,,) =
            idx.postingHeadOf(backlink, TypeId.wrap(Purpose.PROPERTY), 0, _word(payee1));
        assertEq(
            uint8(c), uint8(Coverage.COMPLETE), "the counts are an answer only when vouched for"
        );
        assertEq(count, 3, "entries are never removed");
        assertEq(live, 2, "the live count says one no longer stands");
    }

    /// binding ordinal -> position -> (purpose, subject, role): two reads of the ledger facet. Each read must be
    /// PRESENT (else the helper reverts), so a refused read is never taken for a zero subject.
    function _subjectOfBinding(uint64 ordinal) internal view returns (bytes32 subject) {
        (Status st, bytes32 position) = reads.bindingPosition(address(r.ledger), ordinal);
        require(st == Status.PRESENT, "binding position");
        bytes32 purpose;
        (st, purpose, subject,) = reads.positionCell(address(r.ledger), position);
        require(st == Status.PRESENT, "position cell");
        assertEq(purpose, Purpose.PROPERTY);
    }

    /// admission ordinal -> admission row (binding ordinal, publication) -> author, subject, key. Each of the four
    /// reads must be PRESENT (else the helper reverts), so a refused read is never taken for a zero author or key.
    function _statementOfAdmission(uint64 admission)
        internal
        view
        returns (bytes32 who, bytes32 subject, bytes32 key)
    {
        (Status st, AdmissionRow memory row) = reads.admission(address(r.ledger), admission);
        require(st == Status.PRESENT, "admission row");
        bytes32 position;
        (st, position) = reads.bindingPosition(address(r.ledger), row.bindingOrdinal);
        require(st == Status.PRESENT, "binding position");
        bytes32 purpose;
        (st, purpose, subject, key) = reads.positionCell(address(r.ledger), position);
        require(st == Status.PRESENT, "position cell");
        assertEq(purpose, Purpose.PROPERTY);
        Evidence memory ev;
        (st, ev) = reads.evidence(address(r.ledger), row.publication);
        require(st == Status.PRESENT, "evidence row");
        who = ev.principalId;
    }
}
