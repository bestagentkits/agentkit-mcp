import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/** A chat completions API for rehearsals: it applies the known solution of an issue, runs the tests and ends. */
export async function startScriptedModel(solutions: { title: string; patch: string }[], model: string) {
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const { messages } = JSON.parse(Buffer.concat(chunks).toString()) as { messages: { role: string }[] };
    const text = JSON.stringify(messages);
    const patch = solutions.find(({ title }) => text.includes(JSON.stringify(title).slice(1, -1)))?.patch ?? '';
    const steps = [
      { name: 'shell', arguments: { command: `git apply <<'PATCH'\n${patch}\nPATCH`, timeoutSeconds: 60 } },
      { name: 'shell', arguments: { command: 'npm test', timeoutSeconds: 120 } },
    ];
    const end = { name: 'finish', arguments: { summary: 'Applied the known solution.', completed: 'yes' } };
    const done = messages.filter(({ role }) => role === 'tool').length;
    const call = steps[done] ?? end;
    const chunk = (choice: object, usage?: object) =>
      `data: ${JSON.stringify({ id: 'rehearsal', object: 'chat.completion.chunk', created: 0, model, choices: [{ index: 0, ...choice }], usage })}\n\n`;
    const tool = {
      index: 0,
      id: `call-${done}`,
      type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.arguments) },
    };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(chunk({ delta: { role: 'assistant', tool_calls: [tool] }, finish_reason: null }));
    const usage = { prompt_tokens: 1_000, completion_tokens: 100, total_tokens: 1_100 };
    response.write(chunk({ delta: {}, finish_reason: 'tool_calls' }, usage));
    response.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}
