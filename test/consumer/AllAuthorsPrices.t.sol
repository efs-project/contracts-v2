// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {console2} from "forge-std/Test.sol";
import {PricesBase} from "./PricesBase.sol";
import {IndexDeploy} from "../harness/IndexDeploy.sol";
import {KernelDeploy} from "../harness/KernelDeploy.sol";
import {WiderLists, WiderListsIndex} from "../harness/WiderLists.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {Action, Coordinate, Purpose} from "../../src/interfaces/Actions.sol";
import {Coverage, Status} from "../../src/interfaces/Results.sol";
import {ITopicEveryoneReader, PlaceRow, TopicPageInfo} from "../../src/interfaces/Readers.sol";

/// @notice G1 of the on-chain use-case matrix: what the two all-authors lists (`position-authors`: everyone who made a
///         statement at one position; `place`: every position at a place) would cost if generation 1 kept them for
///         more purposes than TAG, FOLDER and the folder mark. One suite per index: today's generation 1, and the
///         test-only `WiderListsIndex` (test/harness/WiderLists.sol) adding (a) PROPERTY, (b) SAME and BROADER, (c)
///         every purpose. Every suite makes the same statements, so the difference between two suites is the lists.
///
///         Workload, per statement kind (a PROPERTY setting; a SAME statement; an app's own purpose word): 22 authors,
///         each of whom published once before; at the place `full` twenty authors made one first statement each (20
///         positions); at the place `crowd` the same twenty all stated at one position; the place `empty` has none.
///         Then, each measured from a cold Realm (`PricesBase._gas`):
///           B. author 20's first statement at a fresh position at `empty` (the first entry of each list);
///           A. author 20's first statement at a fresh position at `full` (a place of 20 positions);
///           C. author 20's later statement at that position (a new value; for SAME, whose target is fixed by law, a
///              new number);
///           D. author 21's first statement at that same position (an existing position).
///         Reads, cold: a page of 20 of `place` at `full` and of `position-authors` at `crowd`'s position (raw slice,
///         then the one `LedgerViews` call that turns the page into statements), and one page of 20 of
///         `TopicEveryoneReader.everyone` at `full` for the purpose.
abstract contract AllAuthorsPricesBase is PricesBase {
    bytes32 internal constant APP = keccak256("example/purpose/review/1");
    uint256 internal constant N = 20;
    address[] internal people;
    bytes32 internal full;
    bytes32 internal empty;
    bytes32 internal crowd;
    bytes32[] internal roleTopics;
    bytes32[] internal xs;

    function _mode() internal pure virtual returns (uint8);

    function _variant() internal pure virtual returns (string memory);

    function _gen1(address ledger) internal virtual override returns (IndexDeploy.Gen1 memory) {
        return WiderLists.deploy(
            ledger,
            KernelDeploy.HOT_ABI_ID,
            _units(),
            _specs(),
            typeIds[T_TOPIC],
            typeIds[T_TOPIC_WORD],
            _mode()
        );
    }

    function setUp() public override {
        super.setUp();
        full = _word("prices-full");
        empty = _word("prices-empty");
        crowd = _word("prices-crowd");
        for (uint256 i; i < N + 4; ++i) {
            roleTopics.push(_word(string.concat("prices-other-", vm.toString(i))));
        }
        xs = _things(2 * N + 8);
        people = _authorsN("prices", N + 2);
        // every author has published once before, so no measured write pays for an author's first publication
        for (uint256 i; i < N + 2; ++i) {
            (Action[] memory a, bytes[] memory b,) = EfsTopics.registerWord(
                _topicTypes(), bytes(string.concat("hello-prices-", vm.toString(i)))
            );
            _execAs(people[i], a, b);
        }
    }

    function _word(string memory w) internal returns (bytes32 id) {
        (Action[] memory a, bytes[] memory b, bytes32 page) =
            EfsTopics.registerWord(_topicTypes(), bytes(w));
        _execAs(address(this), a, b);
        return page;
    }

    function _kindName(bytes32 k) internal pure returns (string memory) {
        if (k == Purpose.PROPERTY) return "PROPERTY";
        if (k == Purpose.SAME) return "SAME";
        return "APP";
    }

    /// Role i of kind `k`: a property key, another topic (SAME's role is a topic), or a thing (the app's word).
    function _role(bytes32 k, uint256 i) internal view returns (bytes32) {
        if (k == Purpose.PROPERTY) {
            return EfsTopics.propertyKey(bytes(string.concat("key-", vm.toString(i))));
        }
        if (k == Purpose.SAME) return roleTopics[i];
        return xs[i];
    }

    /// The statement of kind `k` at (`subject`, role i): `alt` gives the later statement's new value (SAME: number 1).
    function _stmt(bytes32 k, bytes32 subject, uint256 i, uint64 expected, bool alt)
        internal
        view
        returns (Action memory a)
    {
        bytes32 role = _role(k, i);
        if (k == Purpose.SAME) {
            a = EfsFiles.bind(k, subject, role, role, expected);
            if (alt) a.saltOrStrength = bytes32(uint256(1));
            return a;
        }
        bytes32 target = alt ? xs[i + N + 4] : xs[i];
        return EfsFiles.bind(k, subject, role, target, expected);
    }

    function _revOf(address who, bytes32 k, bytes32 subject, uint256 i)
        internal
        view
        returns (uint64 revision)
    {
        (, revision,,,,,,) = r.hot.head(_binding(who, k, subject, _role(k, i)));
    }

    function _prefill(bytes32 k) internal {
        for (uint256 i; i < N; ++i) {
            Action[] memory a = new Action[](2);
            a[0] = _stmt(k, full, i, 0, false);
            a[1] = _stmt(k, crowd, N + 2, 0, false);
            _execAs(people[i], a, new bytes[](2));
        }
    }

    function _log(bytes32 k, string memory what, uint256 g) internal pure {
        console2.log(string.concat(_variant(), " ", _kindName(k), " ", what), g);
    }

    /// Whether this suite's index files purpose `k` in the two lists.
    function _added(bytes32 k) internal view virtual returns (bool) {
        return WiderListsIndex(address(r.g.index)).added(k);
    }

    function _run(bytes32 k) internal {
        bool added = _added(k);
        _prefill(k);
        address m = people[N];
        address second = people[N + 1];
        _log(
            k,
            "B first statement, fresh position, empty place",
            _gas1(m, _stmt(k, empty, N + 1, 0, false))
        );
        _log(
            k,
            "A first statement, fresh position, place of 20",
            _gas1(m, _stmt(k, full, N, 0, false))
        );
        _log(
            k,
            "C later statement, same author and position (new value)",
            _gas1(m, _stmt(k, full, N, _revOf(m, k, full, N), true))
        );
        _log(
            k,
            "D second author's first statement, existing position",
            _gas1(second, _stmt(k, full, N, 0, false))
        );

        // the lists: place at `full` (20 positions + A's filing + D's later yes), position-authors at A's position
        (Coverage c, uint64 count, uint64 live) = _headOf(F_PLACE, k, full);
        assertEq(uint8(c), uint8(Coverage.COMPLETE), "place coverage");
        assertEq(count, added ? N + 2 : 0, "place filings");
        assertEq(live, added ? N + 1 : 0, "place distinct positions");
        (, count, live) = _headOf(F_POSITION_AUTHORS, 0, Keys.position(k, full, _role(k, N)));
        assertEq(count, added ? 2 : 0, "position-authors count");
        assertEq(live, added ? 2 : 0, "position-authors yes-count");
        (, count,) = _headOf(F_PLACE, k, empty);
        assertEq(count, added ? 1 : 0, "the empty place's first filing");

        _pages(k, added);
    }

    function _pages(bytes32 k, bool added) internal {
        _coolAll();
        uint256 g = gasleft();
        (Coverage c, uint64[] memory e) = _slice(F_PLACE, k, full, uint16(N));
        g -= gasleft();
        assertEq(uint8(c), uint8(Coverage.COMPLETE));
        assertEq(e.length, added ? N : 0);
        _log(k, "read place page of 20, raw slice", g);
        if (added) {
            _coolAll();
            g = gasleft();
            views.bindingCells(address(r.ledger), e);
            g -= gasleft();
            _log(k, "read place page of 20, bindingCells of the page", g);
        }

        bytes32 pos = Keys.position(k, crowd, _role(k, N + 2));
        _coolAll();
        g = gasleft();
        (c, e) = _slice(F_POSITION_AUTHORS, 0, pos, uint16(N));
        g -= gasleft();
        assertEq(uint8(c), uint8(Coverage.COMPLETE));
        assertEq(e.length, added ? N : 0);
        _log(k, "read position-authors page of 20, raw slice", g);
        if (added) {
            _coolAll();
            g = gasleft();
            views.authorHeads(address(r.ledger), pos, e);
            g -= gasleft();
            _log(k, "read position-authors page of 20, authorHeads of the page", g);
        }

        _coolAll();
        g = gasleft();
        (TopicPageInfo memory info, PlaceRow[] memory rows) = pager.everyone(
            ITopicEveryoneReader.PlaceQuery(k, full, false, false, 0),
            _lens1(alice),
            _unbound(),
            "",
            uint32(N),
            0,
            0
        );
        g -= gasleft();
        console2.log(
            string.concat(
                _variant(), " ", _kindName(k), " everyone(page 20) status, rows, coverage"
            ),
            uint256(uint8(info.q.status)),
            rows.length,
            uint256(uint8(info.listingCoverage))
        );
        _log(k, "read everyone page of 20 at the place", g);
        // the reader takes TAG, FOLDER and CHILD_MARK only (TopicEveryoneReader `_page`): any other purpose is
        // refused, whether or not the index keeps its list, so a wider list needs a reader change to be read here
        assertEq(uint8(info.q.status), uint8(Status.INVALID), "everyone refuses the purpose");
        assertEq(rows.length, 0, "no rows");
    }

    function test_property() public {
        _run(Purpose.PROPERTY);
    }

    function test_same() public {
        _run(Purpose.SAME);
    }

    function test_app() public {
        _run(APP);
    }
}

contract AllAuthorsPricesTodayTest is AllAuthorsPricesBase {
    function _mode() internal pure override returns (uint8) {
        return WiderLists.TODAY;
    }

    function _variant() internal pure override returns (string memory) {
        return "today";
    }
}

/// Today's generation 1 itself (`RealmIndex`, no harness), for the same workload. The harness in mode TODAY adds only
/// the `_foldMore` call that returns at once; the two suites side by side show what that costs.
contract AllAuthorsPricesGen1Test is AllAuthorsPricesBase {
    function _mode() internal pure override returns (uint8) {
        return WiderLists.TODAY;
    }

    function _variant() internal pure override returns (string memory) {
        return "gen1";
    }

    function _gen1(address ledger) internal override returns (IndexDeploy.Gen1 memory) {
        return IndexDeploy.deploy(
            ledger,
            KernelDeploy.HOT_ABI_ID,
            _units(),
            _specs(),
            typeIds[T_TOPIC],
            typeIds[T_TOPIC_WORD]
        );
    }

    function _added(bytes32) internal pure override returns (bool) {
        return false;
    }
}

contract AllAuthorsPricesPropertyTest is AllAuthorsPricesBase {
    function _mode() internal pure override returns (uint8) {
        return WiderLists.PROPERTY_ONLY;
    }

    function _variant() internal pure override returns (string memory) {
        return "wide-property";
    }
}

contract AllAuthorsPricesSameBroaderTest is AllAuthorsPricesBase {
    function _mode() internal pure override returns (uint8) {
        return WiderLists.SAME_BROADER;
    }

    function _variant() internal pure override returns (string memory) {
        return "wide-same-broader";
    }
}

contract AllAuthorsPricesEveryTest is AllAuthorsPricesBase {
    function _mode() internal pure override returns (uint8) {
        return WiderLists.EVERY;
    }

    function _variant() internal pure override returns (string memory) {
        return "wide-every";
    }
}
