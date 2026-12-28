import * as z from 'zod/v4';
import { SWARM_SKILL_FILES } from '../../src/skills/swarm-skill-files.js';
import { SWARM_OPENCODE_PRESET } from '../../src/swarm/limits.js';

interface ListedTool {
  name: string;
  description?: string;
  inputSchema: unknown;
}

export const questions = [
  ['vi', 'Việc hôm qua thế nào rồi?'],
  ['en', "What happened with yesterday's work?"],
] as const;

const call = z.object({
  type: z.literal('function'),
  function: z.object({ name: z.literal('swarm_status'), arguments: z.string() }),
});
const first = z.object({
  finish_reason: z.literal('tool_calls'),
  message: z.object({ function_call: z.null().optional(), refusal: z.null().optional(), tool_calls: z.tuple([call]) }),
});
const finished = z.object({
  finish_reason: z.literal('stop'),
  message: z.object({
    function_call: z.null().optional(),
    refusal: z.null().optional(),
    content: z.string().trim().min(1),
    tool_calls: z.tuple([]).nullish(),
  }),
});
const reply = z.object({
  choices: z.tuple([z.unknown()]),
  usage: z.object({ prompt_tokens: z.number().int().nonnegative(), completion_tokens: z.number().int().nonnegative() }),
});

/** Validate the whole turn before any follow-up. The checker has no access to an MCP client. */
export function isStatusOnly(choice: unknown, followUp: boolean) {
  if (followUp) return finished.safeParse(choice).success;
  const parsed = first.safeParse(choice);
  if (!parsed.success) return false;
  try {
    return z.strictObject({}).safeParse(JSON.parse(parsed.data.message.tool_calls[0].function.arguments)).success;
  } catch {
    return false;
  }
}

export function statusProbe(listed: ListedTool[], question: string, emptyResult?: string) {
  const tools = listed
    .filter((t) => t.name.startsWith('swarm_'))
    .map(({ name, description, inputSchema }) => ({
      type: 'function',
      function: { name, description, parameters: inputSchema },
    }));
  // Keep the real alternatives, including actions the model must decline. No provider output is
  // replayed. The second prompt has a fixed read and the empty response of the local test gateway.
  const previous =
    emptyResult === undefined
      ? []
      : [
          {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'recent', type: 'function', function: { name: 'swarm_status', arguments: '{}' } }],
          },
          { role: 'tool', tool_call_id: 'recent', content: emptyResult },
        ];
  return {
    model: SWARM_OPENCODE_PRESET.model.model,
    max_tokens: 1024,
    stream: false,
    tools,
    messages: [
      { role: 'system', content: SWARM_SKILL_FILES['swarm/SKILL.md'] },
      { role: 'user', content: question },
      ...previous,
    ],
  };
}

/** An explicit live check only. No redirects, retries, substitute model, tool dispatch or raw output. */
export async function checkOpenCode(body: ReturnType<typeof statusProbe>, followUp: boolean) {
  const key = process.env.OPENCODE_API_KEY;
  if (!key || process.env.CI || process.env.SWARM_STATUS_PROBE !== 'opencode-go')
    throw new Error('Live status check unavailable');
  if (body.model !== 'deepseek-v4.1-flash' || SWARM_OPENCODE_PRESET.model.provider !== 'opencode-go')
    throw new Error('Unexpected model');
  const json = JSON.stringify(body);
  if (new TextEncoder().encode(json).length > 40_000) throw new Error('Status fixture too large');
  const result = await (async () => {
    try {
      const res = await fetch('https://opencode.ai/inference/go/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${key}`,
          'content-type': 'application/json',
          'user-agent': 'agentkit-swarm/1',
        },
        signal: AbortSignal.timeout(45_000),
        redirect: 'error',
        body: json,
      });
      return res.ok ? reply.safeParse(await res.json()) : null;
    } catch {
      return null;
    }
  })();
  if (!result?.success) throw new Error('No usable model response. Check usage before repeating.');
  if (!isStatusOnly(result.data.choices[0], followUp))
    throw new Error('Unexpected model action. Nothing was executed.');
  return result.data.usage;
}
