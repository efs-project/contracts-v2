// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {console2} from "forge-std/Test.sol";
import {WinnerBase} from "../readers/WinnerBase.sol";
import {WinnerReader} from "../../src/readers/WinnerReader.sol";
import {
    IWinnerReader,
    WinnerBounds,
    WinnerInfo,
    WinnerPick,
    WinnerQuery
} from "../../src/interfaces/IWinnerReader.sol";
import {Purpose} from "../../src/interfaces/Actions.sol";
import {BasisCommit, Status} from "../../src/interfaces/Results.sol";
import {Head} from "../../src/interfaces/Views.sol";

/// @notice A contract that follows a name: it asks the winner reader what the name shows under its Lens then
///         everyone, and pins the file, the revision and who saved it. It acts only on a finished answer: a read the
///         reader did not finish is read on in the same call (the chain state cannot move inside one transaction, so
///         the continuation stays good), and a read it cannot finish in `maxCalls` calls pins nothing.
contract NamePin {
    event Pinned(bytes32 indexed subject, bytes32 file, bytes32 revision, bytes32 savedBy);

    error NotServed(Status status);
    error NotFinished(uint256 calls);
    error NothingToPin(Status entry, Status version);

    IWinnerReader public immutable READER;
    bytes32 public file;
    bytes32 public revision;
    bytes32 public savedBy;

    constructor(IWinnerReader reader) {
        READER = reader;
    }

    /// Pins what the name `nameRole` at `place` shows. Returns the gas of each reader call it made.
    function pin(
        bytes32 place,
        bytes32 nameRole,
        bytes32[] calldata lens,
        uint32 budget,
        uint256 maxCalls
    ) external returns (uint256[] memory gasOfCalls) {
        gasOfCalls = new uint256[](maxCalls);
        BasisCommit memory unpinned;
        WinnerQuery memory q = WinnerQuery(place, nameRole, false, true);
        bytes memory next;
        for (uint256 i; i < maxCalls; ++i) {
            uint256 g = gasleft();
            (WinnerInfo memory info, WinnerPick memory e, WinnerPick memory v) =
                READER.winnerAt(q, lens, unpinned, next, WinnerBounds(budget, 0, 0));
            gasOfCalls[i] = g - gasleft();
            if (info.q.status != Status.PRESENT) revert NotServed(info.q.status);
            if (info.scanStatus == 1) {
                if (e.status != Status.PRESENT || v.status != Status.PRESENT) {
                    revert NothingToPin(e.status, v.status);
                }
                _pin(place, e.target, v, gasOfCalls, i + 1);
                return gasOfCalls;
            }
            next = info.next;
        }
        revert NotFinished(maxCalls);
    }

    /// Pins the version of `file_`. Returns the gas of each reader call it made.
    function pinVersion(bytes32 file_, bytes32[] calldata lens, uint32 budget, uint256 maxCalls)
        external
        returns (uint256[] memory gasOfCalls)
    {
        gasOfCalls = new uint256[](maxCalls);
        BasisCommit memory unpinned;
        bytes memory next;
        for (uint256 i; i < maxCalls; ++i) {
            uint256 g = gasleft();
            (WinnerInfo memory info, WinnerPick memory v) =
                READER.versionAt(file_, true, lens, unpinned, next, WinnerBounds(budget, 0, 0));
            gasOfCalls[i] = g - gasleft();
            if (info.q.status != Status.PRESENT) revert NotServed(info.q.status);
            if (info.scanStatus == 1) {
                if (v.status != Status.PRESENT) revert NothingToPin(Status.PRESENT, v.status);
                _pin(file_, file_, v, gasOfCalls, i + 1);
                return gasOfCalls;
            }
            next = info.next;
        }
        revert NotFinished(maxCalls);
    }

    function _pin(
        bytes32 subject,
        bytes32 file_,
        WinnerPick memory v,
        uint256[] memory gasOfCalls,
        uint256 calls
    ) private {
        (file, revision, savedBy) = (file_, v.target, v.principalId);
        emit Pinned(subject, file_, v.target, v.principalId);
        assembly ("memory-safe") {
            mstore(gasOfCalls, calls)
        }
    }
}

/// @notice `WinnerReader` with rule 7's check taken out (every BOUND record head counts as a save, every record
///         entry as a folder): what the reader would cost without the check. A measuring double, never deployed.
contract WinnerUnchecked is WinnerReader {
    constructor(address ledger_, address views_, address reads_, bytes32 a, bytes32 b, bytes32 c)
        WinnerReader(ledger_, views_, reads_, a, b, c)
    {}

    function _isSave(Head memory h, bytes32) internal pure override returns (bool) {
        return h.targetKind == 1;
    }

    function _isDirectory(bytes32) internal pure override returns (bool) {
        return true;
    }
}

/// @notice The winner reader from a contract (`NamePin`), and what its reads cost there: each figure is the gas of
///         one `winnerAt` or `versionAt` call as the consumer pays it, measured inside the consumer around the call,
///         with every account cold before the consumer's transaction (a call of its own). The figures are logged,
///         not asserted (`docs/design/winner-reader.md` has the table).
///
///         The check of rule 7 runs only on a head that would take the lead, so its cost depends on the order the
///         heads are read in. "newest first" is a list whose newest save is read first (authors who each saved
///         once: one check a read); "newest last" is the worst order, every head read newer than the ones before
///         it (one check a head). The same reads through `WinnerUnchecked` give the cost without the check.
contract WinnerConsumerTest is WinnerBase {
    NamePin internal pinner;
    NamePin internal uncheckedPinner;
    WinnerUnchecked internal uncheckedReader;
    address internal dave = makeAddr("winner/dave");

    function setUp() public override {
        super.setUp();
        uncheckedReader = new WinnerUnchecked(
            address(r.ledger),
            address(views),
            address(reads),
            typeIds[T_ROOT],
            typeIds[T_CHILD],
            typeIds[T_DIRECTORY]
        );
        pinner = new NamePin(winner);
        uncheckedPinner = new NamePin(uncheckedReader);
    }

    function _coolAll() internal {
        _cool();
        vm.cool(address(winner));
        vm.cool(address(uncheckedReader));
        vm.cool(address(pinner));
        vm.cool(address(uncheckedPinner));
    }

    /// A file `n` authors each saved once, in order.
    function _savedBy(string memory label, uint256 n)
        internal
        returns (bytes32 file, bytes32 revision, address[] memory a)
    {
        file = _file(keccak256(bytes(label)));
        revision = _revision(file, "v");
        a = _authorsN(label, n);
        for (uint256 i; i < n; ++i) {
            _save(a[i], file, revision);
        }
    }

    /// A name `n` authors each put a file of their own at, each file saved once by its author, in order.
    function _namedBy(string memory label, uint256 n)
        internal
        returns (
            bytes32 place,
            bytes32[] memory files,
            bytes32[] memory revisions,
            address[] memory a
        )
    {
        place = _place(label);
        a = _authorsN(label, n);
        files = new bytes32[](n);
        revisions = new bytes32[](n);
        for (uint256 i; i < n; ++i) {
            files[i] = _file(keccak256(abi.encode(label, i)));
            revisions[i] = _revision(files[i], "v");
            _enter(a[i], place, files[i]);
            _save(a[i], files[i], revisions[i]);
        }
    }

    // ---- acting on the answer --------------------------------------------------------------------------------

    function test_a_contract_pins_what_a_name_shows_and_never_an_unfinished_answer() public {
        bytes32 place = _place("pin");
        bytes32 f1 = _file("f1");
        bytes32 f2 = _file("f2");
        bytes32 r1 = _revision(f1, "r1");
        bytes32 r2 = _revision(f2, "r2");
        _enter(bob, place, f1);
        _save(bob, f1, r1);
        _enter(carol, place, f2);
        _save(carol, f2, r2);

        vm.expectEmit(address(pinner));
        emit NamePin.Pinned(place, f2, r2, _pid(carol));
        uint256[] memory g = pinner.pin(place, ROLE, _none(), 0, 1);
        assertEq(g.length, 1, "one reader call");
        assertEq(pinner.file(), f2, "the file with the newest save");
        assertEq(pinner.revision(), r2);
        assertEq(pinner.savedBy(), _pid(carol));

        // a newer save on the other file moves the name; a small budget takes more calls and pins the same
        _save(dave, f1, r1);
        g = pinner.pin(place, ROLE, _none(), 2, 20);
        assertGt(g.length, 1, "read on in the same transaction");
        assertEq(pinner.file(), f1);
        assertEq(pinner.savedBy(), _pid(dave));

        // the consumer's own Lens first: bob listed, his entry and his own save
        g = pinner.pin(place, ROLE, _lens1(bob), 0, 1);
        assertEq(pinner.file(), f1);
        assertEq(pinner.savedBy(), _pid(bob));
        // a listed author hides the name: nothing to pin, and the pin stays
        _sayMask(alice, Purpose.FOLDER, place, ROLE);
        vm.expectRevert(
            abi.encodeWithSelector(
                NamePin.NothingToPin.selector, Status.MASKED, Status.NOT_APPLICABLE
            )
        );
        pinner.pin(place, ROLE, _lens1(alice), 0, 1);
        assertEq(pinner.savedBy(), _pid(bob), "the pin is unchanged");

        // a read that is not finished pins nothing
        vm.expectRevert(abi.encodeWithSelector(NamePin.NotFinished.selector, uint256(2)));
        pinner.pin(place, ROLE, _none(), 1, 2);
        assertEq(pinner.savedBy(), _pid(bob), "no winner from an unfinished read");

        // a file's version
        g = pinner.pinVersion(f2, _none(), 0, 1);
        assertEq(pinner.file(), f2);
        assertEq(pinner.revision(), r2);
        assertEq(pinner.savedBy(), _pid(carol));
    }

    function test_a_contract_reads_past_64_authors_in_one_transaction() public {
        (bytes32 place, bytes32[] memory files, bytes32[] memory revisions, address[] memory a) =
            _namedBy("pin/crowd", 70);
        _save(a[0], files[0], revisions[0]); // the author read last saves again: the newest
        vm.expectRevert(abi.encodeWithSelector(NamePin.NotFinished.selector, uint256(1)));
        pinner.pin(place, ROLE, _none(), 0, 1);
        assertEq(pinner.file(), bytes32(0), "one call is not the answer: nothing pinned");
        uint256[] memory g = pinner.pin(place, ROLE, _none(), 0, 4);
        assertEq(g.length, 2, "two reader calls");
        assertEq(pinner.file(), files[0], "the exact winner");
        assertEq(pinner.savedBy(), _pid(a[0]));
    }

    // ---- the gas rows ----------------------------------------------------------------------------------------

    function _versionGas(NamePin with, bytes32 file, bytes32[] memory lens, uint256 maxCalls)
        internal
        returns (uint256[] memory g)
    {
        _coolAll();
        g = with.pinVersion(file, lens, 0, maxCalls);
    }

    function _nameGas(NamePin with, bytes32 place, bytes32[] memory lens, uint256 maxCalls)
        internal
        returns (uint256[] memory g)
    {
        _coolAll();
        g = with.pin(place, ROLE, lens, 0, maxCalls);
    }

    function _row(string memory what, uint256 checked, uint256 unchecked_) internal pure {
        console2.log(what);
        console2.log("    gas:", checked);
        console2.log("    without the check:", unchecked_);
    }

    /// Read A: one file's version.
    function test_gas_of_a_files_version() public {
        // a listed author is present: the listed heads at the file, nothing else
        (bytes32 file, bytes32 revision, address[] memory a) = _savedBy("gas/a1", 1);
        uint256[] memory g = _versionGas(pinner, file, _lens1(a[0]), 1);
        uint256[] memory u = _versionGas(uncheckedPinner, file, _lens1(a[0]), 1);
        _row("read A, a listed author present (1 read)", g[0], u[0]);
        g = _versionGas(pinner, file, _none(), 1);
        u = _versionGas(uncheckedPinner, file, _none(), 1);
        _row("read A, from everyone, 1 author (2 reads, 1 check)", g[0], u[0]);

        uint256[2] memory sizes = [uint256(8), 64];
        for (uint256 k; k < sizes.length; ++k) {
            uint256 n = sizes[k];
            (file, revision, a) = _savedBy(string.concat("gas/a", vm.toString(n)), n);
            g = _versionGas(pinner, file, _none(), 1);
            u = _versionGas(uncheckedPinner, file, _none(), 1);
            console2.log("authors:", n);
            _row("read A, from everyone, newest first (1 check)", g[0], u[0]);
            for (uint256 i = n; i != 0; --i) {
                _save(a[i - 1], file, revision); // save again in reverse: each head read is newer than the last
            }
            g = _versionGas(pinner, file, _none(), 1);
            u = _versionGas(uncheckedPinner, file, _none(), 1);
            _row("read A, from everyone, newest last (a check a head)", g[0], u[0]);
            console2.log("    the check, per head:", (g[0] - u[0]) / n);
        }
        // one further page: 70 savers, the second call reads the last 6
        (file, revision, a) = _savedBy("gas/a70", 70);
        g = _versionGas(pinner, file, _none(), 2);
        assertEq(g.length, 2);
        console2.log("read A, 70 authors: the first call (65 reads)", g[0]);
        console2.log("read A, 70 authors: one further page (6 reads)", g[1]);
        assertEq(pinner.savedBy(), _pid(a[69]));
    }

    /// Read B: one path step, every candidate a file of its own with one save.
    function test_gas_of_a_path_step() public {
        uint256[3] memory sizes = [uint256(1), 8, 64];
        for (uint256 k; k < sizes.length; ++k) {
            uint256 n = sizes[k];
            (
                bytes32 place,
                bytes32[] memory files,
                bytes32[] memory revisions,
                address[] memory a
            ) = _namedBy(string.concat("gas/b", vm.toString(n)), n);
            uint256[] memory g = _nameGas(pinner, place, _none(), 1);
            uint256[] memory u = _nameGas(uncheckedPinner, place, _none(), 1);
            console2.log("candidates:", n);
            _row("read B, from everyone, newest first (1 check)", g[0], u[0]);
            assertEq(pinner.file(), files[n - 1]);
            if (n == 1) continue;
            for (uint256 i = n; i != 0; --i) {
                _save(a[i - 1], files[i - 1], revisions[i - 1]); // the candidate read last has the newest save
            }
            g = _nameGas(pinner, place, _none(), 1);
            u = _nameGas(uncheckedPinner, place, _none(), 1);
            _row("read B, from everyone, newest last (a check a candidate)", g[0], u[0]);
            console2.log("    the check, per candidate:", (g[0] - u[0]) / n);
            assertEq(pinner.file(), files[0]);
            // with the consumer's own Lens of one silent author in front
            g = _nameGas(pinner, place, _lens1(dave), 1);
            console2.log("    the same with one silent listed author:", g[0]);
        }
        // one further page: 70 candidates, the second call reads the last 6
        (bytes32 crowd,,, address[] memory b) = _namedBy("gas/b70", 70);
        uint256[] memory two = _nameGas(pinner, crowd, _none(), 2);
        assertEq(two.length, 2);
        console2.log("read B, 70 candidates: the first call (193 reads)", two[0]);
        console2.log("read B, 70 candidates: one further page (18 reads)", two[1]);
        assertEq(pinner.savedBy(), _pid(b[69]));
    }
}
