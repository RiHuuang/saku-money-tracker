import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const pdfjsVersion = (require("pdfjs-dist/package.json") as { version: string }).version;

export default defineConfig(({ command, mode }) => {
  if (command === "build") {
    const apiUrl = process.env.VITE_SAKU_API_URL || loadEnv(mode, process.cwd(), "VITE_").VITE_SAKU_API_URL;
    const required = mode === "staging" ? "https://stage.sakumoney.my.id" : "https://app.sakumoney.my.id";
    if (apiUrl !== required) {
      throw new Error(`${mode === "staging" ? "Staging" : "Production"} build requires VITE_SAKU_API_URL=${required} (received ${apiUrl || "empty"})`);
    }
  }
  return {
    plugins: [react(), {
      name: "pdf-scan-decoder",
      generateBundle() {
        // PDF.js requests these fixed names relative to wasmUrl, including its older WebView fallback.
        for (const file of ["jbig2.wasm", "jbig2_nowasm_fallback.js", "LICENSE_JBIG2", "LICENSE_PDFJS_JBIG2"]) {
          this.emitFile({
            type: "asset",
            fileName: `assets/pdfjs-${pdfjsVersion}/${file}`,
            source: readFileSync(require.resolve(`pdfjs-dist/wasm/${file}`)),
          });
        }
      },
    }],
    build: {
      // Keep packaged fonts compatible with the WebView and web font-src 'self' policy.
      assetsInlineLimit: (filePath) => /\.woff2?$/i.test(filePath) ? false : undefined,
      rollupOptions: {
        output: {
          onlyExplicitManualChunks: true,
          // Load backup encryption with the app so the web backup remains usable after going offline.
          manualChunks: (id) => {
            if (id.endsWith("/src/backupCrypto.ts")) return "backupCrypto";
            if (id.endsWith("/worker/banks.js")) return "banks";
          },
        },
      },
    },
    worker: {
      format: "es",
      // PDF.js can import the worker module directly when a dedicated worker is unavailable.
      plugins: () => [{ name: "preserve-pdf-worker-export", options: (options) => ({ ...options, preserveEntrySignatures: "strict" }) }],
    },
    server: { watch: { ignored: ["**/output/**", "**/.tstexmpl/**", "**/android/**/build/**"] } },
  };
});
