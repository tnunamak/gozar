# Watch an address until it ends

## Sub-features

- `watch-it-end`: `watch` names the open address, hears a stop from another terminal as a
  terminal event with no address, and ends with 0 instead of waiting for ever.

## How to get to it (user POV)

`gozar watch --handle-file FILE`, while the address is stopped with `gozar close` in another
terminal, as in "Route by requirement" in the README.

## Driving it with the harness

```sh
node .agents/skills/verify-gozar/scripts/verify.mjs watch-it-end --evidence-dir artifacts/verify-gozar
```

## Gotchas

- A watch that never ends hangs the journey, so the claim is on the watch command's own exit,
  not only on the terminal event it printed.
