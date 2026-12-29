# Swarm Pi pilots

These opt-in changes belong to [#484](https://github.com/bestagentkits/agentkit-mcp/issues/484). No deployment, provider requests or customer data were used for the measurements below. Keep the switches independent. Test the relevant versions of the runtime, gateway and sandbox together before enabling a pilot.

## Long coding sessions · [#488](https://github.com/bestagentkits/agentkit-mcp/issues/488)

Set `SWARM_COMPACTION=on` on the runtime. Only coding runs opt in. [The policy](../apps/swarm-runtime/src/compaction.ts) uses the chosen model’s context window, reserves its configured maximum output and up to 16,384 tokens for tools (one eighth of the window for smaller models), then applies the 75% threshold to the remainder. Pi Durable 1.10 runs a blocking compaction between turns with `backgroundTokens=0`. It keeps the recent quarter of usable context up to 20,000 tokens. Actual tokenization can differ from Pi’s estimate.

The summary uses a tool-free request to the approved model. Each `compact:` operation goes through the existing model reservation, turn, token and money limits. The runtime rechecks access and any referenced documents before it sends the request. Paid and uncertain calls remain visible in the ledger. The [trial exporter](../packages/swarm/src/diagnostics.ts) counts compaction separately. Only ordinary answers acknowledge owner updates or end an assignment.

The runtime rebuilds the assignment, commit, saved work and owner instructions independently of generated notes. It also carries recent file references and the last failed tool excerpt. Treat the notes as untrusted and recheck the working tree and tests. Pi records the operation and result in task memory and places the replacement history head and terminal checkpoint in one commit. A restart after that commit reopens the new history. An interruption before the result was saved can leave an unknown charge. The runtime fails closed on that reservation instead of sending a duplicate summary. A failed summary does not replace the old head. Normal history expiration and deletion still apply.

**Rollback** — unset the switch. Existing Pi summaries stay readable. A pending selection that requires a new summary ends safely if disabled. A run that is near the context limit may need a fresh assignment from its saved checkpoint.

## Bounded reads · [#489](https://github.com/bestagentkits/agentkit-mcp/issues/489)

Deploy the matching GitHub and sandbox services first. Set `SWARM_READ_RANGES=on` on the runtime. `read_file` accepts a path and UTF-16 offset plus up to two more entries in `additional`. `diff` accepts an optional offset. Continue with the returned `next` and `revision`. A stale revision requires a fresh read. Returned items include `start`, `next` and `truncated` and stay in request order.

- Each item consumes a tool call and requires read permission. A late result is discarded after cancellation, dispatch change or lost access. One denied item denies the batch.
- Pi still executes tools sequentially. One workspace RPC holds one serial queue slot and pauses a running preview. One [sandbox command](../apps/swarm-sandbox/src/read-script.ts) scans files concurrently in 64 KiB chunks, including the unread suffix for invalid UTF-8 and NUL bytes. Files can be up to 16 MiB. The response has a 256 KiB budget, an 80 KiB encoded text limit per item and a shared 48,000-character limit. Shell commands, edits and a new workspace session invalidate old revisions.
- An untouched repository uses its pinned commit. The GitHub service verifies and screens one complete blob at a time before slicing it. A workspace diff also undergoes complete patch screening at the source. These two paths still need memory for a full source object outside the agent.
- During a rolling upgrade, an older workspace supports only a fresh single read using its legacy transfer. An older GitHub service with a strict request schema rejects the new `range` argument. The runtime refuses the batch without retrying or opening a workspace. Keep the switch off until GitHub is upgraded. If a service accepts `range` but returns the full blob, the runtime slices that text locally. Only source-side slicing limits the transfer.

**Rollback** — unset the runtime switch to use the original single-read tools. No persisted workspace format needs conversion.

## PDF text and screenshot OCR · [#494](https://github.com/bestagentkits/agentkit-mcp/issues/494)

The supported client opts in with `fileReading: "text-v1"` alongside the existing `files` list of upload IDs. The gateway requires a standard, hosted coding run and a matching signed capability response. A private run, unknown model, unavailable extractor or older runtime is refused. Inline text still has the original 2 MiB per file and 8 MiB aggregate limits. Derived text counts toward those limits.

1. Build the separate parser from `apps/swarm-sandbox/image/Document.Dockerfile` with `apps/swarm-sandbox/image` as its build context. Configure a separate `DocumentParser` Durable Object class and migration, its container image named `parser` and the `DOCUMENT_PARSERS` namespace in the sandbox service. No parser binding or migration is active by default.
2. Bind the gateway’s `SWARM_DOCUMENT_READER` privately to the `DocumentExtraction` entrypoint. Use the existing runtime-to-gateway `SwarmGatewayTools` binding. The parser needs no public route, workspace mount, repository, secrets or network. Set `SWARM_DOCUMENTS=on` on the runtime only after those bindings are available.
3. Upload through the existing artifact service. Preview the run and inspect its source metadata, page count, privacy and retention. Only the finalized upload of the same owner, client and grant can be used. The pilot authorizes all pages of each named file. For a subset, upload only those pages.

The [offline parser](../apps/swarm-sandbox/image/document.py) accepts up to 10 MiB per source, 20 MiB total at the gateway, at most 20 unencrypted PDF pages or a single PNG/JPEG frame up to 12 megapixels. PDFs need a text layer. Image recognition uses English Tesseract. OCR can miss text and does not preserve visual layout. A disposable network-disabled container enforces a 15-second outer timeout. The parser limits CPU per process to 6 seconds, address space per process to 384 MiB, file output to 40 MiB and the encoded transcript to 256 KiB. It rejects malformed, mislabeled, blank and over-limit inputs.

A plain file cannot carry a PDF, PNG or JPEG, even if its bytes are valid UTF-8 or the upload has a generic MIME type. The gateway checks the declared type and file signature at attachment and again on transfer. Request extraction explicitly with the correct type. Start a new request for an old plain approval that fails this check. The gateway screens each extracted page before encoding it and screens the transcript again.

The gateway computes the derived text digest before approval and reproduces it before submission. Only the credential-screened text reaches the runtime. Each source reference records the owner, run, artifact ID, digest, MIME type, size, method, pages, retention, expiry and zero extraction surcharge. Normal model reservations cover the transcript. The [gateway](../packages/core/src/swarm/documents.ts) checks the live run and all uploads at each document read and each model dispatch, including compaction. After either gateway response the agent checks its lease with the run coordinator. A client pause parks the run. During a pause or resume, a temporary gateway refusal postpones the request. Resuming requires a fresh check before returning a read or sending a model request. A cancellation or revocation already recorded by the coordinator blocks a late approval even while its stop notification is in transit. An expired, changed or revoked source blocks further model access. The run’s copies follow its ordinary purge policy. Original uploads keep their own expiry and may be deleted separately by their owner.

**Rollback** — remove the runtime flag and gateway reader binding. New text-only requests continue unchanged. A run already using a reference loses document authority and stops before sending further model input. Purge it normally. Do not substitute another provider or send raw documents on failure.

## Local fixture results

One local run with five synthetic sessions or read samples per arm. The nearest-rank p95 at this sample size is the slowest sample. Figures include local scheduling noise and do not establish production latency or task quality.

| Four large shell outputs per session   | Compaction off | Compaction on |
| -------------------------------------- | -------------: | ------------: |
| Expected final answers                 |            5/5 |           5/5 |
| Total model tokens including summaries |        582,805 |       256,075 |
| Cached input tokens                    |        353,320 |        15,560 |
| Summary calls                          |              0 |            15 |
| End-to-end p95                         |         679 ms |        903 ms |

The scripted Pi provider’s small window forces frequent cuts. Token count fell and so did cache reuse. The added calls raised latency. These simulated tokens do not predict a provider invoice.

| Three 1 MiB files per sample        | Sequential legacy | Paged batch |
| ----------------------------------- | ----------------: | ----------: |
| Sandbox RPCs                        |                 3 |           1 |
| Tool calls charged                  |                 3 |           3 |
| Transfer bytes per sample           |         3,145,728 |      48,227 |
| Largest transfer                    |       1,048,576 B |    48,227 B |
| Peak RSS of fresh Node decode probe |        40,744 KiB |  40,744 KiB |
| Local p95                           |            152 ms |      201 ms |

The legacy column counts raw file bodies and the batch counts the serialized RPC result. Neither includes transport framing. The Node probe decodes a buffer the size of the largest transfer. Local workerd does not expose peak memory of an individual isolate. The measured reduction in transfer size did not translate into faster reads in this fixture.

The offline document fixtures recovered two distinct PDF page strings, and OCR read `Build Passed` from a generated screenshot. The scripted gateway and runtime checks cover citations, expiration, unsupported models, grant withdrawal, cross-owner access, cancellation and deletion. Container deployment and live model interpretation remain untested.

### Reproduce from the repository root

```sh
pnpm --filter @agentkit-mcp/swarm-runtime exec vitest run test/runtime.test.ts test/model-gate.test.ts -t 'metered compaction|bounded range reads|metered model call|referenced documents' --silent=false
pnpm --filter @agentkit-mcp/swarm-sandbox exec vitest run test/sandbox.test.ts -t 'bounded range reads' --silent=false
pnpm --filter @agentkit-mcp/swarm-github exec vitest run test/pinned-read.test.ts
pnpm --filter @agentkit-mcp/core exec vitest run test/swarm/swarm-documents.test.ts
pnpm --filter @agentkit-mcp/swarm-sandbox exec vitest run test/documents.test.ts
```

The native parser fixtures need Python 3 with Pillow and ReportLab, the DejaVu Sans font, Poppler utilities and English Tesseract. They skip when the local parser dependencies are missing. The binding and gateway tests use synthetic inputs without paid services.
