// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {BuildSteps} from "../harness/BuildSteps.sol";
import {TopicListsHistory} from "./TopicListsHistory.sol";
import {IGeneration1, IndexDeploy} from "../harness/IndexDeploy.sol";
import {ManifestCopy} from "../harness/ManifestCopy.sol";
import {KernelDeploy} from "../harness/KernelDeploy.sol";
import {IndexDoubleDefaults} from "../harness/doubles/IndexDoubles.sol";
import {IndexDeployer} from "../../src/control/IndexDeployer.sol";
import {IndexPlan} from "../harness/IndexPlan.sol";
import {IndexReplayDecoder} from "../../src/index/IndexReplayDecoder.sol";
import {PostingStore} from "../../src/index/PostingStore.sol";
import {BitmapStore} from "../../src/index/BitmapStore.sol";
import {RealmIndex} from "../../src/index/RealmIndex.sol";
import {IndexReads} from "../../src/index/IndexReads.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {Action, Place, PostingKey, Purpose, ScopeKey} from "../../src/interfaces/Actions.sol";
import {Unit} from "../../src/interfaces/Index.sol";
import {IBitmapStore} from "../../src/interfaces/IBitmapStore.sol";
import {IPostingStore} from "../../src/interfaces/IPostingStore.sol";
import {E_INDEX_CALL} from "../../src/interfaces/Errors.sol";
import {E_FILES_FINAL} from "../../src/profiles/FilesProfile.sol";

/// @notice The mark laws (`FilesFinalValidator` codes 17, 18, 19) on a Realm with a history they never judged.
///         Live tests of the laws are `test/readers/FolderMarks.t.sol` and `test/profiles/FilesFinalValidator.t.sol`.
///
///         The Realm starts with no validator (FilesFixture `withoutValidator`), as a Realm of a release before the
///         laws is for marks: real marks and junk are admitted alike. Then a generation that pins the validator is
///         built from that history and activated (docs INDEX-BUILD; docs/design/upgrade-map.md, "the laws"). Shown:
///
///         - a build never calls a validator: the built lists hold the history as it was admitted, junk included, so
///           a reader's own check of each row stays (`test_history_is_inherited_as_admitted`);
///         - from the activation on, each law refuses a new first statement, for every author, and admits a real
///           one (`test_the_laws_judge_from_the_activation_on`);
///         - "first" is the author's first statement at the position in the whole history, not the first since the
///           activation: what an author said before the laws they can still change, hide and take back, whatever it
///           names, and a mark whose target is not its role can be re-bound only with the target put right
///           (`test_an_author_keeps_control_of_what_they_said_before_the_laws`);
///         - a mark from before the laws whose target is no record (a subject, an address) can be hidden and taken
///           back and never said again (`test_a_mark_whose_target_is_no_record_cannot_be_said_again`);
///         - the same holds when the generation is replayed, not built (`test_replayed_instead_of_built`).
///         The all-authors lists of marks (`place`, `position-authors`) are built from the same history under the
///         same rule, and the live fold goes on in them after the activation.
contract MarkLawsFromHistoryTest is TopicListsHistory {
    bytes32 internal constant CHILD_MARK = Purpose.CHILD_MARK;
    bytes32 internal constant ROOT = Place.ROOT;

    bytes32 internal a; // /m-0
    bytes32 internal ab; // /m-0/m-1
    bytes32 internal abc; // /m-0/m-1/m-2
    bytes32 internal zq; // /z-0/z-1, registered, no child of /m-0
    bytes32 internal nowhere = keccak256("mark-laws/no such place");

    function setUp() public virtual override {
        withoutValidator = true;
        super.setUp();
        bytes32[] memory t = _path("m", 3);
        (a, ab, abc) = (t[0], t[1], t[2]);
        zq = _path("z", 2)[1];
    }

    // ---- the history no law judged ----------------------------------------------------------------------------------

    /// Bob: one real mark and four statements the laws would refuse. Alice: one real mark at the root.
    function _unjudged() internal {
        _say(bob, EfsTopics.mark(a, ab, 0, 0)); // real
        _say(bob, EfsTopics.mark(a, zq, 0, 0)); // 18: no child of /m-0
        _say(bob, EfsTopics.mark(nowhere, ab, 0, 0)); // 17: the parent is no place
        _say(bob, EfsFiles.bind(CHILD_MARK, a, abc, zq, 0)); // 18 and 19: a grandchild, and the target is not the role
        _say(bob, EfsTopics.denyMark(ROOT, ab, 0, 0)); // 18: a first "not this" about no top-level place
        _say(alice, EfsTopics.mark(ROOT, a, 0, EfsTopics.PINNED)); // real
    }

    /// A generation over two fresh stores with the validator as its unit, as `BuildAsOfTest._topicGeneration`.
    function _lawGeneration() internal returns (IndexDeployer d, IGeneration1 ix) {
        IndexPlan.Full memory plan;
        plan.hotAbiId = KernelDeploy.HOT_ABI_ID;
        plan.decoder = address(new IndexReplayDecoder());
        plan.postingInitcode = type(PostingStore).creationCode;
        plan.postingFamilies = IndexDeploy.postingFamilies();
        plan.bitmapInitcode = type(BitmapStore).creationCode;
        plan.bitmapFamilies = IndexDeploy.bitmapFamilies();
        plan.readsInitcode = type(IndexReads).creationCode;
        plan.generationInitcode = type(RealmIndex).creationCode;
        Unit[] memory units = new Unit[](1);
        units[0] = Unit({
            foldHook: address(0),
            foldCodehash: 0,
            finalHook: address(validator),
            finalCodehash: address(validator).codehash,
            familyIds: new bytes32[](0),
            purposeFilter: Purpose.FOLDER,
            hotAbiId: KernelDeploy.HOT_ABI_ID,
            identity: validator.identity()
        });
        plan.units = units;
        plan.specs = _specs();
        plan.work = IndexDoubleDefaults.workModel();
        plan.topicTypeId = typeIds[T_TOPIC];
        plan.topicWordTypeId = typeIds[T_TOPIC_WORD];
        plan.liveManifest = ManifestCopy.ofLive(address(r.ledger));
        d = IndexPlan.create(address(r.ledger), plan);
        ix = IGeneration1(IndexPlan.run(d, plan));
    }

    IPostingStore internal built; // the law generation's posting store

    /// The history, then the law generation caught up (built, or replayed) and activated.
    function _upgrade(bool replay) internal returns (IBitmapStore bs) {
        _unjudged();
        (IndexDeployer d, IGeneration1 ix) = _lawGeneration();
        if (replay) {
            BuildSteps.all(ix, 1);
        } else {
            (uint64 admissions,,,) = r.hot.counts();
            while (ix.buildUnits(64) != admissions) {}
        }
        this.activateNow(address(ix));
        bs = IBitmapStore(d.bitmapStore());
        built = IPostingStore(d.postingStore());
    }

    function _marksAt(IBitmapStore bs, address who, bytes32 parent)
        internal
        view
        returns (uint64 count, uint64 live)
    {
        (count, live,,,,) = bs.scopeHead(ScopeKey.wrap(Keys.scope(_pid(who), CHILD_MARK, parent)));
    }

    /// Everyone's marks at `parent` (the `place` list): filings, and distinct children ever stated there.
    function _everyoneAt(bytes32 parent) internal view returns (uint64 filings, uint64 children) {
        (filings, children,,) =
            built.postingHead(PostingKey.wrap(Keys.placeList(CHILD_MARK, parent)));
    }

    /// Everyone who marked or refused `child` at `parent` (`position-authors`): authors, and those who say yes now.
    function _authorsOf(bytes32 parent, bytes32 child)
        internal
        view
        returns (uint64 authors, uint64 yes)
    {
        (authors, yes,,) = built.postingHead(
            PostingKey.wrap(Keys.positionAuthorsList(Keys.position(CHILD_MARK, parent, child)))
        );
    }

    function _refused(address who, Action memory x, uint8 code) internal {
        Action[] memory acts = _one(x);
        vm.expectRevert(
            abi.encodeWithSelector(
                E_INDEX_CALL.selector,
                abi.encodeWithSelector(E_FILES_FINAL.selector, code, uint8(0))
            )
        );
        this.execFor(who, acts);
    }

    function execFor(address who, Action[] calldata acts) external {
        require(msg.sender == address(this));
        _execAs(who, acts, new bytes[](acts.length));
    }

    // ---- 1. a build takes no fact from a law ------------------------------------------------------------------------

    function test_history_is_inherited_as_admitted() public {
        IBitmapStore bs = _upgrade(false);
        (uint64 count, uint64 live) = _marksAt(bs, bob, a);
        assertEq(count, 3, "bob's list at /m-0: the real mark and two the laws would refuse");
        assertEq(live, 3, "all three stand");
        (count, live) = _marksAt(bs, bob, nowhere);
        assertEq(count, 1, "a mark at no place is in the built list too");
        (count, live) = _marksAt(bs, bob, ROOT);
        assertEq(count, 1, "and the first 'not this' about no child");
        assertEq(live, 0, "which is no live entry");
        // the all-authors lists are built from the same history, by the same rule: no law is asked
        (uint64 filings, uint64 children) = _everyoneAt(a);
        assertEq(filings, 3, "everyone's marks at /m-0: three filings");
        assertEq(children, 3, "three children stated there, two of them no children at all");
        (uint64 authors, uint64 yes) = _authorsOf(a, zq);
        assertEq(authors, 1, "bob marked a path that is no child");
        assertEq(yes, 1);
        (filings, children) = _everyoneAt(ROOT);
        assertEq(filings, 2, "the root: alice's mark and bob's 'not this' about no top-level place");
        (authors, yes) = _authorsOf(ROOT, ab);
        assertEq(authors, 1);
        assertEq(yes, 0, "nobody says yes");
        (filings,) = _everyoneAt(nowhere);
        assertEq(filings, 1, "and a list at no place");
    }

    // ---- 2. the laws, from the activation on --------------------------------------------------------------------------

    function test_the_laws_judge_from_the_activation_on() public {
        _upgrade(false);
        // a position bob holds from before is still a first statement for carol
        _refused(carol, EfsTopics.mark(a, zq, 0, 0), 18);
        _refused(carol, EfsTopics.mark(nowhere, ab, 0, 0), 17);
        _refused(carol, EfsFiles.bind(CHILD_MARK, a, ab, zq, 0), 19);
        _refused(carol, EfsTopics.denyMark(ROOT, ab, 0, 0), 18);
        _refused(carol, EfsTopics.denyMark(nowhere, ab, 0, 0), 17);
        // and for bob at a position he never held
        _refused(bob, EfsTopics.mark(ab, zq, 0, 0), 18);
        // the real ones are admitted, a yes and a first "not this"
        _act(carol, EfsTopics.mark(a, ab, 0, EfsTopics.PINNED));
        _act(carol, EfsTopics.mark(ab, abc, 0, 0));
        _act(carol, EfsTopics.denyMark(ROOT, a, 0, 0));
        _act(bob, EfsTopics.mark(ROOT, a, 0, 0));
        assertEq(_rev(carol, CHILD_MARK, a, ab), 1, "carol's mark");
        assertEq(_rev(bob, CHILD_MARK, ROOT, a), 1, "bob's root mark");
        // the live fold goes on in the built lists
        (uint64 authors, uint64 yes) = _authorsOf(a, ab);
        assertEq(authors, 2, "bob from history, carol live");
        assertEq(yes, 2);
        (uint64 filings, uint64 children) = _everyoneAt(a);
        assertEq(filings, 4, "three from history and carol's first yes");
        assertEq(children, 3, "no new child");
        (authors, yes) = _authorsOf(ROOT, a);
        assertEq(authors, 3, "alice from history; carol's 'not this' and bob's yes live");
        assertEq(yes, 2);
    }

    // ---- 3. what an author said before the laws -----------------------------------------------------------------------

    function test_an_author_keeps_control_of_what_they_said_before_the_laws() public {
        IBitmapStore bs = _upgrade(false);
        // the mark that names no child: change its number, hide it, take it back, say it again
        _act(bob, EfsTopics.mark(a, zq, _rev(bob, CHILD_MARK, a, zq), EfsTopics.PINNED));
        _act(bob, EfsTopics.denyMark(a, zq, _rev(bob, CHILD_MARK, a, zq), 0));
        _act(bob, EfsTopics.releaseMark(a, zq, _rev(bob, CHILD_MARK, a, zq)));
        _act(bob, EfsTopics.mark(a, zq, _rev(bob, CHILD_MARK, a, zq), 0));
        // the mark at no place, and the "not this" about no child: taken back
        _act(bob, EfsTopics.releaseMark(nowhere, ab, _rev(bob, CHILD_MARK, nowhere, ab)));
        _act(bob, EfsTopics.releaseMark(ROOT, ab, _rev(bob, CHILD_MARK, ROOT, ab)));
        // the mark whose target is not its role: law 19 is on every BIND, so it cannot be said again as it was
        _refused(bob, EfsFiles.bind(CHILD_MARK, a, abc, zq, _rev(bob, CHILD_MARK, a, abc)), 19);
        // with the target put right it is a re-bind (not a first statement), so laws 17 and 18 do not judge it
        _act(bob, EfsTopics.mark(a, abc, _rev(bob, CHILD_MARK, a, abc), 0));
        _act(bob, EfsTopics.releaseMark(a, abc, _rev(bob, CHILD_MARK, a, abc)));
        (uint64 count, uint64 live) = _marksAt(bs, bob, a);
        assertEq(count, 3, "the list is append-only");
        assertEq(live, 2, "the real mark, and the one bob said again");
        (count, live) = _marksAt(bs, bob, nowhere);
        assertEq(live, 0, "nothing stands at no place");
    }

    // ---- 3b. a mark whose target is no record ----------------------------------------------------------------------

    /// Law 19 also asks that the target be a record. An author never chooses the kind: the kernel derives it from
    /// what the 32 bytes are (a record, else a created subject, else an address-shaped word). Under laws 17 and 18
    /// the role is a registered record, so the kind is always RECORD. At a position older than the laws the role
    /// may be a subject or an address: such a mark can be hidden and taken back, and never said again.
    function test_a_mark_whose_target_is_no_record_cannot_be_said_again() public {
        bytes32 home = bytes32(uint256(uint160(carol)));
        bytes32 salt = keccak256("mark-laws/a subject");
        bytes32 subject = Keys.subject(_pid(carol), salt);
        _act(carol, EfsFiles.create(salt));
        _say(carol, EfsFiles.bind(CHILD_MARK, ab, home, home, 0));
        _say(carol, EfsFiles.bind(CHILD_MARK, ab, subject, subject, 0));
        _upgrade(false);
        assertEq(_kind(carol, ab, home), 3, "inherited as admitted: an ADDRESS target");
        assertEq(_kind(carol, ab, subject), 2, "inherited as admitted: a SUBJECT target");
        // target == role, and still refused: neither is a record
        _refused(
            carol, EfsFiles.bind(CHILD_MARK, ab, home, home, _rev(carol, CHILD_MARK, ab, home)), 19
        );
        _refused(
            carol,
            EfsFiles.bind(CHILD_MARK, ab, subject, subject, _rev(carol, CHILD_MARK, ab, subject)),
            19
        );
        // hidden, then taken back; a restore is a BIND, refused the same way
        _act(carol, EfsTopics.denyMark(ab, home, _rev(carol, CHILD_MARK, ab, home), 0));
        _refused(
            carol, EfsFiles.bind(CHILD_MARK, ab, home, home, _rev(carol, CHILD_MARK, ab, home)), 19
        );
        _act(carol, EfsTopics.releaseMark(ab, home, _rev(carol, CHILD_MARK, ab, home)));
        _act(carol, EfsTopics.releaseMark(ab, subject, _rev(carol, CHILD_MARK, ab, subject)));
        _refused(
            carol,
            EfsFiles.bind(CHILD_MARK, ab, subject, subject, _rev(carol, CHILD_MARK, ab, subject)),
            19
        );
        // a mark made under the laws names a record, whoever makes it
        _act(carol, EfsTopics.mark(ab, abc, 0, 0));
        assertEq(_kind(carol, ab, abc), 1, "a RECORD target");
        assertEq(_kind(bob, a, ab), 1, "and so does a real mark from before the laws");
    }

    function _kind(address who, bytes32 parent, bytes32 child) internal view returns (uint8 kind) {
        (,,, kind,,,,) =
            r.hot.head(Keys.binding(_pid(who), Keys.position(CHILD_MARK, parent, child)));
    }

    // ---- 3c. built against live, for every list a mark touches ---------------------------------------------------------

    function _built() internal returns (IndexDeployer d, IGeneration1 ix) {
        (d, ix) = _lawGeneration();
        (uint64 admissions,,,) = r.hot.counts();
        while (ix.buildUnits(64) != admissions) {}
    }

    /// The same history through the live fold and through a build gives the same lists, entry for entry and head
    /// for head: `place` and `position-authors` (the all-authors lists of marks), the backlinks, each author's
    /// history, scope and role-scope lists. Twice:
    ///   - a history with every kind of later statement, folded live by generation 1 and built by the law
    ///     generation;
    ///   - then, with the law generation live, statements from before the laws are moved (a number-only re-bind,
    ///     masks from BOUND and from MASKED, releases from BOUND and from MASKED, restores from MASKED and from
    ///     RELEASED) and new marks are made, and a third generation built from the whole history equals the law
    ///     generation's stores, which hold the built part and the live part.
    function test_built_mark_lists_equal_the_live_ones() public {
        _unjudged();
        // later statements nobody judged: a second and a third author at a position that is no longer fresh
        _say(carol, EfsTopics.mark(a, ab, 0, 0)); // a first yes at a stated position
        _say(carol, EfsTopics.denyMark(a, ab, _rev(carol, CHILD_MARK, a, ab), 2)); // mask from BOUND
        _say(carol, EfsTopics.denyMark(a, ab, _rev(carol, CHILD_MARK, a, ab), 5)); // mask from MASKED
        _say(alice, EfsTopics.denyMark(a, ab, 0, 0)); // a first no at a stated position
        _say(alice, EfsTopics.releaseMark(a, ab, _rev(alice, CHILD_MARK, a, ab))); // release from MASKED
        _say(bob, EfsTopics.releaseMark(a, zq, _rev(bob, CHILD_MARK, a, zq))); // release from BOUND
        _say(bob, EfsTopics.mark(a, zq, _rev(bob, CHILD_MARK, a, zq), 0)); // restore from RELEASED
        _say(bob, EfsTopics.denyMark(a, zq, _rev(bob, CHILD_MARK, a, zq), 0)); // mask from BOUND
        _say(bob, EfsTopics.mark(a, zq, _rev(bob, CHILD_MARK, a, zq), 0)); // restore from MASKED

        (IndexDeployer d, IGeneration1 ix) = _built();
        IPostingStore lawPosting = IPostingStore(d.postingStore());
        IBitmapStore lawBitmap = IBitmapStore(d.bitmapStore());
        (uint256 lists, uint256 entries) = _assertSameStores(
            IPostingStore(address(r.g.posting)),
            IBitmapStore(address(r.g.bitmap)),
            lawPosting,
            lawBitmap,
            "live fold against a build"
        );
        emit log_named_uint("non-empty posting lists compared", lists);
        emit log_named_uint("their entries", entries);
        // the mark lists are among them, and not empty
        (uint64 authors, uint64 yes,,) = lawPosting.postingHead(
            PostingKey.wrap(Keys.positionAuthorsList(Keys.position(CHILD_MARK, a, ab)))
        );
        assertEq(authors, 3, "bob, carol and alice stated something about /m-0/m-1");
        assertEq(yes, 1, "bob alone says yes");
        (uint64 filings, uint64 children,,) =
            lawPosting.postingHead(PostingKey.wrap(Keys.placeList(CHILD_MARK, a)));
        assertEq(children, 3, "three roles ever stated at /m-0");
        assertEq(
            filings,
            4,
            "three fresh positions and carol's first yes; alice's first no files nothing"
        );

        this.activateNow(address(ix));
        // statements from before the laws, moved under the law generation's live fold
        _say(bob, EfsTopics.mark(a, ab, _rev(bob, CHILD_MARK, a, ab), EfsTopics.PINNED)); // number only
        _say(bob, EfsTopics.denyMark(a, zq, _rev(bob, CHILD_MARK, a, zq), 0)); // mask from BOUND
        _say(bob, EfsTopics.denyMark(a, zq, _rev(bob, CHILD_MARK, a, zq), 7)); // mask from MASKED
        _say(bob, EfsTopics.releaseMark(a, zq, _rev(bob, CHILD_MARK, a, zq))); // release from MASKED
        _say(bob, EfsTopics.denyMark(a, zq, _rev(bob, CHILD_MARK, a, zq), 0)); // mask from RELEASED
        _say(bob, EfsTopics.releaseMark(nowhere, ab, _rev(bob, CHILD_MARK, nowhere, ab))); // release from BOUND
        _say(carol, EfsTopics.mark(a, ab, _rev(carol, CHILD_MARK, a, ab), 0)); // restore from MASKED
        _say(alice, EfsTopics.mark(a, ab, _rev(alice, CHILD_MARK, a, ab), 0)); // restore from RELEASED
        _say(alice, EfsTopics.denyMark(ROOT, a, _rev(alice, CHILD_MARK, ROOT, a), 0)); // mask from BOUND
        // and first statements the laws admit
        _say(carol, EfsTopics.mark(ab, abc, 0, 0));
        _say(alice, EfsTopics.denyMark(ab, abc, 0, 0));
        _say(carol, EfsTopics.mark(ROOT, a, 0, 0));

        (IndexDeployer twin,) = _built();
        _assertSameStores(
            lawPosting,
            lawBitmap,
            IPostingStore(twin.postingStore()),
            IBitmapStore(twin.bitmapStore()),
            "a built part and a live part against a build of the whole history"
        );
        (authors, yes,,) = lawPosting.postingHead(
            PostingKey.wrap(Keys.positionAuthorsList(Keys.position(CHILD_MARK, a, ab)))
        );
        assertEq(authors, 3, "no author is entered twice");
        assertEq(yes, 3, "bob, carol and alice say yes now");
        (authors, yes,,) = lawPosting.postingHead(
            PostingKey.wrap(Keys.positionAuthorsList(Keys.position(CHILD_MARK, a, zq)))
        );
        assertEq(authors, 1);
        assertEq(yes, 0, "bob's mark of no child is hidden");
    }

    // ---- 4. replayed, not built -------------------------------------------------------------------------------------

    function test_replayed_instead_of_built() public {
        IBitmapStore bs = _upgrade(true);
        (uint64 count, uint64 live) = _marksAt(bs, bob, a);
        assertEq(count, 3, "history as admitted");
        assertEq(live, 3);
        _refused(carol, EfsTopics.mark(a, zq, 0, 0), 18);
        _refused(carol, EfsTopics.mark(nowhere, ab, 0, 0), 17);
        _refused(carol, EfsFiles.bind(CHILD_MARK, a, ab, zq, 0), 19);
        _act(carol, EfsTopics.mark(a, ab, 0, 0));
        _act(bob, EfsTopics.releaseMark(a, zq, _rev(bob, CHILD_MARK, a, zq)));
    }
}
