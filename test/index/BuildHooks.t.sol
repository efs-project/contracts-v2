// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {BuildModelBase} from "./BuildModel.t.sol";
import {BuildSteps} from "../harness/BuildSteps.sol";
import {KernelDeploy} from "../harness/KernelDeploy.sol";
import {IGeneration1} from "../harness/IndexDeploy.sol";
import {ActionKind, Purpose, ScopeKey} from "../../src/interfaces/Actions.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {Effect, Unit} from "../../src/interfaces/Index.sol";
import {IBitmapStore} from "../../src/interfaces/IBitmapStore.sol";
import {IIndexHook} from "../../src/interfaces/IIndexHook.sol";

/// Every fold hook call of every generation, in the order they come.
contract HookLog {
    mapping(address generation => bytes32[]) internal _calls;

    function add(address generation, bytes32 call) external {
        _calls[generation].push(call);
    }

    function callsOf(address generation) external view returns (bytes32[] memory) {
        return _calls[generation];
    }
}

/// A fold hook that records its unit, the effect, its references, the publication, and how often the effect's scope
/// list had been written by then: a hook runs right after its own leaf's fold, before the next leaf's.
contract RecordingHook is IIndexHook {
    HookLog internal immutable LOG;
    uint256 internal immutable UNIT;

    constructor(HookLog log, uint256 unit) {
        LOG = log;
        UNIT = unit;
    }

    function fold(Effect calldata e, bytes32[] calldata refs, uint64 publication)
        external
        returns (bytes4)
    {
        uint64 count;
        uint64 stamp;
        if (e.kind == ActionKind.BIND || e.kind == ActionKind.UNBIND) {
            ScopeKey scope = ScopeKey.wrap(Keys.scope(e.principalId, e.purpose, e.subject));
            (count,, stamp,,,) =
                IBitmapStore(IGeneration1(msg.sender).bitmapStore()).scopeHead(scope);
        }
        LOG.add(msg.sender, keccak256(abi.encode(UNIT, e, refs, publication, count, stamp)));
        return IIndexHook.fold.selector;
    }

    function validate(uint64, Effect[] calldata, bytes32[] calldata)
        external
        pure
        returns (bytes4)
    {
        return IIndexHook.validate.selector;
    }
}

/// @notice Fold hooks in a build that stops and goes on (docs INDEX-BUILD §3.6): two units' hooks, one for every action
///         and one for tags alone, are called once for each leaf folded whole, in the order of the live fold (leaf by
///         leaf, and for one leaf unit by unit), whatever the budget, with no call for a leaf whose topic walk is still
///         under way and none for resuming it.
contract BuildHooksTest is BuildModelBase {
    HookLog internal hookLog;
    RecordingHook internal every;
    RecordingHook internal tagsOnly;

    function setUp() public override {
        hookLog = new HookLog();
        every = new RecordingHook(hookLog, 1);
        tagsOnly = new RecordingHook(hookLog, 2);
        super.setUp();
    }

    function _units() internal view override returns (Unit[] memory units) {
        Unit[] memory own = super._units();
        if (!passiveTopics) return own; // the Realm the history is first admitted to has no units
        units = new Unit[](own.length + 2);
        for (uint256 i; i < own.length; ++i) {
            units[i] = own[i];
        }
        units[own.length] = _hook(every, 0);
        units[own.length + 1] = _hook(tagsOnly, Purpose.TAG);
    }

    function _hook(RecordingHook h, bytes32 purpose) internal view returns (Unit memory) {
        return Unit({
            foldHook: address(h),
            foldCodehash: address(h).codehash,
            finalHook: address(0),
            finalCodehash: 0,
            familyIds: new bytes32[](0),
            purposeFilter: purpose,
            hotAbiId: KernelDeploy.HOT_ABI_ID,
            identity: keccak256(abi.encode("test/build-hooks/1", purpose))
        });
    }

    /// Calls recorded for `ix`, and that they are the first ones of the live index.
    function _prefixOfLive(IGeneration1 ix) internal view returns (uint256 n) {
        bytes32[] memory live = hookLog.callsOf(address(r.g.index));
        bytes32[] memory built = hookLog.callsOf(address(ix));
        n = built.length;
        assertLe(n, live.length);
        for (uint256 i; i < n; ++i) {
            assertEq(built[i], live[i], "a hook call out of place");
        }
    }

    /// Builds `ix` to the end, checking the calls after every step: `quiet` is how many steps called no hook (the whole
    /// budget went into one leaf's topic walk).
    function _build(IGeneration1 ix, uint32 budget)
        internal
        returns (uint256 calls, uint256 quiet)
    {
        uint256 before;
        while (true) {
            uint64 processed = ix.buildUnits(budget);
            ++calls;
            uint256 now_ = _prefixOfLive(ix);
            if (now_ == before) ++quiet;
            before = now_;
            (,, bool gapped) = ix.progress();
            if (processed == journal.length && !gapped) break;
        }
    }

    function test_hooks_run_once_per_leaf_in_live_order_whatever_the_budget() public {
        seed = 27;
        for (uint256 i; i < 70; ++i) {
            _publication();
        }
        uint256 total = hookLog.callsOf(address(r.g.index)).length;
        uint256 tags;
        for (uint256 i; i < journal.length; ++i) {
            if (journal[i].purpose == Purpose.TAG) ++tags;
        }
        assertGt(tags, 50);
        assertEq(
            total, journal.length + tags, "live: one call for every action, one more for a tag"
        );
        uint32[3] memory budgets = [uint32(1), 3, type(uint32).max];
        for (uint256 b; b < 3; ++b) {
            _candidate(true, true, "both fresh");
            IGeneration1 ix = builds[b].ix;
            (uint256 calls, uint256 quiet) = _build(ix, budgets[b]);
            assertEq(hookLog.callsOf(address(ix)).length, total, "every hook call, once");
            if (budgets[b] == 1) {
                assertGt(quiet, 50, "stops inside a walk call no hook");
                assertEq(calls, journal.length + quiet, "a unit folds a leaf or climbs a level");
            }
        }
    }
}
