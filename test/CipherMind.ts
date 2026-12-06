import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { CipherMind, CipherMind__factory } from "../types";

/** Reference Mastermind scoring, used to check the homomorphic result. */
function score(code: number[], guess: number[]): { exact: number; misplaced: number } {
  let exact = 0;
  const cc = new Array(8).fill(0);
  const gc = new Array(8).fill(0);
  for (let i = 0; i < 4; i++) {
    if (code[i] === guess[i]) exact++;
    cc[code[i]]++;
    gc[guess[i]]++;
  }
  let total = 0;
  for (let c = 0; c < 8; c++) total += Math.min(cc[c], gc[c]);
  return { exact, misplaced: total - exact };
}

describe("CipherMind", function () {
  let deployer: HardhatEthersSigner, alice: HardhatEthersSigner, bob: HardhatEthersSigner;
  let game: CipherMind;
  let addr: string;

  before(async function () {
    [deployer, alice, bob] = await ethers.getSigners();
  });

  beforeEach(async function () {
    if (!fhevm.isMock) {
      console.warn("This suite runs on the FHEVM mock only");
      this.skip();
    }
    const factory = (await ethers.getContractFactory("CipherMind")) as CipherMind__factory;
    game = (await factory.connect(deployer).deploy()) as CipherMind;
    addr = await game.getAddress();
  });

  /** Test-only peek at the secret via the mock debugger (impossible on a real network). */
  async function peekCode(id: bigint): Promise<number[]> {
    const handles = await game.getCodeHandles(id);
    const out: number[] = [];
    for (const h of handles) out.push(Number(await fhevm.debugger.decryptEuint(FhevmType.euint8, h)));
    return out;
  }

  async function guess(player: HardhatEthersSigner, id: bigint, pegs: number[]) {
    const input = fhevm.createEncryptedInput(addr, player.address);
    for (const p of pegs) input.add8(p);
    const enc = await input.encrypt();
    const tx = await game
      .connect(player)
      .submitGuess(id, [enc.handles[0], enc.handles[1], enc.handles[2], enc.handles[3]], enc.inputProof);
    return tx.wait();
  }

  async function clues(player: HardhatEthersSigner, id: bigint, index: number) {
    const [pegs, exact, misplaced] = await game.getGuess(id, player.address, index);
    const dec = (h: string) => fhevm.userDecryptEuint(FhevmType.euint8, h, addr, player);
    // Sequential on purpose: the mock coprocessor does not like concurrent decrypts.
    const clearPegs: number[] = [];
    for (const h of pegs) clearPegs.push(Number(await dec(h)));
    return {
      pegs: clearPegs,
      exact: Number(await dec(exact)),
      misplaced: Number(await dec(misplaced)),
    };
  }

  async function proveSolve(id: bigint, player: HardhatEthersSigner, index: number) {
    const [, , , solved] = await game.getGuess(id, player.address, index);
    const res = await fhevm.publicDecrypt([solved]);
    return { clear: res.clearValues[solved as `0x${string}`] as boolean, proof: res.decryptionProof };
  }

  async function startSolo(player: HardhatEthersSigner): Promise<bigint> {
    await (await game.connect(player).startSolo()).wait();
    return game.puzzleCount();
  }

  it("draws an encrypted code of four colours in [0,7]", async function () {
    const id = await startSolo(alice);
    expect(id).to.eq(1n);
    const p = await game.getPuzzle(id);
    expect(p.creator).to.eq(alice.address);
    expect(p.mode).to.eq(0n);
    const code = await peekCode(id);
    expect(code).to.have.length(4);
    for (const c of code) expect(c).to.be.within(0, 7);
  });

  it("nobody, not even the creator, may user-decrypt the code", async function () {
    const id = await startSolo(alice);
    const [h0] = await game.getCodeHandles(id);
    await expect(fhevm.userDecryptEuint(FhevmType.euint8, h0, addr, alice)).to.be.rejected;
  });

  it("computes exact / misplaced clues homomorphically for many guesses", async function () {
    const id = await startSolo(alice);
    const code = await peekCode(id);
    const guesses = [
      [0, 1, 2, 3],
      [code[1], code[0], code[3], code[2]],
      [code[0], code[0], code[0], code[0]],
      [7, 7, 6, 6],
      [code[0], code[1], (code[2] + 1) % 8, code[3]],
    ];
    for (let i = 0; i < guesses.length; i++) {
      await guess(alice, id, guesses[i]);
      const got = await clues(alice, id, i);
      expect(got.pegs).to.deep.eq(guesses[i]);
      const want = score(code, guesses[i]);
      expect({ exact: got.exact, misplaced: got.misplaced }).to.deep.eq(want);
    }
    expect((await game.getSession(id, alice.address)).guessCount).to.eq(5);
  });

  it("only the guesser can decrypt their clues", async function () {
    const id = await game.puzzleCount().then(async () => {
      await (await game.connect(alice).createChallenge(3600)).wait();
      return game.puzzleCount();
    });
    await guess(alice, id, [1, 2, 3, 4]);
    const [, exact] = await game.getGuess(id, alice.address, 0);
    await expect(fhevm.userDecryptEuint(FhevmType.euint8, exact, addr, bob)).to.be.rejected;
  });

  it("masks out-of-range pegs to valid colours", async function () {
    const id = await startSolo(alice);
    await guess(alice, id, [8, 9, 15, 255]);
    const got = await clues(alice, id, 0);
    expect(got.pegs).to.deep.eq([0, 1, 7, 7]);
  });

  it("keeps the guess within the HCU limits", async function () {
    const id = await startSolo(alice);
    const receipt = await guess(alice, id, [0, 1, 2, 3]);
    const hcu = fhevm.computeTransactionHCU(receipt!);
    console.log(`      guess HCU global=${hcu.globalHCU} depth=${hcu.maxHCUDepth} gas=${receipt!.gasUsed}`);
    expect(hcu.globalHCU).to.be.lessThan(20_000_000);
    expect(hcu.maxHCUDepth).to.be.lessThan(5_000_000);
  });

  it("solo: only the creator can play", async function () {
    const id = await startSolo(alice);
    await expect(guess(bob, id, [0, 0, 0, 0])).to.be.revertedWithCustomError(game, "NotYourPuzzle");
  });

  it("solo: a verified solve is recorded with its score and stats", async function () {
    const id = await startSolo(alice);
    const code = await peekCode(id);
    const wrong = code.map((c) => (c + 1) % 8);
    await guess(alice, id, wrong);
    await guess(alice, id, code);

    // The wrong guess cannot be passed off as a solve.
    const w = await proveSolve(id, alice, 0);
    expect(w.clear).to.eq(false);
    await expect(game.recordSolve(id, alice.address, 0, w.clear, w.proof)).to.be.revertedWithCustomError(
      game,
      "NotASolve",
    );
    // Lying about the cleartext breaks the KMS signature check.
    await expect(game.recordSolve(id, alice.address, 0, true, w.proof)).to.be.reverted;

    const s = await proveSolve(id, alice, 1);
    expect(s.clear).to.eq(true);
    await expect(game.connect(bob).recordSolve(id, alice.address, 1, s.clear, s.proof))
      .to.emit(game, "Solved")
      .withArgs(id, alice.address, 2);
    await expect(game.recordSolve(id, alice.address, 1, s.clear, s.proof)).to.be.revertedWithCustomError(
      game,
      "AlreadySolved",
    );
    await expect(guess(alice, id, code)).to.be.revertedWithCustomError(game, "AlreadySolved");

    const st = await game.getStats(alice.address);
    expect(st.played).to.eq(1);
    expect(st.won).to.eq(1);
    expect(st.best).to.eq(2);
    const [players, scores] = await game.getSolvers(id);
    expect(players).to.deep.eq([alice.address]);
    expect(scores).to.deep.eq([2n]);
    expect(await game.getPlayerPuzzles(alice.address)).to.deep.eq([id]);
    const all = await game.getGuesses(id, alice.address);
    expect(all).to.have.length(2);
    expect(all[1].solved).to.eq((await game.getGuess(id, alice.address, 1))[3]);
  });

  it("allows at most 10 guesses", async function () {
    const id = await startSolo(alice);
    const code = await peekCode(id);
    const wrong = code.map((c) => (c + 1) % 8);
    for (let i = 0; i < 10; i++) await guess(alice, id, wrong);
    await expect(guess(alice, id, wrong)).to.be.revertedWithCustomError(game, "NoGuessesLeft");
    await expect(game.recordSolve(id, alice.address, 10, true, "0x")).to.be.revertedWithCustomError(
      game,
      "BadGuessIndex",
    );
  });

  it("solo: reveal publishes the code with a verified KMS proof", async function () {
    const id = await startSolo(alice);
    const code = await peekCode(id);
    await guess(alice, id, [0, 0, 0, 0]);
    await expect(game.connect(bob).requestReveal(id)).to.be.revertedWithCustomError(game, "NotYourPuzzle");
    await expect(game.publishCode(id, [0, 0, 0, 0], "0x")).to.be.revertedWithCustomError(game, "RevealNotRequested");
    await expect(game.connect(alice).requestReveal(id)).to.emit(game, "GaveUp");
    expect((await game.getSession(id, alice.address)).gaveUp).to.eq(true);
    await expect(guess(alice, id, code)).to.be.revertedWithCustomError(game, "PuzzleRevealed");

    const handles = await game.getCodeHandles(id);
    const res = await fhevm.publicDecrypt([...handles]);
    const clear = handles.map((h) => Number(res.clearValues[h as `0x${string}`])) as [number, number, number, number];
    expect(clear).to.deep.eq(code);

    const fake = [...clear] as [number, number, number, number];
    fake[0] = (fake[0] + 1) % 8;
    await expect(game.publishCode(id, fake, res.decryptionProof)).to.be.reverted;
    await expect(game.connect(bob).publishCode(id, clear, res.decryptionProof))
      .to.emit(game, "CodeRevealed")
      .withArgs(id, clear);
    const p = await game.getPuzzle(id);
    expect(p.revealed).to.eq(true);
    expect(p.clearCode.map(Number)).to.deep.eq(code);
    await expect(game.publishCode(id, clear, res.decryptionProof)).to.be.revertedWithCustomError(
      game,
      "AlreadyRevealed",
    );
  });

  it("challenge: shared code, deadline, leaderboard and public reveal", async function () {
    await expect(game.createChallenge(60)).to.be.revertedWithCustomError(game, "BadDuration");
    await expect(game.createChallenge(8 * 24 * 3600)).to.be.revertedWithCustomError(game, "BadDuration");
    await (await game.connect(deployer).createChallenge(3600)).wait();
    const id = await game.puzzleCount();
    expect(await game.getChallengeIds()).to.deep.eq([id]);
    const code = await peekCode(id);

    await guess(alice, id, code); // alice: first try
    await guess(bob, id, [(code[0] + 1) % 8, code[1], code[2], code[3]]);
    await guess(bob, id, code); // bob: second try
    for (const [pl, idx] of [
      [alice, 0],
      [bob, 1],
    ] as const) {
      const s = await proveSolve(id, pl, idx);
      await (await game.recordSolve(id, pl.address, idx, s.clear, s.proof)).wait();
    }
    const [players, scores] = await game.getSolvers(id);
    expect(players).to.deep.eq([alice.address, bob.address]);
    expect(scores).to.deep.eq([1n, 2n]);
    expect((await game.getPuzzle(id)).players).to.eq(2);
    expect(await game.getPlayerPuzzles(bob.address)).to.deep.eq([id]);
    expect(await game.getPlayerPuzzles(deployer.address)).to.deep.eq([]); // created but never played

    await expect(game.requestReveal(id)).to.be.revertedWithCustomError(game, "ChallengeStillOpen");
    await time.increase(3601);
    await expect(guess(deployer, id, code)).to.be.revertedWithCustomError(game, "ChallengeClosed");
    await expect(game.connect(bob).requestReveal(id)).to.emit(game, "RevealRequested");
    const handles = await game.getCodeHandles(id);
    const res = await fhevm.publicDecrypt([...handles]);
    const clear = handles.map((h) => Number(res.clearValues[h as `0x${string}`])) as [number, number, number, number];
    await (await game.publishCode(id, clear, res.decryptionProof)).wait();
    expect((await game.getPuzzle(id)).clearCode.map(Number)).to.deep.eq(code);
  });

  it("rejects unknown puzzle ids", async function () {
    await expect(game.getPuzzle(1)).to.be.revertedWithCustomError(game, "UnknownPuzzle");
    await expect(game.requestReveal(0)).to.be.revertedWithCustomError(game, "UnknownPuzzle");
  });
});
