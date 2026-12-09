// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {IEligibility} from "../IEligibility.sol";

/// @title TestGate: a gate for rehearsals. NOT a proof of personhood
/// @notice Anyone can make any account eligible in any scope. It exists so that a poll can be rehearsed with
///         made-up accounts. A poll that names this gate proves nothing about its voters.
contract TestGate is IEligibility {
    /// @notice What kind of gate this is. A courtesy: a reader should know this gate by its address and code hash.
    string public constant KIND = "efs.gate.TEST/1";
    /// @notice For a person reading the contract.
    string public constant WARNING =
        "TEST GATE. Anyone can make any account eligible. This is not a proof of personhood.";

    /// @notice scope => account => eligible.
    mapping(bytes32 => mapping(address => bool)) public allowed;

    /// @notice `by` made `account` eligible in `scope`.
    event Allowed(bytes32 indexed scope, address indexed account, address by);

    /// @notice Make `account` eligible in `scope`. Open to everyone.
    function allow(bytes32 scope, address account) external {
        allowed[scope][account] = true;
        emit Allowed(scope, account, msg.sender);
    }

    /// @inheritdoc IEligibility
    function eligible(address account, bytes32 scope) external view returns (bool) {
        return allowed[scope][account];
    }
}
