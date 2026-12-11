// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {RealmIndex} from "../../src/index/RealmIndex.sol";
import {IndexReads} from "../../src/index/IndexReads.sol";
import {PostingStore} from "../../src/index/PostingStore.sol";
import {BitmapStore} from "../../src/index/BitmapStore.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {ActionKind, FamilyId, PostingKey, Purpose} from "../../src/interfaces/Actions.sol";
import {IPostingStore} from "../../src/interfaces/IPostingStore.sol";
import {Effect, Unit, DigestSpec} from "../../src/interfaces/Index.sol";
import {IGeneration1, IndexDeploy} from "./IndexDeploy.sol";
import {IndexDoubleDefaults} from "./doubles/IndexDoubles.sol";
import {MemJoin} from "./MemJoin.sol";

/// @notice MEASUREMENT HARNESS, NOT PRODUCT: generation 1 with the two all-authors lists (`position-authors`, kind 20,
///         and `place`, kind 6) kept for more purposes than TAG, FOLDER and the folder mark, so a test can price what
///         a wider list costs a statement. Built only through `RealmIndex`'s extension point `_foldMore`, which runs
///         after the generation's own fold of every effect, with the same rules `_firstStatementLists` and
///         `_authorsList` apply to TAG (no `role-places`, no roll-ups):
///           - a first statement (FIRST_BIND or FIRST_MASK) appends the admission to `position-authors` (UNCOUNTED for
///             a first no) and, when the position is fresh or the statement is a first yes, the binding ordinal to
///             `place` keyed (purpose, subject) (UNCOUNTED unless the position is fresh);
///           - a RESTORE retains one yes at the position; a MASK or RELEASE of a BOUND head releases one.
///         The two lists live in the generation's own posting store under their own family ids, so the reads contract
///         is generation 1's unchanged.
///
///         What this proxy adds that the same rule inside `_firstStatementLists` would not: the appends are a second
///         `appendBatch` CALL to the (already warm) posting store with its own writer check, where the generation's
///         own fold puts its first-statement entries into the one batch of the effect. A figure measured here is
///         therefore at or above what the same lists would cost folded in place. The in-place version would need
///         `RealmIndex._authorsList` (private) and the purpose test at the top of `_firstStatementLists` (private)
///         to be virtual.
contract WiderListsIndex is RealmIndex {
    /// Which purposes the variant adds (`WiderLists.TODAY` adds none).
    uint8 public immutable MODE;
    uint64 private constant UNCOUNTED_ = uint64(1) << 63;
    uint8 private constant FIRST_BIND = 1;
    uint8 private constant REBIND = 2;
    uint8 private constant RESTORE = 5;
    uint8 private constant FIRST_MASK = 6;
    bytes32 private immutable F_PLACE_;
    bytes32 private immutable F_AUTHORS_;

    constructor(address ledger_, address decoder, address reads, uint8 mode)
        RealmIndex(ledger_, decoder, reads)
    {
        MODE = mode;
        F_PLACE_ = Keys.familyId("place");
        F_AUTHORS_ = Keys.familyId("position-authors");
    }

    /// Whether the variant files `purpose` in the two lists on top of generation 1.
    function added(bytes32 purpose) public view returns (bool) {
        // generation 1 already keeps these (TAG, FOLDER, CHILD_MARK) or keeps head-authors for it (HEAD)
        if (
            purpose == Purpose.TAG || purpose == Purpose.FOLDER || purpose == Purpose.CHILD_MARK
                || purpose == Purpose.HEAD
        ) return false;
        uint8 m = MODE;
        if (m == WiderLists.PROPERTY_ONLY) return purpose == Purpose.PROPERTY;
        if (m == WiderLists.SAME_BROADER) {
            return purpose == Purpose.SAME || purpose == Purpose.BROADER;
        }
        return m == WiderLists.EVERY;
    }

    function _foldMore(Effect calldata e, bytes32[] calldata, uint256 carried) internal override {
        if (carried & CARRIED_POSTING != 0) return;
        uint8 kind = e.kind;
        if (kind != ActionKind.BIND && kind != ActionKind.UNBIND && kind != ActionKind.RELEASE) {
            return;
        }
        if (!added(e.purpose)) return;
        IPostingStore ps = IPostingStore(POSTING);
        PostingKey authors = PostingKey.wrap(Keys.posting(0, 20, 0, e.position));
        uint8 tk = e.transitionKind;
        if (tk == FIRST_BIND || tk == FIRST_MASK) {
            bool yes = tk == FIRST_BIND;
            (uint64 count,,,) = ps.postingHead(authors);
            bool fresh = count == 0;
            uint256 n = fresh || yes ? 2 : 1;
            FamilyId[] memory f = new FamilyId[](n);
            PostingKey[] memory k = new PostingKey[](n);
            uint64[] memory o = new uint64[](n);
            f[0] = FamilyId.wrap(F_AUTHORS_);
            k[0] = authors;
            o[0] = yes ? e.admission : e.admission | UNCOUNTED_;
            if (n == 2) {
                f[1] = FamilyId.wrap(F_PLACE_);
                k[1] = PostingKey.wrap(Keys.posting(e.purpose, 6, 0, e.subject));
                o[1] = fresh ? e.bindingOrdinal : e.bindingOrdinal | UNCOUNTED_;
            }
            ps.appendBatch(f, k, o);
        } else if (tk == RESTORE) {
            ps.retain(FamilyId.wrap(F_AUTHORS_), authors, 1);
        } else if (tk != REBIND && e.oldTarget != 0) {
            ps.release(FamilyId.wrap(F_AUTHORS_), authors, 1);
        }
    }
}

/// @notice Deploys a `WiderListsIndex` of one mode over generation 1's two stores and an unchanged `IndexReads`, as
///         `IndexDeploy.deploy` deploys generation 1.
library WiderLists {
    uint8 internal constant TODAY = 0;
    uint8 internal constant PROPERTY_ONLY = 1;
    uint8 internal constant SAME_BROADER = 2;
    uint8 internal constant EVERY = 3;

    function deploy(
        address ledger,
        bytes32 hotAbiId,
        Unit[] memory units,
        DigestSpec[] memory specs,
        bytes32 topicTypeId,
        bytes32 topicWordTypeId,
        uint8 mode
    ) internal returns (IndexDeploy.Gen1 memory g) {
        g.posting = new PostingStore(ledger, address(0), IndexDeploy.postingFamilies());
        g.bitmap = new BitmapStore(ledger, address(0), IndexDeploy.bitmapFamilies());
        IndexDeploy.ReadsArgs memory x;
        x.ledger = ledger;
        x.hotAbiId = hotAbiId;
        x.posting = address(g.posting);
        x.bitmap = address(g.bitmap);
        x.units = units;
        x.specs = specs;
        x.work = IndexDoubleDefaults.workModel();
        x.topicTypeId = topicTypeId;
        x.topicWordTypeId = topicWordTypeId;
        bytes memory encoded = abi.encode(x);
        bytes memory init = type(IndexReads).creationCode;
        bytes memory code = new bytes(init.length + encoded.length - 32);
        // no overlap, twice: `code` is a new allocation, above all of `init` and of `encoded`
        MemJoin.into(code, init, encoded);
        IndexReads reads;
        assembly ("memory-safe") {
            reads := create(0, add(code, 32), mload(code))
            if iszero(reads) {
                returndatacopy(0, 0, returndatasize())
                revert(0, returndatasize())
            }
        }
        g.reads = reads;
        g.index =
            IGeneration1(address(new WiderListsIndex(ledger, address(0), address(reads), mode)));
    }
}
