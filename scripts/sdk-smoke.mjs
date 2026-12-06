// Smoke test: can we reach the Sepolia relayer and produce an encrypted input + proof?
import { Wallet, JsonRpcProvider } from "ethers";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { ZamaSDK } from "@zama-fhe/sdk";
import { createConfig } from "@zama-fhe/sdk/ethers";
import { node } from "@zama-fhe/sdk/node";
import { sepolia } from "@zama-fhe/sdk/chains";

const key = readFileSync(process.env.DEPLOYER_KEY_FILE ?? `${homedir()}/secrets/zama-deployer-key.txt`, "utf8").trim();
const provider = new JsonRpcProvider(sepolia.network);
const signer = new Wallet(key, provider);
const sdk = new ZamaSDK(createConfig({ chains: [sepolia], signer, relayers: { [sepolia.id]: node() } }));
const t0 = Date.now();
const res = await sdk.encrypt({
  values: [1n, 2n, 3n, 4n].map((value) => ({ value, type: "euint8" })),
  contractAddress: process.argv[2] ?? "0x0000000000000000000000000000000000000001",
  userAddress: signer.address,
});
console.log(
  "encrypted",
  res.encryptedValues.length,
  "handles, proof bytes:",
  (res.inputProof.length - 2) / 2,
  "in",
  Date.now() - t0,
  "ms",
);
process.exit(0);
