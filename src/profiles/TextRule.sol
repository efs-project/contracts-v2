// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {IAcceptor, AcceptContext, RefHeader} from "../interfaces/IAcceptor.sol";
import {FilesProfile} from "./FilesProfile.sol";
import {TopicProfile, E_TOPIC_REFUSED} from "./TopicProfile.sol";

/// @title TextRule — the mandatory rule of `text/1` (design §12.5; docs/TAG-DESIGN.md §8)
/// @notice A short display string, the value a `PROPERTY` statement names for a label (`label:en` → a `text/1`
///         record). The body is the text's bytes, no refs: 1 to 255 bytes of well-formed UTF-8 whose code points are
///         all RFC 9839 "Unicode Assignables", less the four line breaks LF, CR, U+2028 and U+2029
///         (`TopicProfile.textRefusal`). So the rule refuses a control character other than tab, a line break (the
///         owner's ruling: a short text is one line; line breaks come with a later multi-line text Type) and a
///         noncharacter. Every other code point is stored as written, and a text keeps its capitals, punctuation,
///         spaces, tabs, emoji sequences, direction marks and any script a later Unicode adds. The chain does not
///         make a text safe to show: whoever shows one escapes it, isolates its direction and balances its direction
///         controls (`TopicProfile.textRefusal`).
/// @dev Pure over calldata. Refusal codes (`E_TOPIC_REFUSED`): 24 refs present (checked first), else
///      `TopicProfile.textRefusal`'s code 20-23.
contract TextRule is IAcceptor {
    function accept(
        AcceptContext calldata ctx,
        bytes calldata body,
        bytes32[] calldata refs,
        RefHeader[] calldata refHeaders
    ) external view returns (bytes4) {
        FilesProfile.requireLedger(ctx);
        if (refs.length != 0 || refHeaders.length != 0) revert E_TOPIC_REFUSED(24);
        uint256 code = TopicProfile.textRefusal(body);
        if (code != 0) revert E_TOPIC_REFUSED(uint8(code));
        return IAcceptor.accept.selector;
    }
}
