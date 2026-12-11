// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {console2} from "forge-std/Test.sol";
import {TopicReadersBase} from "../readers/TopicReadersBase.sol";
import {LensReader} from "../../src/readers/LensReader.sol";
import {Action, Place, Purpose} from "../../src/interfaces/Actions.sol";
import {ILedgerReads} from "../../src/interfaces/ILedgerReads.sol";
import {IFilesPageReader} from "../../src/interfaces/Readers.sol";
import {Status} from "../../src/interfaces/Results.sol";
import {
    EfsProperties,
    E_EFS_NOT_TEXT,
    E_EFS_PROPERTY_HIDDEN
} from "../../src/lib/EfsProperties.sol";
import {EfsRead, E_EFS_NO_TYPES, E_EFS_READ, E_EFS_TOO_LONG} from "../../src/lib/EfsRead.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {Keys} from "../../src/lib/Keys.sol";

/// `displayName` and `label` behind external calls, so a revert can be expected and a read's gas measured as one
/// call.
contract NameProbe {
    function displayName(
        EfsRead.Realm memory r,
        EfsTopics.Types memory t,
        bytes32 subject,
        bytes[] memory languages,
        bytes32[] memory authors,
        uint32 maxBytes
    ) external view returns (bytes memory, uint8, uint256, bytes32) {
        return EfsProperties.displayName(r, t, subject, languages, authors, maxBytes);
    }

    function label(
        EfsRead.Realm memory r,
        bytes32 textType,
        bytes32 subject,
        bytes memory language,
        bytes32[] memory authors,
        uint32 maxBytes
    ) external view returns (bytes memory) {
        return EfsProperties.label(r, textType, subject, language, authors, maxBytes);
    }
}

/// @notice `EfsProperties.displayName`: the name a contract shows for a subject, with the fallback an app makes (a
///         label in the reader's languages in order, then the "und" label, then for a path the "und" label of its
///         last word's page, then the word itself). Every case asserts
///         the four outputs: the text, where it came from, the language index and the author. The subjects are the
///         shared place `/apps/market` (a path, `topic/1`), the word page `apps` (`topic-word/1`), a file, a home and
///         the root; the authors are alice (ranked first) and bob.
///         The gas of three calls is logged (`forge test --match-path test/consumer/DisplayName.t.sol -vv`), each
///         from cold accounts.
contract DisplayNameTest is TopicReadersBase {
    uint8 internal constant NONE = 0;
    uint8 internal constant LABEL = 1;
    uint8 internal constant TYPED = 2;
    uint8 internal constant WORD = 3;

    LensReader internal lens;
    NameProbe internal probe;
    bytes32 internal apps; // the word page of "apps": the top-level place /apps
    bytes32 internal market; // the path /apps/market
    bytes32 internal marketPage; // the word page of "market"
    bytes32 internal A; // alice
    bytes32 internal B; // bob
    bytes32 internal enKey;
    bytes32 internal undKey;

    function setUp() public override {
        super.setUp();
        lens = new LensReader(address(r.ledger), address(views), address(reads));
        probe = new NameProbe();
        bytes[] memory w = new bytes[](2);
        (w[0], w[1]) = (bytes("apps"), bytes("market"));
        (Action[] memory a, bytes[] memory b, bytes32 id) = EfsTopics.registerPath(_topicTypes(), w);
        _execAs(address(this), a, b);
        market = id;
        apps = EfsTopics.wordPageId(_topicTypes().word, "apps");
        marketPage = EfsTopics.wordPageId(_topicTypes().word, "market");
        A = Keys.principal(alice);
        B = Keys.principal(bob);
        enKey = EfsTopics.labelKey("en");
        undKey = EfsTopics.labelKey("und");
    }

    // ---- helpers ----------------------------------------------------------------------------------------------------

    function _realm() internal view returns (EfsRead.Realm memory) {
        return EfsRead.Realm(
            address(r.ledger),
            ILedgerReads(address(reads)),
            IFilesPageReader(address(0)),
            lens,
            typeIds[T_ROOT],
            typeIds[T_CHILD]
        );
    }

    function _ab() internal view returns (bytes32[] memory l) {
        l = new bytes32[](2);
        (l[0], l[1]) = (A, B);
    }

    function _langs() internal pure returns (bytes[] memory l) {
        l = new bytes[](0);
    }

    function _langs(bytes memory x) internal pure returns (bytes[] memory l) {
        l = new bytes[](1);
        l[0] = x;
    }

    function _langs(bytes memory x, bytes memory y) internal pure returns (bytes[] memory l) {
        l = new bytes[](2);
        (l[0], l[1]) = (x, y);
    }

    function _fresh() internal {
        _cool();
        vm.cool(address(lens));
        vm.cool(address(probe));
    }

    /// `who` sets (or changes) the label of `subject` in `language`: the text record, then the property.
    function _label(address who, bytes32 subject, bytes memory language, bytes memory words)
        internal
        returns (bytes32 textRecord)
    {
        Action[] memory a;
        bytes[] memory b;
        (a, b, textRecord) = EfsTopics.label(
            _topicTypes(),
            subject,
            language,
            words,
            _rev(who, Purpose.PROPERTY, subject, EfsTopics.labelKey(language))
        );
        _execAs(who, a, b);
    }

    /// `who` sets the property `key` of `subject` to any value (a record, a created subject, an address word).
    function _set(address who, bytes32 subject, bytes32 key, bytes32 value) internal {
        _act(
            who, EfsTopics.property(subject, key, value, _rev(who, Purpose.PROPERTY, subject, key))
        );
    }

    function _notThis(address who, bytes32 subject, bytes32 key) internal {
        _act(who, EfsProperties.deny(subject, key, _rev(who, Purpose.PROPERTY, subject, key)));
    }

    function _takeBack(address who, bytes32 subject, bytes32 key) internal {
        _act(who, EfsProperties.release(subject, key, _rev(who, Purpose.PROPERTY, subject, key)));
    }

    function _name(bytes32 subject, bytes[] memory languages, bytes32[] memory authors, uint32 max)
        internal
        view
        returns (bytes memory, uint8, uint256, bytes32)
    {
        return probe.displayName(_realm(), _topicTypes(), subject, languages, authors, max);
    }

    /// The four outputs of `displayName(subject, languages, authors, 255)`.
    function _expect(
        bytes32 subject,
        bytes[] memory languages,
        bytes32[] memory authors,
        bytes memory words,
        uint8 source,
        uint256 language,
        bytes32 author
    ) internal view {
        (bytes memory got, uint8 s, uint256 l, bytes32 a) = _name(subject, languages, authors, 255);
        assertEq(string(got), string(words), "text");
        assertEq(s, source, "source");
        assertEq(l, language, "language");
        assertEq(a, author, "author");
    }

    function _word(address a) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(a)));
    }

    // ---- a label in the reader's languages --------------------------------------------------------------------------

    /// (a) a label in the first language by the first author; with labels in both languages the first listed wins.
    function test_a_label_in_the_first_language_by_the_first_author() public {
        _label(alice, market, "en", "Market");
        _fresh();
        uint256 g = gasleft();
        (bytes memory got, uint8 s, uint256 l, bytes32 a) =
            _name(market, _langs("en", "fr"), _ab(), 255);
        console2.log(
            "displayName: a label in the first language by the first author (2 authors)",
            g - gasleft()
        );
        assertEq(string(got), "Market");
        assertEq(s, LABEL);
        assertEq(l, 0);
        assertEq(a, A);

        _label(alice, market, "fr", unicode"Marché");
        _expect(market, _langs("en", "fr"), _ab(), "Market", LABEL, 0, A);
        _expect(market, _langs("fr", "en"), _ab(), unicode"Marché", LABEL, 0, A);
        // both authors have an "en" label: the first listed author's
        _label(bob, market, "en", "Bob's market");
        _expect(market, _langs("en", "fr"), _ab(), "Market", LABEL, 0, A);
        bytes32[] memory ba = new bytes32[](2);
        (ba[0], ba[1]) = (B, A);
        _expect(market, _langs("en", "fr"), ba, "Bob's market", LABEL, 0, B);
    }

    /// (b) no label in the first language, one in the second.
    function test_b_no_label_in_the_first_language_one_in_the_second() public {
        _label(alice, market, "fr", unicode"Marché");
        _expect(market, _langs("en", "fr"), _ab(), unicode"Marché", LABEL, 1, A);
    }

    /// (c) the first author has no label in "en", the second has.
    function test_c_the_second_authors_label_when_the_first_has_none() public {
        _label(bob, market, "en", "Bob's market");
        _expect(market, _langs("en"), _ab(), "Bob's market", LABEL, 0, B);
    }

    /// A language comes before an author: the second author's label in the first language is shown before the
    /// first author's label in the second language.
    function test_a_language_is_tried_under_every_author_before_the_next_language() public {
        _label(alice, market, "fr", unicode"Marché");
        _label(bob, market, "en", "Bob's market");
        _expect(market, _langs("en", "fr"), _ab(), "Bob's market", LABEL, 0, B);
        _expect(market, _langs("fr", "en"), _ab(), unicode"Marché", LABEL, 0, A);
    }

    // ---- an author with no usable label is passed over --------------------------------------------------------------

    /// (d) the first author said "not this" at "en", the second has an "en" label: the second author's. `label` on
    /// the same data is hidden: the two functions answer different questions.
    function test_d_not_this_is_passed_over_where_label_is_hidden() public {
        _notThis(alice, market, enKey);
        _label(bob, market, "en", "Market");
        _expect(market, _langs("en"), _ab(), "Market", LABEL, 0, B);

        vm.expectRevert(
            abi.encodeWithSelector(
                E_EFS_PROPERTY_HIDDEN.selector, Keys.position(Purpose.PROPERTY, market, enKey)
            )
        );
        probe.label(_realm(), _topicTypes().text, market, "en", _ab(), 255);
    }

    /// "Not this" hides nothing wherever it stands in the list: before the label, between a value that is no text and
    /// the label, or after the label.
    function test_not_this_anywhere_in_the_list_hides_nothing() public {
        bytes32 C = Keys.principal(carol);
        bytes32[] memory abc = new bytes32[](3);
        (abc[0], abc[1], abc[2]) = (A, B, C);
        _set(alice, market, enKey, _word(alice));
        _notThis(bob, market, enKey);
        _label(carol, market, "en", "Carol's market");
        _expect(market, _langs("en"), abc, "Carol's market", LABEL, 0, C);
        // after the label: the label stands
        bytes32[] memory cb = new bytes32[](2);
        (cb[0], cb[1]) = (C, B);
        _expect(market, _langs("en"), cb, "Carol's market", LABEL, 0, C);
        // every listed author said "not this" or nothing: the word
        _expect(market, _langs("en"), _ab(), "market", WORD, 0, 0);
    }

    /// (e) the first author's "en" value is an address: passed over. `label` reverts on the same data.
    function test_e_an_address_value_is_passed_over() public {
        _set(alice, market, enKey, _word(alice));
        _label(bob, market, "en", "Market");
        _expect(market, _langs("en"), _ab(), "Market", LABEL, 0, B);

        vm.expectRevert(
            abi.encodeWithSelector(
                E_EFS_NOT_TEXT.selector,
                Keys.position(Purpose.PROPERTY, market, enKey),
                A,
                _word(alice),
                uint8(3),
                bytes32(0)
            )
        );
        probe.label(_realm(), _topicTypes().text, market, "en", _ab(), 255);
    }

    /// (e) the first author's "en" value is a record of another Type (the word page `apps`): passed over.
    function test_e_a_record_of_another_type_is_passed_over() public {
        _set(alice, market, enKey, apps);
        _label(bob, market, "en", "Market");
        _expect(market, _langs("en"), _ab(), "Market", LABEL, 0, B);
        // and with nobody after it, the read goes on to the word: the other record's bytes are never the name
        _expect(apps, _langs("en"), _ab(), "apps", WORD, 0, 0);
        _set(alice, apps, enKey, marketPage);
        _expect(apps, _langs("en"), _ab(), "apps", WORD, 0, 0);
    }

    /// (e) the first author's "en" value is a created subject: passed over.
    function test_e_a_created_subject_value_is_passed_over() public {
        _set(alice, market, enKey, things[0]);
        _label(bob, market, "en", "Market");
        _expect(market, _langs("en"), _ab(), "Market", LABEL, 0, B);
    }

    /// (j) a label taken back is passed over: the next author's, and with nobody else the word.
    function test_j_a_label_taken_back_is_passed_over() public {
        _label(alice, market, "en", "Market");
        _label(bob, market, "en", "Bob's market");
        _expect(market, _langs("en"), _ab(), "Market", LABEL, 0, A);
        _takeBack(alice, market, enKey);
        _expect(market, _langs("en"), _ab(), "Bob's market", LABEL, 0, B);
        _takeBack(bob, market, enKey);
        _expect(market, _langs("en"), _ab(), "market", WORD, 0, 0);
        // set again after taking back
        _label(alice, market, "en", "Market again");
        _expect(market, _langs("en"), _ab(), "Market again", LABEL, 0, A);
    }

    // ---- the typed form ("und") -------------------------------------------------------------------------------------

    /// (f) every "en" value is hidden or not a text, and an "und" label exists: the typed form, with `language`
    /// equal to `languages.length`.
    function test_f_the_typed_form_when_no_language_gives_a_text() public {
        _notThis(alice, market, enKey);
        _set(bob, market, enKey, _word(bob));
        _label(bob, market, "und", "MARKET");
        _fresh();
        uint256 g = gasleft();
        (bytes memory got, uint8 s, uint256 l, bytes32 a) = _name(market, _langs("en"), _ab(), 255);
        console2.log(
            "displayName: the typed form after 1 language with no text (2 authors)", g - gasleft()
        );
        assertEq(string(got), "MARKET");
        assertEq(s, TYPED);
        assertEq(l, 1);
        assertEq(a, B);

        _expect(market, _langs("en", "fr"), _ab(), "MARKET", TYPED, 2, B);
        // the first author's typed form comes before the second's
        _label(alice, market, "und", "Market");
        _expect(market, _langs("en", "fr"), _ab(), "Market", TYPED, 2, A);
        // "not this" at "und" is passed over too
        _notThis(alice, market, undKey);
        _expect(market, _langs("en"), _ab(), "MARKET", TYPED, 1, B);
    }

    /// (l) no languages: straight to "und", then the word.
    function test_l_no_languages_goes_to_the_typed_form_then_the_word() public {
        _expect(market, _langs(), _ab(), "market", WORD, 0, 0);
        _label(alice, market, "en", "Market");
        _expect(market, _langs(), _ab(), "market", WORD, 0, 0);
        _label(bob, market, "und", "MARKET");
        _expect(market, _langs(), _ab(), "MARKET", TYPED, 0, B);
    }

    /// A caller who lists "und" has it tried in that place: a label found there is a label of that index.
    function test_und_listed_by_the_caller_is_tried_in_its_place() public {
        _label(alice, market, "en", "Market");
        _label(alice, market, "und", "MARKET");
        _expect(market, _langs("und", "en"), _ab(), "MARKET", LABEL, 0, A);
        _expect(market, _langs("en", "und"), _ab(), "Market", LABEL, 0, A);
        _expect(market, _langs("fr", "UND"), _ab(), "MARKET", LABEL, 1, A);
        _expect(market, _langs("fr"), _ab(), "MARKET", TYPED, 1, A);
    }

    /// "und" listed by the caller and giving nothing is not read a second time: the answers are the same as without
    /// it in the list, and the call is one lens read cheaper than a list of one other language.
    function test_und_listed_by_the_caller_is_not_read_twice() public {
        _fresh();
        uint256 g = gasleft();
        (bytes memory got, uint8 s, uint256 l, bytes32 a) = _name(apps, _langs("und"), _ab(), 255);
        console2.log(
            "displayName: the word of a word page, \"und\" listed by the caller (2 authors)",
            g - gasleft()
        );
        assertEq(string(got), "apps");
        assertEq(s, WORD);
        assertEq(l, 0);
        assertEq(a, bytes32(0));
        _expect(apps, _langs("UND", "en"), _ab(), "apps", WORD, 0, 0);
        _expect(market, _langs("en", "und"), _ab(), "market", WORD, 0, 0);
        _expect(_word(alice), _langs("und"), _ab(), "", NONE, 0, 0);
        // a label in a language listed after "und" is still found
        _label(alice, market, "en", "Market");
        _expect(market, _langs("und", "en"), _ab(), "Market", LABEL, 1, A);
    }

    /// The number of lens reads, pinned (a second read of "und" would change no answer, only the cost): a word page
    /// with "und" listed is one read.
    function test_und_listed_by_the_caller_is_one_lens_read() public {
        vm.expectCall(
            address(lens), abi.encodeWithSelector(lens.resolveNoTiebreak.selector), uint64(1)
        );
        _name(apps, _langs("und"), _ab(), 255);
    }

    /// ... and a path with no label under one language is three: the language and "und" on the path, "und" on the
    /// page of its last word.
    function test_a_path_with_no_label_is_three_lens_reads() public {
        vm.expectCall(
            address(lens), abi.encodeWithSelector(lens.resolveNoTiebreak.selector), uint64(3)
        );
        _name(market, _langs("en"), _ab(), 255);
    }

    /// ... and a word page with no label under one language is two: its own "und" is not read again as its page's.
    function test_a_word_page_with_no_label_is_two_lens_reads() public {
        vm.expectCall(
            address(lens), abi.encodeWithSelector(lens.resolveNoTiebreak.selector), uint64(2)
        );
        _name(apps, _langs("en"), _ab(), 255);
    }

    /// (m) the language tag is folded: "EN" and "en" read the same key, and so do "pt-BR" and "pt-br".
    function test_m_language_case_reads_the_same_key() public {
        _label(alice, market, "en", "Market");
        _label(bob, market, "pt-BR", "Mercado");
        _expect(market, _langs("EN"), _ab(), "Market", LABEL, 0, A);
        _expect(market, _langs("en"), _ab(), "Market", LABEL, 0, A);
        _expect(market, _langs("pt-br"), _ab(), "Mercado", LABEL, 0, B);
        _expect(market, _langs("PT-BR", "en"), _ab(), "Mercado", LABEL, 0, B);
    }

    // ---- the word itself --------------------------------------------------------------------------------------------

    /// (g) no label at all on a word page: the word's bytes.
    function test_g_a_word_page_with_no_label_is_its_word() public {
        _fresh();
        uint256 g = gasleft();
        (bytes memory got, uint8 s, uint256 l, bytes32 a) = _name(apps, _langs("en"), _ab(), 255);
        console2.log(
            "displayName: the word of a word page, no label (1 language, 2 authors)", g - gasleft()
        );
        assertEq(string(got), "apps");
        assertEq(s, WORD);
        assertEq(l, 0);
        assertEq(a, bytes32(0));
        _expect(marketPage, _langs("en", "fr"), _ab(), "market", WORD, 0, 0);
    }

    /// (h) no label at all on a path: the LAST word's bytes, at two words and at three.
    function test_h_a_path_with_no_label_is_its_last_word() public {
        _fresh();
        uint256 g = gasleft();
        _name(market, _langs("en"), _ab(), 255);
        console2.log(
            "displayName: the last word of a path, no label (1 language, 2 authors)", g - gasleft()
        );
        _expect(market, _langs("en"), _ab(), "market", WORD, 0, 0);
        bytes32 stalls = _child(market, "stalls", true);
        _expect(stalls, _langs("en"), _ab(), "stalls", WORD, 0, 0);
        // a word used twice in a path is one page: /apps/market/apps is called "apps"
        bytes32 again = _child(market, "apps", false);
        _expect(again, _langs("en"), _ab(), "apps", WORD, 0, 0);
        // a label in a language on the word's page names the top-level topic /market, not this path
        _label(alice, marketPage, "en", "Market (the word)");
        _expect(market, _langs("en"), _ab(), "market", WORD, 0, 0);
        _expect(marketPage, _langs("en"), _ab(), "Market (the word)", LABEL, 0, A);
    }

    /// The typed form of a word is stored once, as the "und" label of the word's page: a path with no label of its
    /// own is called by the typed form of its LAST word (h7 to h9).
    function test_h_a_path_is_called_by_the_typed_form_of_its_last_word() public {
        _label(alice, marketPage, "und", "Market");
        _fresh();
        uint256 g = gasleft();
        (bytes memory got, uint8 s, uint256 l, bytes32 a) = _name(market, _langs("en"), _ab(), 255);
        console2.log(
            "displayName: the typed form of a path's last word (1 language, 2 authors)",
            g - gasleft()
        );
        assertEq(string(got), "Market");
        assertEq(s, TYPED);
        assertEq(l, 1);
        assertEq(a, A);
        _expect(market, _langs("en", "fr"), _ab(), "Market", TYPED, 2, A);
        _expect(market, _langs(), _ab(), "Market", TYPED, 0, A);
        // "und" listed by the caller: tried on the path in its place, and still read on the page
        _expect(market, _langs("und"), _ab(), "Market", TYPED, 1, A);
        // the page itself, as a subject, is named by its own "und" label as before
        _expect(marketPage, _langs("en"), _ab(), "Market", TYPED, 1, A);
        // every path that ends in the word shares it; a path that only passes through the word does not
        bytes32 stalls = _child(market, "stalls", true);
        bytes32 again = _child(stalls, "market", false);
        _expect(again, _langs("en"), _ab(), "Market", TYPED, 1, A);
        _expect(stalls, _langs("en"), _ab(), "stalls", WORD, 0, 0);

        // h8: a label on the path itself comes first
        _label(alice, market, "en", "Marketplace");
        _expect(market, _langs("en"), _ab(), "Marketplace", LABEL, 0, A);
        _expect(market, _langs("fr"), _ab(), "Market", TYPED, 1, A);

        // h9: the same author rule on the page: "not this" is passed over, the next author's typed form is read
        _notThis(alice, marketPage, undKey);
        _label(bob, marketPage, "und", "MARKET");
        _expect(market, _langs("fr"), _ab(), "MARKET", TYPED, 1, B);
        // a value that is no text is passed over on the page too
        _set(alice, marketPage, undKey, _word(alice));
        _expect(market, _langs("fr"), _ab(), "MARKET", TYPED, 1, B);
        // nobody listed has a typed form: the word's bytes
        _takeBack(bob, marketPage, undKey);
        _expect(market, _langs("fr"), _ab(), "market", WORD, 0, 0);
    }

    /// h10: only the LAST word's page is read. The typed form of a path's first word is not the path's name.
    function test_h_the_typed_form_of_a_first_word_is_not_the_paths_name() public {
        _label(alice, apps, "und", "Apps");
        _expect(market, _langs("en"), _ab(), "market", WORD, 0, 0);
        _expect(apps, _langs("en"), _ab(), "Apps", TYPED, 1, A);
        // where the same word is the last one, it is read: /apps/market/apps
        bytes32 again = _child(market, "apps", false);
        _expect(again, _langs("en"), _ab(), "Apps", TYPED, 1, A);
    }

    /// h11: a path's own "und" label comes before the typed form on its word's page.
    function test_h_a_paths_own_typed_form_comes_before_its_words() public {
        _label(alice, marketPage, "und", "Market");
        _label(bob, market, "und", "The Market Hall");
        _expect(market, _langs("en"), _ab(), "The Market Hall", TYPED, 1, B);
        // the path's own is by the second author and the page's by the first: the path's own still comes first
        _expect(marketPage, _langs("en"), _ab(), "Market", TYPED, 1, A);
    }

    /// A word longer than 32 bytes is read whole (the header's first word holds only 32).
    function test_a_long_word_and_a_long_label_are_read_whole() public {
        bytes memory long = EfsTopics.hexWord(keccak256("a thing")); // 66 bytes
        bytes32 page = _child(market, long, true);
        _expect(page, _langs("en"), _ab(), long, WORD, 0, 0);
        _expect(
            EfsTopics.wordPageId(_topicTypes().word, long), _langs("en"), _ab(), long, WORD, 0, 0
        );
        bytes memory name = "The market at the end of the long street"; // 40 bytes
        _label(alice, market, "en", name);
        _expect(market, _langs("en"), _ab(), name, LABEL, 0, A);
        // exactly 32 and 33 bytes: the two sides of the header word
        _label(alice, market, "en", "abcdefghijklmnopqrstuvwxyz012345");
        _expect(market, _langs("en"), _ab(), "abcdefghijklmnopqrstuvwxyz012345", LABEL, 0, A);
        _label(alice, market, "en", "abcdefghijklmnopqrstuvwxyz0123456");
        _expect(market, _langs("en"), _ab(), "abcdefghijklmnopqrstuvwxyz0123456", LABEL, 0, A);
    }

    // ---- a subject with no name of its own --------------------------------------------------------------------------

    /// (i) no label on a file, a home, the root, a created subject, an id nothing was published under, and a record
    /// of another Type: no name, and no revert.
    function test_i_a_subject_that_is_not_a_topic_has_no_name_of_its_own() public {
        bytes32 home = _word(alice);
        bytes32 file = _attach(alice, home, "report");
        bytes32 textRecord = _label(alice, market, "en", "Market"); // a text/1 record, used here as a subject

        _expect(file, _langs("en"), _ab(), "", NONE, 0, 0);
        _expect(home, _langs("en"), _ab(), "", NONE, 0, 0);
        _expect(Place.ROOT, _langs("en"), _ab(), "", NONE, 0, 0);
        _expect(things[0], _langs("en"), _ab(), "", NONE, 0, 0);
        _expect(keccak256("nothing here"), _langs("en", "fr"), _ab(), "", NONE, 0, 0);
        _expect(textRecord, _langs("en"), _ab(), "", NONE, 0, 0);
        _expect(file, _langs(), _ab(), "", NONE, 0, 0);
    }

    /// Any subject can carry a label: a file, a home and the root are named by their labels like a topic.
    function test_a_file_a_home_and_the_root_are_named_by_their_labels() public {
        bytes32 home = _word(alice);
        bytes32 file = _attach(alice, home, "report");
        _label(alice, file, "en", "Q4 report");
        _label(bob, home, "und", "Alice");
        _label(bob, Place.ROOT, "fr", "Racine");
        _expect(file, _langs("en"), _ab(), "Q4 report", LABEL, 0, A);
        _expect(home, _langs("en"), _ab(), "Alice", TYPED, 1, B);
        _expect(Place.ROOT, _langs("en", "fr"), _ab(), "Racine", LABEL, 1, B);
    }

    /// Only the listed authors are read: a label by anyone else changes nothing.
    function test_an_author_outside_the_list_names_nothing() public {
        _label(carol, market, "en", "Spam");
        _label(carol, market, "und", "SPAM");
        _expect(market, _langs("en"), _ab(), "market", WORD, 0, 0);
        bytes32[] memory one = new bytes32[](1);
        one[0] = B;
        _label(alice, market, "en", "Market");
        _expect(market, _langs("en"), one, "market", WORD, 0, 0);
    }

    // ---- each way the read cannot answer ----------------------------------------------------------------------------

    /// (k) `maxBytes` smaller than the chosen label, or than the word: the caller's limit, never "no label".
    function test_k_a_text_longer_than_the_caller_allows_reverts() public {
        // the word of a word page and of a path
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_TOO_LONG.selector, apps, uint256(4), uint256(3))
        );
        _name(apps, _langs("en"), _ab(), 3);
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_TOO_LONG.selector, marketPage, uint256(6), uint256(5))
        );
        _name(market, _langs("en"), _ab(), 5);
        (bytes memory got, uint8 s,,) = _name(market, _langs("en"), _ab(), 6);
        assertEq(string(got), "market", "the limit is inclusive");
        assertEq(s, WORD);

        // the chosen label
        bytes32 textRecord = _label(bob, market, "en", "Bob's market"); // 12 bytes
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_TOO_LONG.selector, textRecord, uint256(12), uint256(11))
        );
        _name(market, _langs("en"), _ab(), 11);
        uint256 l;
        bytes32 a;
        (got, s, l, a) = _name(market, _langs("en"), _ab(), 12);
        assertEq(string(got), "Bob's market");
        assertEq(s, LABEL);
        assertEq(l, 0);
        assertEq(a, B);

        // the limit applies to the text chosen: a longer label of a later author is never looked at ...
        _label(alice, market, "en", "Market"); // 6 bytes, first author
        (got, s, l, a) = _name(market, _langs("en"), _ab(), 6);
        assertEq(string(got), "Market");
        assertEq(a, A);
        // ... and a too-long chosen label is not passed over for a shorter one after it
        bytes32[] memory ba = new bytes32[](2);
        (ba[0], ba[1]) = (B, A);
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_TOO_LONG.selector, textRecord, uint256(12), uint256(6))
        );
        _name(market, _langs("en"), ba, 6);
        // nor for the typed form or the word
        _label(alice, market, "und", "MARKET");
        _takeBack(alice, market, enKey);
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_TOO_LONG.selector, textRecord, uint256(12), uint256(6))
        );
        _name(market, _langs("en"), _ab(), 6);

        // the typed form on a path's word page: too long is not passed over for the word's bytes
        bytes32 stalls = _child(market, "stalls", true);
        bytes32 typed =
            _label(alice, EfsTopics.wordPageId(_topicTypes().word, "stalls"), "und", "The Stalls");
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_TOO_LONG.selector, typed, uint256(10), uint256(6))
        );
        _name(stalls, _langs("en"), _ab(), 6);
        (got, s, l, a) = _name(stalls, _langs("en"), _ab(), 10);
        assertEq(string(got), "The Stalls");
        assertEq(s, TYPED);
        assertEq(l, 1);
        assertEq(a, A);
    }

    /// A read that cannot be made is a revert, never "no name": no authors, no Type ids, a ledger that is not there.
    function test_a_read_that_cannot_be_made_reverts() public {
        _label(alice, market, "en", "Market");
        EfsRead.Realm memory rm = _realm();
        EfsTopics.Types memory t = _topicTypes();

        // no authors: the reader's refusal, not "no label, so the word"
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_READ.selector, EfsRead.WHAT_STATEMENT, Status.INVALID)
        );
        probe.displayName(rm, t, market, _langs("en"), new bytes32[](0), 255);
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_READ.selector, EfsRead.WHAT_STATEMENT, Status.INVALID)
        );
        probe.displayName(rm, t, market, _langs(), new bytes32[](0), 255);

        // a zero Type id: no label or word could be told from another record
        EfsTopics.Types memory z = _topicTypes();
        z.text = 0;
        vm.expectRevert(E_EFS_NO_TYPES.selector);
        probe.displayName(rm, z, market, _langs("en"), _ab(), 255);
        z = _topicTypes();
        z.word = 0;
        vm.expectRevert(E_EFS_NO_TYPES.selector);
        probe.displayName(rm, z, market, _langs("en"), _ab(), 255);
        z = _topicTypes();
        z.topic = 0;
        vm.expectRevert(E_EFS_NO_TYPES.selector);
        probe.displayName(rm, z, market, _langs("en"), _ab(), 255);

        // a ledger address with no ledger: the label's record cannot be read ...
        rm.ledger = address(0xdead);
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_READ.selector, EfsRead.WHAT_HEADER, Status.UNKNOWN)
        );
        probe.displayName(rm, t, market, _langs("en"), _ab(), 255);
        // ... and where there is no label, "is the subject a record" cannot be answered: not NAME_NONE
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_READ.selector, EfsRead.WHAT_HEADER, Status.UNKNOWN)
        );
        probe.displayName(rm, t, _word(alice), _langs("en"), _ab(), 255);
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_READ.selector, EfsRead.WHAT_HEADER, Status.UNKNOWN)
        );
        probe.displayName(rm, t, apps, _langs("en"), _ab(), 255);
    }
}
