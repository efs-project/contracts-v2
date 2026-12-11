// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {DigestSpec, Unit, WorkModel} from "../interfaces/Index.sol";
import {IRealmIndex} from "../interfaces/IRealmIndex.sol";
import {E_DEPLOYER} from "../interfaces/Errors.sol";
import {Mem} from "efs-target/Mem.sol";

/// @title IndexDeployer — a later generation with its fresh stores, created by one contract's nonces (design §10.1, §8.2)
/// @notice The `RealmGenesis` pattern for an index generation that needs fresh stores, one creation per call:
///         `step` creates the next contract of the plan, in a fixed order: each fresh store with `INITIAL_WRITER` =
///         the nonce-predicted generation address, then the generation's `IndexReads` (its manifest and read side)
///         with the stores' addresses, then the generation with the reads contract's address. Every address is
///         asserted against this contract's nonces, and the last step asserts the generation and journals.
///
///         Why steps. Created in one call, the four contracts cost 14,760,113 gas with a fresh posting store
///         (measured, 2026-12-10), 92.4% of the 15,978,300 one transaction may use on a capped schedule
///         (tools/README.md, the single-send rule), and most of it is code deposit: one more list in a later
///         generation and the upgrade could not be sent. A step is one contract: its creation code as calldata,
///         its constructor and its code deposit. The dearest is the reads contract, whose constructor stores the
///         manifest (test/index/IndexDeployer.t.sol logs each step; tools/test/efs-upgrade.test.mjs measures them
///         on a Realm with a history).
///
///         The plan carries no creation code: it names each one by its keccak256, and the code arrives with the
///         step that uses it. So `PLAN_HASH` pins every byte created, no creation code is sent twice, this
///         contract embeds none (initcode budget), and anyone's steps under the same plan yield the same addresses
///         or revert. Between steps nothing is live: a fresh store's only writer is an address with no code yet,
///         and a generation acts for a Realm only once the controller activates it. An abandoned plan leaves
///         stores nobody can write. A generation that only re-pins stores needs no deployer: it is a plain CREATE2.
/// @dev A creation that calls back into `step` can only retry the step in progress: the nested creation takes the
///      nonce after it, its address check fails, and the nested call reverts, its nonce with it.
contract IndexDeployer {
    struct Plan {
        bytes32 hotAbiId;
        address decoder;
        /// keccak256 of a fresh PostingStore's creation code (constructor (ledger, initialWriter, families)
        /// appended here), or zero to reuse `posting`.
        bytes32 postingInitcodeHash;
        bytes32[] postingFamilies;
        address posting;
        bytes32 bitmapInitcodeHash;
        bytes32[] bitmapFamilies;
        address bitmap;
        /// keccak256 of the `IndexReads` creation code; its arguments (ledger, hotAbiId, posting, bitmap, units,
        /// specs, work, topicTypeId, topicWordTypeId, liveManifest) are appended here.
        bytes32 readsInitcodeHash;
        /// keccak256 of the generation's creation code without constructor arguments (ledger, decoder, reads); they
        /// are appended here.
        bytes32 generationInitcodeHash;
        Unit[] units;
        DigestSpec[] specs;
        WorkModel work;
        /// The `IndexReads` topic Type ids (both zero for a generation without topic lists).
        bytes32 topicTypeId;
        bytes32 topicWordTypeId;
        /// The copy of the live index's manifest preimage (`IIndexReads.liveManifestCopy`): the bytes whose keccak is
        /// the `indexManifestHash` of the Realm's current revision row. Taken from the live index's reads contract
        /// (its `manifest()` with its address and codehash), never from a call the live index must answer; a copy
        /// that is stale by activation time refuses the generation (kernel reason 14).
        bytes liveManifest;
    }

    /// The steps, in order. A store the plan carries (a zero creation code hash) is no step.
    uint8 public constant STEP_POSTING = 0;
    uint8 public constant STEP_BITMAP = 1;
    uint8 public constant STEP_READS = 2;
    uint8 public constant STEP_GENERATION = 3;
    uint8 public constant STEP_NONE = 4;

    address public immutable LEDGER;
    bytes32 public immutable PLAN_HASH;

    address public generation;
    address public postingStore;
    address public bitmapStore;
    address public readsContract;
    /// The first step not yet taken, before the plan's carried stores are passed over (`pending` does that).
    uint8 private _next;

    event IndexDeployed(
        address indexed generation, address postingStore, address bitmapStore, address reads
    );

    constructor(address ledger, bytes32 planHash_) {
        LEDGER = ledger;
        PLAN_HASH = planHash_;
    }

    function planHash(Plan calldata plan) public pure returns (bytes32) {
        return keccak256(abi.encode(plan));
    }

    /// The generation's address: after the fresh stores and the reads contract, by this contract's nonces.
    function predictGeneration(Plan calldata plan) public view returns (address) {
        return _creation(_fresh(plan) + 2);
    }

    /// The step the next `step` call takes under `plan`: `STEP_POSTING` .. `STEP_GENERATION`, or `STEP_NONE` when
    /// every step is taken. Not checked against `PLAN_HASH`: under another plan the answer means nothing.
    function pending(Plan calldata plan) public view returns (uint8 s) {
        s = _next;
        if (s == STEP_POSTING && plan.postingInitcodeHash == 0) s = STEP_BITMAP;
        if (s == STEP_BITMAP && plan.bitmapInitcodeHash == 0) s = STEP_READS;
    }

    /// Takes the plan's next step with `initcode`, the creation code the plan names for it, and returns the contract
    /// created. Anyone may call. Reverts `E_DEPLOYER`: 0 every step is taken, 1 `plan` is not the pinned plan, 5
    /// `initcode` is not the code the plan names for this step, 2 a creation failed or a store or the reads contract
    /// is not at its predicted address, 3 the generation is not at its predicted address, 4 the generation names
    /// another ledger.
    function step(Plan calldata plan, bytes calldata initcode) external returns (address made) {
        if (_next == STEP_NONE) revert E_DEPLOYER(0);
        if (planHash(plan) != PLAN_HASH) revert E_DEPLOYER(1);
        uint8 s = pending(plan);
        uint8 fresh = _fresh(plan);
        // the generation's address, known before anything is created: the stores are created naming it
        address predicted = _creation(fresh + 2);
        if (s == STEP_POSTING) {
            _named(initcode, plan.postingInitcodeHash);
            made = _create(
                bytes.concat(initcode, abi.encode(LEDGER, predicted, plan.postingFamilies))
            );
            if (made != _creation(1)) revert E_DEPLOYER(2);
            postingStore = made;
        } else if (s == STEP_BITMAP) {
            _named(initcode, plan.bitmapInitcodeHash);
            made =
                _create(bytes.concat(initcode, abi.encode(LEDGER, predicted, plan.bitmapFamilies)));
            // the second creation when the posting store was the first, else the first
            if (made != _creation(fresh)) revert E_DEPLOYER(2);
            bitmapStore = made;
        } else if (s == STEP_READS) {
            _named(initcode, plan.readsInitcodeHash);
            // a carried store is taken from the plan here; a fresh one was recorded by its own step
            address posting = plan.postingInitcodeHash == 0 ? plan.posting : postingStore;
            address bitmap = plan.bitmapInitcodeHash == 0 ? plan.bitmap : bitmapStore;
            made = _createReads(plan, initcode, posting, bitmap);
            if (made != _creation(fresh + 1)) revert E_DEPLOYER(2);
            postingStore = posting;
            bitmapStore = bitmap;
            readsContract = made;
        } else {
            _named(initcode, plan.generationInitcodeHash);
            made = _create(bytes.concat(initcode, abi.encode(LEDGER, plan.decoder, readsContract)));
            if (made != predicted) revert E_DEPLOYER(3);
            if (IRealmIndex(made).replayReadiness().ledger != LEDGER) revert E_DEPLOYER(4);
            generation = made;
            emit IndexDeployed(made, postingStore, bitmapStore, readsContract);
        }
        _next = s + 1;
    }

    /// How many stores the plan creates (0, 1 or 2): the reads contract is the creation after them.
    function _fresh(Plan calldata plan) private pure returns (uint8) {
        return (plan.postingInitcodeHash != 0 ? 1 : 0) + (plan.bitmapInitcodeHash != 0 ? 1 : 0);
    }

    /// `initcode` is the creation code the plan names.
    function _named(bytes calldata initcode, bytes32 hash) private pure {
        if (keccak256(initcode) != hash) revert E_DEPLOYER(5);
    }

    /// The `IndexReads` constructor arguments as one tuple: `abi.encode` of it minus its leading offset word is the
    /// constructor's argument encoding (the ten separate arguments, with the nested unit arrays, are too deep for the
    /// encoder under via-IR).
    struct ReadsArgs {
        address ledger;
        bytes32 hotAbiId;
        address posting;
        address bitmap;
        Unit[] units;
        DigestSpec[] specs;
        WorkModel work;
        bytes32 topicTypeId;
        bytes32 topicWordTypeId;
        bytes liveManifest;
    }

    /// The reads contract over the plan's stores, from `init`, its creation code.
    function _createReads(Plan calldata plan, bytes calldata init, address posting, address bitmap)
        private
        returns (address)
    {
        ReadsArgs memory x = ReadsArgs({
            ledger: LEDGER,
            hotAbiId: plan.hotAbiId,
            posting: posting,
            bitmap: bitmap,
            units: plan.units,
            specs: plan.specs,
            work: plan.work,
            topicTypeId: plan.topicTypeId,
            topicWordTypeId: plan.topicWordTypeId,
            liveManifest: plan.liveManifest
        });
        bytes memory encoded = abi.encode(x);
        bytes memory code = new bytes(init.length + encoded.length - 32);
        uint256 dst;
        uint256 argsAt;
        assembly ("memory-safe") {
            dst := add(code, 32)
            argsAt := add(encoded, 64)
            calldatacopy(dst, init.offset, init.length)
        }
        // no overlap: `code` is a new allocation, above all of `encoded`
        unchecked {
            Mem.copy(dst + init.length, argsAt, encoded.length - 32);
        }
        return _create(code);
    }

    function _create(bytes memory initcode) private returns (address created) {
        assembly ("memory-safe") {
            created := create(0, add(initcode, 32), mload(initcode))
        }
        if (created == address(0)) revert E_DEPLOYER(2);
    }

    function _creation(uint8 nonce) private view returns (address) {
        return
            address(uint160(uint256(keccak256(abi.encodePacked(hex"d694", address(this), nonce)))));
    }
}
