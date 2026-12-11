// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {console2} from "forge-std/Test.sol";
import {PricesBase} from "./PricesBase.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {Action} from "../../src/interfaces/Actions.sol";

/// @notice What registering a word costs, whole: one `execute` that publishes one `topic-word/1` record, from a cold
///         Realm (`PricesBase._gas`: a transaction of its own, base cost and calldata included), by an author who
///         has published before. The word rule runs once, here; the rest of the figure is the record (its header and its body, one
///         fresh slot per 32 bytes) and the lists it is filed in. The words: ASCII alone, short and at the 255-byte
///         limit; three ordinary words outside ASCII; full-length words of Hangul and Chinese; and the dearest
///         shapes found among the words the rule admits at 255 bytes (found by search, not proved the dearest:
///         `test/profiles/TopicNfcVectors.t.sol` holds the grammar's own gas on them under a ceiling).
///         No figure is asserted: the suite prints them, for both targets, and asserts only that each word is one.
contract WordPricesTest is PricesBase {
    Touch internal touch;

    function setUp() public override {
        super.setUp();
        touch = new Touch();
        (Action[] memory a, bytes[] memory b,) =
            EfsTopics.registerWord(_topicTypes(), "hello-alice");
        _execAs(alice, a, b);
    }

    /// One registration, measured, then undone, so that every word is measured from the same state: Alice's
    /// second publication. Where a publication falls in its author's history moves its price (in the first run of
    /// this suite the second registration of a test cost about 47,000 less than the first: the lists it is filed
    /// in open a new slot on some entries and not on others), which would otherwise hide the few thousand gas
    /// that separate one word from another.
    function _register(bytes memory word) internal returns (uint256 g) {
        (Action[] memory a, bytes[] memory b, bytes32 page) =
            EfsTopics.registerWord(_topicTypes(), word);
        uint256 before = vm.snapshotState();
        g = _gas(alice, a, b);
        (bytes32 typeId, uint64 first,,,) = r.hot.recordHeader(page);
        assertEq(typeId, _topicTypes().word);
        assertTrue(first != 0);
        assertTrue(vm.revertToState(before));
    }

    function _repeat(bytes memory unit, uint256 n) internal pure returns (bytes memory w) {
        for (uint256 i; i < n; ++i) {
            w = bytes.concat(w, unit);
        }
    }

    /// What a figure of these suites includes, measured the way `PricesBase._gas` measures: a call that does
    /// nothing. Under forge's isolate mode (on in this repository's profiles) a state-changing call from a test is a
    /// transaction of its own, and the caller is charged that transaction's gas.
    function test_what_a_figure_includes() public {
        uint256 g = gasleft();
        touch.touch();
        g -= gasleft();
        console2.log("a call that does nothing, measured as the prices are", g);
    }

    function test_ascii_words() public {
        console2.log("tesla (5 bytes)", _register("tesla"));
        console2.log("32 ASCII bytes", _register(_repeat("a", 32)));
        bytes memory long = _repeat("a", 255);
        console2.log("255 ASCII bytes", _register(long));
    }

    function test_ordinary_words_outside_ascii() public {
        console2.log(unicode"москва (12 bytes)", _register(bytes(unicode"москва")));
        console2.log(unicode"café (5 bytes)", _register(bytes(unicode"café")));
        console2.log(unicode"日本語 (9 bytes)", _register(bytes(unicode"日本語")));
    }

    function test_the_dearest_words_at_255_bytes() public {
        // 85 Hangul syllables (U+AC01, each three bytes)
        console2.log("85 Hangul syllables", _register(_repeat(hex"eab081", 85)));
        // 85 Chinese characters (U+65E5)
        console2.log("85 Chinese characters", _register(_repeat(hex"e697a5", 85)));
        // a letter with two accents (U+1EBF) and 126 overlay marks of class 1 (U+0334 to U+0336): the marks sort
        // before the letter's own accents, so a rule that checks the normal form must take the word apart, order
        // it, put it together and compare. It is the dearest word of ONE such check, not the dearest word.
        bytes memory w = hex"e1babf";
        for (uint256 i; i < 126; ++i) {
            w = bytes.concat(w, bytes2(uint16(0xccb4 + (i % 3))));
        }
        assertEq(w.length, 255);
        console2.log("a letter and 126 combining marks", _register(w));
    }

    /// The dearest admitted words found, by search (`test/profiles/TopicNfcVectors.t.sol`, `GRAMMAR_GAS_CEILING`).
    function test_the_dearest_words_found_at_255_bytes() public {
        // U+16127 sixty-three times, then `aaa`. U+16127 is one of the twelve scalars that are starters and can
        // also join the scalar before them, so each one is a check of its own that takes in the one before it.
        bytes memory w = bytes.concat(_repeat(hex"f09684a7", 63), "aaa");
        assertEq(w.length, 255);
        console2.log("U+16127 sixty-three times", _register(w));
        // the dearest word of the normal-form check alone (`_dearestOfTheNormalForm` there): U+0DDD U+0334, then
        // U+16127 sixty-two times with one U+0301 in the middle
        w = bytes.concat(
            hex"e0b79dccb4", _repeat(hex"f09684a7", 31), hex"cc81", _repeat(hex"f09684a7", 31)
        );
        assertEq(w.length, 255);
        console2.log("the dearest word without a joiner", _register(w));
        // the dearest word found (`_dearestFound` there): U+0626, U+16127 sixty-two times, U+200C, U+076B
        w = bytes.concat(hex"d8a6", _repeat(hex"f09684a7", 62), hex"e2808c", hex"ddab");
        assertEq(w.length, 255);
        console2.log("the dearest word found", _register(w));
    }
}

contract Touch {
    function touch() external {}
}
