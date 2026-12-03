/** Strict member readers shared by the manifest and status decoders. Reasons match the SkillX vectors. */
import type { JsonObject, JsonValue } from './canonical-json.js';
import { verifyFail } from './errors.js';

export const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
export const FILE_HASH_PATTERN = /^[0-9a-f]{64}$/;
export const COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** SkillX RELEASE_KEY_ID_PATTERN. */
export const KEY_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/;
/** SkillX RELEASE_SIGNATURE_PATTERN: padded base64 of 64 bytes with zero unused bits. */
export const SIGNATURE_PATTERN = /^[A-Za-z0-9+/]{85}[AQgw]==$/;
export const LABEL_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const TIMESTAMP_PATTERN = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})Z$/;
const SEMVER_IDENT = '(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)';
/** SemVer 2.0.0 without build metadata. */
const SEMVER_PATTERN = new RegExp(
  `^(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)(?:-${SEMVER_IDENT}(?:\\.${SEMVER_IDENT})*)?$`,
);
export const MAX_VERSION_LENGTH = 128;

export function isValidVersion(version: string): boolean {
  return version.length <= MAX_VERSION_LENGTH && SEMVER_PATTERN.test(version);
}

export function fieldPath(parent: string, name: string): string {
  return parent ? `${parent}.${name}` : name;
}

export function isObject(value: JsonValue | undefined): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Refuse a member outside the closed set (`unknown_field`, exact bytes), then a missing one (`required`). */
export function checkMembers(obj: JsonObject, parent: string, required: readonly string[], optional: string[] = []) {
  for (const name of Object.keys(obj).sort()) {
    if (!required.includes(name) && !optional.includes(name)) {
      throw verifyFail('unknown_field', fieldPath(parent, name), 'unknown member');
    }
  }
  for (const name of required) {
    if (!Object.hasOwn(obj, name)) throw verifyFail('required', fieldPath(parent, name), 'missing member');
  }
}

export function stringMember(obj: JsonObject, parent: string, name: string): string {
  const v = obj[name];
  if (typeof v !== 'string') throw verifyFail('type', fieldPath(parent, name), 'not a string');
  return v;
}

export function patternMember(obj: JsonObject, parent: string, name: string, pattern: RegExp): string {
  const s = stringMember(obj, parent, name);
  if (!pattern.test(s)) throw verifyFail('pattern', fieldPath(parent, name), `${JSON.stringify(s)} does not match`);
  return s;
}

/** A non-negative safe integer. */
export function intMember(obj: JsonObject, parent: string, name: string): number {
  const v = obj[name];
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
    throw verifyFail('type', fieldPath(parent, name), 'not a non-negative safe integer');
  }
  return v;
}

export function objectMember(obj: JsonObject, parent: string, name: string): JsonObject {
  const v = obj[name];
  if (!isObject(v)) throw verifyFail('type', fieldPath(parent, name), 'not an object');
  return v;
}

export function arrayMember(obj: JsonObject, parent: string, name: string): JsonValue[] {
  const v = obj[name];
  if (!Array.isArray(v)) throw verifyFail('type', fieldPath(parent, name), 'not an array');
  return v;
}

/** Milliseconds of a strict `YYYY-MM-DDTHH:MM:SSZ` timestamp, or undefined for an impossible date. */
export function parseTimestamp(s: string): number | undefined {
  const m = TIMESTAMP_PATTERN.exec(s);
  if (!m) return undefined;
  const [y, mo, d, h, mi, se] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  const ms = Date.UTC(y, mo - 1, d, h, mi, se);
  const t = new Date(ms);
  const roundTrips =
    t.getUTCFullYear() === y &&
    t.getUTCMonth() === mo - 1 &&
    t.getUTCDate() === d &&
    t.getUTCHours() === h &&
    t.getUTCMinutes() === mi &&
    t.getUTCSeconds() === se;
  return roundTrips ? ms : undefined;
}

export function timestampMember(obj: JsonObject, parent: string, name: string): number {
  const s = stringMember(obj, parent, name);
  const ms = parseTimestamp(s);
  if (ms === undefined) throw verifyFail('format', fieldPath(parent, name), `${JSON.stringify(s)} is not a UTC time`);
  return ms;
}
