#!/usr/bin/env bash
# One-shot: deploy CipherMind to Sepolia, verify the source, rebuild + publish the frontend,
# then play full rounds end-to-end (Node + real web UI) and save evidence.
# Needs: Sepolia ETH on the deployer (key file, never printed), wrangler logged in for Pages.
set -euo pipefail
cd "$(dirname "$0")/.."
export DEPLOYER_KEY_FILE="${DEPLOYER_KEY_FILE:-$HOME/secrets/zama-deployer-key.txt}"
RPC="${SEPOLIA_RPC_URL:-https://ethereum-sepolia-rpc.publicnode.com}"
ADDR=$(npx hardhat --network sepolia accounts | head -1)
BAL=$(curl -s -X POST "$RPC" -H 'content-type: application/json' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_getBalance\",\"params\":[\"$ADDR\",\"latest\"]}" |
  python3 -c 'import json,sys;print(int(json.load(sys.stdin)["result"],16)/1e18)')
echo "deployer $ADDR balance $BAL SepETH"
python3 -c "import sys; sys.exit(0 if $BAL >= 0.03 else 1)" || { echo "need >= 0.03 SepETH"; exit 2; }

[ -f deployments/sepolia/CipherMind.json ] || npx hardhat deploy --network sepolia
CONTRACT=$(python3 -c 'import json;print(json.load(open("deployments/sepolia/CipherMind.json"))["address"])')
echo "CipherMind: $CONTRACT"
npx hardhat verify --network sepolia "$CONTRACT" || echo "(sourcify verify failed or already verified)"
npx hardhat verify --network blockscoutSepolia "$CONTRACT" || echo "(blockscout verify failed or already verified)"

node scripts/export-abi.mjs
(cd frontend && npx vite build && npx -y wrangler@latest pages deploy dist --project-name ciphermind --branch main --commit-dirty=true)

node scripts/e2e-sepolia.mjs "$CONTRACT" | tee "evidence/e2e-node-$(date +%Y%m%d-%H%M).log"
node scripts/frontend-e2e.mjs https://ciphermind-cv4.pages.dev/ | tee "evidence/e2e-frontend-$(date +%Y%m%d-%H%M).log"
