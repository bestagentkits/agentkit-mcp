import variant from '@jitl/quickjs-ng-wasmfile-release-sync';
import { newQuickJSWASMModuleFromVariant, newVariant, type QuickJSWASMModule } from 'quickjs-emscripten-core';

/**
 * Where the QuickJS WebAssembly module comes from (ADR 0042). A host that bundles the gateway
 * provides the compiled module: Cloudflare Workers forbids compiling WebAssembly from bytes at run
 * time, so the Worker imports the `.wasm` file as a module, and the Node bundle embeds its bytes.
 * Without a provider (tests, an unbundled Node process) the variant loads the file next to its own
 * package.
 */
export type QuickJSWasmProvider = () => Promise<WebAssembly.Module>;

let provider: QuickJSWasmProvider | undefined;
let compiled: Promise<WebAssembly.Module> | undefined;

/** Called once by a host entry point before it serves requests. */
export function provideQuickJSWasm(load: QuickJSWasmProvider): void {
  provider = load;
  compiled = undefined;
}

/**
 * A fresh QuickJS WebAssembly instance for one run. Every run gets its own linear memory, so no
 * state, heap content or interpreter defect of one run can reach another run in the same isolate;
 * the compiled module is shared, so a fresh instance costs only its instantiation.
 */
export async function freshQuickJS(): Promise<QuickJSWASMModule> {
  const wasmModule = await providedQuickJSWasm();
  if (!wasmModule) return newQuickJSWASMModuleFromVariant(variant);
  return newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmModule }));
}

/**
 * The compiled module from the host's provider, compiled once; undefined without a provider. The
 * Node worker-thread runtime hands it to each thread, so a thread never compiles it again.
 */
export function providedQuickJSWasm(): Promise<WebAssembly.Module | undefined> {
  if (!provider) return Promise.resolve(undefined);
  const load = provider;
  compiled ??= load().catch((error: unknown) => {
    compiled = undefined;
    throw error;
  });
  return compiled;
}
