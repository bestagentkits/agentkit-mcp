// The hosted production gateway is the last Swarm Worker to deploy. Its binding targets are
// checked independently of the dashboard and of the first-deploy order in deploy-swarm-production.
import { randomBytes } from 'node:crypto';

const gateway = 'agentkit-mcp';
const runtime = 'agentkit-swarm-runtime';
const github = 'agentkit-swarm-github-production';
const signing = 'SWARM_RUNTIME_KEY';
const issuer = 'https://agentkit.best';

export function checkProductionBindings({ services = [] }) {
  const expected = [
    ['SWARM_RUNTIME', runtime, undefined],
    ['SWARM_GITHUB', github, 'GitHubConnection'],
    ['SWARM_GITHUB_STATUS', github, 'GitHubStatus'],
  ];
  if (
    services.length !== expected.length ||
    !expected.every(([binding, service, entrypoint]) =>
      services.some(
        (s) => s.binding === binding && s.service === service && s.entrypoint === entrypoint && !s.environment,
      ),
    )
  )
    throw new Error('Unexpected production Swarm service binding. Check the target and entrypoint.');
}

export async function checkIssuer(get = fetch) {
  // Never request a token here. Scope discovery is public. The console-only scope must stay private.
  const response = await get(`${issuer}/.well-known/oauth-authorization-server`, {
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
  });
  const metadata = response.ok && (await response.json());
  const scopes = metadata?.scopes_supported;
  if (
    metadata?.issuer !== issuer ||
    !Array.isArray(scopes) ||
    !scopes.includes('swarm:run') ||
    !scopes.includes('swarm:read') ||
    scopes.includes('swarm:manage')
  ) {
    throw new Error(
      'The production issuer does not advertise the expected Swarm scopes. Deploy the account server first.',
    );
  }
}

// No provider keys are supplied by CI. Fields read from Cloudflare never leave this function
// except as names and types. The only generated credential is the internal request-signing key.
export function workerBindings(account, token, request = fetch) {
  const call = async (worker, action, data) => {
    try {
      const response = await request(
        `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${worker}/${action}`,
        {
          method: data ? 'PUT' : 'GET',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(20000),
          ...(data ? { body: JSON.stringify(data) } : {}),
        },
      );
      if (response.ok) {
        const body = await response.json();
        if (body.success === true && body.result) return body.result;
      }
    } catch {
      /* Do not echo a response or a request containing a credential. */
    }
    throw new Error(`Could not verify ${worker} ${action}. Check production Worker access.`);
  };
  return {
    async names(worker) {
      const { bindings } = await call(worker, 'settings');
      if (!Array.isArray(bindings)) throw new Error(`Missing binding metadata for ${worker}`);
      return new Map(bindings.map(({ name, type }) => [name, type]));
    },
    async provision(worker, text) {
      await call(worker, 'secrets', { name: signing, type: 'secret_text', text });
    },
  };
}

// Only the serialized production deploy job can get here. Never rotate an existing pair or
// try to reconstruct a lost half. Operators repair an interrupted write before the next attempt.
export async function prepareProductionSwarm(api, vars) {
  const [gw, rt, gh] = await Promise.all([gateway, runtime, github].map((name) => api.names(name)));
  // The subscriber path selects a different provider. It must never admit work with only
  // half of the binding in place, nor turn a subscriber into the default for anyone else.
  const subscriber = [
    [gw, 'SWARM_OPENCODE_OWNER'],
    [rt, 'SWARM_OPENCODE_OWNER'],
    [rt, 'OPENCODE_API_KEY'],
  ];
  if (subscriber.some(([b, n]) => b.has(n)) && !subscriber.every(([b, n]) => b.get(n) === 'secret_text')) {
    throw new Error('Incomplete production subscriber credentials. Check the owner pair and runtime provider key.');
  }
  if (rt.has('DEEPSEEK_API_KEY') && rt.get('DEEPSEEK_API_KEY') !== 'secret_text') {
    throw new Error('The production provider credential must be a Worker secret.');
  }
  const paired = [gw, rt].every((bindings) => bindings.get(signing) === 'secret_text');
  if (!paired && (gw.has(signing) || rt.has(signing)))
    throw new Error(
      'Incomplete production signing pair. Reconcile SWARM_RUNTIME_KEY on the gateway and runtime before retrying.',
    );
  const ready =
    ['GITHUB_APP_ID', 'GITHUB_APP_CLIENT_ID'].every((k) => ['plain_text', 'secret_text'].includes(gh.get(k))) &&
    ['GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_CLIENT_SECRET'].every((k) => gh.get(k) === 'secret_text');
  if (
    vars.SWARM_GITHUB_TRIGGERS_ENABLED === 'true' &&
    (!ready || gw.get('SWARM_GITHUB_WEBHOOK_SECRET') !== 'secret_text')
  ) {
    throw new Error('GitHub triggers require a production App and webhook secret.');
  }
  if (!paired) {
    const key = randomBytes(48).toString('base64url');
    await api.provision(runtime, key);
    await api.provision(gateway, key);
    for (const name of [runtime, gateway]) {
      if ((await api.names(name)).get(signing) !== 'secret_text')
        throw new Error('Production signing key installation incomplete.');
    }
  }
  if (rt.get('DEEPSEEK_API_KEY') !== 'secret_text')
    console.log('Direct model not provisioned. Production starts require runtime confirmation.');
  if (!ready && vars.SWARM_GITHUB_ENABLED === 'true') {
    console.log('Production GitHub App not provisioned. Deferring GitHub connections, drafts and CI repair.');
    return ['--var', 'SWARM_GITHUB_ENABLED:false', '--var', 'SWARM_CI_FIX_ENABLED:false'];
  }
  return [];
}
