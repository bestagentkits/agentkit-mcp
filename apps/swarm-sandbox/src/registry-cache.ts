/** Only the broker writes this cache. Never accept an uploaded package, local tree or HTTP response from a sandbox. */
interface RegistryCache {
  match(key: Request): Promise<Response | undefined>;
  put(key: Request, value: Response): Promise<void>;
}
const archive =
  /^(?:https:\/\/registry\.(?:npmjs\.org|yarnpkg\.com)\/[^?#]+\/-\/[^/?#]+\.tgz|https:\/\/files\.pythonhosted\.org\/packages\/[a-f0-9]{2}\/[a-f0-9]{2}\/[a-f0-9]+\/[^/?#]+\.(?:whl|tar\.gz))$/;

/** Called only after the broker accepted this exact request and removed client credentials. */
export async function registryRead(
  request: Request,
  scope: string | undefined,
  download: (request: Request) => Promise<Response>,
  store: () => Promise<RegistryCache>,
) {
  if (
    !scope ||
    !/^[a-f0-9]{64}$/.test(scope) ||
    request.method !== 'GET' ||
    request.headers.has('range') ||
    !archive.test(request.url)
  )
    return download(request);
  const cache = await store().catch(() => null);
  if (!cache) return download(request);
  const key = new Request(request.url + '?ak-scope=' + scope);
  const cached = await cache.match(key).catch(() => undefined);
  if (cached) return cached;
  const response = await download(new Request(request.url, { redirect: 'manual' }));
  const size = Number(response.headers.get('content-length'));
  if (
    response.status !== 200 ||
    !(size > 0 && size <= 8_388_608) ||
    response.headers.has('set-cookie') ||
    response.headers.has('content-encoding') ||
    /private|no-store|no-cache/i.test(response.headers.get('cache-control') ?? '')
  )
    return response;
  const safe = new Response(response.clone().body, {
    headers: { 'content-type': 'application/octet-stream', 'cache-control': 'public, max-age=900' },
  });
  // Cache storage is optional. The frozen installer still checks integrity on each read.
  await cache.put(key, safe).catch(() => {});
  return response;
}
