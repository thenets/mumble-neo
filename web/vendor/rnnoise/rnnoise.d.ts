// The Emscripten loader built by scripts/build-rnnoise-wasm.sh.
declare const createRnnoiseModule: (o?: { locateFile?: (path: string) => string }) => Promise<unknown>
export default createRnnoiseModule
