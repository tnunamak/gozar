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

**Known gap (0.5.2):** `harness/run.mjs` and `harness/drop1a.mjs` still drive the removed `expose --port`, `health` and `detect` commands for their live paths, so those live paths cannot run until they are ported to the route-contract commands. The live entry points now refuse before taking the lock or starting a helper, without claiming a route or cleanup proof. Their offline checks (`--fake-effects`, `--inspect`, and the refusal checks in `test/e2e/drop1-modes.test.mjs`) do not call those commands. No live evidence in this repository was produced by the unified session runtime.

The following commands are historical examples, not a runnable live runbook until the harness is ported:

```sh
node harness/drop1a.mjs --route localhost-run --proof-class public-relay --report ./localhost-run-report.json
node harness/drop1a.mjs --route tailscale-funnel --proof-class public-relay --report ./funnel-report.json
node harness/drop1a.mjs --route own-address --independent-ingress --proof-class public-relay --report ./own-address-report.json
```

The historical harness checked publication, the accepted receipt, pinned-path MCP/SSE, status and stop. Cleanup checks the owned resource ledger and process identities, preserves unrelated routes, and checks that an unrelated child survives stop. Every live entry point shares an exclusive lock. Each run takes a fresh full Tailscale baseline under that lock and compares it after cleanup, including failure paths. Funnel uses the first unused port from 443, 8443 and 10000. Private Serve uses the first unused port from 9444 and 9445; existing configuration is never reset or restored wholesale.

The own-address check creates a disposable ingress independently of Gozar using the trial recipe. Gozar receives only its HTTPS origin. After `expose` returns the explicit external action, the harness acts as the ingress owner: it points the fixture at the exact gate target and calls `health`. (An owner-managed address is now registered as a [service route](../docs/service-routes.md); the temporary external-origin session was removed.) Validation and stop must preserve the independent process, target, known-hosts file and origin. After stop, the fixture owner reconnects its service and verifies another pinned MCP call and stream before removing its own fixture. No account or DNS provisioning occurs.

The first-run terminal walk (`cli-walk.mjs`) was removed with the `gozar expose --port N` command it recorded.

## Genuine private and LAN peers

The historical live harness also accepted `tailscale-private` and `lan` with `--proof-class remote-executor`, `--executor-id ID`, a retained `--work-directory`, and `--cli-options FILE`. The JSON options file must select that run's exact `private-probes` directory with `--probe-directory` and the trusted executor identity with `--probe-executor-id`. LAN additionally needs `--bind-address IP --firewall-ack IP`; this is an explicit scoped approval, never a firewall mutation. LAN uses HTTP; HTTPS-required clients remain blocked.

On `outside-challenge-ready`, execute the sanitized `outside-probe.mjs` on the actual appropriate peer. The coordinator must authenticate the machine, its tailnet/LAN membership and actual execution provenance, wrap the real observations with its job identity and measured receipt, then use `sign-outside-receipt.mjs` locally. Local requests, namespaces and requests to the host's interface IP are not remote peer evidence. Public and tailnet observations require trusted TLS. Only explicit LAN HTTP requirements permit a receipt with `tls:false`.

Without an appropriate peer, leave private and LAN live gates blocked. The minimal next action is to identify a reachable machine on the intended network and arrange trusted execution there. Public-relay proofs cannot substitute for either gate.

Temporary files use `GOZAR_TEST_TMPDIR`, or `~/.cache/gozar/tests` by default. Use `--work-directory PATH` to retain run artifacts. An auto-allocated directory is also retained when the run fails or cleanup is unconfirmed; inspect the report before deciding whether to keep it. Reports include raw CLI arguments and results; keep them private if they contain information about your environment.

Exit `0` means the selected checks and cleanup passed; `1` means failure. The inspection command can return `2` when a route needs validation. A failed route remains failed when cleanup succeeds.

When a failed or degraded CLI result has a candidate URL, the harness records a read-only diagnostic through the pinned public transport before cleanup. Diagnostic responses do not approve publication.

## External verifier helpers

`make-outside-probe.mjs` bundles a restricted observer request using Node built-ins. `sign-outside-receipt.mjs` reads the exact adjacent private key locally and checks file ownership, mode and symlinks. Private keys, key paths and private request IDs stay outside the observer payload. These helpers support explicit external verification; the default public relay command uses the host transport described above.
