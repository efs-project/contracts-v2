// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Web3GatewayHarness} from "../harness/doubles/Web3GatewayHarness.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {Layout} from "../../src/core/layout/Layout.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {Action} from "../../src/interfaces/Actions.sol";

/// @notice The gateway's home form (`/0x<40 hex>/…`, docs/LARGE-FILES.md "`web3://`"): names resolve from an
///         address's place; the default lens is the address's own principal; another author's entry is served only
///         when the lens names that author; a missing name is 404, a malformed address 400; the home directory is
///         named by `x-efs-home`, never `x-efs-record`.
contract EfsWeb3GatewayHomeTest is Web3GatewayHarness {
    address internal owner = makeAddr("gw-home/owner");
    address internal stranger = makeAddr("gw-home/stranger");
    string internal H; // the owner's home path
    bytes32 internal home;

    function setUp() public {
        _setUpGateway();
        home = bytes32(uint256(uint160(owner)));
        H = string.concat("/", vm.toString(owner));
        bytes32 docsAtHome = _folder2(owner, home, "docs");
        _file(owner, docsAtHome, "a.txt", "owner's a", true);
        _file(owner, home, "readme.txt", "owner's readme", true);
        _file(stranger, home, "spam.txt", "stranger's spam", true);
    }

    /// A folder made by `who` under `parent`.
    function _folder2(address who, bytes32 parent, string memory name)
        internal
        returns (bytes32 dir)
    {
        (Action[] memory a, bytes[] memory b, bytes32 d) = EfsFiles.createFolder(
            t, Keys.principal(who), parent, keccak256(bytes(name)), bytes(name), true
        );
        _execAs(who, a, b);
        return d;
    }

    function test_the_owners_file_is_served_at_the_home_path() public view {
        Res memory res = _status(string.concat(H, "/docs/a.txt"), 200);
        assertEq(res.body, "owner's a");
        assertEq(_status(string.concat(H, "/readme.txt"), 200).body, "owner's readme");
        // the address in any case
        string memory upper = string.concat("/0x", _upper(_cutStr(vm.toString(owner), 2)));
        assertEq(_status(string.concat(upper, "/readme.txt"), 200).body, "owner's readme");
    }

    function test_another_authors_entry_needs_the_lens() public view {
        _status(string.concat(H, "/spam.txt"), 404);
        string memory s = _hex64(Keys.principal(stranger));
        assertEq(_status(string.concat(H, "/spam.txt?lens=", s), 200).body, "stranger's spam");
        // the lens parameter replaces the default: the owner's own entries need the owner in it
        _status(string.concat(H, "/readme.txt?lens=", s), 404);
        string memory o = _hex64(Keys.principal(owner));
        assertEq(
            _status(string.concat(H, "/readme.txt?lens=", s, ",", o), 200).body, "owner's readme"
        );
    }

    /// Not an address (rule 6 needs `0x` and exactly 40 hex digits): a word, so a topic path (501).
    function test_missing_names_are_404_and_non_addresses_are_topic_paths() public view {
        _status(string.concat(H, "/nope.txt"), 404);
        _status(string.concat(H, "/docs/nope.txt"), 404);
        bytes memory topic = "topic paths are not served";
        assertEq(_status("/0x1234/readme.txt", 501).body, topic);
        assertEq(_status("/0xg000000000000000000000000000000000000000/readme.txt", 501).body, topic);
        assertEq(_status(string.concat("/", vm.toString(home), "/readme.txt"), 501).body, topic); // 64
        // `~home` is gone: an unknown system path
        assertEq(
            _status(string.concat("/~home", H, "/readme.txt"), 400).body, "unknown system path"
        );
        // 40 or 64 hex digits without `0x` are words: a topic path, not served
        _status("/ab00000000000000000000000000000000000000/readme.txt", 501);
        _status(string.concat("/", _hex64(home), "/readme.txt"), 501);
    }

    function test_the_home_directory_is_named_as_an_address() public view {
        Res memory res = _status(string.concat(H, "/"), 200);
        (bool found,) = _header(res, "x-efs-record");
        assertFalse(found, "a home is not a record");
        _headerEq(res, "x-efs-home", _lower(vm.toString(owner)));
        // a folder under a home is a record
        res = _status(string.concat(H, "/docs"), 200);
        (found,) = _header(res, "x-efs-record");
        assertTrue(found);
    }

    // ---- whose home it is (design §7.6) ----------------------------------------------------------------------

    /// A contract's home shows the contract's own entries with no lens named, as a person's does.
    function test_a_contracts_home_shows_what_the_contract_wrote() public {
        bytes32 place = bytes32(uint256(uint160(address(this))));
        (Action[] memory a, bytes[] memory b, bytes32 dir) =
            EfsFiles.createFolder(t, p, place, keccak256("docs"), "docs", true);
        _execAs(address(this), a, b);
        _file(address(this), dir, "safe.txt", "the contract's file", true);
        string memory url = string.concat("/", vm.toString(address(this)), "/docs/safe.txt");
        assertEq(_status(url, 200).body, "the contract's file");
        string memory short = string.concat("?lens=", vm.toString(address(this)));
        assertEq(_status(string.concat(url, short), 200).body, "the contract's file");
    }

    /// Bob's file at an address that has written nothing here: there, but never shown as the address's own.
    function test_an_unused_addresss_home_is_empty_until_a_lens_names_someone() public {
        address alice_ = makeAddr("gw-home/never-wrote");
        bytes32 place = bytes32(uint256(uint160(alice_)));
        _file(stranger, place, "from-bob.txt", "bob's", true);
        string memory url = string.concat("/", vm.toString(alice_));
        Res memory res = _status(url, 200);
        _headerEq(res, "x-efs-author", "none");
        _headerEq(res, "x-efs-home", _lower(vm.toString(alice_)));
        _status(string.concat(url, "/from-bob.txt"), 404);
        // the address as a lens names nobody either, and adds nothing beside one who wrote
        string memory me = vm.toString(alice_);
        res = _status(string.concat(url, "?lens=", me), 200);
        _headerEq(res, "x-efs-author", "none");
        string memory s = _hex64(Keys.principal(stranger));
        string memory file = string.concat(url, "/from-bob.txt?lens=");
        assertEq(_status(string.concat(file, s), 200).body, "bob's");
        assertEq(_status(string.concat(file, me, ",", s), 200).body, "bob's");
        // her own id is a real answer, of nothing
        _status(string.concat(file, _hex64(Keys.principal(alice_))), 404);
        // once she writes, her home is hers; Bob's file still needs his name
        _file(alice_, place, "mine.txt", "alice's", true);
        assertEq(_status(string.concat(url, "/mine.txt"), 200).body, "alice's");
        _status(string.concat(url, "/from-bob.txt"), 404);
        (bool found,) = _header(_status(url, 200), "x-efs-author");
        assertFalse(found);
    }

    function test_a_home_stays_its_authors_after_the_account_takes_other_code() public {
        vm.etch(owner, hex"6000600055600160015560026002550000");
        assertEq(_status(string.concat(H, "/readme.txt"), 200).body, "owner's readme");
    }

    /// Synthetic: two settled identities, which this ledger never makes. The gateway does not pick one.
    function test_two_authors_at_one_address_must_be_named_by_id() public {
        bytes32 other = Keys.contractPrincipal(r.hot.realmOrigin(), owner);
        vm.store(
            address(r.ledger),
            bytes32(Layout.principalsRowsSlot(other)),
            bytes32((uint256(4) << 104) | (uint256(4) << 112) | 1)
        );
        bytes memory why = "two authors at this address: name one by its id";
        assertEq(_status(string.concat(H, "/readme.txt"), 400).body, why);
        assertEq(
            _status(string.concat(H, "/readme.txt?lens=", vm.toString(owner)), 400).body, why
        );
        string memory id = _hex64(Keys.principal(owner));
        assertEq(_status(string.concat(H, "/readme.txt?lens=", id), 200).body, "owner's readme");
    }

    // ---- small string helpers -------------------------------------------------------------------------------

    function _cutStr(string memory s, uint256 from) internal pure returns (string memory) {
        bytes memory b = bytes(s);
        return string(_cut(b, from, b.length));
    }

    function _upper(string memory s) internal pure returns (string memory) {
        bytes memory b = bytes(s);
        for (uint256 i; i < b.length; ++i) {
            if (b[i] >= "a" && b[i] <= "f") b[i] = bytes1(uint8(b[i]) - 32);
        }
        return string(b);
    }

    function _lower(string memory s) internal pure returns (string memory) {
        bytes memory b = bytes(s);
        for (uint256 i; i < b.length; ++i) {
            if (b[i] >= "A" && b[i] <= "F") b[i] = bytes1(uint8(b[i]) + 32);
        }
        return string(b);
    }
}
