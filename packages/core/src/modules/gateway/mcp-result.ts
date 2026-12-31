import type { CallToolResult } from '@modelcontextprotocol/server';
import { type CompiledProjection, isProjectionError } from '../../apivault/projection.js';
import { capText } from '../../catalog/index.js';
import { scrubUpstreamText } from '../../upstream/upstream-error.js';
import { MCP_RESULT_MAX_BYTES, MCP_RESULT_PREVIEW_BYTES } from './limits.js';

/**
 * What an MCP tool's answer looks like on its way to a model: filtered by the caller's `projection`,
 * and cut when it is very large. Both happen as the answer is handed over, never to what the response
 * cache, a kept answer or a background job holds, and change nothing upstream; a cut says so, how
 * much is missing and how to ask for less, so no data goes missing unnoticed.
 */

type Block = CallToolResult['content'][number];

const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text).length;

/** The text a block puts in a model's context; other blocks (images, links) are left as they are. */
function textOf(block: Block): string | undefined {
  if (block.type === 'text') return block.text;
  if (block.type === 'resource' && 'text' in block.resource) return block.resource.text;
  return undefined;
}

/** The answer as one JSON value: its structured content, else its single text block when that is JSON. */
function jsonOf(result: CallToolResult): { value: unknown } | null {
  if (result.structuredContent !== undefined) return { value: result.structuredContent };
  const texts = result.content.map(textOf).filter((text) => text !== undefined);
  if (texts.length !== 1) return null;
  try {
    return { value: JSON.parse(texts[0] as string) as unknown };
  } catch {
    return null;
  }
}

/** What is done to one answer as a model is handed it. */
export interface Delivery {
  projection?: CompiledProjection | undefined;
  /** Set when a very large answer is cut; `repeatable` says whether asking again is known safe. */
  cut?: { repeatable: boolean } | undefined;
}

export function deliver(result: CallToolResult, { projection, cut }: Delivery): CallToolResult {
  const selected = projection ? projectResult(result, projection) : result;
  return cut ? cutResult(selected, cut.repeatable) : selected;
}

/**
 * The part of a successful answer the projection selects, as `{projected}`. A projection that cannot
 * apply never costs the answer: the whole of it is returned with a note, since the call already ran.
 * An error answer is returned as it is.
 */
export function projectResult(result: CallToolResult, projection: CompiledProjection): CallToolResult {
  if (result.isError) return result;
  const note = (reason: string): CallToolResult => ({
    ...result,
    content: [
      {
        type: 'text',
        text: `projection was not applied: ${reason}. The call ran, so do not repeat a change to retry the filter; this is the whole answer.`,
      },
      ...result.content,
    ],
    // A client that reads only structured content must still see the note.
    ...(result.structuredContent === undefined
      ? {}
      : { structuredContent: { ...result.structuredContent, projectionNotApplied: reason } }),
  });
  const json = jsonOf(result);
  if (!json) return note('the answer is not JSON');
  let projected: unknown;
  try {
    projected = projection.evaluate(json.value);
  } catch (error) {
    if (!isProjectionError(error)) throw error;
    return note(error.message);
  }
  return {
    ...result,
    content: [
      { type: 'text', text: JSON.stringify({ projected }) },
      ...result.content.filter((block) => textOf(block) === undefined),
    ],
    structuredContent: { projected },
  };
}

/** The top-level shape of a JSON answer, to write a projection from. Field names are upstream text. */
function outline(value: unknown): string {
  if (Array.isArray(value)) return `a list of ${value.length} items`;
  if (value === null || typeof value !== 'object') return 'one value';
  const entries = Object.entries(value);
  const fields = entries.slice(0, 12).map(([key, child]) => {
    const name = capText(scrubUpstreamText(key, []), 40);
    return Array.isArray(child) ? `${name} (list of ${child.length})` : name;
  });
  return `an object with ${fields.join(', ')}${entries.length > fields.length ? `, and ${entries.length - fields.length} more` : ''}`;
}

/** The first `limit` UTF-8 bytes of `text`, never splitting a character. */
function head(text: string, limit: number): string {
  const encoded = encoder.encode(text);
  if (encoded.length <= limit) return text;
  let end = limit;
  // A continuation byte is 10xxxxxx: step back to the first byte of its character.
  while (end > 0 && ((encoded[end] as number) & 0xc0) === 0x80) end -= 1;
  return new TextDecoder().decode(encoded.subarray(0, end));
}

/**
 * `result` unchanged when its text fits {@link MCP_RESULT_MAX_BYTES} or it is an error; else the start
 * of it with a marker saying it was cut and how to get the rest. `repeatable` says whether asking
 * again is known to be safe.
 */
export function cutResult(result: CallToolResult, repeatable: boolean): CallToolResult {
  if (result.isError) return result;
  const texts = result.content.map(textOf).filter((text) => text !== undefined);
  const structured = result.structuredContent === undefined ? undefined : JSON.stringify(result.structuredContent);
  const textBytes = texts.reduce((sum, text) => sum + bytes(text), 0);
  const structuredBytes = structured === undefined ? 0 : bytes(structured);
  const totalBytes = Math.max(textBytes, structuredBytes);
  if (totalBytes <= MCP_RESULT_MAX_BYTES) return result;
  const source = structured ?? texts.join('\n');
  const preview = head(source, MCP_RESULT_PREVIEW_BYTES);
  const json = jsonOf(result);
  const notice = [
    `RESULT CUT: only the first ${bytes(preview)} of ${bytes(source)} bytes are shown below; the rest was not returned.`,
    json ? `The full answer was ${outline(json.value)}.` : '',
    'To get what you need, call again with projection {"syntax":"jmespath","expression":"..."} or with arguments that ask for less (a filter or page size).',
    repeatable ? '' : 'This tool may change things: repeat it only if running it again is safe.',
  ]
    .filter(Boolean)
    .join(' ');
  const truncated = { totalBytes: bytes(source), shownBytes: bytes(preview), notice };
  return {
    ...result,
    content: [
      { type: 'text', text: notice },
      { type: 'text', text: preview },
      ...result.content.filter((block) => textOf(block) === undefined),
    ],
    ...(structured === undefined ? {} : { structuredContent: { truncated, preview } }),
  };
}
