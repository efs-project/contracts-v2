// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Purpose} from "../interfaces/Actions.sol";
import {DigestSpec} from "../interfaces/Index.sol";

/// @title FamilyRecipe — what an index generation files under a list family, as one hash
/// @notice A family's manifest entry carries a `recipe`. It is not a hash of code: it is the hash of the family's
///         kind and of every word and constructor value that decides which entries the fold appends there. Two
///         generations with one recipe file the same entries for the same history. It has two readers:
///           - a later generation compares it before it carries the family's store (`IndexReads._carriedCheck`):
///             under another recipe the store was filled by another rule and must be built fresh from history;
///           - a reader compares it before it answers a question about one purpose from a family (`covers`): a list
///             that never files that purpose is empty for it, and its head would read as "nobody stated anything".
///         The first release's recipe is the kind alone, for every family. This release:
///           - place (6) and position-authors (20): the purposes filed, TAG, FOLDER and the folder mark;
///           - place-below (7) and scope-below (19): TAG and the two topic Types whose records the roll-up walks;
///           - digest (15): the digest specs, in order (which word of which Type is filed, under which algorithm);
///           - role-places (21): TAG; head-authors (22): HEAD;
///           - every other kind: the kind alone, unchanged.
///         A release that changes what the fold files under a kind changes that kind's inputs here in the same
///         commit (`RealmIndex._foldBind`, `_firstStatementLists`, `_authorsList`, `_walk` and the record fold's
///         digest loop are the code this describes). Nothing on chain can check a recipe against the fold: it is
///         the generation's word about its own code, and part of what a release review reads.
/// @dev Pure, internal only. One definition for the index and the readers, so the two cannot drift apart.
library FamilyRecipe {
    uint8 internal constant KIND_PLACE = 6;
    uint8 internal constant KIND_PLACE_BELOW = 7;
    uint8 internal constant KIND_DIGEST = 15;
    uint8 internal constant KIND_SCOPE_BELOW = 19;
    uint8 internal constant KIND_POSITION_AUTHORS = 20;
    uint8 internal constant KIND_ROLE_PLACES = 21;
    uint8 internal constant KIND_HEAD_AUTHORS = 22;

    /// The first release's recipe of a family of `kind`: the kind alone.
    function first(uint8 kind) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked("efs/family-recipe/", kind));
    }

    /// This release's recipe of a family of `kind`, for a generation built with `specs` and the two topic Type ids.
    function current(
        uint8 kind,
        DigestSpec[] memory specs,
        bytes32 topicTypeId,
        bytes32 topicWordTypeId
    ) internal pure returns (bytes32 r) {
        r = first(kind);
        if (kind == KIND_PLACE || kind == KIND_POSITION_AUTHORS) return _marks(r);
        if (kind == KIND_PLACE_BELOW || kind == KIND_SCOPE_BELOW) {
            return keccak256(abi.encode(r, Purpose.TAG, topicTypeId, topicWordTypeId));
        }
        if (kind == KIND_DIGEST) return keccak256(abi.encode(r, specs));
        if (kind == KIND_ROLE_PLACES) return keccak256(abi.encode(r, Purpose.TAG));
        if (kind == KIND_HEAD_AUTHORS) return keccak256(abi.encode(r, Purpose.HEAD));
    }

    /// Does a family of `kind` declared under `recipe` hold every author's first statement of `purpose`? Answered
    /// for the three families whose purpose a caller chooses: place (6), position-authors (20) and head-authors
    /// (22). False for a recipe this code does not know: a reader never answers from a list whose rule it cannot
    /// name.
    ///   - place, position-authors: TAG and FOLDER under the first release's recipe and under this one; the folder
    ///     mark under this one only (the first release never filed it);
    ///   - head-authors: HEAD, under either.
    function covers(bytes32 recipe, uint8 kind, bytes32 purpose) internal pure returns (bool) {
        bytes32 f = first(kind);
        if (kind == KIND_PLACE || kind == KIND_POSITION_AUTHORS) {
            if (recipe == _marks(f)) {
                return purpose == Purpose.TAG || purpose == Purpose.FOLDER
                    || purpose == Purpose.CHILD_MARK;
            }
            return recipe == f && (purpose == Purpose.TAG || purpose == Purpose.FOLDER);
        }
        if (kind == KIND_HEAD_AUTHORS) {
            return purpose == Purpose.HEAD
                && (recipe == f || recipe == keccak256(abi.encode(f, Purpose.HEAD)));
        }
        return false;
    }

    function _marks(bytes32 f) private pure returns (bytes32) {
        return keccak256(abi.encode(f, Purpose.TAG, Purpose.FOLDER, Purpose.CHILD_MARK));
    }
}
