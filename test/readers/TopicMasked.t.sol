// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {TopicReadersBase} from "./TopicReadersBase.sol";
import {
    ITopicMineReader,
    ITopicEveryoneReader,
    MineRow,
    PlaceRow,
    TopicPageInfo
} from "../../src/interfaces/Readers.sol";
import {ITopicMineReaderV2, ITopicEveryoneReaderV2} from "../../src/interfaces/ITopicCounted.sol";
import {TopicMineReaderV2} from "../../src/readers/TopicMineReaderV2.sol";
import {TopicEveryoneReaderV2} from "../../src/readers/TopicEveryoneReaderV2.sol";
import {Status} from "../../src/interfaces/Results.sol";

contract TopicMaskedTest is TopicReadersBase {
    ITopicMineReaderV2 internal mine2;
    ITopicEveryoneReaderV2 internal all2;
    bytes32 internal place;
    bytes32 internal child;

    function setUp() public override {
        super.setUp();
        mine2 = new TopicMineReaderV2(address(r.ledger), address(views), address(reads));
        all2 = new TopicEveryoneReaderV2(address(r.ledger), address(views), address(reads));
        bytes32[] memory path = _regPath("mask", 2);
        place = path[0];
        child = path[1];
    }

    function _query(bool below, bool raw)
        private
        view
        returns (ITopicEveryoneReader.PlaceQuery memory)
    {
        return ITopicEveryoneReader.PlaceQuery(Purpose_TAG, place, below, raw, 0);
    }

    function _law(TopicPageInfo memory info, uint256 count, uint64 hidden) private pure {
        assertLe(count + info.repeatsSkipped + hidden, info.scanned, "disjoint exclusions");
    }

    function _both(bool below, uint64 expected, uint64 repeats, uint256 count) private view {
        bytes32[] memory lens = _lens2(alice, bob);
        (TopicPageInfo memory i, MineRow[] memory m, uint64 n) =
            mine2.mineV2(lens, place, below, _unbound(), "", 0, 0, 0);
        _ok(i);
        _law(i, m.length, n);
        assertEq(n, expected, "mine");
        assertEq(m.length, count);
        assertEq(i.repeatsSkipped, repeats);
        (TopicPageInfo memory j, PlaceRow[] memory e, uint64 k) =
            all2.everyoneV2(_query(below, false), lens, _unbound(), "", 0, 0, 0);
        _ok(j);
        _law(j, e.length, k);
        assertEq(k, expected, "everyone");
        assertEq(e.length, count);
        assertEq(j.repeatsSkipped, repeats);
    }

    function test_newer_hidden_older_survivor() public {
        _tag(bob, place, things[0]);
        _tag(bob, child, things[0]);
        _deny(alice, child, things[0]);
        _both(true, 1, 0, 1);
    }

    function test_newer_survivor_older_repeat() public {
        _tag(bob, child, things[0]);
        _deny(alice, child, things[0]);
        _tag(bob, place, things[0]);
        _both(true, 0, 1, 1);
    }

    function test_viewed_place_no() public {
        _tag(bob, child, things[0]);
        _deny(alice, place, things[0]);
        _both(true, 1, 0, 0);
    }

    function test_own_no_release_unrelated_no_and_raw_are_not_masks() public {
        _tag(bob, place, things[0]);
        _deny(bob, place, things[0]);
        _tag(bob, place, things[1]);
        _release(bob, place, things[1]);
        _tag(bob, place, things[2]);
        _deny(carol, place, things[2]);
        _both(false, 0, 0, 1);
        _deny(alice, place, things[2]);
        (TopicPageInfo memory info, PlaceRow[] memory rows, uint64 n) =
            all2.everyoneV2(_query(false, true), _lens2(alice, bob), _unbound(), "", 0, 0, 0);
        _ok(info);
        _law(info, rows.length, n);
        assertEq(rows.length, 3);
        assertEq(n, 0);
    }

    function test_three_yes_filings_at_one_position() public {
        address[] memory authors = _authorsN("maskers", 4);
        for (uint256 i = 1; i < 4; ++i) {
            _tag(authors[i], place, things[0]);
        }
        _deny(authors[0], place, things[0]);
        bytes32[] memory lens = _lensOf(authors);
        (TopicPageInfo memory i1, MineRow[] memory m, uint64 n) =
            mine2.mineV2(lens, place, false, _unbound(), "", 0, 0, 0);
        _ok(i1);
        _law(i1, m.length, n);
        assertEq(n, 3);
        assertEq(m.length, 0);
        (TopicPageInfo memory i2, PlaceRow[] memory e, uint64 k) =
            all2.everyoneV2(_query(false, false), lens, _unbound(), "", 0, 0, 0);
        _ok(i2);
        _law(i2, e.length, k);
        assertEq(k, 3);
        assertEq(e.length, 0);
    }

    function test_higher_yes_is_not_a_mask() public {
        _tag(alice, place, things[0]);
        _tag(bob, place, things[0]);
        bytes32[] memory lens = _lens2(alice, bob);
        (TopicPageInfo memory i, MineRow[] memory m, uint64 n) =
            mine2.mineV2(lens, place, false, _unbound(), "", 0, 0, 0);
        _law(i, m.length, n);
        assertEq(i.repeatsSkipped, 0);
        assertEq(m.length, 1);
        assertEq(n, 0);
        (TopicPageInfo memory j, PlaceRow[] memory e, uint64 k) =
            all2.everyoneV2(_query(false, false), lens, _unbound(), "", 0, 0, 0);
        _law(j, e.length, k);
        assertEq(j.repeatsSkipped, 1);
        assertEq(e.length, 1);
        assertEq(k, 0);
    }

    function _missing(address target, bytes memory data) private view {
        (bool ok,) = target.staticcall(data);
        assertFalse(ok, "mixed selector accepted");
    }

    function test_no_old_or_new_selector_on_the_other_address() public view {
        bytes32[] memory l = _lens1(alice);
        ITopicEveryoneReader.PlaceQuery memory q = _query(false, false);
        _missing(
            address(miner),
            abi.encodeCall(ITopicMineReaderV2.mineV2, (l, place, false, _unbound(), "", 0, 0, 0))
        );
        _missing(
            address(mine2),
            abi.encodeCall(ITopicMineReader.mine, (l, place, false, _unbound(), "", 0, 0, 0))
        );
        _missing(
            address(pager),
            abi.encodeCall(ITopicEveryoneReaderV2.everyoneV2, (q, l, _unbound(), "", 0, 0, 0))
        );
        _missing(
            address(all2),
            abi.encodeCall(ITopicEveryoneReader.everyone, (q, l, _unbound(), "", 0, 0, 0))
        );
    }

    function _versions(
        bytes memory oldNext,
        bytes memory newNext,
        bytes32 oldQuery,
        bytes32 newQuery
    ) private pure {
        assertGe(oldNext.length, 256);
        assertEq(oldNext.length, newNext.length);
        (uint256 v, bytes32 h) = abi.decode(oldNext, (uint256, bytes32));
        assertEq(v, 1);
        assertEq(h, oldQuery);
        (v, h) = abi.decode(newNext, (uint256, bytes32));
        assertEq(v, 2);
        assertEq(h, newQuery);
        for (uint256 i = 64; i < oldNext.length; ++i) {
            assertEq(oldNext[i], newNext[i]);
        }
    }

    function _pageCase() private returns (bytes32[] memory) {
        _tag(bob, place, things[0]);
        _deny(alice, place, things[0]);
        _tag(bob, place, things[1]); // newest visible; stop before first hidden
        return _lens2(alice, bob);
    }

    function test_mine_cursor_partition() public {
        bytes32[] memory l = _pageCase();
        (TopicPageInfo memory a, MineRow[] memory oldRows) = _mine(l, place, false, "", 1);
        (TopicPageInfo memory b, MineRow[] memory rows, uint64 n) =
            mine2.mineV2(l, place, false, _unbound(), "", 1, 0, 0);
        assertEq(abi.encode(rows), abi.encode(oldRows));
        assertEq(n, 0);
        _versions(
            a.next,
            b.next,
            keccak256(
                abi.encode(keccak256("efs/topic-mine/query/1"), address(r.ledger), l, place, false)
            ),
            keccak256(
                abi.encode(keccak256("efs/topic-mine/query/2"), address(r.ledger), l, place, false)
            )
        );
        (TopicPageInfo memory bad,) = _mine(l, place, false, b.next, 0);
        assertEq(uint8(bad.q.status), uint8(Status.INVALID));
        (bad, rows, n) = mine2.mineV2(l, place, false, _unbound(), a.next, 0, 0, 0);
        assertEq(uint8(bad.q.status), uint8(Status.INVALID));
        assertEq(n, 0);
        (b, rows, n) = mine2.mineV2(l, place, false, _unbound(), b.next, 0, 0, 0);
        _ok(b);
        _law(b, rows.length, n);
        assertEq(b.scanStatus, SCAN_EXHAUSTED);
        assertEq(n, 1);
    }

    function test_everyone_cursor_and_prefetch() public {
        bytes32[] memory l = _pageCase();
        ITopicEveryoneReader.PlaceQuery memory q = _query(false, false);
        (TopicPageInfo memory a, PlaceRow[] memory oldRows) =
            pager.everyone(q, l, _unbound(), "", 0, 1, 0);
        (TopicPageInfo memory b, PlaceRow[] memory rows, uint64 n) =
            all2.everyoneV2(q, l, _unbound(), "", 0, 1, 0);
        assertEq(abi.encode(rows), abi.encode(oldRows));
        assertEq(n, 0);
        _versions(
            a.next,
            b.next,
            keccak256(abi.encode(keccak256("efs/topic-everyone/query/1"), address(r.ledger), q, l)),
            keccak256(abi.encode(keccak256("efs/topic-everyone/query/2"), address(r.ledger), q, l))
        );
        (TopicPageInfo memory bad,) = pager.everyone(q, l, _unbound(), b.next, 0, 0, 0);
        assertEq(uint8(bad.q.status), uint8(Status.INVALID));
        (bad, rows, n) = all2.everyoneV2(q, l, _unbound(), a.next, 0, 0, 0);
        assertEq(uint8(bad.q.status), uint8(Status.INVALID));
        assertEq(n, 0);
        (b, rows, n) = all2.everyoneV2(q, l, _unbound(), b.next, 0, 0, 0);
        _ok(b);
        _law(b, rows.length, n);
        assertEq(b.scanStatus, SCAN_EXHAUSTED);
        assertEq(n, 1);
    }

    function test_cold_pages_without_and_with_masks() public {
        for (uint256 j; j < 4; ++j) {
            _tag(bob, place, things[j]);
        }
        _measure(0);
        _deny(alice, place, things[0]);
        _deny(alice, place, things[2]);
        _measure(2);
    }

    function _measure(uint64 masks) private {
        bytes32[] memory l = _lens2(alice, bob);
        ITopicEveryoneReader.PlaceQuery memory q = _query(false, false);
        emit log_named_uint("hidden", masks);
        _cool();
        (TopicPageInfo memory i, MineRow[] memory m) =
            miner.mine(l, place, false, _unbound(), "", 0, 0, 0);
        emit log_named_uint("mine/1", vm.lastCallGas().gasTotalUsed);
        _cool();
        vm.cool(address(mine2));
        (TopicPageInfo memory j, MineRow[] memory m2, uint64 n) =
            mine2.mineV2(l, place, false, _unbound(), "", 0, 0, 0);
        emit log_named_uint("mine/2", vm.lastCallGas().gasTotalUsed);
        _ok(j);
        _law(j, m2.length, n);
        assertEq(masks, n);
        assertEq(abi.encode(i, m), abi.encode(j, m2));
        _cool();
        PlaceRow[] memory e;
        (i, e) = pager.everyone(q, l, _unbound(), "", 0, 0, 0);
        emit log_named_uint("everyone/1", vm.lastCallGas().gasTotalUsed);
        _cool();
        vm.cool(address(all2));
        PlaceRow[] memory e2;
        (j, e2, n) = all2.everyoneV2(q, l, _unbound(), "", 0, 0, 0);
        emit log_named_uint("everyone/2", vm.lastCallGas().gasTotalUsed);
        _ok(j);
        _law(j, e2.length, n);
        assertEq(masks, n);
        assertEq(abi.encode(i, e), abi.encode(j, e2));
    }
}
