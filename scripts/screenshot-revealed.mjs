// Re-open an already-finished game in the real UI and screenshot the verified code + fairness table.
import puppeteer from "puppeteer-core";
import { JsonRpcProvider, Wallet } from "ethers";
import { readFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";

const url = process.argv[2] ?? "https://ciphermind-cv4.pages.dev/#/game/5";
const out = process.argv[3] ?? "evidence/screenshots/05-revealed-fairness.png";
mkdirSync("evidence/screenshots", { recursive: true });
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
page.on("console", (m) => {
  if (m.type() === "error" || process.env.DEBUG) console.log("[page]", m.type(), m.text());
});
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
await page.goto(url, { waitUntil: "networkidle2", timeout: 120000 });
await page.waitForFunction(
  () => /secret code \(verified\)/i.test(document.body.innerText) && /✓ honest/.test(document.body.innerText),
  { timeout: 300000, polling: 1000 },
);
await new Promise((r) => setTimeout(r, 1000));
await page.screenshot({ path: out, fullPage: true });
const honest = ((await page.evaluate(() => document.body.innerText)).match(/✓ honest/g) || []).length;
console.log("screenshot", out, "honest rows", honest);
await browser.close();
process.exit(honest > 0 ? 0 : 1);
