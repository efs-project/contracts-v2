// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Test, Vm, console2} from "forge-std/Test.sol";
import {LedgerStub} from "../harness/doubles/LedgerStub.sol";
import {IGeneration1, IndexDeploy} from "../harness/IndexDeploy.sol";
import {IndexDoubleDefaults} from "../harness/doubles/IndexDoubles.sol";
import {IndexDeployer} from "../../src/control/IndexDeployer.sol";
import {IndexPlan} from "../harness/IndexPlan.sol";
import {PostingStore} from "../../src/index/PostingStore.sol";
import {BitmapStore} from "../../src/index/BitmapStore.sol";
import {RealmIndex} from "../../src/index/RealmIndex.sol";
import {IndexReads} from "../../src/index/IndexReads.sol";
import {DigestSpec, Unit} from "../../src/interfaces/Index.sol";
import {E_DEPLOYER} from "../../src/interfaces/Errors.sol";

/// A real posting store whose creation calls out to whatever sits at `HOOK`: the suite puts a contract there that
/// calls back into the deployer.
contract CallingStore is PostingStore {
    address internal constant HOOK = address(0xC0FFEE);

    constructor(address ledger_, address initialWriter_, bytes32[] memory families)
        PostingStore(ledger_, initialWriter_, families)
    {
        Again(HOOK).poke();
    }
}

/// Calls `step` on the deployer once, from inside a creation that deployer is making, and keeps what came back.
contract Again {
    IndexDeployer public d;
    IndexDeployer.Plan internal plan;
    bytes internal code;
    bool public entered;
    bool public took;
    bytes public refusal;

    function arm(IndexDeployer d_, IndexDeployer.Plan memory plan_, bytes memory code_) external {
        d = d_;
        plan = plan_;
        code = code_;
    }

    function poke() external {
        if (entered) return;
        entered = true;
        try d.step(plan, code) {
            took = true;
        } catch (bytes memory e) {
            refusal = e;
        }
    }
}

/// @notice A later generation created together with its fresh stores by one contract's nonces (design §10.1), one
///         creation per call: the stores name the nonce-predicted generation as INITIAL_WRITER, the generation
///         names the stores, every prediction is asserted, the plan and every creation code are pinned by hash,
///         the steps come in one order, and a step after the last reverts.
contract IndexDeployerTest is Test {
    LedgerStub internal ledger;
    bytes32 internal constant HOT =
        0x79a1dd51f600e8d16b964d895a4b415cde8c0a3ba9abe66846842a2f12cbcce0;

    function setUp() public {
        ledger = new LedgerStub();
    }

    function _plan(bool freshPosting, bool freshBitmap, address posting, address bitmap)
        internal
        pure
        returns (IndexPlan.Full memory p)
    {
        p.hotAbiId = HOT;
        p.decoder = address(0);
        if (freshPosting) p.postingInitcode = type(PostingStore).creationCode;
        p.postingFamilies = IndexDeploy.postingFamilies();
        p.posting = posting;
        if (freshBitmap) p.bitmapInitcode = type(BitmapStore).creationCode;
        p.bitmapFamilies = IndexDeploy.bitmapFamilies();
        p.bitmap = bitmap;
        p.readsInitcode = type(IndexReads).creationCode;
        p.generationInitcode = type(RealmIndex).creationCode;
        p.units = new Unit[](0);
        p.specs = new DigestSpec[](0);
        p.work = IndexDoubleDefaults.workModel();
    }

    /// The address this deployer's `nonce`-th creation gets.
    function _at(IndexDeployer d, uint8 nonce) internal pure returns (address) {
        return vm.computeCreateAddress(address(d), nonce);
    }

    function _refused(uint8 code) internal {
        vm.expectRevert(abi.encodeWithSelector(E_DEPLOYER.selector, code));
    }

    function testFreshStoresNameThePredictedGeneration() public {
        IndexPlan.Full memory plan = _plan(true, true, address(0), address(0));
        IndexDeployer d = IndexPlan.create(address(ledger), plan);
        IndexDeployer.Plan memory pinned = IndexPlan.head(plan);
        assertEq(d.planHash(pinned), d.PLAN_HASH());
        address predicted = d.predictGeneration(pinned);
        assertEq(predicted, _at(d, 4), "two stores and the reads contract come first");

        // four steps, each its own call, each by anyone
        assertEq(d.pending(pinned), d.STEP_POSTING());
        vm.prank(address(0xCAFE));
        assertEq(d.step(pinned, plan.postingInitcode), _at(d, 1));
        assertEq(d.postingStore(), _at(d, 1));
        assertEq(d.generation(), address(0), "nothing is deployed until the last step");

        assertEq(d.pending(pinned), d.STEP_BITMAP());
        vm.prank(address(0xBEEF));
        assertEq(d.step(pinned, plan.bitmapInitcode), _at(d, 2));

        assertEq(d.pending(pinned), d.STEP_READS());
        assertEq(d.step(pinned, plan.readsInitcode), _at(d, 3));
        assertEq(d.readsContract(), _at(d, 3));

        assertEq(d.pending(pinned), d.STEP_GENERATION());
        vm.expectEmit(true, false, false, true, address(d));
        emit IndexDeployer.IndexDeployed(predicted, _at(d, 1), _at(d, 2), _at(d, 3));
        address gen = d.step(pinned, plan.generationInitcode);
        assertEq(gen, predicted);
        assertEq(d.generation(), gen);
        assertEq(d.pending(pinned), d.STEP_NONE());

        PostingStore ps = PostingStore(d.postingStore());
        BitmapStore bs = BitmapStore(d.bitmapStore());
        assertEq(ps.initialWriter(), gen, "the fresh store names the generation before it exists");
        assertEq(bs.initialWriter(), gen);
        assertEq(ps.ledger(), address(ledger));
        assertFalse(ps.attached());
        assertEq(ps.familyIds().length, 16);
        assertEq(bs.familyIds().length, 3);
        IGeneration1 ix = IGeneration1(gen);
        assertEq(ix.postingStore(), address(ps));
        assertEq(ix.bitmapStore(), address(bs));
        assertEq(ix.READS(), d.readsContract());
        assertEq(ix.ledger(), address(ledger));
        assertEq(ix.replayReadiness().hotAbiId, HOT);
        assertEq(ix.replayReadiness().families.length, 19);

        // every step is taken: any further step is refused, whatever it carries
        _refused(0);
        d.step(pinned, plan.generationInitcode);
        _refused(0);
        d.step(IndexPlan.head(_plan(false, true, address(1), address(0))), "");
    }

    function testRePinnedStoresAreReusedAndThePlanIsPinned() public {
        IndexDeploy.Gen1 memory g1 = IndexDeploy.deploy(address(ledger), HOT);
        IndexPlan.Full memory plan = _plan(false, true, address(g1.posting), address(0));
        IndexDeployer d = IndexPlan.create(address(ledger), plan);
        IndexDeployer.Plan memory pinned = IndexPlan.head(plan);
        IndexPlan.Full memory other = _plan(true, true, address(0), address(0));
        _refused(1);
        d.step(IndexPlan.head(other), other.postingInitcode);

        // the carried posting store is no step: the bitmap store is the first creation
        assertEq(d.pending(pinned), d.STEP_BITMAP());
        assertEq(d.predictGeneration(pinned), _at(d, 3));
        assertEq(d.step(pinned, plan.bitmapInitcode), _at(d, 1));
        assertEq(d.step(pinned, plan.readsInitcode), _at(d, 2));
        address gen = d.step(pinned, plan.generationInitcode);
        assertEq(gen, d.predictGeneration(pinned));
        assertEq(IGeneration1(gen).postingStore(), address(g1.posting), "re-pinned, not recreated");
        assertEq(d.postingStore(), address(g1.posting));
        assertTrue(d.bitmapStore() != address(g1.bitmap));
        assertEq(BitmapStore(d.bitmapStore()).initialWriter(), gen);
    }

    /// Both stores carried: the reads contract and the generation are the only creations.
    function testAPlanThatCarriesBothStoresHasTwoSteps() public {
        IndexDeploy.Gen1 memory g1 = IndexDeploy.deploy(address(ledger), HOT);
        IndexPlan.Full memory plan = _plan(false, false, address(g1.posting), address(g1.bitmap));
        IndexDeployer d = IndexPlan.create(address(ledger), plan);
        IndexDeployer.Plan memory pinned = IndexPlan.head(plan);
        assertEq(d.pending(pinned), d.STEP_READS());
        assertEq(d.predictGeneration(pinned), _at(d, 2));
        assertEq(d.step(pinned, plan.readsInitcode), _at(d, 1));
        assertEq(d.postingStore(), address(g1.posting));
        assertEq(d.bitmapStore(), address(g1.bitmap));
        assertEq(d.step(pinned, plan.generationInitcode), _at(d, 2));
        assertEq(IGeneration1(d.generation()).bitmapStore(), address(g1.bitmap));
    }

    /// A step takes only the creation code the plan names for it: not other bytes, not another step's code.
    function testEveryStepTakesOnlyItsOwnCreationCode() public {
        IndexPlan.Full memory plan = _plan(true, true, address(0), address(0));
        IndexDeployer d = IndexPlan.create(address(ledger), plan);
        IndexDeployer.Plan memory pinned = IndexPlan.head(plan);
        for (uint8 s; s < 4; ++s) {
            assertEq(d.pending(pinned), s);
            // one byte more
            _refused(5);
            d.step(pinned, bytes.concat(IndexPlan.code(plan, s), hex"00"));
            // nothing
            _refused(5);
            d.step(pinned, "");
            // every other step's code, in or out of order
            for (uint8 o; o < 4; ++o) {
                if (o == s) continue;
                _refused(5);
                d.step(pinned, IndexPlan.code(plan, o));
            }
            assertEq(d.pending(pinned), s, "a refused step takes nothing");
            d.step(pinned, IndexPlan.code(plan, s));
        }
        assertEq(d.generation(), d.predictGeneration(pinned));
    }

    /// A creation that calls back into `step` gets nowhere: the nested step is the one in progress again, its
    /// creation takes the next nonce and misses its address, and the nested call reverts with its nonce. The plan
    /// then finishes at every predicted address.
    function testACreationThatCallsBackTakesNoStep() public {
        IndexPlan.Full memory plan = _plan(true, true, address(0), address(0));
        plan.postingInitcode = type(CallingStore).creationCode;
        IndexDeployer d = IndexPlan.create(address(ledger), plan);
        IndexDeployer.Plan memory pinned = IndexPlan.head(plan);
        vm.etch(address(0xC0FFEE), address(new Again()).code);
        Again again = Again(address(0xC0FFEE));
        again.arm(d, pinned, plan.postingInitcode);

        assertEq(d.step(pinned, plan.postingInitcode), _at(d, 1));
        assertTrue(again.entered());
        assertFalse(again.took());
        assertEq(again.refusal(), abi.encodeWithSelector(E_DEPLOYER.selector, uint8(2)));
        assertEq(_at(d, 2).code.length, 0, "the nested creation is undone");
        assertEq(d.pending(pinned), d.STEP_BITMAP());

        assertEq(IndexPlan.run(d, plan), _at(d, 4));
        assertEq(d.bitmapStore(), _at(d, 2));
        assertEq(d.readsContract(), _at(d, 3));
    }

    /// EIP-7825's cap on what one transaction may use (execution gas, where a schedule counts state gas apart).
    uint256 internal constant TX_CAP = 1 << 24;

    /// Each step can be sent as one transaction, on every schedule (a stub ledger, no units, no digest specs; the
    /// rehearsal of tools/test/efs-upgrade.test.mjs measures a real Realm's).
    ///
    /// What is held to the cap is the transaction's execution gas: the 21,000 base, the calldata (16 gas a nonzero
    /// byte, 4 a zero byte: the creation code is the calldata) and the execution gas of the call, which is the
    /// creation and the constructor. The bound is the line tools/README.md quotes for these steps: gas x 21 <=
    /// 2^24 x 20, so 15,978,300. It is stricter than what the tools and the SDK refuse at today (the bare cap;
    /// tools/RELEASE.md section 15 queues one rule for both).
    ///
    /// State gas is logged and not held to the cap. On prague and shanghai there is none: the code deposit (200 gas
    /// a byte) is execution gas and is in the bound. On a schedule with EIP-8037 (amsterdam) the new account and the
    /// code deposit (1,530 gas a byte) are state gas: a transaction pays them from its reservoir, the part of its
    /// gas limit above 2^24, and the cap counts execution gas only (docs/GAS-SCHEDULES.md, "What counts against the
    /// 2^24 cap"; tools/efs-deploy.mjs `gasLimitFor` sizes a limit that way). A 24,576-byte contract is 37.6 million of state gas there, so a bound on the sum would refuse a
    /// step that a chain accepts. `vm.lastFrameGas` reports the two apart; a difference of `gasleft()` would not
    /// (this profile draws state gas from the call's own gas, foundry.toml).
    function testEachStepFitsOneTransaction() public {
        IndexPlan.Full memory plan = _plan(true, true, address(0), address(0));
        IndexDeployer d = IndexPlan.create(address(ledger), plan);
        IndexDeployer.Plan memory pinned = IndexPlan.head(plan);
        string[4] memory names = ["posting store", "bitmap store", "reads contract", "generation"];
        for (uint8 s; s < 4; ++s) {
            bytes memory code = IndexPlan.code(plan, s);
            address made = d.step(pinned, code);
            Vm.Gas memory frame = vm.lastFrameGas(); // read before any other call (a log is one)
            uint256 execution =
                21_000 + _calldataGas(abi.encodeCall(d.step, (pinned, code))) + frame.gasTotalUsed;
            console2.log(names[s], "creation code bytes", code.length);
            console2.log(
                "  runtime bytes", made.code.length, "execution gas of the transaction", execution
            );
            console2.log("  state gas (0 where the schedule has none)", frame.gasStateUsed);
            // the field is signed: negative when a frame undoes state made earlier in its transaction
            assertGe(frame.gasStateUsed, int64(0), "a creation undoes no state");
            assertLe(execution * 21, TX_CAP * 20, names[s]);
        }
    }

    /// The calldata part of a transaction's intrinsic gas: 16 a nonzero byte, 4 a zero byte, on every schedule
    /// here (the EIP-7623 floor is a separate condition and far under a creation's execution gas).
    function _calldataGas(bytes memory data) internal pure returns (uint256 gas) {
        for (uint256 i; i < data.length; ++i) {
            gas += data[i] == 0 ? 4 : 16;
        }
    }
}
