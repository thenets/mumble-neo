import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { uiBuildPlugin } from './build/uiBuild'

// The dev server proxies the HTTP API to a locally running mumble-neo server
// (HTTPS on :8443 with a self-signed certificate, hence secure: false). The
// WebTransport session itself is not proxied: the browser dials the URL from
// /api/v1/info directly over UDP. The WebSocket relay is, keeping the Host the
// browser dialled (it is signed into the handshake); the server must list this
// proxy (127.0.0.1) in -trusted-proxies to see the browser's address. Without
// a server, open the app with ?fake=1.
const server = 'https://127.0.0.1:8443'

export default defineConfig({
  // uiBuildPlugin: the build id the auto-update compares (web/build/uiBuild.ts).
  plugins: [react(), uiBuildPlugin()],
  server: {
    host: '0.0.0.0',
    // `make web-dev` passes --port $(WEB_PORT) (5174); keep the default in step.
    port: 5174,
    // The dev server can be reached through a proxy or tunnel as voice.example.com
    // (a tunnel to 127.0.0.1:5174); Vite refuses Hosts it
    // does not know unless they are allow-listed here.
    allowedHosts: ['voice.example.com'],
    proxy: {
      '/api': { target: server, secure: false, changeOrigin: true },
      '/healthz': { target: server, secure: false, changeOrigin: true },
      '/neo/v1/ws': { target: server, ws: true, secure: false, xfwd: true },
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
