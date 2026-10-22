// The wasm-bindgen glue built by scripts/build-deepfilter-wasm.sh (its API is scripts/deepfilter-wasm.rs).
export default function init(input?: string | URL | Request | BufferSource | WebAssembly.Module): Promise<unknown>
export function initSync(module: BufferSource | WebAssembly.Module): unknown
export function df_create(model_bytes: Uint8Array, atten_lim: number): number
export function df_destroy(st: number): void
export function df_get_frame_length(st: number): number
export function df_get_delay(st: number): number
export function df_set_atten_lim(st: number, lim_db: number): void
export function df_set_post_filter_beta(st: number, beta: number): void
export function df_process_frame(st: number, frame: Float32Array): number
