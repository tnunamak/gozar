# Gozar feature map

| Feature | What a person gets | Journeys |
| --- | --- | --- |
| [Share an app and stop it](share-and-stop.md) | An address for a local app, only after a yes, and gone after a stop | `share-and-stop` |
| [The owner is gone](owner-gone.md) | An address that closes by itself when the program that opened it dies | `owner-gone` |
| [A temporary address](temporary-address.md) | A free address at a relay, and a clear word when something goes wrong | `temporary-address`, `address-in-trouble`, `says-why-not`, `change-of-mind` |
| [An address that lasts](lasting-address.md) | The same address every day, for everybody or for the person's own devices | `lasting-address`, `tailscale-not-ready`, `your-devices-only` |
| [Your own address](own-address.md) | A check that your own HTTPS address still leads to your service | `own-address`, `address-of-your-own` |
| [From the terminal, and several at once](several-and-terminal.md) | The command, the demo page, the example, and several apps side by side | `from-the-terminal`, `example-in-a-terminal`, `several-at-once` |
| [Watch an address until it ends](watch-an-address.md) | A watch that hears a stop from another terminal and ends by itself | `watch-it-end` |

Run all of them with `node .agents/skills/verify-gozar/scripts/verify.mjs all`.

## Not covered

| Way in | Why not |
| --- | --- |
| Gozar on a Mac or on Windows | The closed space needs Linux. A wrong path or program name for the Mac isn't found here |
| ngrok, a Cloudflare tunnel, a tunnl.gg address with a key | Each needs a real account and its own program |
| An address on the local network | The closed space has no network, and only a second device can prove it |
| Signing in to Tailscale from Gozar | It needs Tailscale's own sign-in page |
| Sleep and restart of the computer | The closed space can't do either |
| `gozar adopt`, `configure`, `setup`, `setup-operation`, `suspend`, `review-consent` and `approve-consent` | No journey yet. Only their tests cover them. The stand-in for a lasting or a session address (`fakeRegistry`) only opens inside a test program, not through the command |
| Programs that wait for the same file for a long time | Several at once is covered, a wait to the last moment isn't |
| What the real services do today | The stand-ins repeat what was seen before. [The live harness](../../../../harness/README.md) asks the real ones |
