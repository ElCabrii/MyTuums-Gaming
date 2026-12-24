import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vitest/config";

// Vite builds only what a browser downloads. Wrangler bundles the Worker, which
// reads the hashed file names from dist/manifest.json.
export default defineConfig({
  plugins: [tailwindcss()],
  build: {
    manifest: "manifest.json",
    // The CSP allows no data: font, so nothing may be inlined.
    assetsInlineLimit: 0,
    // theme.js loads as a classic script, so it must stay free of module syntax.
    modulePreload: false,
    rolldownOptions: { input: ["client/theme.ts", "client/styles.css"] },
  },
  test: { include: ["tests/**/*.test.ts"], silent: "passed-only" },
});
