// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {TopicReadersBase} from "./TopicReadersBase.sol";
import {TopicListsHistory} from "../integration/TopicListsHistory.sol";
import {FirstRecipeReads} from "../harness/FirstRecipeReads.sol";
import {IGeneration1} from "../harness/IndexDeploy.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {FamilyRecipe} from "../../src/lib/FamilyRecipe.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {FamilyId, Place, Purpose} from "../../src/interfaces/Actions.sol";
import {DigestSpec} from "../../src/interfaces/Index.sol";
import {IIndexReads} from "../../src/interfaces/IIndexReads.sol";
import {
    AuthorRow,
    ITopicEveryoneReader,
    PlaceRow,
    TopicPageInfo
} from "../../src/interfaces/Readers.sol";
import {Coverage, Qualified, Status} from "../../src/interfaces/Results.sol";

/// @notice The readers of the all-authors lists ask the live generation what it files before they answer about a
///         purpose (`TopicReaderBase._keeps`, `FamilyRecipe.covers`).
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
///           - a position nobody has stated anything at is a true empty answer under either.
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

    /// A recipe the reader does not know is refused for every purpose: it never answers from a list whose rule it
    /// cannot name.
    function test_an_unknown_recipe_is_refused() public {
        address ix = r.hot.index();
        vm.mockCall(
            ix,
            abi.encodeWithSelector(IIndexReads.familyRecipe.selector),
            abi.encode(keccak256("a later release's recipe"))
        );
        _all(_ask(CHILD_MARK, a, ab), Status.UNSUPPORTED, "unknown recipe, mark");
        _all(_ask(Purpose.TAG, a, thing), Status.UNSUPPORTED, "unknown recipe, tag");
    }
}
