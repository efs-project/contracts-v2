// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Web3GatewayHarness} from "../harness/doubles/Web3GatewayHarness.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {Action} from "../../src/interfaces/Actions.sol";

/// @notice The lens segment (an at sign and principals, first) and shared paths (`/<word>/…`, a registered topic's named
///         entries; docs/LARGE-FILES.md "`web3://`"). Alice (`A`) is the lens author; bob a second one; a stranger
///         registers sub-paths and binds names nobody's lens holds. The places:
///
///           /humanode                    alice: test.txt, projects (a file), docs/ (a folder: a.txt), site/
///                                        (index.html, style.css), big.bin (chunked), gone.txt (hidden), masked
///                                        (hidden); bob: test.txt; stranger: blog (a file)
///           /humanode/projects           registered by p; alice: x.txt
///           /humanode/docs               registered by the stranger; alice: sub.txt
///           /humanode/blog               registered by p; alice: y.txt
///           /humanode/masked             registered by p
///           /listed                      alice: a.txt and d/ (the listing's exact JSON)
contract EfsWeb3GatewaySharedTest is Web3GatewayHarness {
    bytes internal constant NEEDS_LENS =
        unicode"shared path needs a lens: /@<principal>/… or ?lens=";

    address internal bob = makeAddr("gw-shared/bob");
    address internal stranger = makeAddr("gw-shared/stranger");
    string internal B; // bob as 64 hex digits
    string internal L; // `/@<alice>`
    bytes32 internal humanode;
    bytes32 internal projects;
    bytes32 internal docsPath;
    bytes32 internal blog;
    bytes32 internal masked;
    bytes32 internal aliceDocs; // alice's folder `docs` at /humanode
    bytes32 internal listed;
    bytes32 internal listedDir;

    function setUp() public {
        _setUpGateway();
        B = _hex64(Keys.principal(bob));
        L = string.concat("/@", A);
        humanode = _path(address(this), "humanode", "", "");
        projects = _path(address(this), "humanode", "projects", "");
        docsPath = _path(stranger, "humanode", "docs", "");
        blog = _path(address(this), "humanode", "blog", "");
        masked = _path(address(this), "humanode", "masked", "");
        listed = _path(address(this), "listed", "", "");

        _file(alice, humanode, "test.txt", "alice's test", true);
        _file(bob, humanode, "test.txt", "bob's test", true);
        _file(alice, humanode, "projects", "alice's projects file", true);
        _file(alice, projects, "x.txt", "under the sub-path", true);
        aliceDocs = _folderAs(alice, humanode, "docs");
        _file(alice, aliceDocs, "a.txt", "in alice's docs", true);
        _file(alice, docsPath, "sub.txt", "in the docs sub-path", true);
        bytes32 site = _folderAs(alice, humanode, "site");
        _file(alice, site, "index.html", "<link href=style.css>", true);
        _file(alice, site, "style.css", "body{}", true);
        _store(alice, humanode, "big.bin", bigPayload, CHUNK);
        _file(stranger, humanode, "blog", "a stranger's file", true);
        _file(alice, blog, "y.txt", "under blog", true);
        (Action[] memory a, bytes[] memory b) = EfsFiles.hide(humanode, "gone.txt", 0);
        _execAs(alice, a, b);
        // the name `masked` exists nowhere yet: its files-name/3 record first, then alice's "not this"
        a = new Action[](1);
        b = new bytes[](1);
        b[0] = EfsFiles.nameBody("masked");
        a[0] = EfsFiles.publish(t.name, b[0]);
        _execAs(alice, a, b);
        (a, b) = EfsFiles.hide(humanode, "masked", 0);
        _execAs(alice, a, b);
        _file(alice, listed, "a.txt", "listed a", true);
        listedDir = _folderAs(alice, listed, "d");
    }

    // ---- writers ------------------------------------------------------------------------------------------------

    /// Registers `/w0[/w1[/w2]]` as `who` (empty words end the path); returns its id.
    function _path(address who, bytes memory w0, bytes memory w1, bytes memory w2)
        internal
        returns (bytes32 id)
    {
        uint256 n = w1.length == 0 ? 1 : w2.length == 0 ? 2 : 3;
        bytes[] memory w = new bytes[](n);
        w[0] = w0;
        if (n > 1) w[1] = w1;
        if (n > 2) w[2] = w2;
        (Action[] memory a, bytes[] memory b, bytes32 got) =
            EfsTopics.registerPath(_topicTypes(), w);
        _execAs(who, a, b);
        return got;
    }

    function _folderAs(address who, bytes32 parent, string memory name)
        internal
        returns (bytes32 dir)
    {
        (Action[] memory a, bytes[] memory b, bytes32 d) = EfsFiles.createFolder(
            t, Keys.principal(who), parent, keccak256(bytes(name)), bytes(name), true
        );
        _execAs(who, a, b);
        return d;
    }

    // ---- the lens segment and the lens parameter ----------------------------------------------------------------

    function test_a_file_at_a_shared_path_by_lens_segment_or_parameter() public view {
        assertEq(_status(string.concat(L, "/humanode/test.txt"), 200).body, "alice's test");
        assertEq(_status(string.concat("/humanode/test.txt?lens=", A), 200).body, "alice's test");
        // both: never a silent pick
        assertEq(
            _status(string.concat(L, "/humanode/test.txt?lens=", B), 400).body, "lens given twice"
        );
        // neither: a shared path has no owner to default to
        assertEq(_status("/humanode/test.txt", 400).body, NEEDS_LENS);
        assertEq(_status("/humanode", 400).body, NEEDS_LENS);
        assertEq(_status("/nowhere/x", 400).body, NEEDS_LENS, "refused before any read");
    }

    function test_a_two_author_lens_segment_first_bound_wins() public view {
        assertEq(
            _status(string.concat("/@", B, ",", A, "/humanode/test.txt"), 200).body, "bob's test"
        );
        assertEq(
            _status(string.concat("/@", A, ",", B, "/humanode/test.txt"), 200).body, "alice's test"
        );
        // address forms, as in `lens`
        assertEq(
            _status(string.concat("/@", vm.toString(bob), "/humanode/test.txt"), 200).body,
            "bob's test"
        );
    }

    function test_lens_segment_refusals_are_the_lens_parameters() public view {
        assertEq(_status("/@/humanode/test.txt", 400).body, "malformed principal");
        assertEq(
            _status(string.concat("/@", A, ",,", A, "/humanode/test.txt"), 400).body,
            "malformed principal"
        );
        assertEq(
            _status(string.concat("/@", A, ",/humanode/test.txt"), 400).body, "malformed principal"
        );
        assertEq(_status("/@xyz/humanode", 400).body, "malformed principal");
        string memory lens = A;
        for (uint256 i; i < 63; ++i) {
            lens = string.concat(lens, ",", A);
        }
        _status(string.concat("/@", lens, "/humanode/test.txt"), 200); // 64
        assertEq(
            _status(string.concat("/@", lens, ",", A, "/humanode/test.txt"), 400).body,
            "too many principals"
        );
        // a contract account in address form, as in `lens=`
        assertEq(
            _status(string.concat("/@", vm.toString(address(this)), "/humanode/test.txt"), 400)
            .body,
            "contract account: use its id"
        );
        // a lens segment and nothing after it
        assertEq(_status(string.concat(L, "/"), 400).body, "empty segment");
        assertEq(_status(L, 400).body, "empty segment");
    }

    /// Only the first segment is a lens: a later segment starting with an at sign is an ordinary name or word.
    function test_a_later_at_segment_is_a_name() public view {
        assertEq(_status(string.concat(L, "/humanode/@x"), 404).body, "not found");
        assertEq(
            _status(string.concat(L, "/@x"), 404).body, "not found", "a word nobody registered"
        );
        assertEq(
            _status(string.concat(R, "/@", A, "?lens=", A), 404).body,
            "not found",
            "a name in a folder"
        );
    }

    // ---- listings ------------------------------------------------------------------------------------------------

    function test_a_shared_place_is_listed_with_or_without_a_trailing_slash() public view {
        Res memory slash = _status(string.concat(L, "/listed/"), 200);
        Res memory bare_ = _status(string.concat(L, "/listed"), 200);
        assertEq(slash.body, bare_.body);
        assertEq(
            string(slash.body),
            '{"entries":[{"name":"a.txt","kind":"file"},{"name":"d","kind":"directory"}],"complete":true}'
        );
        assertEq(_keys(slash), "x-efs-record, Content-Type, x-efs-listing");
        _headerEq(slash, "x-efs-record", vm.toString(listed));
        _headerEq(slash, "x-efs-listing", "complete");
        // the lens's named entries only: another author's lens sees none here
        assertEq(
            string(_status(string.concat("/@", B, "/listed"), 200).body),
            '{"entries":[],"complete":true}'
        );
        // the place by the parameter lists the same
        assertEq(_status(string.concat("/listed/?lens=", A), 200).body, slash.body);
        // without a page reader: the directory answer
        Res memory b = _getFrom(bare, string.concat(L, "/listed/"));
        assertEq(b.status, 200);
        assertEq(b.body, "directory");
        _headerEq(b, "x-efs-record", vm.toString(listed));
    }

    function test_humanode_lists_the_lens_entries() public view {
        Res memory res = _status(string.concat(L, "/humanode/"), 200);
        _headerEq(res, "x-efs-record", vm.toString(humanode));
        assertEq(_status(string.concat(L, "/humanode"), 200).body, res.body);
        assertTrue(_contains(res.body, '{"name":"test.txt","kind":"file"}'));
        assertTrue(_contains(res.body, '{"name":"docs","kind":"directory"}'));
        assertFalse(_contains(res.body, '"blog"'), "a stranger's entry is not the lens's");
        assertFalse(_contains(res.body, '"gone.txt"'), "a hidden name is not a row");
    }

    // ---- precedence ------------------------------------------------------------------------------------------------

    /// alice's FILE `projects` at /humanode and the registered sub-path /humanode/projects: the file where the link
    /// asks for a file, the sub-path where it asks for a folder.
    function test_a_lens_file_and_a_sub_path_of_the_same_name() public view {
        assertEq(_status(string.concat(L, "/humanode/projects"), 200).body, "alice's projects file");
        Res memory res = _status(string.concat(L, "/humanode/projects/"), 200);
        _headerEq(res, "x-efs-record", vm.toString(projects));
        assertEq(string(res.body), '{"entries":[{"name":"x.txt","kind":"file"}],"complete":true}');
        assertEq(
            _status(string.concat(L, "/humanode/projects/x.txt"), 200).body, "under the sub-path"
        );
    }

    /// alice's DIRECTORY `docs` beats the stranger-registered sub-path `docs`, in the middle and at the end.
    function test_a_lens_directory_beats_a_sub_path() public view {
        assertEq(_status(string.concat(L, "/humanode/docs/a.txt"), 200).body, "in alice's docs");
        assertEq(
            _status(string.concat(L, "/humanode/docs/sub.txt"), 404).body,
            "not found",
            "the sub-path is not consulted below a lens directory"
        );
        Res memory end = _status(string.concat(L, "/humanode/docs"), 200);
        _headerEq(end, "x-efs-record", vm.toString(aliceDocs));
        assertEq(string(end.body), '{"entries":[{"name":"a.txt","kind":"file"}],"complete":true}');
        _headerEq(
            _status(string.concat(L, "/humanode/docs/"), 200),
            "x-efs-record",
            vm.toString(aliceDocs)
        );
        // a lens without alice reaches the sub-path
        assertEq(
            _status(string.concat("/@", B, "/humanode/docs/sub.txt"), 404).body,
            "not found",
            "bob holds nothing there"
        );
        assertEq(
            _status(string.concat("/@", B, ",", A, "/humanode/docs/a.txt"), 200).body,
            "in alice's docs"
        );
    }

    /// The stranger's file `blog` (not in the lens) never shadows the sub-path /humanode/blog.
    function test_an_entry_outside_the_lens_never_shadows_a_sub_path() public view {
        Res memory res = _status(string.concat(L, "/humanode/blog"), 200);
        _headerEq(res, "x-efs-record", vm.toString(blog));
        assertEq(_status(string.concat(L, "/humanode/blog/y.txt"), 200).body, "under blog");
        // the stranger's own lens serves the stranger's file
        string memory s = string.concat("/@", _hex64(Keys.principal(stranger)));
        assertEq(_status(string.concat(s, "/humanode/blog"), 200).body, "a stranger's file");
        assertEq(
            _status(string.concat(s, "/humanode/blog/y.txt"), 404).body,
            "not found",
            "the sub-path under the stranger's lens: alice's y.txt is not in it"
        );
        // a file asked for as a folder, with no sub-path of that name
        assertEq(
            _status(string.concat(L, "/humanode/test.txt/"), 404).body,
            "not found: file used as a folder"
        );
        assertEq(
            _status(string.concat(L, "/humanode/test.txt/more"), 404).body,
            "not found: file used as a folder"
        );
    }

    // ---- not found -------------------------------------------------------------------------------------------------

    function test_masked_entries_and_unregistered_words() public view {
        assertEq(_status(string.concat(L, "/humanode/gone.txt"), 404).body, "not found: removed");
        assertEq(_status(string.concat(L, "/humanode/gone.txt/"), 404).body, "not found: removed");
        assertEq(_status(string.concat(L, "/humanode/gone.txt/x"), 404).body, "not found: removed");
        // a MASKED entry with a sub-path of the same name: the sub-path
        _headerEq(
            _status(string.concat(L, "/humanode/masked"), 200), "x-efs-record", vm.toString(masked)
        );
        _headerEq(
            _status(string.concat(L, "/humanode/masked/"), 200), "x-efs-record", vm.toString(masked)
        );
        // an unregistered first word, an unregistered deeper word
        assertEq(_status(string.concat(L, "/nowhere"), 404).body, "not found");
        assertEq(_status(string.concat(L, "/nowhere/x.txt"), 404).body, "not found");
        assertEq(_status(string.concat(L, "/humanode/nothing"), 404).body, "not found");
        assertEq(_status(string.concat(L, "/humanode/nothing/x.txt"), 404).body, "not found");
        // a folder's own word is not a place: `docs` is a name in the root folder, not a registered word
        assertEq(_status(string.concat(L, "/docs/guide.html"), 404).body, "not found");
    }

    /// A path of 40 words (past the old cap of 32 names) with an entry at the end.
    function test_a_path_of_40_words() public {
        bytes[] memory w = new bytes[](40);
        string memory url = L;
        for (uint256 i; i < 40; ++i) {
            w[i] = bytes(string.concat("w", vm.toString(i)));
            url = string.concat(url, "/", string(w[i]));
        }
        (Action[] memory a, bytes[] memory b, bytes32 deep) =
            EfsTopics.registerPath(_topicTypes(), w);
        _publishAll(address(this), a, b);
        _file(alice, deep, "end.txt", "forty words down", true);
        (uint256 gas, Res memory res) = _gasOf(string.concat(url, "/end.txt"));
        assertEq(res.status, 200);
        assertEq(res.body, "forty words down");
        emit log_named_uint("gas: a 40-word shared path, one lens author, inline file", gas);
        _headerEq(_status(string.concat(url, "/"), 200), "x-efs-record", vm.toString(deep));
    }

    // ---- links ----------------------------------------------------------------------------------------------------

    function test_next_chunk_keeps_the_lens_segment() public view {
        Res memory first = _status(string.concat(L, "/humanode/big.bin"), 200);
        _headerEq(
            first,
            "web3-next-chunk",
            string.concat(L, "/humanode/big.bin?offset=", vm.toString(CHUNK))
        );
        (bytes memory all, uint256 n) = _fetchAll(string.concat(L, "/humanode/big.bin"));
        assertEq(keccak256(all), keccak256(bigPayload));
        assertEq(n, 5);
        // from the parameter: the parameter is carried, as before
        first = _status(string.concat("/humanode/big.bin?lens=", A), 200);
        _headerEq(
            first,
            "web3-next-chunk",
            string.concat("/humanode/big.bin?offset=", vm.toString(CHUNK), "&lens=", A)
        );
        (all,) = _fetchAll(string.concat("/humanode/big.bin?lens=", A));
        assertEq(keccak256(all), keccak256(bigPayload));
        // a two-author lens segment is carried as given
        string memory two = string.concat("/@", B, ",", A);
        _headerEq(
            _status(string.concat(two, "/humanode/big.bin"), 200),
            "web3-next-chunk",
            string.concat(two, "/humanode/big.bin?offset=", vm.toString(CHUNK))
        );
    }

    /// A page and its relative links keep the path (and so the lens) and drop the query.
    function test_relative_links_resolve_in_the_same_lens() public view {
        assertEq(
            _status(string.concat(L, "/humanode/site/index.html"), 200).body,
            "<link href=style.css>"
        );
        Res memory css = _status(string.concat(L, "/humanode/site/style.css"), 200);
        assertEq(css.body, "body{}");
        _headerEq(css, "Content-Type", "text/css; charset=utf-8");
    }

    function test_homes_and_object_links_take_a_lens_segment() public {
        // an object link: the lens segment replaces the creator, as `lens` does
        assertEq(
            _status(string.concat(L, "/~efs/o/", vm.toString(rootDir), "/alice.txt"), 200).body,
            "alice's own"
        );
        assertEq(
            _status(string.concat(L, "/~efs/o/", vm.toString(rootDir), "/hello.txt"), 404).body,
            "not found"
        );
        assertEq(
            _status(string.concat("/@", P, "/~efs/o/", vm.toString(rootDir), "/hello.txt"), 200)
            .body,
            "hello, web3"
        );
        assertEq(
            _status(string.concat(L, "/~efs/o/", vm.toString(rootDir), "/big.bin?lens=", P), 400)
            .body,
            "lens given twice"
        );
        // a home: bob's entry at alice's home needs bob in the lens
        bytes32 home = bytes32(uint256(uint160(alice)));
        _file(bob, home, "from-bob.txt", "bob at alice's", true);
        string memory h = string.concat("/", vm.toString(alice));
        assertEq(_status(string.concat(h, "/from-bob.txt"), 404).body, "not found");
        assertEq(_status(string.concat("/@", B, h, "/from-bob.txt"), 200).body, "bob at alice's");
        assertEq(_status(string.concat(h, "/from-bob.txt?lens=", B), 200).body, "bob at alice's");
        Res memory listing = _status(string.concat("/@", B, h, "/"), 200);
        _headerEq(listing, "x-efs-home", vm.toLowercase(vm.toString(alice)));
        // a revision link: the lens segment is accepted and ignored
        assertEq(
            _status(string.concat("/@", B, "/~efs/v/", vm.toString(helloRoot)), 200).body,
            "hello, web3"
        );
        // the root folder's chunked file keeps the lens segment in its next link
        _headerEq(
            _status(string.concat("/@", P, "/~efs/o/", vm.toString(rootDir), "/big.bin"), 200),
            "web3-next-chunk",
            string.concat("/@", P, "/~efs/o/", vm.toString(rootDir), "/big.bin?offset=8160")
        );
    }

    // ---- apps and views ----------------------------------------------------------------------------------------------

    function test_apps_and_views_are_501() public view {
        assertEq(_status(string.concat(L, "/~app/x"), 501).body, "apps are not served");
        assertEq(_status("/~app", 501).body, "apps are not served");
        assertEq(
            _status(string.concat(L, "/humanode/test.txt;meta"), 501).body, "views are not served"
        );
        assertEq(_status("/humanode;v", 501).body, "views are not served", "before the lens check");
        assertEq(_status(string.concat(R, "/hello.txt;raw"), 501).body, "views are not served");
        assertEq(_status(string.concat(L, "/~efs/x"), 400).body, "unknown system path");
        assertEq(_status("/~efs/x", 400).body, "unknown system path");
    }

    // ---- helpers ---------------------------------------------------------------------------------------------------

    function _contains(bytes memory hay, bytes memory needle) internal pure returns (bool) {
        if (needle.length > hay.length) return false;
        for (uint256 i; i <= hay.length - needle.length; ++i) {
            bool ok = true;
            for (uint256 j; j < needle.length; ++j) {
                if (hay[i + j] != needle[j]) {
                    ok = false;
                    break;
                }
            }
            if (ok) return true;
        }
        return false;
    }
}
