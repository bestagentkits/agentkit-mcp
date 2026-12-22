export interface SnapshotApi {
  accountId: string;
  token: string;
}

/**
 * Whether a native snapshot is gone. Only a 404 confirms a deletion. The API refuses it while
 * another snapshot builds on this one or a container still uses it; the caller tries again later.
 */
export async function deleteSnapshot(api: SnapshotApi, id: string, send: typeof fetch = fetch): Promise<boolean> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${api.accountId}/containers/snapshots/${encodeURIComponent(id)}`;
  const request = { method: 'DELETE', headers: { authorization: `Bearer ${api.token}` } };
  const first = await send(url, request);
  if (first.status === 404) return true;
  return first.ok && (await send(url, request)).status === 404;
}
