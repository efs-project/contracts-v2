// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

// The `prague` target: every opcode through Prague. Source imports `efs-target/Lock.sol`; the build profile
// maps `efs-target/` to this directory (foundry.toml).
import {Lock} from "../../impl/LockTransient.sol";
