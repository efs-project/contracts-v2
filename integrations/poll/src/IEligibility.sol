// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

/// @title IEligibility: a gate that says whether an account may vote
/// @notice The poll counter knows nothing about who is eligible. It asks a gate, named by the poll, with the poll's
///         own `scope`. A gate can be a proof of personhood, a list, a token balance or anything else.
interface IEligibility {
    /// @notice True if `account` may act in `scope` now.
    /// @dev The counter calls this with STATICCALL: an implementation that writes state makes every vote revert.
    /// @param account The account that wants to vote.
    /// @param scope The gate's own word, fixed by the poll. For a Biomapper gate it is the generation pointer.
    function eligible(address account, bytes32 scope) external view returns (bool);
}
