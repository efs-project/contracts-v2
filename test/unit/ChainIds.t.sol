// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Test} from "forge-std/Test.sol";
import {ChainIds} from "../../src/lib/ChainIds.sol";
import {E_RESERVED} from "../../src/interfaces/Errors.sol";

contract ChainIdsProbe {
    function fit64(uint256 id) external pure returns (uint64) {
        return ChainIds.fit64(id);
    }
}

/// @notice A chain id is kept in 64 bits whole, or refused (issue 46). Genesis uses this for the three places that
///         keep the id. The test EVM's own chain id is 64 bits wide, so no test can run a genesis on a wider one:
///         the helper is held to a wide value here, and its use at genesis is one line of `LedgerControl.initialize`.
contract ChainIdsTest is Test {
    ChainIdsProbe internal probe = new ChainIdsProbe();

    function test_an_id_that_fits_is_kept_whole() public view {
        assertEq(probe.fit64(0), 0);
        assertEq(probe.fit64(1), 1);
        assertEq(probe.fit64(31337), 31337);
        assertEq(probe.fit64(type(uint64).max), type(uint64).max);
    }

    function test_an_id_one_past_64_bits_is_refused() public {
        uint256 wide = uint256(type(uint64).max) + 1;
        vm.expectRevert(abi.encodeWithSelector(E_RESERVED.selector, uint8(36), wide));
        probe.fit64(wide);
        // the id whose low 64 bits are another chain's id: a cast would have kept 31337
        wide = (uint256(1) << 64) | 31337;
        vm.expectRevert(abi.encodeWithSelector(E_RESERVED.selector, uint8(36), wide));
        probe.fit64(wide);
        vm.expectRevert(abi.encodeWithSelector(E_RESERVED.selector, uint8(36), type(uint256).max));
        probe.fit64(type(uint256).max);
    }

    function testFuzz_whole_or_refused(uint256 id) public {
        if (id > type(uint64).max) {
            vm.expectRevert(abi.encodeWithSelector(E_RESERVED.selector, uint8(36), id));
            probe.fit64(id);
        } else {
            assertEq(uint256(probe.fit64(id)), id);
        }
    }
}
