# The owner is gone

The program that opened an address crashes or is killed. Nobody is left to stop the route, so Gozar closes the address by itself.

## Sub-features

- `open`: the address answers before the crash.
- `address-closes`: within 40 seconds after the kill it refuses connections.
- `no-longer-offered`: `route-status` publishes no address.
- `cleanup-can-be-finished`: `close` with the saved handle confirms the cleanup.
- `nothing-keeps-running`: no process of this route is left.
- `leaves-the-app-alone`: the app still answers at its own port.

## How to get to it (user POV)

Open a route with `gozar expose`, then end that command without a chance to clean up (`kill -9`, a crash, a closed laptop session).

## Driving it with the harness

```sh
node .agents/skills/verify-gozar/scripts/verify.mjs owner-gone --evidence-dir artifacts/verify-gozar
```

## Gotchas

- Gozar waits 20 seconds after the last sign of life, which comes every 5 seconds. The address is expected to answer during that time.
- The state is `uncertain` until `close` has confirmed the cleanup.
