import { defineConfig } from "vite";

// COOP/COEP enable SharedArrayBuffer, so the FHE WASM can encrypt with several threads.
const isolation = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

export default defineConfig({
  server: { headers: isolation },
  preview: { headers: isolation },
  build: { target: "es2022", outDir: "dist", chunkSizeWarningLimit: 8000 },
  worker: { format: "es" },
  optimizeDeps: { exclude: ["@fhevm/sdk", "@zama-fhe/sdk"] },
});
