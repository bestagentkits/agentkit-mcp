/**
 * A minimal tool-calling agent over the OpenAI Chat Completions API, for the beta qualification's
 * model runs. It is deliberately plain (no SDK, no retries beyond transient HTTP errors, no hidden
 * prompting) so both arms differ only in the tools they hand the model. The endpoint defaults to
 * OpenAI's; `API_VAULT_TASKS_BASE_URL` points it at another Chat Completions-compatible endpoint and
 * `API_VAULT_TASKS_KEY_ENV` names the variable holding that endpoint's key (default
 * `OPENAI_API_KEY`). The key is only ever placed in the Authorization header; it is never logged,
 * returned or written anywhere.
 */

export interface AgentTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  run(args: Record<string, unknown>): Promise<string>;
}

export interface AgentUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  /** Prompt tokens of the first request: system prompt, task and tool definitions. */
  firstPromptTokens: number;
}

export interface AgentStep {
  tool: string;
  arguments: string;
  result: string;
}

export interface AgentRun {
  answer: string;
  steps: AgentStep[];
  turns: number;
  usage: AgentUsage;
  /** Everything the model saw: tool definitions, messages and tool results, serialized. */
  visible: string[];
  error?: string;
}

export interface AgentOptions {
  model: string;
  system: string;
  task: string;
  tools: AgentTool[];
  maxTurns?: number;
  reasoningEffort?: string;
  /** Characters of a tool result handed back to the model, at most. */
  maxResultChars?: number;
  /** Answers one Chat Completions request; defaults to the configured endpoint. A test passes a script. */
  complete?: (body: Record<string, unknown>) => Promise<ChatAnswer>;
}

const ENDPOINT = `${(process.env.API_VAULT_TASKS_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/+$/, '')}/chat/completions`;
const KEY_ENV = process.env.API_VAULT_TASKS_KEY_ENV ?? 'OPENAI_API_KEY';

/** Whether the run can reach a model: the key variable is set. */
export const modelKeyPresent = () => Boolean(process.env[KEY_ENV]);

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

export interface ChatAnswer {
  choices?: { message: ChatMessage; finish_reason: string }[];
  usage?: { prompt_tokens: number; completion_tokens: number; prompt_tokens_details?: { cached_tokens?: number } };
  error?: { message?: string; type?: string; code?: string };
}

/** A tool's JSON Schema as a function's parameters: the draft marker dropped. */
export function functionParameters(schema: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _draft, ...rest } = schema;
  return rest;
}

async function complete(body: Record<string, unknown>): Promise<ChatAnswer> {
  const key = process.env[KEY_ENV];
  if (!key) throw new Error(`${KEY_ENV} is not set`);
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    });
    const answer = (await response.json().catch(() => ({}))) as ChatAnswer;
    if (response.ok) return answer;
    // An exhausted quota or balance is not transient, though it answers 429.
    const exhausted = /quota|credit|billing/i.test(`${answer.error?.code ?? ''} ${answer.error?.type ?? ''}`);
    const transient = !exhausted && (response.status === 429 || response.status >= 500);
    if (!transient || attempt >= 4) {
      throw new Error(
        `Model provider answered ${response.status}: ${answer.error?.code ?? answer.error?.type ?? 'error'}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000 * (attempt + 1)));
  }
}

/** Runs the task until the model answers without a tool call or the turn budget is spent. */
export async function runAgent(options: AgentOptions): Promise<AgentRun> {
  const maxTurns = options.maxTurns ?? 16;
  const maxResult = options.maxResultChars ?? 16_000;
  const tools = options.tools.map((tool) => ({
    type: 'function' as const,
    function: { name: tool.name, description: tool.description, parameters: functionParameters(tool.parameters) },
  }));
  const messages: ChatMessage[] = [
    { role: 'system', content: options.system },
    { role: 'user', content: options.task },
  ];
  const visible = [JSON.stringify(tools), options.system, options.task];
  const steps: AgentStep[] = [];
  const usage: AgentUsage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, firstPromptTokens: 0 };
  for (let turn = 1; turn <= maxTurns; turn++) {
    let answer: ChatAnswer;
    try {
      answer = await (options.complete ?? complete)({
        model: options.model,
        messages,
        tools,
        tool_choice: 'auto',
        parallel_tool_calls: false,
        ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
      });
    } catch (error) {
      return { answer: '', steps, turns: turn, usage, visible, error: (error as Error).message };
    }
    usage.promptTokens += answer.usage?.prompt_tokens ?? 0;
    usage.completionTokens += answer.usage?.completion_tokens ?? 0;
    usage.cachedTokens += answer.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    if (turn === 1) usage.firstPromptTokens = answer.usage?.prompt_tokens ?? 0;
    const message = answer.choices?.[0]?.message;
    if (!message) return { answer: '', steps, turns: turn, usage, visible, error: 'no choice in the answer' };
    messages.push({
      role: 'assistant',
      content: message.content ?? null,
      ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {}),
    });
    if (message.content) visible.push(message.content);
    if (!message.tool_calls?.length) return { answer: message.content ?? '', steps, turns: turn, usage, visible };
    for (const call of message.tool_calls) {
      const tool = options.tools.find((entry) => entry.name === call.function.name);
      let result: string | undefined;
      if (!tool) {
        result = JSON.stringify({ error: `no tool named ${call.function.name}` });
      } else {
        let args: Record<string, unknown> = {};
        try {
          args = call.function.arguments ? (JSON.parse(call.function.arguments) as Record<string, unknown>) : {};
        } catch {
          result = JSON.stringify({ error: 'arguments are not valid JSON' });
        }
        result ??= await tool.run(args);
      }
      const shown = result.length > maxResult ? `${result.slice(0, maxResult)}...[truncated]` : result;
      steps.push({ tool: call.function.name, arguments: call.function.arguments, result: shown });
      visible.push(call.function.arguments, shown);
      messages.push({ role: 'tool', tool_call_id: call.id, content: shown });
    }
  }
  return { answer: '', steps, turns: maxTurns, usage, visible, error: 'turn budget spent' };
}
