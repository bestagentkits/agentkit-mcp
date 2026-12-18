/**
 * The prelude every Code Mode run evaluates before the caller's code (ADR 0042). It installs the
 * broker SDK (`tools`, `call`, `console`, `ToolError`), removes the host bridge from the global
 * object, and meters the built-ins whose single call does work proportional to its input.
 *
 * Why the metering: QuickJS calls its interrupt handler only about every 10,000 interpreter polls,
 * and never inside one native call. A loop whose body is one expensive built-in call
 * (`JSON.stringify` of a large graph, `replaceAll` on a long string, a default `sort`) would run
 * thousands of such calls between two checks, past the tick budget and the deadline. Each metered
 * built-in is wrapped in a function that charges the run by the size of its receiver, its arguments
 * and its result, in the same unit as interrupt ticks, and stops the run once the budget is spent.
 * The wrapper is a script function, so calling it is also an interpreter poll.
 *
 * The bound this gives is approximate: one native call still runs to completion (bounded by the
 * run's memory limit, since its input and output live in the run's heap), and built-ins not listed
 * here (spread of a huge array, `Map` and `Set` construction from a huge iterable, `Object.assign`
 * of a huge object) are not charged. On Node the worker-thread runtime adds the hard bound: the
 * thread is terminated at the deadline whatever runs inside it.
 */

/** Characters of the JSON text of one call's arguments, or of its options, the code may send. */
export const MAX_CALL_ARGUMENT_CHARS = 256 * 1024;

/** Charged work units that cost one interrupt tick. */
export const WORK_UNITS_PER_TICK = 16 * 1024;

/**
 * Cost per character or element, per metered built-in, calibrated against QuickJS on a current
 * server core so a tick of charged work takes about as long as a tick of interpreted code (about a
 * third of a millisecond): JSON text is produced and parsed about four times slower per character
 * than a string is copied, and pattern replacement and splitting about twice. A sort is
 * charged `2 * n * log2(n)` before it starts, since it compares about log2(n) times per element.
 */
const JSON_WEIGHT = 4;
const PATTERN_WEIGHT = 2;
/** Marks the sorts in a weight table: charged by n log n, see above. */
const SORT = -1;

const STRING_CHEAP = ['constructor', 'at', 'charAt', 'charCodeAt', 'codePointAt', 'toString', 'valueOf', 'length'];
const ARRAY_CHEAP = ['constructor', 'at', 'push', 'pop', 'keys', 'values', 'entries'];
const TYPED_CHEAP = ['constructor', 'at', 'subarray', 'keys', 'values', 'entries'];

export const PRELUDE = `(() => {
  'use strict';
  const host = globalThis.__akHost;
  delete globalThis.__akHost;
  delete globalThis.performance;
  const apply = Reflect.apply;
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  const defineProperty = Object.defineProperty;
  const describe = Object.getOwnPropertyDescriptor;
  const ownKeys = Reflect.ownKeys;
  const isArray = Array.isArray;
  const isView = ArrayBuffer.isView;
  const floor = Math.floor;
  const log2 = Math.log2;
  const SORT = ${SORT};
  const MAX_CALL_CHARS = ${MAX_CALL_ARGUMENT_CHARS};
  const UNIT = ${WORK_UNITS_PER_TICK};
  let pending = 0;
  // Charges work units; once the host says the budget is spent, the interrupt handler stops the run
  // at its next poll, which the empty loop reaches at once and which the code cannot catch.
  const charge = (units) => {
    pending += units;
    if (pending < UNIT) return;
    const ticks = floor(pending / UNIT);
    pending -= ticks * UNIT;
    if (host.charge(ticks)) for (;;) {}
  };
  const sizeOf = (value) => {
    if (typeof value === 'string') return value.length;
    if (isArray(value)) return value.length >>> 0;
    if (isView(value)) return value.byteLength;
    return 0;
  };
  // Wraps the configurable function properties of owner, except the names in skip; symbol keys only
  // where they name a protocol of real work (the RegExp methods behind match, replace and split).
  const meter = (owner, skip, weights, symbols) => {
    for (const key of ownKeys(owner)) {
      if (typeof key === 'string' ? skip.includes(key) : !symbols) continue;
      const descriptor = describe(owner, key);
      if (!descriptor || !descriptor.configurable || typeof descriptor.value !== 'function') continue;
      const original = descriptor.value;
      const weight = typeof key === 'string' && typeof weights[key] === 'number' ? weights[key] : 1;
      const metered = {
        [key](...args) {
          let units = sizeOf(this);
          for (let i = 0; i < args.length; i++) units += sizeOf(args[i]);
          if (weight === SORT) {
            charge(units * 2 * (units > 2 ? log2(units) : 1));
            return apply(original, this, args);
          }
          charge(units * weight);
          const result = apply(original, this, args);
          charge(sizeOf(result) * weight);
          return result;
        },
      }[key];
      defineProperty(metered, 'length', { value: original.length, configurable: true });
      defineProperty(owner, key, { ...descriptor, value: metered });
    }
  };
  const HEAVY = ${JSON_WEIGHT};
  const PATTERN = ${PATTERN_WEIGHT};
  const patterns = { replace: PATTERN, replaceAll: PATTERN, split: PATTERN, match: PATTERN, matchAll: PATTERN, search: PATTERN };
  meter(String.prototype, ${JSON.stringify(STRING_CHEAP)}, patterns);
  meter(Array.prototype, ${JSON.stringify(ARRAY_CHEAP)}, { sort: SORT, toSorted: SORT });
  meter(Object.getPrototypeOf(Uint8Array.prototype), ${JSON.stringify(TYPED_CHEAP)}, { sort: SORT, toSorted: SORT });
  meter(RegExp.prototype, ['constructor', 'toString', 'compile'], { exec: PATTERN }, true);
  meter(JSON, [], { parse: HEAVY, stringify: HEAVY });
  meter(String, ['prototype'], {});
  meter(Array, ['prototype', 'isArray'], {});
  meter(Object, ['prototype', 'getPrototypeOf', 'setPrototypeOf', 'defineProperty', 'getOwnPropertyDescriptor', 'is', 'isExtensible', 'isFrozen', 'isSealed', 'preventExtensions', 'hasOwn', 'create'], {});
  meter(Function.prototype, ['constructor', 'call', 'bind', 'toString'], {});
  meter(Reflect, ['get', 'set', 'has', 'defineProperty', 'deleteProperty', 'getPrototypeOf', 'setPrototypeOf', 'getOwnPropertyDescriptor', 'isExtensible', 'preventExtensions'], {});

  class ToolError extends Error {
    constructor(error) {
      super(String(error.message));
      this.name = 'ToolError';
      this.code = String(error.code);
      this.retryable = error.retryable === true;
      if (error.remediation !== undefined) this.remediation = String(error.remediation);
      if (error.result !== undefined) this.result = error.result;
    }
  }
  const tooLarge = (what) =>
    new ToolError({
      code: 'arguments_too_large',
      message: 'The ' + what + ' of a tool call are larger than ' + MAX_CALL_CHARS + ' characters of JSON',
      remediation: 'Send less per call: split the data over several calls, or let the tool page or filter it.',
      retryable: false,
    });
  // Stringifies with a running size estimate, so a value whose JSON would be far larger than the
  // cap (shared references expand once per reference) is refused early instead of being built.
  const encode = (value, what) => {
    let left = MAX_CALL_CHARS;
    const text = stringify(value, function (key, item) {
      left -= key.length + (typeof item === 'string' ? item.length : 4) + 2;
      if (left < 0) throw tooLarge(what);
      return item;
    });
    if (text !== undefined && text.length > MAX_CALL_CHARS) throw tooLarge(what);
    return text;
  };
  const call = async (server, tool, args, options) => {
    if (typeof server !== 'string' || typeof tool !== 'string') {
      throw new TypeError('call(server, tool, args) needs a server name and a tool name');
    }
    const encoded = encode(args === undefined ? {} : args, 'arguments');
    const settings = options === undefined ? '{}' : encode(options, 'options');
    const answer = parse(await host.call(server, tool, encoded, settings));
    if (answer.ok) return answer.value;
    throw new ToolError(answer.error);
  };
  // 'then' is never a tool or a server: awaiting a proxy must not look like a thenable and call it.
  const named = (server) =>
    new Proxy({}, {
      get: (_, tool) =>
        typeof tool === 'string' && tool !== 'then' ? (args, options) => call(server, tool, args, options) : undefined,
    });
  const tools = new Proxy({}, {
    get: (_, server) => (typeof server === 'string' && server !== 'then' ? named(server) : undefined),
  });
  const format = (value) => {
    if (typeof value === 'string') return value;
    try {
      const text = stringify(value);
      if (text === undefined) return String(value);
      charge(text.length * HEAVY);
      return text;
    } catch {
      return String(value);
    }
  };
  const logger = (level) => (...values) => host.log(level, values.map(format).join(' '));
  const define = (name, value) =>
    defineProperty(globalThis, name, { value, writable: false, configurable: false, enumerable: false });
  define('call', call);
  define('tools', tools);
  define('ToolError', ToolError);
  define('console', Object.freeze({
    log: logger('log'), info: logger('info'), warn: logger('warn'), error: logger('error'), debug: logger('debug'),
  }));
  define('__akResult', (value) => {
    const text = stringify(value === undefined ? null : value);
    return text === undefined ? 'null' : text;
  });
})();`;
