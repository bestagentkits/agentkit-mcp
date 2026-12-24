# Swarm preview

The Cloudflare Worker that shows the owner of a Swarm run the app an agent is building, on a domain of its
own. Why it is built this way is in
[ADR 0069](../../docs/adr/0069-live-preview-isolation.md).

> **Not deployed.** The runtime offers `PreviewGate` and the gateway issues entries, both tested locally. No
> route exists. See [Not verified](#not-verified) and
> [Previews on staging](../../docs/release-and-deploy.md#previews-on-staging).

## Addresses

| Host                            | What it answers                                             |
| ------------------------------- | ----------------------------------------------------------- |
| `<domain>`                      | What the domain is for and where to report abuse            |
| `open.<domain>`                 | Our frame page. It never shows agent content at this origin |
| `<run><random><tag>.<domain>`   | One start of one preview: `<32 hex>-<10 base32><20 base32>` |
| everything else, `api` included | Refused without asking anybody                              |

`mintLabel` in [`src/label.ts`](src/label.ts) makes the address of an app from the run id, fresh random bytes
and the key. The tag is checked before anything is looked up.

## Opening a preview

The console sends the browser to `https://open.<domain>/#app=<label>&grant=<grant>`. The frame page removes
the grant from the address bar and keeps `#app=<label>`, so that a reload asks whether the session still
holds and loads the app again. It hands the grant to the app's address, which answers with a `__Host-` session
cookie, and loads the app in a sandboxed frame under a bar that says the preview is unreviewed. It asks every
few seconds whether the preview is still open and removes the frame when it is not, or when no answer comes.

## What an app can rely on

- At most 20 requests run at once for one preview. The next ones wait up to 10 seconds for a place, so that
  a development server that serves each module by itself still loads. Places are not given out in order of
  arrival: a new or later request may get one before a request that has waited longer.
- An app cannot show its own pages in a frame: only the frame page may be their parent.
- Only listed response headers reach the browser (see [`src/headers.ts`](src/headers.ts)).

## What the runtime has to provide

One service binding, `RUNTIME`, to the interface in [`src/runtime.ts`](src/runtime.ts). Its comments are the
contract: `exchangeGrant`, `checkSession`, `reserveTraffic` and `fetch`.

The Worker keeps nothing that survives it. Its counts of open requests, open sockets and traffic hold for one
instance only, so the runtime has to hold the total of the traffic and count the open connections over all
instances.

## Set up

The environment needs the variable `PREVIEW_DOMAIN` and the secret `PREVIEW_LABEL_KEY` (at least 32
characters), and the runtime binding in [`wrangler.jsonc`](wrangler.jsonc). Until all three are there, every
request is refused.

The flag `enable_request_signal` in [`wrangler.jsonc`](wrangler.jsonc) lets a request that the visitor gave
up free its place. Invocation logs and traces are off there, because both would record addresses with paths
of the app.

No route is declared. A route for the wildcard of the domain must exclude `api`, `api.beta` and `api.dev`,
which serve something else; check that they answer before and after. One environment owns the names, so there
is only staging for now.

## Not verified

- Anything on Cloudflare: routes, the certificate, the service binding, WebSockets across it, timers in an
  open response or socket, and the traffic of a real development server.
- When `request.signal` fires on Cloudflare. A local `workerd` fires it for a reset connection, not for a
  plain close before the answer's headers; then the place is freed by the 30 second limit.
- What the observability settings record on Cloudflare.
- Safari, iOS included, and Firefox. The flow was tried once by hand in Chromium against a local `workerd`.
- That the frame page deletes cookies of the former website, and that the reserved names keep answering.

## Test

```sh
pnpm test
```

Runs in Node with a fake runtime, and [`test/workerd.test.ts`](test/workerd.test.ts) runs the Worker under
`wrangler dev` on localhost. No Cloudflare account is needed.
