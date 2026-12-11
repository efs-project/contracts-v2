// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {IndexReads} from "../../src/index/IndexReads.sol";
import {DigestSpec, Unit, WorkModel} from "../../src/interfaces/Index.sol";
import {FamilyRecipe} from "../../src/lib/FamilyRecipe.sol";

/// The reads contract of a generation that files every family under the first release's recipe (the kind alone).
contract FirstRecipeReads is IndexReads {
    constructor(
        address ledger_,
        bytes32 hotAbiId,
        address posting,
        address bitmap,
        Unit[] memory units,
        DigestSpec[] memory specs,
        WorkModel memory work,
        bytes32 topicTypeId,
        bytes32 topicWordTypeId,
        bytes memory liveManifest
    )
        IndexReads(
            ledger_,
            hotAbiId,
            posting,
            bitmap,
            units,
            specs,
            work,
            topicTypeId,
            topicWordTypeId,
            liveManifest
        )
    {}

    function _recipe(uint8 kind, DigestSpec[] memory, bytes32, bytes32)
        internal
        pure
        override
        returns (bytes32)
    {
        return FamilyRecipe.first(kind);
    }
}
