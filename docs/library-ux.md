# Gozar as an imported library

## The experience to ship

The app already owns its loopback listener and UI. Mount `createServiceVerifier()` before
application routes if you use a durable Tailscale Funnel or Serve route, or your own HTTPS
address (session or durable): those ways compare the app's challenge over loopback and over
the published address. A Gozar-owned session or attached route proves through Gozar's own
gate, so it doesn't need the app verifier. Mount it when leaving the choice to the default
`forward.start` policy, which can choose a durable route. Neither proof adds authentication
to your app. See [service routes](service-routes.md) for the verifier contract.

The installed-package tests import and run these consumer lines unchanged.
`port` is your app's loopback port; `ui` and the `publishSignedAddress`,
`showOffline`, `showOnline` and `showRecoveryFailure` callbacks are supplied by
your app, not by Gozar. See the [quick start](../README.md#use-it-from-an-app) for
an example with a runnable script:

```js
import * as gozar from '@tnunamak/gozar';
let route = await gozar.forward({ app: 'my-app', port, policy: { accounts: 'existing-only', lifetime: 'prefer-lasting' } });
try {
  while (route.needsAction) route = await route.resume(await ui.show(route.needsAction));
  route.on('change', ({ oldOrigin, newOrigin, at }) => publishSignedAddress(newOrigin, { oldOrigin, at }));
  if (route.url !== null) publishSignedAddress(route.url);
  route.on('down', ({ downSince }) => showOffline(downSince));
  route.on('back', showOnline);
  route.on('halted', showRecoveryFailure);
  await ui.untilClosed();
} finally {
  await route.close();
}
```

`forward` owns cataloging, selection, operation IDs, consent receipts, readiness,
recovery and cleanup. A published result has `url`, `provider`, `lifetime`,
`downSince` and `needsAction`. `lifetime` distinguishes a persistent provider route from
a session; neither describes a promise of uninterrupted access. `provider`
includes typed facts about whether the provider can read the traffic, so the app
can choose encryption.

`url`, `downSince` and `needsAction` are current properties: read them each time
you use them. `url` is the verified address, or `null` while the route is down, so
never keep the startup value as the address. `downSince` is when the current outage
began, or `null`. `needsAction` is `null` unless a later user step is waiting.
The same resource supports subscriptions and `resume` before and after its first
publication. Its `kind`, `lifetime` and `provider` are null before that publication.
Check those properties before using them; they remain available during an outage.

A waiting resource has one `needsAction` to render and `resume(answer)` to continue.
The answer expresses the user's decision or supplied input, not a token/digest;
the descriptor lists acceptable answers, and Gozar rechecks the current step
before acting. Action results also have `close()`, so a failed or dismissed UI
can cancel and clean up the pending attempt. For a host that handles steps
immediately, `onAction: ui.show` runs the same UI hook inside `forward`. It never
turns an unknown or incomplete step into approval.

The descriptor's `answer.type` says what to collect:

| `answer.type` | The answer |
|---|---|
| `decision` | `{ approve: true }` or `{ approve: false }` |
| `value` | `{ approve: true, value: '…' }`; `answer.format` names the kind of text and `answer.options`, when present, lists the accepted values |
| `secret` | `{ approve: true, secret: '…' }`; Gozar hands it to the configured secret backend and does not return it |

`{ approve: false }` declines. The run stops, nothing is published, and the call
rejects with `stopped_by_user`. An answer the step does not accept, or an answer to
a step that a newer step replaced, rejects with `invalid_input`; render the current
`needsAction` again. A route that is already published can need a later user step
too. Then `route.needsAction` holds it, `route.on('action', render)` announces it and
`route.resume(answer)` answers it; the loop above handles it the same way.

When no provider meets the policy, the developer catches a typed error with a
per-provider explanation. For a strict lasting-route request on a machine
without a ready lasting provider, for example:

```js
{
  code: 'requirements_unsatisfied',
  message: 'No public HTTPS provider meets the requested account and address policy.',
  unmet: [
    { provider: 'tunnl.gg', missing: ['account', 'lasting route'],
      policyChanges: { accounts: 'allow-setup', lifetime: 'session' } },
    { provider: 'localhost.run', missing: ['lasting route'],
      policyChanges: { lifetime: 'session' } },
  ],
  nextAction: null
}
```

Each entry also has `kind` (`'durable'`, `'session'` or `'attached'`), the route type
Gozar considered. The app can render every entry without provider branches. `policyChanges`
explains an alternative the caller may explicitly request; it never applies
it. Allowing account setup permits an action, not a claim that sign-in already
succeeded. Unknown prerequisites remain unknown, and an explanation must not
suggest a policy change that still cannot admit the provider. Diagnostics cover
every considered provider, including unavailable and unknown candidates.

This is a failure, not a fictitious setup step that cannot satisfy the policy.
Here `nextAction: null` means there is no setup action that can satisfy the
current policy. The caller must explicitly choose a different policy to retry.

`close()` is the explicit stop of this managed run. It first records that the
run must not reconnect, then resolves only when owned cleanup is confirmed.
Otherwise it rejects with `code: 'cleanup_debt'`; the app must report that
cleanup is unconfirmed, not that the route is off. It can retry `route.close()`.
The cleanup record survives process exit. A later `forward` call for this app
reconciles that debt before starting anything and rejects with `cleanup_debt`
if removal is still unconfirmed. No background retry is promised while the
application is not running.

The default scope is the app's private managed state under the default Gozar home
(`GOZAR_HOME`, when set). Advanced hosts can supply storage, backend and identity
through their configured factory, and a different scope for `forward`'s managed state:

```js
import { createGozar } from '@tnunamak/gozar';
const gozar = createGozar({ forwardHome: '/var/lib/my-app/gozar', secretBackend, identity });
const route = await gozar.forward({ app: 'my-app', port, onAction: ui.show });
```

`forwardHome` is an absolute path. It moves only `forward`'s managed state; every
other call still takes its own `home`. The factory's registry, secret backend, host
capabilities, identity and origin acknowledgment apply to its `forward`, exactly as
to its other calls. Creating a factory starts nothing and writes nothing.

A normal restart uses the same `forward({ app, port, policy })` call; the host does not
look up a handle or run a separate recovery step. Within the app's state scope,
the same `app` identifies its managed service. Gozar rechecks the supplied target,
policy, current provider facts and saved approval before reattaching or
re-establishing the route. An unchanged approved disclosure needs no second
consent click; a different `port` is a different target and asks again. Reattachment can return `needsAction` when approval or setup is
needed. A changed policy is re-evaluated, not ignored during recovery.

While the app holds the resource, Gozar retries route loss with bounded backoff.
If those attempts run out, it stays down with `url: null` and the observed
`downSince`; it does not claim recovery. A `halted` event carries the error `code`,
that outage time and `retrying: false`, including when cleanup debt blocks recovery.
The first subscription receives this notice even if it happened before subscribing.
Show the failure, close the old resource and settle any cleanup debt before requesting
a new run with `forward`.

If the retained provider no longer qualifies, Gozar must settle its owned
cleanup before selecting another eligible provider; unresolved debt blocks
replacement. Selection prefers an already usable lasting route, then an
eligible anonymous session, using provider data rather than branches in the
host. Unknown prerequisites do not count as eligible.

A stopped run never restarts itself, even after a late proof or process restart.
A later explicit `forward` call requests a new run and may reuse unchanged
approved disclosure; stopping the old run does not itself revoke that saved
approval. Changed or revoked approval still requires a fresh decision. The
host decides whether to request a run at app startup; Gozar does not turn an
app's saved Off setting back on.

The first change subscription must receive a persisted startup origin change
and every verified origin change since `forward` returned, then future changes
in order. The subscription gap cannot lose an event. The example subscribes
before its initial address publication; Gozar owns the replay buffer.
Its `at` records when the new verified origin was observed, not an invented
time during offline operation. The app signs/distributes its address records;
Gozar does neither. A verified recovery emits `back` and clears the current
`downSince` while preserving the outage observation for that event.

Assessment: 2026-11-26. The first consumer is an application exposing an existing
loopback HTTP listener to public HTTPS clients. The application owns its listener;
Gozar owns reachability, provider selection and the route lifecycle.

## The managed route: `forward.start`

`forward.start` takes the same request as `forward` (without `onAction`) and returns
the managed route at once, before anything is selected or published. The app renders
one plain-JSON status object and answers the exact step it displayed:

```js
import * as gozar from '@tnunamak/gozar';
const route = gozar.forward.start({ app: 'my-app', port, owner: 'my-app', protection: 'sign-in-required' });
route.on('snapshot', snapshot => ui.render(snapshot));
ui.onAnswer((step, answer) => route.answer(step, answer));   // e.g. { approve: true } after the person confirms
ui.onTurnOff(() => route.stop());
process.on('SIGTERM', () => route.release({ deadlineMs: 5000 }));
```

`await gozar.forward(request)` keeps its 0.5 behaviour; both share the same managed record.

The snapshot (`route.snapshot()`, or every new revision through `on('snapshot')`) has:

| Field | Meaning |
|---|---|
| `version`, `app`, `revision` | The format (1), the app and a number that increases on every change |
| `intent` | `'on'` while the app wants the route; `'off'` after `stop()` |
| `status` | `'off'`, `'starting'`, `'needs-you'`, `'on'`, `'down'`, `'stopping'` or `'cleanup-unconfirmed'` |
| `exposure` | Whether any route of this app may be reachable now: `'none'`, `'applying'`, `'published'` or `'unknown'` |
| `address` | The only address to give other programs, or `null`. `address.expiresAt` is when the route itself ends (a session route's lifetime, UTC ISO-8601), so an app can say when a temporary address stops; the address is not offered past it. It is `null` for a lasting route or one that does not say |
| `way` | The provider and route kind in use, or `null`. `way.words.name` names it for a person |
| `step` | The one step waiting for the person, or `null` |
| `progress` | What a start is doing now: `stage` (`'checking'`, `'opening'` or `'proving'`) and `words` to show, or `null` |
| `down` | Since when the route is down, whether Gozar is still retrying, and words to show, or `null` |
| `cleanup` | `state` (`'none'`, `'unconfirmed'` or `'confirmed'`) and `next`, which is `null` or what Gozar does next (`words`, `retrying`) |
| `protection` | What guards the target, as the app stated it |
| `operationId` | The operation id of the current start or rebuild, as the host's own origin acknowledgment receives it |
| `error` | Why a start ended, with its typed code, or `null` |

`status` is `'on'` exactly when `address` is set, and `address` is set only from a proof
whose validity has not run out, for the reach the app asked for in `needs`:

| `needs` | The proof that turns the route on |
|---|---|
| `reach: 'internet'` (the default) | A verified check of an HTTPS address on a public host, taken from a public vantage or through the public address from this device |
| `reach: 'tailnet'` | A verified check of an HTTPS address from a tailnet provider; a route whose check did not run is not on |
| `reach: 'lan'` | A verified check of an address on a local network host from a local network provider, over HTTPS, or over plain HTTP only when the app asked for `transport: 'http'`; a route whose check did not run is not on |

An address that only this computer can open never turns the route on, whatever the reach, and
neither does an address of another reach than the one asked for (a local network address when the
app asked for `'internet'`, say). While the app holds the route, Gozar keeps that proof current:
before the proof runs out it checks the route again through its address. A provider can drop an address without warning while its own process
keeps running; the address then fails that check. For a session or attached route, a check that got no
usable answer (a time-out, a broken connection, an error page of the relay) does not take the address away yet: Gozar looks
again after 1, 2 and 4 seconds, and withdraws the address when all of these fail, about 22 seconds after the first failure
at the latest. When something other than the app answers, it is withdrawn at once, unless that answer is a 429, 502, 503 or 504,
which looks like the relay's own. `cloudflare-named` instead repeats its own check for up to 120 seconds. Settings that cannot be read
on this computer for a moment count as a check without an answer. The route is `down` when its address is withdrawn. A lasting (durable) route is `down` from its first failed check. Gozar records `down.cause: 'provider'` when the first outage observation is a typed
`unverified` route status, unless it already has a specific cause such as a network outage.
A failed check or ended watch without that status can leave the cause `'unknown'`; a later
observation doesn't rewrite the first cause. After two failed proof checks Gozar normally
removes a session route, confirms removal and opens a replacement under the same approval.
For a managed lasting address, a failed check alone never authorizes replacement. If another
program answers on the app's port, Gozar pauses forwarding and reserves the address. If Gozar
stops after removing a public rule but before it saves the pause, it asks again and the
address may change. The route turns `on` only after a successful check.

If the computer is renamed, managed `forward` checks the rule under the old name.
If it still matches, Gozar removes it and can use the new name under the same
approval when the provider, audience and other approved facts stay the same.
If someone closed the public address, made it private or redirected it, Gozar
asks again before opening a public address. A rule pointing to another app stays
untouched. If Gozar lost the reply to a write and cannot tell who owns the rule,
`down.words` tells the person to check it at the provider. Gozar keeps checking
and opens nothing while ownership is unclear.

The check of a session route ends at Gozar's own gate, so it does not say whether the app behind it still
listens. Gozar therefore also looks every 5 seconds whether something accepts a connection on the app's port. While
the port refuses, visitors get an error 502 and the route is `down` with `down.cause: 'app-not-listening'`. Gozar only shows
this: it keeps the route, removes and opens nothing, and the same address is `on` again when the app listens
on that port again. Another program that takes the port is not noticed.

While the app wants the route (its intent is on), Gozar does not give up: a lost route is retried
until it is back, with `down.since` kept from the start of the outage and `down.retrying: true`. The same
holds for a start that brings back an approved route that was on, or was being retried, when the app or the
computer ended: until it succeeds the route is `down`, not `off`. The removal of the earlier route is retried in the
same way while it gets no answer. A start of a route that was never on ends with `error`.

Such a start waits only for a fault that can pass by itself. Any other ends the wait: the route is `off` with
`error`, as at a first start, and the approval stays for the next `forward.start`. Once the route has been on in this
process, no fault ends the retrying. `down.words` then says what is wrong when only a person can end it, or when a helper
process does not end; show them. Examples are an approved service
that can no longer give what the app needs (`requirements_unsatisfied`), a service that needs a sign-in
(`setup_required`), another program that holds the address (`route_conflict`) and a refused approval
(`consent_mismatch`).

When the computer wakes from sleep, or its clock jumps, the proof taken before is dropped and the route is
proven again at once (`down.cause: 'sleep'` meanwhile); when its network interfaces change, the route
is proven again at once too (`down.cause: 'network'` if that check fails). With no usable network at all,
or while every check fails on the network, the route is `down` with `down.cause: 'network'`; Gozar
removes and opens nothing then, and proves the route again when the network is back. A check fails on the
network when this computer has no path out or cannot reach the name server. A name server that answers was
reached, so a name it does not know still counts against the route. The name server that a public check asks is a fixed one (`1.1.1.1`). When that one is out of reach, Gozar also asks the
name server of this computer for the address, and for `example.com` to see whether it works. This second look never
proves the route. It counts against the route only when it shows that the network works and the address is gone: the
name does not exist, or something other than the app answers there with a valid certificate.
Calls of the route API that fail for this cause carry `reason: 'network'` on the error. After the computer
restarts, a session route from before the restart ended with it: the next start does not wait for it or
take it back. It asks the library to remove it, which finishes the removal from the saved record, and opens
a new route as soon as that removal is confirmed. When the library still reports cleanup it could not
confirm (the provider's own settings for the route, or the release of the configuration the route held), a
restart does not settle it: the cleanup stays owed and nothing new opens beside it. A lasting route is renewed in
place by its provider. A session route cannot overlap its replacement on the same port, so a session
that ends is replaced after it ends, not before.

Only one route of an app is live at a time. A route whose removal is not confirmed may still be live,
so nothing new opens beside it: `cleanup.state` is `'unconfirmed'` with `cleanup.next` saying what Gozar
does next, and Gozar keeps trying to remove it. The route comes back as soon as the earlier one is
removed.

`stop()` is final. Gozar saves the stop before it waits on or removes anything: a route request or a
setup step still on its way to the provider when the person stops is never taken as the route coming
on; a route that lands then is removed, and `exposure` is `'none'` only once nothing is left. Just before
each call to a provider, Gozar reads the saved record again and makes the call only if the route is not
stopping and its approval is still the one the call is made under. If the app exits while stopping,
`gozar.settle({ app })` finishes the stop, even with the route turned off, and resolves with the
snapshot; it also retries any removal that is not yet confirmed. `forward.start` settles first by itself.

An app that exited with `release()` left its route on. If its deadline passed during allocation, a new manager
gets `busy` until the first manager finishes recording the result; it does not open another address.
To turn it off without starting it again (the person
switched it off while the app was closed, say), call `gozar.settle({ app, owner, intent: 'off' })`: Gozar saves
the stop, removes the route and resolves once the removal is confirmed, with `intent: 'off'`, `status: 'off'` and
`cleanup.state: 'confirmed'`, or with `cleanup.state: 'unconfirmed'` and the `cleanup_debt` error. The route stays
off: nothing turns it on again until the app calls `forward.start`, which then begins a new run under the saved
approval. While a live process manages the route, `settle` rejects with `busy`; that process stops it with `stop()`.

`settle` answers within `deadlineMs` (default 60000, at most 600000), plus at most one second. The deadline
covers everything settle does: taking the app's lock (which never waits; a live process is refused at once with
`busy`), reading the saved record and its owner, and the provider calls. When any of them has not answered by
then, Gozar takes at most one more second to save the stop as unconfirmed cleanup, and resolves with
`status: 'cleanup-unconfirmed'`, the `cleanup_debt` error and `cleanup.next` saying how the removal is retried:
the next `settle` or `forward.start` tries it again **when that stop was saved**. When the stop could not be saved,
the snapshot reports `status: 'cleanup-unconfirmed'`, `exposure: 'unknown'` and `cleanup_debt`. Call `settle` again,
not `forward.start`: without a saved stop, there is no persistent off intent. After the deadline and margin,
the expired settlement cannot save a new result. Returning the app's lock is also bounded by that margin;
if the lock write is stalled it may finish after the answer. With `intent: 'off'`, a failure to read the initial
saved record before the deadline still rejects with its own error and says the stop was not saved.

`settle` acts for the owner the route was started with. Without `owner`, it reads the owner from the saved
record; an `owner` that differs from the saved one is refused with `route_conflict`.

A route left on by one release of Gozar can be removed by a later release, in the same boot, even when its
approval changed and it cannot be taken over: removal rests on the configuration that release saved for exactly
that route in this home, under the same registry lineage. A registry of another lineage, or of none, cannot
remove it; the route then stays as unconfirmed cleanup until its own lineage removes it.

A step has `kind` (`approve`, `value`, `secret`, `choice`, `open` or `wait`), `words`,
`facts` and, for an approval, `reason`: `'first-time'`, `'changed'`, `'library-updated'`,
`'approval-ended'` or `'unknown'`. Its `id` stays the same across restarts of the app, and
its `revision` changes whenever its content changes. `answer` acts only on the step shown
now; any other id, revision or generation rejects with `step_changed`, and `error.step` is
the current step to render. A `wait` step means Gozar cannot yet read back whether an
approved setup step took effect; it retries nothing meanwhile and clears by itself. When
the secret store is locked, a secret step comes back with `blocked: 'secret-store-unavailable'`
and nothing is saved. Gozar saves a step before it shows it, and saves what a setup step will
do before it runs, so a restarted app continues the same setup step instead of starting over,
and never repeats a setup step it cannot prove did not run.

Some setup steps are done elsewhere: a page in the browser (`open`, with its `link`), or something on this computer, such as
starting a program (`approve`). Gozar looks every two seconds whether such a step is done, and shows the next one by itself. The
person can also answer `{ approve: true }`; when it is not done yet, the same step stays. In `forward` with `onAction`, the handler
gets `{ signal }` as its second argument, which aborts when the step is over. With `resume()` each step waits for its answer. The
approval of the address always waits for the person. A sign-in link in `link` is private and works for a short time: open it, do
not save it.

A setup step of a built-in way says in `words.title` and `words.body` what to do, for somebody who does not know the provider, and
keeps the technical text in `words.support`. `words.help` says when
the step goes on by itself. So an app never needs a provider's name: it says what it needs, for example a lasting address on the
internet, and draws the steps as they come. `test/node/app-without-providers.mjs` in the repository is such an app.

A setup step shows, before it is approved, every value it will act on: after the provider's facts come rows with
`source: 'action'` and ids `action.<field>` for its command (one row, quoted as a shell takes it), the programs it
needs, the host and port it connects to, the address it listens on, the permissions and requests it uses, the thing
it acts on and what it changes on this computer. Its `link` is the page it opens and its `options` the values on
offer. These are exactly the values its approval covers, so the person approves what runs and nothing else.

For a route approval whose way has its own words, `words.title` and `words.body` are that way's confirmation, with the
app's name in the body (see `appName` under Ways), and `words.help` is `null`. Show them as they are. `words.support` is
plain technical text, one fact per line: keep it behind a "Copy details for support" button, not on the page. It is set
on a route approval and on the setup steps of the built-in ways. A way whose definition gives no words of its own keeps its technical title, body and help, and
`support` holds the same technical text.

A route approval also carries `disclosures`, typed for an app to show: `reach`, `transport`, `tlsEndsAt` (where TLS
ends: `'endpoint'`, `'provider'` or `'unknown'`), `readers` (`provider`: whether the provider can read the traffic,
`null` when unknown; `others`; `metadata`), `cost` and `address` (`canChange` is false only for a stable address). They
are read from the same consent data the approval digest covers, so a change to any of them asks again. Each way from
`plan()` carries the same `disclosures`.

An approval stays valid until something it covered changes: the provider, its disclosed facts,
the account or grant, the library version or the stated `protection`. Time alone never ends it.

`stop()` is the person turning the route off: it removes the route and resolves once removal
is confirmed (or rejects with `cleanup_debt`). `release()` is the app shutting down: it keeps
the intent (on) and any waiting step for the next start, and the app stops holding the route.
Who holds the route after `release()` depends on its kind:

- A session route that reaches the app through Gozar's gate is tied to the app by a lease. Its
  controller keeps the route for a grace period of about 20 seconds of awake time after the app's
  last beat, then removes it by itself, unless `forward.start` takes the route back first. Only the program
  run that opened the route can do that, with the same route API: after `release()`, for example. A restarted program can
  take back the lease, but not prove the route again, so its session route is removed and another one opened under the same approval, so the address may change
  (`change`). [Why, and what taking it back would need](design/session-route-after-restart.md).
- A lasting route, and an address the person runs themselves, stay until `stop()` or
  `settle({ app, intent: 'off' })`.

Until a process manages the app again, `exposure` is `'unknown'`, because the saved record still
names the route. The next `forward.start` takes the route back when it still qualifies (a session route only
within the same program run, as above), or removes it and confirms that before it opens another; a
removal it cannot confirm is shown as cleanup owed (`cleanup-unconfirmed`), and nothing new opens beside it.
`settle({ app, intent: 'off' })` removes the route without starting it.

`owner` makes the route use the provider settings and credentials the app saved under that
owner (through the configuration calls), so the host does not admit a second owner for `forward`.
`adopt: handle` takes an existing route of that owner into the managed record when it still
qualifies; otherwise Gozar removes it, confirms the removal and asks for approval once with
reason `'library-updated'`.

### Ways, and what the app needs

`needs` says what the app needs from an address: `reach` (`'internet'`, the default; `'tailnet'`; or
`'lan'`), `transport` (`'https'`, the default, or `'http'`, only for `'lan'`) and `addressMayChange`
(`false` keeps only ways whose address stays the same). The snapshot's `address.reach` and
`address.check.vantage` say who can open the address and from where Gozar checked it; an address only
this computer can open never counts.

`plan` lists the ways the app can be reached now, recommended first, without starting, writing or
asking anything. The app can show them and start the one the person picks:

```js
const ways = await gozar.plan({ app: 'my-app', port, needs: { addressMayChange: false } });
// [{ id: 'tailscale-funnel:durable', words: { name, address, cost, needs, readers, confirm, support }, facts, steps: 1,
//    asks: ['approve'], reach: 'internet', addressMayChange: false }, ...]
const route = gozar.forward.start({ app: 'my-app', port, way: ways[0].id });
const absent = await gozar.plan.diagnostics({ app: 'my-app', port });   // each way not offered, with its reasons
```

Each provider is listed once, as its recommended way: a lasting way that is ready before a session way, a way that needs
setup after one that is ready. `words` is what to show for the way, as written:

| Word | Says |
|---|---|
| `name` | The way's name |
| `address` | What you get |
| `cost` | What it costs, and whether it needs an account |
| `needs` | What must already be on this computer |
| `readers` | Who can read what passes through |
| `confirm` | `{ title, body }`: what to show the first time the way turns on; the app's name is in the body |
| `support` | Plain technical text, one fact per line, for a "Copy details for support" button |

`address`, `cost`, `needs`, `readers` and `confirm` are `null` for a way whose definition gives no such words;
`name` is then its label. `plan` and `forward.start` take `appName`, the app's name as a person knows it: 1 to 64
characters that are letters, marks, digits, punctuation, symbols, spaces, or the zero-width joiner and non-joiner
that join emoji and some scripts (default `'This app'`; line breaks, tabs and other control or format characters are
refused with `invalid_input`). It replaces `{app}` in the confirmation. `appName` and `support` are only shown and are
no part of what an approval covers. For a way whose definition declares `operationalRevision` (every built-in way),
rewording its words keeps the person's approval. A custom way without one is bound to the whole set of ways it is loaded with, so
changing the words of any of them asks the person to approve that custom way again.

`steps` counts what the person does before the way is on; `asks` names the kinds of answer they give.
A chosen `way` is the only one used. An address the person runs themselves is listed as a way and used
only when chosen: it asks for the HTTPS origin (Gozar checks the format before anything acts), then shows
its reach and how Gozar checks it before the approval.

These calls need no running route:

```js
const settled = await gozar.settle({ app: 'my-app' });           // finish a stop cut short; starts nothing
const exposure = await gozar.exposure({ app: 'my-app' });        // from the saved records alone
const local = gozar.mayTreatAsLocal({ ingress: gozar.ingress(req), exposure });   // true only for 'not-a-route' with 'none'
```

`gozar.ingress(req)` says whether a request reached the app through one of its routes. It answers
`{ through: 'unknown' }` whenever Gozar cannot tell, so an app never treats such a request as local:
until Gozar has read the saved routes of every home this process uses (on the first route call, and
again on each `exposure()`), while a start is in progress, and while any route without a mark may reach
the app. The mark is provenance, not authentication; keep it and the `gozar-route` header out of logs,
traces and responses. See [Telling routed requests apart](../README.md#telling-routed-requests-apart).

## The same task without `forward`

With the application's port and state directory already known, the first ten
ordinary lines describe a request, rather than return an address:

```js
import { createGozar } from '@tnunamak/gozar';
const api = createGozar();
const query = {
  schemaVersion: 1,
  home: appStateDirectory,
  owner: 'member-service',
  target: `127.0.0.1:${port}`,
  usage: { kind: 'attached' },
  requirements: { reach: 'internet', transport: 'https', payloadAccess: 'allow-provider', address: 'any', setup: 'allow', protocols: [] },
};
```

The remaining path is `catalogRoutes(query)`, choose an eligible candidate,
render its consent, obtain approval, persist an operation ID, and call `expose`
with that candidate's token, disclosure revision and consent digest. Only
`published` is shareable. The host must retain partial handles, observe changes,
and check `closeRoute`'s cleanup result. See the [complete example](../README.md#route-by-requirement).
Fewer printed lines would not remove those responsibilities.

Provider preferences are already data: the catalog ranks candidates;
`getRoutePreferences`/`setRoutePreferences` store their order. `providerId` can
pin one explicitly. Starting one candidate does not automatically try others.
Errors expose `code`, `message`, `nextAction`, and sometimes `route`; a failure
with a route can still owe cleanup. See the [contract](embedding-contract.md).

## Prior art

These are different ownership models, not interchangeable implementations.
Authentication and installation prerequisites are outside the small call shown.

| Library | First useful call and result | Choice and lifecycle |
|---|---|---|
| [ngrok JavaScript](https://github.com/ngrok/ngrok-javascript) | `await ngrok.forward({addr: port, authtoken_from_env: true})`; listener exposes `url()` | ngrok only; listener has async `close()`, status callbacks and rejected start promises |
| [ngrok Go](https://github.com/ngrok/ngrok-go) | `ngrok.Listen(ctx)` returns a listener with `URL()`; pass it to `http.Serve` | ngrok only; Go errors and context/listener lifecycle |
| [tsnet](https://tailscale.com/docs/features/tsnet) | create `tsnet.Server`, then `Listen("tcp", ":80")` | embedded Tailscale node and identity; not an existing-listener forwarding API or automatic public HTTPS |
| [cloudflared](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) | documented quick path starts `cloudflared tunnel --url …` and reports a temporary URL | connector process; a supported general-purpose embedding SDK was not established by this assessment |
| [localtunnel](https://github.com/localtunnel/localtunnel) | `await localtunnel({port})` returns a tunnel with `url` | provider/server-specific; events and close lifecycle; requesting a subdomain is not retaining its ownership |

Gozar should offer the same small resource-shaped entrypoint for an existing
listener, while keeping its provider-neutral selection and stronger proof,
consent and cleanup semantics. It should not require the application to turn
the CLI into its library interface.

## The decisive consumer constraint

A lasting service intent, a persistent provider rule, an unchanged address and
an uninterrupted request are four separate properties. Today `durable` excludes
the anonymous session providers. Relabeling a session would not fix this.

For new installations, [tunnl.gg stable URLs](https://tunnl.gg/stable-urls)
require account/key registration; the old-key exception ends December 1.
[localhost.run free names rotate](https://localhost.run/docs/forever-free).
The separate continuity survey found no documented anonymous, exclusively
retained weeks-long address among those services, Serveo and localtunnel.
A requested name is insufficient evidence. No hosted route was tested.

The consumer accepts a managed logical route that can publish a new verified
origin to its signed address directory. It no longer requires an unchanged
anonymous URL or long quiet responses; both sides retry short polls. Reconnecting
after sleep cannot preserve an already broken HTTP request. Other consumers'
streaming requirements still need provider/protocol evidence.

## Build target and acceptance

Offer one host operation over an existing listener: return a published managed
route or one current setup/consent action. Operational failures remain typed
and carry retained cleanup state. The application supplies its identity,
storage and approval UI, not provider branches. The `forward` contract
above is implemented in the package source and exercised by the installed-package
tests. Neither a release nor acceptance against a live provider is claimed.

The resource must expose verified origin changes, publication withdrawal,
`downSince`, events and close. Persisted intent and bounded reconnect belong in
Gozar. Provider order and account, stability, streaming and payload-visibility
constraints belong in catalog data. A fallback must satisfy the approved policy;
a changed disclosure requires fresh approval. Debt must not disappear to make
another allocation look successful. Distinct applications keep distinct scopes.

Acceptance is an installed-package consumer using a real owned local listener:
short first use, published-only output, one actionable setup result, approved
selection/fallback, origin withdrawal/reannouncement, restart recovery and exact
cleanup isolation. Negative tests cover stale consent, unsuitable anonymous
providers, unknown payload visibility and retained debt. A final consumer check
must distinguish this from an unchanged-URL guarantee.

First build: correct the stale tunnl.gg account metadata and disclosures.
Parallel prepaid surveys cover SDK entrypoints and the current orchestration
gap. Their evidence determines the bounded API/lifecycle build rows; no provider
promise, release or live deployment follows merely from this note.

## Testing managed forward

`await createTestingGozar({ effects, forwardHome? })` from `@tnunamak/gozar/testing` gives a
harness with `gozar`, `events` and `close()`. Its fixture API has `gozar.forward`, `gozar.plan`, `gozar.settle` and `gozar.exposure`. They
use the harness's fixture route methods, not the ambient production API. Omit `forwardHome`
for a temporary fixture home, or pass an absolute scratch path to simulate a restart.
Stop any started routes before closing the harness. On successful close, the harness removes
its own temporary home; it never removes one you supplied.
