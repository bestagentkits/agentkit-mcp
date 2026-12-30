import {
  CONTRACT_LIMITS,
  type Result,
  type RunAccess,
  type RunInput,
  type RunPrincipal,
  type RunRequest,
  refuse,
} from '@agentkit-mcp/swarm';
import type { ContentStore } from './artifacts.js';

const KEY = 'inputs';
/** How long a file waits for the run that names it. */
const UNUSED_INPUT_MS = 3_600_000;

interface Kept {
  principal: RunPrincipal;
  /** Set until a run names the files. From then on they end with the run. */
  expiresAt: number | null;
  files: RunInput[];
}

/**
 * The files an owner attached to one run. No method pauses between a check and what it stores, so
 * neither a second upload nor the submission can come between.
 */
export class InputStore {
  private readonly kv: SyncKvStorage;
  private readonly content: ContentStore;

  constructor(kv: SyncKvStorage, content: ContentStore) {
    this.kv = kv;
    this.content = content;
  }

  /** Store a file whose bytes were already checked against its description. */
  put(principal: RunPrincipal, input: RunInput, bytes: Uint8Array, hasRun: boolean): Result<object> {
    const kept = this.kept();
    if (kept && !isSame(kept.principal, principal)) return refuse('not_found', 'No such run');
    const files = kept?.files ?? [];
    const known = files.find(({ id }) => id === input.id);
    if (known && !isEqual(known, input)) {
      return refuse('idempotency_conflict', 'Another file was sent under this id');
    }
    if (hasRun) return known ? { ok: true } : refuse('state_conflict', 'The run was already submitted');
    if (!known) {
      if (files.length >= CONTRACT_LIMITS.inputs) {
        return refuse('invalid_request', `A run takes ${CONTRACT_LIMITS.inputs} files at most`);
      }
      const total = files.reduce((sum, file) => sum + file.bytes, input.bytes);
      if (input.bytes > CONTRACT_LIMITS.inputBytes || total > CONTRACT_LIMITS.inputTotalBytes) {
        return refuse('invalid_request', 'The attached files are too large');
      }
      this.content.put(contentId(input), bytes);
    }
    const expiresAt = Date.now() + UNUSED_INPUT_MS;
    this.kv.put(KEY, { principal, expiresAt, files: known ? files : [...files, input] } satisfies Kept);
    return { ok: true };
  }

  /** Whether every file the run names is here, sent by the same principal. */
  check({ principal, inputs = [] }: RunRequest): Result<object> {
    const kept = this.kept();
    for (const input of inputs) {
      const known = kept && isSame(kept.principal, principal) && kept.files.find(({ id }) => id === input.id);
      if (!known || !isEqual(known, input)) {
        return refuse('invalid_request', `inputs: the file ${input.id} was not received`);
      }
    }
    return { ok: true };
  }

  /** The run is there, so its files stay as long as it does. */
  attach(): void {
    const kept = this.kept();
    if (kept) this.kv.put(KEY, { ...kept, expiresAt: null } satisfies Kept);
  }

  /** When files that no run named have to go, or null. */
  expiry(): number | null {
    return this.kept()?.expiresAt ?? null;
  }

  /** False when somebody else sent the files that are here. */
  permits(access: RunAccess): boolean {
    const kept = this.kept();
    if (!kept) return true;
    return access.as === 'owner' ? access.owner === kept.principal.owner : isSame(access.principal, kept.principal);
  }

  read(input: RunInput): Promise<Uint8Array | null> {
    return this.content.get(contentId(input), input.sha256);
  }

  /** Forget the names. The bytes go with the rest of the content. */
  clear(): void {
    this.kv.delete(KEY);
  }

  private kept(): Kept | undefined {
    return this.kv.get<Kept>(KEY);
  }
}

const contentId = ({ id }: RunInput) => `input.${id}`;

const isSame = (a: RunPrincipal, b: RunPrincipal) =>
  a.owner === b.owner && a.clientId === b.clientId && a.grantId === b.grantId;

const isEqual = (a: RunInput, b: RunInput) =>
  a.name === b.name &&
  a.mediaType === b.mediaType &&
  a.bytes === b.bytes &&
  a.sha256 === b.sha256 &&
  a.kind === b.kind &&
  JSON.stringify(a.source) === JSON.stringify(b.source) &&
  a.description === b.description;
