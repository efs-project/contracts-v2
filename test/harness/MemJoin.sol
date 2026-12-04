// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Mem} from "../../src/lib/Mem.sol";

/// @notice The suites' one way to build initcode with constructor arguments, as `IndexDeployer` does: it writes
///         `init ‖ encoded[32:]` into `code`, whose length the caller has set to `init.length + encoded.length - 32`
///         (`encoded` is `abi.encode(struct)`: its leading offset word dropped, it is the constructor's argument
///         encoding). `MCOPY` stood here before the Shanghai port (docs/SHANGHAI-PORT.md).
library MemJoin {
    function into(bytes memory code, bytes memory init, bytes memory encoded) internal pure {
        uint256 dst;
        uint256 initAt;
        uint256 argsAt;
        assembly ("memory-safe") {
            dst := add(code, 32)
            initAt := add(init, 32)
            argsAt := add(encoded, 64)
        }
        // the caller's `code` is a new allocation, above all of `init` and of `encoded`: no overlap
        Mem.copy(dst, initAt, init.length);
        Mem.copy(dst + init.length, argsAt, encoded.length - 32);
    }
}
