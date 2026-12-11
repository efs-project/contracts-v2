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
///           - a reader compares it before it answers a question about one purpose from a family (`files`): a list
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
        // the specs in the order given: the same specs in another order are another recipe, so a generation that
        // only reorders them builds its digest lists again from history for nothing. Left so on purpose: a spec's
        // index is part of how its coverage is asked (`coverageOfSpec`), and an order-blind hash would have to
        // sort here, in every generation's constructor, to save a rebuild nobody has needed
        if (kind == KIND_DIGEST) return keccak256(abi.encode(r, specs));
        if (kind == KIND_ROLE_PLACES) return keccak256(abi.encode(r, Purpose.TAG));
        if (kind == KIND_HEAD_AUTHORS) return keccak256(abi.encode(r, Purpose.HEAD));
    }

    /// `files`: the recipe is one this code can name, and a family under it files the purpose.
    uint8 internal constant FILED = 1;
    /// `files`: the recipe is one this code can name, and a family under it never files the purpose.
    uint8 internal constant NOT_FILED = 2;
    /// `files`: this code cannot name the recipe (a later release's, or none), or the kind is not one it answers.
    uint8 internal constant NOT_KNOWN = 0;

    /// Does a family of `kind` declared under `recipe` hold every first statement of `purpose`? Three answers,
    /// because a caller acts on each differently: `NOT_FILED` says "this generation does not keep that list", and
    /// a writer that hears it stops writing the statements the list would have shown. Only a recipe this code can
    /// name may say so. A recipe it cannot name is `NOT_KNOWN`: a later release may file more, or less, and an
    /// older reader in front of it knows neither.
    /// Answered for the six families whose entries depend on a purpose:
    ///   - place (6), position-authors (20): TAG and FOLDER under the first release's recipe and under this one;
    ///     the folder mark under this one only (the first release never filed it); no other purpose;
    ///   - head-authors (22): HEAD, under either; role-places (21): TAG, under either;
    ///   - place-below (7), scope-below (19): TAG, under the first release's recipe and under this one's for the
    ///     two topic Type ids given (the generation's own, `IIndexReads.topicTypes`: the recipe hashes them, so
    ///     without them this release's recipe cannot be told from a stranger's).
    /// Every other kind is `NOT_KNOWN`: its entries do not depend on a purpose and no caller asks.
    function files(
        bytes32 recipe,
        uint8 kind,
        bytes32 purpose,
        bytes32 topicTypeId,
        bytes32 topicWordTypeId
    ) internal pure returns (uint8) {
        bytes32 f = first(kind);
        bool filed;
        if (kind == KIND_PLACE || kind == KIND_POSITION_AUTHORS) {
            filed = purpose == Purpose.TAG || purpose == Purpose.FOLDER;
            if (recipe == _marks(f)) filed = filed || purpose == Purpose.CHILD_MARK;
            else if (recipe != f) return NOT_KNOWN;
        } else if (kind == KIND_HEAD_AUTHORS) {
            if (recipe != f && recipe != keccak256(abi.encode(f, Purpose.HEAD))) return NOT_KNOWN;
            filed = purpose == Purpose.HEAD;
        } else if (kind == KIND_ROLE_PLACES) {
            if (recipe != f && recipe != keccak256(abi.encode(f, Purpose.TAG))) return NOT_KNOWN;
            filed = purpose == Purpose.TAG;
        } else if (kind == KIND_PLACE_BELOW || kind == KIND_SCOPE_BELOW) {
            if (
                recipe != f
                    && recipe != keccak256(abi.encode(f, Purpose.TAG, topicTypeId, topicWordTypeId))
            ) return NOT_KNOWN;
            filed = purpose == Purpose.TAG;
        } else {
            return NOT_KNOWN;
        }
        return filed ? FILED : NOT_FILED;
    }

    function _marks(bytes32 f) private pure returns (bytes32) {
        return keccak256(abi.encode(f, Purpose.TAG, Purpose.FOLDER, Purpose.CHILD_MARK));
    }
}
