# CipherMind — crack a code that nobody knows

> **This project is not audited, endorsed or operated by Zama. Use at your own risk.**
> Sepolia testnet only. No tokens, no betting, no real money.

CipherMind is Mastermind (the classic code-breaking deduction game) running fully onchain on Ethereum Sepolia with the
[Zama Protocol](https://docs.zama.org/protocol). The secret code is drawn with **onchain FHE randomness** and stays
**encrypted for the entire game**: not the player, not the puzzle creator, not the deployer, not a block explorer can read it.
Guesses and clues are encrypted too. When the game ends the code is publicly decrypted together with a KMS proof that the
contract verifies, and the app re-checks every clue you received — so the game is both secret **and** provably fair.

- **Live demo:** https://ciphermind-cv4.pages.dev
- **Source:** https://github.com/DavidHuang0430/ciphermind
- **Contract (Sepolia):** [`0x3D97e675831CFCfB2cc40499a2476058e67BaB25`](https://sepolia.etherscan.io/address/0x3D97e675831CFCfB2cc40499a2476058e67BaB25)
  - Verified source (Blockscout): https://eth-sepolia.blockscout.com/address/0x3D97e675831CFCfB2cc40499a2476058e67BaB25#code
  - Verified source (Sourcify): https://repo.sourcify.dev/11155111/0x3D97e675831CFCfB2cc40499a2476058e67BaB25
  - Deploy tx: [`0xc81b2fa1dbff29b65689db1670e8030d7ebce820fb227de7e5eafcb535bfdbf3`](https://sepolia.etherscan.io/tx/0xc81b2fa1dbff29b65689db1670e8030d7ebce820fb227de7e5eafcb535bfdbf3)
- **Video pitch:** _link added at submission_

## Why this game needs FHE

| On a transparent chain | With CipherMind |
| --- | --- |
| A code stored in contract storage can be read with `eth_getStorageAt` — the game is over before it starts. | The code is four `euint8` ciphertexts. Only the threshold KMS can decrypt them, and only after the contract marks them public. |
| Commit–reveal needs a "house" that knows the code: it can leak it to a friend or refuse to reveal. | Nobody ever knows the code. It comes from `FHE.randEuint8(8)` inside the transaction. |
| In a shared puzzle everyone sees everyone's guesses and clues, so latecomers copy the leaders' deductions. | Each player's guesses and clues are encrypted and ACL-restricted to that player. |
| A public scoring function leaks the code to anyone who simulates it. | Scoring runs homomorphically on ciphertexts; only the guesser can decrypt their clue. |

If the state were public, the game would simply not exist: the answer would be one RPC call away.

## How to play

1. Open the [demo](https://ciphermind-cv4.pages.dev), connect MetaMask on **Sepolia** (you need a little Sepolia ETH for gas).
2. **Play solo** (a private puzzle) or **open a challenge** (one shared code, anyone can play for 1 h or 24 h, leaderboard).
3. Pick 4 colours (keys `1`–`8`, repeats allowed) and press **Encrypt & submit**. You get:
   - `●` — right colour in the right slot, `○` — right colour in the wrong slot.
4. You have 10 guesses. The **deduction meter** shows how many of the 4,096 possible codes still fit your clues.
5. When you crack it, the app proves the win onchain. Then **Reveal & verify**: the code is decrypted, published, and every
   clue you received is re-computed from it (`✓ honest`).

## Architecture

```
Browser (Zama SDK web relayer, WASM)            Sepolia: CipherMind.sol (ZamaEthereumConfig)
────────────────────────────────────            ─────────────────────────────────────────────
                                                startSolo / createChallenge
                                                  code[i]   = FHE.randEuint8(8)        (encrypted, i = 0..3)
                                                  counts[c] = Σ_i asEuint8(eq(code[i], c))
encrypt 4 × euint8  + input proof  ───────────▶ submitGuess(id, pegs[4], proof)
                                                  peg      = fromExternal(...) & 7
                                                  exact    = Σ_i eq(peg[i], code[i])
                                                  total    = Σ_c min(count_c(guess), counts[c])
                                                  misplaced= total − exact
                                                  solved   = eq(exact, 4)  → makePubliclyDecryptable
                                                  ACL: pegs/exact/misplaced → only the guesser
userDecrypt(exact, misplaced) (EIP-712 permit) ◀─ relayer / KMS re-encrypts for the player only
publicDecrypt(solved) → cleartext + KMS proof ─▶ recordSolve(...)  → FHE.checkSignatures, score, stats
                                                requestReveal(id) → makePubliclyDecryptable(code[0..3])
publicDecrypt(code)   → cleartext + KMS proof ─▶ publishCode(...)  → FHE.checkSignatures, clearCode stored
re-score every past guess locally   ✓ honest
```

**What is encrypted:** the secret code, its per-colour counts, every guess, every clue, every "solved" flag (until proven).
**What is public:** who plays which puzzle, how many guesses they used, verified wins (score = guesses), and — after the
game — the code itself.

### Fairness

- **Randomness** is generated onchain by the FHEVM coprocessor (`FHE.randEuint8(8)`, a power-of-two bound, so it is uniform
  over 8 colours). It is drawn inside the `startSolo`/`createChallenge` transaction; no one can choose or preview it.
- **Wins** cannot be faked: `recordSolve` only accepts the KMS-signed decryption of the contract's own `solved` handle.
- **Reveal** is verified: `publishCode` checks the KMS proof for the four code handles, so the published code is the one
  the clues were computed against. The frontend then recomputes every clue (`score()` in `frontend/src/mastermind.js`).
- **Inputs** are masked to 3 bits (`FHE.and(peg, 7)`), so a hand-crafted ciphertext cannot break scoring.

### Costs

A guess costs ~6.2 M HCU (limit 20 M per transaction) with a sequential depth of ~1.2 M (limit 5 M), measured with
`fhevm.computeTransactionHCU` in the test suite, and about 2.1 M gas.

### Known limitations

- Challenges are skill games for fun, not wagers. A player could create several wallets to get more guesses, or a
  solver could tell friends the code off-chain (like sharing a Wordle answer); scores are bragging rights only.
- Timing (block timestamps) and the number of guesses per player are public by design.
- Not audited.

## Repository layout

```
contracts/CipherMind.sol     the game contract (FHEVM Solidity, @fhevm/solidity 0.11)
test/CipherMind.ts           12 Hardhat tests on the FHEVM mock (clues vs. reference, ACL, proofs, reveal, challenges, HCU)
deploy/deploy.ts             hardhat-deploy script
scripts/e2e-sepolia.mjs      full round on Sepolia from Node (Zama SDK node relayer), writes evidence/*.json
scripts/frontend-e2e.mjs     drives the real web app in headless Chrome for a full round, saves screenshots
scripts/export-abi.mjs       copies ABI + address into the frontend
frontend/                    Vite + vanilla JS app, ethers v6 + @zama-fhe/sdk (web relayer), deployed on Cloudflare Pages
evidence/                    Sepolia transaction logs and screenshots of end-to-end runs
```

## Development

Requirements: Node 20+ (even version), npm.

```bash
npm install
npm run compile
npm test                      # FHEVM mock, ~5 s
npm run lint                  # solhint + eslint + prettier

cd frontend && npm install
npm run dev                   # http://localhost:5173 (sets COOP/COEP for multi-threaded WASM)
```

### Deployment

The Sepolia deployment used in the live demo:

- Address: `0x3D97e675831CFCfB2cc40499a2476058e67BaB25`
- Deployer: `0xa08D8F494A339033d1f15F63c31b489bEf81F46e`
- Two full solo rounds were played and verified onchain (every clue recomputed as honest):
  - Node SDK: puzzle 4, [`evidence/sepolia-e2e-puzzle-4.json`](evidence/sepolia-e2e-puzzle-4.json)
  - Live web UI (headless Chrome): puzzle 5, [`evidence/sepolia-e2e-puzzle-5-frontend.json`](evidence/sepolia-e2e-puzzle-5-frontend.json) and [`evidence/screenshots/`](evidence/screenshots/)

```bash
# private key in a local file that is never committed (or set the MNEMONIC hardhat var)
export DEPLOYER_KEY_FILE=~/secrets/zama-deployer-key.txt
npx hardhat deploy --network sepolia
npx hardhat verify --network sepolia <address>          # Sourcify (no API key)
node scripts/export-abi.mjs && (cd frontend && npm run build)
node scripts/e2e-sepolia.mjs                            # optional: play a full round, write evidence
```

Toolchain: official [fhevm-hardhat-template](https://github.com/zama-ai/fhevm-hardhat-template) (Hardhat 2,
`@fhevm/solidity` 0.11.1, `@fhevm/hardhat-plugin` 0.4.2) and [`@zama-fhe/sdk`](https://docs.zama.org/protocol/sdk/overview) 3.9
in the browser and in Node. The Sepolia relayer (`https://relayer.testnet.zama.org`) needs no API key.

## License

MIT for the CipherMind contract and app. Template files keep their BSD-3-Clause-Clear license (see `LICENSE`).
