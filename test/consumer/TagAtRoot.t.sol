// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {console2} from "forge-std/Test.sol";
import {PricesBase} from "./PricesBase.sol";
import {IndexDeploy} from "../harness/IndexDeploy.sol";
import {KernelDeploy} from "../harness/KernelDeploy.sol";
import {TopicsOnlyHook} from "../harness/TopicsOnlyHook.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {Action, Place, Purpose} from "../../src/interfaces/Actions.sol";
import {Coverage} from "../../src/interfaces/Results.sol";
import {Unit} from "../../src/interfaces/Index.sol";
import {MineRow, PlaceRow, TopicPageInfo} from "../../src/interfaces/Readers.sol";
import {E_INDEX_CALL} from "../../src/interfaces/Errors.sol";
import {E_FILES_FINAL} from "../../src/profiles/FilesProfile.sol";

/// @notice G1b: a TAG whose subject is the root (`Place.ROOT`, "/"). `FilesFinalValidator` refuses it (code 9:
///         the subject is neither a home nor a registered topic); this suite prices it and reads every list it
///         touches on a Realm whose index keeps the topic lists under a final hook that judges nothing
///         (`TopicsOnlyHook`), so the only difference from the release is the missing law.
///         Workload: Alice and Bob have each published once; the things are created subjects of this contract; each
///         measured tag is a first tag at a fresh position, from a cold Realm (`PricesBase._gas`).
contract TagAtRootTest is PricesBase {
    bytes32 internal word;
    bytes32 internal warm; // a word page for the unmeasured first tags
    bytes32 internal child;
    bytes32[] internal xs;
    TopicsOnlyHook internal hook;

    function _gen1(address ledger) internal override returns (IndexDeploy.Gen1 memory) {
        hook = new TopicsOnlyHook(typeIds[T_TOPIC], typeIds[T_TOPIC_WORD]);
        Unit[] memory units = new Unit[](1);
        units[0] = Unit({
            foldHook: address(0),
            foldCodehash: 0,
            finalHook: address(hook),
            finalCodehash: address(hook).codehash,
            familyIds: new bytes32[](0),
            purposeFilter: Purpose.FOLDER,
            hotAbiId: KernelDeploy.HOT_ABI_ID,
            identity: keccak256("test/topics-only-hook")
        });
        return IndexDeploy.deploy(
            ledger,
            KernelDeploy.HOT_ABI_ID,
            units,
            _specs(),
            typeIds[T_TOPIC],
            typeIds[T_TOPIC_WORD]
        );
    }

    function setUp() public override {
        super.setUp();
        (Action[] memory a, bytes[] memory b, bytes32 id) =
            EfsTopics.registerWord(_topicTypes(), "rootcheck");
        _execAs(address(this), a, b);
        word = id;
        (a, b, warm) = EfsTopics.registerWord(_topicTypes(), "warmup");
        _execAs(address(this), a, b);
        child = _child(word, "child", true);
        xs = _things(6);
        (a, b,) = EfsTopics.registerWord(_topicTypes(), "hello-alice");
        _execAs(alice, a, b);
        (a, b,) = EfsTopics.registerWord(_topicTypes(), "hello-bob");
        _execAs(bob, a, b);
    }

    function test_tag_at_the_root_price_and_lists() public {
        // not measured: each author's first TAG statement (the Realm's first among them), so no measured tag pays a
        // first-use cost
        _execAs(alice, _one(EfsTopics.tag(warm, xs[5], 0, 0)), new bytes[](1));
        _execAs(bob, _one(EfsTopics.tag(warm, xs[4], 0, 0)), new bytes[](1));
        uint256 atRoot = _gas1(alice, EfsTopics.tag(Place.ROOT, xs[0], 0, 0));
        uint256 atWord = _gas1(alice, EfsTopics.tag(word, xs[1], 0, 0));
        uint256 atChild = _gas1(alice, EfsTopics.tag(child, xs[2], 0, 0));
        console2.log("tag at the root (first tag, fresh position, empty place)", atRoot);
        console2.log("tag at a one-word topic (first tag, fresh position, empty place)", atWord);
        console2.log("tag at a two-word topic (first tag, fresh position, empty place)", atChild);
        uint256 second = _gas1(bob, EfsTopics.tag(Place.ROOT, xs[0], 0, 0));
        console2.log("a second author's tag of the same thing at the root", second);

        // place (TAG, ROOT): both filings (Alice's fresh one, Bob's later yes), one distinct position
        (Coverage c, uint64 count, uint64 live) = _headOf(F_PLACE, Purpose.TAG, Place.ROOT);
        assertEq(uint8(c), uint8(Coverage.COMPLETE));
        assertEq(count, 2, "place filings at the root");
        assertEq(live, 1, "one position at the root");
        // position-authors: both authors, both say yes
        (, count, live) =
            _headOf(F_POSITION_AUTHORS, 0, Keys.position(Purpose.TAG, Place.ROOT, xs[0]));
        assertEq(count, 2, "authors at the root position");
        assertEq(live, 2, "yes at the root position");
        // role-places: the thing is reachable from its own key, the root among its places
        uint64[] memory rp = _rolePlaces(Purpose.TAG, xs[0]);
        assertEq(rp.length, 1, "role-places files the root position once");
        assertEq(rp[0], _ordinal(alice, Purpose.TAG, Place.ROOT, xs[0]));
        // the roll-ups never reach the root: the walk stops at a word page (a root of the topic tree), and the root
        // itself is no record, so a tag AT the root rolls up nowhere and nothing below rolls up into it
        (, count,) = _headOf(F_PLACE_BELOW, Purpose.TAG, Place.ROOT);
        assertEq(count, 0, "place-below at the root");
        (, count,) =
            _headOf(F_SCOPE_BELOW, 0, Keys.scopeBelow(_pid(alice), Purpose.TAG, Place.ROOT));
        assertEq(count, 0, "scope-below at the root");
        (, count,) = _headOf(F_PLACE_BELOW, Purpose.TAG, word);
        assertEq(count, 1, "the two-word topic's tag rolls up into its one-word parent only");

        _readers();
    }

    function _readers() internal {
        for (uint256 i; i < 2; ++i) {
            bool below = i == 1;
            _coolAll();
            uint256 g = gasleft();
            (TopicPageInfo memory info, PlaceRow[] memory rows) =
                _everyone(Place.ROOT, below, _lens1(alice), false, 0, "", 20);
            g -= gasleft();
            console2.log(
                below
                    ? "everyone(ROOT, below) status, rows, gas"
                    : "everyone(ROOT) status, rows, gas",
                uint256(uint8(info.q.status)),
                rows.length,
                g
            );
            console2.log(
                "  listingCoverage, positionsEver",
                uint256(uint8(info.listingCoverage)),
                info.positionsEver
            );
            _coolAll();
            g = gasleft();
            (TopicPageInfo memory mi, MineRow[] memory mrows) =
                _mine(_lens1(alice), Place.ROOT, below, "", 20);
            g -= gasleft();
            console2.log(
                below
                    ? "mine(alice, ROOT, below) status, rows, gas"
                    : "mine(alice, ROOT) status, rows, gas",
                uint256(uint8(mi.q.status)),
                mrows.length,
                g
            );
        }
    }
}

/// The release's law: on a Realm with `FilesFinalValidator`, a tag at the root is refused (code 9), and a tag at a
/// one-word topic is the reference figure with the validator's own reads in it.
contract TagAtRootRefusedTest is PricesBase {
    bytes32 internal word;
    bytes32 internal warm; // a word page for the unmeasured first tags
    bytes32[] internal xs;

    function setUp() public override {
        super.setUp();
        (Action[] memory a, bytes[] memory b, bytes32 id) =
            EfsTopics.registerWord(_topicTypes(), "rootcheck");
        _execAs(address(this), a, b);
        word = id;
        (a, b, warm) = EfsTopics.registerWord(_topicTypes(), "warmup");
        _execAs(address(this), a, b);
        xs = _things(2);
        (a, b,) = EfsTopics.registerWord(_topicTypes(), "hello-alice");
        _execAs(alice, a, b);
    }

    function test_the_validator_refuses_a_tag_at_the_root() public {
        // not measured: the Realm's and Alice's first TAG statement, as in `TagAtRootTest`
        _execAs(alice, _one(EfsTopics.tag(warm, xs[0], 0, 0)), new bytes[](1));
        vm.expectRevert(
            abi.encodeWithSelector(
                E_INDEX_CALL.selector,
                abi.encodeWithSelector(E_FILES_FINAL.selector, uint8(9), uint8(0))
            )
        );
        this.execFor(alice, _one(EfsTopics.tag(Place.ROOT, xs[0], 0, 0)));
        uint256 g = _gas1(alice, EfsTopics.tag(word, xs[1], 0, 0));
        console2.log(
            "tag at a one-word topic under FilesFinalValidator (first tag, empty place)", g
        );
    }

    function execFor(address who, Action[] calldata acts) external {
        require(msg.sender == address(this));
        _execAs(who, acts, new bytes[](acts.length));
    }
}
