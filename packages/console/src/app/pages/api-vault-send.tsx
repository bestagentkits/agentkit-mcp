import { useState } from 'preact/hooks';
import type { ApiResult } from '../api.js';
import { type Definition, object, stringValue } from '../api-vault-draft.js';
import type { EnvironmentRow, OperationRow } from '../api-vault-views.js';

export type Sender = (name: string, args: Record<string, unknown>, environment?: string) => Promise<ApiResult<unknown>>;

interface Param {
  name: string;
  where: string;
  type: string;
  required: boolean;
}

function paramsOf(original: Definition): Param[] {
  const list = Array.isArray(original.parameters) ? original.parameters : [];
  return list.map((item) => {
    const param = object(item);
    return {
      name: stringValue(param?.name),
      where: stringValue(param?.in),
      type: stringValue(object(param?.schema)?.type) || 'string',
      required: param?.required === true || param?.in === 'path',
    };
  });
}

/** An empty value of each field, two levels deep, so the body starts as something to fill in. */
export function sample(schema: unknown, depth = 0): unknown {
  const shape = object(schema);
  if (shape?.example !== undefined) return shape.example;
  if (shape?.default !== undefined) return shape.default;
  const properties = object(shape?.properties);
  if (properties) {
    if (depth > 1) return {};
    return Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, sample(value, depth + 1)]));
  }
  if (Array.isArray(shape?.enum)) return shape.enum[0];
  if (shape?.type === 'number' || shape?.type === 'integer') return 0;
  if (shape?.type === 'boolean') return false;
  if (shape?.type === 'array') return [];
  if (shape?.type === 'object') return {};
  return '';
}

/** What was typed, as the type the parameter declares; text that is not one is sent as typed. */
function typed(value: string, type: string): unknown {
  if ((type === 'number' || type === 'integer') && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  if (type === 'boolean' && (value === 'true' || value === 'false')) return value === 'true';
  if (type === 'array') return value.split(',').map((part) => part.trim());
  if (type === 'object') {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
}

const pretty = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value, null, 2));

interface Answer {
  ok: boolean;
  durationMs: number;
  result: Record<string, unknown>;
}

function Response({ answer }: { answer: Answer }) {
  const { result, durationMs, ok } = answer;
  const status = typeof result.status === 'number' ? result.status : null;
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
  send,
}: {
  row: OperationRow;
  original: Definition;
  environment: EnvironmentRow | undefined;
  send: Sender;
}) {
  const params = paramsOf(original);
  const body = object(original.body);
  // A GraphQL operation's arguments are its variables, so they are typed as one JSON object.
  const raw = Boolean(original.protocol);
  const [values, setValues] = useState<Record<string, string>>({});
  const [json, setJson] = useState(() => (raw ? '{}' : body ? pretty(sample(body.schema)) : ''));
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [answer, setAnswer] = useState<Answer | null>(null);
  const url = `${environment?.baseUrl.replace(/\/$/, '') ?? ''}${row.path}`.replace(
    /\{([^}]+)\}/g,
    (match, name: string) => (values[name] ? encodeURIComponent(values[name]) : match),
  );
  const submit = async (event: Event) => {
    event.preventDefault();
    let args: Record<string, unknown> = {};
    try {
      if (raw) args = JSON.parse(json || '{}');
      else if (json.trim()) args.body = JSON.parse(json);
    } catch (error) {
      setProblem(`The body is not valid JSON: ${(error as Error).message}`);
      return;
    }
    for (const param of raw ? [] : params) {
      const value = values[param.name];
      if (value !== undefined && value !== '') args[param.name] = typed(value, param.type);
    }
    setProblem(null);
    setAnswer(null);
    setSending(true);
    const result = await send(row.name, args, environment?.name);
    setSending(false);
    if (result.ok) setAnswer(result.data as Answer);
    else setProblem(result.message);
  };
  return (
    <form class="vault-send" aria-label="Send a request" onSubmit={submit}>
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
                onInput={(event) => setValues({ ...values, [param.name]: event.currentTarget.value })}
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
          {sending ? 'Sending…' : 'Send'}
        </button>
        <span class="meta">
          {!row.on
            ? 'Switch it on to send.'
            : row.risk === 'read'
              ? 'Runs against the real API.'
              : 'Runs against the real API and can change or remove data.'}
        </span>
      </div>
      {problem ? (
        <p class="vault-problem" role="alert">
          {problem}
        </p>
      ) : null}
      {answer ? <Response answer={answer} /> : null}
    </form>
  );
}
