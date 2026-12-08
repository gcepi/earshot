import { defineConfig } from "vite";
import manifest from "./app.json";

// Relative asset paths so the packed .ehpk loads from the Even app's WebView.
export default defineConfig({
  base: "./",
  // Render the manifest version before the phone connects to the glasses.
  plugins: [{
    name: "earshot-installed-version",
    transformIndexHtml(html) {
      return html.replace("%EARSHOT_VERSION%", manifest.version);
    },
  }],
  build: { target: "es2020", outDir: "dist", emptyOutDir: true },
});
