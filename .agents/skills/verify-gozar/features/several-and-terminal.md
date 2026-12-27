# From the terminal, and several at once

A developer tries Gozar with the demo page or the example. A person starts the same app twice, or several programs use Gozar at the same moment.

## Sub-features

- `from-the-terminal`: the demo page, the order of the ways as the person set it, an address, the list, and the stop. When Tailscale is not running, the stop says that it did not work.
- `example-in-a-terminal`: `examples/forward-start.mjs` in a real terminal: the question, a yes, the address, Ctrl-C, and a no that opens nothing.
- `several-at-once`: two apps have two addresses, a second copy of the same app is told that it is busy and harms nothing, a stop is for one app, and twelve services saved at the same moment are all there.

## How to get to it (user POV)

`gozar demo-server`, `gozar preference`, `gozar catalog`, `gozar expose`, `gozar status`, `gozar stop --port N`, `gozar service add`, and the example in the package's repository.

## Driving it with the harness

```sh
node .agents/skills/verify-gozar/scripts/verify.mjs from-the-terminal --evidence-dir artifacts/verify-gozar
node .agents/skills/verify-gozar/scripts/verify.mjs example-in-a-terminal --evidence-dir artifacts/verify-gozar
node .agents/skills/verify-gozar/scripts/verify.mjs several-at-once --evidence-dir artifacts/verify-gozar
```

## Gotchas

- `gozar expose` doesn't come back to the prompt when the address has a time limit (`usage.kind` is `session`), also not after a stop from another terminal. A stop after that command was killed can't be confirmed. Both are faults of 0.9.0, and no claim covers them. The journey keeps the command open.
- The example gets a terminal from `script`. Without one it refuses to run.
