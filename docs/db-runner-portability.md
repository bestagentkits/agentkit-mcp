# Move database tool definitions between runners

Use this when promoting a tested order lookup from staging to a new production runner or moving an installation to another host. The utility runs locally in Node and never contacts a database or AgentKit. It writes a candidate file for review. The running server stays unchanged.

## Export on the source host

Build the Node app with `pnpm --filter @agentkit-mcp/node build` at the repository root. From `apps/node`, substitute paths in an operator-only directory.

```sh
node dist/database-portable.js export /private/runner.json /private/definitions.json
```

Only `format`, `objects` and `operations` appear in the export. The format is `agentkit.database-definitions/v1`. It includes saved read versions, limits, parameter names, result fields and allowed filters. Review it as sensitive metadata before transfer. Object names and field names can reveal business information.

The source URL, credentials, tenant column, tenant mappings, revision key, grants, rows, logs, approvals and gateway policies stay on the source host. Transfer just `definitions.json` through a trusted channel. Inspect each operation and field before binding it, especially any change to a previously approved tool name.

## Prepare a destination binding

On the destination host, create a private `bindings.json` containing exactly these three properties.

| Property      | What to provide                                                                                                                                                                                    |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source`      | The destination runner's engine, URL or registered snapshot path, plus its private provider token for D1                                                                                           |
| `tenantField` | The destination column or document field holding the tenant ID                                                                                                                                     |
| `grants`      | An explicit list of destination tenants, each with an independent, freshly generated runner bearer and its allowed tool names. Include `objects` for grants exposing discovery or structured reads |

Example shape for a local test snapshot, with an intentionally invalid placeholder. Generate the bearer in a trusted secret manager as 32 random bytes encoded in unpadded base64url. Enter it in the local file and the gateway credential form only.

```json
{
  "source": { "engine": "sqlite", "url": "/snapshots/shop.sqlite" },
  "tenantField": "tenant_id",
  "grants": [{ "tenant": "shop-a", "bearer": "<fresh private value>", "tools": ["order_status"] }]
}
```

Each grant authorizes exactly one tenant. Review how the destination data model enforces that mapping. Ensure every published view, filter and projection still means the same thing. A valid configuration alone cannot prove the database's permissions or the business meaning of a column.

## Bind and verify

```sh
node dist/database-portable.js bind /private/definitions.json /private/bindings.json /private/candidate.json
```

The utility validates the format, fields and grant references, generates a fresh private revision key and writes a new file with owner-only permissions on POSIX. Both commands refuse to overwrite existing files. Keep all secret files outside source control, container images and logs. Use equivalent filesystem restrictions on other platforms.

1. Verify the candidate with a separate runner against synthetic fixtures. Check a known order, two tenants sharing the same order number, a missing order and a forbidden field. Verify the previous runner bearer and approved revision cannot authorize the new runner.
2. Apply the reviewed candidate through the destination's normal secret deployment. Register the destination as a database connection. Map the intended gateway principals and review each tool fingerprint again.
3. Confirm the correct answer on the destination and inspect the redacted invocation. Revoke the old deployment’s credentials after cutover. To roll back definitions, bind them again against the current approved grants and verify schema compatibility before enabling them.

Run `pnpm --filter @agentkit-mcp/node exec vitest run test/database-runner/portable.test.ts` for the offline fixture test.
