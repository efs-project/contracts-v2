// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {ITopicEveryoneReader, PlaceRow, TopicPageInfo} from "../interfaces/Readers.sol";
import {ITopicEveryoneReaderV2} from "../interfaces/ITopicCounted.sol";
import {BasisCommit} from "../interfaces/Results.sol";
import {TopicEveryoneScan} from "./TopicEveryoneReader.sol";

/// @notice Counted listing; no /1 selector. See docs/design/topic-mask-count.md.
contract TopicEveryoneReaderV2 is TopicEveryoneScan, ITopicEveryoneReaderV2 {
    constructor(address ledger_, address views_, address reads_)
        TopicEveryoneScan(ledger_, views_, reads_)
    {}

    function _continuationVersion() internal pure override returns (uint256) {
        return 2;
    }

    /// @inheritdoc ITopicEveryoneReaderV2
    function everyoneV2(
        ITopicEveryoneReader.PlaceQuery calldata query,
        bytes32[] calldata lens,
        BasisCommit calldata expected,
        bytes calldata continuation,
        uint32 limit,
        uint32 maxRows,
        uint256 gasReserve
    )
        external
        view
        returns (TopicPageInfo memory info, PlaceRow[] memory rows, uint64 maskedSkipped)
    {
        return _everyone(query, lens, expected, continuation, limit, maxRows, gasReserve);
    }
}
