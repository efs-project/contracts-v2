// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Test} from "forge-std/Test.sol";
import {KernelDeploy} from "../harness/KernelDeploy.sol";
import {IndexDeploy} from "../harness/IndexDeploy.sol";
import {IndexDoubleDefaults} from "../harness/doubles/IndexDoubles.sol";
import {KeysView} from "../../src/periphery/KeysView.sol";
import {IndexReads} from "../../src/index/IndexReads.sol";
import {PostingStore} from "../../src/index/PostingStore.sol";
import {BitmapStore} from "../../src/index/BitmapStore.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {FamilyId, PostingKey, Purpose, TypeId} from "../../src/interfaces/Actions.sol";
import {DigestSpec, FamilyEntry, Unit} from "../../src/interfaces/Index.sol";
import {E_RESERVED} from "../../src/interfaces/Errors.sol";

/// @notice The standalone key view answers exactly as the `Keys` library (fuzzed), and knows every generation-1
///         family by id: the list is the vectors file's, the kinds are the ones the index declares.
contract KeysViewTest is Test {
    KeysView internal view_;

    function setUp() public {
        view_ = new KeysView();
    }

    function testFuzz_derivationsEqualKeys(bytes32 a, bytes32 b, bytes32 c, uint8 ordinal)
        public
        view
    {
        assertEq(view_.recordId(a, b), Keys.recordFromHash(a, b));
        assertEq(view_.subjectId(a, b), Keys.subject(a, b));
        assertEq(view_.positionKey(a, b, c), Keys.position(a, b, c));
        assertEq(view_.bindingKey(a, b), Keys.binding(a, b));
        assertEq(view_.scopeKey(a, b, c), Keys.scope(a, b, c));
        assertEq(view_.roleScopeKey(a, b, c), Keys.roleScope(a, b, c));
        bytes32[] memory refs = new bytes32[](2);
        refs[0] = b;
        refs[1] = c;
        assertEq(view_.typeIdOf(a, refs, c), Keys.typeId(a, refs, c));
        assertEq(
            PostingKey.unwrap(
                view_.postingKey(
                    FamilyId.wrap(Keys.familyId("by-type")), TypeId.wrap(a), ordinal, b
                )
            ),
            Keys.posting(a, 1, ordinal, b)
        );
    }

    /// Every family of `test/vectors/ids.json` (the list the SDK's twin is held to) has the kind the index declares
    /// for it (`FamilyEntry.kind`, design §10.2), and the view derives its posting key with that kind. The list is
    /// read from the file, so a family added there fails here until the index declares it and the view knows it.
    function testFuzz_everyVectorFamilyMapsToItsDeclaredKind(
        bytes32 typeId,
        uint8 ordinal,
        bytes32 value
    ) public {
        string memory json = vm.readFile("test/vectors/ids.json");
        string[] memory names = vm.parseJsonKeys(json, ".families");
        FamilyEntry[] memory declared = _declaredFamilies();
        string memory refused;
        assertEq(
            names.length,
            declared.length,
            "the vectors and the index name the same number of families"
        );
        for (uint256 i; i < names.length; ++i) {
            bytes32 id = vm.parseJsonBytes32(json, string.concat(".families.", names[i]));
            assertEq(id, Keys.familyId(names[i]), names[i]);
            uint8 kind = _kindOf(declared, id, names[i]);
            try view_.postingKey(FamilyId.wrap(id), TypeId.wrap(typeId), ordinal, value) returns (
                PostingKey key
            ) {
                assertEq(
                    PostingKey.unwrap(key), Keys.posting(typeId, kind, ordinal, value), names[i]
                );
            } catch {
                refused = string.concat(refused, " ", names[i]);
            }
        }
        assertEq(refused, "", "families the view refuses");
    }

    /// The six first-statement lists by their §10.2 numbers, written out: the view refused each of them (issue 44).
    function test_firstStatementListsByNumber() public view {
        string[6] memory names = [
            "place", "place-below", "scope-below", "position-authors", "role-places", "head-authors"
        ];
        uint8[6] memory kinds = [6, 7, 19, 20, 21, 22];
        for (uint256 i; i < 6; ++i) {
            assertEq(
                PostingKey.unwrap(
                    view_.postingKey(FamilyId.wrap(Keys.familyId(names[i])), TypeId.wrap(0), 0, 0)
                ),
                Keys.posting(0, kinds[i], 0, 0),
                names[i]
            );
        }
    }

    /// One id that shares its first eight bytes with a family is still not that family.
    function test_sameFirstEightBytesIsNotTheFamily() public {
        bytes32 near = bytes32(uint256(Keys.familyId("by-type")) ^ 1);
        vm.expectRevert(abi.encodeWithSelector(E_RESERVED.selector, uint8(20), uint256(near)));
        view_.postingKey(FamilyId.wrap(near), TypeId.wrap(0), 0, 0);
    }

    function test_unknownFamilyRefused() public {
        bytes32 unknown = keccak256("no-such-family");
        vm.expectRevert(abi.encodeWithSelector(E_RESERVED.selector, uint8(20), uint256(unknown)));
        view_.postingKey(FamilyId.wrap(unknown), TypeId.wrap(0), 0, 0);
    }

    /// The families a real generation-1 `IndexReads` declares, with their kinds.
    function _declaredFamilies() internal returns (FamilyEntry[] memory families) {
        address ledger = address(0x1ED6E);
        PostingStore posting = new PostingStore(ledger, address(0), IndexDeploy.postingFamilies());
        BitmapStore bitmap = new BitmapStore(ledger, address(0), IndexDeploy.bitmapFamilies());
        Unit[] memory units = new Unit[](1);
        units[0] = Unit({
            foldHook: address(0),
            foldCodehash: 0,
            finalHook: address(0xF1),
            finalCodehash: keccak256("final"),
            familyIds: new bytes32[](0),
            purposeFilter: Purpose.FOLDER,
            hotAbiId: KernelDeploy.HOT_ABI_ID,
            identity: keccak256("validator")
        });
        IndexReads reads = new IndexReads(
            ledger,
            KernelDeploy.HOT_ABI_ID,
            address(posting),
            address(bitmap),
            units,
            new DigestSpec[](0),
            IndexDoubleDefaults.workModel(),
            0,
            0,
            ""
        );
        (, families,,,,,) = reads.manifest();
    }

    function _kindOf(FamilyEntry[] memory declared, bytes32 id, string memory name)
        internal
        pure
        returns (uint8)
    {
        for (uint256 i; i < declared.length; ++i) {
            if (declared[i].familyId == id) return declared[i].kind;
        }
        revert(string.concat("the index declares no family ", name));
    }
}
