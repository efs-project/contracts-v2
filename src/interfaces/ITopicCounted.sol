// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {IReader, ITopicEveryoneReader, MineRow, PlaceRow, TopicPageInfo} from "./Readers.sol";
import {BasisCommit} from "./Results.sol";

/// @title Lens listing with page-local exclusions (docs/design/topic-mask-count.md)
interface ITopicMineReaderV2 is IReader {
    /// As mine, with a /2 continuation. maskedSkipped counts consumed live entries hidden by a deciding
    /// no at the filing or at the viewed place. Three hidden yes filings count 3. A newer hidden filing
    /// then an older survivor counts 1; an own no or a higher yes counts 0. Already shown: repeat first.
    /// rows.length + info.repeatsSkipped + maskedSkipped <= info.scanned. Refusal: zero.
    function mineV2(
        bytes32[] calldata lens,
        bytes32 place,
        bool below,
        BasisCommit calldata expected,
        bytes calldata continuation,
        uint32 limit,
        uint32 maxRows,
        uint256 gasReserve
    ) external view returns (TopicPageInfo memory info, MineRow[] memory rows, uint64 maskedSkipped);
}

/// @title Public listing with page-local exclusions (docs/design/topic-mask-count.md)
interface ITopicEveryoneReaderV2 is IReader {
    /// As everyone, with a /2 continuation. maskedSkipped counts consumed entries with at least one
    /// yes hidden by a deciding no at the filing or at the viewed place. Three hidden yes filings count
    /// 3. A newer hidden filing then an older survivor counts 1; an own no with nobody saying yes counts
    /// 0. Already shown: repeat first. Raw or refused: zero. Rows + repeats + masks <= scanned.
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
        returns (TopicPageInfo memory info, PlaceRow[] memory rows, uint64 maskedSkipped);
}
