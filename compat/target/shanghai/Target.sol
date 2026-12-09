// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

// The `shanghai` target's name and capabilities, for TESTS only (`efs-target/Target.sol`): a test whose expectation
// differs between targets (a gas, size or tail figure) reads it here. `src/` must not import this file
// (tools/checks.mjs): production code takes a target's behaviour only through `Lock.sol` and `Mem.sol`.
library Target {
    string internal constant NAME = "shanghai";
    bool internal constant LOCK_IS_TRANSIENT = false;
    bool internal constant HAS_MCOPY = false;
}
