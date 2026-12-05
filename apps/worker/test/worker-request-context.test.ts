import { afterEach, describe, expect, it, vi } from 'vitest';

// The gateway module's background hook and the app are replaced so the test drives the Worker's own
// wiring: which request's execution context keeps an immediately delivered event alive.
const hooks = vi.hoisted(() => ({
  background: undefined as ((work: Promise<unknown>) => void) | undefined,
  gate: undefined as Promise<void> | undefined,
}));

vi.mock('@agentkit-mcp/core', async (importOriginal) => {
  const core = await importOriginal<typeof import('@agentkit-mcp/core')>();
  return {
    ...core,
    createGatewayModule: (options: Parameters<typeof core.createGatewayModule>[0]) => {
      hooks.background = options?.background;
      return core.createGatewayModule(options);
    },
    createGatewayApp: () => ({
      async fetch(request: Request) {
        // The committing request awaits before it commits, while another request runs to the end.
        if (new URL(request.url).pathname === '/commit') {
          await hooks.gate;
          hooks.background?.(Promise.resolve('delivered'));
        }
        return new Response('ok');
      },
    }),
  };
});

const { default: worker } = await import('../src/index.js');

const env = {
  MCP_RESOURCE_URL: 'https://staging.mcp.agentkit.best/mcp',
  OAUTH_ISSUER: 'https://staging.agentkit.best',
  AUTH_MODE: 'optional',
  DEPLOY_ENV: 'staging',
} as const;

describe('worker request context', () => {
  afterEach(() => {
    hooks.gate = undefined;
  });

  it('keeps an event a request commits alive under that request, not the most recent one', async () => {
    expect(hooks.background).toBeTypeOf('function');
    let release: () => void = () => undefined;
    hooks.gate = new Promise<void>((resolve) => (release = resolve));
    const committing = { waitUntil: vi.fn() };
    const later = { waitUntil: vi.fn() };

    const first = worker.fetch(new Request('https://staging.mcp.agentkit.best/commit'), env, committing);
    await worker.fetch(new Request('https://staging.mcp.agentkit.best/other'), env, later);
    release();
    await first;

    const delivered = committing.waitUntil.mock.calls.filter(([work]) => work instanceof Promise);
    expect(delivered).toHaveLength(1);
    expect(later.waitUntil).not.toHaveBeenCalled();
  });
});
