// The Node bundle embeds the QuickJS WebAssembly file as bytes (esbuild's `binary` loader, see
// build.mjs), so the runtime image needs no node_modules.
declare module '@jitl/quickjs-ng-wasmfile-release-sync/wasm' {
  const bytes: Uint8Array<ArrayBuffer>;
  export default bytes;
}
