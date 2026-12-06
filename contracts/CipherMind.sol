// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint8, externalEuint8} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title CipherMind — code-breaking against a secret nobody knows
/// @notice A Mastermind-style deduction game. The secret code is drawn with onchain FHE randomness
///         and stays encrypted for the whole game: not the player, not the puzzle creator, not the
///         deployer and not a block explorer can read it. Guesses and clues are encrypted too, so in
///         a shared Challenge nobody can copy another player's deductions. When a game ends the code
///         is publicly decrypted with a KMS proof that the contract verifies, so anyone can check that
///         the clues were honest.
/// @dev Rules: 4 pegs, 8 colours (0-7), repeats allowed, 10 guesses. Clues per guess:
///      `exact` = right colour in the right slot, `misplaced` = right colour in the wrong slot.
///      This project is not audited, endorsed or operated by Zama. Use at your own risk.
contract CipherMind is ZamaEthereumConfig {
    uint8 public constant PEGS = 4;
    uint8 public constant COLORS = 8; // power of two, so FHE.randEuint8(COLORS) is unbiased
    uint8 public constant MAX_GUESSES = 10;
    uint32 public constant MIN_CHALLENGE_DURATION = 5 minutes;
    uint32 public constant MAX_CHALLENGE_DURATION = 7 days;

    enum Mode {
        Solo, // one player, revealable by that player at any time
        Challenge // shared code, anyone can play until the deadline, revealable after it
    }

    struct Puzzle {
        address creator;
        Mode mode;
        uint64 createdAt;
        uint64 deadline; // 0 for Solo
        bool revealRequested;
        bool revealed;
        uint32 players;
        uint32 solvers;
        uint8[4] clearCode; // only meaningful once `revealed`
    }

    struct Session {
        uint8 guessCount;
        uint8 solvedAt; // 1-based guess number of the verified solve, 0 = not solved
        bool gaveUp;
    }

    struct GuessRecord {
        euint8[4] pegs;
        euint8 exact;
        euint8 misplaced;
        ebool solved;
    }

    struct PlayerStats {
        uint32 played;
        uint32 won;
        uint32 totalWinningGuesses;
        uint8 best; // fewest guesses in a win, 0 = no win yet
    }

    uint256 public puzzleCount;
    uint256[] private _challengeIds;

    mapping(uint256 id => Puzzle puzzle) private _puzzles;
    mapping(uint256 id => euint8[4] code) private _code;
    mapping(uint256 id => euint8[8] counts) private _colorCounts;
    mapping(uint256 id => mapping(address player => Session session)) private _sessions;
    mapping(uint256 id => mapping(address player => GuessRecord[] records)) private _guesses;
    mapping(uint256 id => address[] solvers) private _solvers;
    mapping(address player => uint256[] ids) private _playerPuzzles;
    mapping(address player => PlayerStats stats) private _stats;

    event PuzzleCreated(uint256 indexed id, address indexed creator, Mode mode, uint64 deadline);
    event PlayerJoined(uint256 indexed id, address indexed player);
    event GuessSubmitted(uint256 indexed id, address indexed player, uint8 index, bytes32 solvedHandle);
    event Solved(uint256 indexed id, address indexed player, uint8 guesses);
    event GaveUp(uint256 indexed id, address indexed player);
    event RevealRequested(uint256 indexed id, bytes32[4] codeHandles);
    event CodeRevealed(uint256 indexed id, uint8[4] code);

    error UnknownPuzzle();
    error NotYourPuzzle();
    error BadDuration();
    error ChallengeClosed();
    error ChallengeStillOpen();
    error NoGuessesLeft();
    error PuzzleRevealed();
    error AlreadySolved();
    error BadGuessIndex();
    error NotASolve();
    error RevealNotRequested();
    error AlreadyRevealed();

    modifier exists(uint256 id) {
        if (id == 0 || id > puzzleCount) revert UnknownPuzzle();
        _;
    }

    // ------------------------------------------------------------------ create

    /// @notice Start a private game against a fresh random code.
    /// @return id the new puzzle id
    function startSolo() external returns (uint256 id) {
        id = _create(Mode.Solo, 0);
        _playerPuzzles[msg.sender].push(id);
    }

    /// @notice Open a shared challenge: same secret code for everyone, open for `duration` seconds.
    /// @param duration how long the challenge accepts guesses (5 minutes to 7 days)
    /// @return id the new puzzle id
    function createChallenge(uint32 duration) external returns (uint256 id) {
        if (duration < MIN_CHALLENGE_DURATION || duration > MAX_CHALLENGE_DURATION) revert BadDuration();
        id = _create(Mode.Challenge, uint64(block.timestamp) + duration);
        _challengeIds.push(id);
    }

    function _create(Mode mode, uint64 deadline) private returns (uint256 id) {
        id = ++puzzleCount;
        Puzzle storage p = _puzzles[id];
        p.creator = msg.sender;
        p.mode = mode;
        p.createdAt = uint64(block.timestamp);
        p.deadline = deadline;

        euint8[4] storage code = _code[id];
        for (uint8 i = 0; i < PEGS; ++i) {
            code[i] = FHE.randEuint8(COLORS); // encrypted, uniform in [0, 7]
            FHE.allowThis(code[i]);
        }
        // Pre-compute how many times each colour appears in the code (still encrypted).
        euint8[8] storage counts = _colorCounts[id];
        for (uint8 c = 0; c < COLORS; ++c) {
            counts[c] = _countColor(code, c);
            FHE.allowThis(counts[c]);
        }
        emit PuzzleCreated(id, msg.sender, mode, deadline);
    }

    // ------------------------------------------------------------------- play

    /// @notice Submit an encrypted guess (four colours 0-7, encrypted together with one input proof).
    /// @param id puzzle id
    /// @param encryptedPegs the four encrypted colours
    /// @param inputProof the input proof produced by the Zama SDK for these ciphertexts
    /// @dev The clues are computed homomorphically and only the guesser may decrypt them. The
    ///      `solved` flag is made publicly decryptable so a win can be proven onchain with `recordSolve`;
    ///      it reveals nothing about the code beyond "this guess was / was not the code".
    function submitGuess(
        uint256 id,
        externalEuint8[4] calldata encryptedPegs,
        bytes calldata inputProof
    ) external exists(id) {
        Session storage s = _checkCanGuess(id);
        uint8 index = s.guessCount;
        GuessRecord storage g = _guesses[id][msg.sender].push();
        for (uint8 i = 0; i < PEGS; ++i) {
            // Mask to 3 bits so every peg is a valid colour, whatever the client sent.
            g.pegs[i] = FHE.and(FHE.fromExternal(encryptedPegs[i], inputProof), uint8(COLORS - 1));
        }
        _scoreGuess(id, g);
        _grantGuess(g, msg.sender);
        s.guessCount = index + 1;
        emit GuessSubmitted(id, msg.sender, index, FHE.toBytes32(g.solved));
    }

    /// @notice Prove onchain that `player` cracked the code on guess `index` (0-based).
    /// @param id puzzle id
    /// @param player the player who made the guess
    /// @param index 0-based guess index
    /// @param solvedClear the publicly decrypted `solved` flag of that guess
    /// @param decryptionProof the KMS proof returned by the relayer's public decryption
    /// @dev Anyone may call this (the frontend calls it for the player). Earlier unsolved guesses are
    ///      fine; the score is index + 1, so players are always better off proving their first solve.
    function recordSolve(
        uint256 id,
        address player,
        uint8 index,
        bool solvedClear,
        bytes calldata decryptionProof
    ) external exists(id) {
        Session storage s = _sessions[id][player];
        if (s.solvedAt != 0) revert AlreadySolved();
        if (index >= s.guessCount) revert BadGuessIndex();

        bytes32[] memory handles = new bytes32[](1);
        handles[0] = FHE.toBytes32(_guesses[id][player][index].solved);
        FHE.checkSignatures(handles, abi.encode(solvedClear), decryptionProof);
        if (!solvedClear) revert NotASolve();

        uint8 score = index + 1;
        s.solvedAt = score;
        s.gaveUp = false;
        Puzzle storage p = _puzzles[id];
        ++p.solvers;
        _solvers[id].push(player);

        PlayerStats storage st = _stats[player];
        ++st.won;
        st.totalWinningGuesses += score;
        if (st.best == 0 || score < st.best) st.best = score;
        emit Solved(id, player, score);
    }

    // ----------------------------------------------------------------- reveal

    /// @notice Make the secret code publicly decryptable.
    /// @param id puzzle id
    /// @dev Solo: only the player, at any time (revealing before a solve counts as giving up).
    ///      Challenge: anyone, once the deadline has passed.
    function requestReveal(uint256 id) external exists(id) {
        Puzzle storage p = _puzzles[id];
        if (p.revealRequested) revert AlreadyRevealed();
        if (p.mode == Mode.Solo) {
            if (msg.sender != p.creator) revert NotYourPuzzle();
            Session storage s = _sessions[id][msg.sender];
            if (s.solvedAt == 0) {
                s.gaveUp = true;
                emit GaveUp(id, msg.sender);
            }
        } else if (block.timestamp < p.deadline) {
            revert ChallengeStillOpen();
        }
        p.revealRequested = true;
        bytes32[4] memory hs;
        euint8[4] storage code = _code[id];
        for (uint8 i = 0; i < PEGS; ++i) {
            FHE.makePubliclyDecryptable(code[i]);
            hs[i] = FHE.toBytes32(code[i]);
        }
        emit RevealRequested(id, hs);
    }

    /// @notice Publish the decrypted code onchain, verified against the KMS decryption proof.
    /// @param id puzzle id
    /// @param clearCode the four decrypted colours, in handle order
    /// @param decryptionProof the KMS proof returned by the relayer's public decryption
    function publishCode(uint256 id, uint8[4] calldata clearCode, bytes calldata decryptionProof) external exists(id) {
        Puzzle storage p = _puzzles[id];
        if (!p.revealRequested) revert RevealNotRequested();
        if (p.revealed) revert AlreadyRevealed();
        euint8[4] storage code = _code[id];
        bytes32[] memory handles = new bytes32[](PEGS);
        for (uint8 i = 0; i < PEGS; ++i) handles[i] = FHE.toBytes32(code[i]);
        FHE.checkSignatures(
            handles,
            abi.encode(clearCode[0], clearCode[1], clearCode[2], clearCode[3]),
            decryptionProof
        );
        p.revealed = true;
        p.clearCode = clearCode;
        emit CodeRevealed(id, clearCode);
    }

    // ------------------------------------------------------------------ views

    /// @notice Public metadata of a puzzle (the clear code is only set once revealed).
    /// @param id puzzle id
    /// @return the puzzle struct
    function getPuzzle(uint256 id) external view exists(id) returns (Puzzle memory) {
        return _puzzles[id];
    }

    /// @notice The four encrypted code handles. Nobody can decrypt them until the reveal.
    /// @param id puzzle id
    /// @return the encrypted pegs of the secret code
    function getCodeHandles(uint256 id) external view exists(id) returns (euint8[4] memory) {
        return _code[id];
    }

    /// @notice Progress of `player` in puzzle `id`.
    /// @param id puzzle id
    /// @param player player address
    /// @return the session struct
    function getSession(uint256 id, address player) external view returns (Session memory) {
        return _sessions[id][player];
    }

    /// @notice Encrypted handles of one guess. Only `player` can decrypt pegs and clues.
    /// @param id puzzle id
    /// @param player player address
    /// @param index 0-based guess index
    /// @return pegs encrypted guess pegs
    /// @return exact encrypted count of right colour / right slot
    /// @return misplaced encrypted count of right colour / wrong slot
    /// @return solved encrypted (publicly decryptable) "this guess is the code" flag
    function getGuess(
        uint256 id,
        address player,
        uint8 index
    ) external view returns (euint8[4] memory pegs, euint8 exact, euint8 misplaced, ebool solved) {
        GuessRecord storage g = _guesses[id][player][index];
        return (g.pegs, g.exact, g.misplaced, g.solved);
    }

    /// @notice All guesses of `player` in puzzle `id` (encrypted handles), for restoring a board.
    /// @param id puzzle id
    /// @param player player address
    /// @return the guess records in order
    function getGuesses(uint256 id, address player) external view returns (GuessRecord[] memory) {
        return _guesses[id][player];
    }

    /// @notice Verified solvers of a puzzle in the order they proved their win.
    /// @param id puzzle id
    /// @return players solver addresses
    /// @return scores guesses each solver needed
    function getSolvers(uint256 id) external view returns (address[] memory players, uint8[] memory scores) {
        players = _solvers[id];
        scores = new uint8[](players.length);
        for (uint256 i = 0; i < players.length; ++i) scores[i] = _sessions[id][players[i]].solvedAt;
    }

    /// @notice Puzzles a player created (solo) or joined (challenge).
    /// @param player player address
    /// @return puzzle ids
    function getPlayerPuzzles(address player) external view returns (uint256[] memory) {
        return _playerPuzzles[player];
    }

    /// @notice Lifetime stats of a player.
    /// @param player player address
    /// @return the stats struct
    function getStats(address player) external view returns (PlayerStats memory) {
        return _stats[player];
    }

    /// @notice Ids of every challenge ever opened.
    /// @return challenge ids
    function getChallengeIds() external view returns (uint256[] memory) {
        return _challengeIds;
    }

    // --------------------------------------------------------------- internal

    /// @dev Checks every rule for a new guess and registers the player on their first one.
    function _checkCanGuess(uint256 id) private returns (Session storage s) {
        Puzzle storage p = _checkOpen(id);
        s = _sessions[id][msg.sender];
        if (s.solvedAt != 0) revert AlreadySolved();
        if (s.guessCount > MAX_GUESSES - 1) revert NoGuessesLeft();
        if (s.guessCount == 0) {
            ++p.players;
            ++_stats[msg.sender].played;
            if (p.mode == Mode.Challenge) _playerPuzzles[msg.sender].push(id); // solo ids are added on creation
            emit PlayerJoined(id, msg.sender);
        }
    }

    /// @dev Solo: only the creator may guess. Challenge: anyone, before the deadline. Never after a reveal.
    function _checkOpen(uint256 id) private view returns (Puzzle storage p) {
        p = _puzzles[id];
        if (p.revealRequested) revert PuzzleRevealed();
        if (p.mode == Mode.Solo) {
            if (msg.sender != p.creator) revert NotYourPuzzle();
        } else if (block.timestamp > p.deadline - 1) {
            revert ChallengeClosed();
        }
    }

    /// @dev Homomorphic Mastermind scoring. Nothing here is ever visible in plaintext.
    ///      exact    = sum_i eq(guess_i, code_i)
    ///      total    = sum_c min(count_c(guess), count_c(code))
    ///      misplaced = total - exact,  solved = (exact == 4)
    function _scoreGuess(uint256 id, GuessRecord storage g) private {
        euint8[4] storage code = _code[id];
        euint8 exact = FHE.asEuint8(FHE.eq(g.pegs[0], code[0]));
        for (uint8 i = 1; i < PEGS; ++i) exact = FHE.add(exact, FHE.asEuint8(FHE.eq(g.pegs[i], code[i])));

        euint8[8] storage codeCounts = _colorCounts[id];
        euint8 total = FHE.min(_countColor(g.pegs, 0), codeCounts[0]);
        for (uint8 c = 1; c < COLORS; ++c) total = FHE.add(total, FHE.min(_countColor(g.pegs, c), codeCounts[c]));

        g.exact = exact;
        g.misplaced = FHE.sub(total, exact);
        g.solved = FHE.eq(exact, PEGS);
    }

    /// @dev ACL: the contract keeps access to everything; only the guesser may decrypt their pegs and
    ///      clues; the solved flag becomes publicly decryptable so a win can be proven.
    function _grantGuess(GuessRecord storage g, address player) private {
        for (uint8 i = 0; i < PEGS; ++i) {
            FHE.allowThis(g.pegs[i]);
            FHE.allow(g.pegs[i], player);
        }
        FHE.allowThis(g.exact);
        FHE.allow(g.exact, player);
        FHE.allowThis(g.misplaced);
        FHE.allow(g.misplaced, player);
        FHE.allowThis(g.solved);
        FHE.makePubliclyDecryptable(g.solved);
    }

    /// @dev Encrypted number of pegs equal to the clear colour `c`.
    function _countColor(euint8[4] storage pegs, uint8 c) private returns (euint8 n) {
        n = FHE.asEuint8(FHE.eq(pegs[0], c));
        for (uint8 i = 1; i < PEGS; ++i) n = FHE.add(n, FHE.asEuint8(FHE.eq(pegs[i], c)));
    }
}
