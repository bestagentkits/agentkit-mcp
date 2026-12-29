# Validation and release

Use the [repository guide](../../AGENTS.md) and [release procedure](../../docs/release-and-deploy.md). Update the Preact console, core console proxy, Swarm gateway and runtime, kit library, API Vault and protected deployment. Preserve operator settings and existing data.

Check scoped API and UI behavior first, regenerate OpenAPI, run the changed packages, browser smoke and independent review. Run the full suite before promoting a smoke-tested staging build. Verify the protected deploy and signed GitHub webhook. Record gaps on the issue. Keep D1 bookmarks before migration and use the documented Worker rollback procedure on failure.
