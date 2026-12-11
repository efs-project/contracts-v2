// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {console2} from "forge-std/Test.sol";
import {PricesBase} from "./PricesBase.sol";
import {LensReader} from "../../src/readers/LensReader.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {Action, Coordinate, FamilyId, TypeId} from "../../src/interfaces/Actions.sol";
import {Coverage, Qualified, Status} from "../../src/interfaces/Results.sol";
import {Cursor, Page, Selection} from "../../src/interfaces/Readers.sol";
import {AdmissionRow, Evidence} from "../../src/interfaces/Views.sol";

/// @notice G2 of the on-chain use-case matrix: Lists ("X is on list L") with no list of their own, from families
///         generation 1 keeps today. A membership is the curator's statement under an app's purpose word,
///         `BIND(LIST, L, role = X -> X)`, where L is a subject the curator created. Three reads:
///           (1) is X on L: one head read under the curator (`ILedgerHot.head`, or `LensReader.resolve`);
///           (2) L's members, paged: `LensReader.list(curator, LIST, L)` over the curator's own scope list;
///           (3) which lists hold X, by anyone: the `backlink` list keyed (LIST, X), each entry turned into the
///               statement by the ledger readers (no reader contract packages this read).
///         Workload: Alice (the curator) created 20 lists; L0 holds 25 members, L1..L19 hold X; Bob's one list holds X
///         too (21 lists hold X). Every figure is from a cold Realm (`PricesBase`).
contract ListsFromKeptListsTest is PricesBase {
    bytes32 internal constant LIST = keccak256("example/purpose/list-member/1");
    uint8 internal constant MASK_BEATS_FALLTHROUGH = 1;
    LensReader internal lens;
    bytes32[] internal lists; // Alice's 20 lists
    bytes32 internal bobList;
    bytes32[] internal xs;
    bytes32 internal x;

    function setUp() public override {
        super.setUp();
        lens = new LensReader(address(r.ledger), address(views), address(reads));
        xs = _things(30);
        x = xs[0];
        // Alice's 20 lists (CREATE), Bob's one
        Action[] memory a = new Action[](20);
        for (uint256 i; i < 20; ++i) {
            bytes32 salt = keccak256(abi.encode("list", i));
            a[i] = EfsFiles.create(salt);
            lists.push(Keys.subject(_pid(alice), salt));
        }
        _execAs(alice, a, new bytes[](20));
        _execAs(bob, _one(EfsFiles.create(keccak256("bob-list"))), new bytes[](1));
        bobList = Keys.subject(_pid(bob), keccak256("bob-list"));
        // L0: 25 members, X first
        a = new Action[](25);
        for (uint256 i; i < 25; ++i) {
            a[i] = _member(lists[0], xs[i], 0);
        }
        _execAs(alice, a, new bytes[](25));
        // X on L1..L19
        a = new Action[](19);
        for (uint256 i = 1; i < 20; ++i) {
            a[i - 1] = _member(lists[i], x, 0);
        }
        _execAs(alice, a, new bytes[](19));
        _execAs(bob, _one(_member(bobList, x, 0)), new bytes[](1));
    }

    function _member(bytes32 list, bytes32 who, uint64 expected)
        internal
        pure
        returns (Action memory)
    {
        return EfsFiles.bind(LIST, list, who, who, expected);
    }

    function _rev(address who, bytes32 list, bytes32 member) internal view returns (uint64 rev) {
        (, rev,,,,,,) = r.hot.head(_binding(who, LIST, list, member));
    }

    // ---- (1) is X on L ----------------------------------------------------------------------------------------------

    /// The two ways to ask: the curator's raw head (a hot getter, no status: `state` is the answer, and a state
    /// above 3 is one this test does not know, so it reverts), and the Lens reader's verdict, whose `q.status` is
    /// the answer only when it is PRESENT, ABSENT_PROVEN or MASKED: any other status (a refusal) reverts here, so
    /// a caller never reads a refusal as "not a member".
    function _isOn(bytes32 list, bytes32 member, string memory label)
        internal
        returns (uint8 state, Status status)
    {
        _coolAll();
        uint256 g = gasleft();
        (state,,,,,,,) = r.hot.head(_binding(alice, LIST, list, member));
        g -= gasleft();
        console2.log(string.concat(label, ": ILedgerHot.head gas"), g);
        require(state <= 3, "unknown head state");
        _coolAll();
        g = gasleft();
        (Qualified memory q, Selection memory s) =
            lens.resolve(_lens1(alice), Coordinate(LIST, list, member), _unbound());
        g -= gasleft();
        console2.log(string.concat(label, ": LensReader.resolve gas"), g);
        status = q.status;
        require(
            status == Status.PRESENT || status == Status.ABSENT_PROVEN || status == Status.MASKED,
            "resolve refused"
        );
        require(s.status == status, "the selection agrees with the verdict");
    }

    // ---- (2) L's members ------------------------------------------------------------------------------------------

    /// One page of L's members. The page is used only when the reader served it (PRESENT) and the index vouches
    /// for the curator's list (`scopesComplete`): anything else reverts here, so a refused or partly covered page
    /// is never read as "these are the members".
    function _members(bytes32 list, uint32 budget, Cursor memory c)
        internal
        returns (Page memory p, uint256 g)
    {
        _coolAll();
        g = gasleft();
        p = lens.list(_lens1(alice), LIST, list, c, budget, MASK_BEATS_FALLTHROUGH, _unbound());
        g -= gasleft();
        require(p.q.status == Status.PRESENT, "members page refused");
        require(p.scopesComplete, "the index does not vouch for the curator's list");
    }

    // ---- (3) which lists hold X --------------------------------------------------------------------------------------

    /// One page of `backlink(LIST, member)` turned into statements: per entry one `LedgerReads.admission` (the
    /// binding ordinal and the publication) and one `LedgerReads.evidence` (the publication's principal); per page
    /// one `LedgerViews.bindingCells` (each binding's position and list) and one `LedgerViews.headStates` (whether
    /// each author's head there is BOUND now). Returns the lists named, their heads' states, and the gas.
    /// Every read is checked before its answer is used, and anything else reverts here: the slice's coverage
    /// COMPLETE, each admission and evidence row PRESENT, each binding cell PRESENT, one head state per key.
    function _holders(bytes32 member, uint64 from, uint16 n)
        internal
        returns (bytes32[] memory held, uint8[] memory states, uint256 g)
    {
        _coolAll();
        g = gasleft();
        (Coverage c, uint64[] memory e,) = r.g.index
            .postingSliceOf(FamilyId.wrap(F_BACKLINK), TypeId.wrap(LIST), 0, member, from, n);
        require(c == Coverage.COMPLETE, "backlink coverage");
        uint64[] memory ordinals = new uint64[](e.length);
        bytes32[] memory principals = new bytes32[](e.length);
        for (uint256 i; i < e.length; ++i) {
            (Status st, AdmissionRow memory row) = reads.admission(address(r.ledger), e[i]);
            require(st == Status.PRESENT, "admission row");
            ordinals[i] = row.bindingOrdinal;
            Evidence memory ev;
            (st, ev) = reads.evidence(address(r.ledger), row.publication);
            require(st == Status.PRESENT, "evidence row");
            principals[i] = ev.principalId;
        }
        (Status[] memory cs, bytes32[] memory positions, Coordinate[] memory cells,) =
            views.bindingCells(address(r.ledger), ordinals);
        require(cs.length == e.length, "one binding cell per entry");
        bytes32[] memory keys = new bytes32[](e.length);
        held = new bytes32[](e.length);
        for (uint256 i; i < e.length; ++i) {
            require(cs[i] == Status.PRESENT, "binding cell");
            keys[i] = Keys.binding(principals[i], positions[i]);
            held[i] = cells[i].subject;
        }
        (states,) = views.headStates(address(r.ledger), keys);
        require(states.length == keys.length, "one head state per key");
        g -= gasleft();
    }

    function test_lists_from_kept_lists() public {
        // writes
        uint256 g = _gas1(alice, _member(lists[0], xs[25], 0));
        console2.log("write: add a member (curator's first statement at the position)", g);

        // (1)
        (uint8 state, Status st) = _isOn(lists[1], x, "is X on L1");
        assertEq(state, 1, "BOUND");
        assertEq(uint8(st), uint8(Status.PRESENT));

        // (2) 26 members of L0, paged by 20
        Cursor memory c;
        (Page memory p, uint256 pg) = _members(lists[0], 20, c);
        assertEq(uint8(p.q.status), uint8(Status.PRESENT));
        console2.log("members page 1 (budget 20): rows, scanned, gas", p.rows.length, p.scanned, pg);
        uint256 total = p.rows.length;
        assertEq(p.rows[0].role, x, "X is L0's first member");
        (p, pg) = _members(lists[0], 20, p.next);
        console2.log("members page 2 (budget 20): rows, scanned, gas", p.rows.length, p.scanned, pg);
        total += p.rows.length;
        assertEq(total, 26, "every member, once");
        assertTrue(p.completeFromOrigin == false, "a continued page is never complete-from-origin");

        // (3) 21 lists hold X (20 of Alice's: L0..L19, and Bob's)
        (Coverage cov, uint64 count, uint64 live) = _headOf(F_BACKLINK, LIST, x);
        assertEq(uint8(cov), uint8(Coverage.COMPLETE));
        assertEq(count, 21, "backlink entries");
        assertEq(live, 21, "live count: lists that hold X now");
        _coolAll();
        g = gasleft();
        (cov, count, live) = _headOf(F_BACKLINK, LIST, x);
        g -= gasleft();
        assertEq(uint8(cov), uint8(Coverage.COMPLETE));
        console2.log("which lists hold X: the live count alone (postingHeadOf) gas", g);
        (bytes32[] memory held, uint8[] memory states, uint256 hg) = _holders(x, 0, 20);
        console2.log("which lists hold X: page of 20 entries turned into statements, gas", hg);
        assertEq(held.length, 20);
        assertEq(held[0], lists[0]);
        assertEq(held[1], lists[1]);
        for (uint256 i; i < 20; ++i) {
            assertEq(states[i], 1);
        }
        _coolAll();
        g = gasleft();
        (cov,) = _slice(F_BACKLINK, LIST, x, 20);
        g -= gasleft();
        assertEq(uint8(cov), uint8(Coverage.COMPLETE));
        console2.log("which lists hold X: raw backlink slice of 20, gas", g);

        // removal: Alice takes X off L1
        g = _gas1(alice, EfsFiles.release(LIST, lists[1], x, _rev(alice, lists[1], x)));
        console2.log("write: remove a member (RELEASE)", g);
        (state, st) = _isOn(lists[1], x, "is X on L1 after release");
        assertEq(state, 3, "RELEASED");
        assertEq(
            uint8(st),
            uint8(Status.ABSENT_PROVEN),
            "not a member: the curator took it back, and nobody else is asked"
        );
        (p,) = _members(lists[1], 20, c); // PRESENT and vouched for, or the helper reverts
        assertEq(p.scanStatus, 1, "EXHAUSTED: the whole list was read");
        assertEq(uint8(p.listingCoverage), uint8(Coverage.COMPLETE), "from the origin to the end");
        assertEq(p.rows.length, 0, "L1 lists no member");
        (cov, count, live) = _headOf(F_BACKLINK, LIST, x);
        assertEq(uint8(cov), uint8(Coverage.COMPLETE));
        assertEq(count, 21, "the backlink entry stays");
        assertEq(live, 20, "the live count drops");
        (held, states,) = _holders(x, 0, 20);
        assertEq(held[1], lists[1], "the dead entry is still served");
        assertEq(states[1], 3, "its head says RELEASED");

        // re-adding: a new BIND appends a second entry for the same list; both entries now read the same BOUND head
        _gas1(alice, _member(lists[1], x, _rev(alice, lists[1], x)));
        (cov, count, live) = _headOf(F_BACKLINK, LIST, x);
        assertEq(uint8(cov), uint8(Coverage.COMPLETE));
        assertEq(count, 22, "a second entry for L1");
        assertEq(live, 21);
        (held, states,) = _holders(x, 20, 20);
        assertEq(held.length, 2);
        assertEq(held[1], lists[1], "the newest entry names L1 again");
        (held, states,) = _holders(x, 0, 20);
        assertEq(
            states[1],
            1,
            "the old entry now reads the restored head: a reader removes repeats by position"
        );
    }
}
