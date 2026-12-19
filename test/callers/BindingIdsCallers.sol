// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

// One one-function caller for each function of `BindingIds`, as test/callers/EfsFoldersCallers.sol does for
// `EfsFolders` (issue 45): a library's internal function is compiled only where a contract calls it, so this is what
// shows a consumer can call it from its own arguments with via-IR off.

import {BindingIds} from "../../src/lib/BindingIds.sol";

contract Calls_authorizationId {
    function call(
        bytes32 wrapperCodehash,
        uint256 chainId,
        address registry,
        bytes32 typeId,
        address custom,
        bytes32 customHash,
        uint256 customAbi,
        address key
    ) external pure returns (bytes32) {
        return BindingIds.authorizationId(
            wrapperCodehash, chainId, registry, typeId, custom, customHash, customAbi, key
        );
    }
}

contract Calls_bindingId {
    function call(
        bytes32 wrapperCodehash,
        address registry,
        bytes32 typeId,
        address custom,
        bytes32 customHash,
        uint256 customAbi,
        address key
    ) external pure returns (bytes32) {
        return BindingIds.bindingId(
            wrapperCodehash, registry, typeId, custom, customHash, customAbi, key
        );
    }
}
