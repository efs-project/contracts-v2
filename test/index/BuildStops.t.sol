// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {BuildWalkBase} from "./BuildWalk.t.sol";
import {IGeneration1} from "../harness/IndexDeploy.sol";
import {IndexDeployer} from "../../src/control/IndexDeployer.sol";
import {Layout} from "../../src/core/layout/Layout.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {Action, FamilyId, Purpose, ScopeKey, TypeId} from "../../src/interfaces/Actions.sol";
import {Coverage} from "../../src/interfaces/Results.sol";
import {Readiness} from "../../src/interfaces/Index.sol";

/// @notice What a generation says about itself while its build is stopped inside a publication (docs INDEX-BUILD
///         §3.3, §5.1). Its fresh stores then hold part of that publication beside every earlier one, so they certify
///         no range at all: `PARTIAL (1, 0)`. A carried store was never touched by the build and still answers for
///         everything it holds. The frontier stays on the last whole publication, and the generation is not ready.
contract BuildStopsTest is BuildWalkBase {
    /// The stop inside a publication, from storage: the last admission folded whole and the next ancestor of the
    /// leaf after it (0: the leaf has not started).
    function _stop(IGeneration1 ix) internal view returns (uint64 part, bytes32 walkAt) {
        (,,,, part) =
            Layout.unpackGenStorageWord0(vm.load(address(ix), bytes32(Layout.INDEX_GEN_ROOT)));
        walkAt = vm.load(address(ix), bytes32(Layout.INDEX_GEN_WALKAT_SLOT));
    }

    function _assertCovers(
        IGeneration1 ix,
        string memory family,
        Coverage want,
        uint64 through,
        string memory what
    ) internal view {
        _assertCoverage(ix, Keys.familyId(family), want, through, string.concat(what, ", ", family));
    }

    /// Every family of both stores, by whether its store is carried or fresh.
    function _assertStopped(
        IGeneration1 ix,
        bool postingFresh,
        bool bitmapFresh,
        uint64 frontier,
        string memory what
    ) internal view {
        string[4] memory posting = ["by-type", "by-record", "place-below", "position-authors"];
        for (uint256 i; i < 4; ++i) {
            _assertCovers(ix, posting[i], Coverage.PARTIAL, postingFresh ? 0 : frontier, what);
        }
        string[2] memory bitmap = ["scope", "live-scope"];
        for (uint256 i; i < 2; ++i) {
            _assertCovers(ix, bitmap[i], Coverage.PARTIAL, bitmapFresh ? 0 : frontier, what);
        }
        (,, bool gapped) = ix.progress();
        assertTrue(gapped, string.concat(what, ": gapped"));
        Readiness memory r = ix.replayReadiness();
        assertFalse(r.ready, string.concat(what, ": ready"));
    }

    /// Walks `ix` one unit at a time; after every call that stopped inside a publication, checks what it claims.
    /// Returns how many stops were before any leaf, between leaves and inside a topic walk.
    function _walkAndCheck(IGeneration1 ix, bool postingFresh, bool bitmapFresh)
        internal
        returns (uint256 between, uint256 walking)
    {
        (uint64 admissions, uint64 publications) = _counts();
        while (true) {
            (uint64 before, uint64 publication,) = ix.progress();
            uint64 through = ix.buildUnits(1);
            (uint64 processed, uint64 p2, bool gapped) = ix.progress();
            assertEq(through, processed);
            if (gapped) {
                // both frontiers stand where they were: on a whole publication
                assertEq(abi.encode(processed, p2), abi.encode(before, publication));
                (uint64 part, bytes32 walkAt) = _stop(ix);
                assertGe(part, processed);
                assertLt(part, processed + _leaves(publication + 1));
                if (walkAt != 0) ++walking;
                else ++between;
                _assertStopped(ix, postingFresh, bitmapFresh, processed, "stopped");
            } else {
                assertEq(p2, publication + 1, "one whole publication");
                (uint64 part, bytes32 walkAt) = _stop(ix);
                assertEq(abi.encode(part, walkAt), abi.encode(uint64(0), bytes32(0)), "no stop");
                Coverage want = processed == admissions ? Coverage.COMPLETE : Coverage.PARTIAL;
                _assertCovers(ix, "by-type", want, processed, "whole");
                _assertCovers(ix, "scope", want, processed, "whole");
            }
            if (p2 == publications) break;
        }
        assertTrue(ix.replayReadiness().ready, "ready when caught up");
    }

    /// The very first leaf that does not finish, with no leaf of its publication folded: a build stopped inside the
    /// topic walk of the first leaf of a publication has filed that leaf's ancestor lists and nothing else.
    function test_a_stop_inside_the_first_leaf_certifies_nothing_fresh() public {
        bytes32 deep = _path("first", 6)[5];
        Action[] memory a = _tags(deep, "first-leaf", 2, false);
        _execAs(address(this), a, new bytes[](2));
        (uint64 admissions, uint64 publications) = _counts();
        for (uint8 cfg; cfg < 3; ++cfg) {
            (, IGeneration1 ix) = _cfg(cfg);
            bool postingFresh = cfg != HEAL_BITMAP;
            // every publication but the last, whole
            while (true) {
                (, uint64 l,) = ix.progress();
                if (l == publications - 1) break;
                ix.buildUnits(1);
            }
            assertEq(ix.buildUnits(1), admissions - 2, "the frontier stays");
            (uint64 part, bytes32 walkAt) = _stop(ix);
            if (postingFresh) {
                assertEq(part, admissions - 2, "no leaf of the publication is folded");
                assertTrue(walkAt != 0, "the walk is under way");
            } else {
                assertEq(part, admissions - 1, "a carried posting store needs no walk");
                assertEq(walkAt, 0);
            }
            _assertStopped(
                ix, postingFresh, cfg != HEAL_POSTING, admissions - 2, "first leaf unfinished"
            );
        }
    }

    function test_every_stop_both_fresh() public {
        _everyStop(BOTH_FRESH);
    }

    function test_every_stop_bitmap_fresh() public {
        _everyStop(HEAL_BITMAP);
    }

    function test_every_stop_posting_fresh() public {
        _everyStop(HEAL_POSTING);
    }

    /// Every stop a build can make over the mixed history and one publication of several deep tags, with a publication
    /// admitted while the build is stopped inside another and the catch-up after it.
    function _everyStop(uint8 cfg) internal {
        _mixedHistory();
        Action[] memory a = _tags(topicIds[5], "several", 3, false);
        _execAs(address(this), a, new bytes[](3));
        (, IGeneration1 ix) = _cfg(cfg);
        bool postingFresh = cfg != HEAL_BITMAP;
        bool bitmapFresh = cfg != HEAL_POSTING;
        (uint256 between, uint256 walking) = _walkAndCheck(ix, postingFresh, bitmapFresh);
        assertGt(between, 10, "stops between leaves");
        if (postingFresh) assertGt(walking, 10, "stops inside walks");
        else assertEq(walking, 0, "nothing to walk into a carried posting store");
        // a later publication: the build is behind again, then stopped inside it, then caught up
        _execAs(address(this), _tags(topicIds[4], "later", 2, false), new bytes[](2));
        (uint64 processed,,) = ix.progress();
        _assertCovers(ix, "by-type", Coverage.PARTIAL, processed, "behind by a publication");
        ix.buildUnits(1);
        _assertStopped(ix, postingFresh, bitmapFresh, processed, "inside the catch-up");
        // admitted while the build is stopped: nothing it claims changes
        _execAs(address(this), _tags(topicIds[4], "while stopped", 1, false), new bytes[](1));
        _assertStopped(ix, postingFresh, bitmapFresh, processed, "admitted while stopped");
        _walkAndCheck(ix, postingFresh, bitmapFresh);
    }

    /// The list reads of a stopped generation carry the same answer as `coverage`: entries may be there, and nothing is
    /// certified.
    function test_reads_of_a_stopped_generation() public {
        _mixedHistory();
        _execAs(address(this), _tags(topicIds[5], "reads", 2, false), new bytes[](2));
        (uint64 admissions, uint64 publications) = _counts();
        (, IGeneration1 ix) = _cfg(BOTH_FRESH);
        while (true) {
            (, uint64 l,) = ix.progress();
            if (l == publications - 1) break;
            ix.buildUnits(1);
        }
        ix.buildUnits(3);
        bytes32 below = Keys.scopeBelow(p, Purpose.TAG, topicIds[0]);
        (Coverage c, uint64 count,,,) =
            ix.postingHeadOf(FamilyId.wrap(Keys.familyId("scope-below")), TypeId.wrap(0), 0, below);
        assertEq(uint8(c), uint8(Coverage.PARTIAL));
        count;
        (, uint64 from, uint64 through,) =
            ix.coverage(FamilyId.wrap(Keys.familyId("scope-below")), ScopeKey.wrap(0));
        assertEq(abi.encode(from, through), abi.encode(uint64(1), uint64(0)));
        assertEq(ix.buildUnits(type(uint32).max), admissions);
    }
}
