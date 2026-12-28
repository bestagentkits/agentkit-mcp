import { Access } from './access.js';
import { type Platform, serveApp } from './app.js';
import { framePage } from './frame-page.js';
import { MIN_KEY_LENGTH, parseHost } from './label.js';
import { about, refused, unreachable } from './pages.js';
import type { PreviewRuntime } from './runtime.js';
import { Traffic } from './traffic.js';

export interface PreviewEnv {
  /** The registrable domain that serves previews and nothing of ours besides. */
  PREVIEW_DOMAIN?: string;
  /** Secret: the key of the tag in an app's address. */
  PREVIEW_LABEL_KEY?: string;
  RUNTIME?: PreviewRuntime;
}

/** Refuses everything until domain, key and runtime are all set. */
export function createPreviewHandler(env: PreviewEnv, platform: Platform, now: () => number = Date.now) {
  const { PREVIEW_DOMAIN: domain, PREVIEW_LABEL_KEY: key, RUNTIME: runtime } = env;
  const ready =
    domain && /^([a-z0-9-]+\.)+[a-z]{2,}$/.test(domain) && key && key.length >= MIN_KEY_LENGTH && runtime
      ? { domain, key, runtime, access: new Access(runtime, now), traffic: new Traffic(runtime, now), platform }
      : null;

  const answer = async (request: Request, shownIn: (ancestors: string) => void): Promise<Response> => {
    if (!ready) return refused();
    const url = new URL(request.url);
    // A port or plain HTTP would make another origin than the one the rules are written for.
    if (url.protocol !== 'https:' || url.port) return refused();
    const host = await parseHost(url.hostname, ready.domain, ready.key);
    if (host.kind === 'bare') {
      return url.pathname === '/' && request.method === 'GET' ? about(ready.domain) : refused();
    }
    if (host.kind === 'frame') return framePage(request, url.pathname, ready.domain) ?? refused();
    if (host.kind !== 'app') return refused();
    const frameOrigin = `https://open.${ready.domain}`;
    shownIn(frameOrigin);
    return serveApp(ready, {
      request,
      url,
      preview: { runId: host.runId, label: host.label, domain: ready.domain },
      frameOrigin,
    });
  };

  // Whatever fails, the answer is ours, with our headers, and says nothing about the failure.
  return async (request: Request): Promise<Response> => {
    let ancestors: string | undefined;
    try {
      return await answer(request, (origin) => {
        ancestors = origin;
      });
    } catch {
      return unreachable(ancestors);
    }
  };
}
