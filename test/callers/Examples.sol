// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

// The examples that build without via-IR, held to it (`FOUNDRY_PROFILE=callers`; see EfsFoldersCallers.sol). An
// import is enough: the compiler emits every contract of an imported file.
// examples/OnchainFiles.sol's FilesKeeper is the consumer issue 45 was found with.

import {FilesKeeper} from "../../examples/OnchainFiles.sol";
import {PropertyKeeper} from "../../examples/OnchainProperties.sol";
