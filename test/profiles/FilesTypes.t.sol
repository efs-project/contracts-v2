// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {DescribedCodec} from "../../src/types/DescribedCodec.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {CodeScan} from "../../src/lib/CodeScan.sol";
import {FilesTypes} from "../../src/profiles/FilesTypes.sol";
import {FilesChildRule} from "../../src/profiles/FilesChildRule.sol";
import {FilesRootRule} from "../../src/profiles/FilesRootRule.sol";
import {FilesContentRule} from "../../src/profiles/FilesContentRule.sol";
import {FilesSpanRule} from "../../src/profiles/FilesSpanRule.sol";
import {TopicRule} from "../../src/profiles/TopicRule.sol";
import {TopicContextTables} from "../../src/profiles/TopicContextTables.sol";
import {TopicWordRule} from "../../src/profiles/TopicWordRule.sol";
import {AcceptContext, IAcceptor, RefHeader} from "../../src/interfaces/IAcceptor.sol";
import {Factory} from "../harness/doubles/Factory.sol";
import {FilesFixture} from "./FilesFixture.sol";

/// @notice The thirteen descriptors from `FilesTypes` and `TopicTypes`: they parse under codec `efs/described/1` exactly as the
///         registry parses them, their headers name the deterministic instances, their REF32 projections are the
///         ones design §12.1 lists, `typeIdOf` is the registry's derivation, and every instance is a plain runtime.
contract FilesTypesTest is FilesFixture {
    string[13] internal names = [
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
    uint8[13] internal refHeaderWords = [1, 2, 1, 1, 1, 3, 1, 1, 1, 3, 1, 1, 1];
    uint8[13] internal dependencyClass = [2, 2, 1, 1, 1, 1, 1, 2, 2, 1, 1, 1, 1];
    /// Header byte 133: `TYPE_FLAG_EMITS_BODY` for files-name/3, topic-word/1, topic/1 and text/1 only.
    uint8[13] internal flags = [0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1];

    function setUp() public {
        _deployProfile();
    }

    function parse(bytes calldata d)
        external
        pure
        returns (DescribedCodec.Header memory h, bytes32[] memory refs, bytes memory name)
    {
        (h, refs) = DescribedCodec.parse(d);
        name = DescribedCodec.name(d, h);
    }

    function test_descriptors_parse_as_the_registry_parses_them() public view {
        for (uint8 t; t < TYPE_COUNT; ++t) {
            bytes memory d = descriptors[t];
            (DescribedCodec.Header memory h, bytes32[] memory refs, bytes memory name) =
                this.parse(d);
            assertEq(string(name), names[t]);
            assertEq(h.grade, DescribedCodec.GRADE_NATIVE);
            assertEq(h.ruleMode, 1);
            assertEq(h.dependencyClass, dependencyClass[t]);
            assertEq(h.textProfile, 1);
            assertEq(h.validationGas, 0);
            assertEq(h.declarationKey, declarationKey);
            assertEq(
                h.namespace, t < T_TOPIC_WORD ? keccak256("efs/files/1") : keccak256("efs/topics/1")
            );
            assertEq(uint8(d[133]), flags[t], "flags byte 133");
            assertEq(
                h.ruleCodehash, instances[t].codehash, "ruleCodehash names the instance's runtime"
            );
            assertEq(h.auxHash, initcodeHashes[t], "ruleInitcodeHash");
            assertEq(Factory.predict(initcodes[t]), instances[t], "CREATE2(factory, 0, initcode)");
            assertEq(h.refHeaderWords, refHeaderWords[t]);
            // the registry's derivation (TypeRegistry._retain) equals FilesTypes.typeIdOf
            assertEq(
                Keys.typeId(
                    keccak256(abi.encode(Keys.DOM_DESCRIBED_SHAPE, d)), refs, h.ruleCodehash
                ),
                typeIds[t]
            );
            bytes32[] memory projected = FilesTypes.refTypesOf(d);
            assertEq(projected.length, refs.length);
            for (uint256 i; i < refs.length; ++i) {
                assertEq(projected[i], refs[i]);
            }
            assertLe(d.length, 4096);
        }
    }

    function test_ref_projections_are_the_design_rows() public view {
        (, bytes32[] memory refs,) = this.parse(descriptors[T_CHILD]);
        assertEq(refs.length, 1);
        assertEq(refs[0], bytes32(0), "files-child/1 refs [0 = ANY]");
        (, refs,) = this.parse(descriptors[T_CONTENT]);
        assertEq(refs.length, 1);
        assertEq(refs[0], bytes32(0), "files-content/1 refs [0 = ANY] (the rule checks by carrier)");
        (, refs,) = this.parse(descriptors[T_SPAN]);
        assertEq(refs.length, 2);
        assertEq(refs[0], bytes32(0), "files-span/1 refs [0 = ANY, 0 = ANY]");
        assertEq(refs[1], bytes32(0));
        (, refs,) = this.parse(descriptors[T_EXTERNAL]);
        assertEq(refs.length, 1);
        assertEq(refs[0], typeIds[T_BYTES], "files-external/1 refs [files-bytes/1]");
        (, refs,) = this.parse(descriptors[T_TOPIC]);
        assertEq(refs.length, 2);
        assertEq(refs[0], bytes32(0), "topic/1 refs [0 = ANY, topic-word/1]");
        assertEq(refs[1], typeIds[T_TOPIC_WORD]);
        uint8[8] memory none =
            [T_ROOT, T_DIRECTORY, T_NAME, T_BYTES, T_ALIAS, T_NOTICE, T_TOPIC_WORD, T_TEXT];
        for (uint256 i; i < none.length; ++i) {
            (, refs,) = this.parse(descriptors[none[i]]);
            assertEq(refs.length, 0);
        }
    }

    function test_ids_are_distinct_and_commit_to_key_rule_and_constructor_state() public {
        for (uint256 i; i < TYPE_COUNT; ++i) {
            for (uint256 j = i + 1; j < TYPE_COUNT; ++j) {
                assertTrue(typeIds[i] != typeIds[j], "distinct Types");
            }
            assertGe(uint256(typeIds[i]), 1 << 16, "never a ref sentinel");
        }
        // another declaration key: every id changes
        address other = vm.addr(0xBEEF);
        for (uint8 t; t < TYPE_COUNT; ++t) {
            bytes memory d = _descriptor(t, other, instances[t], initcodeHashes[t]);
            assertTrue(FilesTypes.typeIdOf(d) != typeIds[t], "the key is identity-bearing");
        }
        // the child rule pinned to another root Type: same runtime, another instance and another Type id
        bytes memory initcode = abi.encodePacked(
            type(FilesChildRule).creationCode,
            abi.encode(keccak256("another root"), typeIds[T_CONTENT], typeIds[T_EXTERNAL])
        );
        address instance = Factory.deploy(initcode);
        assertEq(instance.codehash, instances[T_CHILD].codehash);
        assertTrue(instance != instances[T_CHILD]);
        assertTrue(
            FilesTypes.typeIdOf(
                    FilesTypes.filesChild(declarationKey, instance, keccak256(initcode))
                ) != typeIds[T_CHILD]
        );
        assertEq(FilesChildRule(instances[T_CHILD]).rootTypeId(), typeIds[T_ROOT]);
        assertEq(FilesChildRule(instances[T_CHILD]).contentTypeId(), typeIds[T_CONTENT]);
        assertEq(FilesChildRule(instances[T_CHILD]).externalTypeId(), typeIds[T_EXTERNAL]);
        assertEq(FilesRootRule(instances[T_ROOT]).contentTypeId(), typeIds[T_CONTENT]);
        assertEq(FilesRootRule(instances[T_ROOT]).externalTypeId(), typeIds[T_EXTERNAL]);
        assertEq(FilesContentRule(instances[T_CONTENT]).bytesTypeId(), typeIds[T_BYTES]);
        assertEq(FilesContentRule(instances[T_CONTENT]).spanTypeId(), typeIds[T_SPAN]);
        assertEq(FilesSpanRule(instances[T_SPAN]).bytesTypeId(), typeIds[T_BYTES]);
        assertEq(validator.nameTypeId(), typeIds[T_NAME]);
        assertEq(validator.directoryTypeId(), typeIds[T_DIRECTORY]);
        assertEq(validator.rootTypeId(), typeIds[T_ROOT]);
        assertEq(validator.childTypeId(), typeIds[T_CHILD]);
        assertEq(validator.topicTypeId(), typeIds[T_TOPIC]);
        assertEq(validator.topicWordTypeId(), typeIds[T_TOPIC_WORD]);
        assertEq(TopicRule(instances[T_TOPIC]).wordTypeId(), typeIds[T_TOPIC_WORD]);
    }

    /// The fixture deploys every rule through the deterministic factory, as a NATIVE instance is deployed on a
    /// chain. The word rule's constructor creates its context table: after that deployment the table stands at the
    /// CREATE address of (the rule, nonce 1) with the table's code, and the rule judges a joined emoji with it.
    function test_the_word_rule_the_fixture_deploys_has_its_context_table() public view {
        address wordRule = instances[T_TOPIC_WORD];
        assertEq(
            wordRule,
            Factory.predict(type(TopicWordRule).creationCode),
            "CREATE2 through the factory"
        );
        address table = vm.computeCreateAddress(wordRule, 1);
        bytes memory code =
            abi.encodePacked(hex"00", TopicContextTables.PICTOGRAPH, TopicContextTables.JOINING);
        assertEq(table.code, code, "the context table's code");
        assertEq(table.codehash, 0x3818fda8f200a8594d9c62287ffa1ae39b8095568aa90c324c57a536d9165009);
        assertEq(vm.getNonce(wordRule), 2, "the table is the rule's one creation");
        AcceptContext memory c;
        c.typeId = typeIds[T_TOPIC_WORD];
        c.ledger = address(this); // the rule answers only the ledger its context names: here, this test
        // woman, U+200D, laptop: admitted only with the pictograph table
        assertEq(
            TopicWordRule(wordRule)
                .accept(c, hex"f09f91a9e2808df09f92bb", new bytes32[](0), new RefHeader[](0)),
            IAcceptor.accept.selector
        );
    }

    function test_every_profile_runtime_is_plain_and_sized() public {
        for (uint8 t; t < TYPE_COUNT; ++t) {
            assertEq(CodeScan.scan(instances[t].code), 0, names[t]);
            emit log_named_uint(
                string.concat(names[t], " rule runtime bytes"), instances[t].code.length
            );
        }
        assertEq(CodeScan.scan(refuseAll.code), 0);
        assertEq(CodeScan.scan(address(validator).code), 0);
        emit log_named_uint("RefuseAllPolicy runtime bytes", refuseAll.code.length);
        emit log_named_uint("FilesFinalValidator runtime bytes", address(validator).code.length);
        for (uint8 t; t < TYPE_COUNT; ++t) {
            emit log_named_uint(string.concat(names[t], " descriptor bytes"), descriptors[t].length);
            emit log_named_bytes32(string.concat(names[t], " type id (test key)"), typeIds[t]);
        }
    }
}
