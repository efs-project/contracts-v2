// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

/// @title GenerationStorage — an index generation's own namespace (design §4.6)
/// @notice Written only by the generation's own code (no delegate: design §10.6).
abstract contract GenerationStorage {
    struct Progress {
        uint48 lastProcessed;
        uint48 lastPublication;
        uint8 liveStarted;
        uint8 replayStage; // 1 FRESH 2 REPLAYING 3 CAUGHT_UP 4 IN_FLIGHT (a replay call in progress)
        /// The last admission folded while a publication is only partly folded (a build that stopped inside it); 0
        /// when none is. Never 0 inside one: the first leaf of publication 1 can have no ancestors to walk.
        uint48 partThrough;
    }

    /// Ascending build of a later append-ordered family, before attachment.
    struct BuildFrontier {
        uint48 through;
        uint8 state; // 1 BUILDING 2 BUILT
    }

    /// @custom:storage-location erc7201:efs.index.gen
    struct GenStorage {
        Progress progress;
        mapping(bytes32 family => BuildFrontier) buildFrontier;
        /// The next ancestor to file for the first unfolded leaf of the partly folded publication; 0: start the
        /// leaf; 1 (never a record id): its ancestors are all filed.
        bytes32 walkAt;
    }

    bytes32 internal constant GEN_ROOT =
        0xb5c0d2a68acfe73ade1091b3f74f29317622b434abd8d361aeac70e6ad780e00;

    function _gen() internal pure returns (GenStorage storage $) {
        assembly ("memory-safe") {
            $.slot := GEN_ROOT
        }
    }
}
