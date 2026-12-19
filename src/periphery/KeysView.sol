// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Keys} from "../lib/Keys.sol";
import {FamilyId, PostingKey, TypeId} from "../interfaces/Actions.sol";
import {IKeysView} from "../interfaces/IKeysView.sol";
import {E_RESERVED} from "../interfaces/Errors.sol";

/// @title KeysView — the pure identity derivations as an on-chain view (design §5.8)
/// @notice Stateless and immutable; outside the execution set. Every function is `Keys` verbatim.
contract KeysView is IKeysView {
    function recordId(bytes32 typeId, bytes32 bodyHash) external pure returns (bytes32) {
        return Keys.recordFromHash(typeId, bodyHash);
    }

    function subjectId(bytes32 principalId, bytes32 salt) external pure returns (bytes32) {
        return Keys.subject(principalId, salt);
    }

    function positionKey(bytes32 purpose, bytes32 subject, bytes32 role)
        external
        pure
        returns (bytes32)
    {
        return Keys.position(purpose, subject, role);
    }

    function bindingKey(bytes32 principalId, bytes32 position) external pure returns (bytes32) {
        return Keys.binding(principalId, position);
    }

    function scopeKey(bytes32 principalId, bytes32 purpose, bytes32 subject)
        external
        pure
        returns (bytes32)
    {
        return Keys.scope(principalId, purpose, subject);
    }

    function roleScopeKey(bytes32 principalId, bytes32 purpose, bytes32 role)
        external
        pure
        returns (bytes32)
    {
        return Keys.roleScope(principalId, purpose, role);
    }

    function postingKey(FamilyId family, TypeId typeId, uint8 ordinal, bytes32 value)
        external
        pure
        returns (PostingKey)
    {
        return PostingKey.wrap(Keys.posting(TypeId.unwrap(typeId), _kindOf(family), ordinal, value));
    }

    function typeIdOf(bytes32 shape, bytes32[] calldata refTypes, bytes32 ruleId)
        external
        pure
        returns (bytes32)
    {
        return Keys.typeId(shape, refTypes, ruleId);
    }

    /// The §10.2 kind number of a family id (`FamilyEntry.kind`, as `IndexReads` declares it), by the family's whole
    /// id; reverts for any other id. One line per family and no table to count: `test/periphery/KeysView.t.sol`
    /// holds this to every family of `test/vectors/ids.json` and to the kinds a real `IndexReads` declares.
    function _kindOf(FamilyId family) private pure returns (uint8) {
        bytes32 id = FamilyId.unwrap(family);
        if (id == keccak256("efs/family/by-type/1")) return 1;
        if (id == keccak256("efs/family/by-author/1")) return 4;
        if (id == keccak256("efs/family/backlink/1")) return 5;
        if (id == keccak256("efs/family/place/1")) return 6;
        if (id == keccak256("efs/family/place-below/1")) return 7;
        if (id == keccak256("efs/family/history/1")) return 8;
        if (id == keccak256("efs/family/scope/1")) return 10;
        if (id == keccak256("efs/family/reference-position/1")) return 11;
        if (id == keccak256("efs/family/by-record/1")) return 12;
        if (id == keccak256("efs/family/unique-by-type/1")) return 13;
        if (id == keccak256("efs/family/scalar/1")) return 14;
        if (id == keccak256("efs/family/digest/1")) return 15;
        if (id == keccak256("efs/family/role-scope/1")) return 16;
        if (id == keccak256("efs/family/roster/1")) return 17;
        if (id == keccak256("efs/family/live-scope/1")) return 18;
        if (id == keccak256("efs/family/scope-below/1")) return 19;
        if (id == keccak256("efs/family/position-authors/1")) return 20;
        if (id == keccak256("efs/family/role-places/1")) return 21;
        if (id == keccak256("efs/family/head-authors/1")) return 22;
        revert E_RESERVED(20, uint256(id));
    }
}
