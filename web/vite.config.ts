import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// The dev server proxies the API to the gateway so the frontend can run from a
// separate origin in development without CORS or mixed-content problems.
const gateway = 'http://127.0.0.1:8080'

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/ws': { target: gateway, ws: true },
      '/healthz': { target: gateway },
    },
  },
  build: {
    outDir: 'dist',
    // The frontend is embedded in the Go binary via go:embed, so relative asset
    // URLs keep it working no matter what path it is served from.
    assetsDir: 'assets',
    sourcemap: true,
  },
})
