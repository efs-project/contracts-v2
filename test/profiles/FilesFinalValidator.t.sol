// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Test} from "forge-std/Test.sol";
import {ActionKind, Place, Purpose} from "../../src/interfaces/Actions.sol";
import {Effect} from "../../src/interfaces/Index.sol";
import {IIndexHook} from "../../src/interfaces/IIndexHook.sol";
import {CodeScan} from "../../src/lib/CodeScan.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {FilesFinalValidator} from "../../src/profiles/FilesFinalValidator.sol";
import {E_FILES_FINAL, FilesProfile} from "../../src/profiles/FilesProfile.sol";
import {FilesIndexStub, FilesLedgerStub} from "../harness/doubles/FilesDoubles.sol";

/// @notice `FilesFinalValidator.validate` against a stub ledger, called as a stub index (its `ledger()` is the
///         stub): every law of design §12.2 and the prototype's `FilesFinalValidator`/`FilesDirectoryProfile`
///         placement cases at the hook level (the same cases through the real kernel are in `FilesRecipes`).
contract FilesFinalValidatorTest is Test {
    FilesLedgerStub internal ledger;
    FilesIndexStub internal index;
    FilesFinalValidator internal v;

    bytes32 internal constant NAME_TYPE = keccak256("test/files/name-type");
    bytes32 internal constant DIR_TYPE = keccak256("test/files/directory-type");
    bytes32 internal constant OTHER_TYPE = keccak256("test/files/binary-type");
    bytes32 internal constant ROOT_TYPE = keccak256("test/files/root-type");
    bytes32 internal constant CHILD_TYPE = keccak256("test/files/child-type");
    bytes32 internal constant TOPIC_TYPE = keccak256("test/topics/topic-type");
    bytes32 internal constant WORD_TYPE = keccak256("test/topics/word-type");
    bytes32 internal constant ROOT_REV = keccak256("FILE's root revision");
    bytes32 internal constant CHILD_REV = keccak256("FILE's child revision");
    bytes32 internal constant OTHER_FILE = keccak256("another file subject");
    bytes32 internal constant OTHER_ROOT = keccak256("OTHER_FILE's root revision");
    bytes32 internal constant WORD_A = keccak256("page of a");
    bytes32 internal constant WORD_B = keccak256("page of b");
    bytes32 internal constant PATH_AB = keccak256("/a/b");
    bytes32 internal constant PATH_LATE = keccak256("/a/late");
    bytes32 internal constant PATH_ABC = keccak256("/a/b/c");
    bytes32 internal constant PATH_BA = keccak256("/b/a");
    bytes32 internal constant PARENT = keccak256("parent directory record");
    bytes32 internal constant CHILD_DIR = keccak256("child directory record");
    bytes32 internal constant FILE = keccak256("file subject");
    bytes32 internal constant ROLE = keccak256("readme.txt");
    uint64 internal constant TERMINAL = 50;

    function setUp() public {
        ledger = new FilesLedgerStub();
        index = new FilesIndexStub(address(ledger));
        v = new FilesFinalValidator(
            NAME_TYPE, DIR_TYPE, ROOT_TYPE, CHILD_TYPE, TOPIC_TYPE, WORD_TYPE
        );
        ledger.setRecord(Keys.recordFromHash(NAME_TYPE, ROLE), NAME_TYPE, 3, 10);
        ledger.setRecord(PARENT, DIR_TYPE, 1, 32);
        ledger.setRecord(CHILD_DIR, DIR_TYPE, 2, 32);
        ledger.setSubject(FILE, 4);
        ledger.setSubject(OTHER_FILE, 4);
        // revisions: a root names its file in word 0, a child in word 1 (word 0 is its parent revision)
        ledger.setRecord(ROOT_REV, ROOT_TYPE, 5, 69);
        ledger.setBodyWord(ROOT_REV, 0, FILE);
        ledger.setRecord(CHILD_REV, CHILD_TYPE, 6, 101);
        ledger.setBodyWord(CHILD_REV, 0, ROOT_REV);
        ledger.setBodyWord(CHILD_REV, 1, FILE);
        ledger.setRecord(OTHER_ROOT, ROOT_TYPE, 5, 69);
        ledger.setBodyWord(OTHER_ROOT, 0, OTHER_FILE);
        // topics: two word pages and a path admitted early, a path admitted at TERMINAL - 3
        ledger.setRecord(WORD_A, WORD_TYPE, 7, 1);
        ledger.setRecord(WORD_B, WORD_TYPE, 7, 1);
        ledger.setRecord(PATH_AB, TOPIC_TYPE, 8, 64);
        ledger.setRecord(PATH_LATE, TOPIC_TYPE, TERMINAL - 3, 64);
        // a path record names its parent in body word 0
        ledger.setBodyWord(PATH_AB, 0, WORD_A);
        ledger.setBodyWord(PATH_LATE, 0, WORD_A);
        ledger.setRecord(PATH_ABC, TOPIC_TYPE, 9, 64);
        ledger.setBodyWord(PATH_ABC, 0, PATH_AB);
        ledger.setRecord(PATH_BA, TOPIC_TYPE, 9, 64);
        ledger.setBodyWord(PATH_BA, 0, WORD_B);
    }

    function _bind(uint8 leaf, bytes32 subject, bytes32 role, bytes32 target, uint8 targetKind)
        internal
        pure
        returns (Effect memory e)
    {
        e.kind = ActionKind.BIND;
        e.leaf = leaf;
        e.admission = TERMINAL - 5 + leaf;
        e.purpose = Purpose.FOLDER;
        e.subject = subject;
        e.role = role;
        e.target = target;
        e.targetKind = targetKind;
        e.transitionKind = 1;
    }

    function _list(Effect memory a) internal pure returns (Effect[] memory l) {
        l = new Effect[](2);
        l[0] = a;
        l[1].kind = ActionKind.CREATE; // the terminal admission
        l[1].leaf = 9;
        l[1].admission = TERMINAL;
    }

    function _validate(Effect[] memory effects) internal returns (bool ok, bytes memory ret) {
        vm.prank(address(index));
        (ok, ret) = address(v)
            .staticcall(abi.encodeCall(IIndexHook.validate, (uint64(1), effects, new bytes32[](0))));
    }

    function _ok(Effect[] memory effects) internal {
        (bool ok, bytes memory ret) = _validate(effects);
        assertTrue(ok, "validated");
        assertEq(ret, abi.encode(IIndexHook.validate.selector), "echoes the selector");
    }

    function _bad(Effect[] memory effects, uint8 code, uint8 leaf) internal {
        (bool ok, bytes memory ret) = _validate(effects);
        assertFalse(ok, "refused");
        assertEq(ret, abi.encodeWithSelector(E_FILES_FINAL.selector, code, leaf));
    }

    // ---- accepted placements ------------------------------------------------------------------------------------

    function test_a_file_and_a_directory_placement() public {
        _ok(_list(_bind(0, PARENT, ROLE, FILE, 2)));
        _ok(_list(_bind(0, PARENT, ROLE, CHILD_DIR, 1)));
        // a nested placement under a directory that is itself placed (the parent is any directory record)
        _ok(_list(_bind(0, CHILD_DIR, ROLE, FILE, 2)));
    }

    function test_nothing_to_judge() public {
        _ok(new Effect[](0));
        // PUBLISH/CREATE effects, FOLDER and HEAD removals and unnamed purposes are never judged
        Effect memory head = _bind(0, FILE, 0, 0, 0);
        head.purpose = Purpose.HEAD;
        head.kind = ActionKind.UNBIND;
        head.transitionKind = 3;
        _ok(_list(head));
        head.kind = ActionKind.RELEASE;
        head.transitionKind = 4;
        _ok(_list(head));
        Effect memory other = _bind(0, keccak256("anything"), 0, keccak256("anything"), 1);
        other.purpose = keccak256("efs/purpose/some-app/1");
        _ok(_list(other));
        other.targetKind = 3; // an address target is judged for HEAD and FOLDER only
        other.target = bytes32(uint256(0xBA5ED));
        _ok(_list(other));
        Effect memory mask = _bind(0, keccak256("no parent"), keccak256("no name"), 0, 0);
        mask.kind = ActionKind.UNBIND;
        _ok(_list(mask));
        mask.kind = ActionKind.RELEASE;
        _ok(_list(mask));
        Effect memory pub;
        pub.kind = ActionKind.PUBLISH;
        pub.admission = TERMINAL;
        pub.purpose = Purpose.FOLDER; // a forged purpose on a publish effect is still not a bind
        Effect[] memory one = new Effect[](1);
        one[0] = pub;
        _ok(one);
    }

    function test_a_name_published_after_the_bind_in_the_same_publication() public {
        bytes32 late = keccak256("later");
        ledger.setRecord(Keys.recordFromHash(NAME_TYPE, late), NAME_TYPE, TERMINAL, 5);
        _ok(_list(_bind(0, PARENT, late, FILE, 2)));
    }

    // ---- refused placements ----------------------------------------------------------------------------------------

    function test_the_name_must_exist_by_the_terminal_admission() public {
        _bad(_list(_bind(0, PARENT, keccak256("never published"), FILE, 2)), 1, 0);
        bytes32 future = keccak256("future");
        ledger.setRecord(Keys.recordFromHash(NAME_TYPE, future), NAME_TYPE, TERMINAL + 1, 6);
        _bad(_list(_bind(0, PARENT, future, FILE, 2)), 1, 0);
        // a record at the derived id under another Type (only a stub can show this) is not a name
        bytes32 forged = keccak256("forged");
        ledger.setRecord(Keys.recordFromHash(NAME_TYPE, forged), OTHER_TYPE, 1, 6);
        _bad(_list(_bind(0, PARENT, forged, FILE, 2)), 1, 0);
        // the name record of ANOTHER name Type does not count
        bytes32 otherName = keccak256("other.txt");
        ledger.setRecord(Keys.recordFromHash(OTHER_TYPE, otherName), OTHER_TYPE, 1, 9);
        _bad(_list(_bind(0, PARENT, otherName, FILE, 2)), 1, 0);
    }

    // L FilesDirectory test_nonexistent_parent / test_file_subject_parent / test_unrelated_record_parent
    function test_the_parent_must_be_a_directory_record() public {
        _bad(_list(_bind(0, bytes32(uint256(1) << 160), ROLE, FILE, 2)), 2, 0); // the lowest non-address word
        _bad(_list(_bind(0, FILE, ROLE, CHILD_DIR, 1)), 2, 0); // a file subject is not a directory
        bytes32 unrelated = keccak256("forged-directory");
        ledger.setRecord(unrelated, OTHER_TYPE, 1, 32);
        _bad(_list(_bind(0, unrelated, ROLE, FILE, 2)), 2, 0);
        bytes32 late = keccak256("a directory admitted later");
        ledger.setRecord(late, DIR_TYPE, TERMINAL + 1, 32);
        _bad(_list(_bind(0, late, ROLE, FILE, 2)), 2, 0);
    }

    /// A shared path (a `topic/1` or `topic-word/1` record) is a valid parent when it was registered strictly before
    /// the statement. Leaf i is admitted at TERMINAL - 5 + i; PATH_LATE is registered at TERMINAL - 3.
    function test_the_parent_may_be_a_topic_registered_strictly_before() public {
        _ok(_list(_bind(0, WORD_A, ROLE, FILE, 2))); // /a/readme.txt
        _ok(_list(_bind(0, PATH_AB, ROLE, FILE, 2))); // /a/b/readme.txt
        _bad(_list(_bind(0, PATH_LATE, ROLE, FILE, 2)), 2, 0); // registered after the statement
        _bad(_list(_bind(2, PATH_LATE, ROLE, FILE, 2)), 2, 2); // registered at the statement's own admission
        _ok(_list(_bind(3, PATH_LATE, ROLE, FILE, 2))); // registered one admission before
        // the name law and the target laws still hold at a path
        _bad(_list(_bind(0, PATH_AB, keccak256("missing"), FILE, 2)), 1, 0);
        _bad(_list(_bind(0, PATH_AB, ROLE, PATH_AB, 1)), 3, 0); // self-link
        _bad(_list(_bind(0, PATH_AB, ROLE, WORD_B, 1)), 5, 0); // a record target is a directory record only
        _ok(_list(_bind(0, PATH_AB, ROLE, CHILD_DIR, 1)));
        // a first "not this" at a path obeys the same parent law
        Effect memory m = _bind(0, PATH_AB, ROLE, 0, 0);
        m.kind = ActionKind.UNBIND;
        m.transitionKind = 6;
        _ok(_list(m));
        m.subject = PATH_LATE;
        _bad(_list(m), 2, 0);
    }

    // L FilesDirectory test_self_link_raw_ingress_rejected, test_unrelated_record_target_raw_ingress_rejected,
    // test_lookalike_type_with_wrong_rule_is_not_a_directory
    function test_the_target_is_a_file_subject_or_another_directory() public {
        _bad(_list(_bind(0, PARENT, ROLE, PARENT, 1)), 3, 0);
        bytes32 notAFile = keccak256("not-a-file");
        ledger.setRecord(notAFile, OTHER_TYPE, 1, 10);
        _bad(_list(_bind(0, PARENT, ROLE, notAFile, 1)), 5, 0);
        _bad(_list(_bind(0, PARENT, ROLE, Keys.recordFromHash(NAME_TYPE, ROLE), 1)), 5, 0); // a name
        _bad(_list(_bind(0, PARENT, ROLE, keccak256("no such subject"), 2)), 4, 0);
        bytes32 lateFile = keccak256("created later");
        ledger.setSubject(lateFile, TERMINAL + 1);
        _bad(_list(_bind(0, PARENT, ROLE, lateFile, 2)), 4, 0);
        bytes32 lateDir = keccak256("directory later");
        ledger.setRecord(lateDir, DIR_TYPE, TERMINAL + 1, 32);
        _bad(_list(_bind(0, PARENT, ROLE, lateDir, 1)), 5, 0);
        _bad(_list(_bind(0, PARENT, ROLE, FILE, 0)), 6, 0);
        _bad(_list(_bind(0, PARENT, ROLE, FILE, 3)), 6, 0);
    }

    /// An ADDRESS target (kind 3): HEAD is refused with 7 and FOLDER with 6 (this profile's readers cannot serve
    /// either pointing at an address), TAG is admitted (its subject is a registered topic; the target is never
    /// judged), and a purpose the profile does not name is not judged.
    function test_address_targets_by_purpose() public {
        bytes32 addr = bytes32(uint256(uint160(address(0xADD))));
        Effect memory e = _bind(0, FILE, 0, addr, 3);
        e.purpose = Purpose.HEAD;
        _bad(_list(e), 7, 0);
        _bad(_list(_bind(0, PARENT, ROLE, addr, 3)), 6, 0);
        Effect memory t = _bind(0, WORD_A, addr, addr, 3);
        t.purpose = Purpose.TAG;
        _ok(_list(t));
        e.purpose = keccak256("third-party/purpose/1");
        _ok(_list(e));
        // the property purpose a later profile adds is another app's purpose here
        e.purpose = keccak256("efs/purpose/property/1");
        _ok(_list(e));
    }

    function test_the_refusal_names_the_offending_leaf() public {
        Effect[] memory l = new Effect[](4);
        l[0] = _bind(0, PARENT, ROLE, FILE, 2);
        l[1] = _bind(1, CHILD_DIR, ROLE, FILE, 2);
        l[2] = _bind(2, PARENT, keccak256("missing"), FILE, 2);
        l[3] = _bind(3, PARENT, ROLE, FILE, 2);
        l[3].admission = TERMINAL;
        _bad(l, 1, 2);
        l[2] = _bind(2, PARENT, ROLE, CHILD_DIR, 1);
        _ok(l);
    }

    // ---- HEAD: the target is a revision of the bind's own file -------------------------------------------------

    function _headBind(bytes32 file, bytes32 target, uint8 targetKind, uint8 transition)
        internal
        pure
        returns (Effect memory e)
    {
        e = _bind(0, file, 0, target, targetKind);
        e.purpose = Purpose.HEAD;
        e.transitionKind = transition;
    }

    function test_head_admits_a_revision_of_its_own_file() public {
        for (uint8 tk = 1; tk <= 5; tk += 1) {
            if (tk == 3 || tk == 4) continue; // MASK and RELEASE are not BIND-kind effects
            _ok(_list(_headBind(FILE, ROOT_REV, 1, tk)));
            _ok(_list(_headBind(FILE, CHILD_REV, 1, tk)));
        }
    }

    function test_head_refuses_anything_else() public {
        // another file's root; FILE's revisions under OTHER_FILE's HEAD
        _bad(_list(_headBind(FILE, OTHER_ROOT, 1, 1)), 8, 0);
        _bad(_list(_headBind(OTHER_FILE, ROOT_REV, 1, 1)), 8, 0);
        _bad(_list(_headBind(OTHER_FILE, CHILD_REV, 1, 1)), 8, 0);
        // a child whose word 0 (its parent revision) happens to be the subject is not the file word
        _bad(_list(_headBind(ROOT_REV, CHILD_REV, 1, 1)), 8, 0);
        // records of other Types: a name, a directory, an arbitrary record whose word 0 is the file
        _bad(_list(_headBind(FILE, Keys.recordFromHash(NAME_TYPE, ROLE), 1, 1)), 8, 0);
        _bad(_list(_headBind(FILE, PARENT, 1, 1)), 8, 0);
        bytes32 lookalike = keccak256("a record of another Type naming FILE");
        ledger.setRecord(lookalike, OTHER_TYPE, 5, 64);
        ledger.setBodyWord(lookalike, 0, FILE);
        _bad(_list(_headBind(FILE, lookalike, 1, 1)), 8, 0);
        // a subject target (the file itself, another file); a HEAD at a folder's record id
        _bad(_list(_headBind(FILE, FILE, 2, 1)), 8, 0);
        _bad(_list(_headBind(FILE, OTHER_FILE, 2, 1)), 8, 0);
        _bad(_list(_headBind(PARENT, ROOT_REV, 1, 1)), 8, 0);
        // judged on a re-bind and a restore too; an address keeps its own code
        _bad(_list(_headBind(FILE, OTHER_ROOT, 1, 2)), 8, 0);
        _bad(_list(_headBind(FILE, OTHER_ROOT, 1, 5)), 8, 0);
        _bad(_list(_headBind(FILE, bytes32(uint256(0xBA5ED)), 3, 1)), 7, 0);
        // a record target that is not a record at all (only a stub can claim kind 1 for it)
        _bad(_list(_headBind(FILE, keccak256("no such record"), 1, 1)), 8, 0);
        // a zero file word never matches, even for a zero subject: a root whose word 0 was never set
        bytes32 blank = keccak256("a root with no file word");
        ledger.setRecord(blank, ROOT_TYPE, 5, 69);
        _bad(_list(_headBind(bytes32(0), blank, 1, 1)), 8, 0);
        // a revision admitted after the terminal admission (only a stub can show this)
        bytes32 late = keccak256("a later root of FILE");
        ledger.setRecord(late, ROOT_TYPE, TERMINAL + 1, 69);
        ledger.setBodyWord(late, 0, FILE);
        _bad(_list(_headBind(FILE, late, 1, 1)), 8, 0);
    }

    // ---- homes ---------------------------------------------------------------------------------------------------

    function test_a_home_is_a_folder_parent() public {
        _ok(_list(_bind(0, bytes32(uint256(uint160(address(0xBEEF)))), ROLE, FILE, 2)));
        _ok(_list(_bind(0, bytes32(uint256(1)), ROLE, FILE, 2))); // a precompile: an ordinary home
        _ok(_list(_bind(0, bytes32(uint256(type(uint160).max)), ROLE, CHILD_DIR, 1)));
        // the other laws still hold under a home
        _bad(_list(_bind(0, bytes32(uint256(7)), keccak256("unnamed"), FILE, 2)), 1, 0);
        _bad(_list(_bind(0, bytes32(uint256(7)), ROLE, bytes32(uint256(7)), 3)), 3, 0);
        _bad(_list(_bind(0, bytes32(uint256(7)), ROLE, bytes32(uint256(8)), 3)), 6, 0);
    }

    // ---- TAG: a first statement stands on a registered topic or a home ------------------------------------------

    function _stmt(bytes32 purpose, bytes32 subject, bytes32 role, uint8 kind, uint8 transition)
        internal
        pure
        returns (Effect memory e)
    {
        e = _bind(0, subject, role, kind == ActionKind.BIND ? role : bytes32(0), 1);
        e.purpose = purpose;
        e.kind = kind;
        e.transitionKind = transition;
        if (kind != ActionKind.BIND) e.targetKind = 0;
    }

    function test_tag_first_statements() public {
        bytes32 thing = FILE;
        // a word page, a path, a home: admitted for a first assert and a first lone negative
        bytes32[3] memory ok = [WORD_A, PATH_AB, bytes32(uint256(uint160(address(0xBEEF))))];
        for (uint256 i; i < 3; ++i) {
            _ok(_list(_stmt(Purpose.TAG, ok[i], thing, ActionKind.BIND, 1)));
            _ok(_list(_stmt(Purpose.TAG, ok[i], thing, ActionKind.UNBIND, 6)));
        }
        // anything else: an unregistered word, a directory, a file subject, a name
        bytes32[4] memory bad =
            [keccak256("never registered"), PARENT, FILE, Keys.recordFromHash(NAME_TYPE, ROLE)];
        for (uint256 i; i < 4; ++i) {
            _bad(_list(_stmt(Purpose.TAG, bad[i], thing, ActionKind.BIND, 1)), 9, 0);
            _bad(_list(_stmt(Purpose.TAG, bad[i], thing, ActionKind.UNBIND, 6)), 9, 0);
        }
    }

    function test_tag_topic_must_be_registered_strictly_before() public {
        // _bind puts leaf 0 at TERMINAL - 5; PATH_LATE is admitted at TERMINAL - 3
        _bad(_list(_stmt(Purpose.TAG, PATH_LATE, FILE, ActionKind.BIND, 1)), 9, 0);
        Effect memory e = _stmt(Purpose.TAG, PATH_LATE, FILE, ActionKind.BIND, 1);
        e.admission = TERMINAL - 3; // the topic's own admission is not before it
        _bad(_list(e), 9, 0);
        e.admission = TERMINAL - 2; // one later: admitted
        _ok(_list(e));
    }

    /// Later transitions on an existing binding are never judged by the subject law: an unregistered subject
    /// passes as a re-bind, a mask, a release and a restore (an author can always mask or release; a re-assert on an
    /// existing position creates nothing new). The target law (code 14) still applies to the BINDs; `_stmt` targets
    /// the role.
    function test_tag_later_transitions_are_never_judged() public {
        bytes32 nowhere = keccak256("never registered");
        _ok(_list(_stmt(Purpose.TAG, nowhere, FILE, ActionKind.BIND, 2)));
        _ok(_list(_stmt(Purpose.TAG, nowhere, FILE, ActionKind.UNBIND, 3)));
        _ok(_list(_stmt(Purpose.TAG, nowhere, FILE, ActionKind.RELEASE, 4)));
        _ok(_list(_stmt(Purpose.TAG, nowhere, FILE, ActionKind.BIND, 5)));
    }

    // ---- TAG: every BIND targets its own role (code 14) ---------------------------------------------------------

    /// role != target is refused on a first bind (1), a re-bind (2) and a restore (5), on a topic and on a home.
    function test_tag_target_must_be_the_role() public {
        bytes32 home = bytes32(uint256(uint160(address(0xBEEF))));
        bytes32[2] memory subjects = [WORD_A, home];
        uint8[3] memory transitions = [uint8(1), 2, 5];
        for (uint256 i; i < 2; ++i) {
            for (uint256 j; j < 3; ++j) {
                Effect memory e =
                    _stmt(Purpose.TAG, subjects[i], FILE, ActionKind.BIND, transitions[j]);
                e.target = OTHER_FILE;
                _bad(_list(e), 14, 0);
                e.target = bytes32(0); // a zero target is not the role either
                _bad(_list(e), 14, 0);
            }
        }
        // the subject law runs first on a first statement: an unregistered subject is still code 9
        Effect memory f =
            _stmt(Purpose.TAG, keccak256("never registered"), FILE, ActionKind.BIND, 1);
        f.target = OTHER_FILE;
        _bad(_list(f), 9, 0);
        // the refusal names the offending leaf
        Effect[] memory l = _list(_stmt(Purpose.TAG, WORD_A, FILE, ActionKind.BIND, 1));
        Effect[] memory two = new Effect[](3);
        two[0] = l[0];
        two[1] = _stmt(Purpose.TAG, WORD_A, ROLE, ActionKind.BIND, 1);
        two[1].leaf = 1;
        two[1].admission = l[0].admission + 1;
        two[1].target = FILE;
        two[2] = l[1];
        _bad(two, 14, 1);
    }

    /// role == target is admitted whatever the thing: a file subject, a record of any Type, an address.
    function test_tag_target_equal_to_role_is_admitted() public {
        bytes32 addr = bytes32(uint256(uint160(address(0xA11CE))));
        bytes32[4] memory things = [FILE, CHILD_REV, PARENT, addr];
        uint8[4] memory kinds = [uint8(2), 1, 1, 3]; // subject, record, record, address
        uint8[3] memory transitions = [uint8(1), 2, 5];
        for (uint256 i; i < 4; ++i) {
            for (uint256 j; j < 3; ++j) {
                Effect memory e =
                    _stmt(Purpose.TAG, WORD_A, things[i], ActionKind.BIND, transitions[j]);
                e.targetKind = kinds[i];
                _ok(_list(e));
            }
        }
    }

    /// A mask, a release and a lone negative carry no target and are never judged by the target law.
    function test_tag_masks_and_releases_are_not_judged_for_the_target() public {
        Effect memory e = _stmt(Purpose.TAG, WORD_A, FILE, ActionKind.UNBIND, 3);
        e.target = OTHER_FILE; // whatever the effect says, an UNBIND is not judged by it
        _ok(_list(e));
        e = _stmt(Purpose.TAG, WORD_A, FILE, ActionKind.RELEASE, 4);
        e.target = OTHER_FILE;
        _ok(_list(e));
        e = _stmt(Purpose.TAG, WORD_A, FILE, ActionKind.UNBIND, 6);
        e.target = OTHER_FILE;
        _ok(_list(e));
    }

    // ---- a first "not this" names something that exists (codes 15, 1, 2) ----------------------------------------------

    /// TAG first mask: the role is a record first admitted strictly before, a subject created strictly before, or an
    /// address-shaped word; zero, a random word, and anything first seen at or after the statement are refused (15).
    function test_tag_first_mask_names_something_that_exists() public {
        bytes32 addr = bytes32(uint256(uint160(address(0xA11CE))));
        // admitted: a file subject, a record of any Type (a revision, a directory, a topic), an address, a precompile
        bytes32[6] memory ok = [FILE, CHILD_REV, PARENT, PATH_AB, addr, bytes32(uint256(1))];
        for (uint256 i; i < ok.length; ++i) {
            _ok(_list(_stmt(Purpose.TAG, WORD_A, ok[i], ActionKind.UNBIND, 6)));
        }
        // refused: zero, a random word, a record or a subject first seen at the statement's admission or later (only
        // a stub can show a subject at or after it; a record later in the same publication is the real case)
        bytes32 laterRecord = keccak256("a record published later in the same publication");
        ledger.setRecord(laterRecord, OTHER_TYPE, TERMINAL - 4, 10);
        bytes32 sameRecord = keccak256("a record published by the same admission");
        ledger.setRecord(sameRecord, OTHER_TYPE, TERMINAL - 5, 10);
        bytes32 laterSubject = keccak256("a subject created later");
        ledger.setSubject(laterSubject, TERMINAL - 4);
        bytes32[5] memory bad =
            [bytes32(0), keccak256("a random word"), laterRecord, sameRecord, laterSubject];
        for (uint256 i; i < bad.length; ++i) {
            _bad(_list(_stmt(Purpose.TAG, WORD_A, bad[i], ActionKind.UNBIND, 6)), 15, 0);
        }
        // the subject law runs first
        _bad(_list(_stmt(Purpose.TAG, keccak256("nowhere"), 0, ActionKind.UNBIND, 6)), 9, 0);
        // a later mask or release of an existing binding is never judged, whatever the role
        for (uint256 i; i < bad.length; ++i) {
            _ok(_list(_stmt(Purpose.TAG, WORD_A, bad[i], ActionKind.UNBIND, 3)));
            _ok(_list(_stmt(Purpose.TAG, WORD_A, bad[i], ActionKind.RELEASE, 4)));
        }
        // one admission later the record counts
        Effect memory e = _stmt(Purpose.TAG, WORD_A, laterRecord, ActionKind.UNBIND, 6);
        e.admission = TERMINAL - 3;
        _ok(_list(e));
    }

    /// FOLDER first mask: the name law (1) and the parent law (2) apply; the target laws do not (a mask has none).
    function test_folder_first_mask_names_a_real_entry_place() public {
        bytes32 home = bytes32(uint256(uint160(address(0xBEEF))));
        _ok(_list(_stmt(Purpose.FOLDER, PARENT, ROLE, ActionKind.UNBIND, 6)));
        _ok(_list(_stmt(Purpose.FOLDER, home, ROLE, ActionKind.UNBIND, 6)));
        Effect memory e = _stmt(Purpose.FOLDER, CHILD_DIR, ROLE, ActionKind.UNBIND, 6);
        e.target = CHILD_DIR; // whatever the effect says, a mask is not judged by a target
        _ok(_list(e));
        // a made-up name, under a directory and under a home
        _bad(_list(_stmt(Purpose.FOLDER, PARENT, keccak256("made up"), ActionKind.UNBIND, 6)), 1, 0);
        _bad(_list(_stmt(Purpose.FOLDER, home, keccak256("made up"), ActionKind.UNBIND, 6)), 1, 0);
        _bad(_list(_stmt(Purpose.FOLDER, PARENT, 0, ActionKind.UNBIND, 6)), 1, 0);
        // a non-folder subject: a file, a name record, a random word, a directory admitted later
        bytes32 lateDir = keccak256("a directory admitted later");
        ledger.setRecord(lateDir, DIR_TYPE, TERMINAL + 1, 32);
        bytes32[4] memory notFolders =
            [FILE, Keys.recordFromHash(NAME_TYPE, ROLE), keccak256("random"), lateDir];
        for (uint256 i; i < notFolders.length; ++i) {
            _bad(_list(_stmt(Purpose.FOLDER, notFolders[i], ROLE, ActionKind.UNBIND, 6)), 2, 0);
        }
        // a lone hide of another author's real entry (a first mask at a real place) is admitted, and a mask or a
        // release of an existing binding is never judged, wherever it stands
        _ok(_list(_stmt(Purpose.FOLDER, PARENT, ROLE, ActionKind.UNBIND, 6)));
        _ok(_list(_stmt(Purpose.FOLDER, FILE, keccak256("made up"), ActionKind.UNBIND, 3)));
        _ok(_list(_stmt(Purpose.FOLDER, FILE, keccak256("made up"), ActionKind.RELEASE, 4)));
    }

    // ---- SAME and BROADER --------------------------------------------------------------------------------------

    function test_relations_admitted_between_topics() public {
        bytes32[2] memory purposes = [Purpose.SAME, Purpose.BROADER];
        for (uint256 i; i < 2; ++i) {
            _ok(_list(_stmt(purposes[i], WORD_A, WORD_B, ActionKind.BIND, 1))); // word - word
            _ok(_list(_stmt(purposes[i], PATH_AB, WORD_A, ActionKind.BIND, 1))); // path - word
            _ok(_list(_stmt(purposes[i], WORD_B, PATH_AB, ActionKind.BIND, 1))); // word - path
            _ok(_list(_stmt(purposes[i], WORD_A, WORD_B, ActionKind.UNBIND, 6))); // a lone negative
        }
    }

    function test_relations_refused() public {
        bytes32[2] memory purposes = [Purpose.SAME, Purpose.BROADER];
        bytes32 nowhere = keccak256("never registered");
        for (uint256 i; i < 2; ++i) {
            bytes32 pu = purposes[i];
            _bad(_list(_stmt(pu, nowhere, WORD_B, ActionKind.BIND, 1)), 10, 0);
            _bad(_list(_stmt(pu, FILE, WORD_B, ActionKind.BIND, 1)), 10, 0);
            _bad(_list(_stmt(pu, bytes32(uint256(0xBEEF)), WORD_B, ActionKind.BIND, 1)), 10, 0); // no homes
            _bad(_list(_stmt(pu, WORD_A, nowhere, ActionKind.BIND, 1)), 11, 0);
            _bad(_list(_stmt(pu, WORD_A, PARENT, ActionKind.BIND, 1)), 11, 0);
            _bad(_list(_stmt(pu, WORD_A, WORD_A, ActionKind.BIND, 1)), 12, 0);
            _bad(_list(_stmt(pu, PATH_LATE, WORD_A, ActionKind.BIND, 1)), 10, 0); // registered later
            _bad(_list(_stmt(pu, WORD_A, PATH_LATE, ActionKind.BIND, 1)), 11, 0);
            // a lone negative needs two topics too
            _bad(_list(_stmt(pu, nowhere, WORD_B, ActionKind.UNBIND, 6)), 10, 0);
            _bad(_list(_stmt(pu, WORD_A, nowhere, ActionKind.UNBIND, 6)), 11, 0);
            _bad(_list(_stmt(pu, WORD_B, WORD_B, ActionKind.UNBIND, 6)), 12, 0);
            // every BIND names the role as its target: first, re-bind, restore
            for (uint8 tk = 1; tk <= 5; ++tk) {
                if (tk == 3 || tk == 4) continue;
                Effect memory e = _stmt(pu, WORD_A, WORD_B, ActionKind.BIND, tk);
                e.target = PATH_AB;
                _bad(_list(e), 13, 0);
            }
            // a mask and a release of an existing binding are never judged, whatever the ends
            _ok(_list(_stmt(pu, nowhere, nowhere, ActionKind.UNBIND, 3)));
            _ok(_list(_stmt(pu, nowhere, nowhere, ActionKind.RELEASE, 4)));
            // a re-bind is not a first statement: only the target law applies
            _ok(_list(_stmt(pu, nowhere, WORD_B, ActionKind.BIND, 2)));
        }
    }

    // ---- the root: a place for named entries and settings, never a topic -----------------------------------------

    /// `Place.ROOT` is the keccak256 of its name and is no home (its top 96 bits are not zero).
    function test_the_root_constant() public pure {
        assertEq(Place.ROOT, keccak256("efs/place/root/1"));
        assertEq(Place.ROOT, 0x81e7cd723585d98f97fc0d866b6437b847896328a8301d77fac943899a0a96e4);
        assertTrue(uint256(Place.ROOT) >> 160 != 0, "not address-shaped");
        assertEq(Purpose.CHILD_MARK, keccak256("efs/purpose/child-mark/1"));
        assertEq(
            Purpose.CHILD_MARK, 0xd49ef1bedf006cf50b1c57805c61a000e9925e634e49c1c5aea1d0a902c84018
        );
    }

    /// A named entry at the root: admitted for a file and a directory, and as a first "not this". The name and
    /// target laws are unchanged there.
    function test_a_named_entry_at_the_root() public {
        _ok(_list(_bind(0, Place.ROOT, ROLE, FILE, 2)));
        _ok(_list(_bind(0, Place.ROOT, ROLE, CHILD_DIR, 1)));
        Effect memory m = _stmt(Purpose.FOLDER, Place.ROOT, ROLE, ActionKind.UNBIND, 6);
        _ok(_list(m));
        // no name record for the role: code 1, as anywhere
        _bad(_list(_bind(0, Place.ROOT, keccak256("no such name"), FILE, 2)), 1, 0);
        // an address target: code 6, as anywhere
        _bad(_list(_bind(0, Place.ROOT, ROLE, bytes32(uint256(0xBA5ED)), 3)), 6, 0);
    }

    /// The root is no topic: no tag, no "not this" tag, no `same`, no `broader`, in either slot.
    function test_the_root_takes_no_tag_and_no_relation() public {
        _bad(_list(_stmt(Purpose.TAG, Place.ROOT, FILE, ActionKind.BIND, 1)), 9, 0);
        _bad(_list(_stmt(Purpose.TAG, Place.ROOT, FILE, ActionKind.UNBIND, 6)), 9, 0);
        bytes32[2] memory rel = [Purpose.SAME, Purpose.BROADER];
        for (uint256 i; i < 2; ++i) {
            _bad(_list(_stmt(rel[i], Place.ROOT, WORD_A, ActionKind.BIND, 1)), 10, 0);
            _bad(_list(_stmt(rel[i], WORD_A, Place.ROOT, ActionKind.BIND, 1)), 11, 0);
        }
    }

    /// A setting at the root is not judged, like a setting anywhere.
    function test_a_setting_at_the_root() public {
        Effect memory e = _bind(0, Place.ROOT, keccak256("label:en"), FILE, 2);
        e.purpose = Purpose.PROPERTY;
        _ok(_list(e));
    }

    // ---- CHILD_MARK, the folder mark: codes 17, 18 and 19 -----------------------------------------------------------

    /// (the root, a top-level place), (a top-level place, its child), (a path, its child): admitted as a first yes
    /// and as a first "not this".
    function test_mark_first_statements() public {
        bytes32[3] memory parents = [Place.ROOT, WORD_A, PATH_AB];
        bytes32[3] memory children = [WORD_A, PATH_AB, PATH_ABC];
        for (uint256 i; i < 3; ++i) {
            _ok(_list(_stmt(Purpose.CHILD_MARK, parents[i], children[i], ActionKind.BIND, 1)));
            _ok(_list(_stmt(Purpose.CHILD_MARK, parents[i], children[i], ActionKind.UNBIND, 6)));
        }
    }

    /// Code 17: the parent is the root or a topic registered strictly before the statement. A home, a directory, a
    /// file, a name record and an unregistered id are no parent for a mark, for either sign.
    function test_mark_parent_is_the_root_or_a_registered_topic() public {
        bytes32[5] memory bad = [
            keccak256("never registered"),
            PARENT,
            FILE,
            Keys.recordFromHash(NAME_TYPE, ROLE),
            bytes32(uint256(uint160(address(0xBEEF))))
        ];
        for (uint256 i; i < 5; ++i) {
            _bad(_list(_stmt(Purpose.CHILD_MARK, bad[i], PATH_AB, ActionKind.BIND, 1)), 17, 0);
            _bad(_list(_stmt(Purpose.CHILD_MARK, bad[i], PATH_AB, ActionKind.UNBIND, 6)), 17, 0);
        }
        // registered strictly before: PATH_LATE is admitted at TERMINAL - 3 and leaf 0 is at TERMINAL - 5
        bytes32 lateChild = keccak256("/a/late/x");
        ledger.setRecord(lateChild, TOPIC_TYPE, 9, 64); // the stub lets a child exist before its parent
        ledger.setBodyWord(lateChild, 0, PATH_LATE);
        Effect memory e = _stmt(Purpose.CHILD_MARK, PATH_LATE, lateChild, ActionKind.BIND, 1);
        _bad(_list(e), 17, 0);
        e.admission = TERMINAL - 3; // the parent's own admission is not before it
        _bad(_list(e), 17, 0);
        e.admission = TERMINAL - 2;
        _ok(_list(e));
    }

    /// Code 18: the role is the parent's own child, registered strictly before the statement.
    function test_mark_role_is_the_parents_child() public {
        // under the root: only a top-level place (a word page)
        bytes32[6] memory notTop = [
            PATH_AB,
            keccak256("never registered"),
            PARENT,
            FILE,
            Place.ROOT,
            bytes32(uint256(uint160(address(0xBEEF))))
        ];
        for (uint256 i; i < 6; ++i) {
            _bad(_list(_stmt(Purpose.CHILD_MARK, Place.ROOT, notTop[i], ActionKind.BIND, 1)), 18, 0);
            _bad(
                _list(_stmt(Purpose.CHILD_MARK, Place.ROOT, notTop[i], ActionKind.UNBIND, 6)), 18, 0
            );
        }
        // under /a: another top-level place, a child of another place, a grandchild, /a itself, the root, a
        // directory, a file, something unregistered, a zero role
        bytes32[9] memory notChild = [
            WORD_B,
            PATH_BA,
            PATH_ABC,
            WORD_A,
            Place.ROOT,
            PARENT,
            FILE,
            keccak256("never registered"),
            bytes32(0)
        ];
        for (uint256 i; i < 9; ++i) {
            _bad(_list(_stmt(Purpose.CHILD_MARK, WORD_A, notChild[i], ActionKind.BIND, 1)), 18, 0);
            _bad(_list(_stmt(Purpose.CHILD_MARK, WORD_A, notChild[i], ActionKind.UNBIND, 6)), 18, 0);
        }
        // a path is the parent of its own children only
        _bad(_list(_stmt(Purpose.CHILD_MARK, PATH_AB, PATH_BA, ActionKind.BIND, 1)), 18, 0);
        // registered strictly before: PATH_LATE (a child of /a) is admitted at TERMINAL - 3
        Effect memory e = _stmt(Purpose.CHILD_MARK, WORD_A, PATH_LATE, ActionKind.BIND, 1);
        _bad(_list(e), 18, 0);
        e.admission = TERMINAL - 3;
        _bad(_list(e), 18, 0);
        e.admission = TERMINAL - 2;
        _ok(_list(e));
        // a record of another Type whose word 0 is the parent is no child
        bytes32 fake = keccak256("a directory whose first word is /a");
        ledger.setRecord(fake, DIR_TYPE, 9, 64);
        ledger.setBodyWord(fake, 0, WORD_A);
        _bad(_list(_stmt(Purpose.CHILD_MARK, WORD_A, fake, ActionKind.BIND, 1)), 18, 0);
        // the parent law runs first
        _bad(_list(_stmt(Purpose.CHILD_MARK, FILE, FILE, ActionKind.BIND, 1)), 17, 0);
    }

    /// Code 19: every BIND targets its own role (first bind 1, re-bind 2, restore 5).
    function test_mark_target_must_be_the_role() public {
        uint8[3] memory transitions = [uint8(1), 2, 5];
        for (uint256 j; j < 3; ++j) {
            Effect memory e =
                _stmt(Purpose.CHILD_MARK, WORD_A, PATH_AB, ActionKind.BIND, transitions[j]);
            _ok(_list(e));
            e.target = PATH_ABC;
            _bad(_list(e), 19, 0);
            e.target = bytes32(0);
            _bad(_list(e), 19, 0);
            // the target is the role but is no record: a created subject, an address-shaped word, or no kind
            e.target = e.role;
            for (uint8 kind = 0; kind < 4; ++kind) {
                e.targetKind = kind;
                if (kind == FilesProfile.TARGET_RECORD) _ok(_list(e));
                else _bad(_list(e), 19, 0);
            }
        }
        // the refusal names the offending leaf
        Effect[] memory l = _list(_stmt(Purpose.CHILD_MARK, Place.ROOT, WORD_A, ActionKind.BIND, 1));
        Effect[] memory two = new Effect[](3);
        two[0] = l[0];
        two[1] = _stmt(Purpose.CHILD_MARK, WORD_A, PATH_AB, ActionKind.BIND, 1);
        two[1].leaf = 1;
        two[1].admission = l[0].admission + 1;
        two[1].target = WORD_A;
        two[2] = l[1];
        _bad(two, 19, 1);
    }

    /// A re-bind, a mask, a release and a restore of an existing mark are never judged by the parent and child
    /// laws: an author can always change, hide or take back what they said, whatever it names.
    function test_mark_later_transitions_are_never_judged() public {
        bytes32 nowhere = keccak256("never registered");
        _ok(_list(_stmt(Purpose.CHILD_MARK, nowhere, FILE, ActionKind.BIND, 2)));
        _ok(_list(_stmt(Purpose.CHILD_MARK, nowhere, FILE, ActionKind.UNBIND, 3)));
        _ok(_list(_stmt(Purpose.CHILD_MARK, nowhere, FILE, ActionKind.RELEASE, 4)));
        _ok(_list(_stmt(Purpose.CHILD_MARK, nowhere, FILE, ActionKind.BIND, 5)));
    }

    function test_property_is_not_judged() public {
        Effect memory e = _bind(0, FILE, keccak256("label:en"), bytes32(uint256(0xBA5ED)), 3);
        e.purpose = Purpose.PROPERTY;
        _ok(_list(e)); // an address value
        e.subject = keccak256("anything at all");
        e.target = keccak256("any record");
        e.targetKind = 1;
        _ok(_list(e));
    }

    // ---- shape -----------------------------------------------------------------------------------------------------

    function test_configuration_identity_and_fold() public view {
        assertEq(v.nameTypeId(), NAME_TYPE);
        assertEq(v.directoryTypeId(), DIR_TYPE);
        assertEq(v.rootTypeId(), ROOT_TYPE);
        assertEq(v.childTypeId(), CHILD_TYPE);
        assertEq(v.topicTypeId(), TOPIC_TYPE);
        assertEq(v.topicWordTypeId(), WORD_TYPE);
        assertEq(
            v.identity(),
            keccak256(
                abi.encode(
                    keccak256("efs/unit/files-final/2"),
                    NAME_TYPE,
                    DIR_TYPE,
                    ROOT_TYPE,
                    CHILD_TYPE,
                    TOPIC_TYPE,
                    WORD_TYPE
                )
            )
        );
        Effect memory e;
        assertEq(v.fold(e, new bytes32[](0), 1), IIndexHook.fold.selector);
    }

    function test_only_an_index_caller_gets_an_answer() public {
        // a caller without ledger() cannot be answered; one with ledger() gets that ledger's verdict
        (bool ok,) = address(v)
            .staticcall(
                abi.encodeCall(
                    IIndexHook.validate,
                    (uint64(1), _list(_bind(0, PARENT, ROLE, FILE, 2)), new bytes32[](0))
                )
            );
        assertFalse(ok, "no index, no verdict");
        FilesIndexStub elsewhere = new FilesIndexStub(address(new FilesLedgerStub()));
        vm.prank(address(elsewhere));
        (ok,) = address(v)
            .staticcall(
                abi.encodeCall(
                    IIndexHook.validate,
                    (uint64(1), _list(_bind(0, PARENT, ROLE, FILE, 2)), new bytes32[](0))
                )
            );
        assertFalse(ok, "judged against the caller's own (empty) ledger");
    }

    function test_validator_is_a_plain_runtime_without_sstore() public {
        bytes memory code = address(v).code;
        assertEq(CodeScan.scan(code), 0);
        // constructor state only: no reachable SSTORE (the walk of CodeScan and tools/checks.mjs)
        uint256 n = code.length;
        uint256 end = n - ((uint256(uint8(code[n - 2])) << 8 | uint8(code[n - 1])) + 2);
        bool live = true;
        for (uint256 pc; pc < end; ++pc) {
            uint8 c = uint8(code[pc]);
            if (c >= 0x60 && c <= 0x7f) {
                pc += c - 0x5f;
            } else if (c == 0x5b) {
                live = true;
            } else if (live) {
                assertTrue(c != 0x55 && c != 0x5d, "no SSTORE/TSTORE");
                if (c == 0x00 || c == 0x56 || c == 0xf3 || c == 0xfd || c == 0xfe) live = false;
            }
        }
        emit log_named_uint("FilesFinalValidator runtime bytes", n);
    }

    function test_validate_gas() public {
        Effect[] memory l = new Effect[](8);
        for (uint8 i; i < 8; ++i) {
            l[i] = _bind(i, i % 2 == 0 ? PARENT : CHILD_DIR, ROLE, FILE, 2);
        }
        l[7].admission = TERMINAL;
        (bool ok,) = _validate(l);
        uint256 eight = vm.lastFrameGas().gasTotalUsed;
        assertTrue(ok);
        (ok,) = _validate(_list(_bind(0, PARENT, ROLE, FILE, 2)));
        uint256 one = vm.lastFrameGas().gasTotalUsed;
        assertTrue(ok);
        emit log_named_uint("validate frame gas, 8 FOLDER binds (stub ledger, cold)", eight);
        emit log_named_uint("validate frame gas, 1 FOLDER bind (stub ledger, warm)", one);
    }
}
