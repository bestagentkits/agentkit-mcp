/** What the add-server form derives from an address, so a URL alone is enough. Pure. */

/** The address as typed, with `https://` added when no scheme was written. */
export function withScheme(value: string): string {
  const text = value.trim();
  if (text === '' || /^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return text;
  return `https://${text}`;
}

/** The host a request would go to, or null while the address is not one. */
export function hostOf(value: string): string | null {
  try {
    return new URL(withScheme(value)).host || null;
  } catch {
    return null;
  }
}

/** Hosting domains whose first label names the service, not the domain's owner. */
const HOSTING = [
  'workers.dev',
  'pages.dev',
  'vercel.app',
  'netlify.app',
  'fly.dev',
  'onrender.com',
  'herokuapp.com',
  'run.app',
  'azurewebsites.net',
  'up.railway.app',
  'ngrok.io',
  'ngrok.app',
  'ngrok-free.app',
  'trycloudflare.com',
];
/** Second-level labels of country domains such as `example.co.uk`. */
const SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac']);

const slug = (label: string): string =>
  label
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .slice(0, 32)
    .replace(/[-_]+$/, '');

/** A server name from its host: `https://mcp.linear.app/mcp` gives `linear`. */
export function nameFromUrl(value: string): string {
  const host = hostOf(value)?.replace(/:\d+$/, '').replace(/\.$/, '');
  if (!host) return '';
  // An IP address names nothing.
  if (host.startsWith('[') || /^[\d.]+$/.test(host)) return 'server';
  const labels = host.split('.');
  const hosted = HOSTING.some((domain) => host.endsWith(`.${domain}`));
  if (hosted) return slug(labels[0] ?? '') || 'server';
  if (labels.length > 1) labels.pop();
  if (labels.length > 1 && SECOND_LEVEL.has(labels.at(-1) ?? '')) labels.pop();
  return slug(labels.at(-1) ?? '') || 'server';
}

/** `name`, or `name-2`, `name-3`… when a server already has it. */
export function uniqueName(name: string, taken: ReadonlySet<string>): string {
  if (!name || !taken.has(name)) return name;
  for (let n = 2; ; n++) {
    const candidate = `${name.slice(0, 32 - `-${n}`.length)}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** What a key field sends: a bare key in `Authorization` is a bearer token. */
export function headerValueFor(headerName: string, value: string): string {
  const key = value.trim();
  return headerName.trim().toLowerCase() === 'authorization' && key !== '' && !/\s/.test(key) ? `Bearer ${key}` : key;
}
