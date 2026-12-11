// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Vm} from "forge-std/Vm.sol";
import {FilesRecipesBase} from "./FilesRecipesBase.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {
    Action,
    ActionKind,
    Capability,
    Native,
    PostingKey,
    Purpose,
    ReadSet,
    ScopeKey
} from "../../src/interfaces/Actions.sol";
import {ILedgerCommitments} from "../../src/interfaces/ILedgerCommitments.sol";
import {Layout} from "../../src/core/layout/Layout.sol";
import {IRealmIndex} from "../../src/interfaces/IRealmIndex.sol";

/// @notice The measurements behind `gas/model.json` (`tools/gas-model.mjs`): a per-action gas model for the SDK's
///         write planner. Every measured publication runs on the native lane through `FilesRecipesBase._exec`
///         (label `model <key>`, logging `gas`, `frame gas` and, under amsterdam, `frame state gas`) by a principal
///         that has written before (the setUp publications), except the first-write pair. Before each measured
///         `execute` every account the setUp touched is cooled (`vm.cool`), so each publication pays the cold
///         access costs of a transaction of its own; refunds (EIP-3529) are not applied, as in any frame
///         measurement. A marginal cost is `k2 − k1` of two publications of the same shape with distinct bodies;
///         `2·k1 − k2` is the fixed cost the shape implies. The `validate` publications are composites the script
///         predicts and never fits.
///
///         Every measured publication is also run once, from the same state and cooled the same way, with the index's
///         two callbacks answered by `vm.mockCall` (the acknowledgement word, no work): `<label> kernel frame gas` is
///         then the kernel's own execution gas with the callbacks removed (it still pays each callback's dispatch,
///         encoding and CALL, so it errs high by about 2k per action). It feeds `floor.<schedule>.kernel` in
///         `gas/model.json`, the kernel share the planning rule adds to the floor (design §10.4). The state is
///         reverted after that run, so the measured publication starts from the same state.
contract GasModelTest is FilesRecipesBase {
    uint256 internal constant N_SUBJECTS = 40;
    uint256 internal constant N_CHUNKS = 40;
    uint256 internal constant N_NAMES = 15;
    bytes32 internal TOPIC; // the word page "gas-model", registered by `_tagged` (a first tag needs a topic)

    address[] internal cold; // every account setUp touched (cooled before each measured execute)
    address internal sender; // the caller of the next measured execute (address(this) when zero)

    bytes32[N_SUBJECTS] internal s; // CREATE subjects of p
    bytes32[N_CHUNKS] internal c; // files-bytes/1 records, 64-byte bodies (32-byte payloads)
    bytes32[N_CHUNKS] internal cDigest; // their sha256 (word 0)
    bytes32 internal sentinel; // the empty files-bytes/1 record
    bytes32[3] internal sp; // files-span/1 records over c[30..36)
    bytes32[6] internal desc; // files-content/1 carrier 0 over c[34..40)
    bytes32 internal d1; // a folder of p (salt "d" 0)
    bytes32 internal d2; // a second folder of p (salt "d" 4)
    bytes32[3] internal dt; // folders of p (salts "d" 1..4), FOLDER targets
    bytes32[17] internal roots; // files-root/1 form 0 of s[5..17) at roots[5..17)
    bytes32[11] internal kids; // files-child/1 of roots[8..11) at kids[8..11) (HEAD rebind targets)

    // ---- setup ----------------------------------------------------------------------------------------------------

    /// b0 `NATIVE_GUARD` (design §5.1) is ON: the Realm the model describes is the fixture's live set (revision 2 with
    /// b0, tools/deploy-plan.mjs G20b), and section 11 measures guarded publications against unguarded ones in it.
    function _capabilities() internal pure override returns (uint16) {
        return Capability.NATIVE_GUARD;
    }

    function setUp() public override {
        filesTypesOnly = true; // the Topics Types are registered inside the rows that use them
        super.setUp();
        // the deployed Realm by name, then every account the setUp publications touch (recording the deployments
        // too would return their code and exhaust memory under the amsterdam cap)
        for (uint256 i; i < 10; ++i) {
            _remember(instances[i]);
        }
        _remember(refuseAll);
        _remember(address(validator));
        _remember(address(r.k.ingress));
        _remember(address(r.k.applyDelegate));
        _remember(address(r.k.control));
        _remember(address(r.k.implementation));
        _remember(r.k.proxy);
        _remember(address(r.g.posting));
        _remember(address(r.g.bitmap));
        _remember(address(r.g.index));
        _remember(address(r.store));
        _remember(address(r.registryImpl));
        _remember(address(r.registry));
        vm.startStateDiffRecording();
        _prepare();
        Vm.AccountAccess[] memory acc = vm.stopAndReturnStateDiff();
        for (uint256 i; i < acc.length; ++i) {
            _remember(acc[i].account);
            _remember(acc[i].accessor);
        }
    }

    function _remember(address a) internal {
        if (uint160(a) < 0x100 || a == address(vm) || a == address(this)) return;
        for (uint256 i; i < cold.length; ++i) {
            if (cold[i] == a) return;
        }
        cold.push(a);
    }

    function _beforeExecute() internal override {
        for (uint256 i; i < cold.length; ++i) {
            vm.cool(cold[i]);
        }
        if (sender != address(0)) vm.prank(sender, sender); // an EOA caller is its own origin
    }

    /// The kernel's own share of the publication about to be measured (see the contract NatSpec).
    function _beforeMeasure(
        string memory label,
        Action[] memory a,
        bytes[] memory b,
        Native memory c
    ) internal override {
        _listFacts(label, a, b);
        uint256 snap = vm.snapshotState();
        address index = address(r.g.index);
        vm.mockCall(
            index,
            abi.encodeWithSelector(IRealmIndex.onAdmission.selector),
            abi.encode(IRealmIndex.onAdmission.selector)
        );
        vm.mockCall(
            index,
            abi.encodeWithSelector(IRealmIndex.afterPublication.selector),
            abi.encode(IRealmIndex.afterPublication.selector)
        );
        _beforeExecute();
        r.ledger.execute(a, b, c, "");
        emit log_named_uint(
            string.concat(label, " kernel frame gas"), vm.lastFrameGas().gasTotalUsed
        );
        vm.clearMockedCalls();
        vm.revertToStateAndDelete(snap);
    }

    // ---- the list facts of a measured publication ------------------------------------------------------------------
    // Every row of the model that appends to a list is measured with the list in use and the append inside a word
    // (section "lists" below measures what an empty list and a new word cost beyond that). Before each measured
    // publication this reads, from the chain as the publication finds it, how many of its appends land on an empty
    // list and how many open a word, and logs the four counts ("<label> lists ownNew" and so on, only when not
    // zero). tools/gas-model.mjs takes the list terms of these counts off every measurement before it fits a
    // constant, so a constant never holds a list word whatever state its row's lists were in, and adds them to a
    // composite's prediction. A planner computes the same counts from reads (tools/RELEASE.md, "Lists").
    //
    // Counted: for a first TAG, FOLDER or folder-mark statement (the author's head UNSET), the author's own list at
    // the place and, when the statement files there (a fresh position, or a first yes), the place's shared list;
    // for a first TAG statement also a roll-up list (the author's and the shared one at each proper ancestor) whose
    // append opens a word (a roll-up on an empty list is `tagLevel.mineNew` / `sharedNew`, not counted here); for
    // every PUBLISH and REUSE the author's record list and the Type's, for a new record also the Type's list of
    // distinct records, and for a new topic/1 record the two lists of its references (the parent's children, the
    // word's paths). Not counted, and so inside the rows: the lists a position or a tagged thing owns (its authors,
    // the places of a role: new in the rows that state a fresh position, in use in the second-author rows), the
    // reference lists of every other Type, a repeated record's own list, the digest lists.

    struct ListFacts {
        uint256 ownNew;
        uint256 ownOpen;
        uint256 postingNew;
        uint256 postingOpen;
        bytes32[] seen; // the lists (and heads, and records) this publication has touched so far
        uint256[] plus; // how many times each
        uint256 n;
    }

    /// The index of `key` in `f.seen`, appended when absent.
    function _touched(ListFacts memory f, bytes32 key) internal pure returns (uint256 at) {
        for (at = 0; at < f.n; ++at) {
            if (f.seen[at] == key) return at;
        }
        if (f.n == f.seen.length) {
            bytes32[] memory seen = new bytes32[](2 * f.n + 16);
            uint256[] memory plus = new uint256[](2 * f.n + 16);
            for (uint256 i; i < f.n; ++i) {
                (seen[i], plus[i]) = (f.seen[i], f.plus[i]);
            }
            (f.seen, f.plus) = (seen, plus);
        }
        f.seen[f.n++] = key;
    }

    /// One append to a posting list. `how`: 0 not counted, 1 counted, 2 a roll-up (only a new word is counted).
    function _postingAppend(ListFacts memory f, bytes32 key, uint256 how) internal view {
        (uint64 c,,,) = r.g.posting.postingHead(PostingKey.wrap(key));
        uint256 at = _touched(f, key); // before `f.plus` is read: it may grow the arrays
        uint256 have = c + f.plus[at]++;
        if (how == 0) return;
        if (have == 0) {
            if (how == 1) f.postingNew++;
        } else if (have == 1 || have % 5 == 0) {
            f.postingOpen++;
        }
    }

    /// One append to the author's own list at a place (the bitmap store: entry 0 in the head, then five a word).
    function _ownAppend(ListFacts memory f, bytes32 purpose, bytes32 subject) internal view {
        bytes32 key = Keys.scope(p, purpose, subject);
        (uint64 c,,,,,) = r.g.bitmap.scopeHead(ScopeKey.wrap(key));
        uint256 at = _touched(f, key);
        uint256 have = c + f.plus[at]++;
        if (have == 0) f.ownNew++;
        else if (have % 5 == 1) f.ownOpen++;
    }

    /// The parent of topic `cur` as action `upTo` of the publication will find it: on the chain, or registered by an
    /// earlier action of the same publication. `has` is false for a root word, a home and anything else.
    function _parentOf(bytes32 cur, Action[] memory a, bytes[] memory b, uint256 upTo)
        internal
        view
        returns (bool has, bytes32 parent)
    {
        (bytes32 t, uint64 first,,,) = r.hot.recordHeader(cur);
        if (first != 0) return (t == typeIds[T_TOPIC], r.hot.bodyWord(cur, 0));
        for (uint256 j; j < upTo; ++j) {
            if (a[j].kind != ActionKind.PUBLISH || a[j].typeId != typeIds[T_TOPIC]) continue;
            if (Keys.record(a[j].typeId, b[j]) != cur) continue;
            (parent,) = abi.decode(b[j], (bytes32, bytes32));
            return (true, parent);
        }
    }

    function _listFacts(string memory label, Action[] memory a, bytes[] memory b) internal {
        ListFacts memory f;
        for (uint256 i; i < a.length; ++i) {
            Action memory x = a[i];
            if (x.kind == ActionKind.PUBLISH || x.kind == ActionKind.REUSE) {
                // a REUSE names its record; a PUBLISH its Type and body
                bytes32 id =
                    x.kind == ActionKind.REUSE ? x.bodyHashOrRecordId : Keys.record(x.typeId, b[i]);
                (bytes32 t, uint64 first,,,) = r.hot.recordHeader(id);
                if (first == 0) t = x.typeId;
                uint256 at = _touched(f, keccak256(abi.encode("record", id)));
                bool fresh = f.plus[at]++ == 0 && first == 0;
                _postingAppend(f, Keys.posting(bytes32(0), 4, 0, p), 1); // the author's records
                _postingAppend(f, Keys.posting(t, 1, 0, bytes32(0)), 1); // the Type's records
                if (!fresh) continue;
                _postingAppend(f, Keys.posting(t, 13, 0, bytes32(0)), 1); // the Type's distinct records
                if (_topicsRegistered && t == typeIds[T_TOPIC]) {
                    (bytes32 parent, bytes32 page) = abi.decode(b[i], (bytes32, bytes32));
                    _postingAppend(f, Keys.posting(t, 11, 0, parent), 1); // the parent's children
                    _postingAppend(f, Keys.posting(t, 11, 1, page), 1); // the word's paths
                }
            } else if (x.kind == ActionKind.BIND || x.kind == ActionKind.UNBIND) {
                bool tag = x.purpose == Purpose.TAG;
                if (!tag && x.purpose != Purpose.FOLDER && x.purpose != Purpose.CHILD_MARK) {
                    continue;
                }
                bytes32 position = Keys.position(x.purpose, x.subject, x.role);
                bytes32 head = Keys.binding(p, position);
                (uint8 state,,) = _head(head);
                uint256 at = _touched(f, head);
                if (f.plus[at]++ != 0 || state != 0) continue; // not the author's first statement
                (uint64 authors,,,) =
                    r.g.posting.postingHead(PostingKey.wrap(Keys.positionAuthorsList(position)));
                bool files = authors == 0 || x.kind == ActionKind.BIND;
                _ownAppend(f, x.purpose, x.subject);
                if (files) _postingAppend(f, Keys.placeList(x.purpose, x.subject), 1);
                if (!tag) continue;
                bytes32 cur = x.subject;
                while (true) {
                    (bool has, bytes32 parent) = _parentOf(cur, a, b, i);
                    if (!has) break;
                    cur = parent;
                    _postingAppend(f, Keys.scopeBelowList(p, Purpose.TAG, cur), 2);
                    if (files) _postingAppend(f, Keys.placeBelowList(Purpose.TAG, cur), 2);
                }
            }
        }
        if (f.ownNew != 0) emit log_named_uint(string.concat(label, " lists ownNew"), f.ownNew);
        if (f.ownOpen != 0) emit log_named_uint(string.concat(label, " lists ownOpen"), f.ownOpen);
        if (f.postingNew != 0) {
            emit log_named_uint(string.concat(label, " lists postingNew"), f.postingNew);
        }
        if (f.postingOpen != 0) {
            emit log_named_uint(string.concat(label, " lists postingOpen"), f.postingOpen);
        }
    }

    /// Unmeasured publication of `p`.
    function _do(Action[] memory a, bytes[] memory b) internal {
        r.ledger.execute(a, b, _ctx(a), "");
    }

    function _salt(string memory tag, uint256 i) internal pure returns (bytes32) {
        return keccak256(abi.encode("gas-model", tag, i));
    }

    function _payload(uint256 n, bytes32 seed) internal pure returns (bytes memory out) {
        out = new bytes(n);
        for (uint256 i; i < n; i += 32) {
            bytes32 w = keccak256(abi.encode(seed, i));
            if (n - i < 32) w &= bytes32(~(type(uint256).max >> ((n - i) * 8)));
            assembly ("memory-safe") {
                mstore(add(add(out, 32), i), w)
            }
        }
    }

    /// A valid `files-name/3` name of exactly `len` bytes (3 ≤ len ≤ 255), distinct per `i` (< 26^3).
    function _nm(uint256 i, uint256 len) internal pure returns (bytes memory n) {
        n = new bytes(len);
        for (uint256 j; j < len; ++j) {
            n[j] = "n";
        }
        n[len - 3] = bytes1(uint8(97 + (i / 676) % 26));
        n[len - 2] = bytes1(uint8(97 + (i / 26) % 26));
        n[len - 1] = bytes1(uint8(97 + i % 26));
    }

    function _bindName(uint256 i) internal pure returns (bytes memory) {
        return _nm(i, 12);
    }

    function _prepare() internal {
        // P1: CREATE s[0..40)
        Action[] memory a = new Action[](N_SUBJECTS);
        bytes[] memory b = new bytes[](N_SUBJECTS);
        for (uint256 i; i < N_SUBJECTS; ++i) {
            a[i] = _create(_salt("s", i));
            s[i] = Keys.subject(p, _salt("s", i));
        }
        _do(a, b);
        // P2: 40 chunks + the empty sentinel
        a = new Action[](N_CHUNKS + 1);
        b = new bytes[](N_CHUNKS + 1);
        for (uint256 i; i < N_CHUNKS; ++i) {
            bytes memory payload = _payload(32, _salt("c", i));
            cDigest[i] = sha256(payload);
            (a[i], b[i]) = _publish(T_BYTES, EfsFiles.bytesBody(payload));
            c[i] = _id(T_BYTES, b[i]);
        }
        (a[N_CHUNKS], b[N_CHUNKS]) = _publish(T_BYTES, EfsFiles.bytesBody(""));
        sentinel = _id(T_BYTES, b[N_CHUNKS]);
        _do(a, b);
        // P3: 3 spans, 6 carrier-0 descriptors, 5 directories
        a = new Action[](14);
        b = new bytes[](14);
        for (uint256 i; i < 3; ++i) {
            (a[i], b[i]) = _publish(T_SPAN, EfsFiles.spanBody(c[30 + 2 * i], c[31 + 2 * i], 64));
            sp[i] = _id(T_SPAN, b[i]);
        }
        for (uint256 i; i < 6; ++i) {
            (a[3 + i], b[3 + i]) =
                _publish(T_CONTENT, EfsFiles.contentBody(c[34 + i], 0, 32, cDigest[34 + i], ""));
            desc[i] = _id(T_CONTENT, b[3 + i]);
        }
        (a[9], b[9]) = _publish(T_DIRECTORY, EfsFiles.directoryBody(p, _salt("d", 0)));
        d1 = _id(T_DIRECTORY, b[9]);
        for (uint256 i; i < 3; ++i) {
            (a[10 + i], b[10 + i]) =
                _publish(T_DIRECTORY, EfsFiles.directoryBody(p, _salt("d", 1 + i)));
            dt[i] = _id(T_DIRECTORY, b[10 + i]);
        }
        (a[13], b[13]) = _publish(T_DIRECTORY, EfsFiles.directoryBody(p, _salt("d", 4)));
        d2 = _id(T_DIRECTORY, b[13]);
        _do(a, b);
        // P4: 15 bind names, roots of s[5..17)
        a = new Action[](N_NAMES + 12);
        b = new bytes[](N_NAMES + 12);
        for (uint256 i; i < N_NAMES; ++i) {
            (a[i], b[i]) = _name(_bindName(i));
        }
        for (uint256 i = 5; i < 17; ++i) {
            (a[N_NAMES + i - 5], b[N_NAMES + i - 5]) =
                _publish(T_ROOT, EfsFiles.rootBody(s[i], "setup v1"));
            roots[i] = _id(T_ROOT, b[N_NAMES + i - 5]);
        }
        _do(a, b);
        // P5: HEAD of s[8..11) + their children; FOLDER binds in d1 for rebind (names 6..9), unbind (9..12) and
        //     release (12..15), targets s[29..32)
        a = new Action[](15);
        b = new bytes[](15);
        for (uint256 i; i < 3; ++i) {
            a[i] = _bind(Purpose.HEAD, s[8 + i], 0, roots[8 + i], 0);
            (a[3 + i], b[3 + i]) =
                _publish(T_CHILD, EfsFiles.childBody(roots[8 + i], s[8 + i], "setup v2"));
            kids[8 + i] = _id(T_CHILD, b[3 + i]);
        }
        for (uint256 i; i < 9; ++i) {
            a[6 + i] = _bind(Purpose.FOLDER, d1, keccak256(_bindName(6 + i)), s[29 + i % 3], 0);
        }
        _do(a, b);
    }

    // ---- k = 1 and k = 2 of one shape ------------------------------------------------------------------------------

    function _pair(
        string memory key,
        Action[] memory a1,
        bytes[] memory b1,
        Action[] memory a2,
        bytes[] memory b2
    ) internal {
        _exec(string.concat("model ", key, " k1"), a1, b1);
        _exec(string.concat("model ", key, " k2"), a2, b2);
    }

    function _one(Action memory x, bytes memory y)
        internal
        pure
        returns (Action[] memory a, bytes[] memory b)
    {
        a = new Action[](1);
        b = new bytes[](1);
        a[0] = x;
        b[0] = y;
    }

    function _two(Action memory x, bytes memory xb, Action memory y, bytes memory yb)
        internal
        pure
        returns (Action[] memory a, bytes[] memory b)
    {
        a = new Action[](2);
        b = new bytes[](2);
        a[0] = x;
        b[0] = xb;
        a[1] = y;
        b[1] = yb;
    }

    /// Three distinct bodies of one Type: k1 publishes the first, k2 the other two.
    function _publishPair(string memory key, uint8 t, bytes[3] memory bodies) internal {
        (Action memory x0, bytes memory y0) = _publish(t, bodies[0]);
        (Action memory x1, bytes memory y1) = _publish(t, bodies[1]);
        (Action memory x2, bytes memory y2) = _publish(t, bodies[2]);
        (Action[] memory a1, bytes[] memory b1) = _one(x0, y0);
        (Action[] memory a2, bytes[] memory b2) = _two(x1, y1, x2, y2);
        _pair(key, a1, b1, a2, b2);
    }

    /// Three actions without bodies: k1 executes the first, k2 the other two.
    function _actionPair(string memory key, Action[3] memory x) internal {
        (Action[] memory a1, bytes[] memory b1) = _one(x[0], "");
        (Action[] memory a2, bytes[] memory b2) = _two(x[1], "", x[2], "");
        _pair(key, a1, b1, a2, b2);
    }

    // ---- 1. new PUBLISH by Type --------------------------------------------------------------------------------------

    function _bytesPair(uint256 n) internal {
        bytes[3] memory bodies;
        for (uint256 i; i < 3; ++i) {
            bodies[i] =
                EfsFiles.bytesBody(_payload(n - 32, _salt(string.concat("b", vm.toString(n)), i)));
            assertEq(bodies[i].length, n);
        }
        _publishPair(string.concat("pub bytes ", vm.toString(n)), T_BYTES, bodies);
    }

    function test_model_publish_bytes_64() public {
        _bytesPair(64);
    }

    /// 100 and 1,000 bytes are not word multiples: with them the per-word and per-byte slopes are separable
    /// (on 64/1,024/4,096/8,192 alone `ceil(n/32) = n/32` and the two terms are collinear).
    function test_model_publish_bytes_100() public {
        _bytesPair(100);
    }

    function test_model_publish_bytes_1000() public {
        _bytesPair(1000);
    }

    function test_model_publish_bytes_1024() public {
        _bytesPair(1024);
    }

    function test_model_publish_bytes_4096() public {
        _bytesPair(4096);
    }

    function test_model_publish_bytes_8192() public {
        _bytesPair(8192);
    }

    function test_model_publish_span() public {
        bytes[3] memory bodies;
        for (uint256 i; i < 3; ++i) {
            bodies[i] = EfsFiles.spanBody(c[2 * i], c[2 * i + 1], 64);
        }
        _publishPair("pub span", T_SPAN, bodies);
    }

    function test_model_publish_content_carrier0() public {
        bytes[3] memory bodies;
        for (uint256 i; i < 3; ++i) {
            bodies[i] = EfsFiles.contentBody(c[6 + i], 0, 32, cDigest[6 + i], "");
            assertEq(bodies[i].length, 320);
        }
        _publishPair("pub content c0", T_CONTENT, bodies);
    }

    function test_model_publish_content_carrier2() public {
        bytes[3] memory bodies;
        for (uint256 i; i < 3; ++i) {
            bodies[i] = EfsFiles.contentBody(sp[i], 2, 64, _salt("claim", i), "");
        }
        _publishPair("pub content c2", T_CONTENT, bodies);
    }

    function _externalPair(uint256 len) internal {
        bytes memory locator = new bytes(len);
        bytes memory head = "ar://";
        for (uint256 j; j < len; ++j) {
            locator[j] = j < head.length ? head[j] : bytes1("A");
        }
        bytes[3] memory bodies;
        for (uint256 i; i < 3; ++i) {
            bodies[i] = EfsFiles.externalBody(sentinel, 1000 + i, _salt("ext", i), locator, "");
            assertEq(bodies[i].length, 224 + len);
        }
        _publishPair(string.concat("pub external ", vm.toString(len)), T_EXTERNAL, bodies);
    }

    function test_model_publish_external_40() public {
        _externalPair(40);
    }

    function test_model_publish_external_400() public {
        _externalPair(400);
    }

    function test_model_publish_directory() public {
        bytes[3] memory bodies;
        for (uint256 i; i < 3; ++i) {
            bodies[i] = EfsFiles.directoryBody(p, _salt("pub-d", i));
            assertEq(bodies[i].length, 64);
        }
        _publishPair("pub directory", T_DIRECTORY, bodies);
    }

    function _namePair(uint256 len) internal {
        bytes[3] memory bodies;
        for (uint256 i; i < 3; ++i) {
            bodies[i] = _nm(1000 + i, len);
        }
        _publishPair(string.concat("pub name ", vm.toString(len)), T_NAME, bodies);
    }

    function test_model_publish_name_12() public {
        _namePair(12);
    }

    function test_model_publish_name_200() public {
        _namePair(200);
    }

    function test_model_publish_root_form0() public {
        bytes[3] memory bodies;
        for (uint256 i; i < 3; ++i) {
            bodies[i] = EfsFiles.rootBody(s[17 + i], _payload(100, _salt("root0", i)));
            assertEq(bodies[i].length, 164);
        }
        _publishPair("pub root f0", T_ROOT, bodies);
    }

    function test_model_publish_root_form1() public {
        bytes[3] memory bodies;
        for (uint256 i; i < 3; ++i) {
            bodies[i] = EfsFiles.rootRefBody(s[20 + i], desc[i]);
        }
        _publishPair("pub root f1", T_ROOT, bodies);
    }

    function test_model_publish_child_form0() public {
        bytes[3] memory bodies;
        for (uint256 i; i < 3; ++i) {
            bodies[i] =
                EfsFiles.childBody(roots[11 + i], s[11 + i], _payload(100, _salt("child0", i)));
            assertEq(bodies[i].length, 196);
        }
        _publishPair("pub child f0", T_CHILD, bodies);
    }

    function test_model_publish_child_form1() public {
        bytes[3] memory bodies;
        for (uint256 i; i < 3; ++i) {
            bodies[i] = EfsFiles.childRefBody(roots[14 + i], s[14 + i], desc[3 + i]);
        }
        _publishPair("pub child f1", T_CHILD, bodies);
    }

    // ---- 2./3. existing PUBLISH, REUSE, CREATE ----------------------------------------------------------------------

    function test_model_publish_existing() public {
        bytes[3] memory bodies;
        for (uint256 i; i < 3; ++i) {
            bodies[i] = EfsFiles.bytesBody(_payload(32, _salt("c", 20 + i)));
            assertEq(_id(T_BYTES, bodies[i]), c[20 + i]);
        }
        _publishPair("pub existing", T_BYTES, bodies);
    }

    function test_model_reuse() public {
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i].kind = ActionKind.REUSE;
            x[i].typeId = typeIds[T_BYTES];
            x[i].bodyHashOrRecordId = c[23 + i];
        }
        _actionPair("reuse", x);
    }

    function test_model_create() public {
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = _create(_salt("fresh", i));
        }
        _actionPair("create", x);
    }

    // ---- 4./5. binds ------------------------------------------------------------------------------------------------

    function test_model_bind_head_fresh() public {
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = _bind(Purpose.HEAD, s[5 + i], 0, roots[5 + i], 0);
        }
        _actionPair("bind head fresh", x);
    }

    function test_model_bind_head_rebind() public {
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = _bind(Purpose.HEAD, s[8 + i], 0, kids[8 + i], 1);
        }
        _actionPair("bind head rebind", x);
    }

    /// A mask of a file's HEAD: UNBIND from BOUND (s[8..11) are bound to their roots in setUp: revision 1 before it,
    /// so the history word 0 opens), with the `head-authors` list's live count lowered.
    function test_model_unbind_head() public {
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = EfsFiles.unbind(Purpose.HEAD, s[8 + i], 0, 1);
        }
        _actionPair("unbind head", x);
    }

    function test_model_release_head() public {
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = EfsFiles.release(Purpose.HEAD, s[8 + i], 0, 1);
        }
        _actionPair("release head", x);
    }

    /// A restore of a file's HEAD to a NEW revision already named elsewhere: s[5..8) bound to their roots, a child
    /// revision of each published, a second author's HEAD bound to that child (its backlink list then holds one
    /// entry), the first author's HEAD masked; then the restore names the child (revision 2 before it; the kernel
    /// rewrites its stored target; the `head-authors` list's live count rises).
    function test_model_restore_head() public {
        Action[] memory a = new Action[](6);
        bytes[] memory b = new bytes[](6);
        bytes32[3] memory kid;
        for (uint256 i; i < 3; ++i) {
            a[i] = _bind(Purpose.HEAD, s[5 + i], 0, roots[5 + i], 0);
            (a[3 + i], b[3 + i]) =
                _publish(T_CHILD, EfsFiles.childBody(roots[5 + i], s[5 + i], "gas-model v2"));
            kid[i] = _id(T_CHILD, b[3 + i]);
        }
        _do(a, b);
        Action[] memory o = new Action[](3);
        for (uint256 i; i < 3; ++i) {
            o[i] = _bind(Purpose.HEAD, s[5 + i], 0, kid[i], 0);
        }
        _as(LEVEL_B);
        _send(LEVEL_B, o);
        _as(address(0));
        for (uint256 i; i < 3; ++i) {
            o[i] = EfsFiles.unbind(Purpose.HEAD, s[5 + i], 0, 1);
        }
        _do(o, new bytes[](3));
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = _bind(Purpose.HEAD, s[5 + i], 0, kid[i], 2);
        }
        _actionPair("restore head", x);
    }

    /// The same restore of a file's HEAD to the KEPT revision (for `restoreHead`'s note only): s[8..11) masked, then
    /// restored to their roots.
    function test_model_restore_head_same_target() public {
        Action[] memory o = new Action[](3);
        for (uint256 i; i < 3; ++i) {
            o[i] = EfsFiles.unbind(Purpose.HEAD, s[8 + i], 0, 1);
        }
        _do(o, new bytes[](3));
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = _bind(Purpose.HEAD, s[8 + i], 0, roots[8 + i], 2);
        }
        _actionPair("restore head same target", x);
    }

    /// A yes after a lone no on a file's HEAD: a second author says "not this" about s[8..11) (whose roots the first
    /// author's HEADs name, so each root's backlink list holds one entry), then saves the root as its version (revision
    /// 1 before it, the head never bound; the `head-authors` list's live count rises).
    function test_model_bind_head_after_no() public {
        Action[] memory o = new Action[](3);
        for (uint256 i; i < 3; ++i) {
            o[i] = EfsFiles.loneNegative(Purpose.HEAD, s[8 + i], 0, 0);
        }
        _as(LEVEL_B);
        _send(LEVEL_B, o);
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = _bind(Purpose.HEAD, s[8 + i], 0, roots[8 + i], 1);
        }
        _actionPair("bind head after no", x);
        _as(address(0));
    }

    /// Not a model row (its labels do not start "model "): what an entry in a file's `head-authors` list costs a FRESH
    /// account (its first publication ever), the price of the list's public tier (docs/QUESTIONS-FOR-JAMES.md Q54 for
    /// the tag case). A lone no needs only that the subject is a file; a yes needs a revision record naming the file, so
    /// it publishes one (a 9-byte child of the file's root) and binds its HEAD to it.
    function test_public_head_entry_cost() public {
        uint256 snap = vm.snapshotState();
        _as(makeAddr("gas-model fresh head author"));
        _exec(
            "public head entry: a fresh account's lone no",
            _one1(EfsFiles.loneNegative(Purpose.HEAD, s[8], 0, 0)),
            new bytes[](1)
        );
        vm.revertToState(snap);
        _as(makeAddr("gas-model fresh head author"));
        (Action memory c0, bytes memory b0) =
            _publish(T_CHILD, EfsFiles.childBody(roots[8], s[8], "my notes"));
        (Action[] memory a, bytes[] memory b) =
            _two(c0, b0, _bind(Purpose.HEAD, s[8], 0, _id(T_CHILD, b0), 0), "");
        _exec("public head entry: a fresh account's yes with its revision", a, b);
        _as(address(0));
        vm.revertToState(snap);
    }

    /// The folder the first FOLDER rows are measured in, in use: d2 holding two of the author's entries (names 6 and
    /// 7), so the three measured statements append at 2, 3 and 4 entries, inside a word of the author's own list and
    /// of the folder's shared list (`_listFacts` logs nothing for them; the list terms are section "lists").
    function _folderInUse() internal {
        Action[] memory a = new Action[](2);
        for (uint256 i; i < 2; ++i) {
            a[i] = _bind(Purpose.FOLDER, d2, keccak256(_bindName(6 + i)), s[32 + i], 0);
        }
        _do(a, new bytes[](2));
    }

    function test_model_bind_folder_fresh_file() public {
        _folderInUse();
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = _bind(Purpose.FOLDER, d2, keccak256(_bindName(i)), s[26 + i], 0);
        }
        _actionPair("bind folder fresh file", x);
    }

    function test_model_bind_folder_fresh_dir() public {
        _folderInUse();
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = _bind(Purpose.FOLDER, d2, keccak256(_bindName(3 + i)), dt[i], 0);
        }
        _actionPair("bind folder fresh dir", x);
    }

    function test_model_bind_folder_rebind() public {
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = _bind(Purpose.FOLDER, d1, keccak256(_bindName(6 + i)), s[32 + i], 1);
        }
        _actionPair("bind folder rebind", x);
    }

    function test_model_unbind_folder() public {
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] =
                _bindKind(ActionKind.UNBIND, Purpose.FOLDER, d1, keccak256(_bindName(9 + i)), 0, 1);
        }
        _actionPair("unbind folder", x);
    }

    function test_model_release_folder() public {
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = _bindKind(
                ActionKind.RELEASE, Purpose.FOLDER, d1, keccak256(_bindName(12 + i)), 0, 1
            );
        }
        _actionPair("release folder", x);
    }

    /// A restore of a folder entry to a NEW target already placed elsewhere (transition RESTORE, the binding's third
    /// statement: revision 2 before it, no history word opens): the entries (d1, names 0..3 → s[0..3)) are bound and
    /// masked unmeasured first, and each new target s[20 + i] is placed once in d2 under the same name, so the restore
    /// rewrites the kernel's stored target and its backlink append takes a fresh word (the new target's list held one
    /// entry). The dearest restore of a folder entry: a restore to the kept target skips the kernel's target write, and
    /// one to a target never placed writes its backlink list's head only (both cheaper).
    function test_model_restore_folder() public {
        Action[] memory m = new Action[](3);
        for (uint256 i; i < 3; ++i) {
            m[i] = _bind(Purpose.FOLDER, d1, keccak256(_bindName(i)), s[i], 0);
        }
        _do(m, new bytes[](3));
        m = new Action[](6);
        for (uint256 i; i < 3; ++i) {
            m[i] = _bindKind(ActionKind.UNBIND, Purpose.FOLDER, d1, keccak256(_bindName(i)), 0, 1);
            m[3 + i] = _bind(Purpose.FOLDER, d2, keccak256(_bindName(i)), s[20 + i], 0);
        }
        _do(m, new bytes[](6));
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = _bind(Purpose.FOLDER, d1, keccak256(_bindName(i)), s[20 + i], 2);
        }
        _actionPair("restore folder", x);
    }

    /// The same restore to the KEPT target (measured for `restoreFolder`'s note only, never a constant: a planner cannot
    /// tell it apart, the head view does not show the stored target).
    function test_model_restore_folder_same_target() public {
        Action[] memory m = new Action[](3);
        for (uint256 i; i < 3; ++i) {
            m[i] = _bind(Purpose.FOLDER, d1, keccak256(_bindName(i)), s[i], 0);
        }
        _do(m, new bytes[](3));
        for (uint256 i; i < 3; ++i) {
            m[i] = _bindKind(ActionKind.UNBIND, Purpose.FOLDER, d1, keccak256(_bindName(i)), 0, 1);
        }
        _do(m, new bytes[](3));
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = _bind(Purpose.FOLDER, d1, keccak256(_bindName(i)), s[i], 2);
        }
        _actionPair("restore folder same target", x);
    }

    /// A yes after a lone no on a folder entry: a hide of an entry never bound (UNBIND at an UNSET head, FIRST_MASK),
    /// then a BIND to a file (the binding's second statement: revision 1 before it, so its history word 0 opens; the
    /// head never bound, so the kernel writes its stored target fresh). Each file s[i] is placed once in d2 first, so
    /// its backlink append takes a fresh word too.
    function test_model_bind_folder_after_no() public {
        Action[] memory m = new Action[](6);
        for (uint256 i; i < 3; ++i) {
            m[i] = _bindKind(ActionKind.UNBIND, Purpose.FOLDER, d1, keccak256(_bindName(i)), 0, 0);
            m[3 + i] = _bind(Purpose.FOLDER, d2, keccak256(_bindName(i)), s[i], 0);
        }
        _do(m, new bytes[](6));
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = _bind(Purpose.FOLDER, d1, keccak256(_bindName(i)), s[i], 1);
        }
        _actionPair("bind folder after no", x);
    }

    bool internal _topicsRegistered;

    /// Registers the Topics Types (once), and their rule instances join the cooled set inside the rows that publish topics (`setUp` has no headroom
    /// for more state under the amsterdam cap, and the k1 row would otherwise warm them for k2).
    function _rememberTopics() internal {
        if (!_topicsRegistered) {
            _registerTopics(r);
            _topicsRegistered = true;
        }
        _remember(instances[T_TOPIC_WORD]);
        _remember(instances[T_TOPIC]);
        _remember(instances[T_TEXT]);
    }

    /// Registers TOPIC (the word page "gas-model"), then TAG binds of s[35..38) under it: the number-change targets
    /// and the lone negatives' scope. Run inside the row's own test, not `setUp`, whose amsterdam execution gas is
    /// at the EIP-7825 per-transaction cap.
    function _tagged() internal {
        _rememberTopics();
        (Action[] memory ra, bytes[] memory rb, bytes32 page) =
            EfsTopics.registerWord(_topicTypes(), "gas-model");
        TOPIC = page;
        Action[] memory a = new Action[](4);
        bytes[] memory b = new bytes[](4);
        (a[0], b[0]) = (ra[0], rb[0]);
        for (uint256 i; i < 3; ++i) {
            a[1 + i] = _bind(Purpose.TAG, TOPIC, s[35 + i], s[35 + i], 0);
        }
        _do(a, b);
    }

    /// `_tagged`, then four more of the author's tags there (s[20..24)): the author's own list and the topic's shared
    /// list hold seven entries, so three more first statements append at 7, 8 and 9, inside a word of each list
    /// (`_listFacts` logs nothing for them; the list terms are section "lists").
    function _taggedInUse() internal {
        _tagged();
        Action[] memory a = new Action[](4);
        for (uint256 i; i < 4; ++i) {
            a[i] = _bind(Purpose.TAG, TOPIC, s[20 + i], s[20 + i], 0);
        }
        _do(a, new bytes[](4));
    }

    /// A first tag on a registered topic (FIRST_BIND; the validator reads the topic's header), the lists in use.
    function test_model_bind_tag_fresh() public {
        _taggedInUse();
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = _bind(Purpose.TAG, TOPIC, s[30 + i], s[30 + i], 0);
        }
        _actionPair("bind tag fresh", x);
    }

    /// A first tag by a second author on positions that exist (another author tagged them first): one `place` filing
    /// (appended UNCOUNTED to an existing list), no `role-places` entry, one `position-authors` entry on an existing
    /// list. The author has written before: two tags there (its own list holds two entries), and the shared list
    /// holds seven (the first author's three and two more, and these two), so the three measured statements append
    /// inside a word of each. The position's own list holds one author, so the second opens a word there: that is
    /// what "second author" means and it is inside the row.
    function test_model_bind_tag_second_author() public {
        _tagged();
        Action[] memory more = new Action[](2);
        for (uint256 i; i < 2; ++i) {
            more[i] = _bind(Purpose.TAG, TOPIC, s[20 + i], s[20 + i], 0);
        }
        _do(more, new bytes[](2));
        address second = makeAddr("gas-model second author");
        _as(second);
        more[0] = _bind(Purpose.TAG, TOPIC, s[39], s[39], 0);
        more[1] = _bind(Purpose.TAG, TOPIC, s[34], s[34], 0);
        _send(second, more); // unmeasured: has written, and its own list is in use
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = _bind(Purpose.TAG, TOPIC, s[35 + i], s[35 + i], 0);
        }
        _actionPair("bind tag second author", x);
        _as(address(0));
    }

    // ---- the per-level terms of a first tag (design §10.4) ----------------------------------------------------------

    /// The span of the level rows: k1 tags a 2-word topic (1 proper ancestor), k2 a 6-word topic (5), both from the
    /// same state (each measured, then rolled back), so `(k2 − k1) / LEVEL_SPAN` is one level of the walk.
    uint256 internal constant LEVEL_SPAN = 4;

    /// Publications of `who` (any principal): `p` follows it, so `_ctx` reads its nonce, and `sender` pranks it.
    function _as(address who) internal {
        if (who == address(0)) {
            p = Keys.principalFor(address(this), r.hot.realmOrigin());
            sender = address(0);
        } else {
            p = Keys.principalFor(who, r.hot.realmOrigin());
            sender = who;
        }
    }

    function _one1(Action memory x) internal pure returns (Action[] memory a) {
        a = new Action[](1);
        a[0] = x;
    }

    /// An unmeasured publication of tags by `who` on `topic` of `things`.
    function _tagAll(address who, bytes32 topic, bytes32[] memory things) internal {
        _as(who);
        Action[] memory a = new Action[](things.length);
        for (uint256 i; i < things.length; ++i) {
            a[i] = _bind(Purpose.TAG, topic, things[i], things[i], 0);
        }
        _send(who, a);
        _as(address(0));
    }

    /// One unmeasured publication of `who` (p and the nonce already follow it): the context is read before the prank.
    function _send(address who, Action[] memory a) internal {
        Native memory c = _ctx(a);
        if (who != address(0) && who != address(this)) vm.prank(who, who);
        r.ledger.execute(a, new bytes[](a.length), c, "");
    }

    function _things2(uint256 i) internal view returns (bytes32[] memory t) {
        t = new bytes32[](2);
        t[0] = s[i];
        t[1] = s[i + 1];
    }

    /// The 6-word path `<name>-0/…/<name>-5` (11 publishes, one unmeasured publication), every prefix's id.
    function _levelPath(string memory name) internal returns (bytes32[] memory t) {
        _rememberTopics();
        EfsTopics.Types memory tt = _topicTypes();
        bytes[] memory w = new bytes[](6);
        for (uint256 i; i < 6; ++i) {
            w[i] = bytes(string.concat(name, "-", vm.toString(i)));
        }
        (Action[] memory a, bytes[] memory b,) = EfsTopics.registerPath(tt, w);
        _do(a, b);
        t = new bytes32[](6);
        t[0] = EfsTopics.wordPageId(tt.word, w[0]);
        for (uint256 i = 1; i < 6; ++i) {
            t[i] = EfsTopics.childId(tt.topic, t[i - 1], EfsTopics.wordPageId(tt.word, w[i]));
        }
    }

    /// k1 = `who` states t[1] about `thing`, k2 = `who` states t[5] about it, each from the current state: a first
    /// tag, or (`deny`) a first lone negative.
    function _levelPair(
        string memory key,
        address who,
        bytes32[] memory t,
        bytes32 thing,
        bool deny
    ) internal {
        _as(who);
        uint256 snap = vm.snapshotState();
        _exec(string.concat("model ", key, " k1"), _one1(_first(t[1], thing, deny)), new bytes[](1));
        vm.revertToState(snap);
        _exec(string.concat("model ", key, " k2"), _one1(_first(t[5], thing, deny)), new bytes[](1));
        vm.revertToState(snap);
        _as(address(0));
    }

    function _first(bytes32 topic, bytes32 thing, bool deny) internal pure returns (Action memory) {
        return deny
            ? EfsFiles.loneNegative(Purpose.TAG, topic, thing, 0)
            : _bind(Purpose.TAG, topic, thing, thing, 0);
    }

    address internal constant LEVEL_A = address(0xA11CE);
    address internal constant LEVEL_B = address(0xB0B);

    /// Both authors have written before (one unmeasured publication each, on another topic).
    function _levelAuthors(bytes32[] memory t) internal {
        bytes32[] memory one = new bytes32[](1);
        one[0] = s[0];
        _tagAll(LEVEL_A, t[0], one);
        _tagAll(LEVEL_B, t[0], one);
    }

    /// Fresh position, every list new: per level, a new per-author entry and a new shared entry.
    function test_model_tag_level_all_new() public {
        bytes32[] memory t = _levelPath("lvl-a");
        _levelAuthors(t);
        _levelPair("tag level all new", LEVEL_A, t, s[20], false);
    }

    /// Fresh position, every list existing (two or four entries, so the append rewrites an existing word).
    function test_model_tag_level_all_existing() public {
        bytes32[] memory t = _levelPath("lvl-b");
        _levelAuthors(t);
        _tagAll(LEVEL_A, t[1], _things2(21));
        _tagAll(LEVEL_A, t[5], _things2(21));
        _levelPair("tag level all existing", LEVEL_A, t, s[20], false);
    }

    /// Existing position (another author's), this author's roll-ups new: per level, a new per-author entry only. The
    /// measured statement is a first no, which files nothing in `place-below` (a later author's first yes also files
    /// there, which the composition rule prices with the shared terms).
    function test_model_tag_level_mine_new() public {
        bytes32[] memory t = _levelPath("lvl-c");
        _levelAuthors(t);
        bytes32[] memory one = new bytes32[](1);
        one[0] = s[20];
        _tagAll(LEVEL_A, t[1], one);
        _tagAll(LEVEL_A, t[5], one);
        _levelPair("tag level mine new", LEVEL_B, t, s[20], true);
    }

    /// Existing position, this author's roll-ups existing: per level, an existing per-author entry only (a first no,
    /// as above).
    function test_model_tag_level_mine_existing() public {
        bytes32[] memory t = _levelPath("lvl-d");
        _levelAuthors(t);
        bytes32[] memory one = new bytes32[](1);
        one[0] = s[20];
        _tagAll(LEVEL_A, t[1], one);
        _tagAll(LEVEL_A, t[5], one);
        _tagAll(LEVEL_B, t[1], _things2(21));
        _tagAll(LEVEL_B, t[5], _things2(21));
        _levelPair("tag level mine existing", LEVEL_B, t, s[20], true);
    }

    /// Composite (never fitted): a first tag on a fresh 6-word path, every list new.
    function test_model_validate_deep_tag() public {
        bytes32[] memory t = _levelPath("lvl-v");
        _levelAuthors(t);
        _as(LEVEL_A);
        _exec(
            "model validate tag 6 words all new",
            _one1(_bind(Purpose.TAG, t[5], s[20], s[20], 0)),
            new bytes[](1)
        );
        _as(address(0));
    }

    // ---- the Topics Types ----------------------------------------------------------------------------------------

    address internal constant FILLER = address(0xF111E4);

    /// Whether three appends, one after another, to a posting list holding `c` entries all land inside a word (the
    /// store opens a word at one entry and at every multiple of five; an empty list takes its head).
    function _inside3(uint64 c) internal pure returns (bool) {
        return c >= 2 && (c % 5 == 1 || c % 5 == 2);
    }

    function _count(bytes32 key) internal view returns (uint64 c) {
        (c,,,) = r.g.posting.postingHead(PostingKey.wrap(key));
    }

    /// One unmeasured publication of `who` with bodies.
    function _doAs(address who, Action[] memory a, bytes[] memory b) internal {
        _as(who);
        Native memory c = _ctx(a);
        vm.prank(who, who);
        r.ledger.execute(a, b, c, "");
        _as(address(0));
    }

    /// One new record of the Topics Type `t` by another author (it moves the Type's lists, not `p`'s).
    function _settleRecord(uint8 t, uint256 i) internal {
        EfsTopics.Types memory tt = _topicTypes();
        bytes memory word =
            bytes(string.concat("settle-", vm.toString(uint256(t)), "-", vm.toString(i)));
        if (t == T_TOPIC_WORD) {
            (Action[] memory a, bytes[] memory b,) = EfsTopics.registerWord(tt, word);
            _doAs(FILLER, a, b);
        } else if (t == T_TEXT) {
            (Action memory x, bytes memory y) = _publish(T_TEXT, word);
            (Action[] memory a, bytes[] memory b) = _one(x, y);
            _doAs(FILLER, a, b);
        } else {
            bytes[] memory w = new bytes[](2);
            (w[0], w[1]) = (bytes("settle-parent"), word);
            (Action[] memory a, bytes[] memory b,) = EfsTopics.registerPath(tt, w);
            if (i > 1) {
                // the parent's page exists: the child's page and the path record
                (a, b,) =
                    EfsTopics.registerChild(tt, EfsTopics.wordPageId(tt.word, w[0]), word, true);
            }
            _doAs(FILLER, a, b);
        }
    }

    /// Brings the three lists a new record of the Topics Type `t` by `p` is filed in (by author, by Type, distinct by
    /// Type) to counts from which three more appends land inside a word, so a row's k1 and k2 measure the record and
    /// no list word (`_listFacts` logs nothing for them). Filler records of the same Type by another author move the
    /// Type's two lists; filler files-bytes/1 records by `p` move the author's. Unmeasured.
    function _settle(uint8 t) internal {
        bytes32 byType = Keys.posting(typeIds[t], 1, 0, bytes32(0));
        bytes32 distinct = Keys.posting(typeIds[t], 13, 0, bytes32(0));
        uint256 i;
        while (!_inside3(_count(byType)) || !_inside3(_count(distinct))) {
            require(++i < 12, "settle: the Type's two lists do not line up");
            _settleRecord(t, i);
        }
        bytes32 byAuthor = Keys.posting(bytes32(0), 4, 0, p);
        while (!_inside3(_count(byAuthor))) {
            (Action memory x, bytes memory y) =
                _publish(T_BYTES, EfsFiles.bytesBody(_payload(32, _salt("settle", ++i))));
            (Action[] memory a, bytes[] memory b) = _one(x, y);
            _do(a, b);
        }
    }

    /// A valid `topic-word/1` word of exactly `len` bytes, distinct per `i` (`_nm`'s lowercase letters). The three
    /// lists a record is filed in are in use (`_settle`).
    function _topicWordPair(uint256 len) internal {
        _rememberTopics();
        _settle(T_TOPIC_WORD);
        bytes[3] memory bodies;
        for (uint256 i; i < 3; ++i) {
            bodies[i] = _nm(2000 + i, len);
        }
        _publishPair(string.concat("pub topic word ", vm.toString(len)), T_TOPIC_WORD, bodies);
    }

    function test_model_publish_topic_word_12() public {
        _topicWordPair(12);
    }

    function test_model_publish_topic_word_40() public {
        _topicWordPair(40);
    }

    /// The state of the `topic/1` row: a parent that already has two children, and three word pages that each end
    /// two paths already, so a measured record `parent/word` appends inside a word of both of its reference lists
    /// (the parent's children: 2, 3 and 4 entries; each word's paths: 2). Unmeasured; returns the three bodies.
    function _topicRowSetup() internal returns (bytes[3] memory bodies) {
        _rememberTopics();
        EfsTopics.Types memory t = _topicTypes();
        // words: 0 the parent, 1 and 2 its two children, 3 and 4 two other parents, 5..7 the measured words
        bytes32[8] memory page;
        Action[] memory a = new Action[](16);
        bytes[] memory b = new bytes[](16);
        for (uint256 i; i < 8; ++i) {
            b[i] = _nm(3000 + i, 12);
            (Action[] memory ra,,) = EfsTopics.registerWord(t, b[i]);
            a[i] = ra[0];
            page[i] = EfsTopics.wordPageId(t.word, b[i]);
        }
        uint256 k = 8;
        for (uint256 i; i < 2; ++i) {
            b[k] = EfsTopics.pathBody(page[0], page[1 + i]);
            (a[k], b[k]) = _publish(T_TOPIC, b[k]);
            ++k;
        }
        for (uint256 q; q < 2; ++q) {
            for (uint256 i; i < 3; ++i) {
                b[k] = EfsTopics.pathBody(page[3 + q], page[5 + i]);
                (a[k], b[k]) = _publish(T_TOPIC, b[k]);
                ++k;
            }
        }
        _do(a, b);
        for (uint256 i; i < 3; ++i) {
            bodies[i] = EfsTopics.pathBody(page[0], page[5 + i]);
        }
    }

    /// Three `topic/1` records under one word page, every list in use (`_topicRowSetup`, `_settle`).
    function test_model_publish_topic() public {
        bytes[3] memory bodies = _topicRowSetup();
        _settle(T_TOPIC);
        _publishPair("pub topic", T_TOPIC, bodies);
    }

    function test_model_publish_text() public {
        _rememberTopics();
        _settle(T_TEXT);
        bytes[3] memory bodies;
        for (uint256 i; i < 3; ++i) {
            bodies[i] = abi.encodePacked("Label ", _nm(4000 + i, 18));
            assertEq(bodies[i].length, 24);
        }
        _publishPair("pub text 24", T_TEXT, bodies);
    }

    /// A number change on an asserted tag: BIND to the same target with a new strength (0 -> 75), a REBIND.
    function test_model_bind_tag_number_change() public {
        _tagged();
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = EfsFiles.bindWithStrength(Purpose.TAG, TOPIC, s[35 + i], s[35 + i], 1, 75);
        }
        _actionPair("bind tag number change", x);
    }

    /// A lone negative: UNBIND at a fresh position of an existing scope (FIRST_MASK), strength 4 (-5), about a file
    /// subject (the validator's most expensive admitted role: no record at the id, then the subject's creation).
    function test_model_unbind_tag_lone() public {
        _taggedInUse();
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = EfsFiles.loneNegative(Purpose.TAG, TOPIC, s[30 + i], 4);
        }
        _actionPair("unbind tag lone", x);
    }

    /// A mask of an asserted tag: UNBIND from BOUND at a TAG position (transition MASK).
    function test_model_unbind_tag() public {
        _tagged();
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = EfsFiles.unbind(Purpose.TAG, TOPIC, s[35 + i], 1);
        }
        _actionPair("unbind tag", x);
    }

    /// A release of an asserted tag: RELEASE from BOUND at a TAG position.
    function test_model_release_tag() public {
        _tagged();
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = EfsFiles.release(Purpose.TAG, TOPIC, s[35 + i], 1);
        }
        _actionPair("release tag", x);
    }

    /// A restore at a TAG position: BIND from MASKED to the kept target (transition RESTORE); the masks are written
    /// unmeasured first.
    function test_model_restore_tag() public {
        _tagged();
        Action[] memory m = new Action[](3);
        for (uint256 i; i < 3; ++i) {
            m[i] = EfsFiles.unbind(Purpose.TAG, TOPIC, s[35 + i], 1);
        }
        _do(m, new bytes[](3));
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = _bind(Purpose.TAG, TOPIC, s[35 + i], s[35 + i], 2);
        }
        _actionPair("restore tag", x);
    }

    /// A yes after a lone no at a TAG position (the binding's second statement: revision 1 before it, so its history
    /// word 0 opens; the head never bound, so the kernel writes its stored target fresh): lone noes about s[30..33) at
    /// TOPIC, each thing tagged yes once at another topic first (its backlink list holds one entry, so the yes's
    /// backlink append takes a fresh word, the dearer case), then the yes.
    function test_model_bind_tag_after_no() public {
        _tagged();
        bytes32 o = _topicsN("gm-elsewhere-", 1)[0];
        Action[] memory m = new Action[](6);
        for (uint256 i; i < 3; ++i) {
            m[i] = _bind(Purpose.TAG, o, s[30 + i], s[30 + i], 0);
            m[3 + i] = EfsFiles.loneNegative(Purpose.TAG, TOPIC, s[30 + i], 0);
        }
        _do(m, new bytes[](6));
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = _bind(Purpose.TAG, TOPIC, s[30 + i], s[30 + i], 1);
        }
        _actionPair("bind tag after no", x);
    }

    /// A restore at a word-opening position: the binding's sixth statement (yes, then a mask and three masks of the mask
    /// with new numbers, then the restore: revision 5 before it), whose history append opens the list's word 1. Its
    /// thing's backlink list holds one entry before it (the first yes; a mask appends nothing there), as before
    /// `restore tag` (the third statement: yes, mask, restore), so the two differ by the history word alone:
    /// `historyWordOpen` in gas/model.json is the difference of the two rows. (A restore after an earlier restore of
    /// the same binding finds the backlink list longer: its word opens at other positions, which the planner cannot
    /// see, so the restore rows keep the dearer, opening case.)
    function test_model_restore_tag_at_history_word() public {
        _tagged();
        Action[] memory m = new Action[](3);
        for (uint64 rev = 1; rev < 5; ++rev) {
            for (uint256 i; i < 3; ++i) {
                m[i] = EfsFiles.unbindWithStrength(Purpose.TAG, TOPIC, s[35 + i], rev, uint16(rev));
            }
            _do(m, new bytes[](3));
        }
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = _bind(Purpose.TAG, TOPIC, s[35 + i], s[35 + i], 5);
        }
        _actionPair("restore tag at history word", x);
    }

    // ---- statements about topics: PROPERTY, SAME, BROADER (design §12.5) ------------------------------------------
    // Each row registers what it states about inside its own test (one unmeasured publication: `setUp` has no
    // headroom under the amsterdam cap), so the measured pair starts from that state. Positions are distinct per
    // action, so k1 and k2 each write fresh heads.

    /// Six word pages `<name>-0..5`, published unmeasured; returns their ids.
    function _pages(string memory name) internal returns (bytes32[6] memory w) {
        _rememberTopics();
        EfsTopics.Types memory t = _topicTypes();
        Action[] memory a = new Action[](6);
        bytes[] memory b = new bytes[](6);
        for (uint256 i; i < 6; ++i) {
            b[i] = bytes(string.concat(name, "-", vm.toString(i)));
            (Action[] memory ra,, bytes32 page) = EfsTopics.registerWord(t, b[i]);
            a[i] = ra[0];
            w[i] = page;
        }
        _do(a, b);
    }

    /// Three topics (word pages `<name>-0..2`) and six `text/1` labels (24 bytes, as `pub text 24`), published
    /// unmeasured: the label subjects, and `first[i]` / `second[i]` the existing texts a label names.
    function _labelled(string memory name)
        internal
        returns (bytes32[3] memory topic, bytes32[3] memory first, bytes32[3] memory second)
    {
        _rememberTopics();
        EfsTopics.Types memory t = _topicTypes();
        Action[] memory a = new Action[](9);
        bytes[] memory b = new bytes[](9);
        for (uint256 i; i < 3; ++i) {
            b[i] = bytes(string.concat(name, "-", vm.toString(i)));
            (Action[] memory ra,, bytes32 page) = EfsTopics.registerWord(t, b[i]);
            a[i] = ra[0];
            topic[i] = page;
            b[3 + i] = abi.encodePacked("Label ", _nm(5000 + i, 18));
            (a[3 + i],) = _publish(T_TEXT, b[3 + i]);
            first[i] = EfsTopics.recordId(t.text, b[3 + i]);
            b[6 + i] = abi.encodePacked("Label ", _nm(5100 + i, 18));
            (a[6 + i],) = _publish(T_TEXT, b[6 + i]);
            second[i] = EfsTopics.recordId(t.text, b[6 + i]);
        }
        _do(a, b);
    }

    /// `label:en` → `first[i]` on `topic[i]`, unmeasured (the later statements' starting state).
    function _labelAll(bytes32[3] memory topic, bytes32[3] memory first) internal {
        Action[] memory a = new Action[](3);
        for (uint256 i; i < 3; ++i) {
            a[i] = EfsTopics.property(topic[i], EfsTopics.labelKey("en"), first[i], 0);
        }
        _do(a, new bytes[](3));
    }

    /// A label as a first statement: `BIND(PROPERTY, topic, labelKey("en") → an existing text/1)` (FIRST_BIND; the
    /// validator does not judge PROPERTY).
    function test_model_bind_property_fresh() public {
        (bytes32[3] memory topic, bytes32[3] memory first,) = _labelled("prop-fresh");
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = EfsTopics.property(topic[i], EfsTopics.labelKey("en"), first[i], 0);
        }
        _actionPair("bind property fresh", x);
    }

    /// A label changed to another existing text: a re-bind (CAS to a different target).
    function test_model_bind_property_rebind() public {
        (bytes32[3] memory topic, bytes32[3] memory first, bytes32[3] memory second) =
            _labelled("prop-rebind");
        _labelAll(topic, first);
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = EfsTopics.property(topic[i], EfsTopics.labelKey("en"), second[i], 1);
        }
        _actionPair("bind property rebind", x);
    }

    /// A mask of a label: UNBIND from BOUND at a PROPERTY position.
    function test_model_unbind_property() public {
        (bytes32[3] memory topic, bytes32[3] memory first,) = _labelled("prop-mask");
        _labelAll(topic, first);
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = EfsFiles.unbind(Purpose.PROPERTY, topic[i], EfsTopics.labelKey("en"), 1);
        }
        _actionPair("unbind property", x);
    }

    /// A release of a label: RELEASE from BOUND at a PROPERTY position.
    function test_model_release_property() public {
        (bytes32[3] memory topic, bytes32[3] memory first,) = _labelled("prop-release");
        _labelAll(topic, first);
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = EfsFiles.release(Purpose.PROPERTY, topic[i], EfsTopics.labelKey("en"), 1);
        }
        _actionPair("release property", x);
    }

    /// A restore of a label to a NEW text already used elsewhere (the dearest restore of a label, as `restore folder`):
    /// `label:en` → first[i] on topic[i], masked, and second[i] set as a label on another topic; then the restore
    /// names second[i] (revision 2 before it; the kernel rewrites its stored target).
    function test_model_restore_property() public {
        (bytes32[3] memory topic, bytes32[3] memory first, bytes32[3] memory second) =
            _labelled("prop-restore");
        bytes32[] memory other = _topicsN("prop-restore-x", 3);
        _labelAll(topic, first);
        bytes32 key = EfsTopics.labelKey("en");
        Action[] memory m = new Action[](6);
        for (uint256 i; i < 3; ++i) {
            m[i] = EfsFiles.unbind(Purpose.PROPERTY, topic[i], key, 1);
            m[3 + i] = EfsTopics.property(other[i], key, second[i], 0);
        }
        _do(m, new bytes[](6));
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = EfsTopics.property(topic[i], key, second[i], 2);
        }
        _actionPair("restore property", x);
    }

    /// The same restore of a label to the KEPT text (for `restoreProperty`'s note only).
    function test_model_restore_property_same_target() public {
        (bytes32[3] memory topic, bytes32[3] memory first,) = _labelled("prop-restore-same");
        _labelAll(topic, first);
        bytes32 key = EfsTopics.labelKey("en");
        Action[] memory m = new Action[](3);
        for (uint256 i; i < 3; ++i) {
            m[i] = EfsFiles.unbind(Purpose.PROPERTY, topic[i], key, 1);
        }
        _do(m, new bytes[](3));
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = EfsTopics.property(topic[i], key, first[i], 2);
        }
        _actionPair("restore property same target", x);
    }

    /// A label after a lone no on it (`label:en` never set, then "not this", then a text): the binding's second
    /// statement on a head that never bound. Each text is first used once as a label elsewhere.
    function test_model_bind_property_after_no() public {
        (bytes32[3] memory topic, bytes32[3] memory first,) = _labelled("prop-after-no");
        bytes32[] memory other = _topicsN("prop-after-no-x", 3);
        bytes32 key = EfsTopics.labelKey("en");
        Action[] memory m = new Action[](6);
        for (uint256 i; i < 3; ++i) {
            m[i] = EfsFiles.loneNegative(Purpose.PROPERTY, topic[i], key, 0);
            m[3 + i] = EfsTopics.property(other[i], key, first[i], 0);
        }
        _do(m, new bytes[](6));
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = EfsTopics.property(topic[i], key, first[i], 1);
        }
        _actionPair("bind property after no", x);
    }

    /// Composite (never fitted): a label with its text: `EfsTopics.label`, PUBLISH a new 24-byte text/1 then
    /// BIND PROPERTY to it (a first statement).
    function test_model_validate_label_new_text() public {
        (bytes32[3] memory topic,,) = _labelled("prop-new");
        (Action[] memory a, bytes[] memory b,) = EfsTopics.label(
            _topicTypes(), topic[0], "en", abi.encodePacked("Label ", _nm(5200, 18)), 0
        );
        assertEq(b[0].length, 24);
        _exec("model validate label new text", a, b);
    }

    /// `purpose` from w[i] to w[3 + i], unmeasured (the later statements' starting state).
    function _relateAll(bytes32 purpose, bytes32[6] memory w) internal {
        Action[] memory a = new Action[](3);
        for (uint256 i; i < 3; ++i) {
            a[i] = _bind(purpose, w[i], w[3 + i], w[3 + i], 0);
        }
        _do(a, new bytes[](3));
    }

    /// A first statement at `purpose` (SAME or BROADER) from w[i] to w[3 + i] (FIRST_BIND; the validator reads both
    /// topics' headers).
    function _relationFresh(string memory key, bytes32 purpose, bytes32[6] memory w) internal {
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = _bind(purpose, w[i], w[3 + i], w[3 + i], 0);
        }
        _actionPair(key, x);
    }

    /// The later statements at `purpose` on w[i] → w[3 + i]: `which` 0 a mask (UNBIND from BOUND), 1 a release
    /// (RELEASE from BOUND), 2 a restore (BIND from MASKED to the kept target; the masks written unmeasured first).
    function _relationLater(string memory key, bytes32 purpose, bytes32[6] memory w, uint256 which)
        internal
    {
        _relateAll(purpose, w);
        if (which == 2) {
            Action[] memory m = new Action[](3);
            for (uint256 i; i < 3; ++i) {
                m[i] = EfsFiles.unbind(purpose, w[i], w[3 + i], 1);
            }
            _do(m, new bytes[](3));
        }
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = which == 0
                ? EfsFiles.unbind(purpose, w[i], w[3 + i], 1)
                : which == 1
                    ? EfsFiles.release(purpose, w[i], w[3 + i], 1)
                    : _bind(purpose, w[i], w[3 + i], w[3 + i], 2);
        }
        _actionPair(key, x);
    }

    /// A yes after a lone no at `purpose` (SAME or BROADER) from w[i] to w[3 + i]: the lone no, and a first statement
    /// to w[3 + i] from another word page (its backlink list then holds one entry), unmeasured; then the yes
    /// (revision 1 before it, the head never bound).
    function _relationAfterNo(string memory key, bytes32 purpose, string memory name) internal {
        bytes32[6] memory w = _pages(name);
        bytes32[6] memory o = _pages(string.concat(name, "-x"));
        Action[] memory m = new Action[](6);
        for (uint256 i; i < 3; ++i) {
            m[i] = EfsFiles.loneNegative(purpose, w[i], w[3 + i], 0);
            m[3 + i] = _bind(purpose, o[i], w[3 + i], w[3 + i], 0);
        }
        _do(m, new bytes[](6));
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = _bind(purpose, w[i], w[3 + i], w[3 + i], 1);
        }
        _actionPair(key, x);
    }

    function test_model_bind_same_after_no() public {
        _relationAfterNo("bind same after no", Purpose.SAME, "same-a");
    }

    function test_model_bind_broader_after_no() public {
        _relationAfterNo("bind broader after no", Purpose.BROADER, "brd-a");
    }

    /// `same` between word pages (the word-level synonym).
    function test_model_bind_same_fresh_word() public {
        _relationFresh("bind same fresh word", Purpose.SAME, _pages("same-w"));
    }

    /// `same` between 2-word path records (`same-p/<a>` = `same-p/<b>`): joins those two places only.
    function test_model_bind_same_fresh_path() public {
        _rememberTopics();
        EfsTopics.Types memory t = _topicTypes();
        Action[] memory a = new Action[](13);
        bytes[] memory b = new bytes[](13);
        bytes32 parent;
        (a[0], b[0], parent) = _registerOne(t, "same-p");
        bytes32[6] memory w;
        for (uint256 i; i < 6; ++i) {
            (Action[] memory ca, bytes[] memory cb, bytes32 id) = EfsTopics.registerChild(
                t, parent, bytes(string.concat("same-p-", vm.toString(i))), true
            );
            (a[1 + 2 * i], b[1 + 2 * i]) = (ca[0], cb[0]);
            (a[2 + 2 * i], b[2 + 2 * i]) = (ca[1], cb[1]);
            w[i] = id;
        }
        _do(a, b);
        _relationFresh("bind same fresh path", Purpose.SAME, w);
    }

    function _registerOne(EfsTopics.Types memory t, bytes memory word)
        internal
        pure
        returns (Action memory, bytes memory, bytes32 page)
    {
        (Action[] memory ra, bytes[] memory rb, bytes32 id) = EfsTopics.registerWord(t, word);
        return (ra[0], rb[0], id);
    }

    function test_model_unbind_same() public {
        _relationLater("unbind same", Purpose.SAME, _pages("same-m"), 0);
    }

    function test_model_release_same() public {
        _relationLater("release same", Purpose.SAME, _pages("same-r"), 1);
    }

    function test_model_restore_same() public {
        _relationLater("restore same", Purpose.SAME, _pages("same-s"), 2);
    }

    /// `broader` between word pages (a booru-style parent).
    function test_model_bind_broader_fresh() public {
        _relationFresh("bind broader fresh", Purpose.BROADER, _pages("brd-w"));
    }

    function test_model_unbind_broader() public {
        _relationLater("unbind broader", Purpose.BROADER, _pages("brd-m"), 0);
    }

    function test_model_release_broader() public {
        _relationLater("release broader", Purpose.BROADER, _pages("brd-r"), 1);
    }

    function test_model_restore_broader() public {
        _relationLater("restore broader", Purpose.BROADER, _pages("brd-s"), 2);
    }

    // ---- folder marks: BIND(CHILD_MARK, parent, role = child → child) (docs/design/folder-marks.md) ---------------
    // A mark's parent is the root (a constant, never registered) or a registered topic, and its child the parent's own
    // child: a word page under the root, a path record under a topic. `FilesFinalValidator` judges both on a first
    // statement of either sign (codes 17 and 18: one header read at the root; two headers and the child's parent word
    // under a topic) and the target on every BIND (code 19, no read). The index files a first statement in `place`
    // and `position-authors`, as it does a named entry's, and in no roll-up. A mark's target is always its role, so
    // its only re-bind is a change of number (a pin or an unpin). Each row registers its places inside its own
    // test, like the statements about topics above.

    /// A later row's parent and six of its children, registered unmeasured: at the root the word pages `<seed>-0..5`;
    /// else the word page `<seed>` and its path records `<seed>/<seed>-0..5`. Children 3..6 are then marked by `p`
    /// (number 0, as a save leaves them): the later rows' positions, and the author's list at the parent holds three
    /// entries (as `_tagged` leaves a topic). Nobody has stated anything about children 0..3.
    function _marked(string memory seed, bool atRoot)
        internal
        returns (bytes32 parent, bytes32[6] memory kid)
    {
        _rememberTopics();
        EfsTopics.Types memory t = _topicTypes();
        Action[] memory a = new Action[](atRoot ? 6 : 13);
        bytes[] memory b = new bytes[](a.length);
        parent = EfsTopics.ROOT;
        uint256 n;
        if (!atRoot) {
            (a[0], b[0], parent) = _registerOne(t, bytes(seed));
            n = 1;
        }
        for (uint256 i; i < 6; ++i) {
            bytes memory word = bytes(string.concat(seed, "-", vm.toString(i)));
            if (atRoot) {
                (a[n], b[n], kid[i]) = _registerOne(t, word);
                ++n;
            } else {
                (Action[] memory ca, bytes[] memory cb, bytes32 id) =
                    EfsTopics.registerChild(t, parent, word, true);
                (a[n], b[n]) = (ca[0], cb[0]);
                (a[n + 1], b[n + 1]) = (ca[1], cb[1]);
                kid[i] = id;
                n += 2;
            }
        }
        _do(a, b);
        Action[] memory m = new Action[](3);
        for (uint256 i; i < 3; ++i) {
            m[i] = EfsTopics.mark(parent, kid[3 + i], 0, 0);
        }
        _do(m, new bytes[](3));
    }

    // The first statements. A first statement appends to two lists at the parent, and what an append costs depends on
    // the list: the author's own list there (the exact scope list of (author, CHILD_MARK, parent): its first entry
    // lives in the head, the rest five per word from entry 1, so a list of 1, 6, 11, ... entries opens a word) and
    // the shared `place` list (everyone's filings at the parent, when the statement files: its second entry opens
    // word 0, five per word after, so a list of 1, 5, 10, ... entries opens a word). The rows are measured with both
    // lists in use and inside a word (two entries each before k1; no append of k1 or k2 opens a word), and the
    // `mark lists` pairs below measure what a new list adds. Under a topic every measured statement has its own
    // parent, as the levels of a walk do, so the row carries the cold reads of a parent; under the root all three
    // are at the root.

    /// `kids` children of the root, registered unmeasured: the word pages `<seed>-0..`.
    function _markRootKids(string memory seed, uint256 kids)
        internal
        returns (bytes32[] memory kid)
    {
        _rememberTopics();
        EfsTopics.Types memory t = _topicTypes();
        Action[] memory a = new Action[](kids);
        bytes[] memory b = new bytes[](kids);
        kid = new bytes32[](kids);
        for (uint256 i; i < kids; ++i) {
            (a[i], b[i], kid[i]) = _registerOne(t, bytes(string.concat(seed, "-", vm.toString(i))));
        }
        _do(a, b);
    }

    /// `homes` parents (the word pages `<seed>-<h>`), each with `kids` children (the path records
    /// `<seed>-<h>/<seed>-<h>-<i>`), registered unmeasured.
    function _markTopicKids(string memory seed, uint256 homes, uint256 kids)
        internal
        returns (bytes32[] memory parent, bytes32[][] memory kid)
    {
        _rememberTopics();
        EfsTopics.Types memory t = _topicTypes();
        parent = new bytes32[](homes);
        kid = new bytes32[][](homes);
        for (uint256 h; h < homes; ++h) {
            string memory home = string.concat(seed, "-", vm.toString(h));
            Action[] memory a = new Action[](1 + 2 * kids);
            bytes[] memory b = new bytes[](a.length);
            (a[0], b[0], parent[h]) = _registerOne(t, bytes(home));
            kid[h] = new bytes32[](kids);
            for (uint256 i; i < kids; ++i) {
                (Action[] memory ca, bytes[] memory cb, bytes32 id) = EfsTopics.registerChild(
                    t, parent[h], bytes(string.concat(home, "-", vm.toString(i))), true
                );
                (a[1 + 2 * i], b[1 + 2 * i]) = (ca[0], cb[0]);
                (a[2 + 2 * i], b[2 + 2 * i]) = (ca[1], cb[1]);
                kid[h][i] = id;
            }
            _do(a, b);
        }
    }

    /// One unmeasured publication of `who` (zero: the suite's principal): first marks of kid[from .. from + n) at
    /// `parent`, number 0.
    function _markSome(address who, bytes32 parent, bytes32[] memory kid, uint256 from, uint256 n)
        internal
    {
        Action[] memory m = new Action[](n);
        for (uint256 i; i < n; ++i) {
            m[i] = EfsTopics.mark(parent, kid[from + i], 0, 0);
        }
        if (who == address(0)) {
            _do(m, new bytes[](n));
        } else {
            _as(who);
            _send(who, m);
            _as(address(0));
        }
    }

    /// A first-statement pair. The measured author is the suite's principal, or with `second` a second author, and
    /// then the principal marked every measured child first (the position exists, with one author). `deny`: the
    /// statements are "not this". `own`: the marks of other children the measured author holds at each parent
    /// before (2: its list and the shared list in use, inside a word for every measured append; 0, topics only: its
    /// list new, and without `second` the shared list new too). The second author has always written before.
    ///   root:   kids 0..3 measured, 3 the principal's extra (with `second`), 4 and 5 the author's own. The shared
    ///           list holds 2 entries before k1, or with `second` 6 (the author's two and the principal's four).
    ///   topics: four parents of three children; child 0 of parents 0..3 measured (k1 at parent 0, k2 at 1 and 2),
    ///           children 1 and 2 the author's own. With `second` the shared list holds 3 before the statement.
    function _markFirst(
        string memory key,
        string memory seed,
        bool atRoot,
        bool second,
        bool deny,
        uint256 own
    ) internal {
        address who = second ? makeAddr("gas-model second author") : address(0);
        Action[3] memory x;
        if (atRoot) {
            bytes32[] memory kid = _markRootKids(seed, 6);
            _markSome(who, EfsTopics.ROOT, kid, 4, 2);
            if (second) _markSome(address(0), EfsTopics.ROOT, kid, 0, 4);
            for (uint256 i; i < 3; ++i) {
                x[i] = _markOrDeny(EfsTopics.ROOT, kid[i], deny);
            }
        } else {
            (bytes32[] memory parent, bytes32[][] memory kid) = _markTopicKids(seed, 4, 3);
            for (uint256 h; h < 3; ++h) {
                if (own != 0) _markSome(who, parent[h], kid[h], 1, own);
                if (second) _markSome(address(0), parent[h], kid[h], 0, 1);
                x[h] = _markOrDeny(parent[h], kid[h][0], deny);
            }
            if (second) _markSome(who, parent[3], kid[3], 0, 1);
        }
        _as(who);
        _actionPair(key, x);
        _as(address(0));
    }

    function _markOrDeny(bytes32 parent, bytes32 child, bool deny)
        internal
        pure
        returns (Action memory)
    {
        return deny ? EfsTopics.denyMark(parent, child, 0, 0) : EfsTopics.mark(parent, child, 0, 0);
    }

    /// A first mark at a position nobody has stated (FIRST_BIND): one `place` filing, a new `position-authors` list,
    /// a new backlink list of the child. The child is a top-level place: the validator reads its header.
    function test_model_bind_mark_fresh_root() public {
        _markFirst("bind mark fresh root", "mk-fr", true, false, false, 2);
    }

    /// The child is a path record under a registered topic: the validator reads the parent's header, the child's
    /// header and the child's parent word.
    function test_model_bind_mark_fresh_topic() public {
        _markFirst("bind mark fresh topic", "mk-ft", false, false, false, 2);
    }

    /// A first mark by a second author of a child one author marked: one `place` filing appended UNCOUNTED, the
    /// second entry of the position's `position-authors` list and of the child's backlink list (each opens a word:
    /// the dear case for a later author, whose entry usually goes into a word in use).
    function test_model_bind_mark_second_author_root() public {
        _markFirst("bind mark second author root", "mk-sr", true, true, false, 2);
    }

    function test_model_bind_mark_second_author_topic() public {
        _markFirst("bind mark second author topic", "mk-st", false, true, false, 2);
    }

    /// A lone "not this" at a position nobody has stated (UNBIND at an UNSET head, FIRST_MASK): the validator's reads
    /// of a first mark, one `place` filing, a new `position-authors` list, no backlink entry.
    function test_model_unbind_mark_lone_root() public {
        _markFirst("unbind mark lone root", "mk-lr", true, false, true, 2);
    }

    function test_model_unbind_mark_lone_topic() public {
        _markFirst("unbind mark lone topic", "mk-lt", false, false, true, 2);
    }

    /// A first "not this" about a child another author marked (the ordinary hide): no filing and no backlink entry,
    /// the second entry of the position's `position-authors` list.
    function test_model_unbind_mark_lone_second_author() public {
        _markFirst("unbind mark lone second author root", "mk-lsr", true, true, true, 2);
    }

    function test_model_unbind_mark_lone_second_author_topic() public {
        _markFirst("unbind mark lone second author topic", "mk-lst", false, true, true, 2);
    }

    // ---- lists: an empty list and a new word (fitted: constants.lists) ---------------------------------------------
    // One first FOLDER statement by LEVEL_A in d2, measured from five states and rolled back: `m` of its own entries
    // there before it and `k` of LEVEL_B's. The author's own list (the bitmap store) takes its head on the first
    // entry and opens a word at 1, 6, 11, ... entries; the folder's shared list (the posting store, like every
    // roll-up and record list) takes its head on the first and opens a word at one entry and at every multiple of
    // five. TAG, FOLDER and folder-mark statements file in the same two stores and cost the same there (measured:
    // the same differences to the gas on all three). The dearer opening of each list is the one measured: the own
    // list at six entries (it reads the word before; 2,143 more than at one), the shared list at five (27 more).

    function _folderEntries(address who, bytes32 dir, uint256 from, uint256 n, uint256 target)
        internal
    {
        if (n == 0) return;
        _as(who);
        Action[] memory a = new Action[](n);
        for (uint256 i; i < n; ++i) {
            a[i] = _bind(Purpose.FOLDER, dir, keccak256(_bindName(from + i)), s[target + i], 0);
        }
        _send(who, a);
        _as(address(0));
    }

    function _listRow(string memory key, uint256 m, uint256 k) internal {
        uint256 snap = vm.snapshotState();
        _folderEntries(LEVEL_A, d2, 0, m, 0);
        _folderEntries(LEVEL_B, d2, 7, k, 10);
        _as(LEVEL_A);
        _exec(
            string.concat("model list ", key),
            _one1(_bind(Purpose.FOLDER, d2, keccak256(_bindName(14)), s[26], 0)),
            new bytes[](1)
        );
        _as(address(0));
        vm.revertToState(snap);
    }

    function test_model_lists() public {
        // both authors have written before (one entry each in the root folder)
        _folderEntries(LEVEL_A, rootDir, 12, 1, 30);
        _folderEntries(LEVEL_B, rootDir, 13, 1, 31);
        _listRow("inside", 2, 0); // own 2, shared 2
        _listRow("own new", 0, 2); // own 0, shared 2
        _listRow("own open", 6, 0); // own 6, shared 6
        _listRow("all new", 0, 0); // own 0, shared 0
        _listRow("posting open", 2, 3); // own 2, shared 5
        // not fitted: the cheaper openings, and both at once
        _listRow("own open at one", 1, 1); // own 1, shared 2
        _listRow("posting open at one", 0, 1); // own 0, shared 1
        _listRow("both open", 6, 4); // own 6, shared 10
    }

    // ---- a word's shape (fitted: constants.wordRule; composites: state "words") ------------------------------------
    // One topic-word/1 record a publication, each from the same state (the record lists in use) and rolled back. The
    // word rule scans every byte; at the first byte outside ASCII it loads its tables and checks the normal form,
    // and what that costs depends on the scalars: how many, whether each is in the table stretch of the one before,
    // and whether combining marks force a segment to be taken apart (src/profiles/TopicProfile.sol, TopicNfc.sol).

    function _rep(bytes memory unit, uint256 n) internal pure returns (bytes memory w) {
        for (uint256 i; i < n; ++i) {
            w = bytes.concat(w, unit);
        }
    }

    function _wordRow(string memory label, bytes memory word) internal {
        uint256 snap = vm.snapshotState();
        (Action memory x, bytes memory y) = _publish(T_TOPIC_WORD, word);
        (Action[] memory a, bytes[] memory b) = _one(x, y);
        _exec(string.concat("model word ", label), a, b);
        vm.revertToState(snap);
    }

    function _wordsSetup() internal {
        _rememberTopics();
        _settle(T_TOPIC_WORD);
    }

    /// The fitted words, each beside an ASCII word of the same length.
    function test_model_words() public {
        _wordsSetup();
        _wordRow("ascii 2", "ab");
        _wordRow("ascii 5", "tesla");
        _wordRow("ascii 36", _rep("abc", 12));
        _wordRow("ascii 210", _rep("abcdefghij", 21));
        _wordRow("ascii 255", _rep("abc", 85));
        _wordRow("e-acute", hex"c3a9");
        _wordRow("abc e-acute", hex"616263c3a9");
        _wordRow("12 kanji", _rep(hex"e697a5", 12));
        _wordRow("85 kanji", _rep(hex"e697a5", 85));
        // 21 times U+00E9 U+043C U+65E5 U+AC01: each scalar in another stretch of both tables than the one before
        _wordRow("four scripts 21 times", _rep(hex"c3a9d0bce697a5eab081", 21));
        // two more words of letters alone, each scalar far from the one before in the tables: U+1EBF U+043C 51 times,
        // and U+1EBF U+0434 U+D55C U+05D0 25 times. wordRule.wideScalar is the dearest of the three a scalar.
        _wordRow("e-circumflex-acute and em 51 times", _rep(hex"e1babfd0bc", 51));
        _wordRow("four far scripts 25 times", _rep(hex"e1babfd0b4ed959cd790", 25));
        // the dearest admitted word found (test/profiles/TopicNfcVectors.t.sol `_dearestFound`, the same bytes)
        _wordRow("dearest found", _dearestFound());
    }

    /// The dearest admitted word found by the search of test/profiles/TopicNfcVectors.t.sol (`_dearestFound` there,
    /// the same bytes; its GRAMMAR_GAS_CEILING is a ceiling on the check for this word): U+0626, then U+16127
    /// sixty-two times, U+200C, U+076B. U+16127 is a starter that can also join the scalar before it, so each one
    /// starts a segment check that takes in the one before; it is Transparent, so the one U+200C between the two
    /// joining letters makes the scan walk all sixty-two.
    function _dearestFound() internal pure returns (bytes memory) {
        return bytes.concat(hex"d8a6", _rep(hex"f09684a7", 62), hex"e2808c", hex"ddab");
    }

    function _overlays(bytes memory letter, uint256 n) internal pure returns (bytes memory w) {
        w = letter;
        for (uint256 i; i < n; ++i) {
            w = bytes.concat(w, bytes2(uint16(0xccb4 + (i % 3))));
        }
    }

    /// Composites (never fitted): words of many shapes, each a publication of its own.
    function test_model_validate_words() public {
        _wordsSetup();
        _wordRow("validate cafe", bytes(unicode"café"));
        _wordRow("validate moskva", bytes(unicode"москва"));
        _wordRow("validate nihongo", bytes(unicode"日本語"));
        _wordRow("validate hiragana", bytes(unicode"にほんご"));
        _wordRow("validate katakana voiced", bytes(unicode"ガギグゲゴ"));
        _wordRow("validate greek", bytes(unicode"ελληνικά"));
        _wordRow("validate angstrom", bytes(unicode"ångström"));
        _wordRow("validate naive-cafe", bytes(unicode"naïve-café"));
        _wordRow("validate hangul", bytes(unicode"한국어"));
        _wordRow("validate tieng-viet", bytes(unicode"tiếng-việt"));
        _wordRow("validate arabic", bytes(unicode"العربية"));
        _wordRow("validate hebrew", bytes(unicode"עברית"));
        _wordRow("validate japanese mixed", bytes(unicode"日本語のテキスト"));
        _wordRow("validate thai", bytes(unicode"ภาษาไทย"));
        _wordRow("validate thai tone mark", hex"e0b899e0b989e0b8b2");
        _wordRow("validate hindi", hex"e0a4b9e0a4bfe0a4a8e0a58de0a4a6e0a580");
        _wordRow("validate hebrew points", hex"d7a9d6b8d7812dd79cd795d79d");
        _wordRow("validate x 10 acutes", bytes.concat("x", _rep(hex"cc81", 10)));
        _wordRow("validate 85 hangul", _rep(hex"eab081", 85));
        _wordRow("validate 127 e-acute", _rep(hex"c3a9", 127));
        _wordRow("validate 126 e-acute cyrillic", _rep(hex"c3a9d0bc", 63));
        _wordRow("validate 63 four-byte", _rep(hex"f0a08080", 63));
        _wordRow("validate 42 hangul with trailing jamo", _rep(hex"eab081e186a8", 42));
        _wordRow("validate 85 x acute", _rep(hex"78cc81", 85));
        _wordRow("validate 36 e-circumflex-acute 2 overlays", _rep(_overlays(hex"e1babf", 2), 36));
        _wordRow("validate e-circumflex-acute 126 overlays", _overlays(hex"e1babf", 126));
        _wordRow("validate ascii 100", _rep("abcde", 20));
        _wordRow("validate ascii 255 dots", _rep("a.b", 85));
        // the seven named shapes of test/profiles/TopicNfcVectors.t.sol (`test_the_dearest_words_are_within_the_
        // ceiling`), the same bytes, each a whole registration
        _wordRow("validate ceiling dearest found", _dearestFound());
        _wordRow(
            "validate ceiling 01df 05c2 and 16127",
            bytes.concat(
                hex"c79fd782", _rep(hex"f09684a7", 35), hex"cc81", _rep(hex"f09684a7", 27), "a"
            )
        );
        _wordRow("validate ceiling 63 times 16127", bytes.concat(_rep(hex"f09684a7", 63), "aaa"));
        _wordRow(
            "validate ceiling 16121 and 113c5 by turns",
            bytes.concat(_rep(hex"f09684a1f0918f85", 31), hex"f09684a1", "aaa")
        );
        _wordRow(
            "validate ceiling a letter and 63 times 16121",
            bytes.concat("aaa", _rep(hex"f09684a1", 63))
        );
        _wordRow(
            "validate ceiling e-acute 0316 63 times", bytes.concat(_rep(hex"c3a9cc96", 63), "aaa")
        );
        _wordRow("validate ceiling e-circumflex-acute 126 overlays", _overlays(hex"e1babf", 126));
        // the dearest word of the second task, a fitted row then
        _wordRow("validate 51 times e-circumflex-acute overlay", _rep(hex"e1babfccb4", 51));
        // the two scalars that join the one before and are letters, not marks (U+16D67, U+16D68, Kirat Rai vowel
        // signs): a planner's class must name them
        _wordRow("validate 63 times 16d68", bytes.concat(_rep(hex"f096b5a8", 63), "aaa"));
        _wordRow(
            "validate 16d43 16d67 31 times", bytes.concat(_rep(hex"f096b583f096b5a7", 31), "aaa")
        );
        // ordinary words with a mark: Yoruba (a mark after a letter that has no composed form with it), Bengali and
        // Tamil (vowel signs; U+09BE is one that can join)
        _wordRow("validate yoruba", hex"e1bb8dcc8072e1bb8dcc80");
        _wordRow("validate bengali", bytes(unicode"বাংলা"));
        _wordRow("validate tamil", bytes(unicode"தமிழ்"));
        // letters alone: a four-byte scalar and an accented letter by turns
        _wordRow("validate 20000 and e-acute 42 times", _rep(hex"f0a08080c3a9", 42));
    }

    // ---- a text tagged at a topic, with the topic's registration (composites) --------------------------------------

    function _thread(string memory seed) internal pure returns (bytes[] memory w) {
        w = new bytes[](3);
        w[0] = bytes(string.concat("texts", seed));
        w[1] = bytes(string.concat("talk", seed));
        w[2] = bytes(string.concat("poll", seed));
    }

    /// The three word pages and two path records of `words`, the text, and its tag at the path: one publication.
    function _firstPost(string memory key, bytes[] memory words, bytes memory text)
        internal
        returns (bytes32 id)
    {
        (Action[] memory ra, bytes[] memory rb, bytes32 path) =
            EfsTopics.registerPath(_topicTypes(), words);
        Action[] memory a = new Action[](2);
        bytes[] memory b = new bytes[](2);
        (a[0], b[0]) = _publish(T_TEXT, text);
        a[1] = _bind(Purpose.TAG, path, _id(T_TEXT, text), _id(T_TEXT, text), 0);
        (a, b) = EfsFiles.concat(ra, rb, a, b);
        assertEq(a.length, 7, "three pages, two paths, the text, the tag");
        _exec(key, a, b);
        return path;
    }

    function _laterPost(string memory key, bytes32 path, bytes memory text) internal {
        Action[] memory a = new Action[](2);
        bytes[] memory b = new bytes[](2);
        (a[0], b[0]) = _publish(T_TEXT, text);
        a[1] = _bind(Purpose.TAG, path, _id(T_TEXT, text), _id(T_TEXT, text), 0);
        _exec(key, a, b);
    }

    /// The SDK's text-at-a-topic save (sdk-v2 packages/sdk/test/integration/texts.test.ts), by an author who has
    /// written before, on a chain with no topic yet: a first post registers the thread's three words and two paths
    /// and tags a 61-byte text there (every list it touches empty or one entry long); the same author's next posts
    /// there (the lists hold one entry: every append opens a word; then two and three: inside a word); and a first
    /// post at a second new thread once the chain holds the first (the record lists in use).
    function test_model_validate_text_posts() public {
        _rememberTopics();
        _folderEntries(LEVEL_A, rootDir, 12, 1, 30);
        _as(LEVEL_A);
        bytes32 path = _firstPost(
            "model validate text tagged at a new 3-word topic",
            _thread("k3j9x2ab"),
            "First post (k3j9x2ab): the paper theme reads best on a phone."
        );
        _laterPost(
            "model validate text tagged at that topic, a second post",
            path,
            "Second post (k3j9x2ab), by the same author."
        );
        _laterPost(
            "model validate text tagged at that topic, a third post",
            path,
            "Third post, same author."
        );
        _laterPost(
            "model validate text tagged at that topic, a fourth post",
            path,
            "Fourth post, same author"
        );
        _firstPost(
            "model validate text tagged at a second new 3-word topic",
            _thread("zz81qq07"),
            "First post (zz81qq07): another thread, all of it new today.."
        );
        _as(address(0));
    }

    /// The later statements on the author's three marks at one parent (`which` 0 a mask, 1 a release, 2 a restore
    /// after unmeasured masks, 3 a change of number: 0 → PINNED, a re-bind to the same child). No law of the
    /// validator reads anything for them, so a parent that is the root and one that is a topic cost the same.
    function _markLater(string memory key, string memory seed, bool atRoot, uint256 which)
        internal
    {
        (bytes32 parent, bytes32[6] memory kid) = _marked(seed, atRoot);
        if (which == 2) {
            Action[] memory m = new Action[](3);
            for (uint256 i; i < 3; ++i) {
                m[i] = EfsTopics.denyMark(parent, kid[3 + i], 1, 0);
            }
            _do(m, new bytes[](3));
        }
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            bytes32 c = kid[3 + i];
            x[i] = which == 0
                ? EfsTopics.denyMark(parent, c, 1, 0)
                : which == 1
                    ? EfsTopics.releaseMark(parent, c, 1)
                    : which == 2
                        ? EfsTopics.mark(parent, c, 2, 0)
                        : EfsTopics.mark(parent, c, 1, EfsTopics.PINNED);
        }
        _actionPair(key, x);
    }

    /// A pin (or an unpin): BIND on a BOUND head to the same child with a new number, a REBIND.
    function test_model_bind_mark_number_change() public {
        _markLater("bind mark number change", "mk-n", true, 3);
    }

    /// "Not this" on the author's own mark: UNBIND from BOUND (transition MASK).
    function test_model_unbind_mark() public {
        _markLater("unbind mark", "mk-m", true, 0);
    }

    /// A mark taken back: RELEASE from BOUND (the cascade when a folder empties).
    function test_model_release_mark() public {
        _markLater("release mark", "mk-r", true, 1);
    }

    /// A mark again after "not this": BIND from MASKED to the kept child (transition RESTORE; revision 2 before it).
    function test_model_restore_mark() public {
        _markLater("restore mark", "mk-s", true, 2);
    }

    /// A mark after a lone "not this" (the binding's second statement: revision 1 before it, its history word 0
    /// opens; the head never bound, so the kernel writes its stored target fresh). A child can be marked at its own
    /// parent only, so its backlink list grows by other authors' marks of it: a second author marks each child once
    /// first, and the yes's backlink append takes a fresh word (the dearer case, as `bind tag after no`).
    function test_model_bind_mark_after_no() public {
        (bytes32 parent, bytes32[6] memory kid) = _marked("mk-an", true);
        Action[] memory m = new Action[](3);
        for (uint256 i; i < 3; ++i) {
            m[i] = EfsTopics.denyMark(parent, kid[i], 0, 0);
        }
        _do(m, new bytes[](3));
        for (uint256 i; i < 3; ++i) {
            m[i] = EfsTopics.mark(parent, kid[i], 0, 0);
        }
        _as(LEVEL_B);
        _send(LEVEL_B, m);
        _as(address(0));
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            x[i] = EfsTopics.mark(parent, kid[i], 1, 0);
        }
        _actionPair("bind mark after no", x);
    }

    /// The per-Type inputs of the floor quote (design §10.4) for every Type the model prices: how many leading body
    /// words are references (`freshPerRef` each, on every publish) and how many digest specs name the Type
    /// (`freshPerDigestSpec` each, on a fresh record). `tools/gas-model.mjs` copies them into `floor.types`.
    function test_model_floor_types() public {
        _rememberTopics();
        string[13] memory names = [
            "files-root/1",
            "files-child/1",
            "files-directory/1",
            "files-name/3",
            "files-bytes/1",
            "files-content/1",
            "files-external/1",
            "directory-alias/1",
            "realm-notice/1",
            "files-span/1",
            "topic-word/1",
            "topic/1",
            "text/1"
        ];
        for (uint8 t; t < 13; ++t) {
            emit log_named_uint(
                string.concat("model type ", names[t], " refs"),
                r.registry.typeInfo(typeIds[t]).refCount
            );
            emit log_named_uint(
                string.concat("model type ", names[t], " specs"),
                r.g.index.digestSpecCount(typeIds[t])
            );
        }
    }

    function test_model_withdraw() public {
        Action[3] memory x;
        for (uint256 i; i < 3; ++i) {
            (, uint64 first,,,) = r.hot.recordHeader(c[26 + i]);
            x[i].kind = ActionKind.WITHDRAW;
            x[i].target = bytes32(uint256(first));
        }
        _actionPair("withdraw", x);
    }

    /// Composite (never fitted): a first tag on an existing 6-word path, every list existing (the author tagged two
    /// other things at the deepest topic, so each proper ancestor's roll-ups hold two entries).
    function test_model_validate_deep_tag_lists_exist() public {
        bytes32[] memory t = _levelPath("lvl-w");
        _levelAuthors(t);
        _tagAll(LEVEL_A, t[5], _things2(21));
        _as(LEVEL_A);
        _exec(
            "model validate tag 6 words all existing",
            _one1(_bind(Purpose.TAG, t[5], s[20], s[20], 0)),
            new bytes[](1)
        );
        _as(address(0));
    }

    // ---- 6. first write ---------------------------------------------------------------------------------------------

    /// CREATE(salt) + PUBLISH(files-directory/1, (who, salt)) by `who`, measured under `label`.
    function _seedAs(string memory label, address who, bytes32 salt) internal {
        bytes32 saved = p;
        p = Keys.principalFor(who, r.hot.realmOrigin());
        (Action memory x1, bytes memory y1) = _publish(T_DIRECTORY, EfsFiles.directoryBody(p, salt));
        (Action[] memory a, bytes[] memory b) = _two(_create(salt), "", x1, y1);
        sender = who;
        _exec(label, a, b);
        sender = address(0);
        p = saved;
    }

    function test_model_first_write() public {
        address fresh = makeAddr("gas-model fresh principal");
        address warm = makeAddr("gas-model warm principal");
        // the warm principal writes once (unmeasured label), then both publish the same shape
        _seedAs("gas-model warm principal first publication", warm, _salt("first", 0));
        _seedAs("model first write fresh", fresh, _salt("first", 1));
        _seedAs("model first write warm", warm, _salt("first", 1));
    }

    // ---- 6b. first use: two kinds in one publication (fitted: constants.first of gas/model.json) -------------------
    // A pair row prices the SECOND action of a kind in a publication (k2 - k1); what the first costs beyond it is that
    // kind's first use (2*k1 - k2 against CREATE's, the cheapest). Two kinds in one publication share part of their
    // first use. Each row here publishes the first action of two pair rows (their k1 publications) together, from the
    // state both k1 rows are measured in, so k1(A) + k1(B) - cross(A, B) is the cost of a publication with no action
    // plus what the two kinds share: two new PUBLISHes, two binds, or a PUBLISH and a bind.

    uint8 internal constant X_ROOT = 0;
    uint8 internal constant X_NAME = 1;
    uint8 internal constant X_DIRECTORY = 2;
    uint8 internal constant X_WORD = 3;
    uint8 internal constant X_TEXT = 4;
    uint8 internal constant X_TOPIC = 5;
    uint8 internal constant X_HEAD = 6;
    uint8 internal constant X_FOLDER = 7;
    uint8 internal constant X_TAG = 8;

    bytes internal crossTopicBody; // the first body of "pub topic" (test_model_publish_topic), set by its setup

    /// The pair row a cross kind repeats the first action of.
    function _crossName(uint8 k) internal pure returns (string memory) {
        if (k == X_ROOT) return "pub root f0";
        if (k == X_NAME) return "pub name 12";
        if (k == X_DIRECTORY) return "pub directory";
        if (k == X_WORD) return "pub topic word 12";
        if (k == X_TEXT) return "pub text 24";
        if (k == X_TOPIC) return "pub topic";
        if (k == X_HEAD) return "bind head fresh";
        if (k == X_FOLDER) return "bind folder fresh file";
        return "bind tag fresh";
    }

    /// The unmeasured setup of a kind's pair row.
    function _crossSetup(uint8 k) internal {
        if (k == X_WORD || k == X_TEXT) _rememberTopics();
        if (k == X_TAG) _taggedInUse();
        if (k == X_FOLDER) _folderInUse();
        if (k == X_TOPIC) crossTopicBody = _topicRowSetup()[0];
    }

    /// The last step of a Topics Type's pair row: its record lists in use (after both kinds' setups, which publish).
    function _crossSettle(uint8 k) internal {
        if (k == X_WORD) _settle(T_TOPIC_WORD);
        if (k == X_TEXT) _settle(T_TEXT);
        if (k == X_TOPIC) _settle(T_TOPIC);
    }

    /// The first action of a kind's pair row (its k1 publication).
    function _crossAction(uint8 k) internal view returns (Action memory x, bytes memory y) {
        if (k == X_ROOT) {
            return _publish(T_ROOT, EfsFiles.rootBody(s[17], _payload(100, _salt("root0", 0))));
        }
        if (k == X_NAME) return _publish(T_NAME, _nm(1000, 12));
        if (k == X_DIRECTORY) {
            return _publish(T_DIRECTORY, EfsFiles.directoryBody(p, _salt("pub-d", 0)));
        }
        if (k == X_WORD) return _publish(T_TOPIC_WORD, _nm(2000, 12));
        if (k == X_TEXT) return _publish(T_TEXT, abi.encodePacked("Label ", _nm(4000, 18)));
        if (k == X_TOPIC) return _publish(T_TOPIC, crossTopicBody);
        if (k == X_HEAD) return (_bind(Purpose.HEAD, s[5], 0, roots[5], 0), "");
        if (k == X_FOLDER) {
            return (_bind(Purpose.FOLDER, d2, keccak256(_bindName(0)), s[26], 0), "");
        }
        return (_bind(Purpose.TAG, TOPIC, s[30], s[30], 0), "");
    }

    function _cross(uint8 ka, uint8 kb) internal {
        _crossSetup(ka);
        _crossSetup(kb);
        _crossSettle(ka);
        _crossSettle(kb);
        (Action memory xa, bytes memory ya) = _crossAction(ka);
        (Action memory xb, bytes memory yb) = _crossAction(kb);
        (Action[] memory a, bytes[] memory b) = _two(xa, ya, xb, yb);
        _exec(string.concat("model cross ", _crossName(ka), " + ", _crossName(kb)), a, b);
    }

    // two new PUBLISHes of different shapes
    function test_model_cross_root_name() public {
        _cross(X_ROOT, X_NAME);
    }

    function test_model_cross_root_directory() public {
        _cross(X_ROOT, X_DIRECTORY);
    }

    function test_model_cross_name_directory() public {
        _cross(X_NAME, X_DIRECTORY);
    }

    function test_model_cross_word_root() public {
        _cross(X_WORD, X_ROOT);
    }

    function test_model_cross_text_root() public {
        _cross(X_TEXT, X_ROOT);
    }

    function test_model_cross_word_name() public {
        _cross(X_WORD, X_NAME);
    }

    // two first binds of different purposes
    function test_model_cross_head_folder() public {
        _cross(X_HEAD, X_FOLDER);
    }

    function test_model_cross_tag_folder() public {
        _cross(X_TAG, X_FOLDER);
    }

    function test_model_cross_tag_head() public {
        _cross(X_TAG, X_HEAD);
    }

    // a new PUBLISH and a first bind
    function test_model_cross_root_head() public {
        _cross(X_ROOT, X_HEAD);
    }

    function test_model_cross_root_folder() public {
        _cross(X_ROOT, X_FOLDER);
    }

    function test_model_cross_name_head() public {
        _cross(X_NAME, X_HEAD);
    }

    function test_model_cross_name_folder() public {
        _cross(X_NAME, X_FOLDER);
    }

    function test_model_cross_word_folder() public {
        _cross(X_WORD, X_FOLDER);
    }

    function test_model_cross_topic_folder() public {
        _cross(X_TOPIC, X_FOLDER);
    }

    // ---- 7. validation composites (never fitted) --------------------------------------------------------------------

    function test_model_validate_recipes() public {
        // create file: CREATE, PUBLISH root form 0 (18-byte document), PUBLISH name (10 B), BIND HEAD, BIND FOLDER
        (Action[] memory a, bytes[] memory b, bytes32 file, bytes32 rootRec) = EfsFiles.createFile(
            _types(), p, d2, _salt("v", 0), "readme.txt", "Meeting at 10:00.\n", true
        );
        _exec("model validate create file", a, b);
        // edit: PUBLISH child form 0 (18-byte document) + HEAD rebind
        (a, b,) = EfsFiles.edit(_types(), file, rootRec, "Meeting at 11:00.\n", 1);
        _exec("model validate edit", a, b);
        // rename + move (EfsFiles.move): PUBLISH name (9 B), RELEASE (d2, readme.txt), BIND (rootDir, notes.txt)
        a = new Action[](3);
        b = new bytes[](3);
        (a[0], b[0]) = _name("notes.txt");
        a[1] = _bindKind(ActionKind.RELEASE, Purpose.FOLDER, d2, keccak256("readme.txt"), 0, 1);
        a[2] = _bind(Purpose.FOLDER, rootDir, keccak256("notes.txt"), file, 0);
        _exec("model validate rename move", a, b);
    }

    /// The ordinary state (the author's lists exist): a file created in a folder that already holds one of the
    /// author's files (d2 after an unmeasured `first.txt`); a second edit of that file; and a rename + move into a
    /// folder that already holds the author's entries (d1, nine entries from setUp).
    function test_model_validate_recipes_lists_exist() public {
        (Action[] memory a, bytes[] memory b,,) = EfsFiles.createFile(
            _types(), p, d2, _salt("v", 1), "first.txt", "Meeting at 09:00.\n", true
        );
        _do(a, b);
        bytes32 file;
        bytes32 rootRec;
        (a, b, file, rootRec) = EfsFiles.createFile(
            _types(), p, d2, _salt("v", 0), "readme.txt", "Meeting at 10:00.\n", true
        );
        _exec("model validate create file lists exist", a, b);
        bytes32 child;
        (a, b, child) = EfsFiles.edit(_types(), file, rootRec, "Meeting at 11:00.\n", 1);
        _do(a, b);
        (a, b,) = EfsFiles.edit(_types(), file, child, "Meeting at 12:00.\n", 2);
        _exec("model validate edit lists exist", a, b);
        a = new Action[](3);
        b = new bytes[](3);
        (a[0], b[0]) = _name("notes.txt");
        a[1] = _bindKind(ActionKind.RELEASE, Purpose.FOLDER, d2, keccak256("readme.txt"), 0, 1);
        a[2] = _bind(Purpose.FOLDER, d1, keccak256("notes.txt"), file, 0);
        _exec("model validate rename move lists exist", a, b);
    }

    /// A file at a shared path: the FOLDER place is a registered topic (`FilesFinalValidator`, the parent law), priced
    /// by the folder rows. `/shared/docs` is registered unmeasured; then the create-file recipe as the first entry at
    /// the path, the same recipe again (the author's lists at the path exist), and a file at a path that is new: the
    /// word page `notes` and the path record `/shared/notes` ahead of the recipe, in one publication.
    function test_model_validate_file_at_path() public {
        _rememberTopics();
        EfsTopics.Types memory tt = _topicTypes();
        bytes[] memory w = new bytes[](2);
        (w[0], w[1]) = (bytes("shared"), bytes("docs"));
        (Action[] memory a, bytes[] memory b, bytes32 path) = EfsTopics.registerPath(tt, w);
        _do(a, b);
        (a, b,,) = EfsFiles.createFile(
            _types(), p, path, _salt("vp", 0), "readme.txt", "Meeting at 10:00.\n", true
        );
        _exec("model validate create file at a path", a, b);
        (a, b,,) = EfsFiles.createFile(
            _types(), p, path, _salt("vp", 1), "second.txt", "Meeting at 11:00.\n", true
        );
        _exec("model validate create file at a path lists exist", a, b);
        (Action[] memory ra, bytes[] memory rb, bytes32 fresh) =
            EfsTopics.registerChild(tt, EfsTopics.wordPageId(tt.word, "shared"), "notes", true);
        (Action[] memory ca, bytes[] memory cb,,) = EfsFiles.createFile(
            _types(), p, fresh, _salt("vp", 2), "readme.txt", "Meeting at 12:00.\n", false
        );
        a = new Action[](ra.length + ca.length);
        b = new bytes[](ra.length + ca.length);
        for (uint256 i; i < ra.length; ++i) {
            (a[i], b[i]) = (ra[i], rb[i]);
        }
        for (uint256 i; i < ca.length; ++i) {
            (a[ra.length + i], b[ra.length + i]) = (ca[i], cb[i]);
        }
        assertEq(a.length, 6, "word page, path, CREATE, root, HEAD, FOLDER");
        _exec("model validate create file at a new path", a, b);
    }

    function test_model_validate_two_chunks() public {
        (Action memory x0, bytes memory y0) =
            _publish(T_BYTES, EfsFiles.bytesBody(_payload(8160, _salt("two", 0))));
        (Action memory x1, bytes memory y1) =
            _publish(T_BYTES, EfsFiles.bytesBody(_payload(8160, _salt("two", 1))));
        (Action[] memory a, bytes[] memory b) = _two(x0, y0, x1, y1);
        _exec("model validate two chunks", a, b);
    }

    function test_model_validate_40kb_last_publication() public {
        EfsFiles.Types memory t = _types();
        bytes memory payload = _payload(40_000, "large file");
        (Action[] memory a, bytes[] memory b, bytes32 descriptor) =
            EfsFiles.storeContent(t, payload, 8160, "");
        (Action[] memory fa, bytes[] memory fb,,) =
            EfsFiles.createFileRef(t, p, rootDir, keccak256("big.bin"), "big.bin", descriptor, true);
        (a, b) = EfsFiles.concat(a, b, fa, fb);
        uint256[] memory ends = EfsFiles.split(b, 64, 16_384);
        assertEq(ends.length, 3);
        uint256 from;
        for (uint256 i; i < 2; ++i) {
            (Action[] memory xa, bytes[] memory xb) = EfsFiles.slice(a, b, from, ends[i]);
            _do(xa, xb);
            from = ends[i];
        }
        (Action[] memory la, bytes[] memory lb) = EfsFiles.slice(a, b, from, ends[2]);
        // c4 (7,360-byte payload), 4 spans, the descriptor, CREATE, root form 1, name, HEAD, FOLDER
        assertEq(la.length, 11);
        assertEq(lb[0].length, 7392);
        _exec("model validate 40kb last publication", la, lb);
    }

    // ---- 8. later statements across places and in long lists (validation composites, never fitted) -------------
    // The later-statement rows (masks, releases, restores, number changes; folder masks, releases, re-binds) are
    // measured at ONE topic or folder whose lists are short. Two ordinary states cost more per statement: the bitmap
    // store rewrites a scope head on every later statement (`setBit` and `stamp` write `lastMutation`), so statements
    // at distinct places rewrite one head each, where statements at one place rewrite one between them; and from an
    // author's entry 48 at a place the live bit is in a bits word of its own (a restore of an entry alone in its word
    // writes a fresh slot), found by `RealmIndex._entryIndex`, a bisection of the author's list there with one store
    // call per probe. The composites below are whole publications in those states. Each builds its state unmeasured
    // with gas metering paused (fillers are first tags of address-shaped things, or folder entries naming s[39], in
    // publications of at most 64 actions); the measured statements are about file subjects, as the rows' are.
    //
    // Sizes: 32 statements for the homogeneous shapes across places (a bulk edit: half the action limit, where the
    // per-statement error has nearly reached its asymptote), 16 at 1,024 entries and 8 at 4,096 (the state those
    // lists need: 16,400 and 32,776 filler tags), and six statements for the two mixed publications (what a person
    // sends: untag one file from six topics, delete six files from three folders).

    uint256 internal constant ACROSS = 32;

    /// `a` and `b` in unmeasured publications of at most `per` actions.
    function _doIn(Action[] memory a, bytes[] memory b, uint256 per) internal {
        for (uint256 from; from < a.length; from += per) {
            uint256 m = a.length - from < per ? a.length - from : per;
            Action[] memory x = new Action[](m);
            bytes[] memory y = new bytes[](m);
            for (uint256 j; j < m; ++j) {
                (x[j], y[j]) = (a[from + j], b[from + j]);
            }
            _do(x, y);
        }
    }

    /// `n` one-word topics `<seed><i>`, registered unmeasured.
    function _topicsN(string memory seed, uint256 n) internal returns (bytes32[] memory t) {
        _rememberTopics();
        EfsTopics.Types memory tt = _topicTypes();
        t = new bytes32[](n);
        Action[] memory a = new Action[](n);
        bytes[] memory b = new bytes[](n);
        for (uint256 i; i < n; ++i) {
            (Action[] memory x, bytes[] memory y, bytes32 id) =
                EfsTopics.registerWord(tt, bytes(string.concat(seed, vm.toString(i))));
            (a[i], b[i], t[i]) = (x[0], y[0], id);
        }
        _doIn(a, b, 32);
    }

    /// An address-shaped thing (target kind ADDRESS), distinct per (seed, i, j).
    function _filler(string memory seed, uint256 i, uint256 j) internal pure returns (bytes32) {
        return
            bytes32(
                uint256(uint160(uint256(keccak256(abi.encode("gas-model filler", seed, i, j)))))
            );
    }

    /// The author's tags at `k` new topics: at topic i, `fill` first tags of fillers, then a first tag of s[i]
    /// (entry `fill` of the author's list there). Unmeasured, gas metering paused. Returns (topics, things).
    function _tagsAcross(string memory seed, uint256 k, uint256 fill)
        internal
        returns (bytes32[] memory t, bytes32[] memory th)
    {
        vm.pauseGasMetering();
        t = _topicsN(seed, k);
        th = new bytes32[](k);
        if (fill != 0) {
            Action[] memory f = new Action[](k * fill);
            for (uint256 i; i < k; ++i) {
                for (uint256 j; j < fill; ++j) {
                    bytes32 x = _filler(seed, i, j);
                    f[i * fill + j] = _bind(Purpose.TAG, t[i], x, x, 0);
                }
            }
            _doIn(f, new bytes[](k * fill), 64);
        }
        Action[] memory a = new Action[](k);
        for (uint256 i; i < k; ++i) {
            th[i] = s[i];
            a[i] = _bind(Purpose.TAG, t[i], s[i], s[i], 0);
        }
        _do(a, new bytes[](k));
        vm.resumeGasMetering();
    }

    /// One later statement per (topics[i], things[i]) on the author's asserted (revision 1) or, for a restore,
    /// masked (revision 2) head: `which` 0 a mask, 1 a release, 2 a restore, 3 a number change (0 -> 75).
    function _tagLater(bytes32[] memory tp, bytes32[] memory th, uint256 which)
        internal
        pure
        returns (Action[] memory a)
    {
        a = new Action[](tp.length);
        for (uint256 i; i < tp.length; ++i) {
            a[i] = which == 0
                ? EfsFiles.unbind(Purpose.TAG, tp[i], th[i], 1)
                : which == 1
                    ? EfsFiles.release(Purpose.TAG, tp[i], th[i], 1)
                    : which == 2
                        ? _bind(Purpose.TAG, tp[i], th[i], th[i], 2)
                        : EfsFiles.bindWithStrength(Purpose.TAG, tp[i], th[i], th[i], 1, 75);
        }
    }

    /// Set by the two tests whose masks row is fitted (constants.laterProbe: one probe of the index's search of the
    /// author's list): its label is then "model later probe tag masks <what>".
    bool internal probeRow;

    /// Measures, each from the current state: masks, releases, restores (after unmeasured masks) and, when
    /// `numbers`, number changes of the author's tags (tp[i], th[i]), as "model validate tag <kind> <what>".
    function _measureTagLater(
        string memory what,
        bytes32[] memory tp,
        bytes32[] memory th,
        bool numbers
    ) internal {
        uint256 n = tp.length;
        uint256 snap = vm.snapshotState();
        _exec(
            string.concat(
                probeRow ? "model later probe tag masks " : "model validate tag masks ", what
            ),
            _tagLater(tp, th, 0),
            new bytes[](n)
        );
        vm.revertToState(snap);
        _exec(
            string.concat("model validate tag releases ", what),
            _tagLater(tp, th, 1),
            new bytes[](n)
        );
        vm.revertToState(snap);
        vm.pauseGasMetering();
        _do(_tagLater(tp, th, 0), new bytes[](n));
        vm.resumeGasMetering();
        _exec(
            string.concat("model validate tag restores ", what),
            _tagLater(tp, th, 2),
            new bytes[](n)
        );
        vm.revertToState(snap);
        if (numbers) {
            _exec(
                string.concat("model validate tag number changes ", what),
                _tagLater(tp, th, 3),
                new bytes[](n)
            );
            vm.revertToState(snap);
        }
    }

    /// 32 topics, the author's list at each holding one entry (the measured tag): the cross-place case alone.
    function test_model_validate_later_tags_across() public {
        probeRow = true; // one probe a statement: the low row of constants.laterProbe
        (bytes32[] memory t, bytes32[] memory th) = _tagsAcross("lx-", ACROSS, 0);
        _measureTagLater("across topics", t, th, true);
    }

    /// 32 topics, the author's list at each holding 49 entries, the measured tag entry 48: alone in its bits word,
    /// so a mask clears that word to zero and a restore after it writes a fresh slot.
    function test_model_validate_later_tags_entry48() public {
        (bytes32[] memory t, bytes32[] memory th) = _tagsAcross("l48-", ACROSS, 48);
        _measureTagLater("at entry 48 across topics", t, th, false);
    }

    /// 16 topics, the author's list at each holding 1,025 entries, the measured tag entry 1,024 (the floor's claim:
    /// eleven bisection probes, alone in its bits word).
    function test_model_validate_later_tags_entry1024() public {
        (bytes32[] memory t, bytes32[] memory th) = _tagsAcross("lk-", 16, 1024);
        _measureTagLater("at entry 1024 across topics", t, th, false);
    }

    /// BEYOND THE CLAIM (the floor's documented exception): 8 topics, the author's list at each holding 4,097
    /// entries, the measured tag entry 4,096 (thirteen probes, alone in its bits word).
    function test_model_validate_later_tags_entry4096() public {
        (bytes32[] memory t, bytes32[] memory th) = _tagsAcross("l4k-", 8, 4096);
        _measureTagLater("at entry 4096 across topics", t, th, false);
    }

    /// One topic whose author's list holds 1,025 entries; the measured tags are entries 32, 64, ..., 1,024 (spread,
    /// so the bisections share few probes): a long list at one place.
    function test_model_validate_later_tags_one_topic_1024() public {
        vm.pauseGasMetering();
        bytes32 t = _topicsN("l1k-", 1)[0];
        Action[] memory f = new Action[](1025);
        bytes32[] memory tp = new bytes32[](ACROSS);
        bytes32[] memory th = new bytes32[](ACROSS);
        for (uint256 e; e < 1025; ++e) {
            bytes32 x = _filler("l1k", 0, e);
            if (e != 0 && e % 32 == 0) {
                x = s[e / 32 - 1];
                (tp[e / 32 - 1], th[e / 32 - 1]) = (t, x);
            }
            f[e] = _bind(Purpose.TAG, t, x, x, 0);
        }
        _doIn(f, new bytes[](1025), 64);
        vm.resumeGasMetering();
        _measureTagLater("of 32 entries of 1025 at one topic", tp, th, false);
    }

    /// Folder entries of the author: name record `_nm(base + i, 12)` bound in `d` to `target`.
    function _entry(bytes32 d, uint256 nameIndex, bytes32 target)
        internal
        pure
        returns (Action memory)
    {
        return _bind(Purpose.FOLDER, d, keccak256(_nm(nameIndex, 12)), target, 0);
    }

    /// PUBLISHes of the name records `_nm(from .. from + n, 12)` and of `k` folders of p (salts `<seed>` i).
    function _namesAndFolders(string memory seed, uint256 from, uint256 n, uint256 k)
        internal
        returns (bytes32[] memory d)
    {
        Action[] memory a = new Action[](n + k);
        bytes[] memory b = new bytes[](n + k);
        for (uint256 i; i < n; ++i) {
            (a[i], b[i]) = _name(_nm(from + i, 12));
        }
        d = new bytes32[](k);
        for (uint256 i; i < k; ++i) {
            (a[n + i], b[n + i]) = _publish(T_DIRECTORY, EfsFiles.directoryBody(p, _salt(seed, i)));
            d[i] = _id(T_DIRECTORY, b[n + i]);
        }
        _doIn(a, b, 64);
    }

    /// `which` 0 a mask, 1 a release, 2 a re-bind (to s[32 + i % 8]), 3 a restore (after a mask, to its kept target
    /// s[i]) of the author's entries (d[i], name `names[i]` → s[i]).
    function _folderLater(bytes32[] memory d, uint256[] memory names, uint256 which)
        internal
        view
        returns (Action[] memory a)
    {
        a = new Action[](d.length);
        for (uint256 i; i < d.length; ++i) {
            bytes32 role = keccak256(_nm(names[i], 12));
            a[i] = which == 0
                ? _bindKind(ActionKind.UNBIND, Purpose.FOLDER, d[i], role, 0, 1)
                : which == 1
                    ? _bindKind(ActionKind.RELEASE, Purpose.FOLDER, d[i], role, 0, 1)
                    : which == 2
                        ? _bind(Purpose.FOLDER, d[i], role, s[32 + i % 8], 1)
                        : _bind(Purpose.FOLDER, d[i], role, s[i], 2);
        }
    }

    /// Measures masks, releases and re-binds of the author's entries, each from the current state, as
    /// "model validate folder <kind> <what>".
    function _measureFolderLater(string memory what, bytes32[] memory d, uint256[] memory names)
        internal
    {
        uint256 n = d.length;
        uint256 snap = vm.snapshotState();
        _exec(
            string.concat("model validate folder masks ", what),
            _folderLater(d, names, 0),
            new bytes[](n)
        );
        vm.revertToState(snap);
        _exec(
            string.concat("model validate folder releases ", what),
            _folderLater(d, names, 1),
            new bytes[](n)
        );
        vm.revertToState(snap);
        _exec(
            string.concat("model validate folder re-binds ", what),
            _folderLater(d, names, 2),
            new bytes[](n)
        );
        vm.revertToState(snap);
        _folderRestores(what, d, names);
    }

    /// Unmeasured masks of the author's entries, then their restores measured as "model validate folder restores <what>".
    function _folderRestores(string memory what, bytes32[] memory d, uint256[] memory names)
        internal
    {
        uint256 n = d.length;
        uint256 snap = vm.snapshotState();
        vm.pauseGasMetering();
        _do(_folderLater(d, names, 0), new bytes[](n));
        vm.resumeGasMetering();
        _exec(
            string.concat("model validate folder restores ", what),
            _folderLater(d, names, 3),
            new bytes[](n)
        );
        vm.revertToState(snap);
    }

    /// 32 folders of the author, each holding one of the author's entries (name i → s[i]).
    function test_model_validate_later_folders_across() public {
        vm.pauseGasMetering();
        bytes32[] memory d = _namesAndFolders("lfx", 7000, ACROSS, ACROSS);
        Action[] memory a = new Action[](ACROSS);
        uint256[] memory names = new uint256[](ACROSS);
        for (uint256 i; i < ACROSS; ++i) {
            names[i] = 7000 + i;
            a[i] = _entry(d[i], names[i], s[i]);
        }
        _do(a, new bytes[](ACROSS));
        vm.resumeGasMetering();
        _measureFolderLater("across folders", d, names);
    }

    /// One folder holding 1,025 of the author's entries; the measured entries are 128, 256, ..., 1,024 (eight
    /// files, spread): deleting, hiding or re-pointing files in a big folder.
    function test_model_validate_later_folder_1024() public {
        vm.pauseGasMetering();
        bytes32 dir = _namesAndFolders("lf1k", 8000, 1025, 1)[0];
        Action[] memory f = new Action[](1025);
        bytes32[] memory d = new bytes32[](8);
        uint256[] memory names = new uint256[](8);
        for (uint256 e; e < 1025; ++e) {
            bytes32 target = s[39];
            if (e != 0 && e % 128 == 0) {
                target = s[e / 128 - 1];
                (d[e / 128 - 1], names[e / 128 - 1]) = (dir, 8000 + e);
            }
            f[e] = _entry(dir, 8000 + e, target);
        }
        _doIn(f, new bytes[](1025), 64);
        vm.resumeGasMetering();
        _measureFolderLater("of 8 entries of 1025 in one folder", d, names);
    }

    /// Mixed, ordinary: untag one file (s[0]) from six topics, the author's list at each holding three entries
    /// (two other things, then the file): six RELEASEs.
    function test_model_validate_untag_file_six_topics() public {
        vm.pauseGasMetering();
        bytes32[] memory t = _topicsN("lu-", 6);
        Action[] memory f = new Action[](18);
        bytes32[] memory th = new bytes32[](6);
        for (uint256 i; i < 6; ++i) {
            bytes32 x0 = _filler("lu", i, 0);
            bytes32 x1 = _filler("lu", i, 1);
            f[3 * i] = _bind(Purpose.TAG, t[i], x0, x0, 0);
            f[3 * i + 1] = _bind(Purpose.TAG, t[i], x1, x1, 0);
            f[3 * i + 2] = _bind(Purpose.TAG, t[i], s[0], s[0], 0);
            th[i] = s[0];
        }
        _do(f, new bytes[](18));
        vm.resumeGasMetering();
        _exec("model validate untag a file from six topics", _tagLater(t, th, 1), new bytes[](6));
    }

    /// Mixed, ordinary: delete (RELEASE) six files from three folders, two from each, each folder holding four of
    /// the author's entries (the deleted ones are entries 1 and 3).
    function test_model_validate_delete_files_three_folders() public {
        vm.pauseGasMetering();
        bytes32[] memory dirs = _namesAndFolders("ld", 9000, 12, 3);
        Action[] memory f = new Action[](12);
        bytes32[] memory d = new bytes32[](6);
        uint256[] memory names = new uint256[](6);
        for (uint256 i; i < 3; ++i) {
            for (uint256 e; e < 4; ++e) {
                uint256 nm = 9000 + 4 * i + e;
                bytes32 target = s[39];
                if (e % 2 == 1) {
                    uint256 m = 2 * i + e / 2;
                    target = s[m];
                    (d[m], names[m]) = (dirs[i], nm);
                }
                f[4 * i + e] = _entry(dirs[i], nm, target);
            }
        }
        _do(f, new bytes[](12));
        vm.resumeGasMetering();
        _exec(
            "model validate delete six files from three folders",
            _folderLater(d, names, 1),
            new bytes[](6)
        );
    }

    // ---- 9. the list tiers: rows for later statements by place and list length (design §10.4) -------------------
    // Each row is its own k1/k2 pair and first-use term (`fixed` is CREATE's: a row never moves it).
    // A place is the author's scope (purpose, subject); its list holds one entry per position the
    // author ever stated there.
    //   `<row> new place`: k1 one statement at place 0, k2 one at each of places 1 and 2, each list holding one entry
    //     (TAG and FOLDER only: their single-place rows are measured at ONE topic or folder; the PROPERTY, SAME and
    //     BROADER rows are already measured at distinct subjects, so they are new-place rows as they stand).
    //   `<row> long new place`: the same at three places whose lists hold 1,025 entries, each statement at entry
    //     1,024 (eleven bisection probes, alone in its bits word): the floor's claim, first statement at a place.
    //   `<row> long same place`: one place whose list holds 1,025 entries; k1 the entry at 512, k2 the entries at 256
    //     and 768 (spread, so the searches share few probes): further statements at a place already touched.

    uint8 internal constant FAM_TAG = 0;
    uint8 internal constant FAM_FOLDER = 1;
    uint8 internal constant FAM_PROPERTY = 2;
    uint8 internal constant FAM_SAME = 3;
    uint8 internal constant FAM_BROADER = 4;
    uint8 internal constant FAM_MARK = 5; // folder marks: a place is a parent topic, an entry one of its children
    uint256 internal constant NAME0 = 10_000; // folder entry names _nm(NAME0 + e, 12)

    bytes32[] internal others; // word pages: the roles (and targets) of SAME and BROADER entries
    bool internal rebindTargets; // FOLDER measured entries name s[29 + m] (the re-bind row's pattern), else s[m]
    bool internal afterNo; // the measured entries are lone noes (the rows of a yes after a lone no)
    bool internal newTarget; // a restore names a NEW target already placed elsewhere (FOLDER and PROPERTY)
    bytes32[3] internal afterNoRoles; // with `afterNo`, the measured SAME and BROADER entries' roles (word pages)

    function _famPurpose(uint8 f) internal pure returns (bytes32) {
        return f == FAM_TAG
            ? Purpose.TAG
            : f == FAM_FOLDER
                ? Purpose.FOLDER
                : f == FAM_PROPERTY
                    ? Purpose.PROPERTY
                    : f == FAM_SAME
                        ? Purpose.SAME
                        : f == FAM_BROADER ? Purpose.BROADER : Purpose.CHILD_MARK;
    }

    /// `n` places of family `f` (word pages, or folders of p), and what entries up to `len` need: the folder names,
    /// or `len` other word pages, and for marks the `len` children of every place (the path records
    /// `[place, others[e]]`: a mark names its parent's own child). Unmeasured (call with gas metering paused).
    function _famPlaces(uint8 f, string memory seed, uint256 n, uint256 len)
        internal
        returns (bytes32[] memory places)
    {
        if (f == FAM_FOLDER) return _namesAndFolders(seed, NAME0, len, n);
        places = _topicsN(string.concat(seed, "-"), n);
        if (afterNo && (f == FAM_SAME || f == FAM_BROADER)) {
            // a role of its own per measured entry, so each yes's target has a backlink list of its own
            bytes32[] memory x = _topicsN(string.concat(seed, "-m"), 3);
            (afterNoRoles[0], afterNoRoles[1], afterNoRoles[2]) = (x[0], x[1], x[2]);
        }
        if ((f == FAM_SAME || f == FAM_BROADER || f == FAM_MARK) && others.length < len) {
            bytes32[] memory o = _topicsN(string.concat(seed, "-o"), len);
            for (uint256 i; i < len; ++i) {
                others.push(o[i]);
            }
        }
        if (f == FAM_MARK) {
            Action[] memory a = new Action[](n * len);
            bytes[] memory b = new bytes[](n * len);
            for (uint256 i; i < n; ++i) {
                for (uint256 e; e < len; ++e) {
                    (a[i * len + e], b[i * len + e]) =
                        _publish(T_TOPIC, EfsTopics.pathBody(places[i], others[e]));
                }
            }
            _doIn(a, b, 32);
        }
    }

    /// Entry e's position at `place`, a place of family `f`, and its target; `m` < 40 marks a measured entry (TAG
    /// entries then name the file subject s[m]; FOLDER entries name s[m], each named by that entry only, as a file in
    /// one folder, or with `rebindTargets` s[29 + m], the existing re-bind row's old targets). A mark's entry is the
    /// place's child e, measured or not; every other family's entry is the same at every place.
    function _famEntry(uint8 f, bytes32 place, uint256 e, uint256 m)
        internal
        view
        returns (bytes32 role, bytes32 target)
    {
        if (f == FAM_MARK) {
            role = EfsTopics.childId(_topicTypes().topic, place, others[e]);
            target = role;
        } else if (f == FAM_TAG) {
            role = m < 40 ? s[m] : _filler("fam", 0, e);
            target = role;
        } else if (f == FAM_FOLDER) {
            role = keccak256(_nm(NAME0 + e, 12));
            target = m < 40 ? (rebindTargets ? s[29 + m] : s[m]) : s[39];
        } else if (f == FAM_PROPERTY) {
            role = keccak256(abi.encode("gas-model property", e));
            target = _filler("prop", 0, e);
        } else {
            role = afterNo && m < 3 ? afterNoRoles[m] : others[e];
            target = role;
        }
        // with `afterNo`, a PROPERTY yes names a value of its own per measured entry
        if (afterNo && f == FAM_PROPERTY && m < 3) target = _famNewTarget(f, m);
    }

    /// The author's list at each place: `len` first statements (entries 0 .. len − 1), `measured[e]` the subject
    /// index of a measured entry (or ≥ 40). Publications of at most 64 actions.
    function _famLists(uint8 f, bytes32[] memory places, uint256 len, uint256[] memory measuredAt)
        internal
    {
        Action[] memory a = new Action[](places.length * len);
        bytes32 purpose = _famPurpose(f);
        for (uint256 i; i < places.length; ++i) {
            for (uint256 e; e < len; ++e) {
                uint256 m = 40;
                for (uint256 q; q < measuredAt.length; ++q) {
                    if (measuredAt[q] == i * len + e) m = q;
                }
                (bytes32 role, bytes32 target) = _famEntry(f, places[i], e, m);
                a[i * len + e] = afterNo && m < 40
                    ? EfsFiles.loneNegative(purpose, places[i], role, 0)
                    : _bind(purpose, places[i], role, target, 0);
            }
        }
        _doIn(a, new bytes[](a.length), 64);
    }

    /// A restore's new target for measured index m (`newTarget`): FOLDER the file s[20 + m], PROPERTY an
    /// address-shaped value of its own.
    function _famNewTarget(uint8 f, uint256 m) internal view returns (bytes32) {
        return f == FAM_FOLDER ? s[20 + m] : _filler("prop-new", 0, m);
    }

    /// Places each target of the measured entries once elsewhere (unmeasured), so the measured statement's backlink
    /// append takes a fresh word (the target's list held one entry): a TAG thing tagged yes at another topic, a FOLDER
    /// target bound in d2, a PROPERTY value set at another topic, a SAME or BROADER role related from another topic.
    function _famElsewhere(uint8 f, bytes32[3] memory targets) internal {
        Action[] memory a = new Action[](3);
        bytes32 purpose = _famPurpose(f);
        bytes32 o = f == FAM_FOLDER ? d2 : _topicsN("gm-elsewhere-", 1)[0];
        for (uint256 q; q < 3; ++q) {
            if (f == FAM_FOLDER) {
                a[q] = _bind(purpose, o, keccak256(_bindName(q)), targets[q], 0);
            } else if (f == FAM_PROPERTY) {
                a[q] = _bind(purpose, o, keccak256(abi.encode("gm elsewhere", q)), targets[q], 0);
            } else {
                a[q] = _bind(purpose, o, targets[q], targets[q], 0);
            }
        }
        _do(a, new bytes[](3));
    }

    /// `_famElsewhere` for marks. A child can be marked at its own parent only, so its backlink list grows by other
    /// authors' marks of it: LEVEL_B marks the three measured children (unmeasured), and each child's list then
    /// holds one entry.
    function _markedByAnother(bytes32[] memory pl, uint256[3] memory e) internal {
        Action[] memory a = new Action[](3);
        for (uint256 q; q < 3; ++q) {
            (bytes32 child,) = _famEntry(FAM_MARK, pl[q], e[q], q);
            a[q] = EfsTopics.mark(pl[q], child, 0, 0);
        }
        _as(LEVEL_B);
        _send(LEVEL_B, a);
        _as(address(0));
    }

    /// The later statement `which` (0 mask, 1 release, 2 restore, 3 re-bind, 4 the yes after a lone no) at `place` on
    /// entry e (measured index m).
    function _famLater(uint8 f, bytes32 place, uint256 e, uint256 m, uint256 which)
        internal
        view
        returns (Action memory)
    {
        bytes32 purpose = _famPurpose(f);
        (bytes32 role, bytes32 target) = _famEntry(f, place, e, m);
        if (which == 0) return EfsFiles.unbind(purpose, place, role, 1);
        if (which == 1) return EfsFiles.release(purpose, place, role, 1);
        if (which == 2) {
            return _bind(purpose, place, role, newTarget ? _famNewTarget(f, m) : target, 2);
        }
        if (which == 4) return _bind(purpose, place, role, target, 1);
        // re-binds: a tag number change (same target, 0 -> 75); a mark's change of number (same child, 0 -> PINNED); a
        // folder entry to s[32 + m] (the existing row's pattern: old targets s[29..32), new s[32..35))
        if (f == FAM_TAG) return EfsFiles.bindWithStrength(purpose, place, role, role, 1, 75);
        if (f == FAM_MARK) return EfsTopics.mark(place, role, 1, EfsTopics.PINNED);
        return _bind(purpose, place, role, s[32 + m], 1);
    }

    function _famName(uint8 f, uint256 which) internal pure returns (string memory) {
        string[6] memory fam = ["tag", "folder", "property", "same", "broader", "mark"];
        if (which == 4) return string.concat("bind ", fam[f], " after no");
        if (which == 3) {
            return f == FAM_FOLDER
                ? "bind folder rebind"
                : string.concat("bind ", fam[f], " number change");
        }
        string[3] memory w = ["unbind", "release", "restore"];
        return string.concat(w[which], " ", fam[f]);
    }

    /// The rows `<kind> <suffix>` for each `which` in `kinds` (bit mask), each from the same state: k1 the statement
    /// at (places[p1[0]], entry e1[0]), k2 those at p1/e1[1..3).
    function _famPairs(
        uint8 f,
        string memory suffix,
        bytes32[] memory pl,
        uint256[3] memory e,
        uint256 kinds
    ) internal {
        uint256 snap = vm.snapshotState();
        for (uint256 w; w < 5; ++w) {
            if ((kinds >> w) & 1 == 0) continue;
            if (w == 2) {
                vm.pauseGasMetering();
                Action[] memory masks = new Action[](3);
                for (uint256 q; q < 3; ++q) {
                    masks[q] = _famLater(f, pl[q], e[q], q, 0);
                }
                _do(masks, new bytes[](3));
                if (newTarget) {
                    _famElsewhere(
                        f, [_famNewTarget(f, 0), _famNewTarget(f, 1), _famNewTarget(f, 2)]
                    );
                }
                vm.resumeGasMetering();
            }
            if (w == 4) {
                vm.pauseGasMetering();
                if (f == FAM_MARK) {
                    _markedByAnother(pl, e);
                } else {
                    bytes32[3] memory t;
                    for (uint256 q; q < 3; ++q) {
                        (, t[q]) = _famEntry(f, pl[q], e[q], q);
                    }
                    _famElsewhere(f, t);
                }
                vm.resumeGasMetering();
            }
            string memory key = string.concat("model ", _famName(f, w), " ", suffix);
            _exec(string.concat(key, " k1"), _one1(_famLater(f, pl[0], e[0], 0, w)), new bytes[](1));
            Action[] memory a2 = new Action[](2);
            a2[0] = _famLater(f, pl[1], e[1], 1, w);
            a2[1] = _famLater(f, pl[2], e[2], 2, w);
            _exec(string.concat(key, " k2"), a2, new bytes[](2));
            vm.revertToState(snap);
        }
    }

    /// Three places, each list holding `len` entries, the measured statements at entry len − 1 of each.
    function _famNewPlace(
        uint8 f,
        string memory seed,
        uint256 len,
        string memory suffix,
        uint256 kinds
    ) internal {
        vm.pauseGasMetering();
        bytes32[] memory places = _famPlaces(f, seed, 3, len);
        uint256[] memory at = new uint256[](3);
        for (uint256 i; i < 3; ++i) {
            at[i] = i * len + len - 1;
        }
        _famLists(f, places, len, at);
        vm.resumeGasMetering();
        _famPairs(f, suffix, places, [len - 1, len - 1, len - 1], kinds);
    }

    /// One place, its list holding 1,025 entries, the measured statements at entries 512 (k1), 256 and 768 (k2).
    function _famSamePlace(uint8 f, string memory seed, uint256 kinds) internal {
        vm.pauseGasMetering();
        bytes32[] memory one = _famPlaces(f, seed, 1, 1025);
        uint256[] memory at = new uint256[](3);
        (at[0], at[1], at[2]) = (512, 256, 768);
        _famLists(f, one, 1025, at);
        vm.resumeGasMetering();
        bytes32[] memory pl = new bytes32[](3);
        (pl[0], pl[1], pl[2]) = (one[0], one[0], one[0]);
        _famPairs(f, "long same place", pl, [uint256(512), 256, 768], kinds);
    }

    // kinds: bit 0 mask, 1 release, 2 restore, 3 re-bind, 4 the yes after a lone no (with `afterNo`, in a test of its
    // own: the measured entries are then lone noes). FOLDER and PROPERTY restores name a new target (`newTarget`).
    function test_model_tier_tag_new_place() public {
        _famNewPlace(FAM_TAG, "tnp", 1, "new place", 15);
    }

    function test_model_tier_tag_long_new_place() public {
        _famNewPlace(FAM_TAG, "tln", 1025, "long new place", 7);
    }

    function test_model_tier_tag_long_same_place() public {
        _famSamePlace(FAM_TAG, "tls", 7);
    }

    function test_model_tier_folder_new_place() public {
        newTarget = true;
        _famNewPlace(FAM_FOLDER, "fnp", 1, "new place", 7);
    }

    /// The folder re-bind's new-place row, with the existing re-bind row's target pattern (old s[29..32), new
    /// s[32..35)).
    function test_model_tier_folder_rebind_new_place() public {
        rebindTargets = true;
        _famNewPlace(FAM_FOLDER, "frp", 1, "new place", 8);
    }

    function test_model_tier_folder_long_new_place() public {
        newTarget = true;
        _famNewPlace(FAM_FOLDER, "fln", 1025, "long new place", 7);
    }

    function test_model_tier_folder_long_same_place() public {
        newTarget = true;
        _famSamePlace(FAM_FOLDER, "fls", 7);
    }

    function test_model_tier_property_long_new_place() public {
        newTarget = true;
        _famNewPlace(FAM_PROPERTY, "pln", 1025, "long new place", 7);
    }

    function test_model_tier_property_long_same_place() public {
        newTarget = true;
        _famSamePlace(FAM_PROPERTY, "pls", 7);
    }

    function test_model_tier_same_long_new_place() public {
        _famNewPlace(FAM_SAME, "sln", 1025, "long new place", 7);
    }

    function test_model_tier_same_long_same_place() public {
        _famSamePlace(FAM_SAME, "sls", 7);
    }

    function test_model_tier_broader_long_new_place() public {
        _famNewPlace(FAM_BROADER, "bln", 1025, "long new place", 7);
    }

    function test_model_tier_broader_long_same_place() public {
        _famSamePlace(FAM_BROADER, "bls", 7);
    }

    // the rows of a yes after a lone no (kinds bit 4), at a new place (TAG and FOLDER) and in long lists
    function test_model_tier_tag_after_no_new_place() public {
        afterNo = true;
        _famNewPlace(FAM_TAG, "tanp", 1, "new place", 16);
    }

    function test_model_tier_tag_after_no_long_new_place() public {
        afterNo = true;
        _famNewPlace(FAM_TAG, "taln", 1025, "long new place", 16);
    }

    function test_model_tier_tag_after_no_long_same_place() public {
        afterNo = true;
        _famSamePlace(FAM_TAG, "tals", 16);
    }

    function test_model_tier_folder_after_no_new_place() public {
        afterNo = true;
        _famNewPlace(FAM_FOLDER, "fanp", 1, "new place", 16);
    }

    function test_model_tier_folder_after_no_long_new_place() public {
        afterNo = true;
        _famNewPlace(FAM_FOLDER, "faln", 1025, "long new place", 16);
    }

    function test_model_tier_folder_after_no_long_same_place() public {
        afterNo = true;
        _famSamePlace(FAM_FOLDER, "fals", 16);
    }

    function test_model_tier_property_after_no_long_new_place() public {
        afterNo = true;
        _famNewPlace(FAM_PROPERTY, "paln", 1025, "long new place", 16);
    }

    function test_model_tier_property_after_no_long_same_place() public {
        afterNo = true;
        _famSamePlace(FAM_PROPERTY, "pals", 16);
    }

    function test_model_tier_same_after_no_long_new_place() public {
        afterNo = true;
        _famNewPlace(FAM_SAME, "saln", 1025, "long new place", 16);
    }

    function test_model_tier_same_after_no_long_same_place() public {
        afterNo = true;
        _famSamePlace(FAM_SAME, "sals", 16);
    }

    function test_model_tier_broader_after_no_long_new_place() public {
        afterNo = true;
        _famNewPlace(FAM_BROADER, "baln", 1025, "long new place", 16);
    }

    function test_model_tier_broader_after_no_long_same_place() public {
        afterNo = true;
        _famSamePlace(FAM_BROADER, "bals", 16);
    }

    // folder marks: a place is a parent topic and an entry one of its children, so the lists are built from path
    // records registered here (the long rows: 1,025 children of each place). Kinds 15 at a new place: a mask, a
    // release, a restore and a change of number (the mark rows of section 4 are measured at ONE parent, the root).
    function test_model_tier_mark_new_place() public {
        _famNewPlace(FAM_MARK, "mnp", 1, "new place", 15);
    }

    function test_model_tier_mark_long_new_place() public {
        _famNewPlace(FAM_MARK, "mln", 1025, "long new place", 7);
    }

    function test_model_tier_mark_long_same_place() public {
        _famSamePlace(FAM_MARK, "mls", 7);
    }

    function test_model_tier_mark_after_no_new_place() public {
        afterNo = true;
        _famNewPlace(FAM_MARK, "manp", 1, "new place", 16);
    }

    function test_model_tier_mark_after_no_long_new_place() public {
        afterNo = true;
        _famNewPlace(FAM_MARK, "maln", 1025, "long new place", 16);
    }

    function test_model_tier_mark_after_no_long_same_place() public {
        afterNo = true;
        _famSamePlace(FAM_MARK, "mals", 16);
    }

    // ---- 9b. composites for the tiers' edges and the other purposes (never fitted) ------------------------------

    /// The top of the short tier: 32 topics, the author's list at each holding 48 entries, the measured tag entry 47
    /// (its live bit still in the head word; five bisection probes: entries 24, 36, 42, 45, 47; the tier's worst is
    /// six). Its masks row is the high row of constants.laterProbe; its releases and restores validate the term.
    function test_model_validate_later_tags_entry47() public {
        probeRow = true;
        (bytes32[] memory t, bytes32[] memory th) = _tagsAcross("l47-", ACROSS, 47);
        _measureTagLater("at entry 47 across topics", t, th, false);
    }

    /// Inside the short tier: 32 topics, the author's list at each holding 12 entries, the measured tag entry 11
    /// (three probes: entries 6, 9, 11; the worst of a 12-entry list is four). Never fitted.
    function test_model_validate_later_tags_entry11() public {
        (bytes32[] memory t, bytes32[] memory th) = _tagsAcross("l11-", ACROSS, 11);
        _measureTagLater("at entry 11 across topics", t, th, false);
    }

    /// `k` folders of the author, each list holding `fill` + 1 entries (fillers name s[39]; the measured entry, the
    /// last, names s[i]): masks and releases at entry `fill` across folders.
    function _foldersLong(string memory seed, uint256 k, uint256 fill, string memory what)
        internal
    {
        vm.pauseGasMetering();
        bytes32[] memory d = _namesAndFolders(seed, NAME0, fill + 1, k);
        Action[] memory a = new Action[](k * (fill + 1));
        uint256[] memory names = new uint256[](k);
        for (uint256 i; i < k; ++i) {
            for (uint256 e; e <= fill; ++e) {
                a[i * (fill + 1) + e] = _entry(d[i], NAME0 + e, e == fill ? s[i] : s[39]);
            }
            names[i] = NAME0 + fill;
        }
        _doIn(a, new bytes[](a.length), 64);
        vm.resumeGasMetering();
        uint256 snap = vm.snapshotState();
        _exec(
            string.concat("model validate folder masks ", what),
            _folderLater(d, names, 0),
            new bytes[](k)
        );
        vm.revertToState(snap);
        _exec(
            string.concat("model validate folder releases ", what),
            _folderLater(d, names, 1),
            new bytes[](k)
        );
        vm.revertToState(snap);
        _folderRestores(what, d, names);
    }

    function test_model_validate_later_folders_entry48() public {
        _foldersLong("lf48", ACROSS, 48, "at entry 48 across folders");
    }

    function test_model_validate_later_folders_entry1024() public {
        _foldersLong("lfk", 16, 1024, "at entry 1024 across folders");
    }

    /// Number changes (re-binds: they never search the list) of 32 spread entries of a 1,025-entry list at one topic.
    function test_model_validate_later_tag_number_changes_one_topic_1024() public {
        vm.pauseGasMetering();
        bytes32 t = _topicsN("lnk-", 1)[0];
        Action[] memory f = new Action[](1025);
        bytes32[] memory tp = new bytes32[](ACROSS);
        bytes32[] memory th = new bytes32[](ACROSS);
        for (uint256 e; e < 1025; ++e) {
            bytes32 x = _filler("lnk", 0, e);
            if (e != 0 && e % 32 == 0) {
                x = s[e / 32 - 1];
                (tp[e / 32 - 1], th[e / 32 - 1]) = (t, x);
            }
            f[e] = _bind(Purpose.TAG, t, x, x, 0);
        }
        _doIn(f, new bytes[](1025), 64);
        vm.resumeGasMetering();
        _exec(
            "model validate tag number changes of 32 entries of 1025 at one topic",
            _tagLater(tp, th, 3),
            new bytes[](ACROSS)
        );
    }

    /// One place of family `f` whose list holds 1,025 entries; 8 spread entries (128, 256, ..., 1,024) masked.
    function _famComposite(uint8 f, string memory seed, string memory key) internal {
        vm.pauseGasMetering();
        bytes32[] memory one = _famPlaces(f, seed, 1, 1025);
        uint256[] memory at = new uint256[](8);
        for (uint256 q; q < 8; ++q) {
            at[q] = 128 * (q + 1);
        }
        _famLists(f, one, 1025, at);
        vm.resumeGasMetering();
        Action[] memory a = new Action[](8);
        for (uint256 q; q < 8; ++q) {
            a[q] = _famLater(f, one[0], at[q], q, 0);
        }
        _exec(key, a, new bytes[](8));
    }

    function test_model_validate_later_property_1024() public {
        _famComposite(
            FAM_PROPERTY, "lpk", "model validate property masks of 8 entries of 1025 at one topic"
        );
    }

    function test_model_validate_later_same_1024() public {
        _famComposite(
            FAM_SAME, "lsk", "model validate same masks of 8 entries of 1025 at one topic"
        );
    }

    function test_model_validate_later_broader_1024() public {
        _famComposite(
            FAM_BROADER, "lbk", "model validate broader masks of 8 entries of 1025 at one topic"
        );
    }

    // ---- 10. a yes after a lone no, restores to new targets, HEAD later statements (composites, never fitted) -------
    // The rows of section 4 and 9 for these statements are measured at the dearest position they can take (the yes after a
    // lone no: the binding's second statement, its history word 0 opening; a restore: the binding's third, none
    // opening) and on the dearest target (a thing linked once elsewhere, a new target already placed elsewhere). The
    // composites below are whole publications in the states a person makes: lists of lone noes (every live-bits word
    // empty), the later variants (no → release → yes, no → no → yes: revision 2 before the yes, no word), a restore deep in
    // a toggled binding (revision 5 before it: a word opens), folders and HEADs, and files created at, or moved into,
    // names their author removed. Lists are built with gas metering paused.

    /// `k` topics `<seed>i`, the author's list at each holding `len` lone noes, the last (entry len − 1) about s[i], each
    /// s[i] tagged yes once at another topic. Returns the topics.
    function _noTopics(string memory seed, uint256 k, uint256 len)
        internal
        returns (bytes32[] memory t)
    {
        vm.pauseGasMetering();
        t = _topicsN(seed, k);
        bytes32 o = _topicsN(string.concat(seed, "o-"), 1)[0];
        Action[] memory f = new Action[](k * len + k);
        for (uint256 i; i < k; ++i) {
            for (uint256 e; e < len; ++e) {
                bytes32 x = e == len - 1 ? s[i] : _filler(seed, i, e);
                f[i * len + e] = EfsFiles.loneNegative(Purpose.TAG, t[i], x, 0);
            }
            f[k * len + i] = _bind(Purpose.TAG, o, s[i], s[i], 0);
        }
        _doIn(f, new bytes[](f.length), 64);
        vm.resumeGasMetering();
    }

    /// Statements at (t[i], s[i]) for every i: `kind` 0 a yes, 1 a mask, 2 a release, 3 a mask with a new number.
    function _tagsAt(bytes32[] memory t, uint256 kind, uint64 expected)
        internal
        view
        returns (Action[] memory a)
    {
        a = new Action[](t.length);
        for (uint256 i; i < t.length; ++i) {
            a[i] = kind == 0
                ? _bind(Purpose.TAG, t[i], s[i], s[i], expected)
                : kind == 1
                    ? EfsFiles.unbind(Purpose.TAG, t[i], s[i], expected)
                    : kind == 2
                        ? EfsFiles.release(Purpose.TAG, t[i], s[i], expected)
                        : EfsFiles.unbindWithStrength(Purpose.TAG, t[i], s[i], expected, 3);
        }
    }

    function _paused(Action[] memory a) internal {
        vm.pauseGasMetering();
        _do(a, new bytes[](a.length));
        vm.resumeGasMetering();
    }

    function test_model_validate_after_no_tags_across_48() public {
        bytes32[] memory t = _noTopics("na48-", ACROSS, 48);
        _exec(
            "model validate tag yeses after lone noes across 32 topics of 48",
            _tagsAt(t, 0, 1),
            new bytes[](ACROSS)
        );
    }

    function test_model_validate_after_no_tags_across_256() public {
        bytes32[] memory t = _noTopics("na256-", ACROSS, 256);
        _exec(
            "model validate tag yeses after lone noes across 32 topics of 256",
            _tagsAt(t, 0, 1),
            new bytes[](ACROSS)
        );
    }

    function test_model_validate_after_no_tags_across_1025() public {
        bytes32[] memory t = _noTopics("na1k-", 16, 1025);
        _exec(
            "model validate tag yeses after lone noes across 16 topics of 1025",
            _tagsAt(t, 0, 1),
            new bytes[](16)
        );
    }

    /// One topic whose author's list holds 1,025 lone noes; 32 of them, spread (entries 32, 64, ..., 1,024), about
    /// s[0..32), each linked once at another topic; their yeses.
    function test_model_validate_after_no_tags_one_topic_1025() public {
        vm.pauseGasMetering();
        bytes32 t = _topicsN("no1k-", 1)[0];
        bytes32 o = _topicsN("no1k-o-", 1)[0];
        Action[] memory f = new Action[](1025 + ACROSS);
        Action[] memory a = new Action[](ACROSS);
        for (uint256 e; e < 1025; ++e) {
            bytes32 x = _filler("no1k", 0, e);
            if (e != 0 && e % 32 == 0) {
                uint256 q = e / 32 - 1;
                x = s[q];
                f[1025 + q] = _bind(Purpose.TAG, o, x, x, 0);
                a[q] = _bind(Purpose.TAG, t, x, x, 1);
            }
            f[e] = EfsFiles.loneNegative(Purpose.TAG, t, x, 0);
        }
        _doIn(f, new bytes[](f.length), 64);
        vm.resumeGasMetering();
        _exec(
            "model validate tag yeses after lone noes of 32 entries of 1025 at one topic",
            a,
            new bytes[](ACROSS)
        );
    }

    /// The later variants: no → release → yes and no → no → yes (revision 2 before the yes: the head's slot is fresh,
    /// no history word opens), across 32 topics whose lists hold the one lone no.
    function test_model_validate_after_no_tags_variants() public {
        bytes32[] memory t = _noTopics("nv-", ACROSS, 1);
        uint256 snap = vm.snapshotState();
        _paused(_tagsAt(t, 2, 1));
        _exec(
            "model validate tag yeses after no then release across 32 topics",
            _tagsAt(t, 0, 2),
            new bytes[](ACROSS)
        );
        vm.revertToState(snap);
        _paused(_tagsAt(t, 3, 1));
        _exec(
            "model validate tag yeses after no then no across 32 topics",
            _tagsAt(t, 0, 2),
            new bytes[](ACROSS)
        );
        vm.revertToState(snap);
    }

    /// Restores at a word-opening position (revision 5 before them: yes, mask, yes, mask, mask with a new number), across
    /// 32 topics whose lists hold the one entry.
    function test_model_validate_restores_at_history_word() public {
        vm.pauseGasMetering();
        bytes32[] memory t = _topicsN("rw5-", ACROSS);
        _do(_tagsAt(t, 0, 0), new bytes[](ACROSS));
        _do(_tagsAt(t, 1, 1), new bytes[](ACROSS));
        _do(_tagsAt(t, 0, 2), new bytes[](ACROSS));
        _do(_tagsAt(t, 1, 3), new bytes[](ACROSS));
        _do(_tagsAt(t, 3, 4), new bytes[](ACROSS));
        vm.resumeGasMetering();
        _exec(
            "model validate tag restores at revision 5 across 32 topics",
            _tagsAt(t, 0, 5),
            new bytes[](ACROSS)
        );
    }

    /// `k` folders of the author, each holding `fill` entries naming s[39] and then a hide (a lone no) of name
    /// `NAME0 + fill`, and each s[i] placed once in another folder (`dx`, name NAME0 + i). Returns the folders.
    function _hiddenFolders(string memory seed, uint256 k, uint256 fill)
        internal
        returns (bytes32[] memory d)
    {
        vm.pauseGasMetering();
        uint256 names = fill + 1 > k ? fill + 1 : k;
        bytes32[] memory all = _namesAndFolders(seed, NAME0, names, k + 1);
        d = new bytes32[](k);
        Action[] memory a = new Action[](k * (fill + 1) + k);
        for (uint256 i; i < k; ++i) {
            d[i] = all[i];
            for (uint256 e; e < fill; ++e) {
                a[i * (fill + 1) + e] = _entry(d[i], NAME0 + e, s[39]);
            }
            a[i * (fill + 1) + fill] =
                EfsFiles.loneNegative(Purpose.FOLDER, d[i], keccak256(_nm(NAME0 + fill, 12)), 0);
            a[k * (fill + 1) + i] = _entry(all[k], NAME0 + i, s[i]);
        }
        _doIn(a, new bytes[](a.length), 64);
        vm.resumeGasMetering();
    }

    /// Statements at (d[i], name) for every i: `kind` 0 a bind to s[i], 1 a hide, 2 a release, 3 a hide with a new
    /// number.
    function _foldersAt(bytes32[] memory d, uint256 name, uint256 kind, uint64 expected)
        internal
        view
        returns (Action[] memory a)
    {
        a = new Action[](d.length);
        bytes32 role = keccak256(_nm(name, 12));
        for (uint256 i; i < d.length; ++i) {
            a[i] = kind == 0
                ? _bind(Purpose.FOLDER, d[i], role, s[i], expected)
                : kind == 1
                    ? EfsFiles.unbind(Purpose.FOLDER, d[i], role, expected)
                    : kind == 2
                        ? EfsFiles.release(Purpose.FOLDER, d[i], role, expected)
                        : EfsFiles.unbindWithStrength(Purpose.FOLDER, d[i], role, expected, 3);
        }
    }

    function test_model_validate_after_no_folders_across() public {
        bytes32[] memory d = _hiddenFolders("fna", ACROSS, 0);
        uint256 snap = vm.snapshotState();
        _exec(
            "model validate folder yeses after hides across 32 folders",
            _foldersAt(d, NAME0, 0, 1),
            new bytes[](ACROSS)
        );
        vm.revertToState(snap);
        _paused(_foldersAt(d, NAME0, 2, 1));
        _exec(
            "model validate folder yeses after hide then release across 32 folders",
            _foldersAt(d, NAME0, 0, 2),
            new bytes[](ACROSS)
        );
        vm.revertToState(snap);
        _paused(_foldersAt(d, NAME0, 3, 1));
        _exec(
            "model validate folder yeses after hide then hide across 32 folders",
            _foldersAt(d, NAME0, 0, 2),
            new bytes[](ACROSS)
        );
        vm.revertToState(snap);
    }

    function test_model_validate_after_no_folders_1025() public {
        bytes32[] memory d = _hiddenFolders("fnk", 16, 1024);
        _exec(
            "model validate folder yeses after hides at entry 1024 across 16 folders",
            _foldersAt(d, NAME0 + 1024, 0, 1),
            new bytes[](16)
        );
    }

    /// One folder holding 1,025 of the author's entries, the ones at 128, 256, ..., 1,024 hides (lone noes) of names
    /// whose files s[0..8) are each placed once in another folder; their yeses.
    function test_model_validate_after_no_folder_one_1025() public {
        vm.pauseGasMetering();
        bytes32[] memory all = _namesAndFolders("fn1k", NAME0, 1025, 2);
        Action[] memory f = new Action[](1025 + 8);
        Action[] memory a = new Action[](8);
        for (uint256 e; e < 1025; ++e) {
            f[e] = _entry(all[0], NAME0 + e, s[39]);
            if (e != 0 && e % 128 == 0) {
                uint256 q = e / 128 - 1;
                bytes32 role = keccak256(_nm(NAME0 + e, 12));
                f[e] = EfsFiles.loneNegative(Purpose.FOLDER, all[0], role, 0);
                f[1025 + q] = _entry(all[1], NAME0 + q, s[q]);
                a[q] = _bind(Purpose.FOLDER, all[0], role, s[q], 1);
            }
        }
        _doIn(f, new bytes[](f.length), 64);
        vm.resumeGasMetering();
        _exec(
            "model validate folder yeses after hides of 8 entries of 1025 in one folder",
            a,
            new bytes[](8)
        );
    }

    /// Restores to NEW targets already placed elsewhere, across 32 folders holding one entry each: (d[i], NAME0) → s[i],
    /// hidden, each new file n[i] placed once in another folder; then the restores name n[i].
    function test_model_validate_folder_restores_new_targets() public {
        vm.pauseGasMetering();
        bytes32[] memory all = _namesAndFolders("fnt", NAME0, ACROSS, ACROSS + 1);
        Action[] memory c = new Action[](ACROSS);
        bytes32[] memory n = new bytes32[](ACROSS);
        for (uint256 i; i < ACROSS; ++i) {
            c[i] = _create(_salt("fnt new", i));
            n[i] = Keys.subject(p, _salt("fnt new", i));
        }
        _do(c, new bytes[](ACROSS));
        Action[] memory a = new Action[](2 * ACROSS);
        for (uint256 i; i < ACROSS; ++i) {
            a[i] = _entry(all[i], NAME0, s[i]);
            a[ACROSS + i] = _entry(all[ACROSS], NAME0 + i, n[i]);
        }
        _doIn(a, new bytes[](a.length), 64);
        Action[] memory m = new Action[](ACROSS);
        bytes32 role = keccak256(_nm(NAME0, 12));
        for (uint256 i; i < ACROSS; ++i) {
            m[i] = EfsFiles.unbind(Purpose.FOLDER, all[i], role, 1);
        }
        _do(m, new bytes[](ACROSS));
        for (uint256 i; i < ACROSS; ++i) {
            m[i] = _bind(Purpose.FOLDER, all[i], role, n[i], 2);
        }
        vm.resumeGasMetering();
        _exec(
            "model validate folder restores to new targets across 32 folders",
            m,
            new bytes[](ACROSS)
        );
    }

    /// 32 files of the author, each with a root and a child revision, every HEAD bound to its root.
    function _headFiles(string memory seed)
        internal
        returns (bytes32[] memory f, bytes32[] memory root, bytes32[] memory kid)
    {
        vm.pauseGasMetering();
        f = new bytes32[](ACROSS);
        root = new bytes32[](ACROSS);
        kid = new bytes32[](ACROSS);
        Action[] memory a = new Action[](3 * ACROSS);
        bytes[] memory b = new bytes[](3 * ACROSS);
        for (uint256 i; i < ACROSS; ++i) {
            a[i] = _create(_salt(seed, i));
            f[i] = Keys.subject(p, _salt(seed, i));
            (a[ACROSS + i], b[ACROSS + i]) = _publish(T_ROOT, EfsFiles.rootBody(f[i], "head v1"));
            root[i] = _id(T_ROOT, b[ACROSS + i]);
            (a[2 * ACROSS + i], b[2 * ACROSS + i]) =
                _publish(T_CHILD, EfsFiles.childBody(root[i], f[i], "head v2"));
            kid[i] = _id(T_CHILD, b[2 * ACROSS + i]);
        }
        _doIn(a, b, 64);
        a = new Action[](ACROSS);
        for (uint256 i; i < ACROSS; ++i) {
            a[i] = _bind(Purpose.HEAD, f[i], 0, root[i], 0);
        }
        _do(a, new bytes[](ACROSS));
        vm.resumeGasMetering();
    }

    function _headsAt(bytes32[] memory f, bytes32[] memory t, uint256 kind, uint64 expected)
        internal
        pure
        returns (Action[] memory a)
    {
        a = new Action[](f.length);
        for (uint256 i; i < f.length; ++i) {
            a[i] = kind == 0
                ? EfsFiles.bind(Purpose.HEAD, f[i], 0, t[i], expected)
                : kind == 1
                    ? EfsFiles.unbind(Purpose.HEAD, f[i], 0, expected)
                    : kind == 2
                        ? EfsFiles.release(Purpose.HEAD, f[i], 0, expected)
                        : EfsFiles.loneNegative(Purpose.HEAD, f[i], 0, 0);
        }
    }

    function test_model_validate_heads_across_files() public {
        (bytes32[] memory f, bytes32[] memory root, bytes32[] memory kid) = _headFiles("hx");
        uint256 snap = vm.snapshotState();
        _exec(
            "model validate head masks across 32 files",
            _headsAt(f, root, 1, 1),
            new bytes[](ACROSS)
        );
        vm.revertToState(snap);
        _exec(
            "model validate head releases across 32 files",
            _headsAt(f, root, 2, 1),
            new bytes[](ACROSS)
        );
        vm.revertToState(snap);
        // restores to the child revision, which a second author's HEAD names first
        vm.pauseGasMetering();
        _as(LEVEL_B);
        _send(LEVEL_B, _headsAt(f, kid, 0, 0));
        _as(address(0));
        _do(_headsAt(f, root, 1, 1), new bytes[](ACROSS));
        vm.resumeGasMetering();
        _exec(
            "model validate head restores to new revisions across 32 files",
            _headsAt(f, kid, 0, 2),
            new bytes[](ACROSS)
        );
        vm.revertToState(snap);
        // a second author's yeses after its lone noes, naming the roots the first author's HEADs name
        vm.pauseGasMetering();
        _as(LEVEL_B);
        _send(LEVEL_B, _headsAt(f, root, 3, 0));
        vm.resumeGasMetering();
        _exec(
            "model validate head yeses after lone noes across 32 files",
            _headsAt(f, root, 0, 1),
            new bytes[](ACROSS)
        );
        _as(address(0));
        vm.revertToState(snap);
    }

    // Files created at names their author removed, and files moved into such names (folder restores to a new target
    // never placed, or to a moved file placed once in its old folder): each measured with the name record's PUBLISH as a
    // repeat (`publishExisting`, as `EfsFiles.createFile` and `move` write it) and with no name PUBLISH (an SDK omits it
    // when the name record exists). Sizes: the largest batch the planner plans for the shape on each schedule, and 2.

    /// A 10-byte name `<pre><3 letters>.md`, distinct per i.
    function _fname(string memory pre, uint256 i) internal pure returns (bytes memory) {
        return bytes.concat(
            bytes(pre),
            bytes1(uint8(97 + (i / 676) % 26)),
            bytes1(uint8(97 + (i / 26) % 26)),
            bytes1(uint8(97 + i % 26)),
            ".txt"
        );
    }

    function _createAtRemoved(uint256 k, bool withName) internal {
        vm.pauseGasMetering();
        Action[] memory a = new Action[](0);
        bytes[] memory b = new bytes[](0);
        for (uint256 i; i < k; ++i) {
            (Action[] memory x, bytes[] memory y,,) = EfsFiles.createFile(
                _types(),
                p,
                rootDir,
                _salt("old file", i),
                _fname("cr-", i),
                "Old notes here.\n",
                true
            );
            (a, b) = EfsFiles.concat(a, b, x, y);
        }
        _doIn(a, b, 60);
        Action[] memory rel = new Action[](k);
        for (uint256 i; i < k; ++i) {
            rel[i] = EfsFiles.release(Purpose.FOLDER, rootDir, keccak256(_fname("cr-", i)), 1);
        }
        _do(rel, new bytes[](k));
        vm.resumeGasMetering();
        (a, b) = (new Action[](0), new bytes[](0));
        for (uint256 i; i < k; ++i) {
            (Action[] memory x, bytes[] memory y,,) = EfsFiles.createFile(
                _types(),
                p,
                rootDir,
                _salt("new file", i),
                _fname("cr-", i),
                "Meeting at 10:00.\n",
                withName
            );
            x[x.length - 1].expectedRevision = 2;
            (a, b) = EfsFiles.concat(a, b, x, y);
        }
        _exec(
            string.concat(
                "model validate create ",
                vm.toString(k),
                " files at removed names",
                withName ? ", name repeated" : ", no name publish"
            ),
            a,
            b
        );
    }

    function _moveIntoRemoved(uint256 k, bool withName) internal {
        vm.pauseGasMetering();
        Action[] memory a = new Action[](1);
        bytes[] memory b = new bytes[](1);
        (a[0], b[0]) = _publish(T_DIRECTORY, EfsFiles.directoryBody(p, _salt("dest", k)));
        bytes32 dest = _id(T_DIRECTORY, b[0]);
        bytes32[] memory file = new bytes32[](k);
        for (uint256 i; i < k; ++i) {
            (Action[] memory x, bytes[] memory y, bytes32 fl,) = EfsFiles.createFile(
                _types(), p, rootDir, _salt("mover", i), _fname("ma-", i), "Moving notes.\n", true
            );
            file[i] = fl;
            (a, b) = EfsFiles.concat(a, b, x, y);
            (x, y,,) = EfsFiles.createFile(
                _types(), p, dest, _salt("dest old", i), _fname("mb-", i), "Old notes here.\n", true
            );
            (a, b) = EfsFiles.concat(a, b, x, y);
        }
        _doIn(a, b, 60);
        Action[] memory rel = new Action[](k);
        for (uint256 i; i < k; ++i) {
            rel[i] = EfsFiles.release(Purpose.FOLDER, dest, keccak256(_fname("mb-", i)), 1);
        }
        _do(rel, new bytes[](k));
        vm.resumeGasMetering();
        (a, b) = (new Action[](0), new bytes[](0));
        for (uint256 i; i < k; ++i) {
            (Action[] memory x, bytes[] memory y) = EfsFiles.move(
                _types(), file[i], rootDir, _fname("ma-", i), 1, dest, _fname("mb-", i), 2, withName
            );
            (a, b) = EfsFiles.concat(a, b, x, y);
        }
        _exec(
            string.concat(
                "model validate move ",
                vm.toString(k),
                " files into removed names",
                withName ? ", name repeated" : ", no name publish"
            ),
            a,
            b
        );
    }

    function test_model_validate_create_at_removed_names() public {
        uint256[3] memory k = [uint256(2), CREATE_REMOVED_PRAGUE, CREATE_REMOVED_AMSTERDAM];
        _sizes(k, true, true);
    }

    function test_model_validate_create_at_removed_names_no_name() public {
        uint256[3] memory k =
            [uint256(2), CREATE_REMOVED_NONAME_PRAGUE, CREATE_REMOVED_NONAME_AMSTERDAM];
        _sizes(k, true, false);
    }

    function test_model_validate_move_into_removed_names() public {
        uint256[3] memory k = [uint256(2), MOVE_REMOVED_PRAGUE, MOVE_REMOVED_AMSTERDAM];
        _sizes(k, false, true);
    }

    function test_model_validate_move_into_removed_names_no_name() public {
        uint256[3] memory k =
            [uint256(2), MOVE_REMOVED_NONAME_PRAGUE, MOVE_REMOVED_NONAME_AMSTERDAM];
        _sizes(k, false, false);
    }

    /// The planner's largest batch of each shape (tools/gas-plan.mjs on this release's gas/model.json; see
    /// `validate create … files at removed names` in tools/gas-model.mjs), per schedule.
    uint256 internal constant CREATE_REMOVED_PRAGUE = 11;
    uint256 internal constant CREATE_REMOVED_AMSTERDAM = 12;
    uint256 internal constant CREATE_REMOVED_NONAME_PRAGUE = 13;
    uint256 internal constant CREATE_REMOVED_NONAME_AMSTERDAM = 16;
    uint256 internal constant MOVE_REMOVED_PRAGUE = 18;
    uint256 internal constant MOVE_REMOVED_AMSTERDAM = 19;
    uint256 internal constant MOVE_REMOVED_NONAME_PRAGUE = 25;
    uint256 internal constant MOVE_REMOVED_NONAME_AMSTERDAM = 25;

    /// Each distinct size of `k` from the same state, at removed names and, for comparison, the same shape at fresh
    /// names (an ordinary batch of create-file recipes or moves of the same size).
    function _sizes(uint256[3] memory k, bool create, bool withName) internal {
        uint256 snap = vm.snapshotState();
        for (uint256 i; i < 3; ++i) {
            if (i == 2 && k[2] == k[1]) break;
            if (create) _createAtRemoved(k[i], withName);
            else _moveIntoRemoved(k[i], withName);
            vm.revertToState(snap);
            if (create) _createAtFresh(k[i], withName);
            else _moveToFresh(k[i], withName);
            vm.revertToState(snap);
        }
    }

    /// `k` create-file recipes at fresh names in the root folder; without a name PUBLISH the names are published
    /// first (unmeasured).
    function _createAtFresh(uint256 k, bool withName) internal {
        Action[] memory a = new Action[](0);
        bytes[] memory b = new bytes[](0);
        if (!withName) {
            vm.pauseGasMetering();
            Action[] memory n = new Action[](k);
            bytes[] memory nb = new bytes[](k);
            for (uint256 i; i < k; ++i) {
                (n[i], nb[i]) = _name(_fname("cf-", i));
            }
            _do(n, nb);
            vm.resumeGasMetering();
        }
        for (uint256 i; i < k; ++i) {
            (Action[] memory x, bytes[] memory y,,) = EfsFiles.createFile(
                _types(),
                p,
                rootDir,
                _salt("fresh file", i),
                _fname("cf-", i),
                "Meeting at 10:00.\n",
                withName
            );
            (a, b) = EfsFiles.concat(a, b, x, y);
        }
        _exec(
            string.concat(
                "model validate create ",
                vm.toString(k),
                " files at fresh names",
                withName ? ", name published" : ", no name publish"
            ),
            a,
            b
        );
    }

    /// `k` moves of the author's files from the root folder to fresh names in another folder; without a name PUBLISH
    /// the names are published first (unmeasured).
    function _moveToFresh(uint256 k, bool withName) internal {
        (Action[] memory a, bytes[] memory b,) = _movesBuilt(k, withName);
        _exec(
            string.concat(
                "model validate move ",
                vm.toString(k),
                " files to fresh names",
                withName ? ", name published" : ", no name publish"
            ),
            a,
            b
        );
    }

    /// The state and the actions of `_moveToFresh` (the state is written unmeasured; the actions are returned).
    function _movesBuilt(uint256 k, bool withName)
        internal
        returns (Action[] memory a, bytes[] memory b, bytes32 dest)
    {
        vm.pauseGasMetering();
        a = new Action[](1);
        b = new bytes[](1);
        (a[0], b[0]) = _publish(T_DIRECTORY, EfsFiles.directoryBody(p, _salt("fresh dest", k)));
        dest = _id(T_DIRECTORY, b[0]);
        bytes32[] memory file = new bytes32[](k);
        for (uint256 i; i < k; ++i) {
            (Action[] memory x, bytes[] memory y, bytes32 fl,) = EfsFiles.createFile(
                _types(),
                p,
                rootDir,
                _salt("fresh mover", i),
                _fname("fa-", i),
                "Moving notes.\n",
                true
            );
            file[i] = fl;
            (a, b) = EfsFiles.concat(a, b, x, y);
            if (!withName) {
                Action[] memory n = new Action[](1);
                bytes[] memory nb = new bytes[](1);
                (n[0], nb[0]) = _name(_fname("fb-", i));
                (a, b) = EfsFiles.concat(a, b, n, nb);
            }
        }
        _doIn(a, b, 60);
        vm.resumeGasMetering();
        (a, b) = (new Action[](0), new bytes[](0));
        for (uint256 i; i < k; ++i) {
            (Action[] memory x, bytes[] memory y) = EfsFiles.move(
                _types(), file[i], rootDir, _fname("fa-", i), 1, dest, _fname("fb-", i), 0, withName
            );
            (a, b) = EfsFiles.concat(a, b, x, y);
        }
    }

    // ---- 10b. mid-list composites (never fitted): later statements in a list of 49 entries --------------------------
    // Between 49 and 1,023 entries a later statement is priced by the long-tier rows, measured at entry 1,024 of 1,025:
    // these measure the over-price where it is largest (gas/model.json state `midList`): 32 masks or releases at ONE
    // place whose author's list holds exactly 49 entries, of entries 17..48 (entry 48 alone in its bits word). TAG and
    // FOLDER masks and releases are the four rows with the largest long-over-short ratios on both schedules.

    uint256 internal constant MID_LIST = 49;
    uint256 internal constant MID_K = 32;

    function test_model_validate_mid_list_tags() public {
        vm.pauseGasMetering();
        bytes32 t = _topicsN("ml-", 1)[0];
        Action[] memory f = new Action[](MID_LIST);
        bytes32[] memory th = new bytes32[](MID_LIST);
        for (uint256 j; j < MID_LIST; ++j) {
            th[j] = _filler("ml-", 0, j);
            f[j] = _bind(Purpose.TAG, t, th[j], th[j], 0);
        }
        _doIn(f, new bytes[](MID_LIST), 64);
        vm.resumeGasMetering();
        uint256 snap = vm.snapshotState();
        for (uint256 kind; kind < 2; ++kind) {
            Action[] memory a = new Action[](MID_K);
            for (uint256 i; i < MID_K; ++i) {
                bytes32 x = th[MID_LIST - MID_K + i];
                a[i] = kind == 0
                    ? EfsFiles.unbind(Purpose.TAG, t, x, 1)
                    : EfsFiles.release(Purpose.TAG, t, x, 1);
            }
            _exec(
                string.concat(
                    "model validate tag ",
                    kind == 0 ? "masks" : "releases",
                    " of 32 entries of 49 at one topic"
                ),
                a,
                new bytes[](MID_K)
            );
            vm.revertToState(snap);
        }
        vm.revertToStateAndDelete(snap);
    }

    function test_model_validate_mid_list_folders() public {
        _rootFiles("ml-", MID_LIST);
        uint256 snap = vm.snapshotState();
        for (uint256 kind; kind < 2; ++kind) {
            Action[] memory a = new Action[](MID_K);
            for (uint256 i; i < MID_K; ++i) {
                bytes32 role = keccak256(_fname("ml-", MID_LIST - MID_K + i));
                a[i] = kind == 0
                    ? EfsFiles.unbind(Purpose.FOLDER, rootDir, role, 1)
                    : EfsFiles.release(Purpose.FOLDER, rootDir, role, 1);
            }
            _exec(
                string.concat(
                    "model validate folder ",
                    kind == 0 ? "masks" : "releases",
                    " of 32 entries of 49 in one folder"
                ),
                a,
                new bytes[](MID_K)
            );
            vm.revertToState(snap);
        }
        vm.revertToStateAndDelete(snap);
    }

    // ---- 10c. folder marks: composites (never fitted) ---------------------------------------------------------------
    // Whole publications of marks as docs/design/folder-marks.md section 7 sends them: the walk on save (one mark per
    // level of a path, the top level first), a file saved into a new folder with its walk, a new folder, hides, and
    // the later statements across parents, at one parent, and in a parent of 1,025 children.

    /// The path of `n` words `<seed>-0/.../<seed>-(n − 1)`, registered unmeasured. `id[i]` is the place of its first
    /// i + 1 words: id[0] a word page (a child of the root), the rest path records.
    function _markPath(string memory seed, uint256 n) internal returns (bytes32[] memory id) {
        _rememberTopics();
        EfsTopics.Types memory tt = _topicTypes();
        bytes[] memory w = new bytes[](n);
        for (uint256 i; i < n; ++i) {
            w[i] = bytes(string.concat(seed, "-", vm.toString(i)));
        }
        (Action[] memory a, bytes[] memory b,) = EfsTopics.registerPath(tt, w);
        _do(a, b);
        id = new bytes32[](n);
        id[0] = EfsTopics.wordPageId(tt.word, w[0]);
        for (uint256 i = 1; i < n; ++i) {
            id[i] = EfsTopics.childId(tt.topic, id[i - 1], EfsTopics.wordPageId(tt.word, w[i]));
        }
    }

    /// The walk (folder-marks.md 7.2): the mark of every level of `id`, the top level first, each a first statement.
    function _walkOf(bytes32[] memory id) internal pure returns (Action[] memory a) {
        a = new Action[](id.length);
        for (uint256 i; i < id.length; ++i) {
            a[i] = EfsTopics.mark(i == 0 ? EfsTopics.ROOT : id[i - 1], id[i], 0, 0);
        }
    }

    /// Two marks of other top-level places by the suite's principal, unmeasured: its list at the root and the root's
    /// shared list are then in use (two entries each), as they are for anyone who has saved before. Returns a third
    /// top-level place nobody has marked.
    function _rootInUse(string memory seed) internal returns (bytes32 spare) {
        bytes32[] memory top = _markRootKids(seed, 3);
        _markSome(address(0), EfsTopics.ROOT, top, 0, 2);
        return top[2];
    }

    /// Five first marks alone: the walk of a five-word path nobody has marked (the lists at the root in use, both
    /// lists new at each of the four levels below), then the same walk by a second author (every position exists;
    /// that author has written once before, a mark of another top-level place, so its list at the root holds one
    /// entry, and the shared list at each level below holds one: both open a word and are priced as new).
    function test_model_validate_marks_walk() public {
        bytes32[] memory id = _markPath("vmw", 5);
        bytes32 other = _rootInUse("vmw-x");
        _exec("model validate marks of a new 5-word path", _walkOf(id), new bytes[](5));
        address second = makeAddr("gas-model second author");
        _as(second);
        _send(second, _one1(EfsTopics.mark(EfsTopics.ROOT, other, 0, 0)));
        _exec(
            "model validate marks of a 5-word path another author marked",
            _walkOf(id),
            new bytes[](5)
        );
        _as(address(0));
    }

    /// A file saved into a new four-word folder (folder-marks.md 7.2): the path registered before, then one
    /// publication of the walk's four marks and the create-file recipe at the path. The lists at the root are in use.
    function test_model_validate_marks_with_a_save() public {
        bytes32[] memory id = _markPath("vms", 4);
        _rootInUse("vms-x");
        (Action[] memory ca, bytes[] memory cb,,) = EfsFiles.createFile(
            _types(), p, id[3], _salt("vms", 0), "readme.txt", "Meeting at 10:00.\n", true
        );
        (Action[] memory a, bytes[] memory b) = EfsFiles.concat(_walkOf(id), new bytes[](4), ca, cb);
        assertEq(a.length, 9, "four marks, CREATE, root, name, HEAD, FOLDER");
        _exec("model validate create file in a new 4-word folder with its marks", a, b);
    }

    /// A new folder (folder-marks.md 7.3): the child's word page, its path record and its pinned mark in one
    /// publication, `word` under `parent`.
    function _newFolder(string memory key, bytes32 parent, bytes memory word) internal {
        (Action[] memory ra, bytes[] memory rb, bytes32 child) =
            EfsTopics.registerChild(_topicTypes(), parent, word, true);
        (Action[] memory a, bytes[] memory b) = EfsFiles.concat(
            ra, rb, _one1(EfsTopics.mark(parent, child, 0, EfsTopics.PINNED)), new bytes[](1)
        );
        assertEq(a.length, 3, "word page, path record, mark");
        _exec(key, a, b);
    }

    /// Three new folders, one after another, under a two-word path the author has walked: the first where nobody
    /// has marked anything (both lists new), the second beside it (both lists hold one entry: each opens a word and
    /// is priced as new), the third beside those (both lists hold two: in use).
    function test_model_validate_new_folder() public {
        bytes32[] memory id = _markPath("vmf", 2);
        _do(_walkOf(id), new bytes[](2));
        _newFolder("model validate new folder", id[1], "notes");
        _newFolder("model validate new folder beside one", id[1], "drafts");
        _newFolder("model validate new folder lists exist", id[1], "photos");
    }

    /// First marks at parents in use: three children of one parent the author holds two marks at (one statement
    /// per parent is what the row measures, so the second and third find the parent warm), then by a second author
    /// one child of each of three parents the first author holds two marks at (that author's list new at each, the
    /// shared list in use).
    function test_model_validate_marks_at_parents() public {
        (bytes32[] memory one, bytes32[][] memory kid) = _markTopicKids("vmp-o", 1, 5);
        _markSome(address(0), one[0], kid[0], 3, 2);
        Action[] memory a = new Action[](3);
        for (uint256 i; i < 3; ++i) {
            a[i] = EfsTopics.mark(one[0], kid[0][i], 0, 0);
        }
        _exec("model validate first marks of 3 children of one parent", a, new bytes[](3));
        (bytes32[] memory parent, bytes32[][] memory k3) = _markTopicKids("vmp-t", 4, 3);
        address second = makeAddr("gas-model second author");
        _markSome(second, parent[3], k3[3], 0, 1);
        for (uint256 h; h < 3; ++h) {
            _markSome(address(0), parent[h], k3[h], 1, 2);
            a[h] = EfsTopics.mark(parent[h], k3[h][0], 0, 0);
        }
        _as(second);
        _exec("model validate first marks at 3 parents another author marked in", a, new bytes[](3));
        _as(address(0));
    }

    /// Hides (first "not this" statements) of three children of the root and three of one topic: at positions nobody
    /// has stated (the author holds two marks at each parent, so every append is inside a word), and by a second
    /// author on children the first author marked (the ordinary hide; that author has written once before, a mark of
    /// another top-level place, so its list holds one entry at the root and none at the topic: of its six appends,
    /// the root's first and the topic's first two are priced as new).
    function test_model_validate_mark_hides() public {
        bytes32[] memory rk = _markRootKids("vmh-r", 6);
        _markSome(address(0), EfsTopics.ROOT, rk, 4, 2);
        (bytes32[] memory parent, bytes32[][] memory tk) = _markTopicKids("vmh-t", 2, 5);
        _markSome(address(0), parent[0], tk[0], 3, 2);
        Action[] memory a = new Action[](6);
        for (uint256 i; i < 3; ++i) {
            a[i] = EfsTopics.denyMark(EfsTopics.ROOT, rk[i], 0, 0);
            a[3 + i] = EfsTopics.denyMark(parent[0], tk[0][i], 0, 0);
        }
        _exec("model validate mark lone noes at fresh positions", a, new bytes[](6));
        _markSome(address(0), parent[1], tk[1], 0, 3);
        _markSome(address(0), EfsTopics.ROOT, rk, 3, 1);
        for (uint256 i; i < 3; ++i) {
            a[i] = EfsTopics.denyMark(EfsTopics.ROOT, rk[3 + i], 0, 0);
            a[3 + i] = EfsTopics.denyMark(parent[1], tk[1][i], 0, 0);
        }
        address second = makeAddr("gas-model second author");
        _as(second);
        _send(second, _one1(EfsTopics.mark(EfsTopics.ROOT, rk[0], 0, 0)));
        _exec("model validate mark hides of children another author marked", a, new bytes[](6));
        _as(address(0));
    }

    /// `k` parents (word pages), each with `len` children the author marked (with `afterNo`, the measured child of
    /// each is a lone "not this" instead). The measured child of each parent is its entry len − 1.
    function _markParents(string memory seed, uint256 k, uint256 len)
        internal
        returns (bytes32[] memory pl, uint256[] memory e)
    {
        vm.pauseGasMetering();
        pl = _famPlaces(FAM_MARK, seed, k, len);
        uint256[] memory at = new uint256[](k);
        e = new uint256[](k);
        for (uint256 i; i < k; ++i) {
            at[i] = i * len + len - 1;
            e[i] = len - 1;
        }
        _famLists(FAM_MARK, pl, len, at);
        vm.resumeGasMetering();
    }

    /// One parent with `len` children the author marked (with `afterNo`, the measured ones lone "not this"
    /// instead); the measured children are its entries first, first + step, ... (`n` of them). Returns the parent
    /// once per measured child, and the entries.
    function _markParent(string memory seed, uint256 len, uint256 n, uint256 first, uint256 step)
        internal
        returns (bytes32[] memory pl, uint256[] memory e)
    {
        vm.pauseGasMetering();
        bytes32[] memory one = _famPlaces(FAM_MARK, seed, 1, len);
        e = new uint256[](n);
        pl = new bytes32[](n);
        for (uint256 q; q < n; ++q) {
            e[q] = first + q * step;
            pl[q] = one[0];
        }
        _famLists(FAM_MARK, one, len, e);
        vm.resumeGasMetering();
    }

    /// The later statement `which` (`_famLater`) on child e[i] of pl[i], for every i.
    function _marksLater(bytes32[] memory pl, uint256[] memory e, uint256 which)
        internal
        view
        returns (Action[] memory a)
    {
        a = new Action[](pl.length);
        for (uint256 i; i < pl.length; ++i) {
            a[i] = _famLater(FAM_MARK, pl[i], e[i], i, which);
        }
    }

    /// The composites `validate mark <kind> <what>` over the children (pl[i], e[i]): masks, releases, restores
    /// (after unmeasured masks) and, with `numbers`, changes of number (0 to PINNED), each from the same state.
    function _measureMarksLater(
        string memory what,
        bytes32[] memory pl,
        uint256[] memory e,
        bool numbers
    ) internal {
        string[4] memory kind = ["masks", "releases", "restores", "number changes"];
        uint256 snap = vm.snapshotState();
        for (uint256 w; w < (numbers ? 4 : 3); ++w) {
            if (w == 2) _paused(_marksLater(pl, e, 0));
            _exec(
                string.concat("model validate mark ", kind[w], " ", what),
                _marksLater(pl, e, w),
                new bytes[](pl.length)
            );
            vm.revertToState(snap);
        }
        vm.revertToStateAndDelete(snap);
    }

    /// The composite `validate mark yeses after lone noes <what>`: the measured children are the author's lone
    /// "not this" statements (`afterNo`), each child marked once by another author (unmeasured, so its backlink list
    /// holds one entry), then the author's yeses.
    function _measureMarksAfterNo(string memory what, bytes32[] memory pl, uint256[] memory e)
        internal
    {
        vm.pauseGasMetering();
        Action[] memory o = new Action[](pl.length);
        for (uint256 i; i < pl.length; ++i) {
            (bytes32 child,) = _famEntry(FAM_MARK, pl[i], e[i], i);
            o[i] = EfsTopics.mark(pl[i], child, 0, 0);
        }
        _as(LEVEL_B);
        _send(LEVEL_B, o);
        _as(address(0));
        vm.resumeGasMetering();
        _exec(
            string.concat("model validate mark yeses after lone noes ", what),
            _marksLater(pl, e, 4),
            new bytes[](pl.length)
        );
    }

    /// 32 parents, each holding the one child the author marked (lists of one entry).
    function test_model_validate_later_marks_across() public {
        (bytes32[] memory pl, uint256[] memory e) = _markParents("vma", ACROSS, 1);
        _measureMarksLater("across 32 parents", pl, e, true);
    }

    /// One parent holding 12 children the author marked; the statements are on eight of them (entries 4 to 11).
    function test_model_validate_later_marks_one_parent() public {
        (bytes32[] memory pl, uint256[] memory e) = _markParent("vmo", 12, 8, 4, 1);
        _measureMarksLater("of 8 children of 12 at one parent", pl, e, true);
    }

    /// One parent holding 1,025 children the author marked; eight spread ones (entries 128, 256, ..., 1,024).
    function test_model_validate_later_marks_1025() public {
        (bytes32[] memory pl, uint256[] memory e) = _markParent("vmk", 1025, 8, 128, 128);
        _measureMarksLater("of 8 children of 1025 at one parent", pl, e, true);
    }

    /// Four parents holding 1,025 children each; the statement at each is on entry 1,024.
    function test_model_validate_later_marks_entry1024() public {
        (bytes32[] memory pl, uint256[] memory e) = _markParents("vme", 4, 1025);
        _measureMarksLater("at entry 1024 across 4 parents", pl, e, false);
    }

    function test_model_validate_after_no_marks_across() public {
        afterNo = true;
        (bytes32[] memory pl, uint256[] memory e) = _markParents("vna", ACROSS, 1);
        _measureMarksAfterNo("across 32 parents", pl, e);
    }

    function test_model_validate_after_no_marks_one_parent() public {
        afterNo = true;
        (bytes32[] memory pl, uint256[] memory e) = _markParent("vno", 12, 8, 4, 1);
        _measureMarksAfterNo("of 8 children of 12 at one parent", pl, e);
    }

    function test_model_validate_after_no_marks_1025() public {
        afterNo = true;
        (bytes32[] memory pl, uint256[] memory e) = _markParent("vnk", 1025, 8, 128, 128);
        _measureMarksAfterNo("of 8 children of 1025 at one parent", pl, e);
    }

    function test_model_validate_after_no_marks_entry1024() public {
        afterNo = true;
        (bytes32[] memory pl, uint256[] memory e) = _markParents("vne", 4, 1025);
        _measureMarksAfterNo("at entry 1024 across 4 parents", pl, e);
    }

    // ---- 11. guarded publications (design §5.1; tools/gas-model.mjs `guard`) ---------------------------------------
    // A guard is checked by the ingress inside prepare, before any action applies and before the index floor is set,
    // and the core stores one fresh evidence word (`readSetHash`) and emits `ReadSetChecked` with the guard's bytes.
    // The index does the same work guarded or not, so every row here is a pair from one state: `guard <key> plain`
    // (the publication without a guard) and `guard <key> guarded` (the same publication with the guard), both
    // measured as every other row (cooled, with the kernel-only run); the script fits the differences.

    /// The guard over `pr` × `pos` (position-major) whose expected heads are the heads as stored now, hashed as the
    /// ingress hashes them (head-snapshot profile 2: word 0, and the target word only when targetKind != 0).
    function _guardOf(bytes32[] memory pr, bytes32[] memory pos)
        internal
        view
        returns (bytes memory)
    {
        uint256 n = pr.length;
        uint256 m = pos.length;
        bytes32[] memory h = new bytes32[](n * m);
        ILedgerCommitments cm = ILedgerCommitments(r.hot.ingress());
        for (uint256 j; j < m; ++j) {
            for (uint256 i; i < n; ++i) {
                uint256 slot = Layout.bindingsHeadsSlot(Keys.binding(pr[i], pos[j]));
                (uint8 st, uint48 rev, uint48 adm, uint8 tk,,,,) =
                    Layout.unpackHeadRowWord0(r.hot.extsload(bytes32(slot)));
                bytes32 t;
                if (tk != 0) t = r.hot.extsload(bytes32(slot + 1));
                h[j * n + i] = cm.headSnapshotHash(st, uint64(rev), uint64(adm), t);
            }
        }
        return abi.encode(ReadSet(pr, pos, h));
    }

    /// One measured run of `a` with `guard` (empty: none), as `_exec` measures (kernel-only run first, same state).
    function _execG(string memory label, Action[] memory a, bytes[] memory b, bytes memory guard)
        internal
    {
        Native memory cx = _ctx(a);
        uint256 snap = vm.snapshotState();
        address index = address(r.g.index);
        vm.mockCall(
            index,
            abi.encodeWithSelector(IRealmIndex.onAdmission.selector),
            abi.encode(IRealmIndex.onAdmission.selector)
        );
        vm.mockCall(
            index,
            abi.encodeWithSelector(IRealmIndex.afterPublication.selector),
            abi.encode(IRealmIndex.afterPublication.selector)
        );
        _beforeExecute();
        r.ledger.execute(a, b, cx, guard);
        emit log_named_uint(
            string.concat(label, " kernel frame gas"), vm.lastFrameGas().gasTotalUsed
        );
        vm.clearMockedCalls();
        vm.revertToStateAndDelete(snap);
        _beforeExecute();
        uint256 before = gasleft();
        r.ledger.execute(a, b, cx, guard);
        uint256 used = before - gasleft();
        Vm.Gas memory f = vm.lastFrameGas();
        emit log_named_uint(string.concat(label, " gas"), used);
        emit log_named_uint(string.concat(label, " frame gas"), f.gasTotalUsed);
        if (f.gasStateUsed != 0) {
            emit log_named_int(string.concat(label, " frame state gas"), f.gasStateUsed);
        }
    }

    /// `guard <key> plain` and, from the same state, `guarded` (the label `guardedLabel` when it is not empty).
    function _guardPair(
        string memory key,
        Action[] memory a,
        bytes[] memory b,
        bytes memory guard,
        string memory guardedLabel
    ) internal {
        uint256 snap = vm.snapshotState();
        _execG(string.concat("model guard ", key, " plain"), a, b, "");
        vm.revertToState(snap);
        _execG(
            bytes(guardedLabel).length != 0
                ? guardedLabel
                : string.concat("model guard ", key, " guarded"),
            a,
            b,
            guard
        );
        vm.revertToStateAndDelete(snap);
    }

    function _ids(string memory seed, uint256 n) internal pure returns (bytes32[] memory l) {
        l = new bytes32[](n);
        for (uint256 i; i < n; ++i) {
            l[i] = keccak256(abi.encode("gas-model guard", seed, i));
        }
    }

    function _one32(bytes32 v) internal pure returns (bytes32[] memory l) {
        l = new bytes32[](1);
        l[0] = v;
    }

    function _folderPos(bytes32 dir, uint256 name) internal pure returns (bytes32) {
        return Keys.position(Purpose.FOLDER, dir, keccak256(_bindName(name)));
    }

    /// Never-bound heads (UNSET: the guard reads one word each) of made-up principals and positions under a one-CREATE
    /// publication: the small grid (n, m ∈ {1, 2, 4}) the linear terms are fitted from, and the larger sizes and the
    /// maxima (n ≤ 64, m ≤ 128, n·m ≤ 256) the fit is checked against (the kernel's memory grows with the guard).
    function test_model_guard_unset() public {
        (Action[] memory a, bytes[] memory b) = _one(_create(_salt("guard create", 0)), "");
        uint256 snap = vm.snapshotState();
        _execG("model guard create plain", a, b, "");
        vm.revertToState(snap);
        uint256[2][15] memory nm = [
            [uint256(1), 1],
            [uint256(2), 1],
            [uint256(4), 1],
            [uint256(1), 2],
            [uint256(2), 2],
            [uint256(4), 2],
            [uint256(1), 4],
            [uint256(2), 4],
            [uint256(4), 4],
            [uint256(16), 16],
            [uint256(1), 64],
            [uint256(1), 128],
            [uint256(2), 128],
            [uint256(64), 1],
            [uint256(64), 4]
        ];
        for (uint256 x; x < nm.length; ++x) {
            bytes memory g = _guardOf(_ids("principal", nm[x][0]), _ids("position", nm[x][1]));
            _execG(
                string.concat(
                    "model guard create unset n",
                    vm.toString(nm[x][0]),
                    " m",
                    vm.toString(nm[x][1]),
                    " guarded"
                ),
                a,
                b,
                g
            );
            vm.revertToState(snap);
        }
        vm.revertToStateAndDelete(snap);
    }

    /// One head not written by the publication (a CREATE), by its state as stored: BOUND (two words), MASKED with a
    /// kept target (two words), and a lone no (MASKED, never bound: one word).
    function test_model_guard_unwritten() public {
        (Action[] memory a, bytes[] memory b) = _one(_create(_salt("guard create", 1)), "");
        // BOUND: p's HEAD of s[8] (setUp P5)
        bytes32 head8 = Keys.position(Purpose.HEAD, s[8], 0);
        _guardPair("create bound", a, b, _guardOf(_one32(p), _one32(head8)), "");
        // MASKED with a kept target: d1 name 9 (bound to s[29 + 0] in setUp) masked first, unmeasured
        _do(
            _one1(_bindKind(ActionKind.UNBIND, Purpose.FOLDER, d1, keccak256(_bindName(9)), 0, 1)),
            new bytes[](1)
        );
        _guardPair("create masked kept", a, b, _guardOf(_one32(p), _one32(_folderPos(d1, 9))), "");
        // a lone no: d1 name 0 masked at an UNSET head (targetKind 0)
        _do(
            _one1(_bindKind(ActionKind.UNBIND, Purpose.FOLDER, d1, keccak256(_bindName(0)), 0, 0)),
            new bytes[](1)
        );
        _guardPair("create lone no", a, b, _guardOf(_one32(p), _one32(_folderPos(d1, 0))), "");
    }

    /// One head the publication writes (its only action), by the head's state and targetKind before the action and
    /// the action's kind: what the planner sees. Apply reads the target word on every BIND and on an UNBIND or RELEASE
    /// of a BOUND head, so the guard finds both words warm there; on an UNBIND or RELEASE of a MASKED head with a kept
    /// target apply never reads it, so the guard's read is cold.
    function test_model_guard_written() public {
        bytes[] memory b = new bytes[](1);
        uint256 snap = vm.snapshotState();
        // UNSET: a first bind, a first mask
        _writtenPair("bind unset", _bind(Purpose.FOLDER, d1, keccak256(_bindName(0)), s[26], 0), 0);
        _writtenPair(
            "unbind unset",
            _bindKind(ActionKind.UNBIND, Purpose.FOLDER, d1, keccak256(_bindName(1)), 0, 0),
            1
        );
        // BOUND (setUp P5: names 6..15 bound in d1)
        _writtenPair("bind bound", _bind(Purpose.FOLDER, d1, keccak256(_bindName(6)), s[32], 1), 6);
        _writtenPair(
            "unbind bound",
            _bindKind(ActionKind.UNBIND, Purpose.FOLDER, d1, keccak256(_bindName(9)), 0, 1),
            9
        );
        _writtenPair(
            "release bound",
            _bindKind(ActionKind.RELEASE, Purpose.FOLDER, d1, keccak256(_bindName(12)), 0, 1),
            12
        );
        // MASKED, never bound (targetKind 0): a yes after a lone no
        _do(
            _one1(_bindKind(ActionKind.UNBIND, Purpose.FOLDER, d1, keccak256(_bindName(2)), 0, 0)),
            b
        );
        _writtenPair(
            "bind masked never bound",
            _bind(Purpose.FOLDER, d1, keccak256(_bindName(2)), s[27], 1),
            2
        );
        vm.revertToState(snap);
        // MASKED with a kept target: d1 name 0 bound to s[0], then masked (unmeasured)
        _do(_one1(_bind(Purpose.FOLDER, d1, keccak256(_bindName(0)), s[0], 0)), b);
        _do(
            _one1(_bindKind(ActionKind.UNBIND, Purpose.FOLDER, d1, keccak256(_bindName(0)), 0, 1)),
            b
        );
        _writtenPair(
            "bind masked kept", _bind(Purpose.FOLDER, d1, keccak256(_bindName(0)), s[0], 2), 0
        );
        _writtenPair(
            "unbind masked kept",
            _bindKind(ActionKind.UNBIND, Purpose.FOLDER, d1, keccak256(_bindName(0)), 0, 2),
            0
        );
        _writtenPair(
            "release masked kept",
            _bindKind(ActionKind.RELEASE, Purpose.FOLDER, d1, keccak256(_bindName(0)), 0, 2),
            0
        );
        vm.revertToStateAndDelete(snap);
    }

    function _writtenPair(string memory what, Action memory x, uint256 name) internal {
        _guardPair(
            string.concat("written ", what),
            _one1(x),
            new bytes[](1),
            _guardOf(_one32(p), _one32(_folderPos(d1, name))),
            ""
        );
    }

    // ---- 11b. guarded composites (never fitted): the shapes of tools/gas-plan.mjs `shapes`, guarded --------------
    // Sizes: the planner's largest guarded batch of each shape on each schedule (tools/gas-plan.mjs on this release's
    // gas/model.json), measured on both schedules; each beside its plain twin (`guard <key> plain`).
    uint256 internal constant G_MOVES_PRAGUE = 20;
    uint256 internal constant G_MOVES_AMSTERDAM = 24;
    uint256 internal constant G_MASKS_PRAGUE = 53;
    uint256 internal constant G_MASKS_AMSTERDAM = 53;
    uint256 internal constant G_RESTORES_PRAGUE = 47;
    uint256 internal constant G_RESTORES_AMSTERDAM = 47;
    uint256 internal constant G_NUMBERS_PRAGUE = 61;
    uint256 internal constant G_NUMBERS_AMSTERDAM = 63;

    function _distinct(uint256 a, uint256 b) internal pure returns (uint256[] memory l) {
        l = new uint256[](a == b ? 1 : 2);
        l[0] = a;
        if (a != b) l[1] = b;
    }

    /// The guard's one principal (the author) over `pos`.
    function _mine(bytes32[] memory pos) internal view returns (bytes memory) {
        return _guardOf(_one32(p), pos);
    }

    /// k moves of root-folder files to fresh names in another folder, no name PUBLISH (as `_moveToFresh`), guarding
    /// both heads of every move: 1 principal × 2k positions, all written (a RELEASE of a BOUND head, a first bind).
    function test_model_validate_guarded_moves() public {
        uint256[] memory ks = _distinct(G_MOVES_PRAGUE, G_MOVES_AMSTERDAM);
        uint256 snap = vm.snapshotState();
        for (uint256 x; x < ks.length; ++x) {
            uint256 k = ks[x];
            (Action[] memory a, bytes[] memory b, bytes32 dest) = _movesBuilt(k, false);
            bytes32[] memory pos = new bytes32[](2 * k);
            for (uint256 i; i < k; ++i) {
                pos[2 * i] = Keys.position(Purpose.FOLDER, rootDir, keccak256(_fname("fa-", i)));
                pos[2 * i + 1] = Keys.position(Purpose.FOLDER, dest, keccak256(_fname("fb-", i)));
            }
            string memory what = string.concat(vm.toString(k), " moves");
            _guardPair(
                what,
                a,
                b,
                _mine(pos),
                string.concat(
                    "model validate guarded ",
                    what,
                    " guarding their ",
                    vm.toString(2 * k),
                    " heads"
                )
            );
            vm.revertToState(snap);
        }
        vm.revertToStateAndDelete(snap);
    }

    /// `n` files created in the root folder (unmeasured); their root-folder positions.
    function _rootFiles(string memory pre, uint256 n)
        internal
        returns (bytes32[] memory file, bytes32[] memory pos)
    {
        vm.pauseGasMetering();
        file = new bytes32[](n);
        pos = new bytes32[](n);
        Action[] memory a = new Action[](0);
        bytes[] memory b = new bytes[](0);
        for (uint256 i; i < n; ++i) {
            (Action[] memory x, bytes[] memory y, bytes32 fl,) = EfsFiles.createFile(
                _types(), p, rootDir, _salt(pre, i), _fname(pre, i), "Folder notes.\n", true
            );
            file[i] = fl;
            pos[i] = Keys.position(Purpose.FOLDER, rootDir, keccak256(_fname(pre, i)));
            (a, b) = EfsFiles.concat(a, b, x, y);
        }
        _doIn(a, b, 60);
        vm.resumeGasMetering();
    }

    /// k masks of root-folder entries (UNBIND of BOUND heads) and k restores of masked entries to their kept files
    /// (BIND of MASKED heads with a kept target), each guarding its k written heads (1 principal × k positions).
    function test_model_validate_guarded_folder_masks_and_restores() public {
        uint256 snap = vm.snapshotState();
        for (uint256 kind; kind < 2; ++kind) {
            uint256[] memory ks = kind == 0
                ? _distinct(G_MASKS_PRAGUE, G_MASKS_AMSTERDAM)
                : _distinct(G_RESTORES_PRAGUE, G_RESTORES_AMSTERDAM);
            for (uint256 x; x < ks.length; ++x) {
                uint256 k = ks[x];
                (bytes32[] memory file, bytes32[] memory pos) = _rootFiles("gm-", k);
                Action[] memory a = new Action[](k);
                for (uint256 i; i < k; ++i) {
                    a[i] = EfsFiles.unbind(Purpose.FOLDER, rootDir, keccak256(_fname("gm-", i)), 1);
                }
                if (kind == 1) {
                    vm.pauseGasMetering();
                    _do(a, new bytes[](k));
                    vm.resumeGasMetering();
                    for (uint256 i; i < k; ++i) {
                        a[i] = EfsFiles.bind(
                            Purpose.FOLDER, rootDir, keccak256(_fname("gm-", i)), file[i], 2
                        );
                    }
                }
                string memory what = string.concat(
                    vm.toString(k), kind == 0 ? " folder masks" : " folder restores to kept files"
                );
                _guardPair(
                    what,
                    a,
                    new bytes[](k),
                    _mine(pos),
                    string.concat("model validate guarded ", what, " guarding their heads")
                );
                vm.revertToState(snap);
            }
        }
        vm.revertToStateAndDelete(snap);
    }

    /// k number changes of asserted tags at one topic (re-binds of BOUND heads), guarding their k heads.
    function test_model_validate_guarded_tag_number_changes() public {
        _tagged();
        uint256[] memory ks = _distinct(G_NUMBERS_PRAGUE, G_NUMBERS_AMSTERDAM);
        uint256 snap = vm.snapshotState();
        for (uint256 x; x < ks.length; ++x) {
            uint256 k = ks[x];
            bytes32[] memory th = _things("gn", k);
            Action[] memory a = new Action[](k);
            bytes32[] memory pos = new bytes32[](k);
            for (uint256 i; i < k; ++i) {
                a[i] = EfsTopics.tag(TOPIC, th[i], 0, 0);
                pos[i] = Keys.position(Purpose.TAG, TOPIC, th[i]);
            }
            vm.pauseGasMetering();
            _doIn(a, new bytes[](k), 16);
            vm.resumeGasMetering();
            for (uint256 i; i < k; ++i) {
                a[i] = EfsTopics.tag(TOPIC, th[i], 1, 7);
            }
            string memory what = string.concat(vm.toString(k), " tag number changes");
            _guardPair(
                what,
                a,
                new bytes[](k),
                _mine(pos),
                string.concat("model validate guarded ", what, " guarding their heads")
            );
            vm.revertToState(snap);
        }
        vm.revertToStateAndDelete(snap);
    }

    /// `n` address-shaped things (TAG targets that need no record).
    function _things(string memory seed, uint256 n) internal pure returns (bytes32[] memory t) {
        t = new bytes32[](n);
        for (uint256 i; i < n; ++i) {
            t[i] = bytes32(
                uint256(uint160(uint256(keccak256(abi.encode("gas-model thing", seed, i)))))
            );
        }
    }

    /// An edit of one file (PUBLISH files-child/1 form 0, 114 bytes; BIND HEAD re-bind) guarding a 64-principal lens
    /// at the file's HEAD position: the author's head (written) and 63 other authors' BOUND HEADs (two words each).
    function test_model_validate_guarded_lens_edit() public {
        bytes32[] memory pr = new bytes32[](64);
        pr[0] = p;
        vm.pauseGasMetering();
        for (uint256 i = 1; i < 64; ++i) {
            address who = address(uint160(uint256(keccak256(abi.encode("gas-model lens", i)))));
            _as(who);
            pr[i] = p;
            _send(who, _one1(_bind(Purpose.HEAD, s[8], 0, roots[8], 0)));
        }
        _as(address(0));
        vm.resumeGasMetering();
        (Action[] memory a, bytes[] memory b,) =
            EfsFiles.edit(_types(), s[8], roots[8], "Meeting at 10:00.\n", 1);
        assertEq(b[0].length, 114);
        _guardPair(
            "lens edit",
            a,
            b,
            _guardOf(pr, _one32(Keys.position(Purpose.HEAD, s[8], 0))),
            "model validate guarded lens edit 64 principals"
        );
    }

    /// The guard maxima on a one-CREATE publication: 1 × 128 and 2 × 128 BOUND heads (two words each) of TAG
    /// positions the author (and a second author) asserted, none written.
    function test_model_validate_guarded_maxima() public {
        _tagged();
        bytes32[] memory th = _things("gx", 128);
        bytes32[] memory pos = new bytes32[](128);
        Action[] memory t = new Action[](128);
        for (uint256 i; i < 128; ++i) {
            t[i] = EfsTopics.tag(TOPIC, th[i], 0, 0);
            pos[i] = Keys.position(Purpose.TAG, TOPIC, th[i]);
        }
        vm.pauseGasMetering();
        _doIn(t, new bytes[](128), 16);
        _as(LEVEL_B);
        for (uint256 i; i < 128; i += 16) {
            Action[] memory x = new Action[](16);
            for (uint256 j; j < 16; ++j) {
                x[j] = t[i + j];
            }
            _send(LEVEL_B, x);
        }
        _as(address(0));
        vm.resumeGasMetering();
        (Action[] memory a, bytes[] memory b) = _one(_create(_salt("guard create", 2)), "");
        _guardPair(
            "create bound n1 m128", a, b, _mine(pos), "model validate guarded create 1 x 128 bound"
        );
        bytes32[] memory pr = new bytes32[](2);
        pr[0] = p;
        pr[1] = Keys.principalFor(LEVEL_B, r.hot.realmOrigin());
        _guardPair(
            "create bound n2 m128",
            a,
            b,
            _guardOf(pr, pos),
            "model validate guarded create 2 x 128 bound"
        );
    }

    function _types() internal view returns (EfsFiles.Types memory t) {
        t = EfsFiles.Types({
            root: typeIds[T_ROOT],
            child: typeIds[T_CHILD],
            directory: typeIds[T_DIRECTORY],
            name: typeIds[T_NAME],
            bytes_: typeIds[T_BYTES],
            content: typeIds[T_CONTENT],
            external_: typeIds[T_EXTERNAL],
            alias_: typeIds[T_ALIAS],
            notice: typeIds[T_NOTICE],
            span: typeIds[T_SPAN]
        });
    }
}
