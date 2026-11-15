import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  // Served by the same CloudFront distribution as the listing, under /viewer/
  // (see README.md "PDFビューア").
  base: "/viewer/",
  build: {
    // Built into web/viewer/ so the existing web/ BucketDeployment uploads it
    // (and its CloudFront invalidation paths pick it up) with no extra
    // deployment of its own. web/viewer/ is gitignored build output.
    // (Resolved relative to this directory, i.e. the project root.)
    outDir: "../web/viewer",
    // outDir is outside this project's root, which Vite refuses to empty
    // unless told to - without this, stale hashed assets from earlier builds
    // would pile up and get deployed too.
    emptyOutDir: true,
    // (rolldownOptions, not the rollupOptions alias: Vite 8 bundles with
    // Rolldown, and cdk/test checks that no .mjs ends up in web/viewer/.)
    rolldownOptions: {
      output: {
        // PDF.js's worker is bundled as pdf.worker.min-<hash>.mjs and loaded
        // as a module Worker, which browsers refuse unless it's served with a
        // JavaScript MIME type. BucketDeployment guesses Content-Type from the
        // extension, and .mjs isn't reliably known there (unlike .js), so
        // emit it as .js.
        assetFileNames: (assetInfo) =>
          assetInfo.names.some((name) => name.endsWith(".mjs"))
            ? "assets/[name]-[hash].js"
            : "assets/[name]-[hash][extname]",
      },
    },
  },
  server: {
    // devcontainer 内から起動してもホストのブラウザで開けるようにする
    host: true,
    port: 5173,
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
  },
});
