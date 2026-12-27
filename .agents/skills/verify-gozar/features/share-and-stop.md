# Share an app and stop it

A person has an app on their computer and wants an address for it. Gozar shows the possible routes, opens one only after the person approved it, and removes it again.

## Sub-features

- `shows-the-choice`: `catalog` lists a possible route with its disclosure and opens nothing.
- `needs-your-approval`: an invented approval opens nothing and exits with 3.
- `keeps-the-approval-private`: an approval file that others can read is refused.
- `gives-an-address`: after the approval there is a checked address, different from the app's own.
- `reaches-the-app`: method, path, query and body arrive at the app, and its own reply comes back.
- `lists-it`: `routes` shows this address and no other.
- `stops`: `close` confirms the cleanup, and the address refuses connections.
- `leaves-the-app-alone`: the app still answers at its own port.
- `stop-twice`: a second `close` gives the same answer.
- `approval-counts-once`: the used approval opens nothing again.

## How to get to it (user POV)

`gozar catalog`, `gozar expose`, `gozar routes` and `gozar close`, as in "Route by requirement" in the README.

## Driving it with the harness

```sh
node .agents/skills/verify-gozar/scripts/verify.mjs share-and-stop --evidence-dir artifacts/verify-gozar
```

The route comes from an added provider (`--registry-file`), which the package's own testing export writes. It opens a real address on this computer. The choice, the approval, the check of the address, the forwarding and the stop are Gozar's own.

## Gotchas

- `expose` holds an attached route while it runs. Its answer is the first line of its output; don't wait for its end.
- "Opens nothing" is read from the provider's own notes, so an address that was opened and closed again is noticed too.
- After a stop, look at the address itself. The answer of `close` alone doesn't prove that the address is gone.
- After a `close` from another command, `expose` itself doesn't end yet. The script stops its own one, and no claim covers this.
