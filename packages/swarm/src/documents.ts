import * as z from 'zod/v4';

/** Only a derived, credential-screened UTF-8 transcript crosses the runtime boundary. */
export const DOCUMENTS = {
  version: 'text-v1',
  bytes: 10 * 1024 * 1024,
  totalBytes: 20 * 1024 * 1024,
  pages: 20,
  pixels: 12_000_000,
  transcriptBytes: 256 * 1024,
  timeoutMs: 15_000,
} as const;
export const DocumentType = z.enum(['application/pdf', 'image/png', 'image/jpeg']);
export type DocumentType = z.infer<typeof DocumentType>;
export const DocumentSourceSchema = z
  .strictObject({
    version: z.literal(DOCUMENTS.version),
    owner: z.string().min(1).max(512),
    runId: z.string().min(1).max(128),
    artifactId: z.string().min(1).max(64),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    mediaType: DocumentType,
    bytes: z.int().positive().max(DOCUMENTS.bytes),
    retention: z.literal('run'),
    expiresAt: z.int().positive(),
    privacy: z.literal('standard'),
    pages: z.int().min(1).max(DOCUMENTS.pages),
    method: z.enum(['pdf-text', 'screenshot-ocr']),
    // v1 has no paid extraction provider. The resulting text is metered by the regular model gate.
    chargeMicros: z.literal(0),
  })
  .refine((s) =>
    s.mediaType === 'application/pdf' ? s.method === 'pdf-text' : s.method === 'screenshot-ocr' && s.pages === 1,
  );
export type DocumentSource = z.infer<typeof DocumentSourceSchema>;
export type DocumentGrant = {
  /** Opt into a temporary refusal while gateway and coordinator converge on pause or resume. */
  reportPause?: true;
  owner: string;
  runId: string;
  model: { provider: string; model: string; credentialId?: string | undefined };
  inputs: { id: string; sha256: string; source: DocumentSource }[];
};
export function documentModel(model: DocumentGrant['model']) {
  return (
    (model.provider === 'deepseek' && model.model === 'deepseek-flash') ||
    (model.provider === 'opencode-go' && model.model === 'deepseek-v4.1-flash') ||
    (model.provider === 'openai-codex' && model.model === 'gpt-6-luna')
  );
}

/** A private binding to a fresh offline parser. No owner, repository, URL or credential enters it. */
export interface DocumentReader {
  extract(mediaType: DocumentType, bytes: Uint8Array): Promise<unknown>;
}
export const ExtractionSchema = z
  .strictObject({
    version: z.literal(DOCUMENTS.version),
    mediaType: DocumentType,
    pages: z.array(z.string().max(DOCUMENTS.transcriptBytes)).min(1).max(DOCUMENTS.pages),
    pixels: z.int().positive().max(DOCUMENTS.pixels).optional(),
  })
  .refine((result) =>
    result.mediaType === 'application/pdf'
      ? result.pixels === undefined
      : result.pixels !== undefined && result.pages.length === 1,
  );
