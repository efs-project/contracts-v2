// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {GatedPoll} from "./GatedPoll.sol";
import {ActionKind, Purpose} from "../../../src/interfaces/Actions.sol";
import {ILedgerHot} from "../../../src/interfaces/ILedgerHot.sol";
import {ILedgerReads} from "../../../src/interfaces/ILedgerReads.sol";
import {AdmissionRow, Evidence} from "../../../src/interfaces/Views.sol";
import {Status} from "../../../src/interfaces/Results.sol";
import {EfsFiles} from "../../../src/lib/EfsFiles.sol";
import {Keys} from "../../../src/lib/Keys.sol";

/// Project the committed words of a selected efs-poll/2 revision. Not a JSON validator or authorization to apply it.
library PollEffect {
    /// From the authenticated deployment, never from the witness. Type ids commit to the declaration key.
    struct FileTypes {
        bytes32 root;
        bytes32 child;
        bytes32 content;
        bytes32 chunk;
    }

    struct Context {
        ILedgerHot ledger;
        ILedgerReads reads;
        FileTypes types;
    }
    bytes32 internal constant COUNTER_HASH = 0x762ca740fd15bd78ebc75ef66de3c3f440cd33ef61f8e33242c5c5c8246571c9;

    struct Count {
        uint256 chainId;
        address counter;
        address gate;
        bytes32 scope;
    }

    struct Effect {
        bytes32 realm;
        bytes32 subject;
        bytes32 key;
        uint8 valueKind;
        uint8 scope;
        bytes32 round;
        Count count;
    }

    /// parent zero for a root; content false for inline, true for one plaintext chunk.
    struct Proof {
        bytes32 parent;
        bytes32 file;
        bool content;
        bytes media;
        bytes data;
        bytes32[] values;
    }

    struct Result {
        bytes32 pollId;
        uint16 winner;
        bytes32 value;
        uint256 total;
    }

    error WrongRevision();
    error WrongCommitment();
    error UnsupportedCount();
    error BadTally();
    error UnknownPublisher();
    error BadValue();
    error InvalidEffect();

    /// The SDK's 14 static words. Count is a static tuple: no offset or length is encoded.
    function commitment(Effect memory e, bytes32[] memory values) internal pure returns (bytes32) {
        if (values.length == 0 || values.length > 256) revert InvalidEffect();
        return keccak256(
            abi.encode(
                keccak256("efs/poll/2"),
                e.realm,
                Purpose.PROPERTY,
                e.subject,
                e.key,
                e.valueKind,
                e.scope,
                keccak256("efs/rule/most-votes/1"),
                e.round,
                keccak256(abi.encodePacked(values)),
                e.count
            )
        );
    }

    function _prefix(bytes32 c) private pure returns (bytes32) {
        bytes16 alphabet = "0123456789abcdef";
        bytes memory digits = new bytes(64);
        for (uint256 i; i < 32; ++i) {
            uint8 b = uint8(c[i]);
            digits[2 * i] = alphabet[b >> 4];
            digits[2 * i + 1] = alphabet[b & 15];
        }
        return keccak256(abi.encodePacked('{"format":"efs-poll/2","commit":"', digits, '",'));
    }

    function _revision(FileTypes memory t, Proof calldata p) private pure returns (bytes32) {
        if (
            p.data.length < 99 || p.data.length > 64 * 1024 || p.media.length > 255
                || (!p.content && p.media.length != 0)
        ) {
            revert WrongRevision();
        }
        bytes memory body;
        if (p.content) {
            bytes32 digest = sha256(p.data);
            bytes32 chunk = Keys.record(t.chunk, bytes.concat(digest, p.data));
            // The only supported descriptor is plaintext files-content/1 over a single local bytes record.
            bytes32 descriptor = Keys.record(t.content, EfsFiles.contentBody(chunk, 0, p.data.length, digest, p.media));
            body = p.parent == 0
                ? EfsFiles.rootRefBody(p.file, descriptor)
                : EfsFiles.childRefBody(p.parent, p.file, descriptor);
        } else {
            body = p.parent == 0 ? EfsFiles.rootBody(p.file, p.data) : EfsFiles.childBody(p.parent, p.file, p.data);
        }
        return Keys.record(p.parent == 0 ? t.root : t.child, body);
    }

    /// Publisher of an immutable record, regardless of a later REUSE, WITHDRAW or binding.
    function firstPublisher(ILedgerHot ledger, ILedgerReads reads, bytes32 revision, bytes32 expectedType)
        internal
        view
        returns (bytes32)
    {
        (bytes32 t, uint64 first,,,) = ledger.recordHeader(revision);
        if (t == 0 || t != expectedType || first == 0) revert UnknownPublisher();
        (Status st, AdmissionRow memory row) = reads.admission(address(ledger), first);
        if (st != Status.PRESENT || row.kind != ActionKind.PUBLISH || row.a != revision || row.publication == 0) {
            revert UnknownPublisher();
        }
        (Status status, Evidence memory ev) = reads.evidence(address(ledger), row.publication);
        if (
            status != Status.PRESENT || ev.principalId == 0 || row.leaf >= ev.leafCount
                || uint256(ev.firstAdmission) + row.leaf != first
        ) revert UnknownPublisher();
        return ev.principalId;
    }

    function _values(ILedgerHot ledger, uint8 kind, bytes32[] calldata values) private view {
        for (uint256 i; i < values.length; ++i) {
            bytes32 v = values[i];
            if (v == 0) revert BadValue();
            if (kind == 1) {
                (bytes32 t, uint64 first,,,) = ledger.recordHeader(v);
                if (t == 0 || first == 0) revert BadValue();
            } else if (kind == 2) {
                if (ledger.subjectCreatedAt(v) == 0) revert BadValue();
            } else if (uint256(v) >> 160 != 0) {
                revert BadValue();
            }
        }
    }

    /// Supply the trusted ledger/reader, the selected PROPERTY revision (not a HEAD), and the
    /// expected effect. Only p is an untrusted witness. This does not select a Lens or verify
    /// JSON, labels, value subtypes or gate eligibility. It never writes or authorizes a setting.
    function project(Context memory ctx, bytes32 revision, Effect memory expected, Proof calldata p)
        internal
        view
        returns (GatedPoll.Poll memory)
    {
        if (
            p.values.length < 2 || p.values.length > 256 || expected.scope > 1 || expected.valueKind == 0
                || expected.valueKind > 3
        ) revert InvalidEffect();
        if (_revision(ctx.types, p) != revision) revert WrongRevision();
        if (keccak256(p.data[:99]) != _prefix(commitment(expected, p.values))) revert WrongCommitment();
        Count memory count = expected.count;
        if (count.chainId != block.chainid || count.counter == address(0)) revert UnsupportedCount();
        if (ctx.ledger.realmId() != expected.realm) revert InvalidEffect();
        bytes32 author =
            firstPublisher(ctx.ledger, ctx.reads, revision, p.parent == 0 ? ctx.types.root : ctx.types.child);
        _values(ctx.ledger, expected.valueKind, p.values);
        return GatedPoll.Poll(author, count.gate, count.scope, uint16(p.values.length), keccak256(p.data));
    }

    /// Project first, then read only the published counter runtime. Earliest maximum wins, including all zeroes.
    function read(Context memory ctx, bytes32 revision, Effect memory expected, Proof calldata p)
        internal
        view
        returns (Result memory result)
    {
        GatedPoll.Poll memory poll = project(ctx, revision, expected, p);
        address counter = expected.count.counter;
        if (counter.codehash != COUNTER_HASH) revert UnsupportedCount();
        result.pollId = keccak256(abi.encode(keccak256("efs.integrations.GatedPoll.poll/1"), poll));
        (bytes32 id, uint64[] memory counts, uint256 total) = GatedPoll(counter).tally(poll);
        if (id != result.pollId || counts.length != p.values.length) revert BadTally();
        for (uint16 i; i < counts.length; ++i) {
            result.total += counts[i];
            if (counts[i] > counts[result.winner]) result.winner = i;
        }
        if (result.total != total) revert BadTally();
        result.value = p.values[result.winner];
    }
}
