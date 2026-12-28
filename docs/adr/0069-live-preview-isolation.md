# ADR 0069: A live preview runs on a domain of its own

Status: accepted as a design for [#252](https://github.com/bestagentkits/agentkit-mcp/issues/252) and
[#254](https://github.com/bestagentkits/agentkit-mcp/issues/254) on 2026-12-24 by the owner-directed run that
prepared it. The owner chose the domain and the abuse address. **Built, not released:** the sandbox server,
the preview Worker ([`apps/swarm-preview`](../../apps/swarm-preview/README.md)), the runtime's `PreviewGate`, the
agent tools, the gateway route and the run page exist and are tested locally. Nothing is deployed to the preview
domain, and it is off everywhere until the settings of [release and deploy](../release-and-deploy.md#previews-on-staging)
are made. It builds on the runtime of [ADR 0049](0049-swarm-execution-contracts.md).

## Context

A person whose agent builds an app wants to open it while the work goes on, also on a phone. The app is code
that nobody has reviewed, written by a model that may have read hostile text. It would run in the browser
that is signed in to the gateway.

Today nothing outside can reach a workspace. The sandbox Worker has no route, its containers start with
`enableInternet: false` and may only read the approved repository and the package registries
([`egress.ts`](../../apps/swarm-sandbox/src/egress.ts)), and every process of the workspace user ends with its
command ([`scripts.ts`](../../apps/swarm-sandbox/src/scripts.ts)). A preview opens a way in, so it needs rules
first. The existing tool `swarm_preview` is something else: it quotes a run before it starts.

## Decision

The numbers below are the planned values. Once code exists, it owns them.

1. **A separate registrable domain, `devpocket.app`.** Agent code never runs on a gateway name or on another
   site of ours. A subdomain of `agentkit.best` would be the same site as the gateway, so `SameSite` would no
   longer hold requests back and pages could set cookies for the shared parent. The gateway will refuse to
   start when the preview domain equals, contains, lies under or shares its last two labels with any origin it
   is configured with. This also refuses unrelated names under `co.uk`, which is the safe mistake.
2. **One origin for each start.** The address is `https://<run>-<random><tag>.devpocket.app/`, one label of 63
   characters: the 32 hex digits of the run id, 10 random characters and a keyed tag of 20 over both. Every
   start gets new random characters, so no preview inherits host-only cookies, storage or a service worker,
   and an old address is refused. The tag is checked before anything is looked up, so invented addresses
   create no stored objects. The address is no secret and opens nothing by itself.
   `https://open.devpocket.app/` holds our frame page and never agent content.
3. **The agent makes a preview ready; only the owner opens it.** The run must have been approved or started
   with a capability for it. Opening passes the check that decisions about a run pass today: the person, on
   the console's client, with a token no agent holds
   ([`service.ts`](../../packages/core/src/swarm/service.ts)). The agent is given neither an address nor a grant.
4. **Signing in carries no gateway credential.** The gateway asks the runtime for a random grant, valid for 60
   seconds and one use, and sends the browser to the frame page with it behind `#`. Browsers do not send that
   part to servers. The grant is exchanged at the app's address for a random session in a `__Host-` cookie
   with `HttpOnly`, `Secure` and `SameSite=Strict`. The run stores only hashes of both. At most two sessions
   are open per preview. A session ends 10 minutes after its last renewal. An open run page renews it, and
   each renewal passes the gateway's normal checks. Those are offline: a revoked grant, a removed scope or a
   disabled account counts only once the access token has expired ([auth
contract](../auth-contract.md#revocation-rotation-and-lifetime)). The console's own cookie is `__Host-` too
   ([`session.ts`](../../packages/core/src/console/session.ts)), so it stays on the gateway's host. No gateway
   cookie or token is ever sent to the preview domain, and the gateway carries no preview traffic.
5. **Every request is checked again.** The preview Worker has no route to commands, files or keys. It asks the
   runtime whether the session is valid for exactly this preview and whether the preview is live, and may
   reuse a yes for 5 seconds. No answer means no. It refuses ordinary requests without `Sec-Fetch-Site`, from
   another site or another preview, outside our frame, and for service worker scripts. Our frame page may only
   load the app, hand over the grant and ask whether the preview is still open. A WebSocket handshake is
   decided by the session and an `Origin` that is exactly this address, not by `Sec-Fetch-Site`. The sandbox
   also demands a random value that belongs to this preview, so a broken preview Worker reaches only previews
   that were opened through it.
6. **Cookies of an app are kept apart in the Worker.** Each cookie the app's server sets is renamed to
   `__Host-app-<name>` without a domain. Only cookies with that prefix go back to the server, under their old
   name. Another preview cannot plant such a cookie, and cookies from elsewhere on the domain do not reach the
   app's server. Our session cookie is removed before the app sees a request.
7. **The page is limited in the browser.** It runs in an `iframe` that allows scripts, its own origin, forms
   and dialogs, but no pop-ups, downloads or navigation of the tab. Its content policy allows only its own
   address, inline code, `eval`, `data:` and `blob:`, which development servers need, forms only to itself,
   and only our frame page as parent. The Worker sets that policy, passes on a fixed list of response headers,
   and adds `no-store`, `noindex`, `no-referrer` and `nosniff`. A redirect to another site is refused. A bar
   the app cannot cover says that this is an unreviewed preview.

   The frame page has a policy of its own, in two steps, because the Worker never sees which app it is for:
   that stands behind `#`. The response header refuses embedding anywhere (`frame-ancestors 'none'`, which
   works only in a header) and limits `frame-src` to `https://*.devpocket.app`. That alone would still allow
   other previews and the names in use. The page's own script therefore accepts only a label of the exact form
   above, and adds a second policy as a `meta` element whose `frame-src` is that one address, before it creates
   the frame. Both policies apply, so the narrower one decides. If the label does not fit, no frame is
   created. The script cannot check the keyed tag; the Worker does that when the app's address is requested.

8. **Internet access stays off, and one port is reached from inside.** The sandbox object connects to the port
   that it recorded when the agent started the server, never to one a visitor names. The container gets no
   public address. `Host` and `Origin` become `localhost` with that port; `cf-*` and forwarding headers are
   removed. HTTP and WebSockets pass, since hot reload needs both. One server runs per workspace, as the same
   user as any command and without a credential. It is paused while a change is captured, so a saved change
   is still exact; if it cannot be paused, it is ended. Visits wait for that, up to 5 seconds.
9. **It ends early and by itself.** The owner or the agent closes it, or it ends with the server, a pause, a
   cancel, a revoke, any stop of the person's agents, an agent that waits, ends or is replaced, 10 minutes
   without work, the paid time, or the deadline of the run. The run marks it closed before it asks the
   sandbox. From then on new requests are refused within 5 seconds and WebSockets close within 30. That does
   not stop a page the browser has already loaded. Our frame page therefore asks every few seconds whether the
   preview is still open, and removes the app's frame when it is not or when no answer comes. If the runtime
   cannot be reached, the gateway keeps the stop, repeats it and shows "Stopping" until it arrives. It renews
   no session of a run with a kept stop, so sessions run out within 10 minutes of the stop. The operator can
   turn off all previews, or those of one owner or run.
10. **Watching costs no workspace time.** A visit never starts a container, buys time or counts as work for the
    idle limit. Preview is offered only for runs whose price list counts workspace time; the gateway submits runs with such a price list. Traffic is limited to 200 MB per preview, 20 requests at once and 4 WebSockets. It
    is not in the run's cost, and the console says "not measured" rather than zero.
11. **Names already in use stay out.** `api`, `api.beta` and `api.dev` on this domain serve something else, so
    the route of the preview Worker must exclude them, and a check before and after its deployment must show
    that they still answer. The former website at the bare domain and `www` was stopped at the owner's request.
    The bare domain will say what the domain is for and how to report abuse.
12. **One environment owns the names.** Staging and production cannot both serve `*.devpocket.app`. Staging
    gets them first. Before production offers previews, staging has to give them up or get another domain.
13. **Abuse reports go to `abuse@devpocket.app`,** which is shown on the bare domain. A report can be
    answered by blocking the run or its owner, effective with the next check.
14. **A self-hosted gateway brings its own domain.** Its operator needs the Swarm runtime and sandbox, the
    preview Worker, and a domain with a wildcard record and certificate that serves nothing else. Without a
    domain, preview is unavailable: no button, no capability, and everything else works.

## The domain is one site

Browsers treat every name under `devpocket.app` as the same site: all previews, the frame page, and the names
in use for something else. Separate origins still keep storage and page content apart. These things remain:

- A page script can set a cookie for the whole domain. Browsers then send it to other previews and to the
  other names too. The Worker keeps it from the servers of apps, but scripts of other previews can read it,
  and very many cookies can block previews in that browser.
- Cookies that the former website set for the whole domain may still be in browsers. Where they lack `HttpOnly`,
  page scripts can read them. The frame page will delete those it can see before it loads an app.
  It cannot tell whose they are, so it also deletes cookies that `api`, `api.beta` or `api.dev` set for the
  whole domain without `HttpOnly`, which could sign the person out there.
- `SameSite` does not protect the other names from a preview page. They must not rely on it, must keep their
  cookies on their own host, and must not trust the domain as an origin. Moving them away is better.

A place on the Public Suffix List would make each preview a site of its own. It is no condition, because a
project of this size may be declined, and nobody controls when browsers take up an entry.

## Measured and not measured

A trial on Cloudflare on 2026-12-24 used the shipped sandbox and a small container that imitates the planned
behaviour. It was removed afterwards and proves nothing about the preview as it was built later.

| Question                                              | Observed                                                                            |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Is a port reachable with internet off?                | Yes, through two service bindings, in 48 to 107 ms                                  |
| Does a WebSocket pass the same way?                   | Yes, with its subprotocol; echoes took 22 to 24 ms                                  |
| Can the server pause for a capture?                   | Three times out of three, for 1.6 to 2.6 s with 20,000 files, 1,800 of them changed |
| Does our idle alarm fire under visits?                | Yes, on time, in the imitation                                                      |
| Does an open, quiet WebSocket keep a container alive? | No                                                                                  |
| Does a container end when it is told to?              | Its process ended 30 and 70 ms after the call                                       |

Not measured:

- whether a visit alone resets Cloudflare's inactivity timer. A visited container lived longer, but its object
  also restarted, which sets the timer again. That timer is therefore no limit to rely on: our idle alarm and
  the end of the paid time are;
- the idle stop of the shipped sandbox under visits;
- the invoice. Only usage data was read;
- whether a real message to the abuse address arrives. Forwarding is set up;
- the frame, its removal after a close, the content policies, the cookie rules and the request headers on
  WebSocket handshakes in real browsers, Safari on iOS included;
- whether the names in use set cookies for the whole domain that the frame page would delete;
- whether a usual development server fits in the container beside the agent's work.

Apart from the invoice, all of these and the exclusion of the names in use must be checked before release.

## Rejected alternatives

- **A path or a subdomain of the gateway.** Agent code would run on the gateway's origin or site.
- **One fixed address for all previews.** They would share cookies, storage and service workers.
- **A public address for the container, or a link that works for whoever has it.** A forwarded link would be
  public access, and nothing could end it for one person.
- **Traffic through the gateway.** Agent content would come close to its origin, and it would no longer be
  light and stateless.
- **Signed sessions without a lookup.** They cannot be ended within seconds.
- **A frame inside the console.** It would weaken the console's own content policy.
- **A frame without its own origin.** Apps would lose cookies and storage, and many would break.
- **A registrable domain for each owner.** Cost and set-up for everyone, to close the small rest named above.
- **Internet access for the workspace.** A preview does not need it, and the limits of the sandbox would go.

## Consequences

- **A page can still send workspace content out through the owner's browser.** The container has no internet, but
  the browser has. The policy and the frame block the usual ways; they are no guarantee, because browsers
  differ on navigation inside a frame and WebRTC is not reliably covered. The person therefore reads before
  opening: "Made by the agent and not reviewed. It may send out what it shows. Do not enter passwords." That
  text stays even when all browser tests pass.
- A page can imitate a sign-in, and an owner can hand a fresh link to somebody else. The bar, the short grant,
  the two sessions and the block limit this; they do not prevent it.
- **Losing access to the gateway does not end a preview at once.** Sessions end up to 10 minutes after the
  gateway stops accepting the person's token. After a disabled account, a revoked grant or a lost scope, that
  can be as late as the token's expiry. A copied console cookie can work longer, up to the console's own limit
  ([threat model](../threat-model.md#open-gaps)). Closing the preview or stopping the run is the fast way.
- **A page that is already open can outlive a close.** Until the frame is removed, its script runs, it shows
  what it has, and it can use the ways out named above. If the frame page cannot run its check, for example in
  a suspended tab or because the app keeps the browser busy, that lasts until the check runs again or the tab
  is closed. The console says after a close that open preview tabs should be closed too.
- Apps that load code, fonts or data from other sites show without them. The agent has to bundle them.
- Cookies written by page script do not reach the app's server.
- The preview ends when the agent finishes or waits. Keeping it open for a while costs paid time and needs a
  decision of its own.
- After a command returns, the server may go on changing files until the next capture. Today nothing can.
- Swarm gets a fourth Worker and a domain to look after, abuse reports included.
