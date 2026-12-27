# An address that lasts

The person wants the same address every day, or one that only their own devices open. Tailscale does it. Gozar may only touch its own rule there.

## Sub-features

- `lasting-address`: without Tailscale the app says what to install and goes on by itself afterwards. The address is the same after a restart, without a question. The command that `gozar status` prints stops it, the app learns of that and stays stopped, and the command that allows it again works as printed. The person's other rules stay.
- `tailscale-not-ready`: the person confirms the account, sees what to allow at Tailscale and where, and the next step comes by itself. When the usual port is taken, the next free one is used, and the page on the usual port stays private.
- `your-devices-only`: only private ways are offered, the question says who can open the address, a device opens it and the internet doesn't. A stop while Tailscale is not running says that it did not work. It works when Tailscale is back.

## How to get to it (user POV)

`forward.start({ app, port, needs: { addressMayChange: false } })` or `needs: { reach: 'tailnet' }`, then `gozar status`, `gozar stop --route ID` and `gozar allow --route ID`.

## Driving it with the harness

```sh
node .agents/skills/verify-gozar/scripts/verify.mjs lasting-address --evidence-dir artifacts/verify-gozar
node .agents/skills/verify-gozar/scripts/verify.mjs tailscale-not-ready --evidence-dir artifacts/verify-gozar
node .agents/skills/verify-gozar/scripts/verify.mjs your-devices-only --evidence-dir artifacts/verify-gozar
```

## Gotchas

- The stand-in keeps the rules as Tailscale does, with an `etag`. A change with an old one is refused.
- Look at the rules, not only at Gozar's answer. A rule of somebody else that disappears is the worst fault here.
- The journey answers the question for an address of the stand-in. Never let it do that with a real account.
