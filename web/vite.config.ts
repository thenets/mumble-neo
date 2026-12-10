import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { uiBuildPlugin } from './build/uiBuild'
import { noticesPlugin } from './build/notices'

// The dev server proxies the HTTP API to a locally running mumble-neo server
// (HTTPS on :8443 with a self-signed certificate, hence secure: false). The
// WebTransport session itself is not proxied: the browser dials the URL from
// /api/v1/info directly over UDP. The WebSocket relay is, keeping the Host the
// browser dialled (it is signed into the handshake); the server must list this
// proxy (127.0.0.1) in -trusted-proxies to see the browser's address. Without
// a server, open the app with ?fake=1.
const server = 'https://127.0.0.1:8443'

// Vite refuses Hosts it does not know. To reach the dev server through a proxy
// or tunnel under another name, list the names in NEO_DEV_ALLOWED_HOSTS
// (comma-separated, e.g. voice.example.com).
function allowedHosts(mode: string): string[] {
  const list = loadEnv(mode, '.', 'NEO_').NEO_DEV_ALLOWED_HOSTS ?? ''
  return list.split(',').map((h) => h.trim()).filter(Boolean)
}

export default defineConfig(({ mode }) => ({
  // uiBuildPlugin: the build id the auto-update compares (web/build/uiBuild.ts).
  // noticesPlugin: THIRD_PARTY_NOTICES.txt beside index.html, and a check that
  // the bundle holds no npm package it leaves out (web/build/notices.ts).
  plugins: [react(), noticesPlugin(), uiBuildPlugin()],
  server: {
    host: '0.0.0.0',
    // `make web-dev` passes --port $(WEB_PORT) (5174); keep the default in step.
    port: 5174,
    allowedHosts: allowedHosts(mode),
    proxy: {
      '/api': { target: server, secure: false, changeOrigin: true },
      '/healthz': { target: server, secure: false, changeOrigin: true },
      '/neo/v1/ws': { target: server, ws: true, secure: false, xfwd: true },
    },
  },
  worker: {
    format: 'es',
    // The workers' bundles are checked too; the page's build emits the file.
    plugins: () => [noticesPlugin({ emit: false })],
  },
  build: {
    outDir: 'dist',
    // The frontend is embedded in the Go binary via go:embed, so relative asset
    // URLs keep it working no matter what path it is served from.
    assetsDir: 'assets',
    sourcemap: true,
  },
}))
