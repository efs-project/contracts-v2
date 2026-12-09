// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

// The `prague` target: every opcode through Prague. Source imports `efs-target/Mem.sol`; the build profile
// maps `efs-target/` to this directory (foundry.toml).
import {Mem} from "../../impl/MemMcopy.sol";
