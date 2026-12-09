// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Layout} from "../../src/core/layout/Layout.sol";
import {Phase} from "../../src/interfaces/Results.sol";
import {ILedgerHot} from "../../src/interfaces/ILedgerHot.sol";

/// @notice The lock invariant on every build target (`efs-target/Lock.sol`, docs/design/compat-targets.md): after
///         every call that returns, and after every refused call, the publication lock's word is zero and the phase
///         is IDLE. Where the target keeps the word in ordinary storage a word left set would lock the Realm for good;
///         where it keeps it in transient storage the kernel clears it all the same. The shared execute helpers of the
///         suites call `assertClear` after each `execute`, so every test that goes through them checks it;
///         `test/invariant/LockInvariant.t.sol` checks it over random call sequences.
/// @dev Two view calls on the ledger. A helper that measures with `vm.lastFrameGas()` calls it after reading the
///      frame, never between the measured call and the read.
library LockCheck {
    error LockLeftSet(address ledger, bytes32 word, uint8 phase);

    function assertClear(address ledger) internal view {
        bytes32 word = ILedgerHot(ledger).exttload(Layout.LEDGER_LOCK_ROOT);
        (uint8 phase,,,) = ILedgerHot(ledger).phase();
        if (word != 0 || phase != Phase.IDLE) revert LockLeftSet(ledger, word, phase);
    }
}
