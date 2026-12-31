# Executable harness

The harness, build and test commands below are source-checkout-only. First obtain a repository checkout using [Contributing](../README.md#contributing), then run them from that checkout's root with Node 22.13+ and the generated WASM. Build the WASM there with `bash scripts/build-wasm.sh` first. The npm archive ships this guide and the echo server, not the build scripts, test suites or live harness tooling. Installed-package users can run the echo server with `npx --package=@tnunamak/gozar@0.7 gozar demo-server --port 18765` instead.

```sh
node --test --test-concurrency=2 test/e2e/*.test.mjs
node harness/run.mjs --fake-effects
node harness/run.mjs --inspect
```

The suite covers the real WASM, SessionAllocation/EffectDriver, local HTTP/TLS, MCP tool calls, timed SSE, controlled child processes and loopback forwarders. Synthetic core completions and receipt validators use fixtures.

## Echo demo server

Start a local MCP server with one `echo` tool:

```sh
node harness/dummy-server.mjs --port 18765
```

The server prints its port and URL once. Use that URL or append `/mcp` in a Streamable HTTP client. Call `echo` with `{"echo":"hello"}`. Both paths support MCP requests and SSE; opening the root URL in a browser shows the instance identity. Press Ctrl+C to stop.

## Public relay checks

The default public relay gate resolves DNS through a pinned public resolver, connects HTTPS to the resolved public IP and validates the original hostname. It checks the fresh instance nonce and incremental SSE delivery. Private, loopback, CGNAT, reserved and special-use addresses fail closed.

The receipt records `networkPath:"public-relay"`, `remote:false` and `publicDns:true`. The issued challenge must allow this proof class. This checks the public relay path from the host; a separate client network has its own reachability conditions.

The harness uses the same pinned transport for `tools/list`, a `tools/call` that returns the fresh instance nonce and echo challenge, and two MCP SSE events. Server event spacing must be at least 150 ms and receive spacing at least 100 ms.

## Live route checks

These commands open a real public HTTPS address. Use a disposable private home and an unused loopback port. The harness runs its own echo service there. The CLI supports public relay checks for `localhost-run` and `tailscale-funnel`. A check from this computer cannot prove access from another network.

**Known gap for private routes.** Tailnet and LAN checks require a host with a trusted peer executor. The current session CLI cannot accept the old probe bridge. Both entry points refuse unsupported modes before starting helpers or taking the live lock. An owner-managed address uses a [service route](../docs/service-routes.md).

Prepare a [route query and private approval](../docs/live-provider-walk.md#prepare-a-query). For this check set `usage` to `{"kind":"session","lifetimeMs":300000}`, set `target` to the unused port (for example `127.0.0.1:18765`), and request internet HTTPS with `protocols: ["sse"]`. Leave the port free. Build the WASM first. Ask for the exact provider you intend to test.

```sh
node bin/gozar.mjs catalog --query-file query.json --provider-id localhost-run --json
```

Keep the catalog output private. Review the disclosure and consent facts, then save the [approved offer](../docs/live-provider-walk.md#approve-and-start) in a file with mode 0600. Run one of the following commands with a fresh approval for each run.

```sh
node harness/drop1a.mjs --route localhost-run --query-file query.json --approval-file approval.json --report ./relay-report.json
node harness/run.mjs --live --localhost-run --adapter-id localhost-run --query-file query.json --approval-file approval.json
```

For Funnel select `tailscale-funnel` in the catalog and use `--route tailscale-funnel` or `--firstdrop-funnel --adapter-id tailscale-funnel`. The check compares Tailscale rules under the shared lock before opening and after cleanup. It never resets the configuration.

The CLI verifies the session. The harness checks the returned handle with `route-status`, then probes the published service through a separate public DNS pin. It closes that exact session with `close`. The report lists command names and omits approval and catalog data. Exit 0 requires confirmed cleanup. Interrupt, hangup and termination signals let the current command finish so the harness can recover and close its handle before releasing the lock. A forced kill or power loss can still require manual recovery.

Temporary files use `GOZAR_TEST_TMPDIR` or `~/.cache/gozar/tests`. Use `--work-directory PATH` to retain the run. An auto-allocated folder is retained after a failed opening or unconfirmed cleanup. Check the report and use the [recovery commands](../docs/live-provider-walk.md#cleanup-and-ownership) in the query's home.
## External verifier helpers

`make-outside-probe.mjs` bundles a restricted observer request using Node built-ins. `sign-outside-receipt.mjs` reads the exact adjacent private key locally and checks file ownership, mode and symlinks. Private keys, key paths and private request IDs stay outside the observer payload. These helpers support explicit external verification; the default public relay command uses the host transport described above.
