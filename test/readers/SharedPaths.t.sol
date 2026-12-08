// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {TopicReadersBase} from "./TopicReadersBase.sol";
import {FilesPageReader} from "../../src/readers/FilesPageReader.sol";
import {LensReader} from "../../src/readers/LensReader.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {Action, Coordinate, Purpose} from "../../src/interfaces/Actions.sol";
import {BasisCommit, Qualified, Status} from "../../src/interfaces/Results.sol";
import {
    AuthorRow,
    IFilesPageReader,
    ITopicEveryoneReader,
    MineRow,
    PlaceRow,
    Selection,
    TopicPageInfo
} from "../../src/interfaces/Readers.sol";
import {E_INDEX_CALL} from "../../src/interfaces/Errors.sol";
import {E_FILES_FINAL} from "../../src/profiles/FilesProfile.sol";

/// @notice A named entry whose place is a shared path (a registered topic; `FilesFinalValidator`, the FOLDER parent
///         law). The real kernel, registry, generation-1 index and validator, and the readers that serve folders
///         and homes (`FilesPageReader`, `TopicEveryoneReader`, `TopicLookupReader`, `TopicMineReader`), which take
///         a topic id as the place unchanged. `/humanode/test.txt` is created, listed and looked up; two authors
///         hold the same name; a name is hidden; a file at a new path registers the path and the entry in one
///         publication; an unregistered path and a path registered after the entry are refused.
contract SharedPathsTest is TopicReadersBase {
    uint32 internal constant F_NAME = 1;
    uint32 internal constant F_KIND = 4;
    uint8 internal constant ROW_ENTRY = 1;
    uint8 internal constant ROW_WHITEOUT = 3;
    uint8 internal constant TARGET_SUBJECT = 2;

    FilesPageReader internal files;
    bytes32 internal humanode; // /humanode
    bytes32 internal projects; // /humanode/projects

    function setUp() public override {
        super.setUp();
        files = new FilesPageReader(
            address(r.ledger),
            address(views),
            address(reads),
            typeIds[T_NAME],
            typeIds[T_ROOT],
            typeIds[T_CHILD]
        );
        bytes[] memory w = new bytes[](2);
        w[0] = "humanode";
        w[1] = "projects";
        (Action[] memory a, bytes[] memory b, bytes32 id) = EfsTopics.registerPath(_topicTypes(), w);
        _execAs(address(this), a, b);
        projects = id;
        humanode = EfsTopics.wordPageId(_topicTypes().word, "humanode");
    }

    /// A setting that walks up a shared path, and a block of it. The maintainer sets a value at `/humanode` and at
    /// `/humanode/projects`; the user, who never stated anything there, says "none here, and not my parent's" at
    /// `/humanode/projects` with a lone negative. One `resolveManyAt` call returns each level's state: MASKED by the
    /// user at the deeper level (the walk stops with no value), PRESENT at the parent, ABSENT_PROVEN where nobody
    /// spoke. A RELEASE takes the block back, and the level reads the maintainer's value again.
    function test_a_setting_block_at_a_path_reads_back_as_MASKED() public {
        LensReader lens = new LensReader(address(r.ledger), address(views), address(reads));
        address user = makeAddr("user");
        address maintainer = makeAddr("maintainer");
        bytes32 key = EfsTopics.propertyKey("efs/logo");
        bytes32 value = bytes32(uint256(uint160(maintainer)));
        Action[] memory a = new Action[](2);
        bytes[] memory b = new bytes[](2);
        a[0] = EfsTopics.property(humanode, key, value, 0);
        a[1] = EfsTopics.property(projects, key, value, 0);
        _execAs(maintainer, a, b);
        a = new Action[](1);
        b = new bytes[](1);
        a[0] = EfsFiles.loneNegative(Purpose.PROPERTY, projects, key, 0);
        _execAs(user, a, b);

        Coordinate[] memory levels = new Coordinate[](3);
        levels[0] = Coordinate(Purpose.PROPERTY, projects, key);
        levels[1] = Coordinate(Purpose.PROPERTY, humanode, key);
        levels[2] = Coordinate(
            Purpose.PROPERTY, EfsTopics.wordPageId(_topicTypes().word, "elsewhere"), key
        );
        BasisCommit memory unpinned;
        (uint64 nowAt,,,) = r.hot.counts();
        (Qualified memory q, Selection[] memory got) =
            lens.resolveManyAt(_lens2(user, maintainer), levels, nowAt, unpinned);
        assertEq(uint8(q.status), uint8(Status.PRESENT), "the call");
        assertEq(uint8(got[0].status), uint8(Status.MASKED), "the block");
        assertEq(got[0].principalId, _lens2(user, maintainer)[0], "who blocked it");
        assertEq(got[0].target, bytes32(0));
        assertEq(uint8(got[1].status), uint8(Status.PRESENT), "the parent's value");
        assertEq(got[1].target, value);
        assertEq(got[1].principalId, _lens2(user, maintainer)[1]);
        assertEq(uint8(got[2].status), uint8(Status.ABSENT_PROVEN), "nobody spoke");

        a[0] = EfsFiles.release(Purpose.PROPERTY, projects, key, 1);
        _execAs(user, a, b);
        (nowAt,,,) = r.hot.counts();
        (q, got) = lens.resolveManyAt(_lens2(user, maintainer), levels, nowAt, unpinned);
        assertEq(uint8(got[0].status), uint8(Status.PRESENT), "released: the level inherits again");
        assertEq(got[0].target, value);
        assertEq(got[0].principalId, _lens2(user, maintainer)[1]);
    }

    function execExternal(address who, Action[] calldata a, bytes[] calldata b) external {
        require(msg.sender == address(this));
        _execAs(who, a, b);
    }

    function _q(uint32 fields) internal pure returns (IFilesPageReader.Query memory q) {
        q.fields = fields;
    }

    function _lookup(bytes32 place, bytes memory name, bytes32[] memory lens)
        internal
        view
        returns (Qualified memory, IFilesPageReader.Row memory)
    {
        return files.lookupName(place, keccak256(name), lens, _unbound());
    }

    function _names(bytes32 place) internal view returns (TopicPageInfo memory, PlaceRow[] memory) {
        return pager.everyone(
            ITopicEveryoneReader.PlaceQuery(Purpose.FOLDER, place, false, false, 0),
            new bytes32[](0),
            _unbound(),
            "",
            0,
            0,
            0
        );
    }

    /// `/humanode/test.txt`: one position, each author's own entry, the lens picks; the page, the all-authors list
    /// and the per-name authors list all answer at a path id.
    function test_a_named_file_under_a_shared_path() public {
        bytes32 a1 = _attach(alice, humanode, "test.txt");
        bytes32 b1 = _attach(bob, humanode, "test.txt");
        bytes32 b2 = _attach(bob, humanode, "notes.txt");
        assertTrue(a1 != b1, "two files at one name");

        // one name, through the lens: the first lens author with an entry there decides
        (Qualified memory q, IFilesPageReader.Row memory row) =
            _lookup(humanode, "test.txt", _lens1(alice));
        assertEq(uint8(q.status), uint8(Status.PRESENT));
        assertEq(row.target, a1);
        assertEq(row.rowKind, ROW_ENTRY);
        assertEq(row.position, EfsFiles.folderPosition(humanode, "test.txt"));
        (q, row) = _lookup(humanode, "test.txt", _lens2(bob, alice));
        assertEq(uint8(q.status), uint8(Status.PRESENT));
        assertEq(row.target, b1, "an earlier lens author wins");
        (q, row) = _lookup(humanode, "test.txt", _lens1(carol));
        assertEq(uint8(q.status), uint8(Status.ABSENT_PROVEN), "nothing of carol's there");

        // the page of names at the path, under a lens of both: one row per name
        IFilesPageReader.DirectoryPage memory page = files.listDirectory(
            humanode, _lens2(alice, bob), _q(F_NAME | F_KIND), _unbound(), "", 0, 0
        );
        assertEq(uint8(page.q.status), uint8(Status.PRESENT));
        assertEq(page.rows.length, 2);
        assertEq(page.rows[0].name, bytes("test.txt"));
        assertEq(page.rows[0].target, a1, "alice is first in this lens");
        assertEq(page.rows[0].targetKind, TARGET_SUBJECT);
        assertEq(page.rows[1].name, bytes("notes.txt"));
        assertEq(page.rows[1].target, b2);

        // everyone's entries at the place, no lens: one row per name, newest filing first
        (TopicPageInfo memory info, PlaceRow[] memory rows) = _names(humanode);
        _ok(info);
        assertEq(rows.length, 2);
        assertEq(rows[0].position, EfsFiles.folderPosition(humanode, "notes.txt"));
        assertEq(rows[1].position, EfsFiles.folderPosition(humanode, "test.txt"));
        assertEq(rows[1].statements, 2, "two authors at test.txt");
        assertEq(rows[1].yes, 2);

        // everyone's versions at one name, each with its author
        AuthorRow[] memory authors;
        (info, authors) =
            lookup.byName(EfsFiles.folderPosition(humanode, "test.txt"), _unbound(), "", 0);
        _ok(info);
        assertEq(authors.length, 2);
        assertEq(authors[0].principalId, _pid(bob), "newest first");
        assertEq(authors[0].target, b1);
        assertEq(authors[1].principalId, _pid(alice));
        assertEq(authors[1].target, a1);
    }

    /// A deeper path is a place of its own: `/humanode/projects/plan.md` is not listed at `/humanode`.
    function test_a_deeper_path_is_its_own_place() public {
        bytes32 f = _attach(carol, projects, "plan.md");
        (Qualified memory q, IFilesPageReader.Row memory row) =
            _lookup(projects, "plan.md", _lens1(carol));
        assertEq(uint8(q.status), uint8(Status.PRESENT));
        assertEq(row.target, f);
        (q,) = _lookup(humanode, "plan.md", _lens1(carol));
        assertEq(uint8(q.status), uint8(Status.ABSENT_PROVEN));
        (TopicPageInfo memory info, PlaceRow[] memory rows) = _names(humanode);
        _ok(info);
        assertEq(rows.length, 0, "named entries have no roll-up (step 5 of the note)");
    }

    /// Hide works at a path as in a folder: an earlier lens author's "not this" stops the search.
    function test_hide_at_a_shared_path() public {
        bytes32 a1 = _attach(alice, humanode, "test.txt");
        (Action[] memory a, bytes[] memory b) = EfsFiles.hide(humanode, "test.txt", 0);
        _execAs(bob, a, b); // bob never had an entry there: a first "not this"
        (Qualified memory q, IFilesPageReader.Row memory row) =
            _lookup(humanode, "test.txt", _lens2(bob, alice));
        assertEq(uint8(q.status), uint8(Status.MASKED));
        assertEq(row.rowKind, ROW_WHITEOUT);
        (q, row) = _lookup(humanode, "test.txt", _lens2(alice, bob));
        assertEq(uint8(q.status), uint8(Status.PRESENT));
        assertEq(row.target, a1);
    }

    /// A tag and a named entry at one place are two lists of the same place.
    function test_tags_and_names_share_the_place() public {
        _attach(alice, humanode, "test.txt");
        _tag(alice, humanode, things[0]);
        _tag(bob, projects, things[1]);
        (TopicPageInfo memory info, PlaceRow[] memory rows) = _names(humanode);
        _ok(info);
        assertEq(rows.length, 1, "one name");
        (info, rows) = _everyone(humanode, false, new bytes32[](0), false, 0, "", 0);
        _ok(info);
        assertEq(rows.length, 1, "one tag at the place");
        (info, rows) = _everyone(humanode, true, new bytes32[](0), false, 0, "", 0);
        _ok(info);
        assertEq(rows.length, 2, "tags roll up, as before");
        MineRow[] memory mine;
        (info, mine) = _mine(_lens1(alice), humanode, false, "", 0);
        _ok(info);
        assertEq(mine.length, 1, "alice's tag list does not hold her named entry");
    }

    /// A file at a brand-new path: the word page, then the file and its entry, in one publication.
    function test_a_new_path_and_its_first_file_in_one_publication() public {
        (Action[] memory ra, bytes[] memory rb, bytes32 place) =
            EfsTopics.registerWord(_topicTypes(), "newplace");
        (Action[] memory fa, bytes[] memory fb, bytes32 file,) = EfsFiles.createFile(
            ft,
            _pid(alice),
            place,
            keccak256("shared-paths/one-publication"),
            "hello.txt",
            "doc",
            true
        );
        (Action[] memory a, bytes[] memory b) = EfsFiles.concat(ra, rb, fa, fb);
        _execAs(alice, a, b);
        (Qualified memory q, IFilesPageReader.Row memory row) =
            _lookup(place, "hello.txt", _lens1(alice));
        assertEq(uint8(q.status), uint8(Status.PRESENT));
        assertEq(row.target, file);
    }

    /// The place must be registered strictly before the entry: never registered, and registered later in the same
    /// publication, are both refused with code 2 at the entry's leaf.
    function test_an_unregistered_or_later_path_is_refused() public {
        bytes32 ghost = EfsTopics.wordPageId(_topicTypes().word, "ghost");
        (Action[] memory fa, bytes[] memory fb,,) = EfsFiles.createFile(
            ft, _pid(alice), ghost, keccak256("shared-paths/ghost"), "hello.txt", "doc", true
        );
        vm.expectRevert(
            abi.encodeWithSelector(
                E_INDEX_CALL.selector,
                abi.encodeWithSelector(E_FILES_FINAL.selector, uint8(2), uint8(fa.length - 1))
            )
        );
        this.execExternal(alice, fa, fb);

        (Action[] memory ra, bytes[] memory rb,) = EfsTopics.registerWord(_topicTypes(), "ghost");
        (Action[] memory a, bytes[] memory b) = EfsFiles.concat(fa, fb, ra, rb);
        vm.expectRevert(
            abi.encodeWithSelector(
                E_INDEX_CALL.selector,
                abi.encodeWithSelector(E_FILES_FINAL.selector, uint8(2), uint8(fa.length - 1))
            )
        );
        this.execExternal(alice, a, b);
    }

    /// Not a path and not a folder: a file's id, or a name record, as the place is still refused.
    function test_other_records_are_still_no_place() public {
        bytes32 file = _attach(alice, humanode, "test.txt");
        (Action[] memory fa, bytes[] memory fb,,) = EfsFiles.createFile(
            ft, _pid(alice), file, keccak256("shared-paths/under-a-file"), "x.txt", "doc", true
        );
        vm.expectRevert(
            abi.encodeWithSelector(
                E_INDEX_CALL.selector,
                abi.encodeWithSelector(E_FILES_FINAL.selector, uint8(2), uint8(fa.length - 1))
            )
        );
        this.execExternal(alice, fa, fb);
        bytes32 nameRecord = EfsFiles.nameRecord(typeIds[T_NAME], keccak256("test.txt"));
        (fa, fb,,) = EfsFiles.createFile(
            ft,
            _pid(alice),
            nameRecord,
            keccak256("shared-paths/under-a-name"),
            "x.txt",
            "doc",
            true
        );
        vm.expectRevert(
            abi.encodeWithSelector(
                E_INDEX_CALL.selector,
                abi.encodeWithSelector(E_FILES_FINAL.selector, uint8(2), uint8(fa.length - 1))
            )
        );
        this.execExternal(alice, fa, fb);
    }
}
