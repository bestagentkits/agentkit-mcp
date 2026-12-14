#!/usr/bin/env node
// Live check of the device-managed subscription release on a deployed gateway (docs/subscriptions.md).
// Usage: node scripts/subscriptions-live-check.mjs [mcp-url]   (default: staging)
//
// Unauthenticated checks always run: the flag-gated routes answer as documented, the protected
// resource metadata and the capability document list the subscription scopes and tools, the
// console serves its intent page, and scheduling stays off. With EXPECT_SUBSCRIPTIONS=off they check the reverse
// (every route answers 404 subscriptions_disabled), read-only either way.
//
// Authenticated checks run only for the tokens supplied (never printed, never logged):
//   AGENTKIT_MCP_TOKEN          a person's MCP client token with subscriptions:read (and optionally
//                               :refresh, :diagnose): tools by scope, subscription_list,
//                               subscription_usage, subscription_diagnose and their REST twins
//   AGENTKIT_MCP_DEVICE_TOKEN   the `ak` CLI device sign-in (subscriptions:report only): identity salt
//                               shape and no-store (the salt itself is never printed)
//   AGENTKIT_MCP_DEVICE_GRANT_ID  optional: the device grant to read the status of
//   AGENTKIT_MCP_CONSOLE_TOKEN  the console's subscriptions:manage-only token: the owner's accounts,
//                               bindings, grants and intents
// Changes are opt-in: SUBSCRIPTIONS_LIVE_REFRESH=1 asks subscription_refresh for the first granted
// account, SUBSCRIPTIONS_LIVE_CONNECT=1 opens a read-access intent with subscription_connect (it
// expires undecided after 10 minutes unless the owner decides it on the console).
//
// Every line is LIVE PASS, LIVE FAIL or SKIP with the reason, so a report tells what was verified
// live and what still needs a token; a check that ran but had nothing to verify reports SKIP. Exit status 1 when any live check failed.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const url = new URL(process.argv[2] ?? 'https://staging.mcp.agentkit.best/mcp');
const api = (path) => new URL(`/api/v1${path}`, url);
const expectOff = process.env.EXPECT_SUBSCRIPTIONS === 'off';
const agentToken = process.env.AGENTKIT_MCP_TOKEN;
const deviceToken = process.env.AGENTKIT_MCP_DEVICE_TOKEN;
const deviceGrant = process.env.AGENTKIT_MCP_DEVICE_GRANT_ID;
const consoleToken = process.env.AGENTKIT_MCP_CONSOLE_TOKEN;
const SUBSCRIPTION_SCOPES = [
  'subscriptions:read',
  'subscriptions:refresh',
  'subscriptions:diagnose',
  'subscriptions:manage',
  'subscriptions:report',
];
const TOOLS = [
  'subscription_connect',
  'subscription_diagnose',
  'subscription_disconnect',
  'subscription_list',
  'subscription_refresh',
  'subscription_usage',
];
const secrets = [agentToken, deviceToken, consoleToken].filter(Boolean);
const counts = { pass: 0, fail: 0, skip: 0 };

/** Never echo a supplied token, whatever an error message carries. */
function redact(text) {
  let out = String(text);
  for (const secret of secrets) out = out.split(secret).join('[redacted]');
  return out;
}

function skip(name, reason) {
  counts.skip += 1;
  console.log(`SKIP      ${name} - ${redact(reason)}`);
}

/** Nothing was verified: `fn` returns this to report the check as SKIP with the reason. */
const nothingToVerify = (reason) => ({ skip: reason });

/** Runs one check; returns whether it ran without failing (a SKIP counts as not failed). */
async function check(name, fn) {
  try {
    const detail = await fn();
    if (detail && typeof detail === 'object' && 'skip' in detail) {
      skip(name, detail.skip);
      return true;
    }
    counts.pass += 1;
    console.log(`LIVE PASS ${name}${detail ? ` - ${redact(detail)}` : ''}`);
    return true;
  } catch (error) {
    counts.fail += 1;
    console.log(`LIVE FAIL ${name} - ${redact(error instanceof Error ? error.message : String(error))}`);
    return false;
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function call(method, target, token, body) {
  const headers = { accept: 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(target, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, json };
}

/** A non-success answer as `status code`, for a failure message. */
const describeRefusal = (res) => `${res.status} ${res.json?.error ?? ''}`.trim();

// ----------------------------------------------------------------------------------------------
// Unauthenticated

await check('GET /healthz', async () => {
  const res = await call('GET', new URL('/healthz', url));
  assert(res.status === 200 && res.json?.status === 'ok', `status ${res.status}`);
  return `${res.json.environment} ${res.json.version}`;
});

await check(`protected resource metadata ${expectOff ? 'omits' : 'lists'} the subscription scopes`, async () => {
  const res = await call('GET', new URL(`/.well-known/oauth-protected-resource${url.pathname}`, url));
  assert(res.status === 200, `status ${res.status}`);
  const scopes = res.json?.scopes_supported ?? [];
  for (const scope of SUBSCRIPTION_SCOPES) {
    assert(scopes.includes(scope) !== expectOff, `${scope} ${expectOff ? 'advertised' : 'missing'}`);
  }
  return expectOff ? 'none advertised' : SUBSCRIPTION_SCOPES.join(' ');
});

if (!expectOff) {
  await check('the authorization server advertises the subscription scopes', async () => {
    const prm = await call('GET', new URL(`/.well-known/oauth-protected-resource${url.pathname}`, url));
    const issuer = prm.json?.authorization_servers?.[0];
    assert(issuer, 'no authorization server in the protected resource metadata');
    // RFC 8414 section 3.1: the well-known segment goes between the host and the issuer's path.
    const issuerUrl = new URL(issuer);
    const issuerPath = issuerUrl.pathname === '/' ? '' : issuerUrl.pathname.replace(/\/$/, '');
    const res = await call('GET', new URL(`/.well-known/oauth-authorization-server${issuerPath}`, issuerUrl));
    assert(res.status === 200, `authorization server metadata status ${res.status}`);
    const scopes = res.json?.scopes_supported ?? [];
    const missing = SUBSCRIPTION_SCOPES.filter((scope) => !scopes.includes(scope));
    assert(missing.length === 0, `${new URL(issuer).host} does not advertise ${missing.join(' ')}`);
    return `${new URL(issuer).host}: ${SUBSCRIPTION_SCOPES.length} scopes`;
  });
}

await check(`capability document ${expectOff ? 'omits' : 'lists'} the six subscription tools`, async () => {
  const res = await call('GET', api('/capabilities'));
  assert(res.status === 200, `status ${res.status}`);
  const tools = (res.json?.tools ?? []).filter((tool) => tool.name.startsWith('subscription_'));
  const names = tools.map((tool) => tool.name).sort();
  if (expectOff) {
    assert(names.length === 0, `listed ${names.join(', ')}`);
    return 'none listed';
  }
  assert(JSON.stringify(names) === JSON.stringify(TOOLS), `listed ${names.join(', ') || 'none'}`);
  const usage = tools.find((tool) => tool.name === 'subscription_usage');
  assert(usage?.scopes?.includes('subscriptions:read'), 'subscription_usage does not name subscriptions:read');
  return names.join(', ');
});

const gated = [
  ['GET', '/subscriptions'],
  ['GET', '/subscriptions/usage'],
  ['POST', '/subscriptions/refresh'],
  ['GET', '/subscriptions/devices/identity-salt'],
  ['POST', '/subscriptions/devices/pairings'],
  ['GET', '/subscriptions/owner/accounts'],
];
for (const [method, path] of gated) {
  const expected = expectOff ? '404 subscriptions_disabled' : '401 with a resource_metadata challenge';
  await check(`${method} /api/v1${path} without a token answers ${expected}, no-store`, async () => {
    const res = await call(method, api(path), undefined, method === 'POST' ? {} : undefined);
    assert(res.headers.get('cache-control') === 'no-store', `cache-control ${res.headers.get('cache-control')}`);
    if (expectOff) {
      assert(res.status === 404 && res.json?.error === 'subscriptions_disabled', describeRefusal(res));
      return undefined;
    }
    assert(res.status === 401, `${describeRefusal(res)} (404 subscriptions_disabled means the flag is off)`);
    assert(
      (res.headers.get('www-authenticate') ?? '').includes('resource_metadata='),
      'no resource_metadata challenge',
    );
    return undefined;
  });
}

if (!expectOff) {
  await check('an invalid bearer token is refused with 401 on /api/v1/subscriptions', async () => {
    const res = await call('GET', api('/subscriptions'), 'invalid');
    assert(res.status === 401, describeRefusal(res));
  });
  await check('the console serves its intent page (the subscription_connect confirmationUrl)', async () => {
    const res = await call('GET', new URL('/console/subscriptions/intents/live-check-probe', url));
    assert(res.status === 200, `status ${res.status} (404 means the console is off)`);
    assert(
      (res.headers.get('content-type') ?? '').startsWith('text/html'),
      `content-type ${res.headers.get('content-type')}`,
    );
    assert(
      (res.headers.get('cache-control') ?? '').startsWith('no-store'),
      `cache-control ${res.headers.get('cache-control')}`,
    );
    return 'console shell, no-store';
  });
}

await check(
  'scheduling stays off: neither the protected resource metadata nor the capability document lists it',
  async () => {
    const prm = await call('GET', new URL(`/.well-known/oauth-protected-resource${url.pathname}`, url));
    assert(prm.status === 200, `protected resource metadata status ${prm.status}`);
    assert(!(prm.json?.scopes_supported ?? []).includes('subscriptions:schedule'), 'subscriptions:schedule advertised');
    const capabilities = await call('GET', api('/capabilities'));
    assert(capabilities.status === 200, `capability document status ${capabilities.status}`);
    const tools = (capabilities.json?.tools ?? []).map((tool) => tool.name);
    assert(!tools.includes('subscription_schedule'), 'subscription_schedule listed');
    return 'subscriptions:schedule not advertised, subscription_schedule not listed';
  },
);

// ----------------------------------------------------------------------------------------------
// Authenticated

async function withClient(token, use) {
  const client = new Client({ name: 'agentkit-mcp-subscriptions-live-check', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
  );
  try {
    return await use(client);
  } finally {
    await client.close();
  }
}

/** A tool result's structured content, or its parsed text. */
function body(result) {
  if (result.structuredContent) return result.structuredContent;
  const text = result.content?.find((entry) => entry.type === 'text')?.text ?? '{}';
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

if (expectOff) {
  skip('authenticated checks', 'EXPECT_SUBSCRIPTIONS=off checks the unauthenticated answers only');
} else if (!agentToken) {
  skip('MCP client checks (tools by scope, list, usage, diagnose, REST twins)', 'set AGENTKIT_MCP_TOKEN');
} else {
  let accounts = [];
  let toolNames = [];
  let listedAccounts = false;
  const listedTools = await check('tools/list registers subscription tools by the token scopes', async () => {
    toolNames = await withClient(agentToken, async (client) =>
      (await client.listTools()).tools.map((tool) => tool.name).filter((name) => name.startsWith('subscription_')),
    );
    assert(toolNames.includes('subscription_connect'), 'no subscription tool: the token holds no subscription scope');
    return toolNames.sort().join(', ');
  });
  await check(
    'scheduling stays off: GET /api/v1/subscriptions/schedule with the token answers 404 scheduling_disabled',
    async () => {
      const res = await call('GET', api('/subscriptions/schedule?provider=codex'), agentToken);
      assert(res.status === 404 && res.json?.error === 'scheduling_disabled', describeRefusal(res));
      return undefined;
    },
  );
  const toolsMissing = (scope) => (listedTools ? `the token lacks ${scope}` : 'tools/list failed (see above)');
  if (!toolNames.includes('subscription_list')) {
    skip('subscription_list and subscription_usage', toolsMissing('subscriptions:read'));
  } else {
    listedAccounts = await check('subscription_list and GET /api/v1/subscriptions agree', async () => {
      const listed = await withClient(agentToken, async (client) =>
        body(await client.callTool({ name: 'subscription_list', arguments: {} })),
      );
      assert(Array.isArray(listed.accounts), `no accounts array (${listed.error?.code ?? 'error'})`);
      const rest = await call('GET', api('/subscriptions'), agentToken);
      assert(rest.status === 200, describeRefusal(rest));
      assert(JSON.stringify(rest.json.accounts) === JSON.stringify(listed.accounts), 'MCP and REST answers differ');
      accounts = listed.accounts;
      return `${accounts.length} granted account(s)`;
    });
    await check('subscription_usage reads stored windows with freshness and provenance', async () => {
      const usage = await withClient(agentToken, async (client) =>
        body(await client.callTool({ name: 'subscription_usage', arguments: {} })),
      );
      assert(Array.isArray(usage.accounts), `no accounts array (${usage.error?.code ?? 'error'})`);
      const windows = usage.accounts.flatMap((entry) => entry.pools.flatMap((pool) => pool.windows));
      for (const window of windows) {
        assert(['fresh', 'stale', 'expired'].includes(window.freshness), 'window without freshness');
        assert(window.provenance?.observedAt && window.provenance?.receivedAt, 'window without provenance');
      }
      if (accounts.length === 0) {
        return nothingToVerify('no granted account yet: approve a subscription_connect intent on the console');
      }
      return `${usage.accounts.length} account(s), ${windows.length} window(s)`;
    });
  }
  if (!toolNames.includes('subscription_diagnose')) {
    skip('subscription_diagnose', toolsMissing('subscriptions:diagnose'));
  } else if (accounts.length === 0) {
    skip(
      'subscription_diagnose',
      listedAccounts ? 'no granted account to diagnose' : 'subscription_list failed (see above)',
    );
  } else {
    await check('subscription_diagnose and its REST twin answer the first account', async () => {
      const id = accounts[0].id;
      const diagnosis = await withClient(agentToken, async (client) =>
        body(await client.callTool({ name: 'subscription_diagnose', arguments: { accountId: id } })),
      );
      const rest = await call('GET', api(`/subscriptions/${encodeURIComponent(id)}/diagnosis`), agentToken);
      if (diagnosis.error?.code === 'not_found') {
        return nothingToVerify('not_found: the client holds no diagnose grant on the first account');
      }
      assert(Array.isArray(diagnosis.bindings) && rest.status === 200, describeRefusal(rest));
      return `${diagnosis.bindings.length} binding(s)`;
    });
  }
  if (process.env.SUBSCRIPTIONS_LIVE_REFRESH !== '1') {
    skip('subscription_refresh', 'opt in with SUBSCRIPTIONS_LIVE_REFRESH=1 (opens a refresh request)');
  } else if (!toolNames.includes('subscription_refresh')) {
    skip('subscription_refresh', toolsMissing('subscriptions:refresh'));
  } else if (accounts.length === 0) {
    skip(
      'subscription_refresh',
      listedAccounts ? 'no granted account to refresh' : 'subscription_list failed (see above)',
    );
  } else {
    await check('subscription_refresh answers a documented status', async () => {
      const result = await withClient(agentToken, async (client) =>
        body(await client.callTool({ name: 'subscription_refresh', arguments: { accountIds: [accounts[0].id] } })),
      );
      const status = result.results?.[0]?.status ?? result.errors?.[0]?.error;
      assert(
        ['requested', 'coalesced', 'rate_limited', 'offline', 'unsupported', 'not_found'].includes(status),
        `answer ${status}`,
      );
      return status;
    });
  }
  if (process.env.SUBSCRIPTIONS_LIVE_CONNECT !== '1') {
    skip('subscription_connect', 'opt in with SUBSCRIPTIONS_LIVE_CONNECT=1 (opens a consent intent)');
  } else {
    await check('subscription_connect opens an intent with a console confirmation URL', async () => {
      const result = await withClient(agentToken, async (client) =>
        body(await client.callTool({ name: 'subscription_connect', arguments: { provider: 'codex' } })),
      );
      assert(result.intent?.status === 'pending', `answer ${result.error?.code ?? 'no intent'}`);
      const expected = `${url.origin}/console/subscriptions/intents/${result.intent.id}`;
      assert(result.confirmationUrl === expected, `confirmationUrl is not ${expected}`);
      return `intent pending; decide it at ${expected}`;
    });
  }
}

if (expectOff) {
  // Already reported above.
} else if (!deviceToken) {
  skip('device checks (identity salt, grant status)', 'set AGENTKIT_MCP_DEVICE_TOKEN (the ak CLI device sign-in)');
} else {
  await check('the device sign-in reads its owner identity salt, uncached', async () => {
    const res = await call('GET', api('/subscriptions/devices/identity-salt'), deviceToken);
    assert(res.status === 200, describeRefusal(res));
    assert(res.headers.get('cache-control') === 'no-store', 'the salt answer is cacheable');
    assert(/^[A-Za-z0-9_-]{43}$/.test(res.json?.salt ?? ''), 'the salt is not 43 base64url characters');
    assert(res.json?.accountKeyPrefix === 'akd1_', 'unexpected accountKeyPrefix');
    return 'salt well-formed (not printed)';
  });
  if (!deviceGrant) {
    skip('device grant status', 'set AGENTKIT_MCP_DEVICE_GRANT_ID');
  } else {
    await check('the device reads its own grant status', async () => {
      const res = await call(
        'GET',
        api(`/subscriptions/devices/grants/${encodeURIComponent(deviceGrant)}`),
        deviceToken,
      );
      assert(res.status === 200, describeRefusal(res));
      return `grant ${res.json.grant.status}, binding ${res.json.binding?.status ?? 'none'}, refresh ${res.json.refresh ? 'open' : 'none'}`;
    });
  }
}

if (expectOff) {
  // Already reported above.
} else if (!consoleToken) {
  skip('owner console checks (accounts, bindings, grants, intents)', 'set AGENTKIT_MCP_CONSOLE_TOKEN');
} else {
  for (const path of [
    '/subscriptions/owner/accounts',
    '/subscriptions/owner/bindings',
    '/subscriptions/owner/grants',
    '/subscriptions/owner/intents',
  ]) {
    await check(`GET /api/v1${path} through the decider gate`, async () => {
      const res = await call('GET', api(path), consoleToken);
      const hint =
        res.json?.error === 'separation_of_duties' ? " (use the console client's subscriptions:manage-only token)" : '';
      assert(res.status === 200, `${describeRefusal(res)}${hint}`);
      const list = Object.values(res.json).find(Array.isArray) ?? [];
      return `${list.length} item(s)`;
    });
  }
}

console.log(
  `SUBSCRIPTIONS LIVE CHECK ${counts.fail === 0 ? 'OK' : 'FAILED'}: ${counts.pass} live passed, ${counts.fail} live failed, ${counts.skip} skipped`,
);
process.exit(counts.fail === 0 ? 0 : 1);
