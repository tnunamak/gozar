# A model of "who closed this address"

`AddressWho.tla` is the section "Ended outside" of [durable-routes.md](../durable-routes.md) as a TLA+ model. Every write of
Gozar and every look at Tailscale is a step of its own. Between any two steps somebody can close, change or replace the
rule at the port, and the program can be killed. Tailscale can refuse any write.

It checks that
- `NotUndone`: an address that somebody closed is not opened again without a new approval;
- `HandsOff`: a rule that Gozar can't prove to be its own is not removed;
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
| `Clear` | `finish` in `ensureRoute` |
| `Remove`, `Removing`, `Removed` | `removeListener` for a stop or a release |
| `Drop`, `KeepDelete`, `EndYes`, `Dropped` | `removeRoute` in `forward.mjs`, `releaseRoute` with `keepIfEnded` |

Not in the model: a renamed computer, Tailscale away (nothing is written then), hand-back, adoption, private addresses, a
write whose outcome is unknown, and two routes. The tests in `test/node/durable-routes.test.mjs` cover the first six.
