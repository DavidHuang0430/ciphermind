import "./style.css";
import { BrowserProvider, Contract, JsonRpcProvider } from "ethers";
import { ZamaSDK } from "@zama-fhe/sdk";
import { createConfig } from "@zama-fhe/sdk/ethers";
import { web } from "@zama-fhe/sdk/web";
import { sepolia } from "@zama-fhe/sdk/chains";
import deployment from "./contract.json";
import { COLORS, MAX_GUESSES, PEGS, remaining, score } from "./mastermind.js";

// ----------------------------------------------------------------------------- setup
const RPC_URL = import.meta.env.VITE_SEPOLIA_RPC ?? sepolia.network;
const EXPLORER = "https://sepolia.etherscan.io";
const REPO_URL = import.meta.env.VITE_REPO_URL ?? "";
const SEPOLIA_HEX = "0xaa36a7";
const ADDRESS = import.meta.env.VITE_CONTRACT ?? deployment.address;
const COLOR_NAMES = ["Red", "Orange", "Yellow", "Green", "Cyan", "Blue", "Purple", "White"];

const reader = new JsonRpcProvider(RPC_URL, 11155111, { staticNetwork: true });
const readGame = ADDRESS ? new Contract(ADDRESS, deployment.abi, reader) : null;
const app = document.getElementById("app");
const connectBtn = document.getElementById("connect");
const repoLink = document.getElementById("repo-link");
if (REPO_URL) repoLink.href = REPO_URL;
else repoLink.remove();

const state = { account: null, sdk: null, writeGame: null };

const $ = (html) => {
  const t = document.createElement("template");
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
};
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");
const txLink = (h, label = "tx") => `<a href="${EXPLORER}/tx/${h}" target="_blank" rel="noopener">${label} ↗</a>`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let toastTimer;
function toast(msg, err = false) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.className = `toast${err ? " err" : ""}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), err ? 9000 : 4500);
}
function errMsg(e) {
  const m = e?.shortMessage ?? e?.reason ?? e?.info?.error?.message ?? e?.message ?? String(e);
  if (/user rejected|denied|4001/i.test(m)) return "Request rejected in wallet.";
  return m.length > 220 ? `${m.slice(0, 220)}…` : m;
}
const pegHtml = (c, extra = "") =>
  c === null || c === undefined
    ? `<span class="peg empty ${extra}"></span>`
    : `<span class="peg c${c} ${extra}" title="${COLOR_NAMES[c]}">${c + 1}</span>`;

/** The coprocessor computes FHE results a few seconds after the tx; retry decryption until ready. */
async function retry(fn, label, tries = 10) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries || /rejected|denied/i.test(errMsg(e))) throw e;
      console.debug(`${label} not ready (${errMsg(e)}), retry ${i}`);
      await sleep(Math.min(3000 * i, 12000));
    }
  }
}

// ----------------------------------------------------------------------------- wallet
async function connect() {
  const eth = window.ethereum;
  if (!eth) {
    toast("MetaMask not found. Install it, switch to Sepolia, then reload.", true);
    return;
  }
  const [account] = await eth.request({ method: "eth_requestAccounts" });
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: SEPOLIA_HEX }] });
  } catch (e) {
    if (e?.code === 4902) {
      await eth.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: SEPOLIA_HEX,
            chainName: "Sepolia",
            nativeCurrency: { name: "Sepolia Ether", symbol: "ETH", decimals: 18 },
            rpcUrls: [RPC_URL],
            blockExplorerUrls: [EXPLORER],
          },
        ],
      });
    } else throw e;
  }
  await setAccount(account);
  eth.on?.("accountsChanged", (a) => setAccount(a[0]).then(route));
  eth.on?.("chainChanged", () => location.reload());
}

async function setAccount(account) {
  state.account = account ?? null;
  connectBtn.textContent = account ? short(account) : "Connect MetaMask";
  if (!account) {
    state.sdk = state.writeGame = null;
    return;
  }
  const browser = new BrowserProvider(window.ethereum);
  state.writeGame = new Contract(ADDRESS, deployment.abi, await browser.getSigner());
  state.sdk = new ZamaSDK(
    createConfig({ chains: [sepolia], ethereum: window.ethereum, provider: reader, relayers: { [sepolia.id]: web() } }),
  );
}

async function requireWallet() {
  if (!state.account) await connect();
  if (!state.account) throw new Error("Connect your wallet first.");
}

connectBtn.addEventListener("click", () =>
  connect()
    .then(route)
    .catch((e) => toast(errMsg(e), true)),
);

// ----------------------------------------------------------------------------- chain helpers
async function sendTx(fnName, args, onSent) {
  const tx = await state.writeGame[fnName](...args);
  onSent?.(tx.hash);
  const receipt = await tx.wait();
  if (receipt.status !== 1) throw new Error(`${fnName} reverted`);
  return receipt;
}
function eventArg(receipt, name, arg) {
  for (const l of receipt.logs) {
    try {
      const p = readGame.interface.parseLog(l);
      if (p?.name === name) return p.args[arg];
    } catch {
      /* not ours */
    }
  }
  return undefined;
}
async function loadPuzzle(id) {
  const p = await readGame.getPuzzle(id);
  return {
    id: Number(id),
    creator: p.creator,
    mode: Number(p.mode) === 0 ? "solo" : "challenge",
    createdAt: Number(p.createdAt),
    deadline: Number(p.deadline),
    revealRequested: p.revealRequested,
    revealed: p.revealed,
    players: Number(p.players),
    solvers: Number(p.solvers),
    clearCode: p.clearCode.map(Number),
  };
}
const isOpen = (p) => p.mode === "challenge" && !p.revealRequested && Date.now() / 1000 < p.deadline;
function timeLeft(deadline) {
  const s = Math.max(0, Math.floor(deadline - Date.now() / 1000));
  if (s === 0) return "closed";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${m}m left` : `${m}m ${s % 60}s left`;
}

// ----------------------------------------------------------------------------- lobby
async function renderLobby() {
  app.innerHTML = "";
  const hero = $(`
    <section class="hero">
      <div>
        <h1>Crack a code that <em>nobody</em> knows.</h1>
        <p>CipherMind is Mastermind on Ethereum Sepolia. The 4-colour secret is drawn with onchain FHE randomness and stays
        <b>encrypted the whole game</b> — not you, not the puzzle creator, not the developer, not a block explorer can read it.
        Your guesses and clues are encrypted too, so in a shared challenge no one can copy your deductions.
        When the game ends, the code is decrypted with a verifiable proof, so you can check every clue was honest.</p>
        <div class="cta">
          <button class="btn" id="solo">▶ Play solo</button>
          <button class="btn ghost" id="ch1">Open a 1-hour challenge</button>
          <button class="btn ghost" id="ch24">Open a 24-hour challenge</button>
        </div>
        <p class="small muted" id="txline"></p>
      </div>
      <div class="panel">
        <h3>The secret, as the chain sees it</h3>
        <div class="secret">${[0, 1, 2, 3].map(() => `<span class="peg locked">?</span>`).join("")}</div>
        <p class="small muted">Four FHE ciphertext handles. Without the decryption key — held by Zama's threshold KMS and only
        released when the contract says so — they are just random-looking bytes.</p>
        <p class="small muted">Rules: 4 pegs · 8 colours · repeats allowed · 10 guesses. ● = right colour, right place. ○ = right colour, wrong place.</p>
      </div>
    </section>`);
  app.append(hero);
  if (!readGame) {
    app.append($(`<div class="banner lose">Contract address not configured yet.</div>`));
    return;
  }
  const busy = (on) => hero.querySelectorAll("button").forEach((b) => (b.disabled = on));
  const create = async (fn, args, label) => {
    try {
      await requireWallet();
      busy(true);
      hero.querySelector("#txline").textContent = `${label}: confirm in MetaMask…`;
      const r = await sendTx(
        fn,
        args,
        (h) =>
          (hero.querySelector("#txline").innerHTML =
            `${label}: drawing an encrypted random code onchain… ${txLink(h)}`),
      );
      const id = eventArg(r, "PuzzleCreated", "id");
      location.hash = `#/game/${id}`;
    } catch (e) {
      toast(errMsg(e), true);
      busy(false);
      hero.querySelector("#txline").textContent = "";
    }
  };
  hero.querySelector("#solo").onclick = () => create("startSolo", [], "Solo game");
  hero.querySelector("#ch1").onclick = () => create("createChallenge", [3600], "Challenge");
  hero.querySelector("#ch24").onclick = () => create("createChallenge", [86400], "Challenge");

  const lower = $(`<section class="grid2">
      <div class="panel"><h3>Challenges</h3><div class="list" id="challenges"><span class="muted small">Loading…</span></div></div>
      <div class="panel"><h3>My games</h3><div id="stats"></div><div class="list" id="mine"><span class="muted small">Connect your wallet to see your games.</span></div></div>
    </section>`);
  app.append(lower);

  const ids = (await readGame.getChallengeIds()).map(Number).reverse().slice(0, 12);
  const chEl = lower.querySelector("#challenges");
  chEl.innerHTML = ids.length ? "" : `<span class="muted small">No challenges yet — open the first one.</span>`;
  for (const p of await Promise.all(ids.map(loadPuzzle))) {
    chEl.append(
      $(`<div class="item"><div><b>Challenge #${p.id}</b>
          <span class="tag ${isOpen(p) ? "open" : "closed"}">${isOpen(p) ? timeLeft(p.deadline) : p.revealed ? "revealed" : "closed"}</span>
          <div class="small muted">${p.players} players · ${p.solvers} cracked it</div></div>
          <a class="btn small ${isOpen(p) ? "" : "ghost"}" href="#/game/${p.id}">${isOpen(p) ? "Play" : "View"}</a></div>`),
    );
  }

  if (state.account) {
    const [mineIds, st] = await Promise.all([
      readGame.getPlayerPuzzles(state.account),
      readGame.getStats(state.account),
    ]);
    const won = Number(st.won);
    lower.querySelector("#stats").innerHTML = `<div class="grid3" style="margin-bottom:12px">
      <div class="stat"><b>${Number(st.played)}</b><span class="small muted">played</span></div>
      <div class="stat"><b>${won}</b><span class="small muted">cracked</span></div>
      <div class="stat"><b>${won ? (Number(st.totalWinningGuesses) / won).toFixed(1) : "–"}</b><span class="small muted">avg guesses · best ${Number(st.best) || "–"}</span></div></div>`;
    const mineEl = lower.querySelector("#mine");
    const list = mineIds.map(Number).reverse().slice(0, 12);
    mineEl.innerHTML = list.length ? "" : `<span class="muted small">No games yet.</span>`;
    for (const p of await Promise.all(list.map(loadPuzzle))) {
      const s = await readGame.getSession(p.id, state.account);
      const status = Number(s.solvedAt)
        ? `cracked in ${Number(s.solvedAt)}`
        : s.gaveUp
          ? "gave up"
          : `${Number(s.guessCount)}/${MAX_GUESSES} guesses`;
      mineEl.append(
        $(
          `<div class="item"><div><b>${p.mode === "solo" ? "Solo" : "Challenge"} #${p.id}</b> <span class="tag">${status}</span></div><a class="btn small ghost" href="#/game/${p.id}">Open</a></div>`,
        ),
      );
    }
  }
}

// ----------------------------------------------------------------------------- game
async function renderGame(id) {
  app.innerHTML = `<p class="muted">Loading puzzle #${id}…</p>`;
  let p;
  try {
    p = await loadPuzzle(id);
  } catch {
    app.innerHTML = `<div class="banner lose">Puzzle #${id} does not exist.</div>`;
    return;
  }
  const codeHandles = await readGame.getCodeHandles(id);
  const me = state.account;
  const canPlay =
    me && !p.revealRequested && (p.mode === "solo" ? p.creator.toLowerCase() === me.toLowerCase() : isOpen(p));

  const g = {
    rows: [], // {guess:number[]|null, exact, misplaced, pending?:string}
    current: [],
    solvedAt: 0,
    gaveUp: false,
    busy: false,
  };

  app.innerHTML = "";
  const root = $(`<section class="game">
      <div>
        <div class="panel">
          <h2>${p.mode === "solo" ? "Solo game" : "Challenge"} #${p.id}
            ${p.mode === "challenge" ? `<span class="tag ${isOpen(p) ? "open" : "closed"}" id="clock">${isOpen(p) ? timeLeft(p.deadline) : "closed"}</span>` : ""}</h2>
          <div id="banner"></div>
          <div class="board" id="board"></div>
          <div id="controls"></div>
        </div>
      </div>
      <div class="list">
        <div class="panel" id="secretPanel"></div>
        <div class="panel"><h3>Deduction meter</h3><p id="meter" class="muted">4,096 codes are possible.</p>
          <p class="small muted">Computed locally from your own decrypted clues — only you can see them.</p></div>
        ${p.mode === "challenge" ? `<div class="panel"><h3>Leaderboard</h3><div id="leader" class="small muted">Loading…</div></div>` : ""}
        <div class="panel small muted">Puzzle created by ${short(p.creator)} · contract <a href="${EXPLORER}/address/${ADDRESS}" target="_blank" rel="noopener">${short(ADDRESS)} ↗</a></div>
      </div>
    </section>`);
  app.append(root);
  const $id = (x) => root.querySelector(`#${x}`);

  function history() {
    return g.rows
      .filter((r) => r.guess && r.exact !== undefined)
      .map((r) => ({ guess: r.guess, exact: r.exact, misplaced: r.misplaced }));
  }

  function renderSecret() {
    const revealed = p.revealed;
    const rows = history();
    $id("secretPanel").innerHTML = `<h3>${revealed ? "The secret code (verified)" : "The secret code"}</h3>
      <div class="secret">${revealed ? p.clearCode.map((c) => pegHtml(c)).join("") : [0, 1, 2, 3].map(() => `<span class="peg locked">?</span>`).join("")}</div>
      ${
        revealed
          ? `<p class="small">Decrypted by the Zama KMS and checked onchain with <span class="mono">FHE.checkSignatures</span>.</p>
           ${
             rows.length
               ? `<p class="small"><b>Fairness check</b> — your clues recomputed from the revealed code:</p>
           <table>${rows
             .map((r, i) => {
               const s = score(p.clearCode, r.guess);
               const ok = s.exact === r.exact && s.misplaced === r.misplaced;
               return `<tr><td>#${i + 1}</td><td>${r.guess.map((c) => COLOR_NAMES[c][0]).join(" ")}</td><td>${r.exact}● ${r.misplaced}○</td><td class="${ok ? "ok" : "bad"}">${ok ? "✓ honest" : "✗ mismatch"}</td></tr>`;
             })
             .join("")}</table>`
               : ""
           }`
          : `<p class="small muted">Stored onchain as encrypted handles:</p>${codeHandles.map((h) => `<div class="mono muted">${h}</div>`).join("")}
           <p class="small muted">${p.revealRequested ? "Reveal requested — waiting for the decryption proof." : p.mode === "solo" ? "Revealed when you finish or give up." : `Revealed after the deadline (${new Date(p.deadline * 1000).toLocaleString()}).`}</p>`
      }
      <div id="revealCtl"></div>`;
    const ctl = $id("revealCtl");
    const finished = g.solvedAt || g.gaveUp || g.rows.length >= MAX_GUESSES;
    const mayReveal =
      !p.revealRequested &&
      (p.mode === "solo"
        ? me && p.creator.toLowerCase() === me.toLowerCase() && finished
        : Date.now() / 1000 >= p.deadline);
    if (mayReveal) {
      ctl.append(
        Object.assign($(`<button class="btn">Reveal & verify the code</button>`), { onclick: () => reveal() }),
      );
    } else if (p.revealRequested && !p.revealed) {
      ctl.append(
        Object.assign($(`<button class="btn">Publish the decrypted code</button>`), { onclick: () => publish() }),
      );
    }
  }

  function renderBoard() {
    const board = $id("board");
    board.innerHTML = "";
    const finished = g.solvedAt || g.gaveUp || p.revealRequested;
    for (let i = 0; i < MAX_GUESSES; i++) {
      const r = g.rows[i];
      const isCurrent = !finished && canPlay && i === g.rows.length && !g.busy;
      const guess = r ? r.guess : isCurrent ? g.current : [];
      const pegs = [];
      for (let k = 0; k < PEGS; k++) {
        const c = guess?.[k];
        pegs.push(r && !r.guess ? `<span class="peg locked">?</span>` : pegHtml(c, ""));
      }
      const clues = [];
      if (r && r.exact !== undefined) {
        for (let k = 0; k < r.exact; k++) clues.push(`<span class="clue exact"></span>`);
        for (let k = 0; k < r.misplaced; k++) clues.push(`<span class="clue misplaced"></span>`);
      }
      while (clues.length < 4) clues.push(`<span class="clue"></span>`);
      const status =
        r?.pending ??
        (r && r.exact === 4 ? "🎉 cracked!" : r && r.exact !== undefined ? "" : isCurrent ? "pick 4 colours" : "");
      const row = $(
        `<div class="row ${isCurrent ? "current" : ""}"><span class="n">${i + 1}</span><span class="pegs">${pegs.join("")}</span><span class="clues">${clues.join("")}</span><span class="rowstatus">${status}</span></div>`,
      );
      if (isCurrent) {
        row.querySelectorAll(".pegs .peg").forEach(
          (el, k) =>
            (el.onclick = () => {
              g.current.splice(k, 1);
              render();
            }),
        );
      }
      board.append(row);
    }
    const h = history();
    if (h.length) {
      const n = remaining(h);
      $id("meter").innerHTML = `<b>${n.toLocaleString()}</b> of 4,096 codes still fit your clues.`;
    }
  }

  function renderControls() {
    const ctl = $id("controls");
    ctl.innerHTML = "";
    const banner = $id("banner");
    banner.innerHTML = "";
    if (g.solvedAt)
      banner.innerHTML = `<div class="banner win">Cracked in ${g.solvedAt} ${g.solvedAt === 1 ? "guess" : "guesses"} — verified onchain.</div>`;
    else if (g.gaveUp) banner.innerHTML = `<div class="banner lose">You gave up. The code is now revealable.</div>`;
    else if (g.rows.length >= MAX_GUESSES && !g.rows.some((r) => r.exact === 4))
      banner.innerHTML = `<div class="banner lose">Out of guesses.</div>`;
    else if (!me) banner.innerHTML = `<div class="banner info">Connect MetaMask (Sepolia) to play.</div>`;
    else if (!canPlay && !p.revealRequested)
      banner.innerHTML = `<div class="banner info">${p.mode === "solo" ? "This solo game belongs to another player." : "This challenge is closed."}</div>`;

    const pendingWin = g.rows.findIndex((r) => r.exact === 4);
    if (pendingWin >= 0 && !g.solvedAt && !g.busy) {
      ctl.append(
        Object.assign($(`<button class="btn" style="margin-top:14px">Prove my win onchain</button>`), {
          onclick: () => proveWin(pendingWin),
        }),
      );
    }
    const finished = g.solvedAt || g.gaveUp || p.revealRequested || g.rows.length >= MAX_GUESSES || pendingWin >= 0;
    if (!canPlay || finished) return;
    const pal = $(`<div class="palette">${Array.from({ length: COLORS }, (_, c) => pegHtml(c)).join("")}</div>`);
    pal.querySelectorAll(".peg").forEach((el, c) => (el.onclick = () => pick(c)));
    const actions = $(`<div class="cta">
        <button class="btn" id="submit" ${g.current.length === PEGS && !g.busy ? "" : "disabled"}>Encrypt & submit guess</button>
        <button class="btn ghost" id="clear" ${g.busy ? "disabled" : ""}>Clear</button>
        ${p.mode === "solo" ? `<button class="btn danger" id="giveup" ${g.busy ? "disabled" : ""}>Give up & reveal</button>` : ""}
      </div>`);
    const steps = $(`<div class="steps" id="steps"></div>`);
    ctl.append(pal, actions, steps, $(`<p class="small muted">Keys: 1–8 pick · Backspace undo · Enter submit</p>`));
    actions.querySelector("#submit").onclick = submit;
    actions.querySelector("#clear").onclick = () => {
      g.current = [];
      render();
    };
    actions.querySelector("#giveup")?.addEventListener("click", () => {
      if (confirm("Give up and reveal the code? This ends the game.")) reveal();
    });
  }

  const STEP_NAMES = [
    "Encrypt in browser",
    "Sign & send",
    "FHE computes clues onchain",
    "Decrypt your clues privately",
  ];
  function setStep(i) {
    const el = $id("steps");
    if (!el) return;
    el.innerHTML = STEP_NAMES.map(
      (n, k) => `<span class="${k < i ? "done" : k === i ? "active" : ""}">${k < i ? "✓" : k + 1} ${n}</span>`,
    ).join("");
  }

  function render() {
    renderBoard();
    renderControls();
    renderSecret();
  }

  function pick(c) {
    if (g.busy || g.current.length >= PEGS) return;
    g.current.push(c);
    render();
  }

  async function decryptClues(indices) {
    const recs = await readGame.getGuesses(id, me);
    const inputs = [];
    for (const i of indices) {
      const r = recs[i];
      for (const h of [...r.pegs, r.exact, r.misplaced]) inputs.push({ encryptedValue: h, contractAddress: ADDRESS });
    }
    const clear = await retry(() => state.sdk.decryption.decryptValues(inputs), "user decrypt");
    for (const i of indices) {
      const r = recs[i];
      g.rows[i] = {
        guess: r.pegs.map((h) => Number(clear[h])),
        exact: Number(clear[r.exact]),
        misplaced: Number(clear[r.misplaced]),
      };
    }
  }

  async function submit() {
    if (g.current.length !== PEGS || g.busy) return;
    const guess = [...g.current];
    const idx = g.rows.length;
    g.busy = true;
    g.rows[idx] = { guess, pending: "encrypting…" };
    g.current = [];
    render();
    renderControlsBusy();
    try {
      setStep(0);
      const enc = await state.sdk.encrypt({
        values: guess.map((v) => ({ value: BigInt(v), type: "euint8" })),
        contractAddress: ADDRESS,
        userAddress: me,
      });
      setStep(1);
      g.rows[idx].pending = "confirm in wallet…";
      renderBoard();
      await sendTx("submitGuess", [id, enc.encryptedValues, enc.inputProof], (h) => {
        setStep(2);
        g.rows[idx].pending = `computing clues… ${txLink(h)}`;
        renderBoard();
      });
      setStep(3);
      g.rows[idx].pending = "decrypting your clues (sign once per session)…";
      renderBoard();
      await decryptClues([idx]);
      setStep(4);
    } catch (e) {
      toast(errMsg(e), true);
      const n = Number((await readGame.getSession(id, me)).guessCount);
      if (n <= idx) {
        g.rows.splice(idx, 1);
        g.current = guess;
      } else g.rows[idx] = { guess, pending: "submitted — reload to decrypt" };
    }
    g.busy = false;
    render();
    if (g.rows[idx]?.exact === 4) proveWin(idx);
  }

  function renderControlsBusy() {
    renderControls();
    setStep(0);
  }

  async function proveWin(index) {
    g.busy = true;
    render();
    try {
      const recs = await readGame.getGuesses(id, me);
      const solvedH = recs[index].solved;
      toast("Getting a public decryption proof that this guess cracked the code…");
      const pub = await retry(() => state.sdk.decryption.decryptPublicValues([solvedH]), "public decrypt");
      const r = await sendTx("recordSolve", [id, me, index, pub.clearValues[solvedH], pub.decryptionProof]);
      g.solvedAt = Number(eventArg(r, "Solved", "guesses") ?? index + 1);
      toast("Win recorded onchain ✓");
    } catch (e) {
      toast(errMsg(e), true);
    }
    g.busy = false;
    p = await loadPuzzle(id);
    render();
    refreshLeaderboard();
  }

  async function reveal() {
    try {
      await requireWallet();
      g.busy = true;
      render();
      toast("Requesting the reveal: the contract marks the 4 code handles as publicly decryptable…");
      await sendTx("requestReveal", [id]);
      p = await loadPuzzle(id);
      if (p.mode === "solo" && !g.solvedAt) g.gaveUp = true;
      await publish();
    } catch (e) {
      toast(errMsg(e), true);
    }
    g.busy = false;
    render();
  }

  async function publish() {
    try {
      await requireWallet();
      toast("Fetching the KMS decryption proof…");
      const handles = [...codeHandles];
      const pub = await retry(() => state.sdk.decryption.decryptPublicValues(handles), "public decrypt code");
      const code = handles.map((h) => Number(pub.clearValues[h]));
      await sendTx("publishCode", [id, code, pub.decryptionProof]);
      p = await loadPuzzle(id);
      toast("Code published and verified onchain ✓");
    } catch (e) {
      toast(errMsg(e), true);
    }
    render();
  }

  async function refreshLeaderboard() {
    const el = $id("leader");
    if (!el) return;
    const [players, scores] = await readGame.getSolvers(id);
    const rows = players.map((a, i) => ({ a, s: Number(scores[i]) })).sort((x, y) => x.s - y.s);
    el.innerHTML = rows.length
      ? `<table><tr><th>#</th><th>Player</th><th>Guesses</th></tr>${rows.map((r, i) => `<tr><td>${i + 1}</td><td>${short(r.a)}${me && r.a.toLowerCase() === me.toLowerCase() ? " (you)" : ""}</td><td>${r.s}</td></tr>`).join("")}</table>`
      : `${p.players} playing — nobody has cracked it yet.`;
  }

  document.onkeydown = (e) => {
    if (!location.hash.startsWith("#/game/")) return;
    if (e.key >= "1" && e.key <= "8") pick(Number(e.key) - 1);
    else if (e.key === "Backspace" && !g.busy) {
      g.current.pop();
      render();
    } else if (e.key === "Enter") submit();
  };

  // restore the board
  render();
  if (me) {
    const s = await readGame.getSession(id, me);
    g.solvedAt = Number(s.solvedAt);
    g.gaveUp = s.gaveUp;
    const n = Number(s.guessCount);
    for (let i = 0; i < n; i++) g.rows[i] = { guess: null, pending: "encrypted — decrypting…" };
    render();
    if (n) {
      try {
        await decryptClues([...Array(n).keys()]);
      } catch (e) {
        toast(`Could not decrypt your board: ${errMsg(e)}`, true);
        for (let i = 0; i < n; i++) if (!g.rows[i].guess) g.rows[i].pending = "encrypted (sign to decrypt — reload)";
      }
      render();
    }
  }
  refreshLeaderboard();
  if (p.mode === "challenge") {
    const clock = setInterval(() => {
      const el = $id("clock");
      if (!el || !document.body.contains(el)) return clearInterval(clock);
      el.textContent = isOpen(p) ? timeLeft(p.deadline) : "closed";
    }, 1000);
  }
}

// ----------------------------------------------------------------------------- how it works
function renderHow() {
  app.innerHTML = `<section class="panel how">
    <h2>How CipherMind uses FHE</h2>
    <ol>
      <li><b>Encrypted randomness.</b> <span class="mono">startSolo()</span> / <span class="mono">createChallenge()</span> call
        <span class="mono">FHE.randEuint8(8)</span> four times. The code exists only as ciphertext; the contract also precomputes
        encrypted colour counts. Nobody — creator, developer, validators — ever sees the plaintext.</li>
      <li><b>Encrypted guesses.</b> Your browser encrypts the 4 colours with the Zama SDK and sends them with a zero-knowledge
        input proof. The contract masks each peg to 3 bits so any input is a valid colour.</li>
      <li><b>Homomorphic clues.</b> The contract computes <i>exact</i> = Σ eq(guess<sub>i</sub>, code<sub>i</sub>) and
        <i>misplaced</i> = Σ<sub>colour</sub> min(count<sub>guess</sub>, count<sub>code</sub>) − exact, all on ciphertexts
        (~6.2M HCU, well under the 20M per-tx limit). Only you are granted ACL access to your clues.</li>
      <li><b>Private decryption.</b> You sign one EIP-712 permit; the relayer re-encrypts your clues for your browser only.</li>
      <li><b>Provable wins.</b> Each guess also produces an encrypted <i>solved</i> flag marked publicly decryptable. A win is recorded by
        submitting the KMS-signed cleartext; <span class="mono">FHE.checkSignatures</span> rejects forgeries.</li>
      <li><b>Verifiable fairness.</b> After the game (solo) or the deadline (challenge), the code is publicly decrypted and published with a
        KMS proof. The app recomputes every clue you got from the revealed code.</li>
    </ol>
    <h3>Why it can't exist on a transparent chain</h3>
    <p class="muted">Put the code in plain storage and anyone reads it with <span class="mono">eth_getStorageAt</span>. Commit-reveal needs
      someone who knows the code and could leak it or refuse to reveal. With FHE, the secret is random, unknown to everyone, and still produces correct clues.
      In challenges, plaintext guesses would let latecomers copy the leaders' deductions; here every guess and clue is private.</p>
    <p class="small muted">This project is not audited, endorsed or operated by Zama. Use at your own risk.</p>
  </section>`;
}

// ----------------------------------------------------------------------------- routing
async function route() {
  const h = location.hash;
  try {
    if (h.startsWith("#/game/")) await renderGame(Number(h.split("/")[2]));
    else if (h === "#/how") renderHow();
    else await renderLobby();
  } catch (e) {
    console.error(e);
    toast(errMsg(e), true);
  }
}
window.addEventListener("hashchange", route);

(async () => {
  if (window.ethereum) {
    const accounts = await window.ethereum.request({ method: "eth_accounts" }).catch(() => []);
    const chain = await window.ethereum.request({ method: "eth_chainId" }).catch(() => null);
    if (accounts[0] && chain === SEPOLIA_HEX) {
      await setAccount(accounts[0]);
      window.ethereum.on?.("accountsChanged", (a) => setAccount(a[0]).then(route));
      window.ethereum.on?.("chainChanged", () => location.reload());
    }
  }
  route();
})();
