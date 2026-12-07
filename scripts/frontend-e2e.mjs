/* global window, document, location, self */
// Drives the real frontend in headless Chrome with a test-only injected EIP-1193 wallet that signs
// with the local deployer key (Node side). Plays a full solo round through the UI and takes screenshots.
// Usage: node scripts/frontend-e2e.mjs [url] [--readonly]
import puppeteer from "puppeteer-core";
import { JsonRpcProvider, Wallet } from "ethers";
import { readFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { consistent } from "./lib/mastermind.mjs";

const url = process.argv[2] ?? "https://ciphermind-cv4.pages.dev/";
const readonly = process.argv.includes("--readonly");
const shots = "evidence/screenshots";
mkdirSync(shots, { recursive: true });
const rpc = new JsonRpcProvider(process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com");
const key = readFileSync(process.env.DEPLOYER_KEY_FILE ?? `${homedir()}/secrets/zama-deployer-key.txt`, "utf8").trim();
const wallet = new Wallet(key, rpc);

async function handle(method, params) {
  switch (method) {
    case "eth_requestAccounts":
    case "eth_accounts":
      return [wallet.address];
    case "eth_chainId":
      return "0xaa36a7";
    case "net_version":
      return "11155111";
    case "wallet_switchEthereumChain":
    case "wallet_addEthereumChain":
      return null;
    case "eth_signTypedData_v4": {
      const data = typeof params[1] === "string" ? JSON.parse(params[1]) : params[1];
      const types = { ...data.types };
      delete types.EIP712Domain;
      return wallet.signTypedData(data.domain, types, data.message);
    }
    case "personal_sign":
      return wallet.signMessage(params[0].startsWith("0x") ? Buffer.from(params[0].slice(2), "hex") : params[0]);
    case "eth_sendTransaction": {
      const t = params[0];
      const tx = await wallet.sendTransaction({
        to: t.to,
        data: t.data,
        value: t.value ?? 0,
        gasLimit: t.gas ?? t.gasLimit,
      });
      return tx.hash;
    }
    default:
      return rpc.send(method, params ?? []);
  }
}

const browser = await puppeteer.launch({
  executablePath: "/usr/bin/google-chrome",
  headless: true,
  args: ["--no-sandbox"],
  protocolTimeout: 300_000,
});
const page = await browser.newPage();
await page.setViewport({ width: 1366, height: 900 });
const errors = [];
page.on("console", (m) => {
  if (m.type() === "error") errors.push(m.text());
  if (process.env.DEBUG) console.log("[page]", m.type(), m.text());
});
page.on("pageerror", (e) => errors.push(String(e)));
if (!readonly) {
  await page.exposeFunction("__wallet", async (method, params) => {
    try {
      return { ok: await handle(method, params) };
    } catch (e) {
      return { err: e?.shortMessage ?? e?.message ?? String(e) };
    }
  });
  await page.evaluateOnNewDocument(() => {
    window.ethereum = {
      isMetaMask: true,
      async request({ method, params }) {
        const r = await window.__wallet(method, params ?? []);
        if (r.err) throw new Error(r.err);
        return r.ok;
      },
      on() {},
      removeListener() {},
    };
  });
}
await page.goto(url, { waitUntil: "networkidle2", timeout: 120000 });
await new Promise((r) => setTimeout(r, 4000));
await page.screenshot({ path: `${shots}/01-lobby.png` });
console.log("lobby loaded; crossOriginIsolated =", await page.evaluate(() => self.crossOriginIsolated));
if (readonly) {
  console.log("console errors:", errors);
  await browser.close();
  process.exit(0);
}

const text = () => page.evaluate(() => document.body.innerText);
const waitText = (re, ms = 300000) =>
  page.waitForFunction(
    (src) => new RegExp(src).test(document.body.innerText),
    { timeout: ms, polling: 1000 },
    re.source,
  );

await page.click("#solo");
await page.waitForFunction(() => location.hash.startsWith("#/game/"), { timeout: 300000 });
const id = await page.evaluate(() => location.hash.split("/")[2]);
console.log("solo game", id);
await waitText(/pick 4 colours/);
await page.screenshot({ path: `${shots}/02-new-game.png` });

const history = [];
let pool = consistent([]);
for (let i = 0; i < 10; i++) {
  const guess = i === 0 ? [0, 1, 2, 3] : pool[Math.floor(Math.random() * pool.length)];
  for (const c of guess) await page.keyboard.press(String(c + 1));
  await page.keyboard.press("Enter");
  const t0 = Date.now();
  // wait until this row has clues decrypted (status no longer pending)
  await page.waitForFunction(
    (n) => {
      const rows = [...document.querySelectorAll(".row")];
      const r = rows[n];
      return (
        r && !/encrypting|confirm|computing|decrypting|pick 4/.test(r.innerText) && r.querySelector(".peg:not(.empty)")
      );
    },
    { timeout: 400000, polling: 1000 },
    i,
  );
  const clue = await page.evaluate((n) => {
    const r = document.querySelectorAll(".row")[n];
    return { exact: r.querySelectorAll(".clue.exact").length, misplaced: r.querySelectorAll(".clue.misplaced").length };
  }, i);
  history.push({ guess, ...clue });
  pool = consistent(history, pool);
  console.log(`guess ${i + 1}`, guess, clue, `${Math.round((Date.now() - t0) / 1000)}s`, "possible:", pool.length);
  if (i === 0) await page.screenshot({ path: `${shots}/03-first-clue.png` });
  if (clue.exact === 4) break;
}
await waitText(/verified onchain/, 400000);
await page.screenshot({ path: `${shots}/04-win-recorded.png` });
console.log("win recorded");
await page.evaluate(() =>
  [...document.querySelectorAll("button")].find((b) => /Reveal & verify/.test(b.textContent))?.click(),
);
await waitText(/secret code \(verified\)/, 400000);
await new Promise((r) => setTimeout(r, 1500));
await page.screenshot({ path: `${shots}/05-revealed-fairness.png`, fullPage: true });
const honest = (await text()).match(/✓ honest/g)?.length ?? 0;
console.log("fairness rows honest:", honest, "of", history.length);
console.log("console errors:", errors.slice(0, 10));
await browser.close();
process.exit(honest === history.length ? 0 : 1);
