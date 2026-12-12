// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {TopicReadersBase} from "./TopicReadersBase.sol";
import {WinnerReader} from "../../src/readers/WinnerReader.sol";
import {
    WinnerBounds,
    WinnerBy,
    WinnerInfo,
    WinnerPick,
    WinnerQuery
} from "../../src/interfaces/IWinnerReader.sol";
import {Action, Purpose} from "../../src/interfaces/Actions.sol";
import {Status} from "../../src/interfaces/Results.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {Keys} from "../../src/lib/Keys.sol";

/// @notice The winner reader suites' fixture: the Realm of `TopicReadersBase` with a `WinnerReader` over it, writers
///         for one statement at a time (each its own publication, so the order of the calls is the order of the
///         admissions), and the two reads paged to their end.
abstract contract WinnerBase is TopicReadersBase {
    bytes internal constant NAME = "doc";
    bytes32 internal constant ROLE = keccak256("doc");

    WinnerReader internal winner;

    /// A read paged to its end: the answer, the reads of every call added up, the number of calls and the first
    /// call's scan status.
    struct Paged {
        WinnerPick entry;
        WinnerPick version;
        uint256 reads;
        uint256 calls;
        uint8 first;
    }

    function setUp() public virtual override {
        super.setUp();
        winner = _newWinner();
        // the name every case uses, so a FOLDER statement about it passes the validator
        (Action memory a, bytes memory body) = _publish(T_NAME, EfsFiles.nameBody(NAME));
        bytes[] memory b = new bytes[](1);
        b[0] = body;
        _execAs(address(this), _one(a), b);
    }

    function _newWinner() internal virtual returns (WinnerReader) {
        return new WinnerReader(
            address(r.ledger),
            address(views),
            address(reads),
            typeIds[T_ROOT],
            typeIds[T_CHILD],
            typeIds[T_DIRECTORY]
        );
    }

    // ---- places, files, revisions, folders ------------------------------------------------------------------

    /// A place nobody registered: the home of a fresh address.
    function _place(string memory label) internal returns (bytes32) {
        return bytes32(uint256(uint160(makeAddr(string.concat("place/", label)))));
    }

    /// A file subject this contract creates.
    function _file(bytes32 salt) internal returns (bytes32 file) {
        _execAs(address(this), _one(_create(salt)), new bytes[](1));
        return Keys.subject(p, salt);
    }

    /// A `files-root/1` record of `file` with the inline document `doc`, published by this contract.
    function _revision(bytes32 file, bytes memory doc) internal returns (bytes32) {
        return _record(T_ROOT, EfsFiles.rootBody(file, doc));
    }

    /// A `files-directory/1` record this contract makes.
    function _directory(bytes32 salt) internal returns (bytes32) {
        return _record(T_DIRECTORY, EfsFiles.directoryBody(p, salt));
    }

    function _record(uint8 t, bytes memory body) internal returns (bytes32) {
        (Action memory a,) = _publish(t, body);
        bytes[] memory b = new bytes[](1);
        b[0] = body;
        _execAs(address(this), _one(a), b);
        return EfsFiles.recordId(typeIds[t], body);
    }

    // ---- one statement, one publication ----------------------------------------------------------------------

    function _sayBind(address who, bytes32 purpose, bytes32 subject, bytes32 role, bytes32 target)
        internal
    {
        _act(who, EfsFiles.bind(purpose, subject, role, target, _rev(who, purpose, subject, role)));
    }

    function _sayMask(address who, bytes32 purpose, bytes32 subject, bytes32 role) internal {
        _act(who, EfsFiles.unbind(purpose, subject, role, _rev(who, purpose, subject, role)));
    }

    function _sayRelease(address who, bytes32 purpose, bytes32 subject, bytes32 role) internal {
        _act(who, EfsFiles.release(purpose, subject, role, _rev(who, purpose, subject, role)));
    }

    /// `who` names `target` (a file or a folder) at the name of `place`.
    function _enter(address who, bytes32 place, bytes32 target) internal {
        _sayBind(who, Purpose.FOLDER, place, ROLE, target);
    }

    /// `who` saves `revision` as the version of `file`.
    function _save(address who, bytes32 file, bytes32 revision) internal {
        _sayBind(who, Purpose.HEAD, file, 0, revision);
    }

    // ---- the reads -------------------------------------------------------------------------------------------

    function _bounds(uint32 budget, uint16 page) internal pure returns (WinnerBounds memory) {
        return WinnerBounds(budget, page, 0);
    }

    /// One path step read to its end with the same bounds on every call.
    function _winnerAt(
        bytes32 place,
        bool folderStep,
        bytes32[] memory lens,
        bool everyone,
        uint32 budget,
        uint16 page
    ) internal view returns (Paged memory out) {
        WinnerQuery memory q = WinnerQuery(place, ROLE, folderStep, everyone);
        bytes memory next;
        while (true) {
            (WinnerInfo memory info, WinnerPick memory e, WinnerPick memory v) =
                winner.winnerAt(q, lens, _unbound(), next, _bounds(budget, page));
            assertEq(uint8(info.q.status), uint8(Status.PRESENT), "the call is served");
            assertEq(info.startsAtOrigin, out.calls == 0, "startsAtOrigin");
            if (budget != 0) assertLe(info.reads, budget, "reads within the budget");
            out.reads += info.reads;
            if (out.calls++ == 0) out.first = info.scanStatus;
            if (info.scanStatus == SCAN_EXHAUSTED) {
                assertEq(info.next.length, 0, "no continuation at the end");
                (out.entry, out.version) = (e, v);
                return out;
            }
            _unfinished(info, e);
            _unfinished(info, v);
            next = info.next;
            require(out.calls < 5000, "the read never ends");
        }
    }

    /// One file's version read to its end with the same bounds on every call.
    function _versionAt(
        bytes32 file,
        bytes32[] memory lens,
        bool everyone,
        uint32 budget,
        uint16 page
    ) internal view returns (Paged memory out) {
        bytes memory next;
        while (true) {
            (WinnerInfo memory info, WinnerPick memory v) =
                winner.versionAt(file, everyone, lens, _unbound(), next, _bounds(budget, page));
            assertEq(uint8(info.q.status), uint8(Status.PRESENT), "the call is served");
            if (budget != 0) assertLe(info.reads, budget, "reads within the budget");
            out.reads += info.reads;
            if (out.calls++ == 0) out.first = info.scanStatus;
            if (info.scanStatus == SCAN_EXHAUSTED) {
                assertEq(info.next.length, 0, "no continuation at the end");
                out.version = v;
                return out;
            }
            _unfinished(info, v);
            next = info.next;
            require(out.calls < 5000, "the read never ends");
        }
    }

    /// An unfinished call never names a winner: its picks are UNKNOWN and empty, and it made progress.
    function _unfinished(WinnerInfo memory info, WinnerPick memory x) internal pure {
        assertTrue(
            info.scanStatus == SCAN_LIMIT || info.scanStatus == SCAN_GAS, "unfinished scan status"
        );
        assertGt(info.next.length, 0, "an unfinished call carries a continuation");
        assertGt(info.reads, 0, "an unfinished call read something");
        assertEq(uint8(x.status), uint8(Status.UNKNOWN), "an unfinished pick is UNKNOWN");
        assertEq(x.target, bytes32(0), "an unfinished pick names nothing");
        assertEq(x.principalId, bytes32(0), "an unfinished pick names nobody");
        assertEq(x.by, WinnerBy.NONE, "an unfinished pick is not chosen");
    }

    function _samePick(WinnerPick memory a, WinnerPick memory b, string memory what) internal pure {
        assertEq(keccak256(abi.encode(a)), keccak256(abi.encode(b)), what);
    }

    function _none() internal pure returns (bytes32[] memory) {
        return new bytes32[](0);
    }
}
