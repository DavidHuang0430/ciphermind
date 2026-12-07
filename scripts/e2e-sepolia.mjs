// End-to-end round on Sepolia: start a solo game, crack the code with encrypted guesses and
// user-decrypted clues, prove the win onchain, reveal + publish the code, verify every clue.
// Usage: node scripts/e2e-sepolia.mjs [contractAddress]
import { Contract, JsonRpcProvider, Wallet } from "ethers";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { ZamaSDK } from "@zama-fhe/sdk";
import { createConfig } from "@zama-fhe/sdk/ethers";
import { node } from "@zama-fhe/sdk/node";
import { sepolia } from "@zama-fhe/sdk/chains";
import { consistent, score } from "./lib/mastermind.mjs";

const EXPLORER = "https://sepolia.etherscan.io";
const deployment = "deployments/sepolia/CipherMind.json";
const address = process.argv[2] ?? JSON.parse(readFileSync(deployment, "utf8")).address;
const abi = JSON.parse(readFileSync("artifacts/contracts/CipherMind.sol/CipherMind.json", "utf8")).abi;
const key = readFileSync(process.env.DEPLOYER_KEY_FILE ?? `${homedir()}/secrets/zama-deployer-key.txt`, "utf8").trim();
const provider = new JsonRpcProvider(process.env.SEPOLIA_RPC_URL ?? sepolia.network);
const signer = new Wallet(key, provider);
const game = new Contract(address, abi, signer);
const sdk = new ZamaSDK(createConfig({ chains: [sepolia], signer, relayers: { [sepolia.id]: node() } }));

const log = { contract: address, player: signer.address, startedAt: new Date().toISOString(), steps: [] };
const step = (name, receipt, extra = {}) => {
  const entry = {
    name,
    tx: receipt?.hash,
    link: receipt ? `${EXPLORER}/tx/${receipt.hash}` : undefined,
    gasUsed: receipt?.gasUsed?.toString(),
    ...extra,
  };
  log.steps.push(entry);
  console.log(`- ${name}${receipt ? `  ${entry.link}` : ""}`, Object.keys(extra).length ? JSON.stringify(extra) : "");
};
const send = async (p) => {
  const receipt = await (await p).wait();
  if (receipt.status !== 1) throw new Error(`tx ${receipt.hash} reverted`);
  // One extra block: some public RPCs return the receipt before every replica has the state,
  // so a follow-up eth_call (getGuess) can still see the previous array length.
  const target = Number(receipt.blockNumber) + 1;
  while (Number(await provider.getBlockNumber()) < target) await sleep(1200);
  return receipt;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function retryCall(fn, label, tries = 8, baseMs = 3000) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const msg = e?.shortMessage || e?.message || String(e);
      if (i >= tries) throw e;
      console.log(`  ${label}: not ready yet (${msg.slice(0, 100)}), retry ${i}`);
      await sleep(baseMs * i);
    }
  }
}
const decryptRetry = (fn, label) => retryCall(fn, label, 8, 5000);

// 1. start
const r0 = await send(game.startSolo());
const id = await game.puzzleCount();
log.puzzleId = id.toString();
step("startSolo", r0, { puzzleId: id.toString() });
const codeHandles = await game.getCodeHandles(id);
log.codeHandles = [...codeHandles];

// 2. play
const history = [];
let pool = consistent([]);
let solvedIndex = -1;
for (let i = 0; i < 10 && solvedIndex < 0; i++) {
  const guess = i === 0 ? [0, 1, 2, 3] : pool[Math.floor(Math.random() * pool.length)];
  const enc = await sdk.encrypt({
    values: guess.map((v) => ({ value: BigInt(v), type: "euint8" })),
    contractAddress: address,
    userAddress: signer.address,
  });
  const r = await send(game.submitGuess(id, enc.encryptedValues, enc.inputProof));
  const [, exactH, misplacedH] = await retryCall(() => game.getGuess(id, signer.address, i), `getGuess #${i}`);
  const clear = await decryptRetry(
    () =>
      sdk.decryption.decryptValues(
        [exactH, misplacedH].map((encryptedValue) => ({ encryptedValue, contractAddress: address })),
      ),
    "user decrypt",
  );
  const exact = Number(clear[exactH]);
  const misplaced = Number(clear[misplacedH]);
  history.push({ guess, exact, misplaced });
  pool = consistent(history, pool);
  step(`guess #${i + 1}`, r, { guess, exact, misplaced, stillPossible: pool.length });
  if (exact === 4) solvedIndex = i;
}
if (solvedIndex < 0) throw new Error("did not solve in 10 guesses");

// 3. prove the win
const [, , , solvedH] = await retryCall(() => game.getGuess(id, signer.address, solvedIndex), "getGuess solved");
const pub = await decryptRetry(() => sdk.decryption.decryptPublicValues([solvedH]), "public decrypt");
const r3 = await send(game.recordSolve(id, signer.address, solvedIndex, pub.clearValues[solvedH], pub.decryptionProof));
step("recordSolve", r3, { score: solvedIndex + 1 });

// 4. reveal + publish code
const r4 = await send(game.requestReveal(id));
step("requestReveal", r4);
const pubCode = await decryptRetry(() => sdk.decryption.decryptPublicValues([...codeHandles]), "public decrypt code");
const code = codeHandles.map((h) => Number(pubCode.clearValues[h]));
const r5 = await send(game.publishCode(id, code, pubCode.decryptionProof));
step("publishCode", r5, { code });

// 5. verify
const onchain = await game.getPuzzle(id);
const fairness = history.map(({ guess, exact, misplaced }) => {
  const s = score(code, guess);
  return { guess, claimed: { exact, misplaced }, recomputed: s, ok: s.exact === exact && s.misplaced === misplaced };
});
log.code = code;
log.onchainClearCode = onchain.clearCode.map(Number);
log.session = await game
  .getSession(id, signer.address)
  .then((s) => ({ guessCount: Number(s.guessCount), solvedAt: Number(s.solvedAt) }));
log.fairness = fairness;
log.allCluesHonest = fairness.every((f) => f.ok);
log.finishedAt = new Date().toISOString();
console.log("code", code, "solved in", solvedIndex + 1, "all clues honest:", log.allCluesHonest);
const out = `evidence/sepolia-e2e-puzzle-${id}.json`;
writeFileSync(out, JSON.stringify(log, null, 2));
console.log("evidence written to", out);
process.exit(log.allCluesHonest ? 0 : 1);
