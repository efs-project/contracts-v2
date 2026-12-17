// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {TopicReadersBase} from "../readers/TopicReadersBase.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {Action, FamilyId, Native, TypeId} from "../../src/interfaces/Actions.sol";
import {Coverage} from "../../src/interfaces/Results.sol";
import {ILedgerCommitments} from "../../src/interfaces/ILedgerCommitments.sol";
import {LockCheck} from "../harness/LockCheck.sol";

/// @notice The measuring helpers of the price suites (`docs/design/all-authors-prices.md`): every write is one
///         `execute` from a cold Realm (every account the publication can touch cooled, storage included), measured
///         as a transaction of its own (forge's isolate mode, on in this repository's profiles, runs a test's
///         state-changing call as one, and charges the caller its gas: the 21,000 base, the calldata and the cold
///         accesses included; `WordPricesTest.test_what_a_figure_includes` measures a call that does nothing at
///         26,248); every read is one call or one fixed
///         sequence of calls from the same cold state. The expectations of a write are read before the cooling, so
///         they are not part of the figure.
abstract contract PricesBase is TopicReadersBase {
    function _coolAll() internal {
        _cool();
        vm.cool(address(r.k.applyDelegate));
        vm.cool(address(r.k.control));
        vm.cool(address(r.registryImpl));
        vm.cool(address(r.store));
        vm.cool(address(validator));
        vm.cool(refuseAll);
    }

    /// One publication by `author`, both expectations bound, measured from a cold Realm.
    function _gas(address author, Action[] memory a, bytes[] memory b)
        internal
        returns (uint256 g)
    {
        bytes32 principal = _pid(author);
        Native memory c;
        (c.nonce,) = r.hot.nonceOf(principal);
        c.expectedPrincipal = principal;
        c.expectedExecutionSet = r.hot.executionSet();
        c.expectedAcceptanceProfile =
            ILedgerCommitments(r.hot.ingress()).acceptanceProfileOf(address(r.ledger), a);
        _coolAll();
        if (author != address(this)) vm.prank(author, author);
        g = gasleft();
        r.ledger.execute(a, b, c, "");
        g -= gasleft();
        LockCheck.assertClear(address(r.ledger));
    }

    function _gas1(address author, Action memory x) internal returns (uint256) {
        return _gas(author, _one(x), new bytes[](1));
    }

    /// A raw slice of up to `n` entries of a list through the index's posting read, with its coverage.
    function _slice(bytes32 family, bytes32 typeId, bytes32 value, uint16 n)
        internal
        view
        returns (Coverage c, uint64[] memory e)
    {
        (c, e,) = r.g.index
        .postingSliceOf(FamilyId.wrap(family), TypeId.wrap(typeId), 0, value, 0, n);
    }

    function _headOf(bytes32 family, bytes32 typeId, bytes32 value)
        internal
        view
        returns (Coverage c, uint64 count, uint64 live)
    {
        (c, count, live,,) =
            r.g.index.postingHeadOf(FamilyId.wrap(family), TypeId.wrap(typeId), 0, value);
    }

    function _binding(address who, bytes32 purpose, bytes32 subject, bytes32 role)
        internal
        view
        returns (bytes32)
    {
        return Keys.binding(_pid(who), Keys.position(purpose, subject, role));
    }

    function _state(address who, bytes32 purpose, bytes32 subject, bytes32 role)
        internal
        view
        returns (uint8 state)
    {
        (state,,,,,,,) = r.hot.head(_binding(who, purpose, subject, role));
    }
}
