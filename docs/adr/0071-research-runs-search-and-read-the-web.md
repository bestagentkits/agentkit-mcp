# ADR 0071: Research runs search and read the public web

Status: accepted for [#310](https://github.com/bestagentkits/agentkit-mcp/issues/310) on 2026-12-24. It
extends [ADR 0049](0049-swarm-execution-contracts.md). Search is off until the operator configures the
runtime, and no request has been made to a real provider or site yet.

## Context

A research run had the tools `web_search` and `web_fetch` with nothing behind them. A result that reads
well can name sources nobody opened, a paid search can be sent twice after a restart, and an address
chosen by a model or a page can point anywhere.

## Decision

1. **One provider behind a narrow interface** in the runtime (`src/web/provider.ts`): search and fetch.
   It is on only with `SWARM_SEARCH_PROVIDER=tavily` and the secret `TAVILY_API_KEY`.
2. **Tavily for search**, basic depth: one credit, [0.008 USD](https://docs.tavily.com/documentation/api-credits)
   pay-as-you-go, read on 2026-12-24. Brave Search was not taken because its
   [terms](https://api-dashboard.search.brave.com/documentation/resources/terms-of-service) allow only
   transient storage of results, and a run keeps them in its files. Tavily's
   [terms](https://www.tavily.com/terms) let it keep queries and results and train models on them; the
   operator accepts that before setting the key.
3. **The runtime fetches pages itself**, free: `https` on the default port to a public host name, no IP
   literal, local name or credential in the address, every redirect checked again (at most five), bounded
   time and size, text only, without scripts. What a page says is handed to the model as data.
4. **A search is money in the run's ledger**, like a model request: its price is reserved as a tool call
   before it is sent, then settled, released when the provider refused it, or kept set aside when nobody
   can say. It is never sent again by itself after a restart. The price belongs to the price list
   `2026-12-24`; a run approved under an earlier one was never told of it and searches nothing.
5. **The runtime keeps the sources**, not the model: one register for the run, with an id per normalised
   address, title, time and content digest, for all its agents.
6. **A research run ends in `report.md` and `sources.json`.** A cited id or address that no tool returned
   is removed and its line marked as unsupported. Pages that could not be read, searches that failed and
   a missing configuration are listed, and also named in the run's summary.
7. **A person hears it before the start**: preview, approval request and start say which provider receives
   the search terms and what a search costs, or that the web is not available.

## Consequences

- A citation shows where to look. Nobody checks that the source says what the line claims.
- Contradictions and missing evidence are what the agent reports, plus what the runtime knows. An empty
  list is not proof of agreement.
- A gateway uses the price list `2026-12-24` only while its runtime says that search is configured. Turning
  search on or off ends approvals that wait under the other list; they are asked for again.
- A public name that resolves to a private address is not looked up by the runtime. It relies on Workers
  having no route to private networks.
- The fetch rules do not cover what only looks like a source: a site named without `https://`, or an id
  written outside brackets, is not checked.
- Gateway and runtime can be deployed in either order: an older runtime cannot say what it reaches, so
  its runs keep the price list `2026-12-23` and search nothing. While a runtime does not answer, an
  approval cannot be used and the call is to be repeated.
- The sandbox of a coding run has its own network and is not covered by the fetch rules.
