# Architecture

Gozar separates decisions from effects. The Rust core accepts JSON state, a command, adapter records, generic client requirements and trusted host observations. It returns the next state, events, typed effects, a UI snapshot and an optional action. Native and WASM builds use the same transition function.

The Node host supplies process execution, scoped files, durable journal writes, HTTPS, interface observations and timers. Provider commands and copy live in adapter data. The host admits each effect against its exact recipe, session, generation, binding authorities and acknowledged durable intent.

An operational `planVersion:1` adapter follows this sequence:

1. Read fresh prerequisite and configuration observations.
2. Check predicates and capture typed facts.
3. Persist the exact mutation intent durably.
4. Execute the admitted effect and record immutable ownership.
5. Compare the resulting configuration and validate the candidate address.

Publication requires a matching current proof and exact-origin approval. Public relay proofs use a pinned public DNS result, original-hostname TLS checks, an instance nonce and timed SSE. The proof records `networkPath:"public-relay"` and `remote:false`. An injected remote executor can supply a distinct remote-execution proof class.

Stop withdraws publication before cleanup. Cleanup uses the original bindings and a fresh ownership-continuity check. Administrator changes and uncertain ownership remain visible as cleanup debt; the runtime preserves resources it cannot attribute to the session. Late allocation completions also enter reconciliation.

The [provider registry](providers.md) declares which routes each provider can run and which it can only detect. The catalog checks those declarations against the requested usage and observed prerequisites. A whole-plan feature check precedes execution.

## Client requirements

Client identity is optional host-supplied data. The core filters on `clientReach`, `httpsRequired`, `oauthDcr`, `sse` and `streamableHttp`.

| Client reach | Eligible route audiences |
|---|---|
| `internet` | Public HTTPS |
| `tailnet` | Tailnet and public HTTPS |
| `lan` | LAN and public HTTPS |
| `this-device` | Local, tailnet, LAN and public HTTPS |
| `unknown` | Public HTTPS first, with a one-line client-network limit |

A host states its requirements in the request's `requirements` field. The CLI reads the request from its query file; it does not ask for a client profile. Requirements do not replace owner approval or verification.

The machine-readable contract is [core-protocol.json](../runtime/core-protocol.json). [PLAN-PROTOCOL.md](../crates/gozar-core/PLAN-PROTOCOL.md) describes ordered steps, typed captures and ownership records.

## Route API layers

The route API sits on top of the engine described above. An app states requirements and never names a provider.

1. **Registry.** `adapters/manifest.json` lists each provider as `{id, module, definition}`. `loadAdapters` checks the definition against `runtime/adapter.schema.json`, checks that the module has the methods it needs, and rejects a half-built adapter. The types are in `packages/gozar-node/adapter-contract.d.ts`.
2. **Catalog.** `catalogRoutes` filters the registry by hard requirements (reach, transport, payload access, address stability, setup, protocols, usage kind, platform), ranks by the user's preference order, and reads provider state without changing it. For an eligible, ready candidate it issues a consent token.
3. **Consent token.** A token is single-use bearer data bound to owner, home, target, usage, intent, requirements, route name, origin, disclosure revision, plan digest and the observed provider resource. The engine redeems it under the reservation lock and re-observes before any effect. Drift fails with `candidate_stale` and no provider write.
4. **Engines.** Durable routes use the Tailscale LocalAPI engine (ETag compare-and-set). Session routes use the controller and core described above. Attached routes use a detached controller that the calling process keeps alive with heartbeats (5 s beat, 20 s expiry). Before an attached route reports an origin, the controller runs the same timed-SSE validation as a recipe route through a gate in front of the app, and withdraws the route if it fails.

   **Owner lease.** An attached route always holds it; a session holds it when `expose` gets `ownerLease: true` (otherwise a session runs for its lifetime alone). The owner beats every 5 s. The controller removes the route once the owner has been absent for 20 s, checking every 1 s. Absence is counted only while the machine is awake and on one boot: the controller samples the wall clock and the monotonic clock each tick, and a step between them, or a gap between samples, of more than 2 ticks is a sleep or a clock change, never absence. (Node's monotonic clock stops during suspend on Linux but keeps counting through sleep on macOS, so both signals are needed.) After such a resume, proof taken before it no longer counts: the route reads `unverified` until a new proof passes. Proof validity itself stays on the wall clock and fails closed. The controller's control record names its boot (`/proc/sys/kernel/random/boot_id` on Linux, `kern.bootsessionuuid` on macOS; never `kern.boottime`, which follows the wall clock). Another boot is proved only when both boot identities are known and come from the same source; a lease from another boot is gone. An unknown boot is never taken for another one: when this boot cannot be identified, an owner cannot adopt a lease, and status and close ask the controller as on the same boot. A restarted owner resumes the beats of a route it still holds with `adoptRouteLease({ home, handle })` from `attached-route.mjs`, which authenticates with the controller's private control record and refuses a released route, an expired lease, another boot or a controller that is gone. That keeps the route from expiring, but it does not make it proven again: the controller of a session route proves only for the program run that opened it, so after a restart such a route stays `unverified`. After a restart, the route's controller and every helper it started ended with the earlier boot. Status, close and the cleanup that follows a close decide this first, and then answer from the saved record at once, without asking the controller or checking its PID (a new process may hold it): `released` when cleanup was confirmed, otherwise `lost` with cleanup still owed. Close then removes the route from its saved receipt in the caller, and the session journal treats each helper recorded on the earlier boot as gone, so it never signals the process that holds that PID now.

   **Helper processes.** Every helper a detached controller starts (ssh, `tailscale funnel`, the cloudflared supervisor) exits within 5 s of the controller's exit, SIGKILL included (measured on Linux by `test/node/route-supervision-process-tree.test.mjs`). The controller leads its own process group; a small `/bin/sh` lifeline in that group waits on a pipe only the controller holds open, and when the pipe closes it sends the group SIGTERM, then SIGKILL after 3.5 s or as soon as no other member is left. The lifeline stays a member until that last signal, so the group cannot end and its id cannot be reused while the lifeline signals it (POSIX does not reuse a process group ID until the group's lifetime ends); it ignores the catchable stop signals, so a SIGTERM to the group does not end it first. The controller starts nothing until the lifeline reports ready, refuses to start when it cannot tell whether it leads its group, and stops its route like a stop signal if the lifeline ends early. A controller that does not lead its group (a test, a foreground owner) gets no lifeline. A helper in its own group (the cloudflared supervisor's tunnel process) is ended by that supervisor, which escalates to SIGKILL after 3 s. A controller asked to stop by a signal (SIGTERM, SIGINT, SIGHUP and the other catchable terminating signals) first removes its route like a lost owner, and exits within 45 s even if that removal hangs. A start that fails while its cleanup is still owed closes local forwarding at once and keeps the exact receipt in its record; its controller then ends like one with a lost owner (one bounded removal retry), and a later close removes the route from that record. From an owner crash to every helper gone takes at most 20 s of absence, 1 s to notice it, 40 s of bounded removal (5 s to close local forwarding, 30 s for the provider, 5 s to record the outcome) and 5 s for the helpers; about 21 s when removal is prompt.
5. **Views.** `routeStatus`, `closeRoute` and `watchRoutes` dispatch by handle kind (durable, session, attached or external) and always return the same `RouteView`.
6. **Errors.** One normaliser (`packages/gozar-node/error-normalizer.mjs`, table in `runtime/error-normalization.json`) maps every internal error to the frozen set of codes at each public export and in the CLI envelope. A code the table does not know becomes `internal_error`; the original error stays on `cause` and is never in the message.
7. **Platform.** `packages/gozar-node/platform.mjs` is the one place that decides which operating systems Gozar supports: Linux and macOS. Any other value makes every candidate `unsupported`. Each adapter may still answer `unsupported` through `ctx.platform`.

The CLI commands in the [README](../README.md#route-by-requirement) read the same requests from files and print the same results as the root exports.

## Session presentation


`status` and `stop` print a short inventory or result, or machine-readable JSON with `--json`. `--verbose` adds the full error detail when a command fails.

- A reported address is not proof of application authentication. Only a verified current address is eligible for publication.
- Unconfirmed cleanup remains unconfirmed; an incomplete status does not establish that exposure has ended. Inspect the reported evidence before retrying.


## Embedding and extension boundary

Catalog and RouteView responses use version 2; requests retain version 1.
The typed core separates operational availability, local prerequisites, input
requirements, route/proof state and cleanup confirmation. Open facts carry
additional values, consent relevance, source and evidence dates. Unknown facts
carry reasons, including needs-provider-call. Consent-relevant rows are bound to
the approved disclosure revision.

createGozar loads a trusted manifest through the same validated registry used by
the CLI. The attached controller preserves that registry across its process
boundary. Adapter prepareProof optionally owns a protocol challenge/forwarding
boundary; the controller supplies attempt identity, nonce, deadline and cancel
signal and enforces bound results before publication. An optional safe refresh
can update proof; absent refresh leaves the recorded proof and expiry untouched.
A random non-HTTP extension in the shipped lifecycle fixture exercises this seam
without a core or renderer edit. Runtime failures without a reliable cleanup
receipt remain unconfirmed. Provider credential collection is descriptor driven;
CLI configure hides secret input and stores it using Gozar's private store.
