// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {IndexDeployer} from "../../src/control/IndexDeployer.sol";
import {DigestSpec, Unit, WorkModel} from "../../src/interfaces/Index.sol";

/// @notice The suites' way to run an `IndexDeployer`: a plan written with its creation codes (`Full`), from which
///         the pinned plan (`IndexDeployer.Plan`, which names each code by its hash) and every step's code follow.
///         `run` takes the plan's steps in order, one call each, as a tool does on a chain; under the suites'
///         isolate mode each step is its own transaction. Nothing here is a second way to deploy: every creation
///         goes through `IndexDeployer.step`.
library IndexPlan {
    struct Full {
        bytes32 hotAbiId;
        address decoder;
        /// A fresh PostingStore's creation code, or empty to reuse `posting`.
        bytes postingInitcode;
        bytes32[] postingFamilies;
        address posting;
        bytes bitmapInitcode;
        bytes32[] bitmapFamilies;
        address bitmap;
        bytes readsInitcode;
        bytes generationInitcode;
        Unit[] units;
        DigestSpec[] specs;
        WorkModel work;
        bytes32 topicTypeId;
        bytes32 topicWordTypeId;
        bytes liveManifest;
    }

    /// The plan the deployer pins: every creation code replaced by its hash (zero for a carried store).
    function head(Full memory f) internal pure returns (IndexDeployer.Plan memory p) {
        p.hotAbiId = f.hotAbiId;
        p.decoder = f.decoder;
        if (f.postingInitcode.length != 0) p.postingInitcodeHash = keccak256(f.postingInitcode);
        p.postingFamilies = f.postingFamilies;
        p.posting = f.posting;
        if (f.bitmapInitcode.length != 0) p.bitmapInitcodeHash = keccak256(f.bitmapInitcode);
        p.bitmapFamilies = f.bitmapFamilies;
        p.bitmap = f.bitmap;
        p.readsInitcodeHash = keccak256(f.readsInitcode);
        p.generationInitcodeHash = keccak256(f.generationInitcode);
        p.units = f.units;
        p.specs = f.specs;
        p.work = f.work;
        p.topicTypeId = f.topicTypeId;
        p.topicWordTypeId = f.topicWordTypeId;
        p.liveManifest = f.liveManifest;
    }

    /// A deployer pinned to `f`.
    function create(address ledger, Full memory f) internal returns (IndexDeployer) {
        return new IndexDeployer(ledger, keccak256(abi.encode(head(f))));
    }

    /// The creation code of step `s` of `f`.
    function code(Full memory f, uint8 s) internal pure returns (bytes memory) {
        if (s == 0) return f.postingInitcode;
        if (s == 1) return f.bitmapInitcode;
        if (s == 2) return f.readsInitcode;
        return f.generationInitcode;
    }

    /// Every step of `f` that is still to take, in order; returns the generation.
    function run(IndexDeployer d, Full memory f) internal returns (address) {
        runBefore(d, f, 4);
        return d.generation();
    }

    /// The steps of `f` that come before step `stop` (so a suite can expect that step's refusal itself).
    function runBefore(IndexDeployer d, Full memory f, uint8 stop) internal {
        IndexDeployer.Plan memory p = head(f);
        for (uint8 s = d.pending(p); s < stop; s = d.pending(p)) {
            d.step(p, code(f, s));
        }
    }
}
