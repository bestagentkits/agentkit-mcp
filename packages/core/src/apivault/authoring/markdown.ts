import { isCredentialHeader } from '../import/shared.js';
import { assertJsonDepth } from '../import/structured.js';
import type { ImportedAuth } from '../import/types.js';
import { HTTP_METHODS, type HttpMethod } from '../model.js';

/**
 * A deterministic reader of API documentation written as Markdown or plain text (ADR 0037): no
 * model, no network, no instruction followed. It finds
 * - endpoint mentions: `GET /users/{id}` in a heading, list item, paragraph or inline code, and rows
 *   of endpoint tables (a method cell and a path cell);
 * - fenced cURL commands (handed to the cURL importer) and fenced raw HTTP requests;
 * - JSON examples in fenced blocks, attached to the endpoint of the section they sit in, as a request
 *   or a response example by the words just before them;
 * - parameter tables (name, type, required, in, example) under an endpoint;
 * - mentions whose method is missing or ambiguous (`GET/POST /search`, a bare path heading).
 * Text is only ever read into this shape; values of examples become schemas later (types only).
 */

export interface MarkdownParameter {
  name: string;
  /** `body` for a property of the JSON body (a table under a POST, PUT or PATCH without a location). */
  in: 'path' | 'query' | 'header' | 'body';
  required: boolean;
  type?: string;
  description?: string;
  hasExample: boolean;
}

export interface MarkdownEndpoint {
  method: HttpMethod;
  /** The path template (`:id` written as `{id}`), without query or fragment. */
  path: string;
  /** The origin, when the mention was an absolute URL or a raw request named its host. */
  origin?: string;
  /** Query keys the mention carried, and whether each had a value. */
  query: { name: string; hasExample: boolean }[];
  line: number;
  title?: string;
  description?: string;
  parameters: MarkdownParameter[];
  requestExamples: { line: number; value: unknown }[];
  responseExamples: { line: number; value: unknown }[];
  /** Header names a raw request sent (never values); credential headers become `auth`. */
  headers: string[];
  auth?: ImportedAuth;
  /** Heading level the endpoint was introduced at (body mentions: their section's level plus one). */
  level: number;
}

export interface AmbiguousMention {
  line: number;
  path: string;
  reason: 'no_method' | 'several_methods';
  candidates: HttpMethod[];
}

export interface MarkdownExtract {
  title?: string;
  endpoints: MarkdownEndpoint[];
  curl: { line: number; text: string }[];
  ambiguous: AmbiguousMention[];
  /** Origins named anywhere in the text (absolute URLs of endpoints and `Host` headers). */
  origins: string[];
}

const METHOD = '(GET|HEAD|POST|PUT|PATCH|DELETE)';
const PATH = String.raw`((?:https?:\/\/[^\s\x60)'"|<>\]]+)|\/[^\s\x60)'"|<>\]]*)`;
const MENTION = new RegExp(String.raw`(?:^|[\s\x60*(>|"'\[])${METHOD}\s+\x60?${PATH}`);
const SEVERAL = new RegExp(
  String.raw`(?:^|[\s\x60*(>|"'\[])${METHOD}\s*(?:\/|,|\bor\b|\|)\s*${METHOD}(?:\s*(?:\/|,|\bor\b|\|)\s*${METHOD})?\s+\x60?(\/[^\s\x60)'"|<>\]]*)`,
);
const BARE_PATH_HEADING = /^`?(\/[A-Za-z0-9_{}:.\-/]*)`?\s*$/;
const FENCE = /^\s*(`{3,}|~{3,})\s*([\w+-]*)/;
const HEADING_START = /^#{1,6}\s/;
const MAX_JSON_BLOCK = 256 * 1024;

const isMethod = (value: string): value is HttpMethod => (HTTP_METHODS as readonly string[]).includes(value);

/** `/users/:id/` → `/users/{id}`; an absolute URL keeps its origin aside. Null when not a path. */
export function cleanPath(
  raw: string,
): { path: string; origin?: string; query: { name: string; hasExample: boolean }[] } | null {
  let text = raw.replace(/[.,;:]+$/, '');
  let origin: string | undefined;
  if (/^https?:\/\//i.test(text)) {
    try {
      const url = new URL(text.replace(/\{/g, '%7B').replace(/\}/g, '%7D'));
      origin = url.origin;
      text = `${url.pathname}${url.search}`.replace(/%7B/gi, '{').replace(/%7D/gi, '}');
    } catch {
      return null;
    }
  }
  if (!text.startsWith('/')) return null;
  const [beforeHash] = text.split('#');
  const [pathPart, search] = (beforeHash ?? '').split('?');
  const query: { name: string; hasExample: boolean }[] = [];
  for (const pair of (search ?? '').split('&')) {
    if (pair === '') continue;
    const [name, value] = pair.split('=');
    if (name && /^[A-Za-z0-9_.[\]-]{1,64}$/.test(name) && !query.some((entry) => entry.name === name)) {
      query.push({ name, hasExample: value !== undefined && value !== '' && !/^\{.*\}$/.test(value) });
    }
  }
  const path = (pathPart ?? '/')
    .split('/')
    .map((segment) => (/^:[A-Za-z_][A-Za-z0-9_]*$/.test(segment) ? `{${segment.slice(1)}}` : segment))
    .join('/');
  return { path: path === '' ? '/' : path, ...(origin ? { origin } : {}), query };
}

/**
 * An ATX heading (`## Title ##`): its level and its title without the closing hashes, or null.
 * String operations only: a regex with overlapping `\s` runs here backtracks cubically on a line of
 * spaces, and the source is untrusted and up to 2 MiB.
 */
export function atxHeading(line: string): { level: number; title: string } | null {
  if (!HEADING_START.test(line)) return null;
  let level = 0;
  while (line[level] === '#') level++;
  let title = line.slice(level).trimEnd();
  let end = title.length;
  while (end > 0 && title[end - 1] === '#') end--;
  title = title.slice(0, end).trim();
  return { level, title };
}

/** `name (required)` → `name`: drops one trailing parenthesised note, without a backtracking regex. */
export function stripTrailingNote(cell: string): string {
  const text = cell.trimEnd();
  if (!text.endsWith(')')) return cell;
  const open = text.indexOf('(');
  return open < 0 ? cell : text.slice(0, open).trimEnd();
}

/** Table cells of a `| a | b |` row, backticks and emphasis removed. */
function cells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.replace(/[`*]/g, '').trim());
}

function typeName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const text = raw.toLowerCase();
  if (/\b(int|integer|int32|int64|long)\b/.test(text)) return 'integer';
  if (/\b(number|float|double|decimal)\b/.test(text)) return 'number';
  if (/\b(bool|boolean)\b/.test(text)) return 'boolean';
  if (/\[\]|\b(array|list)\b/.test(text)) return 'array';
  if (/\b(object|map|dict)\b/.test(text)) return 'object';
  if (/\b(string|str|text|uuid|date|datetime|email|url|enum)\b/.test(text)) return 'string';
  return undefined;
}

function columnOf(headers: string[], ...names: string[]): number {
  return headers.findIndex((header) => names.some((name) => header.toLowerCase().replace(/[^a-z]/g, '') === name));
}

/** The words before a JSON block say which example it is; otherwise the method decides. */
function exampleKind(context: string, endpoint: MarkdownEndpoint): 'request' | 'response' {
  if (/\b(respon\w*|returns?|returned|output|result|reply|replies)\b/i.test(context)) return 'response';
  if (/\b(request|body|payload|input|send|sends|post|submit)\b/i.test(context)) return 'request';
  if (endpoint.method === 'GET' || endpoint.method === 'HEAD' || endpoint.method === 'DELETE') return 'response';
  return endpoint.requestExamples.length === 0 ? 'request' : 'response';
}

/** A raw HTTP request block (`POST /v1/items HTTP/1.1`, headers, blank line, body). */
function httpBlock(lines: string[], line: number, level: number): MarkdownEndpoint | null {
  const first = lines.findIndex((entry) => entry.trim() !== '');
  if (first < 0) return null;
  const match = new RegExp(String.raw`^\s*${METHOD}\s+(\S+)(\s+HTTP\/[\d.]+)?\s*$`).exec(lines[first] as string);
  if (!match || !isMethod(match[1] as string)) return null;
  const cleaned = cleanPath(match[2] as string);
  if (!cleaned) return null;
  const endpoint: MarkdownEndpoint = {
    method: match[1] as HttpMethod,
    path: cleaned.path,
    ...(cleaned.origin ? { origin: cleaned.origin } : {}),
    query: cleaned.query,
    line: line + first,
    parameters: [],
    requestExamples: [],
    responseExamples: [],
    headers: [],
    level,
  };
  let index = first + 1;
  for (; index < lines.length; index++) {
    const header = /^\s*([A-Za-z0-9-]{1,64})\s*:\s*(.*)$/.exec(lines[index] as string);
    if (!header) break;
    const name = header[1] as string;
    const value = (header[2] as string).trim();
    if (name.toLowerCase() === 'host') {
      if (/^[A-Za-z0-9.-]+(:\d+)?$/.test(value)) endpoint.origin = `https://${value}`;
    } else if (name.toLowerCase() === 'authorization') {
      if (/^bearer\s/i.test(value)) endpoint.auth = { type: 'bearer' };
      else if (/^basic\s/i.test(value)) endpoint.auth = { type: 'basic' };
    } else if (isCredentialHeader(name)) {
      endpoint.auth = { type: 'api_key', in: 'header', name };
    } else endpoint.headers.push(name);
  }
  const body = lines.slice(index).join('\n').trim();
  const value = body === '' ? undefined : parseJson(body);
  if (value !== undefined) endpoint.requestExamples.push({ line: line + index, value });
  return endpoint;
}

function parseJson(text: string): unknown {
  if (text.length > MAX_JSON_BLOCK || !/^[[{]/.test(text.trim())) return undefined;
  try {
    assertJsonDepth(text, 32);
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Read a Markdown or plain-text document into endpoints, examples, cURL commands and ambiguities. */
export function extractMarkdown(text: string): MarkdownExtract {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: MarkdownExtract = { endpoints: [], curl: [], ambiguous: [], origins: [] };
  let current: MarkdownEndpoint | null = null;
  let sectionLevel = 0;
  let recent: string[] = [];
  let table: { headers: string[]; kind: 'endpoints' | 'parameters' | 'other' } | null = null;
  let awaitingDescription = false;

  const origin = (value: string | undefined) => {
    if (value && !out.origins.includes(value)) out.origins.push(value);
  };
  const addEndpoint = (endpoint: MarkdownEndpoint) => {
    out.endpoints.push(endpoint);
    origin(endpoint.origin);
    current = endpoint;
  };
  const mention = (line: string, at: number, level: number): MarkdownEndpoint | null => {
    const several = SEVERAL.exec(line);
    if (several) {
      const candidates = [several[1], several[2], several[3]].filter((m): m is HttpMethod => !!m && isMethod(m));
      out.ambiguous.push({ line: at, path: several[4] as string, reason: 'several_methods', candidates });
      return null;
    }
    const match = MENTION.exec(line);
    if (!match) return null;
    const cleaned = cleanPath(match[2] as string);
    if (!cleaned) return null;
    const rest = line
      .slice((match.index ?? 0) + match[0].length)
      .replace(/^[`\s]*[-–—:|]*\s*/, '')
      .replace(/[`*]/g, '')
      .trim();
    return {
      method: match[1] as HttpMethod,
      path: cleaned.path,
      ...(cleaned.origin ? { origin: cleaned.origin } : {}),
      query: cleaned.query,
      line: at,
      ...(rest !== '' ? { description: rest } : {}),
      parameters: [],
      requestExamples: [],
      responseExamples: [],
      headers: [],
      level,
    };
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] as string;
    const at = index + 1;
    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1] as string;
      const info = (fence[2] ?? '').toLowerCase();
      const body: string[] = [];
      let end = index + 1;
      for (; end < lines.length; end++) {
        const closing = (lines[end] as string).trim();
        if (/^(`{3,}|~{3,})$/.test(closing) && closing[0] === marker[0] && closing.length >= marker.length) break;
        body.push(lines[end] as string);
      }
      const start = index + 2;
      index = end;
      table = null;
      awaitingDescription = false;
      if (body.some((entry) => /^\s*(\$\s+)?curl(\s|$)/.test(entry))) {
        const from = body.findIndex((entry) => /^\s*(\$\s+)?curl(\s|$)/.test(entry));
        out.curl.push({ line: start + from, text: body.slice(from).join('\n') });
        continue;
      }
      const raw = info === 'http' || info === 'https' ? httpBlock(body, start, sectionLevel + 1) : null;
      const request = raw ?? (info === '' || info === 'text' ? httpBlock(body, start, sectionLevel + 1) : null);
      if (request) {
        addEndpoint(request);
        continue;
      }
      const value = parseJson(body.join('\n'));
      if (value !== undefined && current) {
        const endpoint: MarkdownEndpoint = current;
        const kind = exampleKind(recent.join(' '), endpoint);
        (kind === 'request' ? endpoint.requestExamples : endpoint.responseExamples).push({ line: start, value });
      }
      continue;
    }
    const heading = atxHeading(line);
    if (heading) {
      const { level, title } = heading;
      if (level === 1 && out.title === undefined) out.title = title.replace(/[`*]/g, '').slice(0, 200);
      table = null;
      recent = [title];
      if (current && level <= (current as MarkdownEndpoint).level) current = null;
      sectionLevel = level;
      const found = mention(title, at, level);
      if (found) {
        const rest = found.description;
        delete found.description;
        if (rest) found.title = rest.slice(0, 200);
        addEndpoint(found);
        awaitingDescription = true;
        continue;
      }
      const bare = BARE_PATH_HEADING.exec(title);
      if (bare) {
        const cleaned = cleanPath(bare[1] as string);
        if (cleaned) out.ambiguous.push({ line: at, path: cleaned.path, reason: 'no_method', candidates: [] });
      }
      awaitingDescription = false;
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      awaitingDescription = false;
      const row = cells(line);
      if (row.every((cell) => /^:?-{2,}:?$/.test(cell) || cell === '')) continue;
      const next = lines[index + 1] ?? '';
      if (/^\s*\|?[\s:|-]+\|?\s*$/.test(next) && next.includes('-')) {
        const lower = row.map((cell) => cell.toLowerCase());
        const kind =
          columnOf(lower, 'method', 'verb', 'httpmethod') >= 0 ||
          (columnOf(lower, 'path', 'endpoint', 'route', 'url') >= 0 && columnOf(lower, 'type') < 0)
            ? 'endpoints'
            : columnOf(lower, 'name', 'parameter', 'param', 'field', 'key', 'property') >= 0
              ? 'parameters'
              : 'other';
        table = { headers: row, kind };
        continue;
      }
      if (!table || table.kind === 'other') {
        // A table without a recognised header: a row with a method cell and a path cell still counts.
        const methodCell = row.find((cell) => isMethod(cell.toUpperCase()));
        const pathCell = row.find((cell) => cell.startsWith('/') || /^https?:\/\//.test(cell));
        if (methodCell && pathCell) {
          const found = mention(`${methodCell.toUpperCase()} ${pathCell}`, at, sectionLevel + 1);
          if (found) addEndpoint(found);
        }
        continue;
      }
      if (table.kind === 'endpoints') {
        const headers = table.headers.map((cell) => cell.toLowerCase());
        const methodAt = columnOf(headers, 'method', 'verb', 'httpmethod');
        const pathAt = columnOf(headers, 'path', 'endpoint', 'route', 'url');
        const descriptionAt = columnOf(headers, 'description', 'summary', 'purpose', 'notes', 'action');
        const methodText = (methodAt >= 0 ? row[methodAt] : row.find((cell) => isMethod(cell.toUpperCase()))) ?? '';
        const pathText = (pathAt >= 0 ? row[pathAt] : row.find((cell) => cell.startsWith('/'))) ?? '';
        const cleaned = cleanPath(pathText);
        if (!cleaned) continue;
        const methods = methodText
          .toUpperCase()
          .split(/[\s,/|]+|\bOR\b/)
          .filter((entry): entry is HttpMethod => isMethod(entry));
        if (methods.length !== 1) {
          out.ambiguous.push({
            line: at,
            path: cleaned.path,
            reason: methods.length === 0 ? 'no_method' : 'several_methods',
            candidates: methods,
          });
          continue;
        }
        const description = descriptionAt >= 0 ? row[descriptionAt] : undefined;
        addEndpoint({
          method: methods[0] as HttpMethod,
          path: cleaned.path,
          ...(cleaned.origin ? { origin: cleaned.origin } : {}),
          query: cleaned.query,
          line: at,
          ...(description ? { description } : {}),
          parameters: [],
          requestExamples: [],
          responseExamples: [],
          headers: [],
          level: sectionLevel + 1,
        });
        // A table row introduces no section: examples below it belong to no endpoint.
        current = null;
        continue;
      }
      // A parameter table of the current endpoint.
      const endpoint = current as MarkdownEndpoint | null;
      if (!endpoint) continue;
      const headers = table.headers.map((cell) => cell.toLowerCase());
      const nameAt = columnOf(headers, 'name', 'parameter', 'param', 'field', 'key', 'property');
      const rawName = row[nameAt] ?? '';
      const name = stripTrailingNote(rawName).replace(/\*$/, '').trim();
      if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(name)) continue;
      const typeAt = columnOf(headers, 'type', 'datatype', 'schema', 'format');
      const requiredAt = columnOf(headers, 'required', 'mandatory', 'optional');
      const inAt = columnOf(headers, 'in', 'location', 'where', 'placement');
      const descriptionAt = columnOf(headers, 'description', 'details', 'notes', 'meaning');
      const exampleAt = columnOf(headers, 'example', 'examples', 'sample', 'value');
      const requiredText = (requiredAt >= 0 ? row[requiredAt] : '') ?? '';
      const description = descriptionAt >= 0 ? row[descriptionAt] : undefined;
      const required =
        /\*$/.test(rawName) ||
        /\(required\)/i.test(rawName) ||
        (headers[requiredAt] === 'optional'
          ? /^(no|false|-)$/i.test(requiredText)
          : /^(yes|y|true|required|✓|✔|x)$/i.test(requiredText)) ||
        (requiredAt < 0 && /\brequired\b/i.test(description ?? ''));
      const location = ((inAt >= 0 ? row[inAt] : '') ?? '').toLowerCase();
      const placed = endpoint.path.includes(`{${name}}`)
        ? 'path'
        : /query/.test(location)
          ? 'query'
          : /header/.test(location)
            ? 'header'
            : /body|json|payload/.test(location)
              ? 'body'
              : /path/.test(location)
                ? 'path'
                : endpoint.method === 'POST' || endpoint.method === 'PUT' || endpoint.method === 'PATCH'
                  ? 'body'
                  : 'query';
      const type = typeName(typeAt >= 0 ? row[typeAt] : undefined);
      if (endpoint.parameters.some((entry) => entry.name === name && entry.in === placed)) continue;
      endpoint.parameters.push({
        name,
        in: placed,
        required: placed === 'path' || required,
        ...(type ? { type } : {}),
        ...(description ? { description: description.slice(0, 1000) } : {}),
        hasExample: exampleAt >= 0 && (row[exampleAt] ?? '') !== '' && row[exampleAt] !== '-',
      });
      continue;
    }
    table = null;
    if (line.trim() === '') continue;
    const found = mention(line, at, sectionLevel + 1);
    if (found) {
      addEndpoint(found);
      awaitingDescription = found.description === undefined;
      recent = [line];
      continue;
    }
    if (awaitingDescription && current && !/^\s*([-*+]|\d+\.)\s/.test(line) && !/:\s*$/.test(line)) {
      (current as MarkdownEndpoint).description ??= line.replace(/[`*]/g, '').trim().slice(0, 1000);
    }
    awaitingDescription = false;
    recent = [...recent.slice(-1), line];
  }
  return out;
}
