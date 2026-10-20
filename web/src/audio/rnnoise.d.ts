// @jitsi/rnnoise-wasm ships no types. The worker tsconfig has no vite/client,
// so the ?url import of its .wasm is declared here too.

declare module '@jitsi/rnnoise-wasm/dist/rnnoise.js' {
  const createRNNWasmModule: (o?: { locateFile?: (path: string) => string }) => Promise<unknown>
  export default createRNNWasmModule
}

declare module '@jitsi/rnnoise-wasm/dist/rnnoise.wasm?url' {
  const url: string
  export default url
}
