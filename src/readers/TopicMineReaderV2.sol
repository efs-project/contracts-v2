// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {MineRow, TopicPageInfo} from "../interfaces/Readers.sol";
import {ITopicMineReaderV2} from "../interfaces/ITopicCounted.sol";
import {BasisCommit} from "../interfaces/Results.sol";
import {TopicMineScan} from "./TopicMineReader.sol";

/// @notice Counted listing; no /1 selector. See docs/design/topic-mask-count.md.
contract TopicMineReaderV2 is TopicMineScan, ITopicMineReaderV2 {
    constructor(address ledger_, address views_, address reads_)
        TopicMineScan(ledger_, views_, reads_)
    {}

    function _continuationVersion() internal pure override returns (uint256) {
        return 2;
    }

    /// @inheritdoc ITopicMineReaderV2
    function mineV2(
        bytes32[] calldata lens,
        bytes32 place,
        bool below,
        BasisCommit calldata expected,
        bytes calldata continuation,
        uint32 limit,
        uint32 maxRows,
        uint256 gasReserve
    )
        external
        view
        returns (TopicPageInfo memory info, MineRow[] memory rows, uint64 maskedSkipped)
    {
        return _mine(lens, place, below, expected, continuation, limit, maxRows, gasReserve);
    }
}
