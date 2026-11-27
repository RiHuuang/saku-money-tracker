import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ command, mode }) => {
  if (command === "build") {
    const apiUrl = process.env.VITE_SAKU_API_URL || loadEnv(mode, process.cwd(), "VITE_").VITE_SAKU_API_URL;
    const required = mode === "staging" ? "https://stage.sakumoney.my.id" : "https://app.sakumoney.my.id";
    if (apiUrl !== required) {
      throw new Error(`${mode === "staging" ? "Staging" : "Production"} build requires VITE_SAKU_API_URL=${required} (received ${apiUrl || "empty"})`);
    }
  }
  return {
    plugins: [react()],
    build: {
      // Keep packaged fonts compatible with the WebView and web font-src 'self' policy.
      assetsInlineLimit: (filePath) => /\.woff2?$/i.test(filePath) ? false : undefined,
      rollupOptions: {
        output: {
          onlyExplicitManualChunks: true,
          // Load backup encryption with the app so the web backup remains usable after going offline.
          manualChunks: (id) => id.endsWith("/src/backupCrypto.ts") ? "backupCrypto" : undefined,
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
