// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {IEligibility} from "../IEligibility.sol";

/// @dev The two reads of Humanode's `BiomapperLog` this gate needs
///      (https://github.com/humanode-network/biomapper-sdk, core/IBiomapperLogRead.sol).
interface IBiomapperLog {
    function generationsHead() external view returns (uint256);
    function generationBiomapping(address account, uint256 generationPtr) external view returns (uint256);
}

/// @title BiomapperGate: eligible means "a unique human in one named Biomapper generation"
/// @notice Within one generation Humanode's Biomapper maps one person to one address. The scope of a poll is that
///         generation's pointer (the block it began in), so a poll counts in one generation only. A new generation
///         does not change who is eligible in an old one, and nobody new can join an old one.
/// @dev No owner and no upgrade: the only state is the `BiomapperLog` address, fixed at deployment.
contract BiomapperGate is IEligibility {
    /// @notice What kind of gate this is. A courtesy: a reader should trust a gate by its address and code hash.
    string public constant KIND = "efs.gate.biomapper/1";
    /// @notice Humanode's `BiomapperLog` on this chain.
    address public immutable BIOMAPPER_LOG;

    /// @notice The address given at deployment holds no code.
    error NoCode(address biomapperLog);

    constructor(address biomapperLog) {
        if (biomapperLog.code.length == 0) revert NoCode(biomapperLog);
        BIOMAPPER_LOG = biomapperLog;
    }

    /// @inheritdoc IEligibility
    /// @dev `scope` is the generation pointer as a number. Zero names no generation and is never eligible, so a poll
    ///      cannot mean "whatever generation is current": that would let one person count once per generation.
    function eligible(address account, bytes32 scope) external view returns (bool) {
        uint256 generation = uint256(scope);
        if (generation == 0) return false;
        return IBiomapperLog(BIOMAPPER_LOG).generationBiomapping(account, generation) != 0;
    }

    /// @notice The scope a poll made now should name: the current generation's pointer.
    function currentScope() external view returns (bytes32) {
        return bytes32(IBiomapperLog(BIOMAPPER_LOG).generationsHead());
    }
}
