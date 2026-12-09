# ForwardLifecycle: the managed route lifecycle, model-checked

`ForwardLifecycle.tla` models `forward`, the managed route API (packages/gozar-node/forward.mjs), as the code
does it. It covers start, setup answers, proof, on, settle and stop with a deadline, release, lease take-back,
heartbeats, route expiry, restart after a reboot, and two managers that share one home. Each model step is one
`await` boundary in the code.

Last checked against `fix/next-review3` at `5d99f34` (and the earlier head `c2c6f07`, via the head constants).

## Run it

```sh
test/model/forward-lifecycle-check.sh            # every config, compared with forward-lifecycle-expected.txt
test/model/forward-lifecycle-check.sh Handover-OneLive
python3 test/model/forward-lifecycle-configs.py  # rewrite the .cfg files after changing the table in it
npx -y everystate@0.4.2 -config test/model/ForwardLifecycle-Handover-OneLive.cfg test/model/ForwardLifecycle.tla
```

`forward-lifecycle-check.sh` exits non-zero when a config does not give its expected result. Each config checks
one invariant in one flow. Every config needs less than a second.

## Constants

- `LockInDeadline`, `ExpireMargin`, `LeaseCurrent`, `LeaseTicket`, `FixExpiry`, `FixSecretRev` say what the code
  does: all TRUE at `5d99f34`, all FALSE at `c2c6f07`.
- `FixReleaseBounded`, `FixOffHonest`, `FixHandover`, `FixLockResolves` are fixes that the code does not have yet.
  The `-Fixed` configs show that each fix makes its invariant hold.
- The `Mut*` constants break the code on purpose. The `-Unsafe` configs show that each invariant that passes at
  the head can fail, so a pass means something.
- Bounds: deadline 2 ticks, margin 1, clock to 4, one storage fault, lease expiry after 1 tick without a beat.

## Results at 5d99f34

| Invariant (the code's words) | Config | Result |
|---|---|---|
| `OnMeansProvedNotExpired`: 'on' only inside validUntil and before the route's own end | Expiry-On | pass (fails at c2c6f07; Unsafe fails) |
| `OneLiveAddress`: at most one live address per app | Reboot-OneLive | pass (Unsafe = the 0.6.0-next.2 boot rule, fails) |
| `OneLiveAddress` | Handover-OneLive | **fail**: see finding 1 |
| `EveryLiveRecorded`: every live address is the record's handle, or still with the call that created it | Handover-Recorded | **fail**: finding 1 |
| `StopNeverLost`: after settle off answers, the stop is saved or the answer carries an error | Settle-StopNeverLost | pass (Unsafe = pre-d8d4b9e expireSettle, fails) |
| `StopNeverLostHonest`: settle answers 'off' only when the stop is saved | Settle-Honest | **fail**: finding 2 |
| `OffStaysOff`: a settle that answered 'off' is not followed by a start that turns the route on | Settle-OffStaysOff | **fail**: finding 2 |
| `StopIsFinal`: once stopping or stopped, never starting or active in the same run | Stop-Final | pass (Unsafe fails) |
| `NoLiveAfterSettledStop`: a stop saved as settled leaves nothing live | Stop-NoLive, Settle-NoLive | pass (Unsafe fails) |
| `SuccessorBeatKept`, `SuccessorRouteKept`: an older manager never ends a successor's heartbeats | Lease-* | pass; each of the ticket and `current()` is enough by itself; both fail at c2c6f07 in one process |
| `SettleInTime`: settle answers within deadline + margin | Settle-InTime | **fail**: finding 3 |
| `BusyOnlyWhileGivingBack`: after settle answers, a start is refused busy only while settle gives its lock back | Settle-Busy | **fail**: finding 4 |
| `AnswerRefusedOnlyIfChanged`: a secret or value answer is refused only when the configuration changed | Secret-Refused | pass (fails at c2c6f07) |

### Findings

1. **release() with an allocation in flight opens a second address.** Manager A writes operation 1 ahead
   (`allocate` 1733), passes `guardSend` and calls `expose` (1764). The app calls `release()`. The 5 s wait
   (2042-2043) ends before `expose` answers, and the lock is freed (2047). Manager B starts. `reconcile` finds
   the operation without a handle. The journal has no row with a handle yet, so B clears the operation
   (1367-1371). B keeps A's run id and generation (1283, 1303). A's route lands, and `recordHandle` (1791, 752)
   passes `owns`, so A writes handle 1 into B's record. B's `allocate` then saves `handle: null` (1733) and B
   opens route 2. Route 1 is live and nothing refers to it any more. After B's `stop()`, the record says
   stopped/settled while route 1 is still live.
   Smallest fix: `release()` keeps the manager lock until an allocation in flight has recorded its handle (or
   failed), even after its deadline (`FixHandover`). As a second line, `allocate` should refuse to overwrite a
   recorded handle. Reproduced against the real code with the scripted fixture: two routes are left, and one is
   live after the successor's stop.
2. **settle off can answer 'off' without saving the stop.** If settle's read of the record inside `settleOwned`
   (986), or its tombstone read or write (805, 807), fails, the catch at 828 turns the failure into `failure`, and the work
   resolves. The answer is `status: 'off'`, `intent: 'off'`, `cleanup: 'none'` and `error: internal_error`,
   while the record is still `active`. The next start reattaches the route and it is 'on' again. The 5d99f34
   change (833-838) covers only failures that reject the work. Fix (`FixOffHonest`): in that catch, when
   `offIntent` is set and the stop was not saved, call `owedUnsaved()`. Reproduced against the real code.
3. **settle's in-time answer can hang on giving its lock back.** When the work ends before the deadline,
   `await this.releaseLease()` (834, 840) runs outside any timer. Fix (`FixReleaseBounded`): do not await it, as
   849 already does, or bound it with the margin.
4. **Busy can last past "briefly".** `acquireProcessLock` holds the lock at `link`
   (process-lock.mjs:101). It resolves only after `removeQuietly` and `sweep` (85) also answer. If one of those
   hangs after the link, settle answers at the margin. But its `lease` promise never resolves, so 849 never
   gives the lock back, and every start is refused `busy` until the process exits. Fix (`FixLockResolves`):
   resolve once the link succeeds, and do the candidate removal and the sweep without awaiting them (or bound
   them).

## Code-step mapping (5d99f34)

| Model action | Code (forward.mjs unless named) | The await it stands for |
|---|---|---|
| SLease / SLeaseResolve | takeSettleLease 857-864; process-lock.mjs:79-101, 85 | forwardManagerLock, acquireProcessLock (lock held at `link`, resolved after sweep) |
| SOwnerRead, SArm | c2c6f07 535, 810-821 | owner read before the deadline; timer set after the work starts |
| SFinish, SExpire | 830 `within(work, deadlineMs)` | the race between the work and the deadline |
| SRelease / SReleaseBounded | 834, 840 | `await this.releaseLease()` |
| SXLease, SXRead, SXCommit, SXRel | 844, 894, 903 (persistDebt late, 725-739), 844 finally | `await lease`, readRecord, save, releaseLease |
| SMargin, SExpDone, SLateRelease | 845-852, 849 | the margin race; release once the lease comes |
| SWLease, SWRead | 819, 820-821 | `await lease`, readRecord (outside the try) |
| SWSoRead, SWTombRead, SWTombCommit | 986, 990 -> 805, 807 | settleOwned readRecord, writeTombstone read and save |
| SWRemove, SWRemoved | 1006-1007, 929-942 | checkAbandoned, closeRoute issued, answered |
| SWFinal, SWDebt | 1011-1012, 1010 | save stopped/settled, persistDebt |
| SSuccTry | 470-477, 1263 | the next forward.start: lock, then the record |
| LAAdopted, LBAdopted | 1829; attached-route.mjs:559, 574-578, 206-216 | adoptRouteLease: controlAttached 'adopt-lease', then current() and holdLease with no await between |
| LAFence | 1833, attached-route.mjs:580 | endRouteLease when closing; stop() drops only its own entry |
| LARelease, LARelEnd | 2036-2038, 2046-2047 | release(): fence, endRouteLease, releaseLease |
| LBeat, LExpire | attached-route.mjs:210, 1387-1389, 1560 | heartbeat interval; the controller's owner-absent tick |
| EVerify, EEnd, EObserve | 1838/2200 setProof, attached-route.mjs:1140, 1548, refreshLoop 2132-2181 | a proof (validUntil = observed + 15 s); session end; the next check sees it gone |
| On | currentAddress 301-308, offeredUntil 273-276 | evaluated by snapshot() 1968 at `now` |
| HLandA, HRecordA | 1764, 1791 -> recordHandle 749-761 | expose answers; save under `owns` only |
| HRelease, HReleaseLock | 2036-2047 | fence, bounded wait for inflight, lock freed |
| HBAcquire, HBJournal, HBSeed | 470-477, 1263, 1367-1371 (journaledRoute 949-962), 1282-1306 | lock; reconcile through listRoutes; seed keeps the run |
| HBAlloc, HBGuard, HLandB, HRecordB | 1733, 1755 (sendRefusal 333-341), 1764, 1791 | allocate save, guardSend, expose, recordHandle |
| TMAlloc, TMEffect, TMGuard, TLand, TMRecord | 1733-1738, 716-719, 767-773, 1764, 1791 | allocate save, effect fence, guardSend, expose, recordHandle (keepStop 756) |
| TCFence, TCTomb, TCWait | 2381, 2389 (804-808), 2391 | close fence, tombstone, wait out inflight |
| TCJournal, TCRemove, TCCommit | 998-1004, 1006-1008, 1010-1012 | settleOwned: journal, removeRoute, persist |
| RStart, RFresh | 1263-1293, fromOtherBoot 785-790, removalOwed 798-801 | restart: remove the other boot's route, then a fresh run |
| CStore, CRun | 1504/1568 -> storeSecret 1668-1682; embedding-services.mjs:381; setup-operations.mjs:261 | storeSecret with the offered revision; runSetupAction |
| Allowed | forward-state.mjs:321-347 | the store's transition rule, under its lock |

## What the model leaves out

- More than two managers, more than two routes, and CAS retries running out (`CAS_ATTEMPTS`).
- A clock set backwards. A sleep is a forward tick, and `monitorLoop`'s re-proof after a sleep is not modelled.
- A crash in the middle of an allocation: a detached controller can still publish route 1 for up to its lease
  expiry while the next manager opens route 2. That is bounded by the controller's expiry, not by forward.
- Setup operations (stepped walk, resume and journal) beyond the secret revision check. The earlier design model
  (~/.tmp/gozar-1209/model) covers late setup results against the tombstone.
- The library's own correctness: `closeRoute` answers, the journal (`listRoutes` rows appear once a handle
  exists), and `route_not_found` meaning "no record". These are assumptions, not checked.
- Liveness. One liveness risk seen in the code but not modelled: a removal that the abandoned settle confirms
  after settle saved the debt is retried by the next settle. If the library then answers `route_not_found` in
  the same boot, `removalOwed` (798-801) keeps the debt owed.
