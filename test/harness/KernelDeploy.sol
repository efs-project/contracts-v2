// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {
    TransparentUpgradeableProxy
} from "@openzeppelin/contracts/proxy/transparent/TransparentUpgradeableProxy.sol";
import {LedgerCore} from "../../src/core/LedgerCore.sol";
import {LedgerApply} from "../../src/core/LedgerApply.sol";
import {LedgerIngress} from "../../src/core/LedgerIngress.sol";
import {LedgerControl} from "../../src/core/LedgerControl.sol";
import {Layout} from "../../src/core/layout/Layout.sol";
import {Limits} from "../../src/interfaces/Limits.sol";
import {RealmInit, ComponentSet, ActivationSet} from "../../src/interfaces/ILedgerControl.sol";
import {ILedgerControl} from "../../src/interfaces/ILedgerControl.sol";
import {ExecutionSets} from "./ExecutionSets.sol";
import {Vm} from "forge-std/Vm.sol";
import {Target} from "efs-target/Target.sol";

/// @notice Test-only deployer for the kernel vertical: the three delegates, the implementation, the
///         Transparent proxy (its ProxyAdmin owned by `controller`) and the genesis `initialize`, then a
///         helper that builds a genesis activation set against a registry and an index of the test's choice.
///         The real deployer (`RealmGenesis`, design §8.2) replaces this at S1.4; the S1 limits are the
///         design's §4.2 values.
library KernelDeploy {
    /// The suites' hot-ABI id: the rule of tools/abi-id.mjs under the name "efs/ledger-hot/2:test" over the committed
    /// ILedgerHot snapshot (`pnpm abi:check` recomputes it).
    bytes32 internal constant HOT_ABI_ID =
        0x79a1dd51f600e8d16b964d895a4b415cde8c0a3ba9abe66846842a2f12cbcce0;

    struct Kernel {
        LedgerIngress ingress;
        LedgerApply applyDelegate;
        LedgerControl control;
        LedgerCore implementation;
        address proxy;
    }

    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    /// The floor prices per schedule: execution gas only, because the GAS opcode never sees EIP-8037's state gas
    /// (design §10.4). They mirror tools/deploy-plan.mjs GAS_SCHEDULES through test/vectors/gas-schedules.json, and
    /// test/integration/FloorPrices.t.sol fails when either differs or when a measured cold write is not this price.
    uint32 internal constant PRAGUE_FLOOR_FRESH_GAS = 22_100;
    uint32 internal constant PRAGUE_FLOOR_REWRITE_GAS = 5_000;
    /// EIP-8037/8038 (Glamsterdam): the execution-gas part of a fresh slot, and a cold rewrite of an existing slot,
    /// which costs the same execution gas.
    uint32 internal constant GLAMSTERDAM_FLOOR_FRESH_GAS = 12_100;
    uint32 internal constant GLAMSTERDAM_FLOOR_REWRITE_GAS = 12_100;

    /// The design's §4.2 limits. Under `FOUNDRY_PROFILE=amsterdam` the floor's prices are the Glamsterdam
    /// execution-gas prices, so the suites run with the limits a Glamsterdam Realm would activate.
    function s1Limits() internal view returns (Limits memory l) {
        l.maxActions = 64;
        l.maxBody = 8_192;
        l.maxRefs = 8;
        l.maxReadSetPrincipals = 64;
        l.maxReadSetPositions = 128;
        l.maxWitness = 4_096;
        l.maxTransitionBlocks = 7_200;
        l.inlineWordMax = 256;
        l.witnessRetention = 1;
        l.maxBindsPerPublication = 64;
        l.maxBodyBytesPerPublication = 16_384;
        l.maxFreshSlotsPerPublication = 600;
        l.maxReadIds = 64;
        l.maxReadCount = 256;
        l.floorFreshGas = _amsterdam() ? GLAMSTERDAM_FLOOR_FRESH_GAS : PRAGUE_FLOOR_FRESH_GAS;
        l.floorRewriteGas = _amsterdam() ? GLAMSTERDAM_FLOOR_REWRITE_GAS : PRAGUE_FLOOR_REWRITE_GAS;
        l.kernelTail = 20_000;
    }

    function _amsterdam() private view returns (bool) {
        return
            keccak256(bytes(VM.envOr("FOUNDRY_PROFILE", string("default"))))
                == keccak256("amsterdam");
    }

    /// The fee schedule the suites run under, a key of gas/model.json `profiles` and of test/vectors/floor-plan.json
    /// and gas-schedules.json `schedules`, by build target (`efs-target/Target.sol`, docs/design/compat-targets.md
    /// §2): the `shanghai` target runs under "shanghai"; the `prague` target under "prague", or "amsterdam" under
    /// `FOUNDRY_PROFILE=amsterdam` (the default target's bytes at Glamsterdam prices, as on main). Only the three pairs
    /// prague/prague, prague/amsterdam and shanghai/shanghai exist; anything else is refused. Shanghai's storage
    /// prices are Prague's, so `s1Limits()` is the same on both.
    function schedule() internal view returns (string memory) {
        bool shanghai = keccak256(bytes(Target.NAME)) == keccak256("shanghai");
        string memory evm = VM.getEvmVersion();
        if (shanghai) {
            require(!_amsterdam(), "KernelDeploy: shanghai/amsterdam is not a target/schedule pair");
            require(
                keccak256(bytes(evm)) == keccak256("shanghai"),
                "KernelDeploy: the shanghai target runs on shanghai"
            );
            return "shanghai";
        }
        if (_amsterdam()) return "amsterdam";
        require(
            keccak256(bytes(evm)) == keccak256("prague"),
            "KernelDeploy: the prague target runs on prague"
        );
        return "prague";
    }

    /// The (target, schedule) pair the suites run under, "<target>/<schedule>": the key of every per-pair figure in
    /// gas/model.json and test/vectors/floor-plan.json (efs/vectors/floor-plan/2).
    function pair() internal view returns (string memory) {
        return string.concat(Target.NAME, "/", schedule());
    }

    /// The JSON path of this pair's block in test/vectors/floor-plan.json, `.schedules['<target>/<schedule>']` (the key
    /// holds a slash, so it is quoted).
    function planPath() internal view returns (string memory) {
        return string.concat(".schedules['", pair(), "']");
    }

    /// Deploys everything and initializes the proxy; `controller` becomes the ProxyAdmin owner and the
    /// realm's controller; `registry` is recorded in the realm. Writes stay disabled until `activate`.
    /// The four implementations only (ingress, apply, control, core); the proxy is someone else's (RealmGenesis).
    function deployImplementations() internal returns (Kernel memory k) {
        k.ingress = new LedgerIngress(address(0));
        k.applyDelegate = new LedgerApply();
        k.control = new LedgerControl(address(k.ingress), address(k.applyDelegate), bytes32(0));
        k.implementation = new LedgerCore(
            address(k.ingress), address(k.applyDelegate), address(k.control), HOT_ABI_ID
        );
    }

    function deploy(address controller, address registry, bytes32 realmSalt)
        internal
        returns (Kernel memory k)
    {
        k.ingress = new LedgerIngress(address(0));
        k.applyDelegate = new LedgerApply();
        k.control = new LedgerControl(address(k.ingress), address(k.applyDelegate), bytes32(0));
        k.implementation = new LedgerCore(
            address(k.ingress), address(k.applyDelegate), address(k.control), HOT_ABI_ID
        );
        RealmInit memory init = RealmInit({
            realmSalt: realmSalt,
            controller: controller,
            registry: registry,
            readerDirectory: address(0),
            executionProfileId: 1,
            limits: s1Limits()
        });
        k.proxy = address(
            new TransparentUpgradeableProxy(
                address(k.implementation),
                controller,
                abi.encodeCall(ILedgerControl.initialize, (init))
            )
        );
    }

    /// The genesis set (revision 1) for a registry whose `implementation()` is `registryImpl` and an index
    /// whose `manifestHash()` is `manifestHash`; `expectedExecutionSet` is filled in.
    function genesisSet(
        Kernel memory k,
        address controller,
        address registryImpl,
        address index,
        bytes32 manifestHash
    ) internal view returns (ActivationSet memory set) {
        return genesisSet(k, controller, controller, registryImpl, index, manifestHash);
    }

    /// As above with an explicit controller owner (a RealmController's `owner()`).
    function genesisSet(
        Kernel memory k,
        address controller,
        address controllerOwner,
        address registryImpl,
        address index,
        bytes32 manifestHash
    ) internal view returns (ActivationSet memory set) {
        set.revision = 1;
        set.components = ComponentSet({
            ledgerImpl: address(k.implementation),
            ledgerImplCodehash: address(k.implementation).codehash,
            registryImpl: registryImpl,
            registryImplCodehash: registryImpl.codehash,
            index: index,
            indexCodehash: index.codehash,
            indexManifestHash: manifestHash,
            ingress: address(k.ingress),
            ingressCodehash: address(k.ingress).codehash,
            applyDelegate: address(k.applyDelegate),
            applyCodehash: address(k.applyDelegate).codehash,
            controller: controller,
            controllerCodehash: controller.codehash,
            controllerOwner: controllerOwner,
            steward: address(0),
            verifierProfilesRoot: bytes32(0)
        });
        set.layoutId = Layout.LAYOUT_ID;
        set.executionProfileId = 1;
        set.capabilities = 0;
        set.acceptedChainId = uint64(block.chainid);
        set.limits = s1Limits();
        set.dependencyRoot = bytes32(0);
        set.noticePrincipal = bytes32(0);
        set.migrationScope = new bytes32[](0);
        set.migration = "";
        set.expectedExecutionSet = ExecutionSets.executionSet(set, k.proxy);
    }
}
