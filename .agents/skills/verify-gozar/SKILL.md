---
name: verify-gozar
description: Build Gozar, install the package fresh, and prove through the real command and a real app that a person gets an address only after a yes, keeps or loses it as they expect, and hears why when something goes wrong. Use when a change affects what a person or an app sees of Gozar.
---

## Launch

From the repository root, with Node.js 22.13 or newer, npm, `openssl`, `script`, `bwrap` (bubblewrap, for the closed space; Linux only), and the Rust tools from "Develop" in the README:

```sh
bash scripts/build-wasm.sh
node .agents/skills/verify-gozar/scripts/verify.mjs all --evidence-dir artifacts/verify-gozar
```

The script packs this checkout and installs the package into a new folder, so it also finds a file that is missing from the package. To check a package that is already built, name it: `GOZAR_PACKAGE=path/to/package.tgz`. The result is then about that package, not about this checkout.

Each journey has its own home folder, Gozar state, app and ports, and an environment without your settings. No account, tunnel, tailnet or public address is used, and your own routes aren't read or changed.

Journeys that need the outside world run in a closed space without a network. There, stand-ins play the two relays, the public name server, Tailscale and a visitor from outside. Gozar itself runs unchanged: a small file that loads first sends each outside connection to its stand-in. `outside.mjs` is the world, `outside-journeys.mjs` the person, and `app.mjs` an app as a developer would build it.

## Doctor

- `BLOCKED the WebAssembly core is not built`: run the build above.
- `Unsafe service state path`: Gozar refuses a folder that others can write to, or that lies in one. Set `TMPDIR` to a folder that only you can write to.
- `bubblewrap (bwrap) could not start the closed space`: install bubblewrap, or allow user namespaces. These journeys are blocked then, not passed.
- `openssl could not make a test certificate`: `own-address` needs `openssl` for a certificate that only this run trusts.

- `change-of-mind` fails once at `restarts-leave-one-address` or `stop-after-restarts` with "The generic session recovery binding is unreadable": a known, rare fault of Gozar on a slow computer. The app was killed before it had written its whole record. Run that journey again, and report it if it fails twice.

## Drive

See [the feature map](features/README.md). It also lists the ways in that nothing here covers. Each journey runs alone, for example:

```sh
node .agents/skills/verify-gozar/scripts/verify.mjs lasting-address --evidence-dir artifacts/verify-gozar
```

All of them together take about a minute after the build, side by side. Each PASS line is one thing a person can see. A FAIL or BLOCKED line makes the command exit with 1.

## What this doesn't prove

The relays and Tailscale are stand-ins, which do what the real ones did when they were last looked at. After a change to a provider, or when a provider changed, use [the live harness](../../../harness/README.md) too. The map's "Not covered" list names the rest.

## Evidence & cleanup

Each run writes the arguments, exit code and output of every command into a new folder below the evidence folder. One-time approval tokens are left out. The script closes its own apps and routes and deletes its own scratch folder. When a process of the run is still there after 30 seconds, it says so, exits with 1 and leaves the folder. The evidence stays. A run that you stop halfway leaves its scratch folder `verify-gozar-*` in the temporary folder; delete it by hand.

When a user journey changes, change its feature file and its claims in the same commit, and break the journey once to see the claim fail.
