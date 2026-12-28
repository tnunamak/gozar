# Design: keeping a session route when its program restarts

Status: proposal, not built. Today a program that restarts gets a new session route, and the address may change with it.

## What happens today

A session route is held by a detached controller. The controller reads the saved provider settings, has the host acknowledge
addresses and frees the settings at the end through a broker that lives in the program that opened the route. The broker
admits one host identity: the instance and the boot ID that this program run made for itself.

When the program ends, the broker ends too. The controller then withdraws the address and makes no further proof
([proof and cleanup](../proof-and-cleanup-0.4.md)). A restarted program can still take the lease back within 20 seconds of
awake time (`adoptRouteLease`), and the beats go on, but the route stays `unverified`. `forward.start` takes back only a route
that is proven now, so it removes this one and opens another.

## Why the lease alone must not bring it back

Taking a lease back shows that the caller can read the controller's private control record on this boot. It does not show that
the caller is the host whose settings and approval the route runs under. The proof subject names the earlier program run, and
the approval was reviewed with it. Admitting any new broker with a lease would let the controller publish on the word of a
host that nobody checked.

## What it would need

1. `adopt-lease` carries the descriptor of a new broker, made by the restarted program for this one route.
2. The controller accepts it only when its own broker is lost, nothing is being removed, the lease has not expired, and the
   computer's boot, the handle, the owner, the registry identity and the host's stable instance ID all equal those in its start
   record. The new boot ID must be one that it has not seen before. A mismatch changes nothing.
3. It connects, reads the settings through the new broker and compares their revision with the approved one. It then computes the
   consent digest again. Any difference leaves the route withdrawn.
4. It takes the new boot ID into its proof subject, drops every earlier proof and approval token, and proves the address afresh.
   Until that passes the route stays `unverified`.
5. `forward.start` does this before it judges whether the saved route qualifies, and falls back to today's removal when any
   step fails or takes longer than its bound. The route's end time does not move.

The start record must be replaced in one step with the new identity, so that a later cleanup finds the right host.

## Tests to write first

- A real program is killed and started again within the lease: same address, proven afresh, no second route.
- Another owner, another registry, another instance ID, a repeated boot ID and changed settings are each refused, and the
  address stays withdrawn.
- The lease expires, or the route's end time passes, during the take-back: the route is removed.
- Two programs take the route back at once: one gets it.
