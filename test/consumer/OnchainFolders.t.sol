// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {console2} from "forge-std/Test.sol";
import {TopicReadersBase} from "../readers/TopicReadersBase.sol";
import {FilesPageReader} from "../../src/readers/FilesPageReader.sol";
import {LensReader} from "../../src/readers/LensReader.sol";
import {Action, Native, Place, Purpose} from "../../src/interfaces/Actions.sol";
import {ILedger} from "../../src/interfaces/ILedger.sol";
import {ILedgerReads} from "../../src/interfaces/ILedgerReads.sol";
import {
    Cursor,
    IFilesPageReader,
    ILensReader,
    ITopicLookupReader
} from "../../src/interfaces/Readers.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {
    EfsFolders,
    E_FOLDERS_NO_WORDS,
    E_FOLDERS_NOT_A_PLACE,
    E_FOLDERS_NOT_STATED,
    E_FOLDERS_ROOT,
    E_FOLDERS_TOO_DEEP
} from "../../src/lib/EfsFolders.sol";
import {EfsNative} from "../../src/lib/EfsNative.sol";
import {
    EfsRead,
    E_EFS_ENCRYPTED,
    E_EFS_NOT_A_FOLDER,
    E_EFS_NOT_EXTERNAL,
    E_EFS_NO_ENTRY,
    E_EFS_OFF_CHAIN,
    E_EFS_RANGE,
    E_EFS_TOO_DEEP,
    E_EFS_TOO_LONG,
    E_EFS_TOO_MANY_NODES
} from "../../src/lib/EfsRead.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {Keys} from "../../src/lib/Keys.sol";

/// A contract that keeps shared folders as itself with `EfsFolders`: New folder, a save with the walk, Unpin,
/// a removal with the cascade, Hide. Every write is one publication. No access control: it is a test of the calls.
contract FolderWriter {
    using EfsNative for ILedger;

    ILedger public immutable LEDGER;
    address internal immutable LENS;
    address internal immutable LOOKUP;
    bytes32 internal immutable WORD_TYPE;
    bytes32 internal immutable TOPIC_TYPE;
    bytes32 internal immutable ROOT_TYPE;
    bytes32 internal immutable NAME_TYPE;
    bytes32 internal immutable DIRECTORY_TYPE;
    uint256 internal made;

    constructor(
        ILedger ledger_,
        address lens_,
        address lookup_,
        EfsFiles.Types memory files_,
        EfsTopics.Types memory topics_
    ) {
        LEDGER = ledger_;
        LENS = lens_;
        LOOKUP = lookup_;
        WORD_TYPE = topics_.word;
        TOPIC_TYPE = topics_.topic;
        ROOT_TYPE = files_.root;
        NAME_TYPE = files_.name;
        DIRECTORY_TYPE = files_.directory;
    }

    function principal() public view returns (bytes32) {
        return LEDGER.asContract();
    }

    function folders() public view returns (EfsFolders.Places memory) {
        return EfsFolders.Places(
            address(LEDGER), ILensReader(LENS), ITopicLookupReader(LOOKUP), WORD_TYPE, TOPIC_TYPE
        );
    }

    /// New folder `words` below `base`: registrations, the walk above, the pin.
    function newFolder(bytes32 base, bytes[] calldata words, uint256 maxLevels)
        external
        returns (bytes32 place, uint256 sent, uint256 hidden)
    {
        (Action[] memory a, bytes[] memory b, bytes32 p, EfsFolders.Hidden[] memory h) =
            EfsFolders.newFolder(folders(), principal(), base, words, maxLevels);
        _send(a, b);
        return (p, a.length, h.length);
    }

    /// Save a new file `name` at the shared place `place`: the walk's marks first, then the file, one publication.
    function save(bytes32 place, bytes calldata name, bytes calldata document, uint256 maxLevels)
        external
        returns (uint256 marks, uint256 hidden)
    {
        (Action[] memory m, EfsFolders.Hidden[] memory h) =
            EfsFolders.walk(folders(), principal(), place, maxLevels);
        (Action[] memory fa, bytes[] memory fb,,) =
            EfsFiles.createFile(_files(), principal(), place, bytes32(++made), name, document, true);
        (Action[] memory a, bytes[] memory b) = EfsFiles.concat(m, new bytes[](m.length), fa, fb);
        _send(a, b);
        return (m.length, h.length);
    }

    /// The walk alone (the repair): marks every unmarked level of `place`'s chain.
    function walk(bytes32 place, uint256 maxLevels) external returns (uint256 sent) {
        (Action[] memory m,) = EfsFolders.walk(folders(), principal(), place, maxLevels);
        _send(m, new bytes[](m.length));
        return m.length;
    }

    function planWalk(bytes32 place, uint256 maxLevels)
        external
        view
        returns (Action[] memory m, EfsFolders.Hidden[] memory h)
    {
        return EfsFolders.walk(folders(), principal(), place, maxLevels);
    }

    /// Where the last cascade this contract sent stopped at its bound: the place a later step starts from
    /// (`sweep`); 0 when it ended by its own rule.
    bytes32 public next;

    function unpin(bytes32 place, uint256 maxLevels)
        external
        returns (bool released, uint256 sent)
    {
        Action[] memory a;
        (a, released, next) =
            EfsFolders.unpin(folders(), principal(), place, new Action[](0), maxLevels);
        _send(a, new bytes[](a.length));
        return (released, a.length);
    }

    /// Remove this contract's entry `name` at `place` and unpin `place`, one publication: the removal is the
    /// unpin's `others`, so "does the folder still hold data" is answered for after the removal.
    function removeAndUnpin(bytes32 place, bytes calldata name, uint256 maxLevels)
        external
        returns (bool released, uint256 sent)
    {
        (, uint64 revision,) = EfsRead.ownEntry(_ledgerOnly(), principal(), place, name);
        (Action[] memory ra, bytes[] memory rb) = EfsFiles.remove(place, name, revision);
        Action[] memory up;
        (up, released, next) = EfsFolders.unpin(folders(), principal(), place, ra, maxLevels);
        (Action[] memory a, bytes[] memory b) = EfsFiles.concat(ra, rb, up, new bytes[](up.length));
        _send(a, b);
        return (released, a.length);
    }

    function planUnpin(bytes32 place, Action[] calldata others, uint256 maxLevels)
        external
        view
        returns (Action[] memory a)
    {
        (a,,) = EfsFolders.unpin(folders(), principal(), place, others, maxLevels);
    }

    /// A new file `name` at `place` with no walk: for a home or a folder made by name, which need no marks.
    function saveAt(bytes32 place, bytes calldata name, bytes calldata document) external {
        (Action[] memory a, bytes[] memory b,,) =
            EfsFiles.createFile(_files(), principal(), place, bytes32(++made), name, document, true);
        _send(a, b);
    }

    /// A folder made by name (a `files-directory/1` record) at `place`.
    function makeFolder(bytes32 place, bytes calldata name) external returns (bytes32 directory) {
        Action[] memory a;
        bytes[] memory b;
        (a, b, directory) =
            EfsFiles.createFolder(_files(), principal(), place, bytes32(++made), name, true);
        _send(a, b);
    }

    /// Remove this contract's entry `name` at `place`, with one step of the cascade in the same publication. The
    /// cascade is given the removal, so the library counts it.
    function remove(bytes32 place, bytes calldata name, uint256 maxLevels)
        external
        returns (uint256 released)
    {
        (, uint64 revision,) = EfsRead.ownEntry(_ledgerOnly(), principal(), place, name);
        (Action[] memory ra, bytes[] memory rb) = EfsFiles.remove(place, name, revision);
        Action[] memory up;
        (up, next) = EfsFolders.cascade(folders(), principal(), place, ra, maxLevels);
        (Action[] memory a, bytes[] memory b) = EfsFiles.concat(ra, rb, up, new bytes[](up.length));
        _send(a, b);
        return up.length;
    }

    /// Move this contract's entry `name` from `from` to `to` under the same name, one publication: the walk's marks
    /// of `to`'s chain, the move, then one step of the cascade from `from`. The cascade is given every action
    /// before it, so a level the publication itself fills or marks is not released.
    function move(bytes32 from, bytes calldata name, bytes32 to, uint256 maxLevels)
        external
        returns (uint256 marks, uint256 released)
    {
        (, uint64 revision, bytes32 target) =
            EfsRead.ownEntry(_ledgerOnly(), principal(), from, name);
        (, uint64 revisionTo,) = EfsRead.ownEntry(_ledgerOnly(), principal(), to, name);
        (Action[] memory m,) = EfsFolders.walk(folders(), principal(), to, maxLevels);
        (Action[] memory mv, bytes[] memory mb) =
            EfsFiles.move(_files(), target, from, name, revision, to, name, revisionTo, false);
        (Action[] memory a, bytes[] memory b) = EfsFiles.concat(m, new bytes[](m.length), mv, mb);
        Action[] memory up;
        (up, next) = EfsFolders.cascade(folders(), principal(), from, a, maxLevels);
        (a, b) = EfsFiles.concat(a, b, up, new bytes[](up.length));
        _send(a, b);
        return (m.length, up.length);
    }

    /// Tag `thing` at `place` and remove the entry `name` there, one publication, with the cascade.
    function tagAndRemove(bytes32 place, bytes32 thing, bytes calldata name, uint256 maxLevels)
        external
        returns (uint256 released)
    {
        (, uint64 revision,) = EfsRead.ownEntry(_ledgerOnly(), principal(), place, name);
        Action[] memory a = new Action[](2);
        a[0] = EfsTopics.tag(place, thing, 0, 1);
        a[1] = EfsFiles.release(Purpose.FOLDER, place, keccak256(name), revision);
        Action[] memory up;
        (up, next) = EfsFolders.cascade(folders(), principal(), place, a, maxLevels);
        bytes[] memory b;
        (a, b) = EfsFiles.concat(a, new bytes[](2), up, new bytes[](up.length));
        _send(a, b);
        return up.length;
    }

    /// One step of the cascade on its own, from `place`: the repair of a cascade a bound cut short, and of any
    /// empty folder nobody pinned that still shows. Read and sent in this one transaction.
    function sweep(bytes32 place, uint256 maxLevels) external returns (uint256 released) {
        Action[] memory up;
        (up, next) = EfsFolders.cascade(folders(), principal(), place, new Action[](0), maxLevels);
        _send(up, new bytes[](up.length));
        return up.length;
    }

    /// What one step of the cascade from `place` would release in a publication that also carries `others`.
    function planCascade(bytes32 place, Action[] calldata others, uint256 maxLevels)
        external
        view
        returns (Action[] memory releases, bytes32 next_)
    {
        return EfsFolders.cascade(folders(), principal(), place, others, maxLevels);
    }

    function hasData(bytes32 place, Action[] calldata others) external view returns (bool) {
        return EfsFolders.hasData(folders(), principal(), place, others);
    }

    function liveAt(bytes32 place) external view returns (bool known, uint256 live) {
        return EfsFolders.liveAt(folders(), principal(), place);
    }

    /// Whether the last `releaseMine` this contract sent left more of the list unread.
    bool public more;

    /// Release the live entries of this contract's own list at (`purpose`, `place`) that one call reads from the
    /// start of the list, one publication. `more` says whether to call again.
    function releaseMine(bytes32 place, bytes32 purpose, uint32 budget, uint256 maxPages)
        external
        returns (uint256 sent)
    {
        Cursor memory start;
        Action[] memory a;
        (a,, more) =
            EfsFolders.releaseMine(folders(), principal(), place, purpose, start, budget, maxPages);
        _send(a, new bytes[](a.length));
        return a.length;
    }

    /// One call of Remove what is mine from `cursor`, sending nothing.
    function readMine(
        bytes32 place,
        bytes32 purpose,
        Cursor calldata cursor,
        uint32 budget,
        uint256 maxPages
    ) external view returns (Action[] memory releases, Cursor memory next_, bool more_) {
        return
            EfsFolders.releaseMine(folders(), principal(), place, purpose, cursor, budget, maxPages);
    }

    /// The last step of removing a folder: this contract's own mark of `place`, then the cascade.
    function removeOwnMark(bytes32 place, uint256 maxLevels) external returns (uint256 sent) {
        Action[] memory a;
        (a, next) =
            EfsFolders.removeOwnMark(folders(), principal(), place, new Action[](0), maxLevels);
        _send(a, new bytes[](a.length));
        return a.length;
    }

    /// Remove this contract's entry `name` at `place` and the folder's own mark, one publication: the removal is
    /// `removeOwnMark`'s `others`.
    function removeWithMark(bytes32 place, bytes calldata name, uint256 maxLevels)
        external
        returns (uint256 sent)
    {
        (, uint64 revision,) = EfsRead.ownEntry(_ledgerOnly(), principal(), place, name);
        (Action[] memory ra, bytes[] memory rb) = EfsFiles.remove(place, name, revision);
        Action[] memory up;
        (up, next) = EfsFolders.removeOwnMark(folders(), principal(), place, ra, maxLevels);
        (Action[] memory a, bytes[] memory b) = EfsFiles.concat(ra, rb, up, new bytes[](up.length));
        _send(a, b);
        return a.length;
    }

    function _ledgerOnly() private view returns (EfsRead.Realm memory rr) {
        rr.ledger = address(LEDGER);
    }

    function hide(bytes32 place) external {
        Action[] memory a = new Action[](1);
        a[0] = EfsFolders.hide(folders(), principal(), place);
        _send(a, new bytes[](1));
    }

    function unhide(bytes32 place) external {
        Action[] memory a = new Action[](1);
        a[0] = EfsFolders.unhide(folders(), principal(), place);
        _send(a, new bytes[](1));
    }

    /// Raw statements (no bodies), as a contract of an earlier release could have made them.
    function say(Action[] calldata a) external {
        _send(a, new bytes[](a.length));
    }

    function _send(Action[] memory a, bytes[] memory b) private {
        if (a.length == 0) return;
        Native memory ctx = LEDGER.currentContext(LEDGER.asContract(), a);
        EfsNative.execute(LEDGER, a, b, ctx);
    }

    function _files() private view returns (EfsFiles.Types memory t) {
        t.root = ROOT_TYPE;
        t.name = NAME_TYPE;
        t.directory = DIRECTORY_TYPE;
    }
}

/// A contract that reads shared folders and files under a fixed list of authors, and never writes.
contract FolderReader {
    address internal immutable LEDGER;
    address internal immutable READS;
    address internal immutable PAGES;
    address internal immutable LENS;
    bytes32 internal immutable ROOT_TYPE;
    bytes32 internal immutable CHILD_TYPE;
    bytes32 internal immutable WORD_TYPE;
    bytes32 internal immutable TOPIC_TYPE;
    bytes32 internal immutable BYTES_TYPE;
    bytes32 internal immutable SPAN_TYPE;
    bytes32 internal immutable CONTENT_TYPE;
    bytes32 internal immutable EXTERNAL_TYPE;
    bytes32[] internal authors;

    constructor(
        EfsRead.Realm memory r,
        EfsTopics.Types memory t,
        EfsFiles.Types memory f,
        bytes32[] memory authors_
    ) {
        LEDGER = r.ledger;
        READS = address(r.reads);
        PAGES = address(r.pages);
        LENS = address(r.lens);
        ROOT_TYPE = r.rootType;
        CHILD_TYPE = r.childType;
        WORD_TYPE = t.word;
        TOPIC_TYPE = t.topic;
        BYTES_TYPE = f.bytes_;
        SPAN_TYPE = f.span;
        CONTENT_TYPE = f.content;
        EXTERNAL_TYPE = f.external_;
        authors = authors_;
    }

    /// The first page of the sub-folders the authors show at `parent`.
    function subFolders(bytes32 parent, uint32 budget)
        external
        view
        returns (EfsRead.SubFolder[] memory rows, uint256 skipped, bool more)
    {
        Cursor memory start;
        (rows,, more, skipped) =
            EfsRead.children(_realm(), _topics(), parent, authors, start, budget);
    }

    /// The first page of the raw marks (not the folder list).
    function rawMarks(bytes32 parent, uint32 budget) external view returns (bytes32[] memory rows) {
        Cursor memory start;
        (rows,,) = EfsRead.rawMarks(_realm(), parent, authors, start, budget);
    }

    function resolve(bytes32 place, bytes[] calldata names, uint256 maxNames)
        external
        view
        returns (bytes32, bool)
    {
        return EfsRead.resolvePath(_realm(), place, names, authors, maxNames);
    }

    function readPath(bytes32 place, bytes[] calldata names, uint256 maxNames, uint32 maxBytes)
        external
        view
        returns (bytes memory)
    {
        return EfsRead.readPath(_realm(), place, names, authors, maxNames, maxBytes);
    }

    function readRange(bytes32 revision, uint256 offset, uint256 length, uint256 maxNodes)
        external
        view
        returns (bytes memory)
    {
        return EfsRead.readRange(_realm(), _files(), revision, offset, length, maxNodes);
    }

    function content(bytes32 revision) external view returns (EfsRead.Content memory) {
        return EfsRead.content(_realm(), _files(), revision);
    }

    function location(bytes32 revision, uint32 maxBytes) external view returns (bytes memory) {
        return EfsRead.location(_realm(), _files(), revision, maxBytes);
    }

    function parentOf(bytes32 place) external view returns (bytes32) {
        return EfsFolders.parentOf(_folders(), place);
    }

    function isUnder(bytes32 place, bytes32 ancestor, uint256 maxLevels)
        external
        view
        returns (bool)
    {
        return EfsFolders.isUnder(_folders(), place, ancestor, maxLevels);
    }

    function _realm() private view returns (EfsRead.Realm memory) {
        return EfsRead.Realm(
            LEDGER,
            ILedgerReads(READS),
            IFilesPageReader(PAGES),
            ILensReader(LENS),
            ROOT_TYPE,
            CHILD_TYPE
        );
    }

    function _topics() private view returns (EfsTopics.Types memory t) {
        t.word = WORD_TYPE;
        t.topic = TOPIC_TYPE;
    }

    function _files() private view returns (EfsFiles.Types memory t) {
        t.bytes_ = BYTES_TYPE;
        t.span = SPAN_TYPE;
        t.content = CONTENT_TYPE;
        t.external_ = EXTERNAL_TYPE;
    }

    function _folders() private view returns (EfsFolders.Places memory f) {
        f.ledger = LEDGER;
        f.wordType = WORD_TYPE;
        f.topicType = TOPIC_TYPE;
    }
}

/// The fixture: the Realm, its readers, one writer contract and a reader contract that trusts only the writer.
abstract contract OnchainFoldersBase is TopicReadersBase {
    uint256 internal constant MAX = 16;

    LensReader internal lens;
    FilesPageReader internal pagesReader;
    FolderWriter internal writer;
    FolderReader internal reader; // trusts the writer only
    bytes32 internal writerId;

    function setUp() public virtual override {
        super.setUp();
        lens = new LensReader(address(r.ledger), address(views), address(reads));
        pagesReader = new FilesPageReader(
            address(r.ledger),
            address(views),
            address(reads),
            typeIds[T_NAME],
            typeIds[T_ROOT],
            typeIds[T_CHILD]
        );
        writer = new FolderWriter(r.ledger, address(lens), address(lookup), ft, _topicTypes());
        writerId = Keys.contractPrincipal(r.hot.realmOrigin(), address(writer));
        reader = _readerFor(_one32(writerId));
    }

    function _readerFor(bytes32[] memory l) internal returns (FolderReader) {
        return new FolderReader(_realm(), _topicTypes(), ft, l);
    }

    function _realm() internal view returns (EfsRead.Realm memory) {
        return EfsRead.Realm(
            address(r.ledger),
            ILedgerReads(address(reads)),
            pagesReader,
            lens,
            typeIds[T_ROOT],
            typeIds[T_CHILD]
        );
    }

    function _one32(bytes32 x) internal pure returns (bytes32[] memory l) {
        l = new bytes32[](1);
        l[0] = x;
    }

    function _w(string memory a) internal pure returns (bytes[] memory w) {
        w = new bytes[](1);
        w[0] = bytes(a);
    }

    function _w(string memory a, string memory b) internal pure returns (bytes[] memory w) {
        w = new bytes[](2);
        (w[0], w[1]) = (bytes(a), bytes(b));
    }

    function _w(string memory a, string memory b, string memory c)
        internal
        pure
        returns (bytes[] memory w)
    {
        w = new bytes[](3);
        (w[0], w[1], w[2]) = (bytes(a), bytes(b), bytes(c));
    }

    function _page(string memory word) internal view returns (bytes32) {
        return EfsTopics.wordPageId(typeIds[T_TOPIC_WORD], bytes(word));
    }

    function _under(bytes32 parent, string memory word) internal view returns (bytes32) {
        return EfsTopics.childId(typeIds[T_TOPIC], parent, _page(word));
    }

    /// Every account a write or a read touches is cold again, as at the start of a transaction.
    function _fresh() internal {
        _cool();
        vm.cool(address(lens));
        vm.cool(address(pagesReader));
        vm.cool(address(writer));
        vm.cool(address(reader));
    }

    /// The writer's own head at the mark (parent, child): state, revision, number.
    function _markHead(bytes32 parent, bytes32 child)
        internal
        view
        returns (uint8 state, uint64 revision, uint16 strength)
    {
        (state, revision, strength,,) =
            EfsFolders.markHead(writer.folders(), writerId, parent, child);
    }

    /// The places the reader lists at `parent` (each checked), with their pin bits.
    function _shown(bytes32 parent)
        internal
        view
        returns (bytes32[] memory places, bool[] memory pinned)
    {
        (EfsRead.SubFolder[] memory rows,, bool more) = reader.subFolders(parent, 64);
        assertFalse(more, "one page");
        places = new bytes32[](rows.length);
        pinned = new bool[](rows.length);
        for (uint256 i; i < rows.length; ++i) {
            places[i] = rows[i].place;
            pinned[i] = rows[i].pinned;
            assertEq(rows[i].author, writerId, "the writer shows it");
        }
    }

    function _shownOne(bytes32 parent, bytes32 child, bool pinned) internal view {
        (bytes32[] memory places, bool[] memory pins) = _shown(parent);
        assertEq(places.length, 1, "one sub-folder");
        assertEq(places[0], child);
        assertEq(pins[0], pinned, "pin bit");
    }

    function _shownNone(bytes32 parent) internal view {
        (bytes32[] memory places,) = _shown(parent);
        assertEq(places.length, 0, "no sub-folder");
    }
}

/// @notice The folder rules from a contract (James, 2026-12-10: "anything vital to the system must work onchain"):
///         a contract makes a deep shared path with New folder and the walk; another contract lists every level's
///         sub-folders under a fixed list of authors; a save walks and leaves the author's "not this" alone; a
///         re-run adds nothing; Unpin with and without data inside, the cascade and its bound; a path of names
///         resolved and read in one call; a byte range of a chunked file read across a chunk boundary; and each
///         refusal with its own revert. Gas of every write and read is logged from cold accounts
///         (`forge test --match-path test/consumer/OnchainFolders.t.sol -vv`).
contract OnchainFoldersTest is OnchainFoldersBase {
    // ---- New folder, the walk, the folder list ---------------------------------------------------------------------

    function test_a_contract_makes_a_deep_path_and_another_lists_every_level() public {
        bytes32 deep = _page("deep");
        bytes32 a = _under(deep, "a");
        bytes32 b = _under(a, "b");
        bytes32 c = _under(b, "c");

        _fresh();
        uint256 g = gasleft();
        (bytes32 place, uint256 sent, uint256 hidden) =
            writer.newFolder(Place.ROOT, _words4("deep", "a", "b", "c"), MAX);
        console2.log(
            "write: New folder /deep/a/b/c (7 registrations, 3 walk marks, 1 pin)", g - gasleft()
        );
        assertEq(place, c);
        assertEq(sent, 11, "4 word pages, 3 path records, 4 marks");
        assertEq(hidden, 0);

        _fresh();
        g = gasleft();
        _shownOne(Place.ROOT, deep, false);
        console2.log("read: the sub-folders of / (1 checked row)", g - gasleft());
        _fresh();
        g = gasleft();
        _shownOne(deep, a, false);
        console2.log("read: the sub-folders of /deep (1 checked row)", g - gasleft());
        _shownOne(a, b, false);
        _shownOne(b, c, true);
        _shownNone(c);

        // a re-run of the walk, and of New folder, adds nothing
        _fresh();
        g = gasleft();
        assertEq(writer.walk(c, MAX), 0, "every level shows");
        console2.log(
            "write: the walk at a marked depth-4 place (reads only, nothing sent)", g - gasleft()
        );
        (, sent,) = writer.newFolder(Place.ROOT, _words4("deep", "a", "b", "c"), MAX);
        assertEq(sent, 0, "registered and pinned already");

        // New folder below an existing place registers only the new level, and the walk above adds nothing
        _fresh();
        g = gasleft();
        (place, sent,) = writer.newFolder(c, _w("d"), MAX);
        console2.log("write: New folder /deep/a/b/c/d (2 registrations, 1 pin)", g - gasleft());
        assertEq(place, _under(c, "d"));
        assertEq(sent, 3);
        _shownOne(c, place, true);

        // the shared place's parent and ancestry, read on chain
        assertEq(reader.parentOf(deep), Place.ROOT);
        assertEq(reader.parentOf(c), b);
        _fresh();
        g = gasleft();
        bool under = reader.isUnder(place, deep, MAX);
        console2.log("read: isUnder, 4 levels up", g - gasleft());
        assertTrue(under);
        assertTrue(reader.isUnder(place, Place.ROOT, MAX));
        assertFalse(reader.isUnder(deep, c, MAX));
        assertFalse(reader.isUnder(c, c, MAX), "strictly below");
        vm.expectRevert(abi.encodeWithSelector(E_FOLDERS_TOO_DEEP.selector, place, uint256(2)));
        reader.isUnder(place, deep, 2);
        vm.expectRevert(E_FOLDERS_ROOT.selector);
        reader.parentOf(Place.ROOT);
        bytes32 nowhere = keccak256("no such place");
        vm.expectRevert(abi.encodeWithSelector(E_FOLDERS_NOT_A_PLACE.selector, nowhere));
        reader.parentOf(nowhere);
        vm.expectRevert(E_FOLDERS_NO_WORDS.selector);
        writer.newFolder(c, new bytes[](0), MAX);
        // New folder deeper than the caller allows
        vm.expectRevert(abi.encodeWithSelector(E_FOLDERS_TOO_DEEP.selector, c, uint256(4)));
        writer.newFolder(c, _w("e"), 4);
    }

    function _words4(string memory a, string memory b, string memory c, string memory d)
        internal
        pure
        returns (bytes[] memory w)
    {
        w = new bytes[](4);
        (w[0], w[1], w[2], w[3]) = (bytes(a), bytes(b), bytes(c), bytes(d));
    }

    function test_a_save_walks_and_leaves_the_authors_not_this_alone() public {
        (Action[] memory reg, bytes[] memory regBodies, bytes32 y) =
            EfsTopics.registerPath(_topicTypes(), _w("docs", "x", "y"));
        _execAs(address(this), reg, regBodies);
        bytes32 docs = _page("docs");
        bytes32 x = _under(docs, "x");

        // the writer says "not this" about /docs/x
        writer.hide(x);
        (uint8 state,,) = _markHead(docs, x);
        assertEq(state, 2);

        _fresh();
        uint256 g = gasleft();
        (uint256 marks, uint256 hidden) = writer.save(y, "f.txt", "hello", MAX);
        console2.log(
            "write: save a file at depth 3 with the walk (2 first marks, 1 level hidden)",
            g - gasleft()
        );
        assertEq(marks, 2, "/docs in / and /docs/x/y in /docs/x");
        assertEq(hidden, 1, "/docs/x is left alone and reported");
        (state,,) = _markHead(docs, x);
        assertEq(state, 2, "still not this");
        _shownOne(Place.ROOT, docs, false);
        _shownNone(docs);
        _shownOne(x, y, false);

        // the walk reports the hidden level by name and adds nothing on a re-run
        (Action[] memory m, EfsFolders.Hidden[] memory h) = writer.planWalk(y, MAX);
        assertEq(m.length, 0);
        assertEq(h.length, 1);
        assertEq(h[0].parent, docs);
        assertEq(h[0].child, x);

        // unhide: the walk then marks the level
        writer.unhide(x);
        (m,) = writer.planWalk(y, MAX);
        assertEq(m.length, 1);
        assertEq(m[0].subject, docs);
        assertEq(m[0].target, x);
        assertEq(writer.walk(y, MAX), 1);
        _shownOne(docs, x, false);
        vm.expectRevert(
            abi.encodeWithSelector(
                E_FOLDERS_NOT_STATED.selector, Keys.position(Purpose.CHILD_MARK, docs, x), uint8(1)
            )
        );
        writer.unhide(x);
    }

    // ---- Unpin and the cascade ---------------------------------------------------------------------------------------

    function test_unpin_with_data_inside_keeps_the_folder_and_the_cascade_takes_it_back() public {
        (bytes32 v,,) = writer.newFolder(Place.ROOT, _w("u", "v"), MAX);
        bytes32 u = _page("u");
        writer.save(v, "f", "data", MAX);
        _shownOne(u, v, true);

        _fresh();
        uint256 g = gasleft();
        (bool released, uint256 sent) = writer.unpin(v, MAX);
        console2.log("write: unpin a folder with data inside (a change of number)", g - gasleft());
        assertFalse(released);
        assertEq(sent, 1);
        _shownOne(u, v, false);
        (uint8 state,, uint16 strength) = _markHead(u, v);
        assertEq(state, 1);
        assertEq(strength, 0);

        // the last file goes: the cascade releases /u/v, then /u, which holds nothing else
        _fresh();
        g = gasleft();
        uint256 up = writer.remove(v, "f", MAX);
        console2.log(
            "write: remove the last file with the cascade (2 levels released)", g - gasleft()
        );
        assertEq(up, 2);
        _shownNone(Place.ROOT);
        _shownNone(u);
        (state,,) = _markHead(u, v);
        assertEq(state, 3, "released");
    }

    function test_unpin_without_data_releases_and_cascades_up_to_a_pin() public {
        (bytes32 q,,) = writer.newFolder(Place.ROOT, _w("p", "q"), MAX);
        bytes32 p = _page("p");
        _fresh();
        uint256 g = gasleft();
        (bool released, uint256 sent) = writer.unpin(q, MAX);
        console2.log("write: unpin an empty folder (release and cascade, 2 levels)", g - gasleft());
        assertTrue(released);
        assertEq(sent, 2, "/p/q, then /p, which the walk had marked");
        _shownNone(Place.ROOT);
        vm.expectRevert(
            abi.encodeWithSelector(
                E_FOLDERS_NOT_STATED.selector, Keys.position(Purpose.CHILD_MARK, p, q), uint8(3)
            )
        );
        writer.unpin(q, MAX);

        // a pinned parent stops the cascade
        (bytes32 s,,) = writer.newFolder(Place.ROOT, _w("s"), MAX);
        (bytes32 t, uint256 made,) = writer.newFolder(s, _w("t"), MAX);
        assertEq(made, 3, "word page, path record, pin: /s is marked already");
        (released, sent) = writer.unpin(t, MAX);
        assertTrue(released);
        assertEq(sent, 1, "the cascade stops at the pinned /s");
        _shownOne(Place.ROOT, s, true);
        _shownNone(s);

        assertEq(writer.next(), bytes32(0), "the cascade ended by its own rule");
    }

    // ---- a path of names in one call ---------------------------------------------------------------------------------

    function test_a_path_of_names_resolved_and_read_in_one_call() public {
        bytes32 home = bytes32(uint256(uint160(alice)));
        (Action[] memory a, bytes[] memory b, bytes32 dirA) =
            EfsFiles.createFolder(ft, _pid(alice), home, "salt-a", "a", true);
        _execAs(alice, a, b);
        bytes32 dirB;
        (a, b, dirB) = EfsFiles.createFolder(ft, _pid(alice), dirA, "salt-b", "b", true);
        _execAs(alice, a, b);
        bytes32 file;
        (a, b, file,) =
            EfsFiles.createFile(ft, _pid(alice), dirB, "salt-c", "c.txt", "path bytes", true);
        _execAs(alice, a, b);
        FolderReader byAlice = _readerFor(_one32(_pid(alice)));

        _fresh();
        vm.cool(address(byAlice));
        uint256 g = gasleft();
        (bytes32 target, bool isFile) = byAlice.resolve(home, _w("a", "b", "c.txt"), 8);
        console2.log("read: resolve a/b/c.txt (3 names, 1 author)", g - gasleft());
        assertEq(target, file);
        assertTrue(isFile);
        _fresh();
        vm.cool(address(byAlice));
        g = gasleft();
        bytes memory doc = byAlice.readPath(home, _w("a", "b", "c.txt"), 8, 100);
        console2.log("read: resolve a/b/c.txt and read its 10 bytes", g - gasleft());
        assertEq(string(doc), "path bytes");
        (target, isFile) = byAlice.resolve(home, _w("a", "b"), 8);
        assertEq(target, dirB);
        assertFalse(isFile);

        vm.expectRevert(abi.encodeWithSelector(E_EFS_TOO_DEEP.selector, uint256(3), uint256(2)));
        byAlice.resolve(home, _w("a", "b", "c.txt"), 2);
        bytes[] memory four = new bytes[](4);
        (four[0], four[1], four[2], four[3]) = ("a", "b", "c.txt", "d");
        vm.expectRevert(
            abi.encodeWithSelector(
                E_EFS_NOT_A_FOLDER.selector,
                Keys.position(Purpose.FOLDER, dirB, keccak256("c.txt")),
                file
            )
        );
        byAlice.resolve(home, four, 8);
        vm.expectRevert(
            abi.encodeWithSelector(
                E_EFS_NO_ENTRY.selector, Keys.position(Purpose.FOLDER, dirA, keccak256("zz"))
            )
        );
        byAlice.resolve(home, _w("a", "zz", "c.txt"), 8);
        vm.expectRevert(abi.encodeWithSelector(E_EFS_TOO_DEEP.selector, uint256(0), uint256(8)));
        byAlice.resolve(home, new bytes[](0), 8);
    }

    // ---- big files, bounded ------------------------------------------------------------------------------------------

    function _payload(uint256 n) internal pure returns (bytes memory p) {
        p = new bytes(n);
        for (uint256 i; i < n; ++i) {
            p[i] = bytes1(uint8(uint256(keccak256(abi.encode(i))) % 251));
        }
    }

    function _cut(bytes memory p, uint256 from, uint256 n)
        internal
        pure
        returns (bytes memory out)
    {
        out = new bytes(n);
        for (uint256 i; i < n; ++i) {
            out[i] = p[from + i];
        }
    }

    /// Alice's file `name` at her home whose first revision names `descriptor`; returns the revision.
    function _refFile(bytes memory name, bytes32 descriptor) internal returns (bytes32 revision) {
        bytes32 home = bytes32(uint256(uint160(alice)));
        (Action[] memory a, bytes[] memory b,, bytes32 rec) =
            EfsFiles.createFileRef(ft, _pid(alice), home, keccak256(name), name, descriptor, true);
        _execAs(alice, a, b);
        return rec;
    }

    function test_a_byte_range_of_a_chunked_file_across_a_chunk_boundary() public {
        bytes memory payload = _payload(300);
        // 64-byte chunks: 5 chunks, a span tree of 4 nodes, depth 3
        (Action[] memory a, bytes[] memory b, bytes32 d) =
            EfsFiles.storeContent(ft, payload, 64, "");
        _execAs(alice, a, b);
        bytes32 rev = _refFile("big.bin", d);

        _fresh();
        uint256 g = gasleft();
        bytes memory got = reader.readRange(rev, 60, 10, 64);
        console2.log(
            "read: 10 bytes across a chunk boundary of a 5-chunk file (2 chunks)", g - gasleft()
        );
        assertEq(got, _cut(payload, 60, 10), "the same slice as the original");
        _fresh();
        g = gasleft();
        got = reader.readRange(rev, 0, 300, 64);
        console2.log("read: all 300 bytes of a 5-chunk file", g - gasleft());
        assertEq(got, payload);
        assertEq(reader.readRange(rev, 130, 1, 64), _cut(payload, 130, 1), "inside one chunk");
        assertEq(reader.readRange(rev, 100, 150, 64), _cut(payload, 100, 150), "three chunks");
        assertEq(reader.readRange(rev, 296, 4, 64), _cut(payload, 296, 4), "the short last chunk");
        assertEq(reader.readRange(rev, 300, 0, 64).length, 0, "an empty range at the end");

        EfsRead.Content memory c = reader.content(rev);
        assertEq(c.kind, 1, "chunks");
        assertEq(c.descriptor, d);
        assertEq(c.length, 300);
        assertEq(c.sha256, sha256(payload));

        // refusals
        vm.expectRevert(
            abi.encodeWithSelector(
                E_EFS_RANGE.selector, rev, uint256(290), uint256(11), uint256(300)
            )
        );
        reader.readRange(rev, 290, 11, 64);
        vm.expectRevert(abi.encodeWithSelector(E_EFS_TOO_MANY_NODES.selector, rev, uint256(2)));
        reader.readRange(rev, 299, 1, 2);
        vm.expectRevert(abi.encodeWithSelector(E_EFS_NOT_EXTERNAL.selector, rev));
        reader.location(rev, 100);

        // an inline file: the same read
        bytes32 home = bytes32(uint256(uint160(alice)));
        (a, b,,) = EfsFiles.createFile(ft, _pid(alice), home, "salt-i", "small", "inline!", true);
        _execAs(alice, a, b);
        bytes32 small = EfsFiles.recordId(
            ft.root, EfsFiles.rootBody(EfsFiles.subjectId(_pid(alice), "salt-i"), "inline!")
        );
        assertEq(string(reader.readRange(small, 2, 4, 1)), "line");
        assertEq(reader.content(small).kind, 0);
        assertEq(reader.content(small).length, 7);
    }

    function test_bytes_kept_off_chain_or_encrypted_are_refused_by_name() public {
        bytes memory sentinel = EfsFiles.bytesBody("");
        bytes32 empty = Keys.record(ft.bytes_, sentinel);
        // a location outside the chain
        bytes memory locator = "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
        Action[] memory a = new Action[](2);
        bytes[] memory b = new bytes[](2);
        b[0] = sentinel;
        a[0] = EfsFiles.publish(ft.bytes_, sentinel);
        b[1] = EfsFiles.externalBody(empty, 1234, sha256("remote bytes"), locator, "");
        a[1] = EfsFiles.publish(ft.external_, b[1]);
        _execAs(alice, a, b);
        bytes32 ext = Keys.record(ft.external_, b[1]);
        bytes32 rev = _refFile("ext.bin", ext);
        vm.expectRevert(abi.encodeWithSelector(E_EFS_OFF_CHAIN.selector, rev, ext));
        reader.readRange(rev, 0, 1, 64);
        _fresh();
        uint256 g = gasleft();
        EfsRead.Content memory c = reader.content(rev);
        console2.log("read: where a file's bytes are (a location outside the chain)", g - gasleft());
        assertEq(c.kind, 3);
        assertEq(c.length, 1234);
        assertEq(c.sha256, sha256("remote bytes"));
        _fresh();
        g = gasleft();
        bytes memory got = reader.location(rev, 2048);
        console2.log("read: the location of a file kept outside the chain", g - gasleft());
        assertEq(got, locator);
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_TOO_LONG.selector, rev, locator.length, uint256(10))
        );
        reader.location(rev, 10);

        // the remote carrier of files-content/1: nowhere on chain
        a = new Action[](1);
        b = new bytes[](1);
        b[0] = EfsFiles.contentBody(empty, 1, 10, sha256("0123456789"), "");
        a[0] = EfsFiles.publish(ft.content, b[0]);
        _execAs(alice, a, b);
        bytes32 remote = Keys.record(ft.content, b[0]);
        rev = _refFile("remote.bin", remote);
        vm.expectRevert(abi.encodeWithSelector(E_EFS_OFF_CHAIN.selector, rev, remote));
        reader.readRange(rev, 0, 1, 64);
        assertEq(reader.content(rev).kind, 2);

        // encrypted bytes
        bytes memory ciphertext = _payload(48);
        bytes memory chunk = EfsFiles.bytesBody(ciphertext);
        EfsFiles.Content memory cc = EfsFiles.Content({
            bytesRef: Keys.record(ft.bytes_, chunk),
            version: 1,
            carrier: 0,
            hashAlg: 1,
            length: 48,
            sha256Digest: sha256(ciphertext),
            media: "",
            cipher: 1,
            nonce12: bytes32(bytes12(0x0102030405060708090a0b0c)),
            plaintextLength: 32,
            plaintextSha256OrZero: 0
        });
        a = new Action[](2);
        b = new bytes[](2);
        (b[0], b[1]) = (chunk, EfsFiles.contentBody(cc));
        a[0] = EfsFiles.publish(ft.bytes_, chunk);
        a[1] = EfsFiles.publish(ft.content, b[1]);
        _execAs(alice, a, b);
        rev = _refFile("secret.bin", Keys.record(ft.content, b[1]));
        vm.expectRevert(abi.encodeWithSelector(E_EFS_ENCRYPTED.selector, rev, uint256(1)));
        reader.readRange(rev, 0, 1, 64);
    }
}

/// @notice The same reads on a Realm whose history no mark law judged (FilesFixture `withoutValidator`, as a Realm of
///         a release before the laws): junk marks by a listed author are NOT in the folder list (`children`) and ARE
///         in the raw one (`rawMarks`); the walk binds again a yes of the author's own whose target is not the child.
contract OnchainFoldersHistoryTest is OnchainFoldersBase {
    function setUp() public override {
        withoutValidator = true;
        super.setUp();
    }

    function test_junk_marks_are_not_in_the_folder_list_and_are_in_the_raw_one() public {
        (Action[] memory reg, bytes[] memory regBodies,) =
            EfsTopics.registerPath(_topicTypes(), _w("market", "real"));
        _execAs(address(this), reg, regBodies);
        (reg, regBodies,) = EfsTopics.registerPath(_topicTypes(), _w("zz", "other"));
        _execAs(address(this), reg, regBodies);
        bytes32 market = _page("market");
        bytes32 real = _under(market, "real");
        bytes32 other = _under(_page("zz"), "other");
        bytes32 thing = _things(1)[0];

        Action[] memory junk = new Action[](5);
        junk[0] = EfsTopics.mark(market, real, 0, 0); // a real mark
        junk[1] = EfsTopics.mark(market, other, 0, 0); // a registered place that is no child of /market
        junk[2] = EfsFiles.bind(Purpose.CHILD_MARK, market, _page("zz"), real, 0); // target is not the role
        junk[3] = EfsTopics.mark(market, thing, 0, 0); // the target is a created subject, not a record
        junk[4] = EfsTopics.mark(Place.ROOT, real, 0, 0); // a path record shown at the root
        writer.say(junk);

        _fresh();
        uint256 g = gasleft();
        (EfsRead.SubFolder[] memory rows, uint256 skipped,) = reader.subFolders(market, 64);
        console2.log(
            "read: the sub-folders of a place (1 row kept, 3 junk rows skipped)", g - gasleft()
        );
        assertEq(rows.length, 1);
        assertEq(rows[0].place, real);
        assertEq(skipped, 3);
        _fresh();
        g = gasleft();
        bytes32[] memory raw = reader.rawMarks(market, 64);
        console2.log("read: the raw marks of a place (4 rows, unchecked)", g - gasleft());
        assertEq(raw.length, 4, "every yes, junk included");
        (rows, skipped,) = reader.subFolders(Place.ROOT, 64);
        assertEq(rows.length, 0, "a path record is no top-level place");
        assertEq(skipped, 1);
        assertEq(reader.rawMarks(Place.ROOT, 64).length, 1);

        // the writer's own yes at (/, /zz) whose target is not the child: the walk binds it again, keeping its number
        Action[] memory one = new Action[](1);
        one[0] = EfsFiles.bindWithStrength(
            Purpose.CHILD_MARK, Place.ROOT, _page("zz"), _page("market"), 0, 1
        );
        writer.say(one);
        (Action[] memory m,) = writer.planWalk(other, MAX);
        assertEq(m.length, 2, "/zz again, and /zz/other");
        assertEq(m[0].subject, Place.ROOT);
        assertEq(m[0].role, _page("zz"));
        assertEq(m[0].target, _page("zz"));
        (, uint64 revision,) = _markHead(Place.ROOT, _page("zz"));
        assertEq(m[0].expectedRevision, revision, "at that head's revision");
        assertEq(uint256(m[0].saltOrStrength), 1, "its number kept");
        writer.walk(other, MAX);
        (rows,,) = reader.subFolders(Place.ROOT, 64);
        assertEq(rows.length, 1);
        assertEq(rows[0].place, _page("zz"));
        assertTrue(rows[0].pinned);
        assertEq(writer.walk(other, MAX), 0, "a re-run adds nothing");
    }
}
