# Host embedding in Gozar 0.7

Create one configured factory for each trusted registry. Pass `secretBackend`,
`hostCapabilities`, and supervisor `identity` to `createGozar`. Keep this factory
alive while its controllers need the backend. The custom backend never falls
back to the CLI file store. Backend locking produces unknown credential presence;
it does not mean that the credential is absent.

Read configuration from a fresh catalog or inventory. Use its provider ID,
scope ID, and revision when storing a secret and approving its exact setup action.
Input `id` identifies the field; `actionId` identifies the action. Pass
`providerId` and `expectedConfigurationRevision` to `runSetupAction`. Keep all
these operations in the same owner scope. Configuration revisions support equality
only. Stale requests run no approved effect.

For rotation, begin a configuration draft at the applied revision. Store and bind
new values in that draft using its own revision. The old configuration stays
usable. Stop the old route before committing the draft, then obtain a fresh exact
catalog and consent before starting the replacement. Failed setup or conflicting
commit preserves the old configuration. A failed replacement start does not roll
back a committed configuration. Discarding a draft removes only its unreferenced
staged secrets; it does not revoke a vendor credential.

`discardSecret({home,handle})` removes an owned unbound intake handle. Repeating
it is safe. Applied configuration and retained draft references prevent deletion
with `secret_in_use`. Unknown handles authorize no deletion. Backend deletion
failure remains explicit and must be retried.

`listProviders` lists the whole trusted registry, including unavailable providers
and audiences. It grants no authorization. Select an entry, then recatalog the
exact target, audience, transport and usage before approval. Host capabilities
are observations keyed by adapter-declared capability IDs. Artifact installation
requires the host executor, current approval and a matching SHA-256 before any
execution. Detection never installs software.

Filter choices on `offered.known && offered.value`. A false value includes a
reason written for the person choosing a way. The adapter's declared usage
availability determines which ways this release offers. An adapter can set
`notOfferedReason` to withhold the way from the chooser and explain why. For
tunnl.gg, this declaration covers the missing key registration step. Use
`availability` to show setup and device readiness. The `person` observations
supply `title`, `sentenceName`, `address`, `cost`, `needs`, `readers`
and `confirm` (the latter contains a title and body).
Each observation is unknown when the definition gives none.
Built-in setup actions and input requirements carry `person.title`, `person.obtainHelp` and
`person.fieldLabel`. Use `obtainUrl` for the link when present. A custom adapter
can omit its person-facing copy.

Words are not part of an approval. `person`, `portInAddress`, `portNote`, a fact's `label` and a setup
action's `label`, `help`, `instructions`, placeholders and `obtainUrl` are for display;
rewording them does not ask for approval again. A route kept from an earlier version is
asked once when it first meets this version. What an action acts on is a declared field and stays covered: `href`,
`command`, `requires`, `connect`, `listen`, `uses`, `subject`, `record` and `valueRange`
(see the CHANGELOG for the whole list). Show the words; do not parse them for the
command, address or port. Read the fields.

`binding.target` is the observed forwarding target. A requested target cannot
supply missing observation. Unknown mappings remain unknown. Unconfirmed cleanup
has a next action that asks the host to call `closeRoute` again with the retained
handle. The existing controller owns cleanup receipts and retries. Do not edit
private recovery files or infer remote absence from a missing local map.

The resolver broker carries a private socket descriptor and control token across
the controller boundary. The host keeps backend callbacks; the child resolves
configuration over this authenticated, boot-bound channel. The trusted bootstrap
must pin registry identity and host identity separately. Resolver loss must
withdraw publication through the controller's loss callback. Credentials never
belong in bootstrap, environment variables, arguments, events or errors.

Legacy direct setup calls retain their file-backed path. Migrate embedded callers
to a configured factory and explicit provider/configuration revision requests.
The decisive release check is the installed DataConnect integration using public
APIs. Helper tests alone do not establish that integration.

## Focused verification

The broker test spawns a real Node child and gives it only the resolver descriptor
and trusted host identity. It checks a digest of the returned canary, backend lock,
wrong boot, and shutdown. The installed controller and DataConnect acceptance
remain separate checks owned by the integration lane.

A bounded TLA+ draft model checks shared-secret preservation and retaining the
live-use reference until close confirmation. The unsafe rule that deletes a
shared secret on discard fails along `Initial -> Begin -> Discard`. The safe
rule deletes only staged unreferenced secrets: 38 generated states, 12 distinct
states, no invariant violations. The configuration test replays the discard path
and checks that the applied credential still resolves. The model abstracts
backend crashes, filesystem durability and multiple controllers; tests cover
those concrete boundaries separately where stated.

The initial capability vocabulary is `installer.execute`, `privilege.elevate`,
`secrets.backend`, `runtime.attached` and `runtime.durable`; additional IDs are
open strings. An undeclared required capability is unknown with reason
`host-capability-undeclared` and cannot authorize execution. An explicit false
capability is denied, which is distinct from missing software.

For the default file backend only, the first configuration read with owner omitted
imports checked ownerless 0.3 setup references and text without copying bytes.
A named owner returns `configuration_migration_required`; no ownerless-0.3 migration API or
import command assigns the legacy bindings to that owner. Custom backends never
import or fall back to legacy files.

The supported named-owner transition is re-intake: retain the old home and bytes,
close/reconcile the old exact runtimes through their recorded original owner and
installation, and require confirmed owned resource removal. If cleanup is
unconfirmed, retain the handles and refuse the transition. Create a NEW private
home, use the same named owner in its query/setup/drafts, and configure/re-enter
credentials through current public input requirements. For descriptor prompts,
run `gozar configure --query-file new-query.json --provider-id PROVIDER --json`
using the installed executable; the query selects the new home and named owner.
Obtain fresh route approval before starting the replacement. Keep old state/bytes
until cleanup and deletion authority are established. Do not copy/edit private
bindings or imply automatic provider credential revocation. See
[migration steps](migration-0.4.md#move-an-ownerless-installation-to-a-named-app-by-re-intake).
After ownerless import, use the configured factory for edits; mixing legacy
setup writers with the revision API is not a synchronization mechanism.

The broker optionally accepts a host `dispatchEffect` callback and exposes
`proxy.dispatchEffect({kind,operation,input})` for the public testing factory's
exact fixture handlers. Without an explicitly supplied handler it returns
`unsupported`. Awaiting connection includes a token/boot authentication handshake.

## Exact-origin host acknowledgment (0.5.2)

Declare `acknowledgeOrigin` on the factory to let your app accept the exact
origin before Gozar verifies the address for publication. The
callback stays in the host process: a detached route controller reaches it over
the authenticated, boot-bound broker (a new `acknowledgeOrigin` method with the
host's home injected server-side) and awaits a JSON reply; nothing callable is
ever serialized into the bootstrap.

On the first opening, the provider allocates the address before Gozar asks
the host to acknowledge it. After an attempt that may have reached the
provider, Gozar can ask **before the forwarding rule is in place**. This
includes a restart after Gozar recorded the attempt and before it could
record the result. Bind the verifier to `request.origin` when asked, even
if the address is still closed. Within one `ensureRoute` call, retries reuse
the acknowledgment for the same origin, handle and generation. Gozar still
checks that the app answers before each replacement write.

Gozar validates the exact credential-free origin and sends a typed request scoped with
`owner`, `providerId`, `handle {kind,id,generation}`, `operationId`, `target`,
the exact `origin` and the proof `attemptId`. Publication verification (and
therefore the published address) runs only after the reply echoes the exact
origin, handle and attempt. A missing reply, `acknowledged` not true, a thrown
or refused handler, an aborted or timed-out call (bounded by `originAckTimeoutMs`,
default 10s), or a stale echo naming another origin, handle, generation or
attempt withdraws the route exactly like a failed verification: the unverified
state and the retained cleanup receipt are preserved, nothing publishes, a lost
owner is not revived and a foreign Host is never approved. Durable starts await
the same typed request in-process before publication verification.

Scope. The boundary covers origins a provider assigns. An owner-kept route (`ownership: external-owned`, for
example `own-address`) has no allocation: its origin is the exact credential-free
https origin the owner supplied before the call. Gozar asks no acknowledgment for
it; every proof request names exactly that origin, so the host allows that one
origin up front and needs no wildcard.

Cancellation. After the callback returns and before any proof starts, a durable
proof on the unlocked status path rechecks that the route is still the same
generation and is not releasing, suspended or stopped; a cancel, close or stop
that committed while the callback was held starts no proof. Paths that hold the
reservation lock (start, adopt, consent approval) need no recheck: every
cancelling mutation takes the same exclusive lock, so it cannot commit until the
call ends.

A host that declares no handler keeps the pre-0.5.2 behavior: verification starts
immediately after allocation. Hosts that widen a service verifier's Host
allowance during start should adopt this boundary instead; Gozar never requires
or implies a wildcard Host allowance. Every Gozar-allocated session, including the five recipe
providers (localhost.run, tunnl.gg, LAN, Tailscale Funnel, Tailscale Serve), runs on the one generic session runtime, which implements the boundary: it
allocates, announces the exact origin, awaits the exact acknowledgment, verifies only the
announced name and then publishes. A provider's session availability does not depend on whether
a handler is declared, and no reason says that acknowledgment is unsupported. A stale, foreign,
refused, missing, malformed or aborted acknowledgment fails the start closed with exact
cleanup. Attached and durable routes, and every host that declares no handler, are unchanged.

Observation versus proof. With a declared handler, `routeStatus`, `startRoute`/`ensureRoute`
and adoption are the proofs: each asks the host to acknowledge a fresh attempt, inside the
call the host opened. `watchRoutes` (and the read `closeRoute` makes of the route before it
ends it) is an observation, for every handle kind that carries an allocated origin:

| Handle kind | Explicit `routeStatus` | `watchRoutes` and the internal close read |
| --- | --- | --- |
| durable | fresh proof, acknowledgment asked inside the call | recorded state, plus the latest proof of this process for that exact generation while its own validity window lasts, then unverified |
| attached | controller `status`: fresh verification, may release or write; while a published address is in doubt, the controller's latest view instead, because it looks again by itself | authenticated controller `observe`: the last view the controller recorded; a gone controller reports the saved record |
| generic session | same as attached | same as attached |
| external, owner-kept | one exact-origin proof request, no acknowledgment (the owner supplied the origin) | the same single proof request of that one handle; no other route of the home is read, proved or acknowledged |

An observation asks no acknowledgment, starts no challenge request for an allocated origin,
allocates nothing, publishes nothing and renews no lease, so it can never take the attempt of
an explicit check that overlaps it. The `observe` command runs only after the handle kind, id,
generation, owner and controller boot identity checks of the explicit read.

One exception is deliberate and defensive. A durable observation reads the route's current
consent facts; when they differ from what the person approved it persists a fail-closed
withdrawal (the route reports `consentChange` and is no longer published). It never creates or
widens authority, and it is the only write an observation makes. An attached or session
`observe` reports the last controller view and never detects this drift; the next explicit
status does. Foreign routes, foreign listeners and provider rules are never touched. A host that
declares a handler therefore schedules its own explicit checks, which also renew a leased
rule. Hosts that declare no handler keep the earlier polling watch, which proves, publishes and
renews. A session directory recorded by an earlier Gozar version (no `execution` field in its bootstrap) is history
only: it is listed, never executed, and never observed passively. Closing it stops only what its journal proves
and otherwise reports `cleanup_debt` with a stop command; a missing journal is never taken as absence.

## Packaged runtime modules (0.5.2)

An embedded adapter that uses an optional runtime module (the ngrok HTTPS edge
embeds `@ngrok/ngrok` 1.7.0) takes its dependency mode from explicit trusted
factory declarations, in order:

1. `runtimeModules: { '@ngrok/ngrok': { kind: 'bundled', version, path } }` —
   the host packages a TESTED read-only bundle (an AppImage, a read-only
   installation) and hands its absolute module directory. Gozar proves the
   bundle's package manifest names the exact package and the exact declared
   version, loads the module entry, and marks the declared install prerequisite
   satisfied — no install, no write, no restart. The load is re-proved in the
   detached route controller from the same declaration (it crosses as validated
   data in the private bootstrap; a closure never serializes). The bundle must
   include the module's native platform dependencies for the host's
   platform/architecture: package the full install tree, not the bare tarball.
   A missing, unloadable, wrong-version or wrong-interface bundle leaves the
   provider unavailable with a fixed plain reason and no install action.
2. `{ kind: 'runtime-install' }` — the host explicitly says its install
   location is writable; Gozar may offer the approved artifact install step
   (host executor, `installer.execute` capability, pinned SHA-256, restart).
3. `{ kind: 'host-managed' }` — the host provides its own dependencies; a
   missing module is a fixed plain unavailability and no install step is
   offered.

Without any declaration the SDK is still detected by the ordinary installed
check, but omission never authorizes an install: a missing module is
unavailable with a fixed plain reason and no install action. Declare
`runtime-install` to offer the install step.
Satisfying the prerequisite never claims account, route or address readiness.
The ngrok CLI is NOT supported as a substitute for the embedded SDK on this
adapter: the CLI and the embedded SDK are different agent forms with different
behavior, and the CLI's default local agent API at 127.0.0.1:4040 is
unauthenticated. A CLI transport proposal is pending and nothing here
implements it.

## Cached polling reads (0.5.2)

`listProviders`, `beginConfigurationDraft` and `readConfigurationDraft` answer
from a short-TTL retained detection per full scope (registry identity, home,
owner, provider, platform, draft and the configuration revision it observed;
`detectionTtlMs` tunes the TTL, default 15s). The route catalog is NOT cached:
it issues single-use consent tokens bound to what Gozar actually observed, so
its detection sweep is always live. The contract is strict:

- A poll NEVER runs a live provider probe, cold or expired. A fresh hit serves
  the retained projection. An expired hit serves it with its ACTUAL
  `detection.checkedAt` and `fresh: false`. A cold read answers declared unknown
  (`checkedAt: null`) and still offers the adapter's declared configuration
  inputs. No poll starts a background refresh.
- Only `refresh: true` (on `listProviders`, `beginConfigurationDraft` or
  `readConfigurationDraft`) owns and awaits the probes. Overlapping refreshes of
  one scope share one probe.
- A completed setup, clear, commit, discard, secret store or artifact install
  drops the scope's retained entries (every platform and draft). The next read
  answers declared unknown until an explicit refresh; a refresh that was in
  flight for the old state is never stored and never served.
- The retained projection is closed: derived state, properties and the scalar
  facts the adapter definition declares. Raw probe output is dropped. A
  retained row never feeds setup consent: its consent decoration treats facts
  as unknown. Consent for an adapter whose declared facts come from a probe is
  decorated from the read that owns a fresh probe (`refresh: true`), and setup
  approval is always re-validated live.
- Consequently a cold poll reports provider availability and facts as unknown.
  A host that needs observed availability, or that is about to show an
  actionable setup step for an adapter with probe-derived consent facts, calls
  the read once with `refresh: true`.
- Authority never reads the cache: consent redemption, approved effects and
  route allocation revalidate live state (candidate_stale / consent_mismatch as
  before), and the catalog's plan and observation reads stay live.

## Draft input removal and controller incarnations

`clearConfigurationInput({home,providerId,draftId,inputId,
expectedConfigurationRevision,approval})` accepts the offered generic `clear-input`
action's setup approval. It advances only the draft revision and removes only
that input's reference. Commit after affected runtimes close, then discard the
previously retained handle. Clearing never deletes backend bytes. Applied config
and other draft references continue to block secret deletion.

Handle intake provenance stays immutable in the private state. Each current
configuration/draft binding authorizes that reference at its current revision;
setup carries unchanged references forward and commit promotes draft references.
`storeSecret` returns `handle`, `configurationRevision` and `scopeId` without
advancing the revision. Read-only setup and approved artifact installation do not
advance configuration. Other applied mutations refuse live/starting/uncertain use.

The trusted supervisor registers each replacement controller through the broker's
`registerController({identity})` before bootstrap. It revokes prior connections
and control tokens before returning the new descriptor. Omitting identity creates
a fresh boot ID for the stable host instance. Explicit identity must name that
same instance and a new boot. The controller must use this returned boot for its
proof subject; factory lifetime does not establish controller incarnation.

`readConfigurationDraft({home,providerId,draftId})` restores a persisted draft
with its current revision, base revision, redacted observations and freshly
reviewable actions. Preserve the same optional owner scope after reload. Unknown
or foreign draft IDs fail explicitly. This read neither advances revision nor
rewrites the state file. Every setup result also includes `configuration` for
the actual applied or draft scope; its revision and scope ID agree with the
result's `configurationRevision` and `scopeId`. Use its offered actions for the
next step, or call the draft reader after restart. Do not reconstruct digests.

## Declared route pricing in consent

Route consent binds the full cost as `disclosures.cost`. Free and unknown
costs contain `kind` and `summary`. Paid costs also contain a finite numeric
`amount`, string `currency` and string `period`. Hosts should display the full
cost, including a paid amount of zero, and show the consent fact rows separately.
A declaration describes the offered route. Account-specific terms and entitlement
still use their own provider facts.

The `consent-v1` encoding stays the same. All route approvals created with 0.4
have different inputs, including free and unknown offers. Ask the catalog for a
fresh approval before starting a route. For a retained route, use its current
runtime review when available.

For an existing origin, select a candidate whose `ownership` is
`external-owned` and whose consent scope names the exact origin and target.
If none matches, stop before running setup or starting a route. The ownership
comes from the validated adapter definition and defaults to `gozar-owned`.
Consent binds it together with the route properties. A matching candidate is
an offer. Check the returned route and its proof before publishing.

## Public draft workflow (same owner and revision)

Use the current configuration returned by inventory or catalog. This example is
an integration fragment: `api` is your configured factory, `home` and `owner`
are your unchanged scope, and `providerId` is selected catalog data. It binds a
non-secret value only after your UI has reviewed the offered setup snapshot and
the user has approved that exact action. Do not substitute a route approval.

```js
const scope = { home, owner, providerId };
const draft = await api.beginConfigurationDraft({
  ...scope, expectedConfigurationRevision: configuration.revision,
});
// Persist draft.draftId; after restart, reload rather than reconstructing actions.
const restored = await api.readConfigurationDraft({ ...scope, draftId: draft.draftId });
const action = restored.configuration.actions.find(a => a.kind === 'provide-value');
if (!action) throw new Error('No value action is currently offered');
// Display action.consent.facts and action.consent.disclosures; obtain approval.
const result = await api.runSetupAction({
  ...scope, draftId: draft.draftId,
  expectedConfigurationRevision: restored.configuration.revision,
  actionId: action.id, value: approvedValue,
  approval: { kind: 'setup', digest: action.digest,
    disclosureRevision: action.disclosure.revision,
    consentFactsDigest: action.consent.consentFactsDigest },
});
configuration = result.configuration; // use this scope's fresh revision/actions
```

The public draft regression in `test/node/public-draft-configuration.test.mjs`
checks fresh consent after reload, result/revision agreement, an approved
`clear-input` action and rejection of a foreign provider's draft. It does not
certify a real provider account or the installed host integration. Keep the same
optional owner on every call. Treat revisions as opaque equality/CAS values;
a conflict requires a fresh read and review, not a forced retry with old consent.
For secret descriptors, intake stays in the trusted host: bind the returned opaque
handle to that same draft and revision, never expose bytes to the renderer.

## Runnable host embedding example

Save this block as `host-route-example.mjs` next to the release-matched
`@tnunamak/gozar` package. Importing it does not start a route. The host supplies
public, non-credential query parameters, a candidate picker, a UI that obtains
explicit approval of the complete consent snapshot, and a private durable
journal. `saveIntent` must commit before resolving; serialize journal writes and
recovery in the host. Allocate an operation ID once for the logical intent, and
use `recoverAndClose` for that journal entry after an ambiguous result. Do not
restart allocation or mint a new ID merely because an await failed.

`allowExactOrigin` is a trusted callback. It accepts only the validated origin
named in the request for that exact handle generation and proof attempt. It
resolves true only after the host verifier has bound that origin, never a
wildcard. The host persists only the intended query, operation ID, selected
provider and opaque handle fields; never a consent bearer value, approval
object, returned route payload or raw secret bytes.

<!-- gozar-public-host-example -->
```js
import { createGozar } from '@tnunamak/gozar';

export const createHost = (options, allowExactOrigin) => createGozar({
  ...options,
  async acknowledgeOrigin(request) {
    if (await allowExactOrigin(request) !== true) throw new Error('origin was not accepted');
    const { origin, handle: { id, generation }, attemptId } = request;
    return { acknowledged: true, origin, handle: { id, generation }, attemptId };
  },
});

const copyHandle = ({ kind, id, generation }) => ({ kind, id, generation });
const sameHandle = (a, b) => a.kind === b.kind && a.id === b.id && a.generation === b.generation;

export async function openApproved({
  api, home, owner, target, usage, requirements, operationId, choose, confirm, journal,
}) {
  if (!owner || !operationId || !['attached', 'session', 'durable'].includes(usage.kind))
    throw new Error('explicit owner, operationId and supported usage required');
  const query = structuredClone({ schemaVersion: 1, home, owner, target, usage, requirements });
  const { candidates } = await api.catalogRoutes(query);
  const candidate = await choose(candidates);
  if (!candidates.includes(candidate) || !candidate.eligible
      || candidate.setup.state !== 'ready' || !candidate.candidateToken
      || candidate.consent.consentFactsDigest !== candidate.consentFactsDigest)
    throw new Error('select an eligible ready candidate with consistent consent');
  if (await confirm(structuredClone(candidate.consent)) !== true) return null;

  const intent = { home, owner, operationId, query, providerId: candidate.providerId };
  await journal.saveIntent(structuredClone(intent));
  const request = { ...query, operationId, approval: {
    kind: 'route', candidateToken: candidate.candidateToken,
    consentFactsDigest: candidate.consentFactsDigest,
    disclosureRevision: candidate.disclosure.revision,
  } };
  let result;
  try {
    result = usage.kind === 'durable'
      ? await api.ensureRoute(request)
      : await api.expose({ ...request, wait: 'verified' });
  } catch (error) {
    if (error.route?.operationId === operationId && error.route.handle)
      await journal.saveHandle(operationId, copyHandle(error.route.handle));
    throw error;
  }
  if (result.operationId !== operationId) throw new Error('unexpected operation receipt');
  await journal.saveHandle(operationId, copyHandle(result.handle));
  return result; // Only published can be shared, never origin.
}

export async function recoverAndClose({ api, intent, savedHandle, journal }) {
  const { home, owner, operationId } = intent;
  if (!owner || !operationId) throw new Error('explicit owner and operationId required');
  const { routes } = await api.listRoutes({ home, owner });
  const matches = routes.filter(route => route.operationId === operationId);
  if (matches.length !== 1 || !matches[0].handle
      || (savedHandle && !sameHandle(savedHandle, matches[0].handle)))
    throw new Error('could not identify the exact retained route');
  const handle = copyHandle(matches[0].handle);
  await journal.saveHandle(operationId, handle);
  return api.closeRoute({ home, handle, mode: 'remove' });
}
```

A managed start with an approved lasting address waits while its provider does not answer or is not connected, for example when
Tailscale starts after the app, and while the approved rule stands but the address gives no answer yet. The app sees `down`
with `retrying: true`; the same address comes back without a question. Show `down.words`: when the provider is not connected,
they ask the person to start it and to sign in. A provider that refuses the app, a wrong answer, a rule that is gone or
changed, or changed consent goes on to the ordinary step. A stop ends the wait.

Recovery is not recreation. An unreadable listing, missing or ambiguous match,
or mismatched generation is a refusal, not evidence that nothing is left. Keep
the journal until owned cleanup is confirmed. A retained route is historical;
use `routeStatus` rather than advertising a cached origin or address, and read
`verification`: with a `failure` beside `verified`, the address is in doubt and
the proof is the last good one. A lasting route is checked at each look. When a look gets no answer, the same process keeps its last good proof until that
proof ends, with `failure` beside it, and gives up at the fourth such look. A wrong answer, changed consent or a stop ends it
at once. The kept proof is never written, renewed or used to publish. This example shows host control flow, not native provider acceptance.

## Display, recovery and qualification boundaries

Render all open fact rows and every consent-affecting row, including unknown
reasons. Compute eligibility and policy from typed properties, availability,
prerequisites and proof. Do not parse labels/messages, branch on provider IDs,
or turn fact IDs into a second provider-specific form schema. Descriptor IDs and
action IDs are distinct; the host chooses controls for the generic descriptors.

Persist an operation ID before start. Same-intent replay recovers the original
handle; a changed intent conflicts and a stopped operation stays terminal.
A factory whose trusted registry bytes changed refuses start and replay;
`routeStatus` and `closeRoute` still recover recorded handles.
`listRoutes({home,owner})` is recovery enumeration, not proof renewal. Retain
partial allocations and cleanup debt. Use `routeStatus` for current proof and
advertise only `published`, never a historical origin. Proof binds origin,
target, instance, handle generation and controller boot, not just a factory.

Rotation is not complete at stop acknowledgement: wait for confirmed owned
cleanup before committing a replacement draft. Follow an unconfirmed cleanup's
next action and retry the retained handle. Do not discard credentials still
referenced by applied configuration or another draft. Local discard/close never
promises remote credential revocation, nor deletion of owner-managed DNS/tunnels.

Qualify the library, CLI, public types and installed host together.
Linux/macOS support is not proof that every provider/account, architecture,
GUI environment or installed artifact passed a live journey. Offline fixtures,
read-only detection, presence checks and secret-prompt checks each establish only
their stated boundary. Keep installed host acceptance and real-provider checks
separate. Shipped execution is HTTP(S); ngrok TLS/TCP profiles remain detect-only.
Ngrok HTTPS needs its optional SDK and account/domain prerequisites. Cloudflare
named supports both managed setup and an existing owner-managed tunnel and DNS
route. Its attached connector requires `cloudflared` and `bash` on `PATH`. Saved
inputs alone do not establish readiness for either provider. No future release
or provider expansion is promised here.

## Stable configuration storage

A configuration is stored under `scopeId = sha256([custodian, canonical home, owner, providerId])`. The custodian
is a lineage name, not the registry content id, so a new release keeps the same scope and the same saved values and
credentials. The content registry id stays in every consent scope, setup journal and route bootstrap, so changed
code or schema is still re-approved. Nothing in the stored state transfers an old approval.

- The bundled registry uses the fixed custodian `gozar-bundled`. A host registry (custom `manifest`, `root` or
  injected `adapters`) keeps content-bound storage unless the host declares
  `createGozar({registryLineage:{id,replaces}})`. Matching provider definitions are not proof of the same
  executable, so Gozar never infers a lineage. A host lineage cannot use `gozar-bundled` or a published Gozar
  registry id.
- One time, the first read of a provider recomputes the earlier scope from each trusted earlier registry id plus the
  exact home, owner and provider (bundled: the 0.4.0, 0.5.0 and 0.5.1 ids; host: `replaces`). The state file is not
  scanned. Config-only records carry no reverse metadata, so an unknown earlier registry id cannot be recovered.
- The carry-forward is one atomic write of `embedding-state.json`, the claim: the stable record is created, bound
  secret metadata is re-stamped and keeps its original backend scope (`backendScopeId`) so delegated backends still
  find the item, and the earlier record becomes a data-free tombstone: no bindings, no values, no
  drafts, no uses, a fresh revision and `migratedTo`. Only the authorized stable record holds the bindings. Every path that can migrate (read,
  resolve, mutate, `adoptConfiguration`) renames the claim before it asks the secret backend for anything, so a
  fault leaves the earlier state as it was and no bytes were released. A second lineage that declares the same
  predecessor finds the tombstone and is refused (`taken`) without any backend call. A resolve of an already-stable
  scope writes nothing.
- Retirement. After the claim the earlier registry gets nothing from that scope. The current SDK refuses any
  replacement-aware access to the tombstone with `configuration_migration_required` (reason `retired`), including
  read, resolve, draft, setup, secret intake, `registerUse`, adoption and exact-use cleanup, and calls no backend. The
  original published 0.4.0 writer, which ignores `migratedTo`, reads an empty configuration and resolves nothing. A
  0.4.0 writer that saves its own configuration afterwards writes only into the old scope and never reaches the stable
  record. Before the claim renames (a fault or kill), the 0.4.0 writer still reads everything; after it, only the
  successor does. Limit: the physical secret is not deleted, and bytes a trusted earlier host already read before the
  claim are not recalled.
- A saved input carries forward only when the provider's own current declaration (its `provide-secret` and
  `provide-value` actions, read without any live probe) still names that input id with the same role. A provider
  without such a declaration carries nothing forward. The lineage names which earlier scopes may be recomputed; it
  never says which inputs are valid, and an input id alone never authorizes use of a credential.
- A route reservation made through the earlier registry blocks the carry-forward (`in_use`): it is not copied,
  because only the earlier registry's release (or the exact handle, below) can end it. The original service can
  release it as before. The new service's `releaseConfigurationUse` also drops that exact handle, for that exact home,
  owner and provider, from the earlier record when it has not moved; nothing else is removed and no absence is
  inferred. Retry the read after the last reservation ends.
- It refuses with `configuration_migration_required` (and never writes) when several earlier scopes match, a saved
  input is not declared with the same role by the current provider, secret metadata disagrees with the record, a
  draft, setup operation or operation-held credential is open, a route reservation remains, or the earlier record
  already moved elsewhere.
- `adoptConfiguration({home,owner?,providerId,fromRegistryId})` is the trusted host decision for the refusals above
  (choose between candidates, or name a predecessor that no lineage declares). It never overwrites a configuration
  that has values, bindings, drafts or uses.
- Limit: when no lineage names the earlier registry, the earlier state stays untouched but unreferenced; the host
  sees an unconfigured provider until it declares `replaces` or calls `adoptConfiguration`.

## Recovering an earlier setup

Read the provider inventory before offering an action. Configuration is normally
flat; only the migration refusal has `known: false`. Show earlier registry and
draft IDs, verified setup operation IDs, route-use counts, and counts of setup
journals with no verified IDs. When recovery is unavailable because of
`unaddressable_setup_operations`, show “Needs attention: no supported recovery
action.” It is not finishing or waiting. Draft discard cannot erase that
journal. Do not infer an ID or edit the JSON.

<!-- earlier-setup-recovery-example -->
```js
export async function recoverEarlierSetup(api, scope, ui) {
  const { home, owner, providerId } = scope;
  const read = async () => {
    const inventory = await api.listProviders({ home, owner });
    return inventory.providers.find(row => row.providerId === providerId)?.configuration;
  };
  const configuration = await read();
  if (!configuration) return { state: 'provider_missing' };
  if (configuration.known !== false) return { state: 'configured_view', configuration };

  const { migration } = configuration;
  const candidates = migration.candidates.map(candidate => ({
    fromRegistryId: candidate.fromRegistryId,
    draftIds: [...candidate.draftIds],
    setupOperationIds: [...candidate.setupOperationIds],
    uses: candidate.uses,
    unaddressableSetupOperations: candidate.unaddressableSetupOperations ?? 0,
  }));
  const recoveryUnavailable = migration.recovery?.available === false &&
    migration.recovery.reason === 'unaddressable_setup_operations';
  if (recoveryUnavailable) {
    ui.show({ state: 'needs_attention', reason: migration.recovery.reason, candidates });
    return { state: 'no_supported_action' };
  }

  const selected = await ui.selectDraft({ providerId, candidates });
  if (!selected) return { state: 'declined' };
  const { fromRegistryId, draftId } = selected;
  if (selected.providerId !== providerId || !migration.candidates.some(candidate =>
    candidate.fromRegistryId === fromRegistryId && candidate.draftIds.includes(draftId)
  )) return { state: 'selection_mismatch' };

  const exact = { providerId, fromRegistryId, draftId };
  if (await ui.approveDiscard({ ...exact }) !== true) return { state: 'declined' };
  const receipt = await api.discardEarlierConfigurationDraft({ home, owner, ...exact });
  return { state: 'reread', discarded: receipt.discarded, configuration: await read() };
}
```

The host UI must show and approve the exact selection for this provider, not
auto-select a draft. The reread lets Gozar adopt automatically when the earlier
scope is no longer blocked. With partial secret cleanup, retain the exact draft
ID and retry that scope; do not switch drafts or edit state files. A same-lineage
retry after adoption returns `discarded: false` without changing bytes. A rival
lineage claim is refused as `taken`. The example uses host-provided UI callbacks;
it does not call a provider or try to finish a setup operation.

A durable route paused after its provider address was ended outside Gozar carries
`reason: 'ended-outside'` in routeStatus, listRoutes and watchRoutes. An ordinary
app pause has no reason. This is recorded stop evidence, not a fresh provider
proof. A new approval that opens the address clears the reason.

When a new durable reconsent request omits `operationId`, its operation receipt
is null, not the previous operation ID. Operation IDs bind the exact approved
intent and recovery journal; reusing the previous ID for a new approval would
ambiguously associate an older operation with a new opening. Pass a fresh
operation ID when your app tracks the new operation.
