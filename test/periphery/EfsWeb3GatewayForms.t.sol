// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Web3GatewayHarness} from "../harness/doubles/Web3GatewayHarness.sol";
import {Keys} from "../../src/lib/Keys.sol";

/// @notice The first path segment decides the kind of a gateway path (docs/LARGE-FILES.md "`web3://`"): `0x<40 hex>`
///         a home, `~efs/o/<id>` an object link (a folder by its record id with its creator as the default lens, a
///         file by its subject id; the id of any other existing object 501, never 404; only an id naming nothing
///         404), `~efs/v/<record>` a revision link (`EfsWeb3GatewayLinks.t.sol`), any other `~efs` form refused (400),
///         any other `~<app>` 501, anything else a shared path (`EfsWeb3GatewayShared.t.sol`), which needs a lens, so
///         a folder name is never served there.
contract EfsWeb3GatewayFormsTest is Web3GatewayHarness {
    function setUp() public {
        _setUpGateway();
    }

    function _byId(bytes32 folder, string memory rest) internal pure returns (string memory) {
        return string.concat("/~efs/o/", vm.toString(folder), rest);
    }

    function test_the_root_by_id_serves_its_creators_files() public view {
        Res memory res = _status(_byId(rootDir, "/hello.txt"), 200);
        assertEq(res.body, "hello, web3");
        _headerEq(res, "x-efs-record", vm.toString(helloRoot));
        // the creator is the whole default lens: alice's own file needs her in it
        _status(_byId(rootDir, "/alice.txt"), 404);
        // big.bin's chunks keep the by-id path
        Res memory first = _status(_byId(rootDir, "/big.bin"), 200);
        _headerEq(first, "web3-next-chunk", _byId(rootDir, "/big.bin?offset=8160"));
        (bytes memory all,) = _fetchAll(_byId(rootDir, "/big.bin"));
        assertEq(keccak256(all), keccak256(bigPayload));
    }

    function test_a_bare_folder_by_id_is_its_directory_answer() public view {
        Res memory res = _status(_byId(rootDir, ""), 200);
        _headerEq(res, "x-efs-record", vm.toString(rootDir));
        _headerEq(res, "x-efs-listing", "complete");
        Res memory slash = _status(_byId(rootDir, "/"), 200);
        assertEq(keccak256(slash.body), keccak256(res.body), "a trailing slash is dropped");
        // the bare gateway (no page reader) answers a directory as it always did
        Res memory b = _getFrom(bare, _byId(rootDir, ""));
        assertEq(b.status, 200);
        assertEq(string(b.body), "directory");
    }

    function test_a_nested_folder_by_id() public view {
        assertEq(_status(_byId(docs, "/guide.html"), 200).body, "<h1>guide</h1>");
        assertEq(_status(_byId(docs, "/sub/leaf.txt"), 200).body, "a leaf");
        assertEq(_status(_byId(sub, "/leaf.txt"), 200).body, "a leaf");
        _headerEq(_status(_byId(sub, ""), 200), "x-efs-record", vm.toString(sub));
    }

    function test_the_lens_parameter_replaces_the_creator() public view {
        assertEq(
            _status(_byId(rootDir, string.concat("/alice.txt?lens=", A)), 200).body, "alice's own"
        );
        // exactly the listed principals: p's own file needs p in the lens
        _status(_byId(rootDir, string.concat("/hello.txt?lens=", A)), 404);
        assertEq(
            _status(_byId(rootDir, string.concat("/hello.txt?lens=", A, ",", P)), 200).body,
            "hello, web3"
        );
        assertEq(
            _status(_byId(docs, string.concat("/alice-doc.txt?lens=", A)), 200).body, "alice's doc"
        );
        // and it is kept in web3-next-chunk
        Res memory res = _status(_byId(rootDir, string.concat("/big.bin?lens=", P)), 200);
        _headerEq(
            res, "web3-next-chunk", _byId(rootDir, string.concat("/big.bin?offset=8160&lens=", P))
        );
    }

    function test_an_existing_objects_id_is_501_never_404() public view {
        // a file's subject id is served (EfsWeb3GatewayLinks.t.sol); a name after it is a file used as a folder
        bytes32 file = r.hot.bodyWord(helloRoot, 0);
        assertTrue(r.hot.subjectCreatedAt(file) != 0, "hello.txt's subject exists");
        assertEq(_status(_byId(file, ""), 200).body, "hello, web3");
        assertEq(_status(_byId(file, "/x"), 404).body, "not found: file used as a folder");
        // a file revision record (a root, a child, a span-tree root) and a descriptor
        assertEq(_status(_byId(helloRoot, ""), 501).body, "object not served");
        assertEq(_status(_byId(notesChild, "/"), 501).body, "object not served");
        assertEq(_status(_byId(bigRoot, ""), 501).body, "object not served");
        assertEq(_status(_byId(extDescriptor, ""), 501).body, "object not served");
        assertEq(_status(_byId(helloRoot, "/x"), 501).body, "object not served");
        // a record of another Type: hello.txt's files-name/3 record
        bytes32 name = Keys.recordFromHash(t.name, keccak256("hello.txt"));
        (bytes32 typeId,,,,) = r.hot.recordHeader(name);
        assertEq(typeId, t.name, "the name record exists");
        assertEq(_status(_byId(name, ""), 501).body, "object not served");
    }

    function test_an_id_that_names_nothing_is_404_never_an_empty_listing() public view {
        assertEq(_status(_byId(keccak256("no such record"), "/x"), 404).body, "not found");
        assertEq(_status(_byId(keccak256("no such record"), ""), 404).body, "not found");
        // a subject id nobody created
        bytes32 never = Keys.subject(p, keccak256("web3/a file"));
        assertEq(r.hot.subjectCreatedAt(never), 0);
        assertEq(_status(_byId(never, ""), 404).body, "not found");
        // a folder id of the wrong shape
        assertEq(_status("/~efs/o/0x1234/hello.txt", 400).body, "malformed id");
        assertEq(_status(string.concat("/~efs/o/", P, "/hello.txt"), 400).body, "malformed id");
    }

    function test_a_revision_link_is_a_system_path_of_its_own() public view {
        // served (EfsWeb3GatewayLinks.t.sol), never an unknown system path
        assertEq(
            _status(string.concat("/~efs/v/", vm.toString(helloRoot)), 200).body, "hello, web3"
        );
        assertEq(_status("/~efs/v", 400).body, "malformed revision link");
    }

    function test_unknown_system_paths_are_400() public view {
        string[6] memory paths = [
            string.concat("/~efs/x/", vm.toString(rootDir), "/hello.txt"),
            "/~efs/o",
            "/~efs/V/x",
            "/~efs/vv/x",
            "/~efs",
            "/~"
        ];
        for (uint256 i; i < paths.length; ++i) {
            assertEq(_status(paths[i], 400).body, "unknown system path");
        }
    }

    /// `/~<app>/…` (any `~` segment other than `~efs`) is an app: a link form this gateway does not serve.
    function test_an_app_path_is_501() public view {
        string[3] memory paths = [
            string.concat("/~root/hello.txt?lens=", P),
            string.concat("/~home/", vm.toString(alice), "/alice.txt"),
            string.concat("/@", P, "/~app/x")
        ];
        for (uint256 i; i < paths.length; ++i) {
            assertEq(_status(paths[i], 501).body, "apps are not served");
        }
    }

    function test_a_plain_word_path_is_a_shared_path_and_needs_a_lens() public view {
        // hello.txt and docs/ are names in the root folder: never served at /<name>
        bytes memory needs = unicode"shared path needs a lens: /@<principal>/… or ?lens=";
        assertEq(_status("/hello.txt", 400).body, needs);
        assertEq(_status("/docs/guide.html", 400).body, needs);
        // with a lens, `docs` is a word nobody registered: not a place
        assertEq(_status(string.concat("/docs?lens=", P), 404).body, "not found");
        _status("/cars/tesla", 400);
        // a principal id is not a first segment any more: 64 hex digits are a word
        assertEq(_status(string.concat("/", P, "/hello.txt"), 400).body, needs);
    }

    /// The chain's rule 6, in the gateway: only `0x` (or `0X`) and exactly 40 hex digits (either case) is an address;
    /// any other first segment starting `0x` is a word, so the path is a shared path and answers as every shared path
    /// does (400 without a lens; with one, 404 for a word nobody registered).
    function test_a_0x_word_first_segment_is_a_shared_path() public view {
        bytes memory topic = unicode"shared path needs a lens: /@<principal>/… or ?lens=";
        assertEq(_status("/0xsplits", 400).body, topic, "a word");
        assertEq(_status("/0xsplits/hello.txt", 400).body, topic, "a deeper path");
        assertEq(_status("/0xsplits/a/b", 400).body, topic);
        assertEq(_status("/0xnope", 400).body, topic, "an unregistered word: as /tesla");
        assertEq(_status("/0xnope", 400).body, _status("/tesla", 400).body);
        assertEq(
            _status("/0Xabc", 400).body, topic, "a refused word: the gateway runs no word rule"
        );
        assertEq(_status("/0x1234/hello.txt", 400).body, topic, "short hex");
        assertEq(_status(string.concat("/0x", _cut39(alice)), 400).body, topic, "39 hex digits");
        assertEq(
            _status(string.concat("/0x", _hexAddr(alice), "0"), 400).body, topic, "41 hex digits"
        );
        assertEq(
            _status("/0x00000000000000000000000000000000000000zz/hello.txt", 400).body,
            topic,
            "40 characters, not all hex"
        );
        assertEq(_status("/0xsplitssplitssplitssplitssplitssplitsspli", 400).body, topic);
        assertEq(_status(string.concat("/0x", P, "/hello.txt"), 400).body, topic, "64 hex digits");
        assertEq(
            _status(string.concat("/@", P, "/0xsplits/hello.txt"), 404).body,
            "not found",
            "with a lens: a word nobody registered"
        );
        // the address forms are unchanged: 0x or 0X, hex digits in either case. `0X` + 40 hex is an ADDRESS (today's
        // handling, kept byte for byte), never a word: the chain refuses it as a word anyway (code 3)
        assertEq(_status(string.concat("/0X", _hexAddr(alice), "/x"), 404).body, "not found");
        _status(string.concat("/0X", _hexAddr(alice)), 200); // 0X + 40 hex: a home
        _status(string.concat("/0x", _lower(_hexAddr(alice))), 200); // lowercase hex: a home
        assertEq(_status(string.concat("/0x", _hexAddr(alice), "/x"), 404).body, "not found");
    }

    function _lower(string memory s) internal pure returns (string memory) {
        bytes memory b = bytes(s);
        for (uint256 i; i < b.length; ++i) {
            if (b[i] >= "A" && b[i] <= "Z") b[i] = bytes1(uint8(b[i]) + 32);
        }
        return string(b);
    }

    function _cut39(address a) internal pure returns (string memory) {
        bytes memory h = bytes(_hexAddr(a));
        bytes memory out = new bytes(39);
        for (uint256 i; i < 39; ++i) {
            out[i] = h[i];
        }
        return string(out);
    }

    // ---- helpers ------------------------------------------------------------------------------------------------

    function _hexAddr(address a) internal pure returns (string memory) {
        bytes memory s = bytes(vm.toString(a));
        return string(_cut(s, 2, s.length));
    }
}
