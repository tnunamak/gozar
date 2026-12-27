# A model of "who closed this address"

`AddressWho.tla` is the section "Ended outside" of [durable-routes.md](../durable-routes.md) as a TLA+ model. Every write of
Gozar and every look at Tailscale is a step of its own. Between any two steps somebody can close, change or replace the
rule at the port, the computer can get another name or its old one back, somebody can switch Tailscale to another account
and back, and the program can be killed. Tailscale can
refuse any write. Between two calls somebody can type `gozar allow`.

It checks that
- `NotUndone`: an address that somebody closed is not opened again without a new approval;
- `HandsOff`: a rule that Gozar can't prove to be its own is not removed;
- `Listed`: while a rule that Gozar wrote may stand, in whichever account, the route is still listed;
- `TrueWord`: Gozar says "closed" only when nothing that it wrote still stands;
- `PressOpens`: a new approval for exactly this address opens it;
- `NoNeedless`: when nobody touched the port and nothing was killed, nobody is asked.

Each `.cfg` is one run, and its first line says what to expect. `AddressWho.cfg` and `AddressWho_forward.cfg` have all
rules. An `AddressWho_no_….cfg` leaves out one rule and shows what goes wrong without it. The two `_reaches` runs show that
the model gets to an open address at all.

```
java -jar tla2tools.jar -config AddressWho.cfg AddressWho.tla
```

## Which code is which step

All in `packages/gozar-node/durable-route.mjs`, unless another file is named.

| Step | Code |
|---|---|
| `Look` | `ensureRoute`: the stop note, then the first `observe`; `suspendRoute`: its `observe` |
| `Half` | `ensureRoute`: `removeListener` for a record that says `suspending` |
| `Look2`, `Gate` | `ensureRoute`: the second `observe`, and the check in front of the restore |
| `Close`, `Closing`, `ClosedNow` | `endRoute` |
| `PauseDelete`, `Paused` | `removeListener` with `suspend` |
| `Intent`, `Put`, `Receipt` | `createListener` |
| `Refused` | `createListener`: the look after an error answer (`applied: false` in the Tailscale adapter) |
| `Clear` | `finish` in `ensureRoute` |
| `Fresh` | `ensureRoute` for a route without a record: it is written under today's name |
| `SayAway` | `elsewhere` in every look: another account is signed in, so nothing is written and nothing is called closed |
| `Switch` | somebody runs `tailscale switch` |
| `Status` | `noteAccount` in `statusRoutes`: a good look notes the account of a record from an earlier version |
| `Guess` | `hasOtherAccount` of the adapter: for a record that names no account, does Tailscale have another account that may have the rule? |
| `Allow` | `gozar allow`: `allowRoute` |
| `Remove`, `Removing`, `Removed` | `removeListener` for a stop or a release |
| `Drop`, `KeepDelete`, `EndYes`, `Dropped` | `removeRoute` in `forward.mjs`, `releaseRoute` with `keepIfEnded` |
| `Dismiss`, `DismissAsk`, `DismissYes`, `Dismissed` | `releaseRoute` with `mode: 'dismiss'`; `DismissYes` is the app that ends its saved approval |

`Old` says whether an earlier version made the route, so that its record names no account. `AddressWho_old.cfg` and
`AddressWho_old_seen.cfg` pass; `AddressWho_no_guess.cfg` and `AddressWho_no_status_note.cfg` show the route forgotten.
In the model `Guess` is asked only while another account is signed in. In the code a renamed computer with a second account gets the
same answer: its route stays listed until that account is removed.

Not in the model: Tailscale away (nothing is written then), hand-back, adoption, private addresses, a write whose answer is
lost, and two routes. The tests in `test/node/durable-routes.test.mjs` cover the first five.

The model is not the code. The test "a walk through starts, closings, kills and renames" in the same file holds the code
to the first and the last promise: it calls the real functions in a random order from a fixed seed.
`GOZAR_WALK_SEED` and `GOZAR_WALK_WORLDS` walk elsewhere and longer.
