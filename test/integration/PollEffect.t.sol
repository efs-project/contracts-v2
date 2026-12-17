// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {FilesRecipesBase} from "./FilesRecipesBase.sol";
import {PollEffect} from "../../integrations/poll/src/PollEffect.sol";
import {Action, ActionKind, Purpose} from "../../src/interfaces/Actions.sol";
import {AdmissionRow, Evidence} from "../../src/interfaces/Views.sol";
import {ILedgerHot} from "../../src/interfaces/ILedgerHot.sol";
import {GatedPoll} from "../../integrations/poll/src/GatedPoll.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {LedgerReads} from "../../src/readers/LedgerReads.sol";

/// Exercise the three publisher reads against real admissions, including a nonzero leaf.
contract PollEffectPublisherTest is FilesRecipesBase {
    LedgerReads internal reads;
    bytes32 internal revision;

    function setUp() public override {
        super.setUp();
        reads = new LedgerReads();
        bytes32 salt = keccak256("poll");
        bytes32 file = Keys.subject(p, salt);
        Action[] memory a = new Action[](3);
        bytes[] memory b = new bytes[](3);
        a[0] = _create(salt);
        (, PollEffect.Proof memory proof) = _input();
        (a[1], b[1]) = _publish(T_ROOT, bytes.concat(abi.encode(file, uint256(0)), proof.data));
        revision = _id(T_ROOT, b[1]);
        (a[2], b[2]) = _publish(T_TEXT, "dark");
        _execAs(address(this), a, b);

        // Another principal adopts that immutable edition. The original occurrence is then withdrawn.
        a = new Action[](2);
        b = new bytes[](2);
        a[0].kind = ActionKind.REUSE;
        a[0].typeId = typeIds[T_ROOT];
        a[0].bodyHashOrRecordId = revision;
        a[1] = _bind(Purpose.PROPERTY, file, keccak256("selected"), revision, 0);
        _execAs(address(0xB0B0B0B), a, b);
        (, uint64 first,,,) = r.hot.recordHeader(revision);
        a = new Action[](1);
        a[0].kind = ActionKind.WITHDRAW;
        a[0].target = bytes32(uint256(first));
        _execAs(address(this), a, new bytes[](1));
    }

    function test_the_first_publisher_survives_adoption_and_withdrawal() public {
        bytes32 selected = revision;
        bytes32 t = typeIds[T_ROOT];
        LedgerReads reader = reads;
        ILedgerHot ledger = r.hot;
        vm.cool(address(ledger));
        vm.cool(address(reader));
        uint256 before = gasleft();
        bytes32 publisher = PollEffect.firstPublisher(ledger, reader, selected, t);
        emit log_named_uint("publisher (three reads, cold) gas", before - gasleft());
        assertEq(publisher, p);
    }

    function _input()
        private
        view
        returns (PollEffect.Effect memory e, PollEffect.Proof memory proof)
    {
        proof.file = Keys.subject(p, keccak256("poll"));
        proof.values = new bytes32[](2);
        proof.values[0] = rootDir;
        proof.values[1] = _id(T_TEXT, "dark");
        e = PollEffect.Effect(
            r.hot.realmId(),
            proof.file,
            keccak256("theme"),
            1,
            0,
            keccak256("round"),
            PollEffect.Count(block.chainid, address(0xc0ffee), address(0x1234), bytes32(0))
        );
        // Exactly 1 KiB for pricing the projection, not an SDK ballot. Use a separate hex encoder.
        bytes memory hexCommit = bytes(vm.toString(PollEffect.commitment(e, proof.values)));
        proof.data = new bytes(1024);
        bytes memory prefix = '{"format":"efs-poll/2","commit":"';
        for (uint256 i; i < prefix.length; i++) {
            proof.data[i] = prefix[i];
        }
        for (uint256 i; i < 64; i++) {
            proof.data[33 + i] = hexCommit[i + 2];
        }
        proof.data[97] = '"';
        proof.data[98] = ",";
    }

    function project(
        PollEffect.Context calldata ctx,
        bytes32 id,
        PollEffect.Effect calldata expected,
        PollEffect.Proof calldata proof
    ) external view returns (GatedPoll.Poll memory) {
        return PollEffect.project(ctx, id, expected, proof);
    }

    function test_project_one_KiB_with_real_pins_and_refuse_wrong_pins() public {
        (PollEffect.Effect memory expected, PollEffect.Proof memory proof) = _input();
        PollEffect.Context memory ctx = PollEffect.Context(
            r.hot,
            reads,
            PollEffect.FileTypes(
                typeIds[T_ROOT], typeIds[T_CHILD], typeIds[T_CONTENT], typeIds[T_BYTES]
            )
        );
        vm.cool(address(ctx.ledger));
        vm.cool(address(ctx.reads));
        GatedPoll.Poll memory poll = this.project(ctx, revision, expected, proof);
        emit log_named_uint(
            "1 KiB projection, cold including publisher, no tally", vm.lastFrameGas().gasTotalUsed
        );
        assertEq(poll.author, p);
        assertEq(poll.subject, keccak256(proof.data));
        ctx.types.root = ctx.types.child;
        vm.expectRevert(PollEffect.WrongRevision.selector);
        this.project(ctx, revision, expected, proof);
    }

    function test_publisher_read_costs() public {
        ILedgerHot ledger = r.hot;
        LedgerReads reader = reads;
        bytes32 selected = revision;
        vm.cool(address(ledger));
        vm.cool(address(reader));
        uint256 start = gasleft();
        (, uint64 first,,,) = ledger.recordHeader(selected);
        uint256 header = gasleft();
        (, AdmissionRow memory row) = reader.admission(address(ledger), first);
        uint256 admission = gasleft();
        (, Evidence memory ev) = reader.evidence(address(ledger), row.publication);
        uint256 evidence = gasleft();
        assertEq(ev.principalId, p);
        emit log_named_uint("recordHeader", start - header);
        emit log_named_uint("admission", header - admission);
        emit log_named_uint("evidence", admission - evidence);
    }
}
