import * as z from 'zod/v4';
import { readBoundedText } from '../net/bounded-body.js';
import { CREDENTIAL_LIMITS, parseCredential } from '../upstream/credential.js';

const PAGE_SIZE = 24;
const MAX_PAGES = 32;
const cache = new Map<string, { expires: number; page: ServerCatalog }>();
const cursorSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[\w./:+@=-]+$/);
const registryPage = z.object({
  metadata: z.object({ nextCursor: cursorSchema.optional() }),
  servers: z
    .array(
      z.object({
        server: z.object({
          name: z.string().min(1).max(255),
          title: z.string().max(256).optional(),
          version: z.string().min(1).max(128),
          description: z.string().max(1024),
          websiteUrl: z.string().optional(),
          repository: z.object({ url: z.string().optional() }).optional(),
          remotes: z
            .array(
              z.object({
                type: z.string(),
                url: z.string(),
                headers: z.array(z.object({ name: z.string(), isRequired: z.boolean().optional() })).optional(),
              }),
            )
            .optional(),
          packages: z.array(z.unknown()).optional(),
        }),
        _meta: z.object({ 'io.modelcontextprotocol.registry/official': z.object({ status: z.string() }) }),
      }),
    )
    .max(PAGE_SIZE),
});

export interface RegistryServer {
  name: string;
  title: string;
  version: string;
  description: string;
  endpoints: string[];
  requiredHeaders: Record<string, string[]>;
  publisher: string;
  website: string | null;
  sse: boolean;
  packaged: boolean;
  requiresSetup: boolean;
}

export interface ServerCatalog {
  items: RegistryServer[];
  nextCursor: string | null;
}

// A listing is publisher-supplied metadata. Never fetch a remote, forward its headers,
// substitute variables or send a credential-bearing URL to the connection form.
function publicUrl(value?: string): string | null {
  if (!value) return null;
  if (value.length > 2048 || /[{}?#\\\s]|%7[bd]/i.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function project(page: z.infer<typeof registryPage>): ServerCatalog {
  const items: RegistryServer[] = [];
  for (const { server, _meta } of page.servers) {
    if (_meta['io.modelcontextprotocol.registry/official'].status !== 'active') continue;
    const remotes = server.remotes ?? [];
    const http = remotes.filter((remote) => remote.type === 'streamable-http');
    const headersByUrl = new Map<string, Map<string, string>>();
    let requiresSetup = false;
    for (const remote of http) {
      const url = publicUrl(remote.url);
      if (!url || (!headersByUrl.has(url) && headersByUrl.size >= 8)) {
        requiresSetup = true;
        continue;
      }
      const names = new Map(headersByUrl.get(url));
      try {
        for (const { name, isRequired } of remote.headers ?? []) {
          if (!isRequired) continue;
          // Apply the gateway's credential policy without reading publisher values.
          if (!/^[A-Za-z0-9_-]{1,64}$/.test(name) || name === '__proto__') throw new Error('Invalid header');
          parseCredential({ type: 'api_key', headers: { [name]: 'x' } });
          names.set(name.toLowerCase(), name);
          if (names.size > CREDENTIAL_LIMITS.maxHeaders) throw new Error('Too many headers');
        }
        headersByUrl.set(url, names);
      } catch {
        requiresSetup = true;
      }
    }
    items.push({
      name: server.name,
      title: server.title || server.name.split('/').at(-1) || server.name,
      description: server.description,
      version: server.version,
      endpoints: [...headersByUrl.keys()],
      requiredHeaders: Object.fromEntries([...headersByUrl].map(([url, names]) => [url, [...names.values()]])),
      publisher: server.name.split('/')[0] ?? server.name,
      website: publicUrl(server.websiteUrl) ?? publicUrl(server.repository?.url),
      sse: remotes.some((remote) => remote.type === 'sse'),
      packaged: Boolean(server.packages?.length),
      requiresSetup,
    });
  }
  return { items, nextCursor: page.metadata.nextCursor ?? null };
}

function reply(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

/** Authenticated console route. Cache only the bounded public projection, never an owner's connections. */
export async function serverCatalog(url: URL): Promise<Response> {
  const search = url.searchParams.get('search')?.trim() ?? '';
  const cursor = url.searchParams.get('cursor');
  if (
    (search && (search.length < 3 || search.length > 100 || !/^[\w./ -]+$/.test(search))) ||
    (cursor !== null && !cursorSchema.safeParse(cursor).success)
  ) {
    return reply(
      { error: 'invalid_request', message: 'Use 3–100 characters of a server name or reset the search.' },
      400,
    );
  }
  const upstream = new URL('https://registry.modelcontextprotocol.io/v0.1/servers');
  upstream.searchParams.set('version', 'latest');
  upstream.searchParams.set('limit', String(PAGE_SIZE));
  if (search) upstream.searchParams.set('search', search);
  if (cursor) upstream.searchParams.set('cursor', cursor);
  const saved = cache.get(upstream.href);
  if (saved && saved.expires > Date.now()) return reply(saved.page);
  try {
    const response = await fetch(upstream.href, {
      headers: { Accept: 'application/json' },
      redirect: 'manual',
      credentials: 'omit',
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Registry unavailable');
    }
    const page = project(registryPage.parse(JSON.parse(await readBoundedText(response, 1024 * 1024))));
    const oldest = cache.keys().next().value;
    if (cache.size >= MAX_PAGES && oldest) cache.delete(oldest);
    cache.set(upstream.href, { page, expires: Date.now() + 60_000 });
    return reply(page);
  } catch {
    return reply(
      { error: 'registry_unavailable', message: 'The MCP Registry could not be read. Retry or add a custom server.' },
      502,
    );
  }
}
