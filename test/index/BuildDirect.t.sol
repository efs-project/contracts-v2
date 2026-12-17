// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {BuildWalkBase} from "./BuildWalk.t.sol";
import {IGeneration1} from "../harness/IndexDeploy.sol";
import {IndexDeployer} from "../../src/control/IndexDeployer.sol";
import {Action, Native} from "../../src/interfaces/Actions.sol";
import {IPostingStore} from "../../src/interfaces/IPostingStore.sol";
import {IBitmapStore} from "../../src/interfaces/IBitmapStore.sol";
import {ILedgerCommitments} from "../../src/interfaces/ILedgerCommitments.sol";

/// @notice Publications a direct writer can make and no planner would (issue 27): first tags under one deep topic, sized
///         to what a transaction of a given limit admits. Before 2026-12-15 a build folded a publication in one call, and
///         three of these four could not be built at the limit they were written at; a build in units goes through all of
///         them in calls that fit a 2^24 transaction. The same publications under the same budget with one store carried,
///         and one a planner makes, beside them.
contract BuildDirectTest is BuildWalkBase {
    /// The budget the cases are built with, and what a call of it may use: the most the upgrade tool sends on a chain
    /// whose transactions end at 2^24 gas (an estimate × 21 at most 2^24 × 20).
    uint32 internal constant UNITS = 128;
    uint256 internal constant MOST = 15_978_300;

    function _case(uint256 depth, uint256 tags, uint256 limit) internal {
        string memory l = string.concat(vm.toString(tags), " tags at depth ", vm.toString(depth));
        bytes32 topic = _regPath("direct", depth)[depth - 1];
        IndexDeployer[3] memory d;
        IGeneration1[3] memory ix;
        for (uint8 cfg; cfg < 3; ++cfg) {
            (d[cfg], ix[cfg]) = _cfg(cfg);
            ix[cfg].buildUnits(type(uint32).max);
        }
        Action[] memory a = _tags(topic, "direct", tags, false);
        Native memory c;
        (c.nonce,) = r.hot.nonceOf(p);
        c.expectedPrincipal = p;
        c.expectedExecutionSet = r.hot.executionSet();
        c.expectedAcceptanceProfile =
            ILedgerCommitments(r.hot.ingress()).acceptanceProfileOf(address(r.ledger), a);
        uint256 gas_ = _amsterdam() ? gasleft() : limit;
        r.ledger.execute{gas: gas_}(a, new bytes[](tags), c, "");
        emit log_named_uint(string.concat(l, ": admitted, gas"), vm.lastFrameGas().gasTotalUsed);
        (uint64 admissions,) = _counts();
        string[3] memory names = ["both stores fresh", "bitmap fresh", "posting fresh"];
        for (uint256 cfg; cfg < 3; ++cfg) {
            uint256 calls;
            uint256 most;
            uint256 sum;
            while (true) {
                uint64 through = ix[cfg].buildUnits(UNITS);
                uint256 g = vm.lastFrameGas().gasTotalUsed;
                ++calls;
                sum += g;
                if (g > most) most = g;
                if (through == admissions) break;
            }
            string memory n = string.concat(l, ", ", names[cfg]);
            emit log_named_uint(string.concat(n, ": calls"), calls);
            emit log_named_uint(string.concat(n, ": the dearest"), most);
            emit log_named_uint(string.concat(n, ": all"), sum);
            assertLe(most, MOST, string.concat(n, ": a call that fits a 2^24 transaction"));
            (IPostingStore lp, IBitmapStore lb) = _live();
            (IPostingStore bp, IBitmapStore bb) = _stores(d[cfg]);
            _assertSameStores(lp, lb, bp, bb, n);
            assertTrue(ix[cfg].replayReadiness().ready);
        }
    }

    /// Fitted before too: the control among the direct writes.
    function test_55_deep_7_tags() public {
        _case(55, 7, 1 << 24);
    }

    function test_68_deep_11_tags() public {
        _case(68, 11, 30_000_000);
    }

    function test_81_deep_17_tags() public {
        _case(81, 17, 48_000_000);
    }

    function test_78_deep_20_tags() public {
        _case(78, 20, 52_000_000);
    }

    /// One tag alone was more than a 2^24 transaction at this depth.
    function test_300_deep_1_tag() public {
        _case(300, 1, 52_000_000);
    }

    /// The largest publication of small statements a planner makes.
    function test_the_planner_control() public {
        _case(8, 20, 1 << 24);
    }
}
