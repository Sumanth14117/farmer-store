import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  // One local origin for the browser, the API and the OAuth callback: 127.0.0.1.
  // Vite's default "localhost" binds only IPv6 (::1) on some systems, which makes
  // http://127.0.0.1:5173 refuse connections.
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
  },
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
