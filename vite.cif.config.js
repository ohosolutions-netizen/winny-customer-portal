import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { viteSingleFile } from "vite-plugin-singlefile";

// External CIF widget: same single-file build as the portal (see vite.config.js).
export default defineConfig({
  root: "cif-external",
  base: "./",
  plugins: [react(), viteSingleFile()],
  build: { outDir: "../dist-cif", emptyOutDir: true, assetsInlineLimit: 100000000, cssCodeSplit: false }
});
