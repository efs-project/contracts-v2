// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {IGeneration1} from "./IndexDeploy.sol";
import {ILedgerHot} from "../../src/interfaces/ILedgerHot.sol";

/// @notice Rebuilds a generation from history in calls of a fixed budget until nothing is pending. With one unit per
///         call every possible stop is taken: after each leaf and after each ancestor level of every topic walk.
library BuildSteps {
    /// Returns the calls made. Never loops for ever: every call must move the build (its frontier, or the stop inside
    /// a publication, which the generation's storage shows as a changed word).
    function all(IGeneration1 ix, uint32 units) internal returns (uint256 calls) {
        (uint64 admissions,,, uint64 publications) = ILedgerHot(ix.ledger()).counts();
        while (true) {
            uint64 through = ix.buildUnits(units);
            ++calls;
            (uint64 processed, uint64 publication, bool gapped) = ix.progress();
            require(through == processed, "BuildSteps: the frontier returned is the frontier read");
            if (processed == admissions && publication == publications) {
                require(!gapped, "BuildSteps: gapped when caught up");
                return calls;
            }
            require(calls < 1_000_000, "BuildSteps: the build does not end");
        }
    }
}
