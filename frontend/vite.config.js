import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
      output: {
        // Recharts' barrel re-exports its own cartesian modules; keep all Recharts
        // modules in one async chunk and other dependencies in a shared vendor
        // chunk so the initial app load never has to fetch chart code.
        manualChunks(id) {
          const path = id.replace(/\\/g, "/");
          if (!path.includes("/node_modules/")) return;
          if (path.includes("/node_modules/recharts/")) return "recharts";
          return "vendor";
        },
      },
    },
  },
})
