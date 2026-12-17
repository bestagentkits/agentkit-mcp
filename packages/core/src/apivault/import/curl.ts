import { API_VAULT_LIMITS, type OperationInput } from '../model.js';
import {
  inferSchema,
  isCredentialHeader,
  isOwnedHeader,
  isSecret,
  jsonBytes,
  operationName,
  uniqueName,
} from './shared.js';
import { IMPORT_LIMITS, ImportError, type ImportedAuth, type ImportedCollection, Omissions } from './types.js';

/**
 * cURL import (ADR 0035): one or more `curl` commands, as copied from API docs or a browser. Each
 * becomes one operation: the method (`-X`, or POST with data, GET with `-G`), the URL's path, its
 * query keys as optional parameters, `-H` headers as fixed headers (a credential header maps to the
 * auth declaration and its value is dropped), `-u` as basic auth (dropped), a JSON `-d`/`--json`
 * body as a schema inferred from its structure, and `--data-urlencode` as query keys with `-G` or a
 * form body (dropped, non-JSON) without. The shell is never run: quoting is read, `$VAR`
 * expansions and command substitutions are kept as text. Values never reach a message.
 */

/** Split a shell command line into words: single and double quotes, backslash escapes, `$'...'`. */
export function shellWords(line: string): string[] {
  const words: string[] = [];
  let word = '';
  let started = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index] as string;
    if (/\s/.test(char)) {
      if (started) words.push(word);
      word = '';
      started = false;
      continue;
    }
    started = true;
    if (char === "'") {
      const end = line.indexOf("'", index + 1);
      if (end < 0) throw new ImportError('invalid_import', 'A cURL command has an unterminated single quote');
      word += line.slice(index + 1, end);
      index = end;
    } else if (char === '$' && line[index + 1] === "'") {
      let end = index + 2;
      let out = '';
      for (; end < line.length && line[end] !== "'"; end++) {
        if (line[end] === '\\' && end + 1 < line.length) {
          const next = line[++end] as string;
          out += next === 'n' ? '\n' : next === 't' ? '\t' : next === 'r' ? '\r' : next;
        } else out += line[end];
      }
      if (end >= line.length)
        throw new ImportError('invalid_import', "A cURL command has an unterminated $'...' quote");
      word += out;
      index = end;
    } else if (char === '"') {
      let end = index + 1;
      for (; end < line.length && line[end] !== '"'; end++) {
        if (line[end] === '\\' && /["\\$`\n]/.test(line[end + 1] ?? '')) end++;
        word += line[end];
      }
      if (end >= line.length)
        throw new ImportError('invalid_import', 'A cURL command has an unterminated double quote');
      index = end;
    } else if (char === '\\' && index + 1 < line.length) {
      word += line[++index];
    } else word += char;
  }
  if (started) words.push(word);
  return words;
}

/** The commands of a script: lines joined at trailing backslashes, each starting with `curl`. */
function commands(text: string): string[] {
  const joined = text.replace(/\r\n?/g, '\n').replace(/\\\n/g, ' ');
  const out: string[] = [];
  for (const raw of joined.split('\n')) {
    const line = raw.trim().replace(/^\$\s+/, '');
    if (line === '' || line.startsWith('#')) continue;
    if (/^curl(\s|$)/.test(line)) out.push(line);
    else if (out.length > 0) out[out.length - 1] += ` ${line}`;
    else throw new ImportError('invalid_import', 'The document is not a cURL command (it must start with "curl")');
  }
  if (out.length === 0) throw new ImportError('invalid_import', 'The document holds no cURL command');
  if (out.length > IMPORT_LIMITS.maxRequests) {
    throw new ImportError('import_too_large', `The document holds more than ${IMPORT_LIMITS.maxRequests} commands`);
  }
  return out;
}

const VALUE_OPTIONS = new Map<string, string>([
  ['-X', 'request'],
  ['--request', 'request'],
  ['-H', 'header'],
  ['--header', 'header'],
  ['-d', 'data'],
  ['--data', 'data'],
  ['--data-raw', 'data'],
  ['--data-binary', 'data'],
  ['--data-ascii', 'data'],
  ['--data-urlencode', 'urlencode'],
  ['--json', 'json'],
  ['-u', 'user'],
  ['--user', 'user'],
  ['--url', 'url'],
  ['-F', 'form'],
  ['--form', 'form'],
  ['--form-string', 'form'],
  ['-b', 'cookie'],
  ['--cookie', 'cookie'],
  ['-A', 'agent'],
  ['--user-agent', 'agent'],
  ['-e', 'referer'],
  ['--referer', 'referer'],
  ['-x', 'proxy'],
  ['--proxy', 'proxy'],
  ['-o', 'ignored'],
  ['--output', 'ignored'],
  ['-m', 'ignored'],
  ['--max-time', 'ignored'],
  ['--connect-timeout', 'ignored'],
  ['-w', 'ignored'],
  ['--write-out', 'ignored'],
  ['--retry', 'ignored'],
  ['-T', 'upload'],
  ['--upload-file', 'upload'],
  ['--oauth2-bearer', 'bearer'],
  ['--cert', 'cert'],
  ['-E', 'cert'],
  ['--key', 'cert'],
  ['--cacert', 'ignored'],
]);
const FLAGS = new Set([
  '-s',
  '--silent',
  '-S',
  '--show-error',
  '-L',
  '--location',
  '-i',
  '--include',
  '-v',
  '--verbose',
  '--compressed',
  '-f',
  '--fail',
  '--fail-with-body',
  '-#',
  '--progress-bar',
  '-N',
  '--no-buffer',
  '--http1.1',
  '--http2',
  '-g',
  '--globoff',
]);

interface Parsed {
  method?: string;
  url?: string;
  headers: [string, string][];
  data: string[];
  urlencoded: string[];
  json: string[];
  user: boolean;
  bearer: boolean;
  get: boolean;
  form: boolean;
  head: boolean;
}

function parseCommand(words: string[], at: string, omissions: Omissions): Parsed {
  const parsed: Parsed = {
    headers: [],
    data: [],
    urlencoded: [],
    json: [],
    user: false,
    bearer: false,
    get: false,
    form: false,
    head: false,
  };
  for (let index = 1; index < words.length; index++) {
    let word = words[index] as string;
    let inline: string | undefined;
    // `--header=value` and `-HValue` forms.
    if (word.startsWith('--') && word.includes('=')) {
      inline = word.slice(word.indexOf('=') + 1);
      word = word.slice(0, word.indexOf('='));
    } else if (/^-[A-Za-z]./.test(word) && VALUE_OPTIONS.has(word.slice(0, 2))) {
      inline = word.slice(2);
      word = word.slice(0, 2);
    }
    const kind = VALUE_OPTIONS.get(word);
    if (kind) {
      const value = inline ?? words[++index];
      if (value === undefined) throw new ImportError('invalid_import', `${at}: option ${word} has no value`);
      switch (kind) {
        case 'request':
          parsed.method = value.toUpperCase();
          break;
        case 'header': {
          const colon = value.indexOf(':');
          if (colon > 0) parsed.headers.push([value.slice(0, colon).trim(), value.slice(colon + 1).trim()]);
          break;
        }
        case 'data':
          parsed.data.push(value);
          break;
        case 'urlencode':
          parsed.urlencoded.push(value);
          break;
        case 'json':
          parsed.json.push(value);
          break;
        case 'user':
          parsed.user = true;
          break;
        case 'bearer':
          parsed.bearer = true;
          break;
        case 'url':
          parsed.url = value;
          break;
        case 'form':
          parsed.form = true;
          break;
        case 'cookie':
          omissions.add('secret_dropped', at, `${at}: cookies (${word}) are never imported`);
          break;
        case 'upload':
          omissions.add('non_json_body', at, `${at}: a file upload (${word}) is not imported`);
          break;
        case 'cert':
          omissions.add('unsupported_auth', at, `${at}: client certificates (${word}) are not supported`);
          break;
        case 'proxy':
        case 'agent':
        case 'referer':
          omissions.add('unsupported_option', at, `${at}: option ${word} is not imported`);
          break;
        default:
          break;
      }
      continue;
    }
    if (word === '-G' || word === '--get') parsed.get = true;
    else if (word === '-I' || word === '--head') parsed.head = true;
    else if (word === '-k' || word === '--insecure') {
      omissions.add('unsupported_option', at, `${at}: ${word} is ignored; every call verifies TLS`);
    } else if (FLAGS.has(word)) continue;
    else if (word.startsWith('-')) omissions.add('unsupported_option', at, `${at}: option ${word} is not imported`);
    else if (parsed.url === undefined) parsed.url = word;
    else omissions.add('unsupported_option', at, `${at}: only one URL per command is imported`);
  }
  return parsed;
}

/** Keys of `name=value&...` data (or one `name=value` / `name@file` of --data-urlencode). */
function dataKeys(values: readonly string[]): string[] {
  const keys: string[] = [];
  for (const value of values) {
    for (const pair of value.split('&')) {
      const match = /^([^=@]+)[=@]/.exec(pair);
      if (match) keys.push(decodeSafe(match[1] as string));
    }
  }
  return keys;
}

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return value;
  }
}

/** Import one or more cURL commands. */
export function importCurl(text: string): ImportedCollection {
  const omissions = new Omissions();
  const operations: OperationInput[] = [];
  const taken = new Set<string>();
  let base: string | undefined;
  let auth: ImportedAuth | null = null;
  const declare = (mapped: ImportedAuth, at: string) => {
    if (auth && JSON.stringify(auth) !== JSON.stringify(mapped)) {
      omissions.add('additional_auth_ignored', at, `${at} declares another credential; only the first is mapped`);
    } else auth = mapped;
  };
  commands(text).forEach((line, index) => {
    const at = `command ${index + 1}`;
    const parsed = parseCommand(shellWords(line), at, omissions);
    if (parsed.url === undefined) {
      omissions.add('invalid_operation', at, `${at} has no URL`);
      return;
    }
    let url: URL;
    try {
      url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(parsed.url) ? parsed.url : `https://${parsed.url}`);
    } catch {
      omissions.add('invalid_operation', at, `${at} has a URL that does not parse`);
      return;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      omissions.add('invalid_operation', at, `${at} is not an HTTP URL`);
      return;
    }
    if (url.username || url.password) {
      omissions.add('secret_dropped', at, `${at}: credentials in the URL are never imported`);
      declare({ type: 'basic' }, at);
    }
    base ??= url.origin;
    if (url.origin !== base) {
      omissions.add('different_origin', at, `${at} goes to another origin than the first command`);
      return;
    }
    if (parsed.user) {
      omissions.add(
        'secret_dropped',
        at,
        `${at}: -u credentials are never imported; supply the environment credential`,
      );
      declare({ type: 'basic' }, at);
    }
    if (parsed.bearer) {
      omissions.add('secret_dropped', at, `${at}: --oauth2-bearer tokens are never imported`);
      declare({ type: 'bearer' }, at);
    }

    const parameters: NonNullable<OperationInput['parameters']> = [];
    const addQuery = (name: string) => {
      if (name === '' || parameters.some((parameter) => parameter.name === name)) return;
      if (isSecret(name)) {
        omissions.add(
          'credential_parameter',
          at,
          `${at}: query "${name}" carries the credential; its value was dropped`,
        );
        declare({ type: 'api_key', in: 'query', name }, at);
        return;
      }
      parameters.push({ name, in: 'query', schema: { type: 'string' } });
    };
    for (const name of url.searchParams.keys()) addQuery(name);

    const headers: Record<string, string> = {};
    let jsonType = parsed.json.length > 0;
    for (const [name, value] of parsed.headers) {
      const lower = name.toLowerCase();
      if (lower === 'content-type') {
        jsonType ||= /json/i.test(value);
        continue;
      }
      if (lower === 'authorization') {
        omissions.add('secret_dropped', at, `${at}: the Authorization header's value was dropped`);
        if (/^bearer\s/i.test(value)) declare({ type: 'bearer' }, at);
        else if (/^basic\s/i.test(value)) declare({ type: 'basic' }, at);
        else omissions.add('unsupported_auth', at, `${at}: an Authorization scheme other than Bearer or Basic`);
        continue;
      }
      if (lower === 'cookie') {
        omissions.add('secret_dropped', at, `${at}: cookies are never imported`);
        continue;
      }
      if (isCredentialHeader(name) || isSecret(name, value)) {
        omissions.add('secret_dropped', at, `${at}: header "${name}" carries a credential; its value was dropped`);
        declare({ type: 'api_key', in: 'header', name }, at);
        continue;
      }
      if (isOwnedHeader(name)) {
        omissions.add('reserved_header', at, `${at}: header "${name}" is set by the gateway`);
        continue;
      }
      if (/\$\(|`|\$\{?[A-Za-z_]/.test(value)) {
        omissions.add('dynamic_variable', at, `${at}: header "${name}" uses a shell expansion and was dropped`);
        continue;
      }
      headers[name] = value;
    }

    const hasData = parsed.data.length > 0 || parsed.urlencoded.length > 0 || parsed.json.length > 0;
    let method = parsed.method ?? (parsed.head ? 'HEAD' : parsed.get ? 'GET' : hasData || parsed.form ? 'POST' : 'GET');
    if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      omissions.add('unsupported_method', at, `${at} uses ${method}, which the gateway never sends`);
      return;
    }
    let body: OperationInput['body'];
    if (parsed.get) {
      for (const name of dataKeys([...parsed.data, ...parsed.urlencoded])) addQuery(name);
    } else if (parsed.form) {
      omissions.add('non_json_body', at, `${at} sends a multipart form; only JSON bodies are sent, so it was dropped`);
    } else if (parsed.urlencoded.length > 0) {
      omissions.add(
        'non_json_body',
        at,
        `${at} sends a form-encoded body; only JSON bodies are sent, so it was dropped`,
      );
    } else if (parsed.data.length > 0 || parsed.json.length > 0) {
      const raw = [...parsed.json, ...parsed.data].join('');
      let sample: unknown;
      let parsedJson = false;
      if (!raw.startsWith('@')) {
        try {
          sample = JSON.parse(raw);
          parsedJson = true;
        } catch {
          parsedJson = false;
        }
      }
      if (!parsedJson || (!jsonType && typeof sample !== 'object')) {
        omissions.add('non_json_body', at, `${at} sends a body that is not JSON; it was dropped`);
      } else {
        let schema = inferSchema(sample);
        if (jsonBytes(schema) > API_VAULT_LIMITS.maxSchemaBytes) {
          omissions.add('schema_truncated', at, `${at} body schema is too large; the body accepts any object`);
          schema = { type: 'object' };
        }
        body = { schema };
      }
    }
    if (body && (method === 'GET' || method === 'HEAD')) {
      omissions.add('non_json_body', at, `${at} has a body, which is not sent on ${method}`);
      body = undefined;
    }
    method = method as OperationInput['method'];
    // Braces copied from API docs (`/users/{id}`) are encoded by the URL parser: read them back.
    const path = (url.pathname === '' ? '/' : url.pathname).replace(/%7B/gi, '{').replace(/%7D/gi, '}');
    for (const match of path.matchAll(/\{([A-Za-z_][A-Za-z0-9_.-]{0,63})\}/g)) {
      const name = match[1] as string;
      if (!parameters.some((parameter) => parameter.name === name)) {
        parameters.unshift({ name, in: 'path', schema: { type: 'string' } });
      }
    }
    if (/%/.test(path)) {
      omissions.add('invalid_operation', at, `${at} has a percent-encoded path, which an operation cannot hold`);
      return;
    }
    operations.push({
      name: uniqueName(operationName(`${method}_${path}`), taken),
      method: method as OperationInput['method'],
      path,
      parameters,
      ...(body ? { body } : {}),
      risk: method === 'GET' || method === 'HEAD' ? 'read' : method === 'DELETE' ? 'destructive' : 'write',
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    });
  });
  return {
    format: 'curl',
    operations,
    environments: base ? [{ name: 'default', baseUrl: base, variables: {} }] : [],
    auth,
    omissions: omissions.done(),
  };
}
