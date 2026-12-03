/**
 * SkillX source errors. Contract codes follow the SkillX source contract (sections 3 and 7): every
 * verification failure is `source.untrusted` except `identity.*` and `tree.*`, which pass through.
 */
export type SkillxContractCode =
  | 'source.unauthorized'
  | 'source.not_found'
  | 'source.no_stable_release'
  | 'source.revoked'
  | 'source.offline'
  | 'source.untrusted'
  | 'source.unsupported'
  | `identity.${string}`
  | `tree.${string}`;

/** A classified SkillX source failure. `message` never carries a credential. */
export class SkillxError extends Error {
  override name = 'SkillxError';
  readonly code: SkillxContractCode;
  /** True only for `source.offline`: the one outcome that may fall back to verified cached content. */
  readonly fallback: boolean;
  /** Seconds the server asked to wait, when a retry hint was honored or exceeded the cap. */
  readonly retryAfter: string | undefined;

  constructor(code: SkillxContractCode, message: string, options: { cause?: unknown; retryAfter?: string } = {}) {
    super(`${code}: ${message}`, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.fallback = code === 'source.offline';
    this.retryAfter = options.retryAfter;
  }
}

/**
 * A manifest or status verification failure. `reason` is the SkillX verifier reason the conformance
 * vectors name (`release.non_canonical`, `pattern`, `signature.mismatch`, `tree.unsafe_path`, ...).
 */
export class SkillxVerifyError extends SkillxError {
  override name = 'SkillxVerifyError';
  readonly reason: string;
  readonly field: string;

  constructor(reason: string, field: string, detail: string) {
    super(contractCodeOf(reason), `${reason}${field ? ` at ${field}` : ''}: ${detail}`);
    this.reason = reason;
    this.field = field;
  }
}

function contractCodeOf(reason: string): SkillxContractCode {
  if (reason.startsWith('identity.')) return reason as `identity.${string}`;
  if (reason.startsWith('tree.')) return reason as `tree.${string}`;
  return 'source.untrusted';
}

export function verifyFail(reason: string, field: string, detail: string): SkillxVerifyError {
  return new SkillxVerifyError(reason, field, detail);
}
