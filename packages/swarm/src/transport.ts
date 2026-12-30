import { jwtVerify, SignJWT } from 'jose';
import * as z from 'zod/v4';
import {
  CONTRACT_LIMITS,
  IdSchema,
  OutputCursorSchema,
  PreviewCommandSchema,
  PreviewEntrySchema,
  PurgeEvidenceSchema,
  RunAccessSchema,
  RunCommandSchema,
  RunIdSchema,
  RunInputSchema,
  RunMessagesSchema,
  RunOutputSchema,
  RunPrincipalSchema,
  RunRequestSchema,
  RunSnapshotSchema,
  SwarmEventSchema,
} from './contracts.js';
import { describeIssues, type Result, refuse, SwarmErrorSchema } from './errors.js';
import type { SwarmRuntime, WebAccess } from './ports.js';
import { TranscriptPageSchema } from './transcript.js';

/**
 * The HTTP binding between a gateway and a runtime. Each call is `POST /v1/{operation}` with a JSON
 * body and a short-lived HMAC token bound to the operation and the body. The token authenticates the
 * gateway only: it is not an account or management token, and it carries no user credential.
 */
const AUDIENCE = 'agentkit-swarm-runtime';
const ISSUER = 'agentkit-mcp-gateway';
const TOKEN_SECONDS = 60;
/** Fits the largest valid run request: 50 assignments with full instructions in multi-byte text. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MIN_KEY_BYTES = 32;

/** File bytes travel as base64 inside the JSON body, so the token's digest covers them. */
const base64Of = (bytes: number) => z.base64().max(4 * Math.ceil(bytes / 3));

const OPERATIONS = {
  submit: z.object({ request: RunRequestSchema }).strict(),
  inspect: z.object({ access: RunAccessSchema, runId: RunIdSchema }).strict(),
  events: z
    .object({
      access: RunAccessSchema,
      runId: RunIdSchema,
      page: z
        .object({
          after: z.number().int().nonnegative(),
          limit: z.number().int().min(1).max(CONTRACT_LIMITS.eventsPerPage),
        })
        .strict(),
    })
    .strict(),
  command: z.object({ access: RunAccessSchema, runId: RunIdSchema, command: RunCommandSchema }).strict(),
  input: z
    .object({
      principal: RunPrincipalSchema,
      runId: RunIdSchema,
      input: RunInputSchema,
      content: base64Of(CONTRACT_LIMITS.inputBytes),
    })
    .strict(),
  file: z.object({ access: RunAccessSchema, runId: RunIdSchema, artifactId: IdSchema }).strict(),
  purge: z.object({ access: RunAccessSchema, runId: RunIdSchema }).strict(),
  web: z.object({}).strict(),
  output: z
    .object({
      access: RunAccessSchema,
      runId: RunIdSchema,
      assignmentId: IdSchema,
      cursor: OutputCursorSchema.nullable(),
    })
    .strict(),
  messages: z
    .object({
      access: RunAccessSchema,
      runId: RunIdSchema,
      assignmentId: IdSchema,
      after: z.number().int().nonnegative(),
    })
    .strict(),
  transcript: z.object({ access: RunAccessSchema, runId: RunIdSchema, after: z.number().int().nonnegative() }).strict(),
  preview: z
    .object({ access: RunAccessSchema, runId: RunIdSchema, assignmentId: IdSchema, command: PreviewCommandSchema })
    .strict(),
};
type Operation = keyof typeof OPERATIONS;

const failure = z.object({ ok: z.literal(false), error: SwarmErrorSchema });
const withRun = z.object({ ok: z.literal(true), run: RunSnapshotSchema });
const RESPONSES = {
  submit: z.union([withRun.extend({ created: z.boolean() }), failure]),
  inspect: z.union([withRun, failure]),
  events: z.union([
    z.object({ ok: z.literal(true), events: z.array(SwarmEventSchema), lastSeq: z.number().int().nonnegative() }),
    failure,
  ]),
  command: z.union([withRun, failure]),
  input: z.union([z.object({ ok: z.literal(true) }), failure]),
  file: z.union([z.object({ ok: z.literal(true), content: base64Of(CONTRACT_LIMITS.outputBytes) }), failure]),
  purge: z.union([z.object({ ok: z.literal(true), evidence: PurgeEvidenceSchema }), failure]),
  output: z.union([RunOutputSchema.extend({ ok: z.literal(true) }), failure]),
  messages: z.union([RunMessagesSchema.extend({ ok: z.literal(true) }), failure]),
  transcript: z.union([TranscriptPageSchema.extend({ ok: z.literal(true), began: z.boolean() }), failure]),
  web: z.union([
    z.object({
      ok: z.literal(true),
      search: z.string().min(1).max(64).nullable(),
      documentReader: z.literal('text-v1').optional(),
      extendedReads: z.literal(true).optional(),
      workspaceImage: z
        .string()
        .regex(/^sha256:[a-f0-9]{64}$/)
        .optional(),
      directModelConfigured: z.boolean().optional(),
      personalModels: z.boolean().optional(),
      agentkitMcp: z.literal(true).optional(),
      reviewFeedback: z.literal(true).optional(),
    }),
    failure,
  ]),
  preview: z.union([z.object({ ok: z.literal(true), entry: PreviewEntrySchema.nullable() }), failure]),
};

const UNKNOWN_OPERATION = 'Unknown operation';
/** Also the answer of a runtime whose run still works with the code of a release that keeps no transcript. */
export const NO_TRANSCRIPT = refuse('capability_denied', 'This runtime does not keep transcripts');
/** Also the answer of a runtime whose run still works with the code of a release that shows no messages. */
export const NO_MESSAGES = refuse('capability_denied', 'This runtime does not show messages');
const NO_FILES = refuse('capability_denied', 'This runtime does not move or purge files');
/** Also the answer of a runtime whose run still works with the code of a release without previews. */
export const NO_PREVIEWS = refuse('capability_denied', 'This runtime does not show previews');
/** Also the answer of a runtime whose run still works with the code of a release that shows no output. */
export const NO_LIVE_OUTPUT = refuse('capability_denied', 'This runtime does not show live output');

function toBase64(content: Uint8Array): string {
  let binary = '';
  for (let at = 0; at < content.length; at += 0x8000) {
    binary += String.fromCharCode(...content.subarray(at, at + 0x8000));
  }
  return btoa(binary);
}
function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}

function keyBytes(key: string): Uint8Array {
  const bytes = new TextEncoder().encode(key);
  if (bytes.length < MIN_KEY_BYTES) throw new Error(`The runtime key needs at least ${MIN_KEY_BYTES} bytes`);
  return bytes;
}

async function digest(body: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Read at most the body limit, whatever length the sender declares. */
async function readBody(request: Request): Promise<string | null> {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

export function createRuntimeHandler(options: {
  key: string;
  /** What the deployment can reach on the web, the same for every run. */
  web?: () => WebAccess;
  /** The runtime that owns a run: one instance, or a lookup by run id. */
  runtime: (runId: string) => SwarmRuntime;
  now?: () => number;
}): (request: Request) => Promise<Response> {
  const key = keyBytes(options.key);
  const now = options.now ?? Date.now;
  const answer = (status: number, body: unknown) =>
    Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

  return async (request) => {
    const name = new URL(request.url).pathname.match(/^\/v1\/([a-z]+)$/)?.[1] ?? '';
    if (!Object.hasOwn(OPERATIONS, name)) return answer(404, refuse('not_found', UNKNOWN_OPERATION));
    const operation = name as Operation;
    if (request.method !== 'POST') return answer(405, refuse('invalid_request', 'Use POST'));
    const token = request.headers.get('authorization')?.match(/^Bearer (\S+)$/)?.[1];
    if (!token) return answer(401, refuse('unauthenticated', 'Missing gateway token'));
    const body = await readBody(request);
    if (body === null) return answer(413, refuse('invalid_request', 'The request is too large'));
    try {
      const { payload } = await jwtVerify(token, key, {
        algorithms: ['HS256'],
        audience: AUDIENCE,
        issuer: ISSUER,
        maxTokenAge: TOKEN_SECONDS,
        clockTolerance: 5,
        requiredClaims: ['exp', 'iat'],
        currentDate: new Date(now()),
      });
      if (payload.op !== operation || payload.body !== (await digest(body))) throw new Error('token for another call');
    } catch {
      return answer(401, refuse('unauthenticated', 'Invalid gateway token'));
    }
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      return answer(400, refuse('invalid_request', 'The body is not JSON'));
    }
    try {
      if (operation === 'web') {
        OPERATIONS.web.parse(json);
        const access = options.web?.() ?? { search: null };
        return answer(200, { ok: true, ...access });
      }
      return answer(200, await call(options.runtime, operation, json));
    } catch (error) {
      if (error instanceof z.ZodError) return answer(400, refuse('invalid_request', describeIssues(error)));
      return answer(500, refuse('internal', 'The runtime failed; read the run before trying again'));
    }
  };
}

async function call(
  runtime: (runId: string) => SwarmRuntime,
  operation: Exclude<Operation, 'web'>,
  json: unknown,
): Promise<Result<object>> {
  switch (operation) {
    case 'submit': {
      const { request } = OPERATIONS.submit.parse(json);
      return runtime(request.runId).submit(request);
    }
    case 'inspect': {
      const { access, runId } = OPERATIONS.inspect.parse(json);
      return runtime(runId).inspect(access, runId);
    }
    case 'events': {
      const { access, runId, page } = OPERATIONS.events.parse(json);
      return runtime(runId).events(access, runId, page);
    }
    case 'command': {
      const { access, runId, command } = OPERATIONS.command.parse(json);
      return runtime(runId).command(access, runId, command);
    }
    case 'input': {
      const { principal, runId, input, content } = OPERATIONS.input.parse(json);
      return (await runtime(runId).files?.putInput(principal, runId, input, fromBase64(content))) ?? NO_FILES;
    }
    case 'file': {
      const { access, runId, artifactId } = OPERATIONS.file.parse(json);
      const read = (await runtime(runId).files?.readFile(access, runId, artifactId)) ?? NO_FILES;
      const answer = read.ok ? { ...read, content: toBase64(read.content) } : read;
      return answer;
    }
    case 'purge': {
      const { access, runId } = OPERATIONS.purge.parse(json);
      return (await runtime(runId).files?.purge(access, runId)) ?? NO_FILES;
    }
    case 'output': {
      const { access, runId, assignmentId, cursor } = OPERATIONS.output.parse(json);
      return (await runtime(runId).live?.output(access, runId, assignmentId, cursor)) ?? NO_LIVE_OUTPUT;
    }
    case 'messages': {
      const { access, runId, assignmentId, after } = OPERATIONS.messages.parse(json);
      return (await runtime(runId).mail?.messages(access, runId, assignmentId, after)) ?? NO_MESSAGES;
    }
    case 'transcript': {
      const { access, runId, after } = OPERATIONS.transcript.parse(json);
      return (await runtime(runId).transcripts?.read(access, runId, after)) ?? NO_TRANSCRIPT;
    }
    case 'preview': {
      const { access, runId, assignmentId, command } = OPERATIONS.preview.parse(json);
      return (await runtime(runId).previews?.act(access, runId, assignmentId, command)) ?? NO_PREVIEWS;
    }
  }
}

/**
 * A runtime reached over HTTP. A failed or unreadable answer is `runtime_unavailable`: the call may
 * have been applied, and repeating it with the same ids is safe.
 */
export function createRuntimeClient(options: {
  url: string;
  key: string;
  fetch: (request: Request) => Promise<Response>;
  now?: () => number;
  timeoutMs?: number;
}): SwarmRuntime {
  const key = keyBytes(options.key);
  const now = options.now ?? Date.now;

  async function send<T>(operation: Operation, payload: unknown, response: z.ZodType<T>): Promise<T | typeof lost> {
    try {
      const body = JSON.stringify(payload);
      const issuedAt = Math.floor(now() / 1000);
      const token = await new SignJWT({ op: operation, body: await digest(body) })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuer(ISSUER)
        .setAudience(AUDIENCE)
        .setIssuedAt(issuedAt)
        .setExpirationTime(issuedAt + TOKEN_SECONDS)
        .sign(key);
      const answer = await options.fetch(
        new Request(new URL(`/v1/${operation}`, options.url), {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body,
          redirect: 'manual',
          signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
        }),
      );
      const parsed = response.safeParse(await answer.json());
      return parsed.success ? parsed.data : lost;
    } catch {
      return lost;
    }
  }

  return {
    submit: (request) => send('submit', { request }, RESPONSES.submit),
    inspect: (access, runId) => send('inspect', { access, runId }, RESPONSES.inspect),
    events: (access, runId, page) => send('events', { access, runId, page }, RESPONSES.events),
    command: (access, runId, command) => send('command', { access, runId, command }, RESPONSES.command),
    files: {
      putInput: (principal, runId, input, content) =>
        send('input', { principal, runId, input, content: toBase64(content) }, RESPONSES.input).then(orNoFiles),
      readFile: async (access, runId, artifactId) => {
        const read = orNoFiles(await send('file', { access, runId, artifactId }, RESPONSES.file));
        return read.ok ? { ok: true, content: fromBase64(read.content) } : read;
      },
      purge: (access, runId) => send('purge', { access, runId }, RESPONSES.purge).then(orNoFiles),
    },
    web: () => send('web', {}, RESPONSES.web).then(knownOr(NO_WEB)),
    live: {
      output: (access, runId, assignmentId, cursor) =>
        send('output', { access, runId, assignmentId, cursor }, RESPONSES.output).then(knownOr(NO_LIVE_OUTPUT)),
    },
    mail: {
      messages: (access, runId, assignmentId, after) =>
        send('messages', { access, runId, assignmentId, after }, RESPONSES.messages).then(knownOr(NO_MESSAGES)),
    },
    transcripts: {
      read: (access, runId, after) =>
        send('transcript', { access, runId, after }, RESPONSES.transcript).then(knownOr(NO_TRANSCRIPT)),
    },
    previews: {
      act: (access, runId, assignmentId, command) =>
        send('preview', { access, runId, assignmentId, command }, RESPONSES.preview).then(knownOr(NO_PREVIEWS)),
    },
  };
}

/** A runtime from before web providers reaches nothing. */
const NO_WEB = { ok: true, search: null } as const;

/** A runtime that predates an operation answers that it does not know it. That is not a missing run. */
function knownOr<D>(denial: D) {
  return <T extends object>(result: T | typeof lost): T | D | typeof lost => {
    const { error } = result as Partial<typeof lost>;
    return error?.code === 'not_found' && error.message === UNKNOWN_OPERATION ? denial : result;
  };
}
const orNoFiles = knownOr(NO_FILES);

const lost = refuse('runtime_unavailable', 'The Swarm runtime did not answer');
