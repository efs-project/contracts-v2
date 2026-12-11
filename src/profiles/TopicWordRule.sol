// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {IAcceptor, AcceptContext, RefHeader} from "../interfaces/IAcceptor.sol";
import {FilesProfile} from "./FilesProfile.sol";
import {TopicProfile, E_TOPIC_REFUSED} from "./TopicProfile.sol";

/// @title TopicWordRule — the mandatory rule of `topic-word/1` (design §12.5; docs/TAG-DESIGN.md §1)
/// @notice A word's page, which is also the root-level topic `/<word>`: the body is the word's bytes and nothing
///         else, no refs. The word rules (`TopicProfile.wordRefusal`, codes 1-4, 6, 7, 9, 14 and 15: of ASCII only
///         `a`-`z`, `0`-`9`, `-`, `_` and `.`, never `.` last, never `-` first, no Unicode whitespace at all,
///         nothing of `TopicTables.REFUSED_WORD`, a joiner or a flag's tag character only where it shows, and the
///         word in Unicode Normalization Form C) run here, once per word, when its page is published (a later
///         PUBLISH of the same page re-runs them on the same bytes). A `topic/1` record never re-reads a word: it
///         names the page by reference, so every word of every path was judged here.
/// @dev The context table. The pictograph and joining tables a joiner is judged by (4,632 bytes) do not fit in this
///      contract beside the word table and the NFC tables, so they are the code of a second contract that the
///      constructor creates (`TopicProfile.createContextTable`): `0x00 ‖ PICTOGRAPH ‖ JOINING`. The CREATE is in the
///      constructor only; the runtime holds no CREATE, CREATE2, DELEGATECALL, CALLCODE or SELFDESTRUCT (the kernel's
///      code scan) and no immutable and reads no storage (the profile immutables gate), so its bytes, and with them
///      the Type's id, are the same at every address and on every chain. At run time the rule derives the table's
///      address from its own (`TopicProfile.contextTableOf(address(this))`: the CREATE address at nonce 1) and reads
///      the table with EXTCODECOPY, and only for a word that holds a joiner in a context that needs a table. A copy
///      of this runtime put at an address without running the constructor has no table: it judges every word that
///      needs none as usual and reverts `E_TOPIC_NO_TABLE` for a word that needs one. The constructor also stops
///      (a panic) when the word table of the build admits a joiner or a flag's tag character: the scan relies on
///      the table refusing them (`TopicProfile.refusesContextScalars`).
///      Refusal codes (`E_TOPIC_REFUSED`): 8 refs present (checked first), else `TopicProfile.wordRefusal`'s code
///      (1-4, 6, 7, 9, 14 or 15; 5 is unused).
contract TopicWordRule is IAcceptor {
    constructor() {
        TopicProfile.createContextTable();
    }

    function accept(
        AcceptContext calldata ctx,
        bytes calldata body,
        bytes32[] calldata refs,
        RefHeader[] calldata refHeaders
    ) external view returns (bytes4) {
        FilesProfile.requireLedger(ctx);
        if (refs.length != 0 || refHeaders.length != 0) revert E_TOPIC_REFUSED(8);
        uint256 code = TopicProfile.wordRefusal(body, address(this));
        if (code != 0) revert E_TOPIC_REFUSED(uint8(code));
        return IAcceptor.accept.selector;
    }
}
