// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {IIndexHook} from "../../src/interfaces/IIndexHook.sol";
import {Effect} from "../../src/interfaces/Index.sol";

/// @notice MEASUREMENT HARNESS, NOT PRODUCT: a final hook that judges nothing but names the two Topics Type ids, so a
///         generation-1 index keeps its topic lists (`IndexProfiles.requireTopicUnit` asks a unit's final hook for
///         them) while no law refuses a statement. Used to put a TAG at the root (`Place.ROOT`), which
///         `FilesFinalValidator` refuses (code 9), and see what every list does with it.
contract TopicsOnlyHook is IIndexHook {
    bytes32 public immutable topicTypeId;
    bytes32 public immutable topicWordTypeId;

    constructor(bytes32 topic, bytes32 word) {
        topicTypeId = topic;
        topicWordTypeId = word;
    }

    function fold(Effect calldata, bytes32[] calldata, uint64) external pure returns (bytes4) {
        return IIndexHook.fold.selector;
    }

    function validate(uint64, Effect[] calldata, bytes32[] calldata)
        external
        pure
        returns (bytes4)
    {
        return IIndexHook.validate.selector;
    }
}
