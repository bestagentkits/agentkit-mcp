# Verify the sandbox toolchain locally

From `apps/swarm-sandbox`, with Docker BuildKit, pnpm and the repository dependencies installed, run these commands.

```sh
docker build --target workspace -t agentkit-swarm-workspace .
docker build --target browser -t agentkit-swarm-browser .
pnpm exec vitest run --config test/setup-fixtures/vitest.config.ts --reporter=verbose
```

For a build proxy that requires an additional CA, add `--secret id=proxy_ca,src=/etc/ssl/certs/ca-certificates.crt` with the path to the combined trusted bundle to each build command. The bundle is available during download only. The image uses the Debian snapshot named by the Node base digest. Tool archives are versioned and integrity checked. The optional browser target adds Chromium headless shell and Playwright Core. The default target excludes both.

The fixtures run in new, non-root containers with no network, host mounts or inherited shell environment. A fixture runs the install and check commands returned by `planSetup`. Node tests load a local package or an actual compiled Node-API addon. Python tests load a generated wheel from the virtual environment. The helper checks every supplied file after each command, including lockfiles. The version check also compares the venv pip version with the version announced by ensurepip.

The browser fixture starts a private HTTP preview, checks a mismatch, fixes it and confirms a match. In a browser workspace, start the preview using the sandbox preview API, then run `swarm-browser-check 3000 main 'Fixed'` with your preview port, selector and expected rendered text. The command connects only to the same workspace on loopback. It emits a TAP assertion or reports why it could not verify. It never records page text or a screenshot. Use the ordinary sandbox timeout and stop the preview when done. This target is opt-in and does not allocate an additional service or enable hosted routing.

These are disposable local image checks. They do not verify Cloudflare egress, Wrangler integration, remote deployment or a paid model run.

From the repository root, run `node apps/swarm-sandbox/test/setup-fixtures/verify-docker.mjs` for the full verification sequence.
It uses the same image, sandbox RPC and runtime verifier, local Git and Docker, and a simulated Durable Object store. The run checks the baseline, a regression, a repair, an interrupted process, patch recovery with a new file, another full check and final teardown. Native snapshots and hosted egress need separate checks.
