# Changelog

## 0.10.1

- **After the computer gets a new name, an app that uses `forward` opens its address again only if that app still answers.** Before, a crash at the wrong moment or a lost record could open the new address for another program on the same port. Gozar now asks the app before it opens the address, checks again afterwards, and closes the address if the answer is wrong or missing.
- **Gozar says that nothing is open only when it has seen that.** If somebody restores a closed address while Gozar waits for an answer, it reports the address as open. While a cleanup is not confirmed, it says that it does not know.
- **Your yes is kept when the list of ways to reach your app can't be read for a moment.** Before, Gozar asked again.
- An app that is told its address through `acknowledgeOrigin` is asked once per opening. After an attempt that may have reached the provider, the request can come before the rule stands. See `docs/embedding-contract.md`.
- 0.10.0 can read and manage the addresses that this version saves.
- For people who work on Gozar: the live route checks in `harness/` use today's commands, refuse before they take the lock, and clean up after an interruption.

Known limits: an address whose record had already lost its name and ID under 0.10.0 is still treated as in 0.10.0. If somebody puts back exactly the same rule while Gozar is removing it, a retry can remove it. If Gozar stops right after it opened an address, nothing checks that address until Gozar runs again.

## 0.10.0

- An app that uses `forward` keeps its lasting address when the app restarts, stops answering for a while, asks for approval, or when a check fails for a moment. Before, the person could get a new address, and the one they had shared stopped working. If another program answers on the app's port, Gozar pauses forwarding and reserves the address. If Gozar stops after closing a public address but before saving the pause, it cannot tell who closed it. It asks again, and the address may change.
- After the computer gets a new name, an app that uses `forward` opens its address again under that name. If somebody made the public address private or pointed it at another program, Gozar asks before it opens it again. If Gozar cannot tell who set a rule, it leaves the rule alone and says what to check.
- `gozar status`, `route-status`, `routes` and `close` stay quick on a computer that has opened and closed thousands of addresses.
- `gozar expose` for an attached address ends with an error if its input closes before the address is ready. If its cleanup fails, it prints the command that closes the address, with the folder that it was opened in.
- With one current version and an intact home, retrying a durable close cannot remove an address opened later under the same name. Gozar saves the removal before it forgets the route, even without an operation ID. Retrying after an interruption can finish the close. A completed user stop also counts. If a matching rule comes back after a pause, Gozar leaves it in place and reports that the address is still open.
- `gozar status`, `stop` and `allow` accept `--home DIR`. Commands printed by `status` keep that folder. A missing folder is reported. If there is no session to stop, Gozar names the port, exits 3 and returns `route_not_found` with `--json`.
- `gozar status` lists attached addresses until closure is confirmed. If their controller is gone, check and disable any remaining address with the provider.
- When a check times out or gets an error or redirect, `status` explains that the app may be restarting or visitors may reach another program. In JSON, look for `caution` or `warning`. The old `targetCheck` value `another program is listening` is now `the app's answer could not be checked`.

## 0.9.2

- **A refused address says what is wrong with it.** When the name server, the certificate or the provider was the reason, an app that uses `forward` was told to mount the service check, which it often had. Now the message names the real reason and what to do.
- **An address that would not close now closes.** `gozar close`, `route-status`, `routes` and `watch` could fail with "Unexpected cleanup reference entry", and the address stayed open. If you saw this message, run `gozar close` for that address again after the update.

## 0.9.1

- **A temporary public Tailscale address that somebody closes in its first seconds stays closed too**, and `forward` asks first.
- **Better advice when another Tailscale account is signed in and switching back does not help.** Sign in to the account that you want to keep, remove every other one, and add them again only when the message is gone.

## 0.9.0

- **An address survives a switch to another Tailscale account.** Tailscale serves only the addresses of the account that is signed in. Before, Gozar took a lasting address for closed after a switch: an app could forget it, and it was open to the internet again when somebody switched back, with nothing left that could close it. Now Gozar keeps it, says that another account is signed in, and goes on with the same address after switching back, without a question. An address that you stop meanwhile stays listed until Gozar has removed it in its own account. This holds for addresses from earlier versions too, also when the other account is signed in at the first start after the update.
- New for apps: `reason: 'other-account'` with `provider_unavailable`, and the failure reason `PROVIDER_OTHER_ACCOUNT` in `routeStatus`. `forward` waits and tells the person what to do. To leave the old account for good, remove it from Tailscale: Gozar then goes on in the new one.
- **A lock wait keeps its limit when the computer's clock is set back.** Before, an app that waited for its turn could wait longer than the limit that it asked for.
- **A wrong answer at the public address is told although your app's own port refuses.** Before, the refused port hid it for up to 15 seconds, and `routeStatus` kept the address up although another program answered there.
- **A good check of a lasting address counts for 15 seconds at most**, also when the computer's clock is set back or the computer sleeps in between.
- **A temporary public Tailscale address that somebody closes stays closed.** This holds for `tailscale funnel reset`, `tailscale serve reset` and Ctrl-C at its program. Before, `forward` opened it to the internet again without a question. Now it asks first. After a crash or a restart of Tailscale, the address still comes back by itself.
- New for apps: the view of a removed session, from `routeStatus` and `closeRoute`, carries `reason: 'ended-outside'` in that case. An app that opens sessions itself asks the person before it opens the next one. For `@tnunamak/gozar/testing`: a `spawn` / `read` answer without an `exitCode` now means that a signal ended the process, not that it ended with 0.
- **`gozar expose` now ends when its address is closed from another terminal.** It says that the route has ended and exits 0, instead of holding on until it is killed. A check that fails for a moment does not end it.
- **A program that opened an attached or session address can end after another process closed it.** Once the program has seen that the address is released, nothing Gozar held for it keeps the program running.

## 0.8.0

- **An address is called back only after a good check.** `forward` no longer ends an outage on a view that carries a `failure`. One unanswered check still leaves an address up that was up. After a restart, an address whose check gets no answer is looked at again. If it answers while its last good check still counts, the same address comes back by itself. If not, Gozar removes the address and opens it again, and a session then gets a new address.
- **An expired caller no longer takes its turn in an app's own queue for a lock.** It is told that the lock is busy, and the next caller gets the turn.
- **The list of ways to reach your app fills faster.** It no longer waits for itself when several ways are read at once.
- **An app can read why a paused public address waits.** When somebody closed it outside Gozar, for example with Tailscale's own command, `routeStatus`, `listRoutes` and `watchRoutes` now carry `reason: 'ended-outside'`. A pause by the app carries none.
- The contract now says that a new approval without an `operationId` comes back with `operationId: null`. Pass a new one if your app compares it.
- **An app can say why the check of a lasting address failed.** `verification.failure` now has the reason there too: no answer, a late answer, or an answer that is not from this app.
- **One unanswered check no longer takes a lasting address down.** While your app keeps running, `routeStatus` keeps an address within 15 seconds of a good check and shows the `failure` beside it. A wrong answer, a pause, a stop or a fourth unanswered check takes it down. The ordinary watch looks every 60 seconds, so there one unanswered look still takes the address down, unless something else checked it within the 15 seconds before.
- **An approved lasting address comes back by itself when Tailscale starts after the app.** A managed start waits while Tailscale starts, is not connected, or does not carry the address yet. It shows `down` with `retrying: true`, and puts the same address on again. When Tailscale is not connected, `down.words` says to start it and sign in. Before, the start ended and the person had to switch it on by hand.
- **A removal that Tailscale could not do while it was stopped is tried again.** Until then `cleanup` is `unconfirmed`.
- **`releaseRoute` with `mode: 'dismiss'` now fails with `stopped_by_user` and `reason: 'ended-outside'` until the app passes `keepIfEnded: false`.** This holds for what is left of a public address, and for a provider that is not available. An app that calls it has to handle this: end its saved approval, then call with `keepIfEnded: false`. A private address of a built-in way is dismissed as before. If your app brings its own provider without the optional `isPublic`, Gozar can't tell whether the address was private, so the call fails there too.
- The Tailscale setup steps show a command only on a system where it works, and with the real user name in it.

## 0.7.6

### Changed

- **A first Tailscale address takes two approvals in the browser, and no typing.** You sign in to Tailscale, and you allow the feature on Tailscale's own page. Gozar no longer asks for your email and your network's DNS suffix before the sign-in. After it, Gozar shows which account and computer it found, and you confirm them. The two administrator pages, for HTTPS certificates and for the access policy, are shown only when Tailscale names no page of its own.
- **A finished step goes on by itself.** While `forward` or `forward.start` shows a step that you do in a browser or on this computer, it looks every two seconds whether it is done. The approval of the address never goes on by itself. With `resume()`, which does not name the step it answers, each step still waits for its answer.
- **`plan()` and a start without a `way` use the same order**, and a way that this release does not offer is used only when you choose it. Catalog candidates say so in `offered`.
- **An app without a `policy` now gets a setup step where `forward.start` ended with `requirements_unsatisfied` before.** The start may use a way that needs an account. The person reads that an account is needed, and with whom, before any sign-in, and nothing opens before their approval. `policy: { accounts: 'existing-only' }` keeps the old behaviour.
- **A lasting public address that you close with Tailscale's own command stays closed.** Before, the next `ensureRoute` opened it to the internet again without a question. It now answers `stopped_by_user` until you approve again, for the same address, with `reconsent: true`. The same holds when somebody makes it private, when another program takes it, or when a private address was made public. The error and `stoppedRoutes` in `status` say `reason: "ended-outside"`. While Tailscale is away or after a restart of the computer nothing changes, and a private address still comes back by itself. A new name for the computer doesn't hide it either: `forward` still asks before it opens an address under the new name. In a few cases Gozar can't tell who closed a public address, and asks once although it was nobody: when a program is killed exactly between Gozar's own change and its note, when Tailscale's answer to a change is lost or Tailscale couldn't save the change to disk, after you signed out of Tailscale or switched to another Tailscale account, and when 0.7.5 had noted before the update that Tailscale refused to open the address again or that the computer had another name.
- **What your app has to do for that.** An app that calls `ensureRoute` itself and never passes `reconsent` can't open such an address again. When `ensureRoute` fails with `stopped_by_user`, ask the catalog with the route's own `origin`, show that offer, and pass `reconsent: true` with the new `approval`. Until your app does this, a user can run `gozar allow --route ID`. An app that uses `forward` needs no change.
- **`forward` keeps that promise too, for a lasting public address.** It ends its saved approval before it removes such a route, so the next start asks. An app that saves approvals itself passes `keepIfEnded: true` to `closeRoute` and gets `reason: "ended-outside"`.
- The fake provider in `@tnunamak/gozar/testing` now behaves like this for `reach: 'internet'`. A test that takes its rule away and expects the address back needs a new approval.
- The setup steps of the built-in ways say in `words.title` and `words.body` what to do, for somebody who does not know the provider. The technical text is in `words.support`.
- `onAction` gets a second argument, `{ signal }`. It aborts when the shown step is over; an answer after that is ignored.

### Fixed

- **Something else shared on the same Tailscale port no longer costs you your address.** When another program added a path next to a durable route, for example with `tailscale serve --set-path`, Gozar neither removed nor restored the route. It now removes and restores only its own "/". The other path stays as it is, and Gozar never changes whether that path is public. If the route can't come back without such a change, it stays closed with `port_occupied`, and its approval is kept.
- **An address comes back after a pause that was cut off.** When Gozar couldn't confirm a pause, or found its rule changed, every later start was refused, even when the rule was as before. It now looks again. If its own rule stands, the route goes on at the same address. If the rule is gone, a private address is opened again, and a public one asks.
- **A stop that was cut off is finished.** When `gozar stop` was killed halfway, the address could stay open although the route was listed as stopped. The next start now closes it before it answers.
- **Gozar never removes or reuses a rule that it can't prove to be its own.** When a start was cut off and somebody then changed the port's public setting, the rule stays and `status` says `uncertain`. When somebody puts a rule back by hand after Gozar had closed the address, a new approval for exactly this address takes it over.
- **Removing a route after the computer was renamed keeps a rule under the new name on the same port.**
- **An app can offer Tailscale when nobody is signed in or it is not installed.** `forward` said that the way "cannot be used now". It now starts the setup. An app without its own installer gets Tailscale's download page.
- **A setup that waits for an administrator is shown.** `forward` ended with `setup_required` and did not say what to do.
- **The sign-in link is there.** A step with a sign-in link came without it in `forward`. The link is shown and never saved.
- **A refused or expired sign-in is offered again**, instead of ending the setup.

## 0.7.5

### Fixed

- **A full disk or a busy moment on your own computer no longer takes an address away until you approve it again.** Before each check of an address Gozar reads the saved provider settings. When that read failed, Gozar treated it like a change of what you had approved. It now counts as a check without an answer: the address stays while Gozar looks again after 1, 2 and 4 seconds, is withdrawn when these looks fail too, and comes back by itself once the settings can be read. `verification.failure` then gives the reason `SETTINGS_UNREADABLE`. A real change of what you approved still withdraws the address and asks again.
- **Settings that another process is using for a while no longer end the route's connection to the app.** A read that waited longer than 10 seconds closed that connection, and with it the address, for good.
- **The list of addresses shows the open one.** `listRoutes` could show a closed address instead of an open one with the same name, after a pause and resume or a plain close and reopen.
- **The reason for a failed address check is the clearest one.** When two name lookups failed in different ways, the reason shown depended on which failed first. A damaged answer of the name server is now called that, and a check that you stopped is shown as stopped.
- **A new name from tunnl.gg is noticed.** A relay can give an open connection a new address. Gozar then ends the route, because the approval was for the old one. With tunnl.gg it missed the announcement, which comes as JSON, and kept the old address until its next check failed. localhost.run was not affected.
- **An address that nothing happens to no longer keeps the disk busy.** Each look at a route's configuration saved the whole state file again and waited for the disk twice, also when nothing had changed. It is now saved when it changes, and once by each process that uses it, so that what a process relies on survives a power cut.

### Corrected notes for 0.7.4

- An address where something other than the app answers is not in every case withdrawn at once. If that other app hangs, or answers 429, 502, 503 or 504, it looks like no answer, and can be reached until the fourth failed look or about 22 seconds after the first.
- `cloudflare-named` does not follow the rule of four looks. Its own check repeats for up to 120 seconds before it counts as failed.
- The 5 seconds of a check do not include the time to read the settings and the provider's facts before it.

## 0.7.4

### Fixed

- **One failed check no longer takes away a working address.** Gozar checks a public address again and again while it is in use. Until now a single check that got no answer, for example because of one lost connection, withdrew the address of a session or attached route, and the next look came up to a minute later. Gozar now looks again after 1, 2 and 4 seconds and withdraws the address only when all of these fail, about 22 seconds after the first failure at the latest. While it looks again, the view keeps `published`, and `verification.failure` says why the last check failed. An address where something other than the app answers is still withdrawn at once. That includes an error 500, which can come from someone else's app; only a relay's own 429, 502, 503 or 504 counts as no answer.
- **A withdrawn address comes back sooner.** `watchRoutes` without `intervalMs` waited the provider's full interval, a minute on some, also while a route was not verified. It now looks after 1, 2, 4 and more seconds, up to that interval. Healthy routes are looked at as rarely as before.
- **Nothing stays behind when a session ends while the computer sleeps.** When a session's time ran out during a sleep, its address was removed after waking, but its background process could go on running. It now ends as well.

## 0.7.3

### Fixed

- **A visitor gets an answer when the app accepts a WebSocket request.** When the app behind a session or attached route accepted a WebSocket request, which Gozar does not carry, the visitor waited without end. The visitor now gets a 502 at once.
- **A start that fails no longer keeps the app waiting for a minute.** When a route did not pass its first check, the app's request to close it could arrive just as the route's own process was ending. Each then waited for the other, and the app heard the failure only after 60 seconds. It now hears it at once. The route itself was already removed in both cases.

### Documentation

- A session request must say how long the session lives: `usage.lifetimeMs` has no default, and a request without it is refused. The guide said 15 minutes.
- The guide no longer describes command options that were removed in 0.5.2.
- The README installs the current release line, `^0.7.0`.
- The library guide shows `progress` and `cleanup` as they are, objects with words to show, and says that `createTestingGozar` must be awaited.

## 0.7.2

### Added

- **Why a route is not verified.** A session or attached route view has `verification.failure` while its last proof did not pass: `{ step, request, reason, elapsedMs, limit }`. `step` says how far the proof got (name server, connecting, TLS, the request, the answer), and `limit` which time limit ended it. A route refused at its first proof carries it on `error.route`. It holds no messages, only short fixed words, and nothing is decided from it.

### Fixed

- **One stuck name lookup no longer fails the check of a public address.** The check asks a public name server for the address. Sometimes one connection to it never opens, and the check waited for it until its 5 s limit. A question with no answer after 500 ms is now asked again on a second connection, and the first usable answer counts. No limit changed.

## 0.7.1

### Added

- **A public address that needs no account.** The new way `tunnl-gg-temporary` gives a random tunnl.gg address for a test: no key is made, the address is new for each connection, and it lasts 24 hours at most. It needs only `ssh`. The stable `tunnl-gg` way, with its registered key, is unchanged. An app that lists ways through `listProviders` sees the new one with `offered: false`; ask the catalog for it by its id.

## 0.7.0

### Added

- **Four plain sentences for each way.** In `plan()`, a way's `words` are `{ name, address, cost, needs, readers, confirm, support }`. `address` says what you get, `cost` what it costs and whether it needs an account, `needs` what must already be on this computer, and `readers` who can read what passes through. They come from the way's own definition, so every app shows the same words. They are `null` for a way whose definition gives none; `name` is then its label.
- **A plain confirmation the first time a way turns on.** `words.confirm` is `{ title, body }`. The approval step shows the same words: `words.title` and `words.body` are the confirmation, `words.help` is `null`.
- **Details for support.** `words.support` is plain technical text, one fact per line, on each way from `plan()` and on each route approval step. An app can keep it behind a "Copy details for support" button.
- **`appName` on `plan()` and `forward.start()`.** The app's name as a person knows it: 1 to 64 letters, marks, digits, punctuation, symbols, spaces, or zero-width joiners (so a name may hold an emoji), default `'This app'`. It goes where a confirmation says `{app}`. Line breaks, tabs and other control or format characters are refused with `invalid_input`.
- **Provider inventory carries the new words.** `listProviders` gives `person.address`, `person.cost`, `person.needs`, `person.readers` and `person.confirm` for each way, as observations.

### Changed

- **Each way is listed once.** `plan()` lists a provider as one way, its recommended one: a lasting way that is ready comes before a session way, and a way that needs setup comes after a ready one. An address the person runs is no longer listed twice.
- **The words of a way's definition.** `adapter.person` is `{ title, sentenceName, address, cost, needs, readers, confirm: { title, body } }`. `display.person` on a catalog candidate has the same shape. The route snapshot's `way.words` is `{ name }`.
- **The approval step's words.** For a way with its own words, `words.title` and `words.body` are its confirmation. For a way without them, the title, body and help are unchanged. What an approval covers is unchanged, so saved approvals of the built-in ways stay valid. A custom way without `operationalRevision` is bound to the whole set of ways it is loaded with, as before, so new words in that set ask once again.
- **An older custom definition still loads.** A definition with the 0.6 `person` block (`title`, `line`, `sentenceName`, `reader`) is accepted; it gives no person words, so the way shows its technical words. Blank words in the new block are refused.

## 0.6.1

### Added

- **Who can read the traffic, in a person's words.** A way from `plan()` and the route snapshot's `way` carry `words.reader`: who can read the traffic, as the start of a sentence ("The server behind your address"), or null when the way's definition gives no such words. Catalog candidates carry all of a way's person words as `display.person`, or null.

### Changed

- **Ways are named in words a person knows.** In `plan()`, a way's `words.name` is its title for a person ("Temporary address", "Your own address") and `words.description` is one line on what it costs and needs ("Free. No account. For a quick test only: pages load slowly, and the address can change or stop working within minutes."). A way whose definition gives no such words keeps its label as `name`, with `description` null. The route snapshot's `way.words.name` is the same title.

## 0.6.0

### Added

- **A session can end with the app that opened it.** `expose` takes `ownerLease: true` for a session: the app then holds the same lease an attached route has, and the route is removed about 20 s after the app stops beating. Without it, a session runs for its lifetime as before. An address the person runs themselves cannot end with the app, so `expose` refuses `ownerLease: true` for it with `invalid_input` before the approval is used.
- **An app that restarts can keep its route.** When `forward.start` finds a session route the app left on, and the route's controller still holds its lease, the app takes the lease back by itself; there is no separate call. It is not taken back for a route that was released, whose lease expired, whose controller is gone, or that was held on another boot. An app that is released or stopped while it takes the lease back starts no heartbeats, and never ends the lease of the start that came after it.
- **A sleeping computer does not count as an absent app.** The lease counts awake time only: a gap that looks like a sleep or a clock change is never counted as absence. After such a gap, a route reads `unverified` until it passes a new check. A managed route uses the same rule, so a sleep is noticed on macOS, where the monotonic clock keeps counting through it, as well as on Linux.
- **A route ends cleanly with a restart.** After the computer restarts, status for a route that was running reads `released`, or `lost` while its cleanup is still owed, at once. Closing it finishes that cleanup without touching any process that started after the restart. Gozar knows the computer restarted when it can read the boot identity (Linux `boot_id`, macOS `kern.bootsessionuuid`) for both boots; when it cannot, it treats the route as still running.
- **Helper processes end with their route's controller.** Every helper a controller starts exits within 5 s of the controller's exit (measured on Linux), including when the controller is killed. A controller stopped by a signal removes its route first. A route whose start fails while its cleanup is still owed stops serving at once; its controller then exits, and a later close finishes the cleanup from the saved record.
- **An app can start a route and show its state at once.** `forward.start(request)` returns the managed route before anything is published. `route.snapshot()` and `route.on('snapshot')` give one plain-JSON status object: whether the route is on, its address, the step waiting for the person, progress, outage and cleanup state, and the operation id of the current start or rebuild. The route is shown as on only while a check of its address, at the reach the app asked for, is valid; an address that only this computer can open never counts. While the app holds the route, Gozar keeps that proof current by checking through the address; when a provider drops the address while its process keeps running, the route is down from the first failed check (`down.cause: 'provider'` when the first outage observation is an `unverified` route status; `'unknown'` if it lacks a specific cause) and is replaced under the same approval after two failed checks. `await forward(request)` is unchanged.
- **Steps are answered by id and survive a restart.** `route.answer({ stepId, stepRevision, generation, ... })`, or `route.answer(step, answer)` with the step from the snapshot, acts only on the step shown now; an answer to a changed step rejects with the new code `step_changed` and the current step. A step keeps its id across restarts, and a setup step that was approved before the app stopped continues where it was instead of starting over. When Gozar cannot read back whether an approved setup step took effect, it shows a wait step and retries nothing. A locked secret store gives a step that says so; no secret value is saved. A secret step can follow a saved value. An unchanged step stays answerable after an unrelated setting changes, but accepting the answer does not make a stale write valid. When a setup write or secret store is pinned to a configuration revision that has since changed, the run reports `configuration_stale`.
- **Approval asks say why.** An approval step carries `reason` (`first-time`, `changed`, `library-updated`, `approval-ended` or `unknown`). Time alone never ends an approval; a change to the provider, its disclosed facts, the account, the library or the stated `protection` asks again.
- **`owner`, `adopt` and `protection` on the forward request.** `owner` uses the provider settings saved under that owner; `adopt: handle` takes an existing route into the managed record when it still qualifies, and otherwise removes it and asks once; `protection` states what guards the app and is part of the approval.
- **`stop()` and `release()`.** `stop()` turns the route off and confirms removal; `release({ deadlineMs })` lets the app exit while keeping the intent and any waiting step for the next start. After `release()`, a session route through Gozar's gate stays up for a grace period of about 20 s of awake time, then its controller removes it, unless the next `forward.start` takes it back first; a lasting route, and an address the person runs, stay until they are turned off. Until a process manages the app again, `exposure` is `unknown`, and the next `forward.start` or `settle` confirms what happened to the route. When a release reaches its deadline during allocation, a new manager cannot take over until the first manager records the result.
- **`exposure({ app, owner })` and `mayTreatAsLocal({ ingress, exposure })`.** An app can ask, from saved records alone, whether any of its routes may be reachable, and treat a request as local only when it did not come through a route and nothing is exposed.
- **Ways: an app can list how it can be reached and let the person choose.** `plan({ app, port, needs, protection, owner })` lists the ways the app can be reached now, recommended first, with words, facts, the number of steps and what they ask, without changing anything; `plan.diagnostics` says why other ways are not offered. `forward.start({ way })` uses only the chosen way. An address the person runs themselves is offered as a way and used only when chosen; Gozar checks the HTTPS origin the person gives before anything acts.
- **`needs` on `forward.start`.** An app can ask for a tailnet or local network address (`reach`), plain HTTP on a local network (`transport: 'http'`), or an address that does not change (`addressMayChange: false`). The snapshot's address says its reach, how it was checked and, for a session route, when it ends (`address.expiresAt`); the address is not offered past that time, even while its proof is still valid. An approval step's `reach` is one of `internet`, `tailnet`, `lan`, `this-device` or `unknown`.
- **A route the app wants stays up.** A lost route is retried until it is back, keeping when the outage began. After the computer sleeps, or its clock or network changes, the route is proven again at once, and the snapshot's `down.cause` says `sleep`, `network` or `provider`. With no network, the route waits for it instead of being replaced. After the computer restarts, a session route from before is not waited for or taken back: a new one opens as soon as the library confirms the earlier one's removal, and cleanup the library still reports owed stays owed. A route whose removal is not yet confirmed is shown with Gozar's next step, and no second route opens beside it until the removal is confirmed.
- **A stop is final, and `settle({ app, owner })` finishes one that was cut short.** A route request or setup step that reaches the provider after the person stops never turns the route on; a route that lands then is removed. Each provider call is checked against the saved stop and approval just before it is made. If the app exits while stopping, `settle` (or the next `forward.start`) finishes the stop and retries unconfirmed removals, even with the route turned off.
- **`settle({ app, owner, intent: 'off' })` turns off a route the app left on, without starting it.** An app that exited with `release()` can remove its route while it is not running it: Gozar saves the stop, removes the route and confirms the removal. The next `forward.start` begins a new run.
- **`settle` never leaves the app waiting.** It answers within `deadlineMs` (default 60 s) plus at most one second, even when the provider or the saved record on this computer never answers. The deadline covers taking the app's lock, reading the saved record and its owner, and the provider calls. When the stop was saved, the next `settle` or `forward.start` retries unconfirmed cleanup. When the stop could not be saved, the snapshot reports owed cleanup with `exposure: 'unknown'` and asks the app to call `settle` again, not restart. With `intent: 'off'`, failure to read the initial saved record before the deadline still rejects with its own error, saying the stop was not saved. Returning the app lock cannot keep the answer waiting past the margin. `settle` acts for the owner the route was started with: it reads the owner from the saved record, and refuses another owner with `route_conflict`.
- **Route approvals and ways carry typed disclosures.** The approval step and each way from `plan()` have `disclosures`: reach, transport, where TLS ends, who can read the traffic, cost and whether the address can change, read from the same consent data the approval covers.
- **A setup step shows every value it will act on before it is approved.** Its `facts` list, with `source: 'action'`, the command, programs, connection, listener, permissions, requests, the thing it acts on and what it changes: exactly the values its approval covers. An empty list or group shows as one row with the value `none`, each row has its own id, and a command shows each control character in its arguments escaped (as `$'...'`). The instructions of a step that asks the person to run a command quote it the same way.
- **A route left on by an earlier release is removed by a later one in the same boot.** When its approval changed, a route that an earlier release of the same registry lineage left on is removed and the removal confirmed, instead of staying as unconfirmed cleanup. Removal rests on the configuration that release saved for exactly that route in this home; a registry of another lineage, or of none, still cannot remove it.
- **`ingress(req)`** tells whether a request came through one of the app's routes; it answers `unknown` when Gozar cannot tell.
- **`createTestingWorld()` in `@tnunamak/gozar/testing` gives tests a deterministic world.** It has a clock you move by hand (`clock.advance(ms)` moves wall and monotonic time, `await clock.sleep(ms)` moves wall time only), a network whose interface inventory you change, scripted tunnel providers, a pretend process list and an in-memory secret store. Nothing in it waits on a real timer, opens a port or starts a process.
- **`createTestingGozar({ effects, forwardHome })` in `@tnunamak/gozar/testing` runs `forward`, `plan`, `settle` and `exposure` against scripted providers.** Its saved state lives in a temporary home it creates, or in `forwardHome` when given; it never uses the default Gozar home.

### Changed

- The managed forward record is now version 2. This release reads version 1 records; an earlier release refuses a version 2 record instead of misreading it.
- **The Tailscale network way now says Tailscale cannot read the traffic.** Its traffic facts declare that the provider cannot read the payload, citing Tailscale's DERP relay page: "Because Tailscale private keys never leave the local device that generated them, it's impossible for a DERP server to decrypt your traffic." A route approved for that way is asked for approval once, because a disclosed fact changed.

## 0.5.12

### Added

- Apps can show the name, summary and traffic reader for each remote access option with the `person` fields from `listProviders`. Use `offered` to show options available in this release. An adapter can declare `notOfferedReason` to explain why a way is unavailable.
- Setup actions and input requirements can show a title, directions for where to find the value, and a field label through `person`. Built-in adapters declare these strings in `setupCopy`.

### Changed

- People can paste a domain or a full HTTP(S) address into a domain field. Setup keeps the domain name and discards the scheme, path, query and fragment. A bare name with a path, query, fragment or port is refused.
- **A Tailscale Funnel session publishes on 443 when nothing on the node serves it.** Its address then has no port number, which some clients require. When something already serves 443, for the tailnet or the public, the session uses 8443, or 10000 when 8443 is in use too, as before. It never takes 443 from an existing listener. When tailscaled refuses 443 because another listener took it after the check, the session removes its exited watcher, proves it gone and starts once more on the next free port instead of failing. The consent text names both outcomes.
- **Ways and routes say whether their address carries a port number, and whether their account is free.** Each provider row from `listProviders` carries `portInAddress`, `portNote` and `accountFree`; each route view's `properties.address` carries `portInAddress` and `portNote`, and `properties.accountFree`. `portNote` is "Some apps cannot connect to an address with a port number." whenever the address has or may have a port, for an app to show as written.
- An origin on its scheme's default port (`https://host:443`) is written without the port.
- **Every kept route is asked for approval once after this version. Later changes that touch words alone, or built-in packaging alone, do not ask again.** Two things left the approval digest: a fact's `label` (a word for a person) and the registry identity. The digest now covers a fact's `id` and value, and a per-provider operational scope, `operationalScope`, in the route and setup consent scopes. The scope is `operational-v1:` plus a hash of the provider's definition without its words, and of the plan it runs. A definition declares `operationalRevision` (integer); a provider without one falls back to the whole registry identity, so it is never waived. The full registry identity stays the integrity check on the executable files and the storage lineage. `test/node/operational-modules.test.mjs` pins every provider module's hash, so an edit to a module fails until the pin is updated. Raising `operationalRevision` when the edit changes what a route does is a manual rule for the author and reviewer; the test does not check it. Exactly which routes are asked, and why: every route kept from `main` (all ten built-in ways), once, because the digest formula changed (labels out, `operationalScope` in); Tailscale Funnel, in the same single ask, because its approved ports, consent text and disclosure revision (`disc-e81a5b1d3e23`) also changed. After this version, a release that only rewords or reorders definitions keeps every approval, and a release that changes what a provider does (its plan, commands, ports, hosts or actions) asks again for that provider alone. A consent snapshot still carries each label for an app to show.
- **Words are not part of an approval.** From this version on, rewording does not ask anyone to approve again. A route approved on an earlier version is asked once, as the first line above says. Left out of every digest: a fact's `label`, `portInAddress` and `portNote` on an address, and on a setup action `label`, `help`, `instructions`, `valueLabel`, `secretLabel`, `valuePlaceholder`, `obtainUrl`, `person`, a permission's `label`, an option's `label`, and an operation intent's `label`. Covered, and so asked again when changed: an action's `id`, `kind`, `disclosure`, `href` (a page it opens), `command` (the argv to run), `requires` (programs or packages it needs), `connect` (host, port, transport, host-key trust and identity of a connection it allows), `listen` (the protocol, address and TCP port it approves), `uses` (what a secret may do: permissions, actions, requests), `subject` and `record` (the resource it creates, changes or asks the person to remove), `valueRange`, `valueFormat`, `required`, `inputId`, `artifact`, `effects`, the step's `actor`, `purpose`, `verification` and `permission.id`, and the `value` of each option. A command, a program, a connection or a scope that an action used to name only inside a sentence is now a declared field of its own. Every route approved before this release asks for approval again once (see the first line above), Tailscale Funnel among them because its approved ports and consent text also changed with the port rule above. A consent token issued for the old text is refused with `consent_mismatch`: ask the catalog again. The Funnel disclosure revision is now `disc-e81a5b1d3e23`. Every setup action's digest changed, because it is now computed from the approved part alone, so a setup approval still pending across the upgrade is asked for again. In a consent snapshot, `disclosures.action` no longer carries the words, and an approved step has no `label`s: the raw `SetupStep` schema still requires a permission's and an option's `label`, and the consent snapshot uses the new `ApprovedSetupStep` shape (`ApprovedSetupAction` in `route-contract.d.ts`).
- A raw address that keeps port 443 (`tcp://host:443`, `http://host:443`) counts as carrying a port number. Only a scheme's default port is dropped.
- **A Funnel session uses only ports the node's Funnel policy allows.** It reads the ports listed in the node's `funnel-ports` capability, chooses the first free candidate among them, and checks that one chosen port again just before it starts. Before, it required a policy that listed all of 443, 8443 and 10000, so a node allowing only one of them could not start. Plans gain a `capability-ports` capture, an optional `permitted` list on `unused-port`, and a `port-in-set` requirement.
- Funnel cleanup confirms that the session's owned watcher exited and that no foreground session still proxies the port to this route's own target. Another owner's listener on the same port, foreground or persistent, is not this route's cleanup debt and stays untouched. When another app's foreground Funnel takes 443 just before the session starts, the session now moves to 8443 instead of stopping with cleanup pending.
- The Funnel disclosure no longer says a route moves to another port when 443 is taken while it starts; a durable route keeps its approved address.

### Fixed

- **A temporary address that gets a new name is reported lost.** A relay can give a session a new address while its connection stays up. The old address then stops answering, but the route stayed On. The route now ends when the new address appears. The new address is not adopted, because the approval and the check covered the old one.
- A session on 443 narrows its port reservation to 443. The origin names no port there, so the reservation kept all three ports.
- A provider watcher that exits before saying anything is recorded as the owned process it was, so it is removed and proven gone instead of leaving an unresolved create.

## 0.5.4

### Fixed

- A verification failure no longer emits a consent-change event when the consent digest is unchanged. Real consent changes still request review.
- Closing a session after its controller dies now persists confirmed cleanup after resource removal and configuration-reference release, so another session can use the same directory. A refused new start carries its own cleanup view without declaring the retained route removed.
- An exiting controller terminates its directly owned provider children. Controller stderr is retained in a private file for diagnosis.
- Closing a testing harness closes its local resolver brokers even when provider cleanup remains debt. That debt and its recovery handle remain available.

## 0.5.2

### Fixed

- **A failed session start no longer orphans the host's configuration reference.** A start that fails after the host registered the reference, and before the session controller runs, now releases that
  exact reference once, or keeps it as retryable debt a later `closeRoute` settles. Before, the reference stayed registered with no record. A close
  that reports cleanup confirmed now also means the local forwarding (the gate) has stopped accepting, not only that the provider resource is gone.
- **Late consent checks cannot revive a retired route.** A check that finishes after the owner is lost or the route
  is closed can no longer publish the route or overwrite its recovery facts.
- **Saved configuration survives a release upgrade.** Storage scope was a hash that included the content registry id,
  so every release orphaned the saved values and credentials of the one before it (a 0.4.0 `own-address` origin read
  back as unset on 0.5.1). The scope now uses a stable lineage name, one-time carry-forward recomputes the earlier
  scope from the published 0.4.0, 0.5.0 and 0.5.1 registry ids, and `registryLineage` plus `adoptConfiguration`
  give hosts the same path. Consent still binds the content registry id, so changed code is approved again. A saved
  input carries forward only when the provider's current declaration still names it with the same role, the claim is
  written durably before any credential is read, and a route reservation made through the earlier registry blocks the
  move until that route is released (the original service, or `releaseConfigurationUse` with the exact handle).
- **Proof and observation boundaries under a host acknowledgment.** An explicit check rechecks that the route is live
  and runs its challenge (or a due lease renewal) under the reservation lock, so a close, stop or release cannot commit
  between the recheck and the start of the challenge; the host acknowledgment stays outside that lock. A check whose
  acknowledgment is refused or fails ends the earlier remembered proof for that route generation, newest-started attempt
  wins, and ending one home's route no longer forgets another home's proof for the same route ID.

### Changed

- **One session runtime for all five recipe providers; the earlier session controller is removed.** localhost.run,
  tunnl.gg, LAN, Tailscale Funnel and Tailscale Serve now run their sessions on the same generic session controller
  as every other Gozar-allocated session (an owner-kept route such as own-address has no allocation and never needed it), so every provider honours the awaited exact-origin acknowledgment (allocate, announce the exact
  origin, await the exact acknowledgment, verify only the announced name, publish). Session availability under a
  declared handler is the 0.5.1 answer for every provider; nothing is advertised `origin-acknowledgment-unsupported`.
  Their allocation and removal recipes, provider-port reservations, installation-key lease and
  exactly-once owned removal are unchanged. A session is proven by the session controller, through the effect driver's own checks of
  the probe the core asked for (exact origin, vantage, this attempt's nonce, freshness, TLS and stream protocols). The default
  executor is the public relay verifier, a request pinned to a public DNS answer and a public IP for the public vantage only, so a
  device on the tailnet cannot answer a Funnel proof over the tailnet; a tailnet or LAN proof needs a trusted executor on that
  network, which the session runtime accepts but no public option supplies in 0.5.2, so it stays unverified and the route is withdrawn, as in 0.5.1. The allocation never runs the core's proof itself, and
  a stop that arrives while the proof is pending removes the owned resource from the ledger without any proof. A provider readback that exits non-zero is now treated as nothing observed
  (an unreadable provider is cleanup debt, not absence). The detached `daemon` controller, its CLI commands
  (`expose --port`, `detect`, `health`, `update-origin`), the human renderer, the `startSession` seam and the adapters' `sessionExecution: 'recipe'`
  marker are deleted. `gozar status [--port N]` and `gozar stop --port N` remain and read and close sessions through the
  same runtime; the JavaScript `status` and `stop` helpers no longer run a subprocess, and `expose` accepts only the
  route request (`schemaVersion: 1`). Session directories recorded by an earlier version are history: they are listed,
  never executed, and closing one stops only what its journal proves and otherwise reports `cleanup_debt`.
  Route rotation of a session address is dropped: a rotated address is a lost route and fails closed.

### Added

- **Awaited exact-origin host acknowledgment for embedded starts.** A host that
  declares `createGozar({acknowledgeOrigin})` receives one typed, authenticated
  request per route start attempt, naming the exact validated origin, its handle
  and generation, the operation and the proof attempt. Publication verification
  (and therefore the published address) waits for a well-formed acknowledgment
  that echoes the exact origin, handle and attempt. A missing, refused,
  throwing, aborted, timed-out or stale acknowledgment withdraws the route with
  its retained cleanup receipt: nothing publishes, an acknowledgment naming
  another origin never approves a foreign Host, and a late acknowledgment
  cannot revive a lost owner. The request crosses the detached controller over
  the authenticated embedding broker (a new `acknowledgeOrigin` method); generic
  session and attached starts await it in the controller, durable starts await
  the same typed request in-process. A host that declares no handler keeps the
  0.5.1 behavior of verifying immediately after allocation, and a declared
  handler keeps the same session availability for every provider (see Changed).
- **Trusted host declarations of packaged runtime modules.** `createGozar({runtimeModules})`
  names an explicit dependency mode per module: a bundled read-only module
  directory (whose package identity, exact declared version and loadability are
  re-proved both in the host process and in the detached route controller; the
  declared install prerequisite is satisfied with no install, write or restart),
  an explicitly writable runtime-install location, or host-managed dependencies.
  The ngrok HTTPS edge accepts a tested `@ngrok/ngrok` 1.7.0 bundle this way, so
  a packaged read-only host no longer sees an impossible install step: a
  missing, unloadable, wrong-version or wrong-interface bundle leaves the
  provider unavailable with a fixed plain reason and no install action. Without
  a declaration the SDK is still detected by the ordinary installed check, but
  omission never authorizes an install (a missing module is unavailable with no
  install action; declare `runtime-install` for the install step). The ngrok
  CLI is not a substitute for the embedded SDK on this adapter; a CLI
  transport is a pending proposal and is not implemented.
- **Polling reads never probe.** `listProviders`, `beginConfigurationDraft` and
  `readConfigurationDraft` answer from a short-TTL retained projection per scope
  (`detectionTtlMs`, default 15s) keyed by registry, home, owner, provider,
  platform, draft and the configuration revision. No poll runs a live provider
  probe, cold or expired: a cold read answers declared unknown, an expired read
  answers the retained projection with its actual `detection.checkedAt` and
  `fresh: false`. Only `refresh: true` owns and awaits the probes (refreshes that
  overlap, judged at request admission before any configuration read, share one
  probe per provider; a refresh admitted after a probe finished runs a new one). Setup, clear, commit, discard, secret and install
  changes drop the scope. The projection holds no raw probe output and never
  feeds setup consent. A cold poll reports availability and facts as unknown;
  call the read once with `refresh: true` to observe them. The route catalog is not cached, and consent redemption,
  approved effects and route allocation keep revalidating live state.

### Fixed

- Under a declared `acknowledgeOrigin`, `watchRoutes` observes instead of proving: it
  no longer asks the host for acknowledgments outside the host's own calls, no longer
  takes the attempt of an overlapping explicit check, and no longer publishes or
  renews leases. Explicit `routeStatus` checks verify with a watch open.
- Views returned after a confirmed resource removal (the attached
  removal-evidence and reference-cleanup records) reported `routeState:
  'released'`, which the frozen route contract does not define, and dropped the
  cleanup `nextAction` field. They now carry `routeState: 'inactive'` with the
  same closed `cleanup` shape as every other route view.
- The localhost.run provider no longer declares a fifteen-minute address cap
  it cannot enforce; its disclosure separates the relay's uncertainty from the
  local runtime limit (900000), which a prior approval now reflects.

## 0.5.1

- Resolve exact adapter IDs before display names, and reject ambiguous display
  names instead of choosing the first match.
- Normalize frozen or sealed errors without throwing when `nextAction` is absent.
  The normalized error retains the original error as its cause.
- Treat caveat names as own properties so inherited JavaScript names cannot
  appear as disclosure values.
- Add attached and session regression coverage for withdrawing publication when
  runtime cost becomes invalid, and for requiring fresh approval after recovery.

## 0.5.0

- Route consent now shows the whole cost disclosure. Free and unknown costs carry
  a summary. Paid costs also require an amount, currency and billing period.
  Adapter definitions with a partial price must report unknown cost.
- Review and approve routes again after upgrading from 0.4, including free and
  unknown-cost routes. The consent digest changes because it covers the cost
  disclosure shown to the owner. The CLI returns exit 3 when approval is stale.
- Apps that track an existing public address can select an `external-owned`
  candidate with the exact origin and target. Route consent binds ownership.
- The localhost.run trial accepts the `<id>.app.lhr.life` addresses the relay now
  announces, as well as `<id>.lhr.life`. The provider note shown at consent
  changed, so a localhost.run route needs a fresh approval. Other hosts, depths,
  credentials, paths and several distinct addresses are still refused.

## 0.4.0

### Breaking changes

- The historical `storeSecret({home,value})` intake is replaced by
  `storeSecret({home,owner?,providerId,inputId,scopeId,expectedConfigurationRevision,draftId?,bytes})`.
  Keep bytes in the trusted host. Unbound staged handles require explicit
  `discardSecret`; failed setup does not implicitly delete them.
- Unbound legacy Rust recipe and service host-command publication are excluded.
  Stop/reconcile of historical owned resources remains available, without blessing
  old proof or authorizing a replacement route.
- `gozar setup ACTION_ID` now requires `--query-file FILE --provider-id PROVIDER`
  and a private approval file for the current offered setup action. Use
  `gozar configure --query-file FILE --provider-id PROVIDER --json` for descriptor
  prompts. The query selects home and the same optional owner used throughout setup.
- Checked ownerless 0.3 references import only with owner omitted on the default
  backend. Named-owner migration is re-intake into a new private home after exact
  old-runtime cleanup, not an import/adoption command; see docs/migration-0.4.md.

### Added and changed

- Add per-kind availability, explicit detect-only choices, observed prerequisites,
  descriptor-driven configuration and a typed secret intake export.
- Add extensible fact rows, including consent, sources and explicit unknown reasons.
- Add route proof/expiry state, recorded host configuration and cleanup confirmation.
- Return schemaVersion 2 for Catalog and RouteView; setup adds detect-only and
  cleanup replaces debt with unconfirmed/confirmed. See docs/migration-0.4.md.
- Execute named HTTPS connectors and SDK HTTPS listeners through the generic attached lifecycle. Shipped raw TCP/TLS choices remain detect-only so the full HTTP(S) embedding contract can ship together; trusted non-HTTP extensions retain adapter-declared proof.
- Bind setup and route approval to visible canonical consent snapshots and scoped configuration revisions. Add persisted drafts, host secret backends, input clearing and safe same-generation runtime consent review.
- Bind proof to the current host/controller subject. Retain uncertain cleanup receipts and reserve operation IDs before allocation so a host can recover routes after a crash without starting another one.
- Add complete provider inventory, host capability prerequisites, read-only route recovery listing and CLI recovery commands. Add an explicit testing effects factory for real adapters across the detached controller boundary.
- Add trusted extension loading, descriptor CLI prompts and an installed non-HTTP fixture lifecycle command.
- Ship a provider-neutral remote access screen example with --fakes and --detect.
- `@ngrok/ngrok` is now an optional peer dependency. Apps that use the ngrok HTTPS edge must install it; other apps avoid downloading its native binaries (about 10 MB on Linux and 29 MB on macOS).

## 0.3.4

### Fixes

- `expose` now states that sessions run in the background, labels planned addresses as patterns, and separates detected routes from verified connections. The plan names who can reach the service, who can read its traffic and what Gozar owns. It promises reach only after checks pass. An owner-managed HTTPS address keeps proxy, DNS, TLS and cleanup with its owner. Published output starts with the URL and reports only recorded route checks; MCP client setup prints only with a client profile (for example `--install-link-template`) or `--verbose`. Failures state whether cleanup is confirmed and suggest inspection before retrying. `--alternatives` lists usable ways for the requested audience; `--via` picks one by name. `--json` is unchanged.
- Adoption approval and candidate copy now say that Gozar takes over the existing rule and removes it when the route is released or stopped. An adopt approval issued for the earlier wording is refused with `claim_mismatch`, before its token is spent, so the user is asked again.
- An interrupted durable create can now finish or remove its exact intended rule after a crash or readback failure before the receipt is saved. The check for another program's rule reads at the route's pinned machine identity.

- Suspend of a user-stopped durable route now reports `stopped_by_user` where 0.3.3 reported `route_not_found`. Removing a route the user already stopped succeeds without a provider call; an interrupted stop finishes the normal compare-and-set removal.
- An invalid owner-run query origin is named in the unmet setup entry's `actual` value, without throwing or adding error codes.
- Closing a session gate twice returns the first close promise, so both calls finish.
- A durable query with a target other than `127.0.0.1:PORT` fails with `invalid_input` before provider inspection.
- A durable create query for an origin the provider cannot create is ineligible, names the origin in the unmet address entry, and receives no token; adopt queries keep their existing behavior.

## 0.3.3

- Suspend a durable route before closing an app's listener with `suspendRoute({ home, handle })` or `gozar suspend`. Forwarding is removed by exact compare-and-set, while the origin, consent and slot reservation remain. The next `ensureRoute` restores and verifies only that origin without new approval. Interrupted suspension keeps its receipt until a fresh read confirms deletion; user stop still blocks recreation. Adopt-only ports are refused because Gozar cannot restore their rules.

## 0.3.2

0.3.2 was tagged (`v0.3.2`) but never published to npm. Its changes below ship first in 0.3.3.

### Added

- **Adopt an app's rule on a legacy port.** A durable provider can name adopt-only ports. Gozar can adopt an existing exact rule on one of them with no teardown, so an app that upgrades to Gozar keeps that address. Gozar never creates a rule there: a new route skips the port, a route pinned to its origin is refused with `address_changed`, and an adopted route whose rule is gone is not restored there (`address_changed`). Release removes the adopted rule as usual. Tailscale private Serve has one adopt-only port, 9443. Candidate ports and plan digests are unchanged, so existing routes and approvals are unaffected.

## 0.3.1

0.3.1 was never published to npm, and neither was 0.3.0. Their changes below ship first in 0.3.3.

### Fixed

- **A durable candidate shows the ports a durable route uses.** For a durable query, a Tailscale candidate listed the ports a session tries (Funnel 8443 and 10000, private Serve 9444 and 9445), and its `display.needs` named them. A durable route takes the first free port of 443, 8443 and 10000, so an app showed the user the wrong ports, and the wrong port to free. A candidate's `address.ports` and `display.needs` are now those of the usage kind the query asks for, and a durable route's `RouteView` reports the durable ports. A session candidate is unchanged. A provider definition states its per-kind ports and needs in an optional `byUsage` entry; the registry sync takes the durable ports from the durable recipe, so they cannot drift from the ports the engine tries.

## 0.3.0

### Added

- **Choose a provider by id.** `Query.providerId` selects exactly one provider by the `providerId` its candidate shows. The catalog then holds only that candidate, and a request that names an id can spend only a token that approves that provider. A token from a catalog that listed every provider can be spent with the id the user chose. `gozar catalog`, `ensure`, `adopt` and `expose` take `--provider-id <id>`.
- **Read what a route needs and proves.** A candidate shows `display.needs` (what to do before it works), the ports the provider may use, and its proof: from where a check runs and which checks it runs for this request. A plain-HTTP provider lists no `tls` check, and `sse` is listed only when the request asks for SSE. A route's `verification.checks` lists only the checks its last passing check made.
- **`transport: 'any'` for lan and this-device.** An app that accepts plain HTTP on the local network, or on this device, can ask for `transport: 'any'` and no longer needs a TLS-terminating provider.
- **Give an address you run yourself.** A route its owner keeps can be created with a `provide-value` setup action: the app passes the HTTPS address, and Gozar shows it as an owner-run route. Gozar creates and deletes nothing at that address. Its reach follows the address's host. Loopback addresses and `localhost` names are `this-device`. Private, link-local and site-local addresses, single-label names, `home.arpa` and names that end in `.local`, `.lan` or `.internal` are `lan`. 0.0.0.0/8, 224.0.0.0/3 (multicast, reserved and broadcast), `::`, ff00::/8 (multicast), 100.64.0.0/10 (shared carrier-grade NAT space) and the deprecated `::a.b.c.d` form of a non-loopback address are `unknown`. Any other address is `internet`. If the query names an origin that is not a credential-free HTTPS origin without a path, this provider is unsupported for that query and offers no setup action.
- **Historical 0.3 command: `gozar setup ACTION_ID --value VALUE`.** The command line can now answer a `provide-value` setup action. `--value` and `--secret-file` cannot be used together.
- **`@tnunamak/gozar/testing`.** `fakeRegistry` writes a fake provider of kind session or durable; `fakeReadContext` answers the probe and the route check as you tell it; `createRouteApi` runs the route API with no network and no process. A durable fake keeps its rules in a JSON file, so you can check what it holds before and after `closeRoute`.

### Changed

- **Breaking for setup callers: the ngrok reserved domain is a `provide-value` setup action.** It was answered with a stored secret. An app now sends the domain as `value`; a `secretHandle` for this action is refused with `invalid_input`. A domain saved by 0.2.1 is still read. A domain saved by 0.3 is not read by 0.2.1 if you downgrade, so set it again there.
- **Durable routes run through an adapter facet.** The lifecycle of a durable route (observe, choose a slot, write with compare-and-set, renew, remove) now goes through an optional `durable` facet on the provider's adapter. A new durable provider is one directory and one registry entry; it needs no change to Gozar's core. The Tailscale code moved to `adapters/providers/_shared/`, including `check-tailscale-app.mjs`. Behavior for apps is unchanged.
- **A durable consent token issued by 0.2 for a free slot fails once.** The fingerprint of an unoccupied slot (the `observedResource` a token carries) is computed differently, so a token issued by 0.2.x before the upgrade and spent after it is refused with `candidate_stale`. Ask the catalog again for a fresh token. A token for an occupied slot is unaffected.

### Fixed

- **A session that fails to start no longer hangs the process.** Gozar opens a port gate before the session's control socket. When the start failed in between (an external origin that is not HTTPS, another controller already running, or a control socket that could not be opened), the gate stayed open and the calling process never exited. Gozar now closes the gate on every such failure. A control socket path must fit in about 104 bytes; a longer Gozar home failed with a bare `EINVAL` and now fails with `invalid_input`, naming the folder and its length.

## 0.2.1

### Fixed

- **A Tailscale Funnel session can use port 10000 when 8443 is in use.** The session recipe offered only 8443, so a session could not start while a durable route, another session or any other rule held 8443. It now takes 8443 if it is free and port 10000 if not, and never 443, 8444 or 9443. A port that anything already holds is never touched. The Funnel disclosure now names the ports each lifetime may use, including port 443, which a durable route takes first when it is free (the 0.2.0 text named only 8443). Its revision changed (`disc-edcf35ca044b` to `disc-4404745e1ab7`) and a consent token issued for the old text is refused with `consent_mismatch`: ask the catalog again. `gozar expose` reserves both candidate ports for its session and refuses only when a durable route holds all of them.
- **A session that cannot start because every port is taken now says so.** It failed with `provider_unavailable` and no explanation. It now fails with `route_conflict` when another route or session in the same Gozar home holds a port (the `nextAction` names it and gives the stop command), and with `requirements_unsatisfied` when only other listeners hold the ports. In both cases `nextAction` lists the ports, and nothing was changed.
- **A session's stop waits briefly for the provider to drop its entry.** After the Tailscale watcher exits, tailscaled can keep showing its foreground entry for a moment. Stop read the listing once, so it could report that the listener may still be configured when it was about to disappear. Stop now re-reads for up to 3 s, and only while the provider still shows the entry. A failed read, an identity mismatch and an entry that outlasts the 3 s still fail the stop as before.
- **The disclosure no longer ends a sentence with two full stops** (`...bandwidth limits..`) for any provider.

## 0.2.0

### Added

- **Routes by requirement.** An app states what it needs and never names a provider. New root exports: `catalogRoutes` (also `detect`), `inspectLegacyRoute`, `ensureRoute`, `adoptRoute`, `expose` (session or attached), `routeStatus`, `closeRoute`, `watchRoutes`, `getRoutePreferences`, `setRoutePreferences`, `runSetupAction` and `resolveClientAddress`. The types are in `packages/gozar-node/route-contract.d.ts`, exposed through the `types` entry in `package.json`. See the [README](README.md#route-by-requirement).
- **Consent tokens.** The catalog issues a single-use token for each ready candidate. It is bound to the query, the disclosure revision and the provider state Gozar observed. If the provider changed since, the call fails with `candidate_stale` and changes nothing.
- **Closed error codes.** Every public function and CLI command fails with one of a fixed set of codes and an optional `nextAction`; provider diagnostics stay inside Gozar.
- **Provider registry.** A provider is one directory plus one `providers` entry in `adapters/manifest.json`. Ten providers ship; see [docs/providers.md](docs/providers.md). A new provider needs no core edit. The compatibility arrays are generated and checked.
- **Attached routes** (a route that lives while the calling process runs), with the ngrok HTTPS edge as the first provider. The `@ngrok/ngrok` package is an optional dependency. Before an attached route reports an origin, Gozar runs the same timed-SSE check as other routes and withdraws the route if it fails.
- **CLI.** `gozar catalog`, `ensure`, `adopt`, `expose --query-file`, `setup`, `preference show|set` and `watch`. Each reads its request from files, prints one JSON envelope (`watch` prints one event per line) and uses the exit codes 0, 1, 2 and 3 described in the README. There is no `--yes` for these commands.
- **macOS.** Gozar 0.2.0 supports Linux and macOS. On any other platform, such as Windows, every route answers `unsupported`.
- **Durable routes** for Tailscale Funnel and Serve: a Gozar-owned listener that keeps one origin across app restarts and reboots until it is released. Use `ensureRoute` and `adoptRoute` with an approval from the catalog, `routeStatus` to read the route and `closeRoute` to remove it. `releaseRoute` (modes `remove`, `hand-back`, `dismiss`), `confirmHandBack` and `cancelHandBack` stay in `@tnunamak/gozar/service`. See [docs/service-routes.md](docs/service-routes.md#durable-routes-gozar-owned).
- Durable routes change the Tailscale serve config only through the tailscaled LocalAPI with ETag compare-and-set (`If-Match`, re-read on 412). There is no fallback to the `tailscale` CLI.
- **Tailscale on macOS: the App Store app, the standalone app and Homebrew tailscaled.** The two apps expose no unix socket. Gozar now finds their LocalAPI the way Tailscale's own CLI does: the `sameuserproof` file named in the `lsof` output of the app's `IPNExtension` process (App Store), then `/Library/Tailscale/ipnport` and `sameuserproof-<port>` (standalone), and then talks to `127.0.0.1:<port>` with the token as the Basic-auth password. A unix socket still comes first, and `GOZAR_TAILSCALED_SOCKET` overrides everything. The token is used for one request and kept nowhere. With nothing running, the answer is `provider_unavailable` with a next action that says to open the Tailscale app or start tailscaled. **Proven only by fixture tests, not against a live app:** `node packages/gozar-node/check-tailscale-app.mjs` and the catalog check in [docs/service-routes.md](docs/service-routes.md#durable-routes-gozar-owned) settle it on a Mac with an app.
- **The `tailscale` CLI on macOS.** When no `tailscale` is on `PATH`, recipes run the CLI the app bundles, `/Applications/Tailscale.app/Contents/MacOS/Tailscale`, if it exists. The recipes and their consent are unchanged.
- `gozar status --route ID` and `gozar stop --route ID`. A user stop is sticky: the app cannot re-create or adopt the route until the user runs the new `gozar allow --route ID`.
- Status shows each durable route as `owner-run`, with a live check of its local target.
- Adapter definitions gain `addressStability`, `durableLifetime` and `idleTimeoutMs`.
- A session started with `expose` now honours `wait`, like an attached route: `allocated` returns once an origin exists, `verified` only when the route is usable. A session that ends lost, released or uncertain, or times out, fails with `provider_unavailable` or `verification_failed`, and its daemon and provider state are stopped.
- `gozar status` shows a live target check for each session (`listening` or `nothing listening`), as it does for durable routes. A dead target does not change the session state.
- Tailscale sessions work on Tailscale 1.102.5: the node is identified by its node ID and tailnet DNS suffix, and the catalog says `ready` only when the session's own status checks pass. The Funnel disclosure names port 8443.
- A second session that needs the installation key held by another route fails with `route_conflict` and a `nextAction` that carries the stop command, instead of `internal_error`.
- A durable route's `RouteView.origin` is its allocated address from the moment the provider accepts the rule, also while the route is `unverified`, so an app that serves the verification challenge itself can configure that address first. `published` stays `null` until the route is verified.
- **Setup values reach the adapter.** A value the user supplies through a `provide-secret` setup action (for example the ngrok auth token or reserved domain) is recorded for that adapter in the Gozar home, and the adapter reads it in every later call, so the ngrok HTTPS edge can become ready once its setup is complete. Historical 0.2 behavior: a secret stored for an action that did not complete is deleted. In 0.4, unbound staged handles instead require explicit `discardSecret`.

### Breaking

- The durable functions `statusRoutes` and `durableConsentText` are not exported. `ensureRoute` and `adoptRoute` take a route-contract query and an `approval` instead of an `adapterId` and an `approvals` list, and return a `RouteView`.
- The package needs Node.js 22.13 or newer.

### Known limits

- A session route through a provider that has no older recipe record cannot start yet.
- An attached route sits behind Gozar's validation gate, so it reports no client address and lasts at most about 24 days per open.
- The tunnl.gg stability claim has no live check yet.

### Changed

- **Bare `gozar status --json` gains an `inventory` field** that lists sessions, service routes and durable routes in the home. The rest of the reply, and the exit code, are unchanged when `last.json` names a session. Human output adds an inventory section after the session. With no `last.json`, bare `gozar status` now prints the inventory and exits 0 instead of failing.
- `statusServices` also lists Gozar-owned durable routes. `removeService` refuses them with `gozar_owned`; release them with `releaseRoute`.
- Sessions and durable routes share one home-wide reservation, so a session cannot take a listener or provider port that a durable route holds.
