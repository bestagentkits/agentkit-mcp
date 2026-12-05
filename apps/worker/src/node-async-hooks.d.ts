// The Worker compiles without Node's type definitions; `nodejs_compat` provides this module at
// runtime. Only the part of `AsyncLocalStorage` the adapter uses is declared.
declare module 'node:async_hooks' {
  export class AsyncLocalStorage<T> {
    run<R>(store: T, callback: () => R): R;
    getStore(): T | undefined;
  }
}
