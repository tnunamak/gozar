# Keep your own address

A person already has an HTTPS address with their own proxy. Gozar saves it and checks, each time it is asked, that the address still leads to their service. It changes neither.

## Sub-features

- `checks-your-address`: `service add` and `service status` report a verified address.
- `notices-another-service`: when the proxy leads to another service, the next `status` fails, although that service answers too.
- `notices-it-is-back`: the next `status` is verified again after the proxy is put back.
- `forgets-it`: after `service remove`, `status` no longer lists the address. A second saved address stays.
- `leaves-your-service-alone`: the page is still served.

The same from an app (`address-of-your-own`): an address that only this computer or its network can open is refused, in each of the 13 spellings that the journey tries, also after a yes and although the app does answer there. An address without HTTPS is refused too. The app asks once, turns on, notices that the address leads to another app, comes back without a question, and a stop leaves the person's server alone.

## How to get to it (user POV)

`gozar service add`, `gozar service status` and `gozar service remove`, as in "Keep an existing service address" in the README. The app uses `createServiceVerifier()`. In an app: `forward.start({ app, port, way: 'own-address:durable' })`.

## Driving it with the harness

```sh
node .agents/skills/verify-gozar/scripts/verify.mjs own-address --evidence-dir artifacts/verify-gozar
node .agents/skills/verify-gozar/scripts/verify.mjs address-of-your-own --evidence-dir artifacts/verify-gozar
```

The harness is the HTTPS proxy, with a certificate for `localhost` that only this run trusts (`NODE_EXTRA_CA_CERTS`).

## Gotchas

- The other service has the same check built in. A status that accepted any valid answer would pass here and mislead the person.
- `service status` exits with 1 when an address isn't verified. That is the expected answer in `notices-another-service`.
