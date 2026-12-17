// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {FilesRecipesBase} from "./FilesRecipesBase.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {
    Action,
    ActionKind,
    FamilyId,
    Native,
    Purpose,
    TypeId
} from "../../src/interfaces/Actions.sol";
import {ClosureConstants} from "../../src/interfaces/Limits.sol";
import {Readiness} from "../../src/interfaces/Index.sol";
import {
    E_CAS,
    E_INDEX_CALL,
    E_POLICY_REJECTED,
    E_REF,
    E_REJECTED
} from "../../src/interfaces/Errors.sol";
import {E_FILES_FINAL} from "../../src/profiles/FilesProfile.sol";

/// @notice The first-milestone recipes of design §12.2 on the native lane, end to end through the real kernel, the
///         real registry proxy and the real generation-1 index with `FilesFinalValidator` pinned: root seed, create
///         folder, create file, edit (CAS on HEAD), rename + move (RELEASE + BIND, atomic), remove (RELEASE),
///         restore, hide (UNBIND); the index's
///         folder-scope lists and live bits, backlinks and history after each step; the final hook refusing a FOLDER
///         bind with no name record (nothing lands); a stale CAS refused whole; Type ids identical across Realms and
///         chains. Revisions carry the `form` word of docs/LARGE-FILES.md (form 0 here; content by sha256, large
///         files and external locations are `FilesLargeFiles.t.sol`). Gas of every step is logged (gasleft delta
///         around `execute`, and the callee frame).
contract FilesRecipesTest is FilesRecipesBase {
    // ---- the recipes ---------------------------------------------------------------------------------------------

    function test_root_seed() public view {
        (bytes32 t, uint64 first,,,) = r.hot.recordHeader(rootDir);
        assertEq(t, typeIds[T_DIRECTORY]);
        assertEq(first, 1, "one PUBLISH, no CREATE");
        assertEq(r.hot.subjectCreatedAt(rootDir), 0, "a folder is a record, never a subject");
        (uint64 admissions, uint64 records,,) = r.hot.counts();
        assertEq(admissions, 1);
        assertEq(records, 1);
        _assertScope(rootDir, 0, 0, 0);
        (uint64 count,) = _posting(F_BY_TYPE, typeIds[T_DIRECTORY], 0);
        assertEq(count, 1);
        assertTrue(r.g.index.replayReadiness().ready);
    }

    function test_recipes_folder_file_edit_move_remove_restore_hide() public {
        // ---- create folder: PUBLISH directory (p, salt), PUBLISH name, BIND(FOLDER, parent, keccak(name) → dir, 0)
        Action[] memory a = new Action[](3);
        bytes[] memory b = new bytes[](3);
        (a[0], b[0]) = _publish(T_DIRECTORY, _dirBody(p, keccak256("docs")));
        bytes32 docsDir = _id(T_DIRECTORY, b[0]);
        (a[1], b[1]) = _name("docs");
        a[2] = _bind(Purpose.FOLDER, rootDir, keccak256("docs"), docsDir, 0);
        _exec("recipe create folder", a, b);
        bytes32 docsKey = _key(Purpose.FOLDER, rootDir, keccak256("docs"));
        _assertScope(rootDir, 1, 1, 1);
        _assertBacklink(Purpose.FOLDER, docsDir, 1, 1);
        _assertHistory(docsKey, 1);
        (uint8 state, uint64 rev, bytes32 target) = _head(docsKey);
        assertEq(state, 1);
        assertEq(rev, 1);
        assertEq(target, docsDir);

        // ---- create file: CREATE, PUBLISH root, PUBLISH name, BIND(HEAD, file, 0 → root, 0),
        //      BIND(FOLDER, folder, keccak(name) → file, 0)
        bytes32 file = Keys.subject(p, keccak256("readme"));
        a = new Action[](5);
        b = new bytes[](5);
        a[0] = _create(keccak256("readme"));
        (a[1], b[1]) =
            _publish(T_ROOT, bytes.concat(abi.encode(file, uint256(0)), "Meeting at 10:00.\n"));
        bytes32 rootRec = _id(T_ROOT, b[1]);
        (a[2], b[2]) = _name("readme.txt");
        a[3] = _bind(Purpose.HEAD, file, 0, rootRec, 0);
        a[4] = _bind(Purpose.FOLDER, docsDir, keccak256("readme.txt"), file, 0);
        _exec("recipe create file", a, b);
        bytes32 headKey = _key(Purpose.HEAD, file, 0);
        bytes32 readmeKey = _key(Purpose.FOLDER, docsDir, keccak256("readme.txt"));
        _assertScope(docsDir, 1, 1, 1);
        _assertBacklink(Purpose.FOLDER, file, 1, 1);
        _assertBacklink(Purpose.HEAD, rootRec, 1, 1);
        _assertHistory(readmeKey, 1);
        (, rev, target) = _head(headKey);
        assertEq(rev, 1);
        assertEq(target, rootRec);

        // ---- edit: PUBLISH child, BIND(HEAD, file, 0 → child, exp current)
        a = new Action[](2);
        b = new bytes[](2);
        (a[0], b[0]) = _publish(
            T_CHILD, bytes.concat(abi.encode(rootRec, file, uint256(0)), "Meeting at 11:00.\n")
        );
        bytes32 childRec = _id(T_CHILD, b[0]);
        a[1] = _bind(Purpose.HEAD, file, 0, childRec, 1);
        _exec("recipe edit", a, b);
        (, rev, target) = _head(headKey);
        assertEq(rev, 2);
        assertEq(target, childRec);
        _assertBacklink(Purpose.HEAD, rootRec, 1, 0); // released by the REBIND
        _assertBacklink(Purpose.HEAD, childRec, 1, 1);
        _assertHistory(headKey, 2);
        (uint64 parents,) = _posting(F_REFERENCE, typeIds[T_CHILD], rootRec);
        assertEq(parents, 1, "the child's parent reference");

        // ---- rename + move: PUBLISH name, RELEASE old FOLDER, BIND new FOLDER, atomically
        a = new Action[](3);
        b = new bytes[](3);
        (a[0], b[0]) = _name("notes.txt");
        a[1] = _bindKind(ActionKind.RELEASE, Purpose.FOLDER, docsDir, keccak256("readme.txt"), 0, 1);
        a[2] = _bind(Purpose.FOLDER, rootDir, keccak256("notes.txt"), file, 0);
        _exec("recipe rename + move", a, b);
        bytes32 notesKey = _key(Purpose.FOLDER, rootDir, keccak256("notes.txt"));
        _assertScope(docsDir, 1, 0, 0);
        _assertScope(rootDir, 2, 2, 3);
        _assertBacklink(Purpose.FOLDER, file, 2, 1);
        _assertHistory(readmeKey, 2);
        _assertHistory(notesKey, 1);
        (state,,) = _head(readmeKey);
        assertEq(state, 3, "the old placement is released, not masked");

        // ---- remove: RELEASE (my entry falls through; it never hides a lower-ranked author's)
        a = new Action[](1);
        b = new bytes[](1);
        a[0] = _bindKind(ActionKind.RELEASE, Purpose.FOLDER, rootDir, keccak256("notes.txt"), 0, 1);
        _exec("recipe remove", a, b);
        (state,,) = _head(notesKey);
        assertEq(state, 3, "released");
        _assertScope(rootDir, 2, 1, 1);
        _assertBacklink(Purpose.FOLDER, file, 2, 0);

        // ---- restore: BIND (the kept target word makes a same-target restore a rewrite)
        a[0] = _bind(Purpose.FOLDER, rootDir, keccak256("notes.txt"), file, 2);
        _exec("recipe restore", a, b);
        _assertScope(rootDir, 2, 2, 3);
        _assertBacklink(Purpose.FOLDER, file, 3, 1);
        (state, rev, target) = _head(notesKey);
        assertEq(state, 1);
        assertEq(rev, 3);
        assertEq(target, file);

        // ---- hide: UNBIND (a mask: it stops a lens search at this place)
        a[0] = _bindKind(ActionKind.UNBIND, Purpose.FOLDER, rootDir, keccak256("notes.txt"), 0, 3);
        _exec("recipe hide", a, b);
        (state, rev,) = _head(notesKey);
        assertEq(state, 2, "masked");
        assertEq(rev, 4);
        _assertScope(rootDir, 2, 1, 1);
        _assertBacklink(Purpose.FOLDER, file, 3, 0);
        _assertHistory(notesKey, 4);
        // and the moved file still has its HEAD; the folder entry for docs is untouched
        (, rev, target) = _head(headKey);
        assertEq(target, childRec);
        (state,,) = _head(docsKey);
        assertEq(state, 1);
        assertTrue(r.g.index.replayReadiness().ready);
    }

    function test_mask_then_release_then_restore_a_placement() public {
        bytes32 file = Keys.subject(p, keccak256("cycle"));
        Action[] memory a = new Action[](3);
        bytes[] memory b = new bytes[](3);
        a[0] = _create(keccak256("cycle"));
        (a[1], b[1]) = _name("cycle.txt");
        a[2] = _bind(Purpose.FOLDER, rootDir, keccak256("cycle.txt"), file, 0);
        _exec("recipe create + place", a, b);
        bytes32 key = _key(Purpose.FOLDER, rootDir, keccak256("cycle.txt"));
        a = new Action[](1);
        b = new bytes[](1);
        a[0] = _bindKind(ActionKind.UNBIND, Purpose.FOLDER, rootDir, keccak256("cycle.txt"), 0, 1);
        _exec("recipe hide", a, b);
        // RELEASE from MASKED: no live bit to clear twice, no backlink to release twice
        a[0] = _bindKind(ActionKind.RELEASE, Purpose.FOLDER, rootDir, keccak256("cycle.txt"), 0, 2);
        _exec("recipe release a hidden placement", a, b);
        (uint8 state, uint64 rev,) = _head(key);
        assertEq(state, 3);
        assertEq(rev, 3);
        _assertScope(rootDir, 1, 0, 0);
        _assertBacklink(Purpose.FOLDER, file, 1, 0);
        // BIND from RELEASED is a restore, judged by the final hook like any FOLDER bind
        a[0] = _bind(Purpose.FOLDER, rootDir, keccak256("cycle.txt"), file, 3);
        _exec("recipe restore a released placement", a, b);
        _assertScope(rootDir, 1, 1, 1);
        _assertBacklink(Purpose.FOLDER, file, 2, 1);
        _assertHistory(key, 4);
    }

    // ---- refusals land nothing ---------------------------------------------------------------------------------

    function test_folder_bind_without_a_name_record_lands_nothing() public {
        bytes32 file = Keys.subject(p, keccak256("nameless"));
        Action[] memory a = new Action[](2);
        a[0] = _create(keccak256("nameless"));
        a[1] = _bind(Purpose.FOLDER, rootDir, keccak256("never-published.txt"), file, 0);
        bytes[] memory b = new bytes[](2);
        Snapshot memory before = _snapshot(rootDir, file);
        Native memory c = _ctx(a);
        vm.expectRevert(
            abi.encodeWithSelector(
                E_INDEX_CALL.selector,
                abi.encodeWithSelector(E_FILES_FINAL.selector, uint8(1), uint8(1))
            )
        );
        r.ledger.execute(a, b, c, "");
        _assertSame(before, _snapshot(rootDir, file));
        assertEq(r.hot.subjectCreatedAt(file), 0, "the CREATE rolled back with it");
        (uint8 state,,) = _head(_key(Purpose.FOLDER, rootDir, keccak256("never-published.txt")));
        assertEq(state, 0);
        // the same publication with the name lands (the name may follow the bind: the hook runs at the final phase)
        a = new Action[](3);
        b = new bytes[](3);
        a[0] = _create(keccak256("nameless"));
        a[1] = _bind(Purpose.FOLDER, rootDir, keccak256("never-published.txt"), file, 0);
        (a[2], b[2]) = _name("never-published.txt");
        _exec("recipe create + FOLDER bind before its name", a, b);
        _assertScope(rootDir, 1, 1, 1);
    }

    // L FilesDirectory test_nonexistent/file_subject/unrelated_record parent, unrelated record target, self link
    function test_placement_laws_through_the_kernel() public {
        bytes32 file = Keys.subject(p, keccak256("f"));
        Action[] memory a = new Action[](3);
        bytes[] memory b = new bytes[](3);
        a[0] = _create(keccak256("f"));
        (a[1], b[1]) = _name("entry");
        a[2] = _bind(Purpose.FOLDER, rootDir, keccak256("entry"), file, 0);
        _exec("recipe create + name + place", a, b);
        bytes32 nameRec = _id(T_NAME, "entry");
        a = new Action[](1);
        b = new bytes[](1);
        // 999 << 160: not a record and not address-shaped (a small word would be a home, design §12.5)
        bytes32[5] memory parents = [bytes32(uint256(999) << 160), file, nameRec, rootDir, rootDir];
        bytes32[5] memory targets = [file, file, file, nameRec, rootDir];
        uint8[5] memory codes = [2, 2, 2, 5, 3];
        for (uint256 i; i < 5; ++i) {
            a[0] = _bind(Purpose.FOLDER, parents[i], keccak256("entry"), targets[i], i >= 3 ? 1 : 0);
            Native memory c = _ctx(a);
            Snapshot memory before = _snapshot(parents[i], targets[i]);
            vm.expectRevert(
                abi.encodeWithSelector(
                    E_INDEX_CALL.selector,
                    abi.encodeWithSelector(E_FILES_FINAL.selector, codes[i], uint8(0))
                )
            );
            r.ledger.execute(a, b, c, "");
            _assertSame(before, _snapshot(parents[i], targets[i]));
        }
    }

    // L FilesDirectory test_required_index_failure_rolls_back_whole_signed_batch (native lane here; S2 signs)
    function test_refused_placement_rolls_back_the_whole_batch() public {
        bytes32 file = Keys.subject(p, keccak256("late"));
        Action[] memory a = new Action[](3);
        bytes[] memory b = new bytes[](3);
        a[0] = _create(keccak256("late"));
        a[1] = _bind(Purpose.FOLDER, bytes32(uint256(999) << 160), keccak256("late-name"), file, 0);
        (a[2], b[2]) = _name("late-name");
        Snapshot memory before = _snapshot(bytes32(uint256(999) << 160), file);
        Native memory c = _ctx(a);
        vm.expectRevert(
            abi.encodeWithSelector(
                E_INDEX_CALL.selector,
                abi.encodeWithSelector(E_FILES_FINAL.selector, uint8(2), uint8(1))
            )
        );
        r.ledger.execute(a, b, c, "");
        _assertSame(before, _snapshot(bytes32(uint256(999) << 160), file));
        (bytes32 t,,,,) = r.hot.recordHeader(_id(T_NAME, "late-name"));
        assertEq(t, 0, "the name did not leak");
        assertEq(r.hot.subjectCreatedAt(file), 0, "the subject did not leak");
        (uint8 state,,) =
            _head(_key(Purpose.FOLDER, bytes32(uint256(999) << 160), keccak256("late-name")));
        assertEq(state, 0, "the head did not leak");
        (, uint64 count,,,) = r.g.index
            .postingHeadOf(
                FamilyId.wrap(F_HISTORY),
                TypeId.wrap(0),
                0,
                _key(Purpose.FOLDER, bytes32(uint256(999) << 160), keccak256("late-name"))
            );
        assertEq(count, 0, "no history posting");
    }

    // L FilesDirectory test_release_nonempty_directory_placement_preserves_children_and_other_placement
    function test_release_of_a_nonempty_directory_placement_keeps_its_children() public {
        bytes32 file = Keys.subject(p, keccak256("file"));
        Action[] memory a = new Action[](8);
        bytes[] memory b = new bytes[](8);
        (a[0], b[0]) = _publish(T_DIRECTORY, _dirBody(p, keccak256("child")));
        bytes32 childDir = _id(T_DIRECTORY, b[0]);
        (a[1], b[1]) = _name("child");
        (a[2], b[2]) = _name("other");
        a[3] = _bind(Purpose.FOLDER, rootDir, keccak256("child"), childDir, 0);
        a[4] = _bind(Purpose.FOLDER, rootDir, keccak256("other"), childDir, 0);
        a[5] = _create(keccak256("file"));
        (a[6], b[6]) = _name("file");
        a[7] = _bind(Purpose.FOLDER, childDir, keccak256("file"), file, 0);
        _exec("recipe a folder at two names with a file inside", a, b);
        a = new Action[](1);
        b = new bytes[](1);
        a[0] = _bindKind(ActionKind.RELEASE, Purpose.FOLDER, rootDir, keccak256("child"), 0, 1);
        _exec("recipe release one placement of a non-empty folder", a, b);
        (bytes32 t, uint64 first,,,) = r.hot.recordHeader(childDir);
        assertEq(t, typeIds[T_DIRECTORY]);
        assertTrue(first != 0, "the directory is not erased");
        _assertScope(childDir, 1, 1, 1);
        _assertScope(rootDir, 2, 1, 2);
        _assertBacklink(Purpose.FOLDER, childDir, 2, 1);
    }

    // L FilesDirectory test_withdrawn_descriptor_remains_valid_and_bind_before_name_parent_publish_is_atomic
    function test_bind_before_its_parent_and_name_then_a_withdrawn_parent_stays_valid() public {
        bytes memory dirBody = _dirBody(p, keccak256("later-dir"));
        bytes32 parent = _id(T_DIRECTORY, dirBody);
        bytes32 target = Keys.subject(p, keccak256("later-file"));
        Action[] memory a = new Action[](4);
        bytes[] memory b = new bytes[](4);
        a[0] = _create(keccak256("later-file"));
        a[1] = _bind(Purpose.FOLDER, parent, keccak256("later"), target, 0);
        (a[2], b[2]) = _publish(T_DIRECTORY, dirBody);
        (a[3], b[3]) = _name("later");
        _exec("recipe bind before its parent and name publish", a, b);
        (, uint64 first,, uint64 occurrences,) = r.hot.recordHeader(parent);
        assertEq(occurrences, 1);
        a = new Action[](1);
        b = new bytes[](1);
        a[0].kind = ActionKind.WITHDRAW;
        a[0].target = bytes32(uint256(first));
        _exec("recipe withdraw the directory occurrence", a, b);
        (,,, occurrences,) = r.hot.recordHeader(parent);
        assertEq(occurrences, 0, "occurrence withdrawn");
        // a withdrawal is not an erasure: the directory still takes placements
        a = new Action[](2);
        b = new bytes[](2);
        (a[0], b[0]) = _name("later2");
        a[1] = _bind(Purpose.FOLDER, parent, keccak256("later2"), target, 0);
        _exec("recipe place under a withdrawn directory", a, b);
        _assertScope(parent, 2, 2, 3);
    }

    function test_stale_cas_is_refused_whole() public {
        bytes32 file = Keys.subject(p, keccak256("cas"));
        Action[] memory a = new Action[](3);
        bytes[] memory b = new bytes[](3);
        a[0] = _create(keccak256("cas"));
        (a[1], b[1]) = _publish(T_ROOT, bytes.concat(abi.encode(file, uint256(0)), "v1"));
        bytes32 rootRec = _id(T_ROOT, b[1]);
        a[2] = _bind(Purpose.HEAD, file, 0, rootRec, 0);
        _exec("recipe create file without placement", a, b);
        // a plan prepared against revision 0 after the head moved to 1
        a = new Action[](2);
        b = new bytes[](2);
        (a[0], b[0]) = _publish(T_CHILD, bytes.concat(abi.encode(rootRec, file, uint256(0)), "v2"));
        bytes32 childRec = _id(T_CHILD, b[0]);
        a[1] = _bind(Purpose.HEAD, file, 0, childRec, 0);
        Snapshot memory before = _snapshot(rootDir, rootRec);
        Native memory c = _ctx(a);
        vm.expectRevert(
            abi.encodeWithSelector(
                E_CAS.selector, _key(Purpose.HEAD, file, 0), uint64(0), uint64(1)
            )
        );
        r.ledger.execute(a, b, c, "");
        _assertSame(before, _snapshot(rootDir, rootRec));
        (bytes32 t,,,,) = r.hot.recordHeader(childRec);
        assertEq(t, 0, "the child publish rolled back with the stale bind");
    }

    // L FilesJoined test_missing_unrelated_and_wrong_file_parents_roll_back, through the kernel
    function test_child_parents_through_the_kernel() public {
        bytes32 file = Keys.subject(p, keccak256("joined"));
        Action[] memory a = new Action[](2);
        bytes[] memory b = new bytes[](2);
        a[0] = _create(keccak256("joined"));
        (a[1], b[1]) = _publish(T_ROOT, bytes.concat(abi.encode(file, uint256(0)), "r0"));
        bytes32 r0 = _id(T_ROOT, b[1]);
        _exec("recipe create + root (no binds)", a, b);
        a = new Action[](1);
        b = new bytes[](1);
        // a missing parent is the kernel's reference check
        bytes32 missing = keccak256("missing parent");
        (a[0], b[0]) = _publish(T_CHILD, bytes.concat(abi.encode(missing, file, uint256(0)), "x"));
        Native memory c = _ctx(a);
        vm.expectRevert(abi.encodeWithSelector(E_REF.selector, uint8(0), uint8(0), uint8(1)));
        r.ledger.execute(a, b, c, "");
        // an unrelated Type whose word0 is the file (a directory-alias/1 record naming the file)
        bytes32 unrelated = _id(T_ALIAS, abi.encode(file, uint256(2)));
        (a[0], b[0]) = _publish(T_ALIAS, abi.encode(file, uint256(2)));
        _exec("recipe publish alias", a, b);
        // a steady 1-leaf PUBLISH of a folder (64-byte body)
        (a[0], b[0]) = _publish(T_DIRECTORY, _dirBody(p, keccak256("steady")));
        _exec("recipe publish directory", a, b);
        (a[0], b[0]) = _publish(T_CHILD, bytes.concat(abi.encode(unrelated, file, uint256(0)), "x"));
        c = _ctx(a);
        vm.expectRevert(abi.encodeWithSelector(E_REJECTED.selector, uint8(0), typeIds[T_CHILD]));
        r.ledger.execute(a, b, c, "");
        // a child of a child, cold large documents (L test_cold_large_root_and_child_headers_accept)
        (a[0], b[0]) =
            _publish(T_CHILD, bytes.concat(abi.encode(r0, file, uint256(0)), new bytes(8096)));
        bytes32 large = _id(T_CHILD, b[0]);
        _exec("recipe publish large child", a, b);
        (a[0], b[0]) =
            _publish(T_CHILD, bytes.concat(abi.encode(large, file, uint256(0)), "grandchild"));
        _exec("recipe publish grandchild", a, b);
    }

    // ---- policy, notice ----------------------------------------------------------------------------------------

    function test_refuse_all_sunsets_a_type_with_the_nonce_intact() public {
        assertEq(r.registry.activatePolicy(typeIds[T_NAME], refuseAll), 2);
        Action[] memory a = new Action[](1);
        bytes[] memory b = new bytes[](1);
        (a[0], b[0]) = _name("sunset.txt");
        Native memory c = _ctx(a);
        (uint64 nonce,) = r.hot.nonceOf(p);
        vm.expectRevert(
            abi.encodeWithSelector(E_POLICY_REJECTED.selector, uint8(0), typeIds[T_NAME], uint16(2))
        );
        r.ledger.execute(a, b, c, "");
        (uint64 after_,) = r.hot.nonceOf(p);
        assertEq(after_, nonce);
    }

    function test_realm_notice_frozen_by_the_controller_principal() public {
        // address(this) is this Realm's controller, so its contract principal may publish frozen/migration notices
        Action[] memory a = new Action[](1);
        bytes[] memory b = new bytes[](1);
        (a[0], b[0]) =
            _publish(T_NOTICE, abi.encode(ClosureConstants.NOTICE_FROZEN, uint256(1), bytes("")));
        _exec("recipe realm-notice/1 frozen", a, b);
        // no notice principal at genesis: a successor notice is refused
        (a[0], b[0]) = _publish(
            T_NOTICE, abi.encode(ClosureConstants.NOTICE_SUCCESSOR, uint256(1), bytes(""))
        );
        Native memory c = _ctx(a);
        vm.expectRevert(abi.encodeWithSelector(E_REJECTED.selector, uint8(0), typeIds[T_NOTICE]));
        r.ledger.execute(a, b, c, "");
    }

    // ---- identity across Realms and chains ---------------------------------------------------------------------

    function test_type_ids_are_identical_across_realms_and_chains() public {
        bytes32[13] memory ids = typeIds;
        vm.chainId(11_155_111);
        Realm memory other = _realm(keccak256("files/realm-b"));
        assertTrue(other.hot.realmId() != r.hot.realmId());
        assertTrue(other.hot.realmOrigin() != r.hot.realmOrigin());
        // the rule instances are the same deterministic addresses; the descriptors and ids derive alike
        _deployProfile();
        for (uint8 t; t < TYPE_COUNT; ++t) {
            assertEq(typeIds[t], ids[t], "the same Type id on another chain and Realm");
        }
        _register(other);
        for (uint8 t; t < TYPE_COUNT; ++t) {
            assertEq(other.registry.typeInfo(ids[t]).mandatory, instances[t]);
            assertEq(r.registry.typeInfo(ids[t]).ruleId, other.registry.typeInfo(ids[t]).ruleId);
        }
        // and the other Realm runs the same recipe under the same ids
        bytes memory body = _dirBody(other.principal, keccak256("root"));
        Action[] memory a = new Action[](1);
        bytes[] memory b = new bytes[](1);
        (a[0], b[0]) = _publish(T_DIRECTORY, body);
        Native memory c;
        c.expectedPrincipal = other.principal;
        other.ledger.execute(a, b, c, "");
        (bytes32 t_,,,,) = other.hot.recordHeader(Keys.record(ids[T_DIRECTORY], body));
        assertEq(t_, ids[T_DIRECTORY]);
        Readiness memory rd = other.g.index.replayReadiness();
        assertTrue(rd.ready);
        assertEq(rd.units.length, 1);
        assertEq(rd.units[0].finalHook, address(validator), "one validator serves both Realms");
    }
}
