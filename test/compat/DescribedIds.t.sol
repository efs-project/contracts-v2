// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {DescribedRealm} from "../harness/doubles/DescribedRealm.sol";
import {Descriptors} from "../harness/Descriptors.sol";
import {AcceptAll} from "../harness/doubles/Acceptors.sol";
import {DescribedCodec} from "../../src/types/DescribedCodec.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {TypeInfo} from "../../src/interfaces/ITypeRegistry.sol";

/// @notice Described-Type ids are the same on every build target (docs/design/compat-targets.md §4,
///         compat/id-code.json): a STRUCTURAL or CUSTOM Type id carries the wrapper's runtime code hash
///         (`TypeRegistry.registerDescribed`: `w.codehash == h.ruleCodehash`, and the descriptor names it), and a CUSTOM
///         descriptor also carries its predicate's code hash. This suite registers one Type of each grade from fixed
///         descriptors with a fixed test key, through the real registry and the real wrapper, and checks every id
///         against the numbers below. It runs unchanged on every build target (the default profile and shanghai).
///
///         It does not run under the `amsterdam` profile. That profile is a pricing harness, not a target: it
///         recompiles everything with solc's experimental amsterdam setting, which gives the wrapper other bytes
///         (6,625 against 6,611), and foundry.toml forbids shipping or measuring sizes from it. Sepolia's pair is
///         prague/amsterdam: prague bytes under amsterdam prices, so its ids are the default profile's. If amsterdam
///         ever becomes a build target, the rule in compat/id-code.json already says which bytes enter an id: the
///         ones built at the oldest target.
contract DescribedIdsTest is DescribedRealm {
    using Descriptors for Descriptors.Params;

    // ---- PINNED: measured on the prague and shanghai targets (2026-12-18, equal on both). They are what make this a
    // two-target test: every profile's run asserts these same numbers, so a target that gives another value fails here.
    /// `DescribedTypeRule`'s runtime code hash (wrapper version 1).
    bytes32 internal constant WRAPPER_CODEHASH =
        0x9cfbfeaa8ef1336fb6706f24ccf9205c392d6c32a5c16d41a854cef1141c3ed0;
    /// The CUSTOM Type's predicate, `AcceptAll` (no byte copies in it): its runtime code hash, the descriptor's auxHash.
    bytes32 internal constant CUSTOM_CODEHASH =
        0x3124ad00321cab9a37066d4d2b0768d84fdaa43796d6510786cd059298c8c289;
    bytes32 internal constant STRUCTURAL_TYPE_ID =
        0x84817df724b57dfe80f8ce5ea68daf1a2076bfb60b913e0bf52c8437ad561a95;
    bytes32 internal constant CUSTOM_TYPE_ID =
        0xd8b9e3d351ac188fbb280e6aa10545803e3518dae621f9c2a0e0f53c2ba7578c;
    bytes32 internal constant STRUCTURAL_RECORD_ID =
        0x70d816a9ddf69254a9de17cc5db3baada95506841137535be6ade35ac20b8903;
    bytes32 internal constant CUSTOM_RECORD_ID =
        0x8e276c6144f105024cab15132e0a862ed313c176927bdf347e02249d44114236;
    /// keccak256 of each declaration signature: the same key over the same chain-free digest gives the same bytes.
    bytes32 internal constant STRUCTURAL_DECLARATION_SIG_HASH =
        0xde725b9871654d8389796dd5ae82ed6fe7bb54618536d5c1849d64ddc241a25e;
    bytes32 internal constant CUSTOM_DECLARATION_SIG_HASH =
        0x0f61098bde68b9697bbccdddba93c7eb5fe7cf8ab48911c35e5b9fa3755ff0ff;
    // -------------------------------------------------------------------------------------------------------------------

    /// One TEXT_LF field of 1..1024 bytes; the body is its length-prefixed text, "hi".
    bytes internal constant BODY = hex"00026869";

    function _descriptor(uint8 grade, bytes32 customHash, string memory namespace)
        internal
        view
        returns (bytes memory)
    {
        Descriptors.Params memory p =
            Descriptors.defaults(grade, key, address(rule).codehash, customHash);
        p.namespace = keccak256(bytes(namespace));
        p.fields = _f(1, DescribedCodec.KIND_TEXT_LF, 0, 0, 1, 1024, 0);
        p.fieldCount = 1;
        return p.encode();
    }

    function test_described_ids_are_the_pinned_values_on_every_target() public {
        if (
            keccak256(bytes(vm.envOr("FOUNDRY_PROFILE", string("default"))))
                == keccak256("amsterdam")
        ) {
            vm.skip(
                true,
                "the amsterdam profile is a pricing harness with its own bytes, not a build target"
            );
        }
        // the wrapper, activated as version 1 by the fixture (DescribedRealm._deployRealm)
        emit log_named_bytes32("wrapper codehash", address(rule).codehash);
        assertEq(address(rule).codehash, WRAPPER_CODEHASH, "the wrapper's runtime code hash");

        // STRUCTURAL: no predicate, no binding
        bytes memory sd = _descriptor(1, 0, "efs/test/described-ids/structural");
        (bytes32 st, bytes memory ssig) = _declare(a, sd);
        (bytes32 stGot,) = registry().registerDescribed(sd, ssig, address(0), "");
        emit log_named_bytes32("structural type id", st);
        emit log_named_bytes32("structural declaration sig hash", keccak256(ssig));
        assertEq(stGot, st, "the registry derives the id the suite derives");
        assertEq(st, STRUCTURAL_TYPE_ID, "the STRUCTURAL Type id");
        assertEq(
            keccak256(ssig), STRUCTURAL_DECLARATION_SIG_HASH, "the STRUCTURAL declaration signature"
        );
        (address dk,, bytes32 dsig) = registry().declaration(st);
        assertEq(dk, key);
        assertEq(dsig, STRUCTURAL_DECLARATION_SIG_HASH, "the stored declaration signature hash");

        // CUSTOM: the predicate's code hash is in the descriptor. The binding signature below is per chain BY DESIGN
        // (`BindingIds.authorizationId` takes the chain id and the registry's address) and is NOT part of the Type
        // id, so it is not pinned. Fixed vectors for both binding ids are in test/vectors/bindings.json.
        address predicate = address(new AcceptAll());
        emit log_named_bytes32("custom predicate codehash", predicate.codehash);
        assertEq(predicate.codehash, CUSTOM_CODEHASH, "the predicate's runtime code hash");
        bytes memory cd = _descriptor(2, predicate.codehash, "efs/test/described-ids/custom");
        (bytes32 ct, bytes memory csig) = _declare(a, cd);
        bytes memory bindingSig =
            _sign(PK, registry().bindingDigest(_authorizationId(a, ct, predicate)));
        (bytes32 ctGot,) = registry().registerDescribed(cd, csig, predicate, bindingSig);
        emit log_named_bytes32("custom type id", ct);
        emit log_named_bytes32("custom declaration sig hash", keccak256(csig));
        assertEq(ctGot, ct, "the registry derives the id the suite derives");
        assertEq(ct, CUSTOM_TYPE_ID, "the CUSTOM Type id");
        assertEq(keccak256(csig), CUSTOM_DECLARATION_SIG_HASH, "the CUSTOM declaration signature");
        TypeInfo memory info = registry().typeInfo(ct);
        assertEq(info.mandatory, address(rule), "the wrapper is the mandatory rule");
        assertEq(info.custom, predicate);

        // records: the key, and the id a real admission gives (DescribedRealm._publish runs the kernel and the index)
        emit log_named_bytes32("structural record id", Keys.record(st, BODY));
        emit log_named_bytes32("custom record id", Keys.record(ct, BODY));
        assertEq(Keys.record(st, BODY), STRUCTURAL_RECORD_ID, "the STRUCTURAL record key");
        assertEq(Keys.record(ct, BODY), CUSTOM_RECORD_ID, "the CUSTOM record key");
        assertEq(_publish(st, BODY), STRUCTURAL_RECORD_ID, "the admitted STRUCTURAL record");
        assertEq(_publish(ct, BODY), CUSTOM_RECORD_ID, "the admitted CUSTOM record");
    }
}
