// Wrangler bundles a `.wasm` import as a compiled WebAssembly module (its default `CompiledWasm`
// rule); Workers forbids compiling WebAssembly from bytes at run time.
declare module '@jitl/quickjs-ng-wasmfile-release-sync/wasm' {
  const module: WebAssembly.Module;
  export default module;
}
