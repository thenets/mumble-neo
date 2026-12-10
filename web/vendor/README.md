# Vendored WebAssembly

Built from source by the scripts named below and committed, so the web build
needs neither Emscripten nor Rust. Rebuild only to change a version or flag;
each script pins its source and toolchain image and needs docker.

| Directory | What | Source | License | Rebuild |
|---|---|---|---|---|
| `rnnoise/` | RNNoise 0.2, the 2024 model compiled in (1.5 MB `.wasm`) | [xiph/rnnoise](https://github.com/xiph/rnnoise) v0.2 release tarball | BSD-3-Clause (`COPYING`) | `make wasm-rnnoise` |
| `deepfilter/` | DeepFilterNet 3's libDF (`df.js`, `df_bg.wasm`) and its model, `DeepFilterNet3_onnx.tar.gz.bin` (the `.tar.gz`, renamed so no server sends it gzip-encoded) | [Rikorose/DeepFilterNet](https://github.com/Rikorose/DeepFilterNet) at the pinned commit; the JS API is `scripts/deepfilter-wasm.rs` | MIT or Apache-2.0 (`LICENSE-*`); the Rust crates compiled into `df_bg.wasm` under their own, in `CRATES-LICENSES.txt` | `make wasm-deepfilter` |

Every directory here must be listed in `licenses/THIRD_PARTY.json`, so its
licence reaches the notices the server serves (`make notices`,
[docs/licensing.md](../../docs/licensing.md)).

`web/src/audio/denoise.ts` and `web/src/audio/deepfilter.ts` load them in the
engine worker (RNNoise also once per remote voice, for automatic playback:
`web/src/audio/outputAuto.ts`); the `.d.ts` files beside each loader describe the parts they use.

## Fonts

| Directory | What | Source | License |
|---|---|---|---|
| `open-sans/` | Open Sans 400, 400 italic, 600, 700, Latin and Latin Extended `.woff2`: the Vista UI's stand-in for Segoe UI where it is not installed | `@fontsource/open-sans` 5.3.0 (`files/`), copied as is | SIL OFL 1.1 (`OFL.txt`) |

`web/src/vista/fonts.css` declares them; Vite emits them as assets, so the
page loads no font from a CDN (the server's CSP allows fonts from 'self' only).
