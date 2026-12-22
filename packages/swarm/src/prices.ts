/**
 * The price list a run is charged by for DeepSeek models, named after the day its prices were read.
 * The gateway puts it into the terms a person approves and the runtime refuses any other, so both
 * import it from here. New prices get a new version.
 */
export const DEEPSEEK_PRICE_VERSION = '2026-12-22';
