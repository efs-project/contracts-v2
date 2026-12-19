// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

// The compile guard of issue 45: one contract for each entry point of `EfsFolders` (every `internal` function of
// src/lib/EfsFolders.sol), each with one function that makes the one call and nothing else. A consumer's contract
// compiles a library function in only when it calls it, so the library alone proves nothing: it takes a call site.
//
// Two code generators compile this file, and neither result implies the other (measured on issue 45: two ways of
// splitting `releaseMine` built without via-IR and ran out of stack with it):
//   - with via-IR, as part of every ordinary build (it is under test/);
//   - without via-IR, at the pragma floor and at the release compiler, under `FOUNDRY_PROFILE=callers`
//     (.github/workflows/check.yml).
// `tools/checks.mjs` holds this list to the library: an entry point with no contract here fails the check.
//
// What it does not prove: a caller that holds many values of its own can still run out of stack at its own call
// site without via-IR, and no library can prevent that.

import {Action} from "../../src/interfaces/Actions.sol";
import {Cursor} from "../../src/interfaces/Readers.sol";
import {EfsFolders} from "../../src/lib/EfsFolders.sol";

contract Calls_parentOf {
    function call(EfsFolders.Places memory f, bytes32 place) external view returns (bytes32) {
        return EfsFolders.parentOf(f, place);
    }
}

contract Calls_isUnder {
    function call(EfsFolders.Places memory f, bytes32 place, bytes32 ancestor, uint256 maxLevels)
        external
        view
        returns (bool)
    {
        return EfsFolders.isUnder(f, place, ancestor, maxLevels);
    }
}

contract Calls_chainOf {
    function call(EfsFolders.Places memory f, bytes32 place, uint256 maxLevels)
        external
        view
        returns (bytes32[] memory)
    {
        return EfsFolders.chainOf(f, place, maxLevels);
    }
}

contract Calls_markHead {
    function call(EfsFolders.Places memory f, bytes32 author, bytes32 parent, bytes32 child)
        external
        view
        returns (uint8, uint64, uint16, bytes32, uint8)
    {
        return EfsFolders.markHead(f, author, parent, child);
    }
}

contract Calls_liveAt {
    function call(EfsFolders.Places memory f, bytes32 author, bytes32 place)
        external
        view
        returns (bool, uint256)
    {
        return EfsFolders.liveAt(f, author, place);
    }
}

contract Calls_hasData {
    function call(EfsFolders.Places memory f, bytes32 author, bytes32 place, Action[] memory others)
        external
        view
        returns (bool)
    {
        return EfsFolders.hasData(f, author, place, others);
    }
}

contract Calls_walk {
    function call(EfsFolders.Places memory f, bytes32 author, bytes32 place, uint256 maxLevels)
        external
        view
        returns (Action[] memory, EfsFolders.Hidden[] memory)
    {
        return EfsFolders.walk(f, author, place, maxLevels);
    }
}

contract Calls_newFolder {
    function call(
        EfsFolders.Places memory f,
        bytes32 author,
        bytes32 base,
        bytes[] memory words,
        uint256 maxLevels
    ) external view returns (Action[] memory, bytes[] memory, bytes32, EfsFolders.Hidden[] memory) {
        return EfsFolders.newFolder(f, author, base, words, maxLevels);
    }
}

contract Calls_unpin {
    function call(
        EfsFolders.Places memory f,
        bytes32 author,
        bytes32 place,
        Action[] memory others,
        uint256 maxLevels
    ) external view returns (Action[] memory, bool, bytes32) {
        return EfsFolders.unpin(f, author, place, others, maxLevels);
    }
}

contract Calls_cascade {
    function call(
        EfsFolders.Places memory f,
        bytes32 author,
        bytes32 place,
        Action[] memory others,
        uint256 maxLevels
    ) external view returns (Action[] memory, bytes32) {
        return EfsFolders.cascade(f, author, place, others, maxLevels);
    }
}

contract Calls_hide {
    function call(EfsFolders.Places memory f, bytes32 author, bytes32 place)
        external
        view
        returns (Action memory)
    {
        return EfsFolders.hide(f, author, place);
    }
}

contract Calls_unhide {
    function call(EfsFolders.Places memory f, bytes32 author, bytes32 place)
        external
        view
        returns (Action memory)
    {
        return EfsFolders.unhide(f, author, place);
    }
}

contract Calls_releaseMine {
    function call(
        EfsFolders.Places memory f,
        bytes32 author,
        bytes32 place,
        bytes32 purpose,
        Cursor memory cursor,
        uint32 budget,
        uint256 maxPages
    ) external view returns (Action[] memory, Cursor memory, bool) {
        return EfsFolders.releaseMine(f, author, place, purpose, cursor, budget, maxPages);
    }
}

contract Calls_removeOwnMark {
    function call(
        EfsFolders.Places memory f,
        bytes32 author,
        bytes32 place,
        Action[] memory others,
        uint256 maxLevels
    ) external view returns (Action[] memory, bytes32) {
        return EfsFolders.removeOwnMark(f, author, place, others, maxLevels);
    }
}
