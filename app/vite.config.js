import { defineConfig } from "vite";

// Relative asset paths so the packed .ehpk loads from the Even app's WebView.
export default defineConfig({
  base: "./",
  build: { target: "es2020", outDir: "dist", emptyOutDir: true },
});
