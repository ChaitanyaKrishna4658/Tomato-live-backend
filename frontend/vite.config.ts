import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  base: "/app/",
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      "/api": "https://tomato-live-backend-production-1282d3ea.up.railway.app",
      "/health": "https://tomato-live-backend-production-1282d3ea.up.railway.app",
    },
  },
});
