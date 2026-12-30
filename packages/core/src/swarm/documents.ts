import {
  DOCUMENTS,
  type DocumentGrant,
  type DocumentReader,
  type DocumentSource,
  DocumentType,
  documentModel,
  ExtractionSchema,
} from '@agentkit-mcp/swarm';
import type { ArtifactRecord } from '../artifacts/artifact-store.js';
import { inspectContent } from '../artifacts/content-inspection.js';
import { holdsObviousSecret } from '../audit/audit.js';
import { canonicalJson } from '../policy/canonical-json.js';
import type { SqlDatabase } from '../store/sql.js';
import { createSwarmStore } from './store.js';

type Original = Pick<ArtifactRecord, 'id' | 'size' | 'mimeType' | 'sha256' | 'expiresAt' | 'origin' | 'status'>;

async function digest(bytes: Uint8Array) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function originalMatches(record: Original | undefined, source: DocumentSource, now: number) {
  return (
    record?.status === 'ready' &&
    record.origin === 'upload' &&
    record.id === source.artifactId &&
    record.size === source.bytes &&
    record.mimeType === source.mediaType &&
    record.sha256 === source.sha256 &&
    record.expiresAt >= source.expiresAt &&
    source.expiresAt > now
  );
}

/** Run once for approval metadata, then recheck the approved extraction before moving any text. */
export async function documentTranscript(reader: DocumentReader, record: Original, bytes: Uint8Array) {
  const type = DocumentType.safeParse(record.mimeType);
  if (
    !type.success ||
    record.origin !== 'upload' ||
    record.status !== 'ready' ||
    bytes.length !== record.size ||
    !bytes.length ||
    bytes.length > DOCUMENTS.bytes ||
    inspectContent(bytes, type.data).verdict !== 'accept' ||
    (await digest(bytes)) !== record.sha256
  )
    return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      reader.extract(type.data, bytes),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), DOCUMENTS.timeoutMs);
      }),
    ]);
    const parsed = ExtractionSchema.safeParse(result);
    if (!parsed.success || parsed.data.mediaType !== type.data || !parsed.data.pages.some((p) => p.trim())) return null;
    // JSON escapes for newlines and tabs can hide the word boundary before a credential.
    if (parsed.data.pages.some(holdsObviousSecret)) return null;
    const pdf = type.data === 'application/pdf';
    const content = parsed.data.pages
      .map((page, n) => JSON.stringify({ [pdf ? 'page' : 'screenshot']: n + 1, text: page }))
      .join('\n');
    const transcript = new TextEncoder().encode(content);
    if (transcript.byteLength > DOCUMENTS.transcriptBytes || holdsObviousSecret(content)) return null;
    const source: Omit<DocumentSource, 'owner' | 'runId'> = {
      version: DOCUMENTS.version,
      artifactId: record.id,
      sha256: record.sha256,
      mediaType: type.data,
      bytes: record.size,
      retention: 'run',
      expiresAt: record.expiresAt,
      privacy: 'standard',
      method: pdf ? 'pdf-text' : 'screenshot-ocr',
      pages: parsed.data.pages.length,
      chargeMicros: 0,
    };
    return { source, transcript, sha256: await digest(transcript) };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Called only by the runtime's private binding. Authorize against the stored run, never a caller's file list. */
export async function swarmDocuments(
  db: SqlDatabase,
  grant: DocumentGrant,
  now = Date.now(),
): Promise<boolean | 'paused'> {
  try {
    const { run, paused } = await createSwarmStore(db).documentAccess(grant.owner, grant.runId, now);
    // A pause may be temporary. Older peers only understand a boolean refusal.
    if (paused && grant.reportPause) return 'paused';
    if (
      !run ||
      !['running', 'starting'].includes(run.phase) ||
      run.ending ||
      run.ownerPaused ||
      run.contentState !== 'open' ||
      run.submittedAt === null ||
      run.deadlineAt <= now ||
      run.request.privacy !== 'standard' ||
      run.request.profile !== 'coding' ||
      !documentModel(run.request.model) ||
      canonicalJson(run.request.model) !== canonicalJson(grant.model)
    )
      return false;
    const all = (run.request.inputs ?? []).flatMap(({ id, sha256, source }) =>
      source ? [{ id, sha256, source }] : [],
    );
    if (!all.length || canonicalJson(all) !== canonicalJson(grant.inputs)) return false;
    return all.every(({ source }) => source.owner === run.owner && source.runId === run.id);
  } catch {
    return false;
  }
}
