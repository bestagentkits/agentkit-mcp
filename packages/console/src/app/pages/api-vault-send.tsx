import { useRef, useState } from 'preact/hooks';
import { type ApiResult, outcomeUnknown } from '../api.js';
import { type Definition, object, stringValue } from '../api-vault-draft.js';
import type { EnvironmentRow, OperationRow } from '../api-vault-views.js';

interface Param {
  name: string;
  where: string;
  type: string;
  /** The item type of an array parameter. */
  items: string;
  required: boolean;
}

/** A schema's type; of `["integer","null"]` the one that is not null. */
function typeOf(schema: unknown): string {
  const type = object(schema)?.type;
  if (Array.isArray(type)) return stringValue(type.find((item) => item !== 'null')) || 'string';
  return stringValue(type) || 'string';
}

function paramsOf(original: Definition): Param[] {
  const list = Array.isArray(original.parameters) ? original.parameters : [];
  return list.map((item) => {
    const param = object(item);
    return {
      name: stringValue(param?.name),
      where: stringValue(param?.in),
      type: typeOf(param?.schema),
      items: typeOf(object(param?.schema)?.items),
      required: param?.required === true || param?.in === 'path',
    };
  });
}

/**
 * The fields a request cannot do without, plus those the definition gives a value: what a body
 * starts as. Nothing else is filled in, so an untouched Send cannot blank a field.
 */
export function sample(schema: unknown, depth = 0): unknown {
  const shape = object(schema);
  if (shape?.example !== undefined) return shape.example;
  if (shape?.default !== undefined) return shape.default;
  const properties = object(shape?.properties);
  if (properties) {
    const required = Array.isArray(shape?.required) ? shape.required : [];
    return Object.fromEntries(
      Object.entries(properties).flatMap(([key, value]) => {
        const field = object(value);
        const given = field?.example !== undefined || field?.default !== undefined;
        if (!given && !required.includes(key)) return [];
        return [[key, depth > 1 ? {} : sample(value, depth + 1)]];
      }),
    );
  }
  if (Array.isArray(shape?.enum)) return shape.enum[0];
  const type = typeOf(shape);
  if (type === 'number' || type === 'integer') return 0;
  if (type === 'boolean') return false;
  if (type === 'array') return [];
  if (type === 'object') return {};
  return '';
}

class Unsendable extends Error {}

const TOO_BIG = 'is a number too large to send exactly';

/** What was typed, as the type the parameter declares; text that is not one is sent as typed. */
function typed(value: string, type: string): unknown {
  if ((type === 'number' || type === 'integer') && value.trim() !== '' && Number.isFinite(Number(value))) {
    const number = Number(value);
    if (Number.isInteger(number) && !Number.isSafeInteger(number)) throw new Unsendable(`${value} ${TOO_BIG}`);
    return number;
  }
  if (type === 'boolean' && (value === 'true' || value === 'false')) return value === 'true';
  if (type === 'object') {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
}

/** JSON as typed, refusing an integer that would silently become another one. */
function parsed(text: string): unknown {
  const value = JSON.parse(text);
  const bare = text.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  for (const found of bare.match(/-?\d{16,}(?![\d.eE])/g) ?? []) {
    if (!Number.isSafeInteger(Number(found))) throw new Unsendable(`${found} ${TOO_BIG}`);
  }
  return value;
}

/** The arguments of one send, or why nothing can be sent. */
export function sendArguments(
  original: Definition,
  values: Record<string, string>,
  json: string,
): { args: Record<string, unknown> } | { problem: string } {
  try {
    const args: Record<string, unknown> = {};
    // A GraphQL operation takes its variables; its other parameters are the definition's own.
    if (original.protocol) {
      const variables = object(parsed(json.trim() || '{}'));
      if (!variables) return { problem: 'Variables must be a JSON object.' };
      return { args: Object.keys(variables).length ? { variables } : {} };
    }
    if (json.trim()) args.body = parsed(json);
    for (const param of paramsOf(original)) {
      const value = values[param.name];
      if (value === undefined || value === '') continue;
      args[param.name] =
        param.type === 'array'
          ? value
              .split(',')
              .map((part) => part.trim())
              .filter((part) => part !== '')
              .map((part) => typed(part, param.items))
          : typed(value, param.type);
    }
    return { args };
  } catch (error) {
    const message = (error as Error).message;
    return { problem: error instanceof Unsendable ? message : `The JSON is not valid: ${message}` };
  }
}

const pretty = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value, null, 2));

interface Answer {
  ok: boolean;
  durationMs: number;
  result: Record<string, unknown>;
}

export interface Sent {
  sending: boolean;
  environment: string | undefined;
  answer?: Answer;
  problem?: string;
}

export interface Sender {
  sent: Record<string, Sent>;
  send: (name: string, args: Record<string, unknown>, environment?: string) => void;
}

/**
 * The sends of one collection page, kept above the panels: choosing another endpoint or section
 * neither loses an answer nor offers Send again while the first is still on its way.
 */
export function useSends(
  call: (name: string, args: Record<string, unknown>, environment?: string) => Promise<ApiResult<unknown>>,
  onSignedOut: () => void,
): Sender {
  const [sent, setSent] = useState<Record<string, Sent>>({});
  const flying = useRef(new Set<string>());
  const send = async (name: string, args: Record<string, unknown>, environment?: string) => {
    if (flying.current.has(name)) return;
    flying.current.add(name);
    const keep = (entry: Sent) => setSent((all) => ({ ...all, [name]: entry }));
    keep({ sending: true, environment });
    try {
      const result = await call(name, args, environment);
      if (result.ok) keep({ sending: false, environment, answer: result.data as Answer });
      else {
        if (result.kind === 'signed_out') onSignedOut();
        const problem = outcomeUnknown(result)
          ? `${result.message} The request may still have run: check before sending it again.`
          : result.message;
        keep({ sending: false, environment, problem });
      }
    } finally {
      flying.current.delete(name);
    }
  };
  return { sent, send };
}

function Response({ answer }: { answer: Answer }) {
  const { result, durationMs, ok } = answer;
  // A refusal of the upstream (401, 403) carries its status inside the error.
  const given = typeof result.status === 'number' ? result.status : object(result.error)?.status;
  const status = typeof given === 'number' ? given : null;
  const headers = Object.entries(object(result.headers) ?? {});
  const { status: _status, headers: _headers, body, ...rest } = result;
  const text = body === undefined ? '' : pretty(body);
  return (
    <div class="vault-response">
      <p role="status">
        <strong data-ok={ok}>{status ?? 'No response'}</strong>
        <span class="meta">
          {' '}
          · {durationMs} ms{text ? ` · ${new TextEncoder().encode(text).length} bytes` : ''}
        </span>
      </p>
      {headers.length ? (
        <details open>
          <summary>Headers ({headers.length})</summary>
          <dl class="vault-headers">
            {headers.map(([name, value]) => (
              <div key={name}>
                <dt>{name}</dt>
                <dd>{String(value)}</dd>
              </div>
            ))}
          </dl>
        </details>
      ) : null}
      {text ? (
        <>
          <div class="vault-subhead">
            <h4>Body</h4>
            <button type="button" class="ghost" onClick={() => void navigator.clipboard?.writeText(text)}>
              Copy
            </button>
          </div>
          <pre>{text}</pre>
        </>
      ) : null}
      {/* Why nothing was sent, a kept large body, the next page. */}
      {Object.keys(rest).length ? <pre>{pretty(rest)}</pre> : null}
    </div>
  );
}

/** Fill in one operation, send it and read the whole answer. */
export function SendPanel({
  row,
  original,
  environment,
  sender,
}: {
  row: OperationRow;
  original: Definition;
  environment: EnvironmentRow | undefined;
  sender: Sender;
}) {
  const params = paramsOf(original);
  const body = object(original.body);
  // A GraphQL operation's arguments are its variables, so they are typed as one JSON object.
  const raw = Boolean(original.protocol);
  const [values, setValues] = useState<Record<string, string>>({});
  const [json, setJson] = useState(() => (raw ? '{}' : body ? pretty(sample(body.schema)) : ''));
  const [problem, setProblem] = useState<string | null>(null);
  // A call that changes data is pressed twice when it can remove some.
  const [armed, setArmed] = useState(false);
  const sent = sender.sent[row.name];
  const sending = sent?.sending === true;
  const url = `${environment?.baseUrl.replace(/\/$/, '') ?? ''}${row.path}`.replace(
    /\{([^}]+)\}/g,
    (match, name: string) => (values[name] ? encodeURIComponent(values[name]) : match),
  );
  const submit = (event: Event) => {
    event.preventDefault();
    const built = sendArguments(original, values, json);
    if ('problem' in built) {
      setProblem(built.problem);
      return;
    }
    setProblem(null);
    if (row.risk === 'destructive' && !armed) {
      setArmed(true);
      return;
    }
    setArmed(false);
    sender.send(row.name, built.args, environment?.name);
  };
  return (
    <form
      class="vault-send"
      aria-label="Send a request"
      onSubmit={submit}
      // Enter in a field sends a read only: one keypress must not change or remove data.
      onKeyDown={(event) => {
        if (event.key === 'Enter' && row.risk !== 'read' && (event.target as Element).tagName === 'INPUT') {
          event.preventDefault();
        }
      }}
    >
      <div class="vault-subhead">
        <h3>Send a request</h3>
        {environment ? <span class="meta">{environment.name}</span> : null}
      </div>
      <p class="vault-url">
        <code>{url}</code>
      </p>
      {raw
        ? null
        : params.map((param) => (
            <label key={`${param.where}:${param.name}`} class="vault-field">
              <span>
                <code>{param.name}</code>{' '}
                <span class="meta">
                  {param.where} · {param.type}
                  {param.required ? ' · required' : ''}
                </span>
              </span>
              <input
                type="text"
                value={values[param.name] ?? ''}
                placeholder={param.type === 'array' ? 'Comma separated' : ''}
                onInput={(event) => {
                  setArmed(false);
                  setValues({ ...values, [param.name]: event.currentTarget.value });
                }}
              />
            </label>
          ))}
      {raw || body ? (
        <label class="vault-field">
          <span>{raw ? 'Variables (JSON)' : 'Body (JSON)'}</span>
          <textarea
            rows={Math.min(14, Math.max(4, json.split('\n').length + 1))}
            spellcheck={false}
            value={json}
            onInput={(event) => setJson(event.currentTarget.value)}
          />
        </label>
      ) : null}
      <div class="actions">
        <button type="submit" class="primary" disabled={sending || !row.on}>
          {sending ? 'Sending…' : armed ? 'Send, and remove data' : 'Send'}
        </button>
        <span class="meta">
          {!row.on
            ? 'Switch it on to send.'
            : row.risk === 'read'
              ? 'Runs against the real API.'
              : 'Runs against the real API and can change or remove data.'}
        </span>
      </div>
      {problem || sent?.problem ? (
        <p class="vault-problem" role="alert">
          {problem ?? sent?.problem}
        </p>
      ) : null}
      {sent?.answer ? (
        <>
          {sent.environment !== environment?.name ? <p class="meta">Sent to {sent.environment}.</p> : null}
          <Response answer={sent.answer} />
        </>
      ) : null}
    </form>
  );
}
