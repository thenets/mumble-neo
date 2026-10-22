// The worker tsconfig has no vite/client, so the ?url imports of the vendored
// .wasm files (web/vendor/) and the DeepFilterNet model are declared here too.

declare module '*.wasm?url' {
  const url: string
  export default url
}

declare module '*.bin?url' {
  const url: string
  export default url
}
