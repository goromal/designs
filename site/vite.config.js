import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Relative base so the site works under any GitHub Pages path (/designs/).
export default defineConfig({
  base: "./",
  plugins: [react()],
  build: { chunkSizeWarningLimit: 4096 },
});
