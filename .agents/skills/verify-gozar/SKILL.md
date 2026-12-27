---
name: verify-gozar
description: Build Gozar, install the package fresh, and prove that sharing a local app, stopping it, losing its owner, and keeping your own HTTPS address work through the real command. Use when a change affects these user journeys.
---

## Launch

From the repository root, with Node.js 22.13 or newer, npm, `openssl`, and the Rust tools from "Develop" in the README:

```sh
bash scripts/build-wasm.sh
node .agents/skills/verify-gozar/scripts/verify.mjs all --evidence-dir artifacts/verify-gozar
```

The script packs this checkout and installs the package into a new folder, so it also finds a file that is missing from the package. To check a package that is already built, name it: `GOZAR_PACKAGE=path/to/package.tgz`. The result is then about that package, not about this checkout.

Each journey has its own home folder, Gozar state, app and ports, and an environment without your settings. No account, tunnel, tailnet or public address is used, and your own routes aren't read or changed.

## Doctor

- `BLOCKED the WebAssembly core is not built`: run the build above.
- `Unsafe service state path`: Gozar refuses a folder that others can write to, or that lies in one. Set `TMPDIR` to a folder that only you can write to.
- `openssl could not make a test certificate`: `own-address` needs `openssl` for a certificate that only this run trusts.

## Drive

See [the feature map](features/README.md). Each journey runs alone:

```sh
node .agents/skills/verify-gozar/scripts/verify.mjs share-and-stop --evidence-dir artifacts/verify-gozar
node .agents/skills/verify-gozar/scripts/verify.mjs owner-gone --evidence-dir artifacts/verify-gozar
node .agents/skills/verify-gozar/scripts/verify.mjs own-address --evidence-dir artifacts/verify-gozar
```

All three together take about half a minute after the build. Most of that is `owner-gone`: Gozar waits 20 seconds after the last sign of life. Each PASS line is one thing a person can see. A FAIL or BLOCKED line makes the command exit with 1.

## What this doesn't prove

The address is on this computer. Tailscale, localhost.run, tunnl.gg, ngrok, Cloudflare and LAN routes aren't opened, and no second computer connects. After a change to one of those providers, use [the live harness](../../../harness/README.md) too.

## Evidence & cleanup

Each run writes the arguments, exit code and output of every command into a new folder below the evidence folder. One-time approval tokens are left out. The script closes its own apps and routes and deletes its own scratch folder. When a process of the run is still there after 30 seconds, it says so, exits with 1 and leaves the folder. The evidence stays.

When a user journey changes, change its feature file and its claims in the same commit, and break the journey once to see the claim fail.
