#!/usr/bin/env node
// Smoke-test a deployed gateway the way a real MCP client reaches it.
// Usage: node scripts/smoke.mjs <mcp-url>   (optional AGENTKIT_MCP_TOKEN for an authenticated pass;
// optional EXPECT_ENV and EXPECT_AS pin the reported environment and authorization server)
// The authenticated pass reads skills, so AGENTKIT_MCP_TOKEN must carry the skills:read scope;
// without it the gateway answers the skills checks with a 403 insufficient_scope challenge.
// Prints only pass/fail lines; never prints tokens.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const url = new URL(process.argv[2] ?? 'https://staging.mcp.agentkit.best/mcp');
const token = process.env.AGENTKIT_MCP_TOKEN;
// Optional: fail when the deployment reports another environment or authorization server.
const expectEnv = process.env.EXPECT_ENV;
const expectAs = process.env.EXPECT_AS;
let failures = 0;

async function check(name, fn) {
  try {
    const detail = await fn();
    console.log(`PASS ${name}${detail ? ` - ${detail}` : ''}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${name} - ${error instanceof Error ? error.message : String(error)}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

await check('GET /healthz', async () => {
  const res = await fetch(new URL('/healthz', url));
  assert(res.ok, `status ${res.status}`);
  const body = await res.json();
  assert(body.status === 'ok', 'status not ok');
  assert(!expectEnv || body.environment === expectEnv, `environment ${body.environment} != ${expectEnv}`);
  return `${body.environment} ${body.version}`;
});

await check('protected resource metadata', async () => {
  const res = await fetch(new URL(`/.well-known/oauth-protected-resource${url.pathname}`, url));
  assert(res.ok, `status ${res.status}`);
  const body = await res.json();
  assert(body.resource === url.href, `resource ${body.resource} != ${url.href}`);
  const as = body.authorization_servers?.[0];
  assert(!expectAs || as === expectAs, `authorization server ${as} != ${expectAs}`);
  return `AS ${body.authorization_servers?.[0]}`;
});

await check('invalid bearer token is rejected with 401 + challenge', async () => {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: 'Bearer invalid',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert(res.status === 401, `status ${res.status}`);
  assert(
    (res.headers.get('www-authenticate') ?? '').includes('resource_metadata='),
    'missing resource_metadata challenge',
  );
});

// A deployment with AUTH_MODE=required refuses a tokenless client with the 401 challenge; then the
// client checks need AGENTKIT_MCP_TOKEN, and without one the smoke stops after the challenge check.
let signInRequired = false;
if (!token) {
  await check('request without a token', async () => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    if (res.status !== 401) {
      // EXPECT_AS names a deployment that requires sign-in: serving without a token is a failure there.
      assert(!expectAs, `status ${res.status} without a token`);
      return 'served anonymously';
    }
    assert(
      (res.headers.get('www-authenticate') ?? '').includes('resource_metadata='),
      'missing resource_metadata challenge',
    );
    signInRequired = true;
    return 'sign-in required (401 + challenge); set AGENTKIT_MCP_TOKEN for the client checks';
  });
}

for (const mode of signInRequired ? [] : ['legacy', 'auto']) {
  await check(`MCP client (${mode} negotiation): tools, skills, calls`, async () => {
    const client = new Client(
      { name: 'agentkit-mcp-smoke', version: '1.0.0' },
      mode === 'auto' ? { versionNegotiation: { mode: 'auto' } } : {},
    );
    const transport = new StreamableHTTPClientTransport(
      url,
      token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : {},
    );
    await client.connect(transport);
    const era = client.getDiscoverResult() ? 'modern' : 'legacy';
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const required of ['server_info', 'server_health', 'skills_search', 'skills_read']) {
      assert(names.includes(required), `missing tool ${required}`);
    }
    const info = await client.callTool({ name: 'server_info', arguments: {} });
    assert(!info.isError, 'server_info returned an error');
    const search = await client.callTool({ name: 'skills_search', arguments: { query: 'commit' } });
    const first = search.structuredContent?.results?.[0];
    assert(first?.uri, 'skills_search returned no results');
    const read = await client.callTool({ name: 'skills_read', arguments: { uri: first.uri } });
    assert(read.structuredContent?.digest?.startsWith('sha256:'), 'skills_read returned no digest');
    const resource = await client.readResource({ uri: first.uri });
    assert(resource.contents?.[0]?.text?.includes('---'), 'resources/read returned no SKILL.md text');
    const bad = await client.callTool({ name: 'skills_read', arguments: { uri: 'skill://missing/SKILL.md' } });
    assert(bad.isError === true, 'missing skill did not return isError');
    await client.close();
    return `${era} era, ${tools.length} tools, principal=${info.structuredContent?.principal ? 'authenticated' : 'anonymous'}`;
  });
}

console.log(failures === 0 ? 'SMOKE OK' : `SMOKE FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
