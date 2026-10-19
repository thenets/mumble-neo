import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// The dev server proxies the HTTP API to a locally running mumble-neo server
// (HTTPS on :8443 with a self-signed certificate, hence secure: false). The
// WebTransport session itself is not proxied: the browser dials the URL from
// /api/v1/info directly over UDP. Without a server, open the app with ?fake=1.
const server = 'https://127.0.0.1:8443'

export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    // `make web-dev` passes --port $(WEB_PORT) (5174); keep the default in step.
    port: 5174,
    proxy: {
      '/api': { target: server, secure: false, changeOrigin: true },
      '/healthz': { target: server, secure: false, changeOrigin: true },
    },
  },
  worker: {
    format: 'es',
  },
  build: {
    outDir: 'dist',
    // The frontend is embedded in the Go binary via go:embed, so relative asset
    // URLs keep it working no matter what path it is served from.
    assetsDir: 'assets',
    sourcemap: true,
  },
})
