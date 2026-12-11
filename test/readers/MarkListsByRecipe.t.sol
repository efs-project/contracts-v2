// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {TopicReadersBase} from "./TopicReadersBase.sol";
import {TopicListsHistory} from "../integration/TopicListsHistory.sol";
import {FirstRecipeReads} from "../harness/FirstRecipeReads.sol";
import {IGeneration1} from "../harness/IndexDeploy.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {FamilyRecipe} from "../../src/lib/FamilyRecipe.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {
    Action,
    ActionKind,
    FamilyId,
    Place,
    Purpose,
    TypeId
} from "../../src/interfaces/Actions.sol";
import {DigestSpec, FamilyEntry, Unit, WorkModel} from "../../src/interfaces/Index.sol";
import {IIndexReads} from "../../src/interfaces/IIndexReads.sol";
import {
    AuthorRow,
    ITopicEveryoneReader,
    MineRow,
    PlaceCount,
    PlaceRow,
    TopicPageInfo
} from "../../src/interfaces/Readers.sol";
import {Coverage, Qualified, Status} from "../../src/interfaces/Results.sol";

/// @notice The readers of the all-authors lists ask the live generation what it files before they answer about a
///         purpose (`TopicReaderBase._keeps`, `FamilyRecipe.files`).
///
///         The first release's generation files TAG and FOLDER in `place` and `position-authors` and no folder mark,
///         and reports both families COMPLETE. Its empty lists for a mark would read as a proven "nobody marked
///         this". Shown on a Realm with real marks in its history:
///           - under a live generation that declares the first release's recipes, `placeCount`, `authorCount`,
///             `byName` and `everyone` answer UNSUPPORTED for the folder mark, and go on answering for TAG;
///           - the same when the generation has no `familyRecipe` read at all (the first release's reads contract:
///             the call reverts), by the recipe its manifest records; a failed read alone decides nothing, and
///             where the manifest does not answer either the answer is UNKNOWN;
///           - under a generation of this release the same four reads answer with the marks;
///           - a position nobody has stated anything at is a true empty answer under either;
///           - a recipe the reader cannot name (a later release's) is UNKNOWN, never "not kept", for each of the six
///             purpose-dependent lists and exactly the reads that use it.
contract MarkListsByRecipeTest is TopicReadersBase, TopicListsHistory {
    bytes32 internal constant CHILD_MARK = Purpose.CHILD_MARK;

    bytes32 internal a; // /m-0
    bytes32 internal ab; // /m-0/m-1
    bytes32 internal thing; // a created subject: a tag names something that exists

    function setUp() public override(TopicReadersBase, TopicListsHistory) {
        super.setUp();
        bytes32[] memory t = _path("m", 2);
        (a, ab) = (t[0], t[1]);
        thing = _things(1)[0];
        // two authors mark /m-0/m-1 at /m-0, one marks /m-0 at the root, and one tags a thing at /m-0
        _say(alice, EfsTopics.mark(a, ab, 0, 0));
        _say(bob, EfsTopics.mark(a, ab, 0, EfsTopics.PINNED));
        _say(alice, EfsTopics.mark(Place.ROOT, a, 0, EfsTopics.PINNED));
        _tagAs(carol, a, thing, 1);
    }

    // ---- the four reads ---------------------------------------------------------------------------------------------

    struct Answers {
        Status placeCount;
        uint64 positionsEver;
        Status authorCount;
        uint64 statements;
        Status byName;
        uint256 authors;
        Status everyone;
        uint256 rows;
    }

    function _ask(bytes32 purpose, bytes32 place, bytes32 role)
        internal
        view
        returns (Answers memory x)
    {
        bytes32 position = Keys.position(purpose, place, role);
        Qualified memory q;
        Coverage c;
        (q, c, x.positionsEver,) = lookup.placeCount(purpose, place, false, _unbound());
        x.placeCount = q.status;
        if (q.status != Status.PRESENT) {
            assertEq(uint8(c), uint8(Coverage.UNKNOWN), "a refused count carries no coverage");
            assertEq(x.positionsEver, 0);
        }
        (q, c, x.statements,) = lookup.authorCount(position, _unbound());
        x.authorCount = q.status;
        if (q.status != Status.PRESENT) {
            assertEq(uint8(c), uint8(Coverage.UNKNOWN), "a refused count carries no coverage");
            assertEq(x.statements, 0);
        }
        TopicPageInfo memory info;
        AuthorRow[] memory who;
        (info, who) = lookup.byName(position, _unbound(), "", 0);
        (x.byName, x.authors) = (info.q.status, who.length);
        PlaceRow[] memory rows;
        (info, rows) = pager.everyone(
            ITopicEveryoneReader.PlaceQuery(purpose, place, false, true, 0),
            new bytes32[](0),
            _unbound(),
            "",
            0,
            0,
            0
        );
        (x.everyone, x.rows) = (info.q.status, rows.length);
    }

    function _all(Answers memory x, Status s, string memory what) internal pure {
        assertEq(uint8(x.placeCount), uint8(s), string.concat(what, ": placeCount"));
        assertEq(uint8(x.authorCount), uint8(s), string.concat(what, ": authorCount"));
        assertEq(uint8(x.byName), uint8(s), string.concat(what, ": byName"));
        assertEq(uint8(x.everyone), uint8(s), string.concat(what, ": everyone"));
    }

    function _marksServed(string memory what) internal view {
        Answers memory x = _ask(CHILD_MARK, a, ab);
        _all(x, Status.PRESENT, what);
        assertEq(x.positionsEver, 1, "one child ever marked at /m-0");
        assertEq(x.statements, 2, "alice and bob");
        assertEq(x.authors, 2);
        assertEq(x.rows, 1);
    }

    function _marksRefused(string memory what) internal view {
        Answers memory x = _ask(CHILD_MARK, a, ab);
        _all(x, Status.UNSUPPORTED, what);
        assertEq(x.authors + x.rows, 0, "a refusal carries no rows");
        _all(
            _ask(CHILD_MARK, Place.ROOT, a),
            Status.UNSUPPORTED,
            string.concat(what, ", at the root")
        );
    }

    function _tagsServed(string memory what) internal view {
        Answers memory x = _ask(Purpose.TAG, a, thing);
        _all(x, Status.PRESENT, what);
        assertEq(x.positionsEver, 1, "one thing tagged at /m-0");
        assertEq(x.statements, 1, "carol");
        assertEq(x.authors, 1);
        assertEq(x.rows, 1);
    }

    /// A position of the folder mark nobody has stated anything at: no cell, so the empty answer is true whatever the
    /// generation files. The place's count is another matter: it is refused with the list.
    function _unstated(bool marksKept) internal view {
        bytes32 position = Keys.position(CHILD_MARK, ab, a);
        (Qualified memory q,, uint64 statements, uint64 yes) =
            lookup.authorCount(position, _unbound());
        assertEq(uint8(q.status), uint8(Status.PRESENT), "no cell: a true zero");
        assertEq(statements + yes, 0);
        (TopicPageInfo memory info, AuthorRow[] memory who) =
            lookup.byName(position, _unbound(), "", 0);
        assertEq(uint8(info.q.status), uint8(Status.PRESENT));
        assertEq(who.length, 0);
        (q,,,) = lookup.placeCount(CHILD_MARK, ab, false, _unbound());
        assertEq(
            uint8(q.status),
            uint8(marksKept ? Status.PRESENT : Status.UNSUPPORTED),
            "an empty place list is believed only where marks are filed"
        );
    }

    /// A generation over fresh stores built from the whole history and activated.
    function _upgradeTo(bytes memory readsInitcode) internal returns (IGeneration1 ix) {
        (, ix) = _generationWith(address(0), address(0), readsInitcode);
        (uint64 admissions,,,) = r.hot.counts();
        while (ix.build(bytes32(0), 64) != admissions) {}
        this.activateNow(address(ix));
        assertEq(r.hot.index(), address(ix), "live");
    }

    // ---- tests ------------------------------------------------------------------------------------------------------

    function test_this_release_serves_marks() public view {
        _marksServed("genesis generation");
        _tagsServed("genesis generation");
        _unstated(true);
        IIndexReads ix = IIndexReads(r.hot.index());
        DigestSpec[] memory none;
        assertEq(
            ix.familyRecipe(FamilyId.wrap(F_PLACE)),
            FamilyRecipe.current(FamilyRecipe.KIND_PLACE, none, 0, 0),
            "place: TAG, FOLDER and the folder mark"
        );
        assertEq(
            ix.familyRecipe(FamilyId.wrap(F_POSITION_AUTHORS)),
            FamilyRecipe.current(FamilyRecipe.KIND_POSITION_AUTHORS, none, 0, 0)
        );
        assertEq(ix.familyRecipe(FamilyId.wrap(keccak256("no such family"))), 0);
    }

    /// The same Realm under a generation that declares the first release's recipes. Its code files marks all the
    /// same (it is this release's fold); the readers go by what the generation declares, never by what a list holds.
    function test_a_generation_of_the_first_recipes_is_refused_for_marks() public {
        IGeneration1 ix = _upgradeTo(type(FirstRecipeReads).creationCode);
        assertEq(
            IIndexReads(address(ix)).familyRecipe(FamilyId.wrap(F_PLACE)),
            FamilyRecipe.first(FamilyRecipe.KIND_PLACE)
        );
        _marksRefused("first recipes");
        _tagsServed("first recipes");
        _unstated(false);
    }

    function test_a_later_generation_of_this_release_serves_marks_again() public {
        _upgradeTo(type(FirstRecipeReads).creationCode);
        _marksRefused("first recipes");
        (, IGeneration1 ix) = _generation(address(0), address(0));
        (uint64 admissions,,,) = r.hot.counts();
        while (ix.build(bytes32(0), 64) != admissions) {}
        this.activateNow(address(ix));
        _marksServed("this release, built from history");
        _tagsServed("this release, built from history");
        _unstated(true);
    }

    /// The first release's reads contract has no `familyRecipe`: the call reverts at the index's address. The
    /// readers then read the generation's manifest, which every release has, and go by the recipe it records.
    function test_a_first_release_generation_without_the_read_is_refused_for_marks() public {
        address ix = address(_upgradeTo(type(FirstRecipeReads).creationCode));
        vm.mockCallRevert(ix, abi.encodeWithSelector(IIndexReads.familyRecipe.selector), "");
        _marksRefused("first recipes, no familyRecipe read");
        _tagsServed("first recipes, no familyRecipe read");
        _unstated(false);
    }

    /// A failed `familyRecipe` call is not taken as "the first release": on a generation of this release the
    /// manifest gives the true recipe and the marks are served (a call that ran out of gas fails the same way an
    /// absent function does, and must not turn a generation that files marks into one that does not).
    function test_a_failed_recipe_read_is_not_read_as_the_first_release() public {
        address ix = r.hot.index();
        vm.mockCallRevert(ix, abi.encodeWithSelector(IIndexReads.familyRecipe.selector), "");
        _marksServed("this release, the recipe read fails");
        _tagsServed("this release, the recipe read fails");
        _unstated(true);
    }

    /// Neither read answers: the recipe is unknown, and so is every answer that depends on it, the tag's too. A
    /// position nobody has stated anything at stays a true zero (no cell, whatever the generation files).
    function test_no_recipe_at_all_is_unknown() public {
        address ix = r.hot.index();
        vm.mockCallRevert(ix, abi.encodeWithSelector(IIndexReads.familyRecipe.selector), "");
        vm.mockCallRevert(ix, abi.encodeWithSelector(IIndexReads.manifest.selector), "");
        Answers memory x = _ask(CHILD_MARK, a, ab);
        _all(x, Status.UNKNOWN, "no recipe, mark");
        assertEq(x.authors + x.rows, 0, "an unknown carries no rows");
        _all(_ask(Purpose.TAG, a, thing), Status.UNKNOWN, "no recipe, tag");
        (Qualified memory q,, uint64 statements, uint64 yes) =
            lookup.authorCount(Keys.position(CHILD_MARK, ab, a), _unbound());
        assertEq(uint8(q.status), uint8(Status.PRESENT), "no cell: a true zero");
        assertEq(statements + yes, 0);
        vm.clearMockedCalls();
        _marksServed("the reads are back");
    }

    /// A recipe the reader cannot name is UNKNOWN for every purpose, never "not kept". UNSUPPORTED says "this
    /// generation does not keep the list", and a writer acts on it (it stops writing marks): an older reader in
    /// front of a newer generation must not say so about a list it knows nothing of. By either read of the recipe.
    function test_a_recipe_the_reader_cannot_name_is_unknown() public {
        address ix = r.hot.index();
        bytes32 later = keccak256("a later release's recipe");
        vm.mockCall(
            ix, abi.encodeWithSelector(IIndexReads.familyRecipe.selector), abi.encode(later)
        );
        _all(_ask(CHILD_MARK, a, ab), Status.UNKNOWN, "unknown recipe, mark");
        _all(_ask(Purpose.TAG, a, thing), Status.UNKNOWN, "unknown recipe, tag");
        vm.clearMockedCalls();

        // the same from the manifest, where the recipe read does not answer
        (
            bytes32 header,
            FamilyEntry[] memory families,
            Unit[] memory units,
            DigestSpec[] memory specs,
            WorkModel memory work,
            bytes32 physical,
            bytes32 callback
        ) = IIndexReads(ix).manifest();
        for (uint256 i; i < families.length; ++i) {
            families[i].recipe = later;
        }
        vm.mockCallRevert(ix, abi.encodeWithSelector(IIndexReads.familyRecipe.selector), "");
        vm.mockCall(
            ix,
            abi.encodeWithSelector(IIndexReads.manifest.selector),
            abi.encode(header, families, units, specs, work, physical, callback)
        );
        _all(_ask(CHILD_MARK, a, ab), Status.UNKNOWN, "unknown recipe in the manifest, mark");
        _all(_ask(Purpose.TAG, a, thing), Status.UNKNOWN, "unknown recipe in the manifest, tag");
        vm.clearMockedCalls();
        _marksServed("the reads are back");
    }

    // ---- every purpose-dependent list, and exactly the reads that use it ---------------------------------------------

    uint256 internal constant R_PLACE = 0; // placeCount, exact
    uint256 internal constant R_PLACE_BELOW = 1; // placeCount, below
    uint256 internal constant R_EVERYONE = 2;
    uint256 internal constant R_EVERYONE_BELOW = 3;
    uint256 internal constant R_ABOUT = 4;
    uint256 internal constant R_CHILDREN = 5;
    uint256 internal constant R_WORD_PAGE = 6;
    uint256 internal constant R_ENTRY = 7; // entryCount, exact: the live-scope bitmap, no list
    uint256 internal constant R_ENTRY_BELOW = 8;
    uint256 internal constant R_MINE = 9; // exact: the live-scope bitmap, no list
    uint256 internal constant R_MINE_BELOW = 10;
    uint256 internal constant R_AUTHORS = 11; // authorCount of a TAG position
    uint256 internal constant R_BY_NAME = 12;
    uint256 internal constant R_VERSIONS = 13; // authorCount of a HEAD position
    uint256 internal constant READS = 14;

    bytes32 internal F_HEAD_AUTHORS = Keys.familyId("head-authors");

    /// The status of every topic read that answers about TAG (and of one file's versions), on the Realm of `setUp`.
    function _tagReads(bytes32 headPosition) internal view returns (Status[] memory s) {
        s = new Status[](READS);
        bytes32 position = Keys.position(Purpose.TAG, a, thing);
        bytes32[] memory lens = new bytes32[](1);
        lens[0] = _pid(carol);
        Qualified memory q;
        TopicPageInfo memory info;
        (q,,,) = lookup.placeCount(Purpose.TAG, a, false, _unbound());
        s[R_PLACE] = q.status;
        (q,,,) = lookup.placeCount(Purpose.TAG, a, true, _unbound());
        s[R_PLACE_BELOW] = q.status;
        (info,) = _everyone(a, false, lens, true, 0, "", 0);
        s[R_EVERYONE] = info.q.status;
        (info,) = _everyone(a, true, lens, true, 0, "", 0);
        s[R_EVERYONE_BELOW] = info.q.status;
        (info,) = lookup.about(thing, 0, _unbound(), "", 0);
        s[R_ABOUT] = info.q.status;
        (info,) = lookup.children(a, _unbound(), "", 0);
        s[R_CHILDREN] = info.q.status;
        (info,) = lookup.wordPage(a, _unbound(), "", 0);
        s[R_WORD_PAGE] = info.q.status;
        (q,,,) = lookup.entryCount(_pid(carol), Purpose.TAG, a, false, _unbound());
        s[R_ENTRY] = q.status;
        (q,,,) = lookup.entryCount(_pid(carol), Purpose.TAG, a, true, _unbound());
        s[R_ENTRY_BELOW] = q.status;
        (info,) = _mine(lens, a, false, "", 0);
        s[R_MINE] = info.q.status;
        (info,) = _mine(lens, a, true, "", 0);
        s[R_MINE_BELOW] = info.q.status;
        (q,,,) = lookup.authorCount(position, _unbound());
        s[R_AUTHORS] = q.status;
        (info,) = lookup.byName(position, _unbound(), "", 0);
        s[R_BY_NAME] = info.q.status;
        (q,,,) = lookup.authorCount(headPosition, _unbound());
        s[R_VERSIONS] = q.status;
    }

    /// `unknown`: bit i set = read i must be UNKNOWN; every other read PRESENT.
    function _assertReads(Status[] memory s, uint256 unknown, string memory what) internal pure {
        for (uint256 i; i < READS; ++i) {
            assertEq(
                uint8(s[i]),
                uint8((unknown >> i) & 1 != 0 ? Status.UNKNOWN : Status.PRESENT),
                string.concat(what, ": read ", vm.toString(i))
            );
        }
    }

    /// Alice saves a file at /m-0: its HEAD position, for the versions read.
    function _aFile() internal returns (bytes32 headPosition) {
        (Action[] memory fa, bytes[] memory fb,,) =
            EfsFiles.createFile(ft, _pid(alice), a, keccak256("a file"), "notes.txt", "doc", true);
        _execAs(alice, fa, fb);
        for (uint256 i; i < fa.length; ++i) {
            if (fa[i].kind == ActionKind.BIND && fa[i].purpose == Purpose.HEAD) {
                return Keys.position(Purpose.HEAD, fa[i].subject, fa[i].role);
            }
        }
        revert("no HEAD statement in the save");
    }

    /// Each of the six lists whose entries depend on a purpose is asked of the live generation by every read that
    /// uses it, and by no other: with that one list's recipe replaced by one the reader cannot name, exactly those
    /// reads answer UNKNOWN. So no read answers "nobody" from a list whose rule the reader does not know, and a
    /// read that does not touch the list is not refused for it.
    function test_each_list_is_asked_by_exactly_the_reads_that_use_it() public {
        bytes32 headPosition = _aFile();
        address ix = r.hot.index();
        _assertReads(_tagReads(headPosition), 0, "this release");

        bytes32[6] memory families = [
            F_PLACE, F_PLACE_BELOW, F_SCOPE_BELOW, F_POSITION_AUTHORS, F_ROLE_PLACES, F_HEAD_AUTHORS
        ];
        uint256[6] memory unknown = [
            // place: the exact count, both everyone pages, and the two counts of every directory row
            (1 << R_PLACE) | (1 << R_EVERYONE) | (1 << R_EVERYONE_BELOW) | (1 << R_CHILDREN)
                | (1 << R_WORD_PAGE),
            // place-below: the roll-up count, the everyone page below, the directory rows
            (1 << R_PLACE_BELOW) | (1 << R_EVERYONE_BELOW) | (1 << R_CHILDREN) | (1 << R_WORD_PAGE),
            // scope-below: an author's roll-up
            (1 << R_ENTRY_BELOW) | (1 << R_MINE_BELOW),
            // position-authors: who stated a position, wherever a page or a shortcut reads it
            (1 << R_EVERYONE) | (1 << R_EVERYONE_BELOW) | (1 << R_ABOUT) | (1 << R_MINE_BELOW)
                | (1 << R_AUTHORS) | (1 << R_BY_NAME),
            // role-places: a thing's places
            1 << R_ABOUT,
            // head-authors: a file's versions
            1 << R_VERSIONS
        ];
        string[6] memory names = [
            "place", "place-below", "scope-below", "position-authors", "role-places", "head-authors"
        ];
        for (uint256 i; i < 6; ++i) {
            vm.mockCall(
                ix,
                abi.encodeCall(IIndexReads.familyRecipe, (FamilyId.wrap(families[i]))),
                abi.encode(keccak256("a later release's recipe"))
            );
            _assertReads(_tagReads(headPosition), unknown[i], names[i]);
            vm.clearMockedCalls();
        }
        _assertReads(_tagReads(headPosition), 0, "the reads are back");
    }

    /// The first release's recipes (the kind alone) are recipes the reader can name: every read about TAG and about
    /// a file's versions answers under them, by either read of the recipe.
    function test_the_first_recipes_serve_every_tag_read() public {
        bytes32 headPosition = _aFile();
        address ix = address(_upgradeTo(type(FirstRecipeReads).creationCode));
        _assertReads(_tagReads(headPosition), 0, "first recipes");
        vm.mockCallRevert(ix, abi.encodeWithSelector(IIndexReads.familyRecipe.selector), "");
        _assertReads(_tagReads(headPosition), 0, "first recipes, no familyRecipe read");
    }

    /// This release's recipe of a roll-up hashes the generation's two topic Type ids, so the reader needs them to
    /// name it. Where the generation does not give them, the roll-up's recipe cannot be named: UNKNOWN, for the
    /// reads that use a roll-up and no other.
    function test_a_roll_up_recipe_needs_the_generations_topic_types() public {
        bytes32 headPosition = _aFile();
        address ix = r.hot.index();
        vm.mockCallRevert(ix, abi.encodeWithSelector(IIndexReads.topicTypes.selector), "");
        uint256 rollUps = (1 << R_PLACE_BELOW) | (1 << R_EVERYONE_BELOW) | (1 << R_CHILDREN)
            | (1 << R_WORD_PAGE) | (1 << R_ENTRY_BELOW) | (1 << R_MINE_BELOW);
        _assertReads(_tagReads(headPosition), rollUps, "no topic types");
        vm.clearMockedCalls();
        // other Type ids: the recipe is then not this release's for them
        vm.mockCall(
            ix,
            abi.encodeWithSelector(IIndexReads.topicTypes.selector),
            abi.encode(bytes32(uint256(1)), bytes32(uint256(2)))
        );
        _assertReads(_tagReads(headPosition), rollUps, "other topic types");
    }

    // ---- the recipe against the fold --------------------------------------------------------------------------------

    // This release's recipes, as literals. A recipe is the generation's word about what its fold files, and a later
    // generation carries a store only under an equal recipe (`IndexReads._carriedCheck`). So a change to what the
    // fold files under a kind MUST move that kind's recipe: under the same hash, older generations' stores would be
    // carried as COMPLETE without the entries the new rule files. `_expected` below is this file's own statement of
    // what each list files; it stands beside these literals so that changing one without the other is a visible
    // edit. Computed outside Solidity (viem: keccak256 over the same encodings), not copied from a run.
    bytes32 internal constant GOLDEN_PLACE =
        0x6ff20b55b2a10e3e1690a432bc26250ac5d6a27712267f51b108f9843c2fa32e;
    bytes32 internal constant GOLDEN_POSITION_AUTHORS =
        0xddb69e11eb7761034b178324ec9032f5e20fb35300774d5c9d2da252f8f6a18a;
    bytes32 internal constant GOLDEN_ROLE_PLACES =
        0x645184831d81e8d3c144d3c2a9cc9af1513ac3c4499f610ce9f3d17ffa55448a;
    bytes32 internal constant GOLDEN_HEAD_AUTHORS =
        0x87462678ba852bd733312d944df1f52d6dfa14ef6376c85e219cd5c0cc7655a0;
    // the two roll-ups and the digest hash constructor values; pinned here for the topic Type ids (1, 2) and the
    // digest specs [(3, 4, 5), (6, 7, 8)]
    bytes32 internal constant GOLDEN_PLACE_BELOW_1_2 =
        0x2eba523893be1968cda5187ba9621f0d7cb68370e9e306bdc257084c71d165e5;
    bytes32 internal constant GOLDEN_SCOPE_BELOW_1_2 =
        0x7cf849f925f728e61afce564e7fa565d6c240add1d3cfbaa2a52719e009b4bc5;
    bytes32 internal constant GOLDEN_DIGEST_2_SPECS =
        0x06f1f92ec9a19b2c020867d5728f1d0f5cce4496b01940839c87fd95beddbc5d;
    // the first release's: the kind alone
    bytes32 internal constant FIRST_PLACE =
        0xa3b65da14a9d82391a20a14abc14e9735931e40c4c88aec366ca2bc3914f8b46;
    bytes32 internal constant FIRST_PLACE_BELOW =
        0xc77204476e166e2a79feaeb667e5269be5307ed9cad39f336648391c6d69e500;
    bytes32 internal constant FIRST_DIGEST =
        0xe690e9308fd6c4d830baa73cc00880e055dd4b45a69a6d96308c3b1e8f22c0bf;
    bytes32 internal constant FIRST_SCOPE_BELOW =
        0xe58b89a243d964f5173230c9af45448a5b65b2d7457aeb451e58469654cb9227;
    bytes32 internal constant FIRST_POSITION_AUTHORS =
        0xba47c2b0c5e9cc7144e2c82571305882a84766ec410302e14f5a39d683f7beed;
    bytes32 internal constant FIRST_ROLE_PLACES =
        0x750bf6cd090aee63a56b1c863bae16bf3d5c9c2f106cf205fe6bebae18bb47cc;
    bytes32 internal constant FIRST_HEAD_AUTHORS =
        0x03efb4111f9a7e54cf93bee69ba8e9ca5e4e0f6316aa65fda1c584d1acd318c6;

    function test_the_recipes_are_the_pinned_ones() public view {
        DigestSpec[] memory none;
        bytes32 t = bytes32(uint256(1));
        bytes32 w = bytes32(uint256(2));
        assertEq(FamilyRecipe.current(6, none, t, w), GOLDEN_PLACE, "place");
        assertEq(FamilyRecipe.current(20, none, t, w), GOLDEN_POSITION_AUTHORS, "position-authors");
        assertEq(FamilyRecipe.current(21, none, t, w), GOLDEN_ROLE_PLACES, "role-places");
        assertEq(FamilyRecipe.current(22, none, t, w), GOLDEN_HEAD_AUTHORS, "head-authors");
        assertEq(FamilyRecipe.current(7, none, t, w), GOLDEN_PLACE_BELOW_1_2, "place-below");
        assertEq(FamilyRecipe.current(19, none, t, w), GOLDEN_SCOPE_BELOW_1_2, "scope-below");
        DigestSpec[] memory two = new DigestSpec[](2);
        two[0] = DigestSpec(bytes32(uint256(3)), 4, 5);
        two[1] = DigestSpec(bytes32(uint256(6)), 7, 8);
        assertEq(FamilyRecipe.current(15, two, t, w), GOLDEN_DIGEST_2_SPECS, "digest");
        assertEq(FamilyRecipe.first(6), FIRST_PLACE);
        assertEq(FamilyRecipe.first(7), FIRST_PLACE_BELOW);
        assertEq(FamilyRecipe.first(15), FIRST_DIGEST);
        assertEq(FamilyRecipe.first(19), FIRST_SCOPE_BELOW);
        assertEq(FamilyRecipe.first(20), FIRST_POSITION_AUTHORS);
        assertEq(FamilyRecipe.first(21), FIRST_ROLE_PLACES);
        assertEq(FamilyRecipe.first(22), FIRST_HEAD_AUTHORS);
        // every other kind: the kind alone, in this release too
        for (uint8 k = 1; k < 32; ++k) {
            if (k == 6 || k == 7 || k == 15 || k == 19 || k == 20 || k == 21 || k == 22) continue;
            assertEq(FamilyRecipe.current(k, two, t, w), FamilyRecipe.first(k), vm.toString(k));
        }
        // and the live generation declares them, for its own topic Type ids
        IIndexReads ix = IIndexReads(r.hot.index());
        (bytes32 topicType, bytes32 wordType) = ix.topicTypes();
        assertEq(ix.familyRecipe(FamilyId.wrap(F_PLACE)), GOLDEN_PLACE);
        assertEq(ix.familyRecipe(FamilyId.wrap(F_POSITION_AUTHORS)), GOLDEN_POSITION_AUTHORS);
        assertEq(ix.familyRecipe(FamilyId.wrap(F_ROLE_PLACES)), GOLDEN_ROLE_PLACES);
        assertEq(ix.familyRecipe(FamilyId.wrap(F_HEAD_AUTHORS)), GOLDEN_HEAD_AUTHORS);
        assertEq(
            ix.familyRecipe(FamilyId.wrap(F_PLACE_BELOW)),
            FamilyRecipe.current(7, none, topicType, wordType)
        );
        assertEq(
            ix.familyRecipe(FamilyId.wrap(F_SCOPE_BELOW)),
            FamilyRecipe.current(19, none, topicType, wordType)
        );
    }

    uint256 internal constant L_PLACE = 0;
    uint256 internal constant L_POSITION_AUTHORS = 1;
    uint256 internal constant L_HEAD_AUTHORS = 2;
    uint256 internal constant L_ROLE_PLACES = 3;
    uint256 internal constant L_PLACE_BELOW = 4;
    uint256 internal constant L_SCOPE_BELOW = 5;

    /// THIS FILE'S OWN TABLE of what the fold files under the recipes pinned above, by purpose word: one bit per
    /// list (`L_*`). Not read from `FamilyRecipe`. A purpose word that is not here fails the test: decide what the
    /// fold files for it, and if any list's answer differs from "nothing", that list's recipe changes.
    function _expected(bytes32 purpose) internal pure returns (uint256 lists, bool known) {
        if (purpose == Purpose.TAG) {
            return (
                (1 << L_PLACE) | (1 << L_POSITION_AUTHORS) | (1 << L_ROLE_PLACES)
                    | (1 << L_PLACE_BELOW) | (1 << L_SCOPE_BELOW),
                true
            );
        }
        if (purpose == Purpose.FOLDER || purpose == Purpose.CHILD_MARK) {
            return ((1 << L_PLACE) | (1 << L_POSITION_AUTHORS), true);
        }
        if (purpose == Purpose.HEAD) return (1 << L_HEAD_AUTHORS, true);
        if (
            purpose == Purpose.PROPERTY || purpose == Purpose.SAME || purpose == Purpose.BROADER
                || purpose == APP_PURPOSE
        ) return (0, true);
        return (0, false);
    }

    bytes32 internal constant APP_PURPOSE = keccak256("test/an-app-purpose/1");

    /// What the fold filed for one first statement (a yes) by `author`, read raw: bit i = list i holds an entry under
    /// the statement's own key (`ancestor` is a proper ancestor of its subject, for the two roll-ups). A list of
    /// authors that holds one must also count that author as saying yes.
    function _filed(Action memory x, bytes32 author, bytes32 ancestor)
        internal
        view
        returns (uint256 lists)
    {
        bytes32 position = Keys.position(x.purpose, x.subject, x.role);
        TypeId purpose = TypeId.wrap(x.purpose);
        TypeId none = TypeId.wrap(0);
        uint64 n;
        uint64 live;
        (, n,,,) = r.g.index.postingHeadOf(FamilyId.wrap(F_PLACE), purpose, 0, x.subject);
        if (n != 0) lists |= 1 << L_PLACE;
        (, n, live,,) =
            r.g.index.postingHeadOf(FamilyId.wrap(F_POSITION_AUTHORS), none, 0, position);
        if (n != 0) {
            lists |= 1 << L_POSITION_AUTHORS;
            assertEq(live, 1, "position-authors: the one author says yes");
        }
        (, n, live,,) = r.g.index.postingHeadOf(FamilyId.wrap(F_HEAD_AUTHORS), none, 0, position);
        if (n != 0) {
            lists |= 1 << L_HEAD_AUTHORS;
            assertEq(live, 1, "head-authors: the one author says yes");
        }
        (, n,,,) = r.g.index.postingHeadOf(FamilyId.wrap(F_ROLE_PLACES), purpose, 0, x.role);
        if (n != 0) lists |= 1 << L_ROLE_PLACES;
        (, n,,,) = r.g.index.postingHeadOf(FamilyId.wrap(F_PLACE_BELOW), purpose, 0, ancestor);
        if (n != 0) lists |= 1 << L_PLACE_BELOW;
        (, n,,,) = r.g.index
            .postingHeadOf(
                FamilyId.wrap(F_SCOPE_BELOW), none, 0, Keys.scopeBelow(author, x.purpose, ancestor)
            );
        if (n != 0) lists |= 1 << L_SCOPE_BELOW;
    }

    /// Every purpose word the release defines, read from the source (`library Purpose`), so a word added there is
    /// met here without anyone remembering this test.
    function _purposeWords() internal view returns (bytes32[] memory words) {
        string[] memory parts =
            vm.split(vm.readFile("src/interfaces/Actions.sol"), 'keccak256("efs/purpose/');
        words = new bytes32[](parts.length - 1);
        for (uint256 i = 1; i < parts.length; ++i) {
            words[i - 1] =
                keccak256(bytes(string.concat("efs/purpose/", vm.split(parts[i], '"')[0])));
        }
    }

    /// Nothing on chain ties a recipe to the fold (`FamilyRecipe`): the recipe is the generation's word about its
    /// own code. This test is the tie, in three parts that must agree:
    ///   1. the live generation declares the pinned recipes (`test_the_recipes_are_the_pinned_ones`);
    ///   2. for one first statement under EVERY purpose word of the release (read from the source) and under a word
    ///      it does not define, what the fold in fact filed in each of the six purpose-dependent lists is exactly
    ///      this file's table (`_expected`);
    ///   3. `FamilyRecipe.files` says the same of the declared recipe, list by list;
    ///   4. for every purpose an authors list files, each later move of a head (not this, yes again, a second
    ///      author's first not this and yes, release, restore) moves the list's yes-count exactly (`_moves`).
    /// A release that makes the fold file a purpose more (or less) fails part 2 until the table is edited, and the
    /// table stands beside the recipe literals: the same edit must move the kind's recipe. Dropping a purpose from
    /// one list only (say the folder mark from `position-authors`) fails part 2 as well.
    function test_the_fold_files_exactly_what_the_recipe_covers() public {
        // a path three deep: the statements are made at its middle level, so the two roll-ups have an ancestor
        bytes32[] memory t = _path("w", 3);
        (bytes32 top, bytes32 mid, bytes32 leaf) = (t[0], t[1], t[2]);
        (Action[] memory fa, bytes[] memory fb,,) = EfsFiles.createFile(
            ft, _pid(alice), mid, keccak256("tripwire"), "notes.txt", "doc", true
        );
        _execAs(alice, fa, fb);

        Action memory app = EfsTopics.property(mid, EfsTopics.propertyKey("k"), thing, 0);
        app.purpose = APP_PURPOSE;
        Action[] memory said = new Action[](6);
        said[0] = EfsTopics.tag(mid, thing, 0, 1);
        said[1] = EfsTopics.mark(mid, leaf, 0, 0);
        said[2] = EfsTopics.property(mid, EfsTopics.propertyKey("k"), thing, 0);
        said[3] = EfsTopics.same(mid, leaf, 0);
        said[4] = EfsTopics.broader(leaf, mid, 0);
        said[5] = app;
        for (uint256 i; i < said.length; ++i) {
            _say(alice, said[i]);
        }

        IIndexReads ix = IIndexReads(r.hot.index());
        (bytes32 topicType, bytes32 wordType) = ix.topicTypes();
        bytes32[6] memory families = [
            F_PLACE, F_POSITION_AUTHORS, F_HEAD_AUTHORS, F_ROLE_PLACES, F_PLACE_BELOW, F_SCOPE_BELOW
        ];
        uint8[6] memory kinds = [uint8(6), 20, 22, 21, 7, 19];
        bytes32[] memory words = _purposeWords();
        assertGt(words.length, 0, "the source names its purpose words");
        bool[] memory met = new bool[](words.length);
        for (uint256 i; i < said.length + fa.length; ++i) {
            Action memory x = i < said.length ? said[i] : fa[i - said.length];
            if (x.kind != ActionKind.BIND) continue;
            string memory at = vm.toString(x.purpose);
            for (uint256 k; k < words.length; ++k) {
                if (words[k] == x.purpose) met[k] = true;
            }
            (uint256 want, bool known) = _expected(x.purpose);
            assertTrue(known, string.concat("a purpose this file has no row for: ", at));
            // BROADER is stated at the leaf: its proper ancestors include the middle level
            uint256 got = _filed(x, _pid(alice), x.subject == leaf ? mid : top);
            assertEq(got, want, string.concat("the fold, purpose ", at));
            for (uint256 l; l < 6; ++l) {
                uint8 answer = FamilyRecipe.files(
                    ix.familyRecipe(FamilyId.wrap(families[l])),
                    kinds[l],
                    x.purpose,
                    topicType,
                    wordType
                );
                assertEq(
                    answer,
                    (want >> l) & 1 != 0 ? FamilyRecipe.FILED : FamilyRecipe.NOT_FILED,
                    string.concat("the recipe, list ", vm.toString(l), ", purpose ", at)
                );
            }
        }
        for (uint256 k; k < words.length; ++k) {
            assertTrue(
                met[k],
                string.concat("a purpose word with no statement here: word ", vm.toString(k))
            );
        }

        // An authors list counts who says yes NOW, and that figure is moved by a different part of the fold from the
        // one that files the first statement (`RealmIndex._foldBind`, through `_authorsList`). So for every purpose
        // an authors list files, each later move of a head is checked too: a purpose dropped from that part alone
        // would leave the entries right and the yes-count wrong.
        for (uint256 i; i < said.length + fa.length; ++i) {
            Action memory x = i < said.length ? said[i] : fa[i - said.length];
            if (x.kind != ActionKind.BIND) continue;
            (uint256 want,) = _expected(x.purpose);
            bytes32 family = (want >> L_POSITION_AUTHORS) & 1 != 0
                ? F_POSITION_AUTHORS
                : (want >> L_HEAD_AUTHORS) & 1 != 0 ? F_HEAD_AUTHORS : bytes32(0);
            if (family == 0) continue;
            _moves(family, x);
        }
    }

    function _authors(
        bytes32 family,
        bytes32 position,
        uint64 count,
        uint64 live,
        string memory what
    ) internal view {
        (, uint64 n, uint64 yes,,) =
            r.g.index.postingHeadOf(FamilyId.wrap(family), TypeId.wrap(0), 0, position);
        assertEq(n, count, string.concat(what, ": authors"));
        assertEq(yes, live, string.concat(what, ": who say yes now"));
    }

    /// `x` (alice's first yes, standing) as `who`'s next statement of `kind` at the same position.
    function _next(address who, Action memory x, uint8 kind) internal {
        bytes32 position = Keys.position(x.purpose, x.subject, x.role);
        (, uint64 revision,,,,,,) = r.hot.head(Keys.binding(_pid(who), position));
        Action memory y = Action(
            kind,
            x.typeId,
            x.bodyHashOrRecordId,
            x.purpose,
            x.subject,
            x.role,
            kind == ActionKind.BIND ? x.target : bytes32(0),
            revision,
            kind == ActionKind.BIND ? x.saltOrStrength : bytes32(0)
        );
        _say(who, y);
    }

    /// Every move of a head after the first yes, by the first author and by a second one whose first statement is
    /// a "not this", with the list's two figures after each.
    function _moves(bytes32 family, Action memory x) internal {
        bytes32 position = Keys.position(x.purpose, x.subject, x.role);
        string memory at = vm.toString(x.purpose);
        _authors(family, position, 1, 1, string.concat("first yes, ", at));
        _next(alice, x, ActionKind.UNBIND);
        _authors(family, position, 1, 0, string.concat("not this, ", at));
        _next(alice, x, ActionKind.BIND);
        _authors(family, position, 1, 1, string.concat("yes again, ", at));
        _next(bob, x, ActionKind.UNBIND);
        _authors(family, position, 2, 1, string.concat("a second author's first not this, ", at));
        _next(bob, x, ActionKind.BIND);
        _authors(family, position, 2, 2, string.concat("the second author's yes, ", at));
        _next(alice, x, ActionKind.RELEASE);
        _authors(family, position, 2, 1, string.concat("released, ", at));
        _next(alice, x, ActionKind.BIND);
        _authors(family, position, 2, 2, string.concat("restored, ", at));
        _next(bob, x, ActionKind.RELEASE);
        _authors(family, position, 2, 1, string.concat("the second author's release, ", at));
    }
}
