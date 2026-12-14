import * as z from 'zod/v4';
import { readBoundedText } from '../net/bounded-body.js';
import { libraryDocument } from '../skills/library-document.js';
import { SKILLX_DEFAULT_BASE_URL, SkillxClient } from '../skillx/client.js';
import { SkillxError } from '../skillx/errors.js';
import { checkPublisher } from '../skillx/identity.js';
import { pickLatestStable } from '../skillx/release-selection.js';
import { isValidVersion } from '../skillx/schema-fields.js';
import type { SkillxSearchHit } from '../skillx/search.js';
import { buildReleaseSkill } from '../skillx/skillx-skill-provider.js';
import type { VerifiedRelease } from '../skillx/verify.js';

interface Release
  extends Pick<
    VerifiedRelease,
    | 'identity'
    | 'version'
    | 'channel'
    | 'createdAt'
    | 'releaseDigest'
    | 'keyId'
    | 'treeSize'
    | 'publisher'
    | 'sourceProvenance'
  > {
  preview: string;
  adaptedName?: boolean;
  fileCount: number;
  scriptCount: number;
  versions: string[];
  keysUnavailable: boolean;
}

export interface SkillCatalog {
  starter?: { identity: string; version: string };
  listings: SkillxSearchHit[];
  packages: string[];
  nextCursor?: string;
  browseUnavailable?: boolean;
  searchUnavailable?: boolean;
  release?: Release;
  candidates?: string[];
}

const page = z.object({
  result: z.object({
    skills: z.array(z.object({ _meta: z.object({ 'sh.skillx/release': z.object({ package: z.string() }) }) })).max(20),
    nextCursor: z.string().max(512).optional(),
  }),
});

// Public SkillX search and the signed package index are separate catalogs. A package
// name from either index is advisory until getManifest verifies the selected version.
type RegistryFetch = (url: string, init: RequestInit) => Promise<Response>;
// Workers require the global receiver even when the client stores the fetch function.
const registryFetch: RegistryFetch = (url, init) => globalThis.fetch(url, init);
async function browse(client: SkillxClient, cursor: string | null, request: RegistryFetch): Promise<SkillCatalog> {
  const protocol = '2026-07-28';
  const response = await request(`https://${client.host}/api/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'Mcp-Method': 'skills/list', 'MCP-Protocol-Version': protocol },
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'skills/list',
      params: {
        cursor: cursor || undefined,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': protocol,
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('SkillX index unavailable');
  }
  const { result } = page.parse(JSON.parse(await readBoundedText(response, 4 << 20)));
  const packages = new Set<string>();
  for (const skill of result.skills) {
    const identity = skill._meta['sh.skillx/release'].package;
    try {
      checkPublisher(identity, 'skillx');
      packages.add(identity);
    } catch {
      // Reserved kit publishers cannot be installed through the public library.
    }
  }
  return { listings: [], packages: [...packages], ...(result.nextCursor && { nextCursor: result.nextCursor }) };
}

const reply = (data: SkillCatalog | { error: string; message: string }, status = 200) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });

export async function skillCatalog(
  url: URL,
  baseUrl = SKILLX_DEFAULT_BASE_URL,
  request: RegistryFetch = registryFetch,
): Promise<Response> {
  return readCatalog(url.searchParams, new SkillxClient({ baseUrl, timeoutMs: 5000, fetch: request }), request);
}

export async function readCatalog(
  params: URLSearchParams,
  client: SkillxClient,
  request: RegistryFetch = registryFetch,
): Promise<Response> {
  const q = params.get('q')?.trim() ?? '';
  const cursor = params.get('cursor');
  const identity = params.get('identity');
  const version = params.get('version');
  if (
    (cursor && cursor.length > 512) ||
    (q && (q.length > 128 || !/^[a-z0-9]+(?: [a-z0-9]+)*$/.test(q))) ||
    (version && !isValidVersion(version))
  ) {
    return reply(
      { error: 'invalid_request', message: 'Enter keywords or @publisher/skill with an optional exact version.' },
      400,
    );
  }
  try {
    if (identity) {
      const entries = await client.listReleases(identity);
      const versions = entries
        .filter((e) => e.state === 'published' && isValidVersion(e.version))
        .map((e) => e.version)
        .slice(0, 500);
      let target: string;
      try {
        target = version || pickLatestStable(identity, entries);
      } catch (error) {
        if (error instanceof SkillxError && error.code === 'source.no_stable_release' && versions.length)
          return reply({ listings: [], packages: [], candidates: versions });
        throw error;
      }
      const { value, warnings } = await client.getManifest({ identity, version: target });
      if (value.provider === 'kit')
        return reply({ error: 'entitlement_required', message: 'Kit content needs an entitlement.' }, 403);
      let preview = '';
      let adaptedName = false;
      await buildReleaseSkill(value, async (file) => {
        const source = (await client.readFile(value, file.path)).value;
        const bytes = libraryDocument(value, source);
        adaptedName = bytes !== source;
        preview = new TextDecoder().decode(bytes.slice(0, 32768));
        return bytes;
      });
      const { channel, createdAt, releaseDigest, keyId, treeSize, publisher, sourceProvenance } = value;
      return reply({
        listings: [],
        packages: [],
        release: {
          identity,
          version: target,
          channel,
          createdAt,
          releaseDigest,
          keyId,
          treeSize,
          publisher,
          sourceProvenance,
          fileCount: value.files.length,
          scriptCount: value.declaredScripts.length,
          keysUnavailable: warnings.includes('keys_unavailable'),
          versions,
          preview,
          adaptedName,
        },
      });
    }
    // An editorial link, never an authorization or version resolution fallback.
    // The detail route rechecks the selected release before offering installation.
    const featured =
      !cursor &&
      client.host === new URL(SKILLX_DEFAULT_BASE_URL).host &&
      (!q || ['plan', 'planning', 'bestagentkits', 'agentkit', 'bestagentkits plan'].includes(q))
        ? { starter: { identity: '@bestagentkits/plan', version: '0.1.0' } }
        : {};
    let browseUnavailable = false;
    if (!q) {
      try {
        const result = await browse(client, cursor, request);
        if (result.packages.length || result.nextCursor) return reply({ ...featured, ...result });
      } catch {
        if (cursor) throw new Error('Cannot continue browsing SkillX');
        browseUnavailable = true;
      }
    }
    try {
      const results = q
        ? await client.searchWithReleases(q, 10)
        : { listings: await client.search('code review', 10), packages: [] };
      return reply({ ...featured, ...results, ...(browseUnavailable && { browseUnavailable }) });
    } catch (error) {
      // A search timeout need not prevent an explicit release check.
      if (featured.starter && error instanceof SkillxError && error.code === 'source.offline')
        return reply({ ...featured, listings: [], packages: [], searchUnavailable: true });
      throw error;
    }
  } catch (error) {
    if (error instanceof SkillxError && error.code === 'source.unsupported')
      return reply(
        {
          error: 'release_unusable',
          message:
            'This release does not meet MCP requirements. Choose a different version or ask the publisher to update it.',
        },
        422,
      );
    if (error instanceof SkillxError) {
      if (error.code === 'source.unauthorized' || error.code === 'identity.reserved_publisher')
        return reply(
          {
            error: 'entitlement_required',
            message: 'Only public releases are available. Paid and kit releases require an entitlement.',
          },
          403,
        );
      if (error.code === 'source.not_found' || error.code === 'source.no_stable_release')
        return reply(
          {
            error: 'not_found',
            message: 'No matching public release. Check the package name or specify an exact version.',
          },
          404,
        );
      if (error.code !== 'source.offline')
        return reply(
          {
            error: 'release_unusable',
            message: 'SkillX data could not be verified. Check the package name or try another version.',
          },
          422,
        );
    }
    return reply(
      {
        error: 'registry_unavailable',
        message: 'SkillX is unavailable. Your installed skills are still in My Skills.',
      },
      502,
    );
  }
}
