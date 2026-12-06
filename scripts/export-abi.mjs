// Copies the CipherMind ABI and the Sepolia address into the frontend.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
const { abi } = JSON.parse(readFileSync("artifacts/contracts/CipherMind.sol/CipherMind.json", "utf8"));
const dep = "deployments/sepolia/CipherMind.json";
const d = existsSync(dep) ? JSON.parse(readFileSync(dep, "utf8")) : {};
const out = { address: d.address ?? null, deployTx: d.transactionHash ?? null, chainId: 11155111, abi };
writeFileSync("frontend/src/contract.json", JSON.stringify(out, null, 1));
console.log("frontend/src/contract.json ->", out.address ?? "(not deployed yet)");
