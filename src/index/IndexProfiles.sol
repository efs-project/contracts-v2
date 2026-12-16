// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Unit} from "../interfaces/Index.sol";
import {E_PIN} from "../interfaces/Errors.sol";

/// @title IndexProfiles — the profile ids and manifest constants a generation-1 index and its reads contract share
///        (design §5.11, §10.1, §10.3)
/// @notice `RealmIndex` folds, `IndexReads` answers; both name the same physical and callback profiles and the same
///         manifest header, so they are defined once here.
library IndexProfiles {
    /// The physical composition: the two per-Realm stores, inline singletons, five u48 entries per word, live bits
    /// in the scope head.
    bytes32 internal constant PHYSICAL =
        keccak256("efs/index-layout/1:stores:inline-singleton:five-u48:live-bits-in-head");
    /// The callback shape the generation folds (design §10.3).
    bytes32 internal constant CALLBACK =
        keccak256("efs/index-callback/4:ordered-prefix:static-final:effect-24:refs");
    /// How a generation is built from history: the entry point, what its budget counts, and the two words an operator
    /// reads to see where a build stopped (`GenerationStorage`: the progress word and `walkAt`). Not in the manifest:
    /// no ledger check or reader depends on it. The release names it and the upgrade tool refuses any other.
    bytes32 internal constant BUILD =
        keccak256("efs/index-build/2:buildUnits:leaf-or-ancestor:resumable:progress@0:walk@2");
    /// `/2`: the manifest hash also folds the reads contract's address and codehash (design §10.1).
    bytes32 internal constant MANIFEST_HEADER = keccak256("efs/index-manifest/2");
    /// `FamilyEntry.fromAdmission` of a family the generation does not maintain.
    uint64 internal constant NOT_MAINTAINED = type(uint64).max;
    /// `E_PIN(address(0), TOPIC_UNIT)`: the topic Type ids and the unit list disagree (`requireTopicUnit`).
    uint8 internal constant TOPIC_UNIT = 11;

    /// The structural guard of the topic lists (design §10.2 kinds 19 and 7; docs/TAG-DESIGN.md §11.7). Live, the
    /// index walks a tagged topic's ancestors as they are at the tag's admission, so a tag under a topic registered
    /// later (even later in the same publication) would be filed with no roll-up; the profile's final hook refuses
    /// such a tag (`FilesFinalValidator` code 9, strictly before), so no live tag misses its roll-up. This guard is
    /// about the meaning of the LIVE lists only: a build or replay is exact without it, because a fold from history
    /// reads every fact as of the admission it folds and takes no fact from a validator's law (docs INDEX-BUILD §4.3,
    /// the as-of rule; `RealmIndex._walk`). The lists may be kept only by a generation whose fixed unit list contains
    /// a final hook built for the same two topic Types: some unit's
    /// `finalHook` answers `topicTypeId() == topic` and `topicWordTypeId() == word`. Both ids zero means the
    /// generation keeps no topic lists (a Realm without the Topics profile) and needs no such unit. Any other
    /// combination reverts `E_PIN(address(0), 11)`: one id zero, or nonzero ids without a final hook answering both.
    /// Run by the constructors of `IndexReads` and `RealmIndex`, so neither can be deployed misconfigured; there is
    /// no setting to trust or skip it.
    function requireTopicUnit(Unit[] memory units, bytes32 topic, bytes32 word) internal view {
        if (topic == 0 && word == 0) return;
        if (topic != 0 && word != 0) {
            for (uint256 i; i < units.length; ++i) {
                address hook = units[i].finalHook;
                if (hook == address(0)) continue;
                if (
                    _answer(hook, bytes4(keccak256("topicTypeId()"))) == topic
                        && _answer(hook, bytes4(keccak256("topicWordTypeId()"))) == word
                ) return;
            }
        }
        revert E_PIN(address(0), TOPIC_UNIT);
    }

    /// A hook's one-word answer to a no-argument getter, zero when it has no such getter (or no code).
    function _answer(address hook, bytes4 selector) private view returns (bytes32 v) {
        (bool ok, bytes memory ret) = hook.staticcall(abi.encodeWithSelector(selector));
        if (ok && ret.length == 32) v = abi.decode(ret, (bytes32));
    }
}
