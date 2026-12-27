# Keep your own address

A person already has an HTTPS address with their own proxy. Gozar saves it and checks, each time it is asked, that the address still leads to their service. It changes neither.

## Sub-features

- `checks-your-address`: `service add` and `service status` report a verified address.
- `notices-another-service`: when the proxy leads to another service, the next `status` fails, although that service answers too.
- `notices-it-is-back`: the next `status` is verified again after the proxy is put back.
- `forgets-it`: after `service remove`, `status` no longer lists the address. A second saved address stays.
- `leaves-your-service-alone`: the page is still served.

## How to get to it (user POV)

`gozar service add`, `gozar service status` and `gozar service remove`, as in "Keep an existing service address" in the README. The app uses `createServiceVerifier()`.

## Driving it with the harness

```sh
node .agents/skills/verify-gozar/scripts/verify.mjs own-address --evidence-dir artifacts/verify-gozar
```

The harness is the HTTPS proxy, with a certificate for `localhost` that only this run trusts (`NODE_EXTRA_CA_CERTS`).

## Gotchas

- The other service has the same check built in. A status that accepted any valid answer would pass here and mislead the person.
- `service status` exits with 1 when an address isn't verified. That is the expected answer in `notices-another-service`.
