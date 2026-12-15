# Rust and TypeScript encrypted voice interoperability

Build the Go server with the current web client, install Playwright's Chromium, and run the suite from the repository root.

```sh
make server
cd web && npx playwright install chromium && cd ..
core/interop/web/run.sh
```

The suite uses the regular browser harness and serves the current TypeScript application from a fresh, local Go server. It tests Chromium over QUIC with Rust on the WebSocket relay, then Chromium on the relay with Rust over QUIC. Each pair exchanges authenticated voice in both directions. It attributes the browser's decoded audio to the Rust session, measures the browser microphone fixture in audio decrypted by Rust, and checks the server capture for ciphertext from both senders.

On Linux, install Playwright's browser dependencies with `npx playwright install --with-deps chromium` if they are absent. To isolate the Rust build, set `CARGO_TARGET_DIR` before running the script.
