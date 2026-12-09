// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {IEligibility} from "./IEligibility.sol";

/// @title GatedPoll: one account, one vote, counted on chain, for the accounts a gate calls eligible
/// @notice No owner, no upgrade, no registration. A poll is five values, and its id is their hash. Every vote
///         carries the five values, the contract computes the id itself and asks the poll's own gate. So a tally
///         can only ever have been written under exactly the gate, scope and number of choices in its id: nobody
///         can prepare, redirect or take over the tally of someone else's poll.
/// @dev A reader finds a tally by recomputing the id from values it trusts, never by taking an id from anyone:
///      `author` from the record that announces the poll, `subject` from that record's bytes, and the rest from
///      its contents.
contract GatedPoll {
    /// @notice What a poll is. Change any field and it is another poll with another tally.
    /// @param author Who announced the poll, as the announcing system names them (for EFS: the principal id of the
    ///        poll file's author). The contract does not check it; a reader does, against the record.
    /// @param gate The contract that decides who may vote (`IEligibility`).
    /// @param scope The gate's own word (for a Biomapper gate: the generation pointer).
    /// @param choices How many choices there are, 1 to 256. A vote is an index below it.
    /// @param subject A commitment to what is being voted on (for EFS: a digest of the poll file's bytes).
    struct Poll {
        bytes32 author;
        address gate;
        bytes32 scope;
        uint16 choices;
        bytes32 subject;
    }

    /// @notice Domain of a poll id.
    bytes32 public constant POLL_DOMAIN = keccak256("efs.integrations.GatedPoll.poll/1");
    /// @notice The most choices a poll can have, so that `tally` stays one bounded read.
    uint16 public constant MAX_CHOICES = 256;

    /// @dev pollId => voter => choice + 1 (0: no vote).
    mapping(bytes32 => mapping(address => uint256)) private _votes;
    /// @dev pollId => choice / 4 => four 64-bit counts, the lowest bits for the lowest choice.
    mapping(bytes32 => mapping(uint256 => uint256)) private _counts;

    /// @notice `voter` voted in a poll, or changed their vote. The poll's five values are repeated so that anyone
    ///         can recompute `pollId` from the log alone.
    event Voted(
        bytes32 indexed pollId,
        address indexed voter,
        uint16 choice,
        bool changed,
        uint16 previous,
        bytes32 author,
        address gate,
        bytes32 scope,
        uint16 choices,
        bytes32 subject
    );
    /// @notice `voter` took their vote back.
    event Retracted(bytes32 indexed pollId, address indexed voter, uint16 previous);

    /// @notice The poll names no choice or more than `MAX_CHOICES`.
    error BadChoices(uint16 choices);
    /// @notice The vote is not an index below the poll's number of choices.
    error ChoiceOutOfRange(uint16 choice, uint16 choices);
    /// @notice The poll's gate does not call the sender eligible in the poll's scope.
    error NotEligible(address account, address gate, bytes32 scope);
    /// @notice The sender already votes for this choice.
    error SameChoice(uint16 choice);
    /// @notice The sender has no vote in this poll.
    error NoVote();

    /// @notice The id of a poll: a pure function of its five values, the same on every chain.
    function pollId(Poll calldata poll) public pure returns (bytes32) {
        return keccak256(abi.encode(POLL_DOMAIN, poll.author, poll.gate, poll.scope, poll.choices, poll.subject));
    }

    /// @notice Vote for `choice`, or move an existing vote to it. The sender must be eligible now, by the poll's gate.
    /// @return id The poll's id.
    function vote(Poll calldata poll, uint16 choice) external returns (bytes32 id) {
        id = _id(poll);
        if (choice >= poll.choices) revert ChoiceOutOfRange(choice, poll.choices);
        // a view call: the compiler emits STATICCALL, so a gate cannot write, re-enter and change a count
        if (!IEligibility(poll.gate).eligible(msg.sender, poll.scope)) {
            revert NotEligible(msg.sender, poll.gate, poll.scope);
        }

        uint256 prior = _votes[id][msg.sender];
        if (prior == uint256(choice) + 1) revert SameChoice(choice);
        bool changed = prior != 0;
        uint16 previous = changed ? uint16(prior - 1) : 0;
        if (changed) _step(id, previous, false);
        _step(id, choice, true);
        _votes[id][msg.sender] = uint256(choice) + 1;

        emit Voted(
            id, msg.sender, choice, changed, previous, poll.author, poll.gate, poll.scope, poll.choices, poll.subject
        );
    }

    /// @notice Take the sender's vote back. Needs no eligibility: a vote that was counted can always be withdrawn.
    /// @return id The poll's id.
    function retract(Poll calldata poll) external returns (bytes32 id) {
        id = _id(poll);
        uint256 prior = _votes[id][msg.sender];
        if (prior == 0) revert NoVote();
        uint16 previous = uint16(prior - 1);
        _step(id, previous, false);
        delete _votes[id][msg.sender];
        emit Retracted(id, msg.sender, previous);
    }

    /// @notice The counts of a poll, one for each choice, and their sum.
    function tally(Poll calldata poll) external view returns (bytes32 id, uint64[] memory counts, uint256 total) {
        id = _id(poll);
        counts = new uint64[](poll.choices);
        uint256 word;
        for (uint256 choice = 0; choice < counts.length; ++choice) {
            if (choice & 3 == 0) word = _counts[id][choice >> 2];
            counts[choice] = uint64(word >> ((choice & 3) * 64));
            total += counts[choice];
        }
    }

    /// @notice Whether `voter` has a vote in the poll `id`, and for which choice.
    function choiceOf(bytes32 id, address voter) external view returns (bool voted, uint16 choice) {
        uint256 prior = _votes[id][voter];
        voted = prior != 0;
        choice = voted ? uint16(prior - 1) : 0;
    }

    function _id(Poll calldata poll) private pure returns (bytes32) {
        if (poll.choices == 0 || poll.choices > MAX_CHOICES) revert BadChoices(poll.choices);
        return pollId(poll);
    }

    /// @dev Add one to a choice's count, or take one away. Four counts share a storage word.
    function _step(bytes32 id, uint16 choice, bool up) private {
        uint256 shift = (uint256(choice) & 3) * 64;
        uint256 word = _counts[id][choice >> 2];
        uint64 count = uint64(word >> shift);
        count = up ? count + 1 : count - 1;
        _counts[id][choice >> 2] = (word & ~(uint256(type(uint64).max) << shift)) | (uint256(count) << shift);
    }
}
