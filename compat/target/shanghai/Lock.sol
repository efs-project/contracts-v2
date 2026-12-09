// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

// The `shanghai` target: no `MCOPY`, no transient storage. Source imports `efs-target/Lock.sol`; the build profile
// maps `efs-target/` to this directory (foundry.toml).
import {Lock} from "../../impl/LockStorage.sol";
