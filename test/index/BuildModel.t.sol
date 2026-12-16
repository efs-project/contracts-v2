// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {BuildAsOfBase} from "./BuildAsOf.t.sol";
import {ListModel} from "../harness/ListModel.sol";
import {BuildSteps} from "../harness/BuildSteps.sol";
import {IGeneration1} from "../harness/IndexDeploy.sol";
import {IndexDeployer} from "../../src/control/IndexDeployer.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {Action, ActionKind, Purpose} from "../../src/interfaces/Actions.sol";
import {IPostingStore} from "../../src/interfaces/IPostingStore.sol";
import {IBitmapStore} from "../../src/interfaces/IBitmapStore.sol";

/// The histories, the builds over them and the comparison, for `BuildModelTest` and `BuildBound.t.sol`.
abstract contract BuildModelBase is BuildAsOfBase, ListModel {
    uint256 internal constant TOPICS = 9;

    struct Candidate {
        IndexDeployer deployer;
        IGeneration1 ix;
        IPostingStore posting;
        IBitmapStore bitmap;
        bool postingFresh;
        bool bitmapFresh;
        string name;
    }

    Candidate[] internal builds;
    Action[] internal pathActions; // the registrations of the late paths, one at a time
    bytes[] internal pathBodies;
    uint256 internal pathNext;
    bytes32[] internal subjects; // the topics statements are made under, registered or not yet
    bytes32[] internal published; // every record id a REUSE may name
    uint8[] internal bodyType; // and the bodies a PUBLISH may repeat
    bytes[] internal bodies;
    bytes32[] internal bytesIds;
    bytes32[] internal rootIds;
    mapping(bytes32 binding => uint64) internal revisionOf;
    mapping(bytes32 binding => uint8) internal stateOf; // 0 unset, 1 bound, 2 masked, 3 released
    mapping(uint256 admission => bool) internal gone;
    mapping(bytes32 record => uint256) internal live; // occurrences not withdrawn
    uint256 internal seed;
    uint256[18] internal drawn; // how often each shape was sent, so that a run that exercised nothing cannot pass

    function setUp() public virtual override {
        super.setUp();
        shapes[typeIds[T_CHILD]] = Shape(1, 0);
        shapes[typeIds[T_CONTENT]] = Shape(1, 5);
        shapes[typeIds[T_TOPIC]] = Shape(2, 0);
        for (uint8 t; t < TYPE_COUNT; ++t) {
            assertEq(
                r.registry.typeInfo(typeIds[t]).refCount,
                t == T_ROOT || t == T_DIRECTORY || t == T_NAME || t == T_BYTES || t == T_TOPIC_WORD
                    || t == T_TEXT || t == T_NOTICE
                    ? 0
                    : r.registry.typeInfo(typeIds[t]).refCount,
                "a Type without references"
            );
        }
        assertEq(r.registry.typeInfo(typeIds[T_CHILD]).refCount, 1);
        assertEq(r.registry.typeInfo(typeIds[T_CONTENT]).refCount, 1);
        assertEq(r.registry.typeInfo(typeIds[T_TOPIC]).refCount, 2);
        modelTopic = typeIds[T_TOPIC];
        modelWord = typeIds[T_TOPIC_WORD];
        delete journal;
        _realmV();
        (uint64 admissions,,,) = r.hot.counts();
        assertEq(journal.length, admissions, "the journal starts at the Realm's first admission");
        for (uint256 i; i < things.length; ++i) {
            things[i] = Keys.subject(p, keccak256(abi.encode("lists/thing", i))); // this Realm's own
        }
        // what later records refer to: four payloads and the first version of four files
        Action[] memory x = new Action[](8);
        bytes[] memory y = new bytes[](8);
        for (uint256 i; i < 4; ++i) {
            (x[i], y[i]) = _newRecord(T_BYTES, bytes.concat(sha256(_payload(i)), _payload(i)));
            bytesIds.push(_id(T_BYTES, y[i]));
            (x[4 + i], y[4 + i]) =
                _newRecord(T_ROOT, bytes.concat(abi.encode(things[i], uint256(0)), "v1"));
            rootIds.push(_id(T_ROOT, y[4 + i]));
        }
        _execAs(address(this), x, y);
        // two paths whose first three levels are shared (6 and 4 topics deep); nothing of them is registered yet
        bytes[] memory w = _words("late", 6);
        _queue(w);
        for (uint256 i; i < 6; ++i) {
            subjects.push(_prefixes(w)[i]);
        }
        bytes[] memory v = new bytes[](4);
        for (uint256 i; i < 4; ++i) {
            v[i] = i < 3 ? w[i] : bytes("elsewhere");
        }
        _queue(v);
        subjects.push(_prefixes(v)[3]);
        subjects.push(bytes32(uint256(uint160(alice)))); // a home
        subjects.push(keccak256("a subject nobody ever registers"));
        assertEq(subjects.length, TOPICS);
    }

    function _payload(uint256 k) internal pure returns (bytes memory) {
        return bytes(string.concat("payload ", vm.toString(k)));
    }

    function _queue(bytes[] memory w) internal {
        (Action[] memory a, bytes[] memory b,) = EfsTopics.registerPath(_topicTypes(), w);
        for (uint256 i; i < a.length; ++i) {
            pathActions.push(a[i]);
            pathBodies.push(b[i]);
        }
    }

    function _admitted(address author, Action[] memory a, bytes[] memory b)
        internal
        virtual
        override
    {
        _journal(_pid(author), a, b);
    }

    // ---- random publications ------------------------------------------------------------------------------------

    function _draw(uint256 n) internal returns (uint256) {
        seed = uint256(keccak256(abi.encode(seed)));
        return (seed >> 8) % n;
    }

    function _publication() internal {
        address who = authors[_draw(authors.length)];
        uint256 n = 1 + _draw(9);
        uint256 before = journal.length;
        Action[] memory a = new Action[](n);
        bytes[] memory b = new bytes[](n);
        for (uint256 i; i < n; ++i) {
            (a[i], b[i]) = _leaf(_pid(who), before, i);
        }
        _execAs(who, a, b);
    }

    function _leaf(bytes32 who, uint256 before, uint256 i)
        internal
        returns (Action memory a, bytes memory b)
    {
        uint256 shape = _draw(18);
        if (shape == 0) {
            return _newRecord(T_NAME, bytes(string.concat("n", vm.toString(_draw(1e9)))));
        }
        uint256 j = _draw(published.length);
        if (shape == 1) {
            ++drawn[1];
            ++live[published[j]];
            return _publish(bodyType[j], bodies[j]);
        }
        if (shape == 2 && live[published[j]] != 0) {
            ++drawn[2];
            ++live[published[j]];
            a.kind = ActionKind.REUSE;
            a.typeId = typeIds[bodyType[j]];
            a.bodyHashOrRecordId = published[j];
            return (a, b);
        }
        if (shape == 3) {
            (bool found, uint256 admission) = _withdrawable(who, before);
            if (found) {
                ++drawn[3];
                gone[admission] = true;
                --live[journal[admission - 1].record];
                a.kind = ActionKind.WITHDRAW;
                a.target = bytes32(admission);
                return (a, b);
            }
        }
        if (shape == 4) {
            ++drawn[4];
            return (_create(keccak256(abi.encode("model/create", before, i))), b);
        }
        if (shape <= 6 && pathNext < pathActions.length) {
            ++drawn[5];
            (a, b) = (pathActions[pathNext], pathBodies[pathNext]);
            ++live[Keys.recordFromHash(a.typeId, a.bodyHashOrRecordId)];
            ++pathNext;
            return (a, b);
        }
        if (shape == 7) {
            ++drawn[7];
            uint256 k = _draw(4);
            if (_draw(2) == 0) {
                // a reference and a digest; two media types, so two records may share one digest
                bytes memory media = _draw(2) == 0 ? bytes("text/plain") : bytes("text/html");
                return _newRecord(
                    T_CONTENT,
                    EfsFiles.contentBody(
                        bytesIds[k], 0, _payload(k).length, sha256(_payload(k)), media
                    )
                );
            }
            return _newRecord(
                T_CHILD,
                bytes.concat(abi.encode(rootIds[k], things[k], uint256(0)), _payload(_draw(9)))
            );
        }
        if (shape == 8) return (_statement(who, Purpose.HEAD, things[_draw(4)], 0), b);
        if (shape == 9) {
            return
                (_statement(who, Purpose.FOLDER, subjects[7], keccak256(abi.encode(_draw(3)))), b);
        }
        if (shape == 10) {
            return (_statement(who, Purpose.CHILD_MARK, subjects[_draw(3)], subjects[3]), b);
        }
        if (shape == 11) return (_statement(who, Purpose.SAME, subjects[0], things[_draw(2)]), b);
        return (_statement(who, Purpose.TAG, subjects[_draw(TOPICS)], things[_draw(5)]), b);
    }

    function _newRecord(uint8 t, bytes memory body)
        internal
        returns (Action memory a, bytes memory)
    {
        ++drawn[0];
        ++live[_id(t, body)];
        published.push(_id(t, body));
        bodyType.push(t);
        bodies.push(body);
        return _publish(t, body);
    }

    function _withdrawable(bytes32 who, uint256 before) internal returns (bool, uint256) {
        uint256 from = _draw(before);
        for (uint256 i; i < before; ++i) {
            uint256 j = (from + i) % before;
            uint8 kind = journal[j].kind;
            if (kind != ActionKind.PUBLISH && kind != ActionKind.REUSE) continue;
            if (journal[j].who != who || gone[j + 1]) continue;
            // the last live occurrence of a record that later ones name stays: a reference to a dead record is refused
            if (live[journal[j].record] <= 1 && _named(journal[j].typeId)) continue;
            return (true, j + 1);
        }
        return (false, 0);
    }

    function _named(bytes32 t) internal view returns (bool) {
        if (t == modelTopic || t == modelWord) return pathNext < pathActions.length;
        return t == 0 || t == typeIds[T_BYTES] || t == typeIds[T_ROOT] || t == typeIds[T_DIRECTORY];
    }

    /// The next statement of `who` at a coordinate: yes (to one of two targets), no, or a release, whatever the head
    /// says now; several statements at one coordinate may share a publication.
    function _statement(bytes32 who, bytes32 purpose, bytes32 subject, bytes32 role)
        internal
        returns (Action memory)
    {
        bytes32 binding = Keys.binding(who, Keys.position(purpose, subject, role));
        uint8 state = stateOf[binding];
        uint64 revision = revisionOf[binding]++;
        uint256 choice = _draw(5);
        if (choice == 0 && (state == 1 || state == 2)) {
            ++drawn[10];
            stateOf[binding] = 3;
            return EfsFiles.release(purpose, subject, role, revision);
        }
        if (choice <= 2) {
            ++drawn[state == 0 ? 11 : 12];
            stateOf[binding] = 2;
            return EfsFiles.unbind(purpose, subject, role, revision);
        }
        ++drawn[state == 0 ? 13 : state == 1 ? 14 : 15];
        stateOf[binding] = 1;
        return _bind(purpose, subject, role, things[6 + _draw(2)], revision);
    }

    // ---- the builds ---------------------------------------------------------------------------------------------

    function _candidate(bool postingFresh, bool bitmapFresh, string memory name) internal {
        (IndexDeployer d, IGeneration1 ix) = _generation(
            postingFresh ? address(0) : address(r.g.posting),
            bitmapFresh ? address(0) : address(r.g.bitmap)
        );
        builds.push(
            Candidate(
                d,
                ix,
                IPostingStore(d.postingStore()),
                IBitmapStore(d.bitmapStore()),
                postingFresh,
                bitmapFresh,
                name
            )
        );
    }

    function _candidates() internal {
        _candidate(true, true, "both fresh");
        _candidate(true, false, "posting fresh");
        _candidate(false, true, "bitmap fresh");
    }

    function _assertEverything() internal returns (uint256 lists, uint256 entries) {
        _evaluate();
        (lists, entries) = _assertModel(
            IPostingStore(address(r.g.posting)), IBitmapStore(address(r.g.bitmap)), "live"
        );
        for (uint256 i; i < builds.length; ++i) {
            _assertModel(builds[i].posting, builds[i].bitmap, builds[i].name);
        }
    }

    function _assertEverythingOf(Candidate memory c) internal returns (uint256, uint256) {
        _evaluate();
        return _assertModel(c.posting, c.bitmap, c.name);
    }
}

/// @notice Rebuilt lists against an account of their own (`ListModel`: the family table applied to the actions sent),
///         list by list and slot by slot, for every choice of fresh and carried stores, with random histories, random
///         stops and publications admitted while a build is stopped. Realm V of `BuildAsOf`: the topic lists are live and
///         no law refuses a statement, so a subject may be tagged before it is registered, in the same publication or
///         long before. Every publication carries several actions of one author, of every kind; a topic path is
///         registered one record at a time between them; places and ancestors are shared by every author.
contract BuildModelTest is BuildModelBase {
    /// forge-config: default.fuzz.runs = 8
    /// forge-config: ci.fuzz.runs = 40
    function testFuzz_every_list_is_what_the_actions_say(uint256 s) public {
        seed = s;
        uint256 early = _draw(10);
        for (uint256 i; i < early; ++i) {
            _publication();
        }
        _candidates();
        // history grows while the three builds stop and go, mostly inside a publication
        uint256 stopped;
        for (uint256 i; i < 40; ++i) {
            _publication();
            for (uint256 j; j < builds.length; ++j) {
                if (_draw(3) == 0) continue;
                builds[j].ix.buildUnits(uint32(1 + _draw(12)));
                (,, bool gapped) = builds[j].ix.progress();
                if (gapped) ++stopped;
            }
        }
        assertGt(stopped, 0, "a publication landed while a build was stopped inside another");
        for (uint256 j; j < builds.length; ++j) {
            BuildSteps.all(builds[j].ix, uint32(1 + _draw(4)));
        }
        (uint256 lists, uint256 entries) = _assertEverything();
        assertGt(lists, 100);
        assertGt(entries, 300);
        // the whole history again, in one call each: the same lists
        delete builds;
        _candidates();
        for (uint256 j; j < builds.length; ++j) {
            builds[j].ix.buildUnits(type(uint32).max);
        }
        _assertEverything();
    }

    /// One long fixed history, every possible stop taken, and the other direction of the comparison: no slot outside the
    /// model's lists was written. Then the first live publication folds on top of each rebuilt pair.
    function test_every_stop_writes_the_listed_slots_and_no_other() public {
        seed = 27;
        for (uint256 i; i < 70; ++i) {
            _publication();
        }
        assertEq(pathNext, pathActions.length, "both paths are registered");
        uint8[11] memory need = [0, 1, 2, 3, 4, 5, 7, 10, 11, 12, 13];
        for (uint256 i; i < need.length; ++i) {
            assertGt(drawn[need[i]], 2, string.concat("shape ", vm.toString(uint256(need[i]))));
        }
        assertGt(drawn[14], 2, "re-binds");
        assertGt(drawn[15], 2, "restores");
        _candidates();
        uint256 snap = vm.snapshotState();
        for (uint256 j; j < builds.length; ++j) {
            Candidate memory c = builds[j];
            vm.record();
            uint256 calls = BuildSteps.all(c.ix, 1);
            (, bytes32[] memory pw) = vm.accesses(address(c.posting));
            (, bytes32[] memory bw) = vm.accesses(address(c.bitmap));
            // a unit per leaf, and more for the walks, which only a fresh posting store needs
            if (c.postingFresh) assertGt(calls, journal.length + 100);
            else assertEq(calls, journal.length);
            (uint256 lists, uint256 entries) = _assertEverythingOf(c);
            // a store's writer ranges: the array's length and its one range
            _assertOnlyListed(pw, c.postingFresh ? 2 : 0, string.concat(c.name, ", posting"));
            _assertOnlyListed(bw, c.bitmapFresh ? 2 : 0, string.concat(c.name, ", bitmap"));
            if (!c.postingFresh) assertEq(pw.length, 0, "a carried posting store is not written");
            if (!c.bitmapFresh) assertEq(bw.length, 0, "a carried bitmap store is not written");
            emit log_named_uint(string.concat(c.name, ": calls"), calls);
            emit log_named_uint(string.concat(c.name, ": lists"), lists);
            emit log_named_uint(string.concat(c.name, ": entries"), entries);
            // activated, then folding live
            this.activateNow(address(c.ix));
            for (uint256 i; i < 12; ++i) {
                _publication();
            }
            _assertEverythingOf(c);
            vm.revertToState(snap);
        }
    }
}
