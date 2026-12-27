# A temporary address, and what goes wrong with it

An app asks for a free address at a public relay. The person says yes once. The relay changes the address when it likes, the network goes away, the app dies, the name server has a bad day.

## Sub-features

- `temporary-address`: for each of two relays: the ways are described in plain words, an app name that a person can't read is refused, the question names the app and who can read the traffic, somebody outside opens the address, its end time is shown, nothing is written again and again while nothing happens, an address that the relay changed is closed and withdrawn, a stop closes everything, and the app itself goes on.
- `address-in-trouble`: without a network the app says so and comes back by itself. When the app dies, the address closes, and the next start needs no new yes.
- `says-why-not`: six kinds of trouble with the name server give six reasons. When a slow server answers twice and differently, the more useful reason counts, whichever came first. Nothing stays open.
- `change-of-mind`: a no opens nothing, an old question can't be answered any more, a stop in the middle of a start leaves nothing, and three restarts in a row leave one address and no new question.

## How to get to it (user POV)

`forward.start({ app, port })` in an app, or `gozar expose` with a `session` request.

## Driving it with the harness

```sh
node .agents/skills/verify-gozar/scripts/verify.mjs temporary-address --evidence-dir artifacts/verify-gozar
node .agents/skills/verify-gozar/scripts/verify.mjs address-in-trouble --evidence-dir artifacts/verify-gozar
node .agents/skills/verify-gozar/scripts/verify.mjs says-why-not --evidence-dir artifacts/verify-gozar
node .agents/skills/verify-gozar/scripts/verify.mjs change-of-mind --evidence-dir artifacts/verify-gozar
```

## Gotchas

- A visit from outside goes to the relay's stand-in, never straight to the app. Otherwise a closed address could still seem to work.
- When the network goes, an open connection falls silent, as in real life. A connection that ends at once is another kind of trouble.
- An app gets the same advice for every reason in `says-why-not`. Only the command names the reason, so the claim is about the command.
