/** The real sandbox Worker with its outside world replaced by the local upstream. */
import { WorkerEntrypoint } from 'cloudflare:workers';
import * as real from '../../src/index.js';
import { deleteSnapshot } from '../../src/native-snapshots.js';
import type { SandboxEnv } from '../../src/sandbox.js';

export { SandboxService } from '../../src/index.js';

type TestEnv = SandboxEnv & { UPSTREAM: string; TEST_TOKEN: string };

const toUpstream = (env: SandboxEnv, url: string) => url.replace('https:/', (env as TestEnv).UPSTREAM);

export class OutboundGateway extends real.OutboundGateway {
  protected override send(request: Request): Promise<Response> {
    return fetch(new Request(toUpstream(this.env, request.url), request));
  }
}

export class SwarmSandbox extends real.SwarmSandbox {
  protected override readonly idleMs = this.ctx.id.name === 'idle' ? 3_000 : 600_000;

  /** Local images have only a tag. */
  protected override imageDigest(): string {
    return `sha256:${'a'.repeat(64)}`;
  }

  protected override deleteSnapshot(id: string): Promise<boolean> {
    return deleteSnapshot({ accountId: 'local', token: 'local' }, id, (url, init) =>
      fetch(toUpstream(this.env, String(url)), init),
    );
  }
}

export class TestCredentials extends WorkerEntrypoint<TestEnv> {
  token({ repositoryId }: { repositoryId: number }): string | null {
    return repositoryId === 2 ? this.env.TEST_TOKEN : null;
  }
}

export default real.default;
