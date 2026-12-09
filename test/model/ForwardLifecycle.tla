---------------------------- MODULE ForwardLifecycle ----------------------------
(*
  The managed route API (`forward`) as packages/gozar-node/forward.mjs does it, checked once over the whole
  lifecycle instead of one race per review. Last checked against fix/next-review3 at 5d99f34; line numbers are
  forward.mjs at 5d99f34 unless a file is named. ForwardLifecycle.md next to this file has the action -> await
  mapping, the results and how to run them.

  One step of the model is one await boundary of the code: every `await` is a place where other work (another
  manager, the clock, a provider answer, the person) can run. Code between two awaits runs as one step.
  A `save` (forward.mjs:679) is one step: its read (682), the abandon and answer checks (688-689) and the CAS commit
  (691) are separate awaits, but a lost CAS retries the whole read-mutate-commit, so the visible effect is that of one step
  applied to the current record. Bounded retries (CAS_ATTEMPTS) running out is not modelled.

  The lifecycle is checked as seven flows that share the record, the provider and the clock. `Flow` picks one per
  run, so each run stays small; every flow starts from the record state where its race begins.

    settle    forward.settle({ intent: 'off' }) with a deadline, storage that can stall or fail       (529-547, 815-911)
    lease     a releasing manager's late lease take-back against its successor's heartbeats    (1822-1834, 2031-2050,
              attached-route.mjs:205-216, 553-583)
    expiry    the snapshot's address against the route's own end (session lifetime)       (252-308, 1873-1882, 1968)
    handover  release() with an allocation still on the wire, and the next manager's start  (1262-1311, 1731-1792,
              2031-2050)
    stop      route.stop() while an allocation is in flight; the store's transition rules    (2359-2401, 985-1016,
              1731-1792, forward-state.mjs:321-347)
    reboot    restart after a reboot: removal answers and a new address           (785-801, 1262-1295)
    secret    a secret / value answer of a setup step against configuration changes       (1484-1509, 1552-1589, 1668-1682,
              embedding-services.mjs:380-384, setup-operations.mjs:261)

  Fix* constants are the smallest code changes that make the failing invariants hold (FALSE = the code as it is).
  Mut* constants break the code on purpose, to show that an invariant passing at the checked head can fail.
*)
EXTENDS Integers, FiniteSets

CONSTANTS
  Flow,             \* one of the seven flows above
  Deadline,         \* settle deadlineMs, in ticks
  Margin,           \* the fixed time settle may take after its deadline
  TMax,             \* clock bound
  MaxFaults,        \* storage reads/writes that may fail (each)
  LeaseTicks,       \* controller removes an attached/session route after this many ticks without a heartbeat
  SameProcess,      \* lease flow: both managers run in one Node process (one `leases` map)
  \* What the code does (TRUE at 5d99f34, FALSE at c2c6f07)
  LockInDeadline,   \* settle takes its lock and reads the record inside its deadline (5d99f34 817-830)
  ExpireMargin,     \* expireSettle and its lease release get a fixed margin, then settle answers (845-852)
  LeaseCurrent,     \* adoptRouteLease starts no beats for a manager that closed (deps.current, 1829)
  LeaseTicket,      \* a hold never replaces the beats of a hold that began after it (attached-route.mjs:206-216)
  FixExpiry,        \* the address and its timer end at min(validUntil, expiresAt) (offeredUntil, 273-276)
  FixSecretRev,     \* storeSecret carries expectedConfigurationRevision of the offered step (1504, 1568, 1676)
  \* Fixes the code does not have yet (FALSE at both heads)
  FixReleaseBounded,\* settle's in-time answer does not wait on releaseLease (834/840)
  FixOffHonest,     \* settle's caught settleOwned failure (828) shows the stop as not saved when it was not
  FixHandover,      \* release() keeps the manager lock until an allocation in flight has recorded its handle
  FixLockResolves,  \* acquireProcessLock resolves once the lock is linked (candidate removal and sweep not awaited)
  \* Mutations (FALSE = code at the checked head)
  MutPreFixExpire,  \* expireSettle before d8d4b9e: no `runIdentity ??=`, so an unfinished first read saves nothing
  MutNoKeepStop,    \* recordHandle writes phase 'active' over a stop (no keepStop)
  MutNoStoreCheck,  \* forward-state commit without checkTransition
  MutNoWaitInflight,\* doClose settles without waiting out the allocation in flight
  MutPreFixBoot,    \* removal from another boot counts as done whatever the library answers (pre-d8d4b9e)
  MutConfirmAll,    \* an unconfirmed removal is treated as confirmed
  MutNoValidUntil   \* currentAddress ignores validUntil

STOPPING == {"stopping", "stopped"}
Phases == {"none", "starting", "active", "stopping", "stopped"}
NoRec == [run |-> 0, phase |-> "none", handle |-> 0, op |-> 0, cleanup |-> "settled"]
Rec(run, phase, handle, op) == [run |-> run, phase |-> phase, handle |-> handle, op |-> op, cleanup |-> "settled"]

VARIABLES
  now,     \* wall clock tick (sleep jumps are ticks; a clock set back is not modelled)
  rec,     \* the forward record (forward-state.mjs); run 0 = no record
  live,    \* addresses the provider holds live
  lib,     \* routes the library (route API) holds a record of; closeRoute answers route_not_found outside it
  faults,  \* storage faults used
  S, L, E, H, T, R, C  \* per-flow actor state

vars == << now, rec, live, lib, faults, S, L, E, H, T, R, C >>

SettledStop(r) == r.phase = "stopped" /\ r.cleanup = "settled"

\* ------------------------------------------------------------------------------------------------------------
\* Commit with the store's transition rule (forward-state.mjs:321-347, under its exclusive lock).
Allowed(cur, nxt) ==
  MutNoStoreCheck \/ cur.run # nxt.run \/
  ~((cur.phase = "stopped" /\ nxt.phase # "stopped") \/ (cur.phase = "stopping" /\ nxt.phase \notin STOPPING))

CanFault == faults < MaxFaults
Fault == faults' = faults + 1

\* ============================================================================================================
\* FLOW settle: forward.settle({ app, intent: 'off', deadlineMs }) on a route the app left on (record active,
\* handle 1 live). Line numbers are 5d99f34 (settleNow 815-854, takeSettleLease 857-864, expireSettle 889-911);
\* LockInDeadline = FALSE / ExpireMargin = FALSE give c2c6f07 (lock + owner read before the deadline, 527-540;
\* expireSettle and releaseLease awaited with no bound, 819-825).
\* S.pc  main;  S.w  the work (818-829, settleOwned 985-1016);  S.x  expireSettle after `await lease` (844)
\* S.lock who holds the app's manager lock: "none", "settle", "succ";  S.lease  settle's takeSettleLease promise
\* S.succ a forward.start of the same app after settle answered (the person turning it back on, or the next run)

SInit == [pc |-> IF LockInDeadline THEN "racing" ELSE "lock", lease |-> "pending", lock |-> "none",
          dl |-> IF LockInDeadline THEN Deadline ELSE -1, mg |-> -1, ab |-> FALSE, answered |-> FALSE,
          w |-> IF LockInDeadline THEN "lease" ELSE "idle", x |-> "idle", rid |-> 0, fail |-> "none",
          unsaved |-> FALSE, saw |-> FALSE, owed |-> FALSE, rh |-> 0, result |-> "none", succ |-> "idle", busyBad |-> FALSE]

SettleStatus ==   \* snapshot() status at the answer (1968-1981): settle never shows an address
  IF rec.cleanup = "unconfirmed" \/ S.unsaved THEN "cleanup-unconfirmed" ELSE "off"
Answer(result) == [S EXCEPT !.result = result, !.pc = result, !.answered = ExpireMargin]
SU == UNCHANGED << now, rec, live, lib, faults >>

\* 858-863 (c2c6f07 527-530): forwardManagerLock + acquireProcessLock, file I/O that can hang. Refused busy
\* when another manager holds the lock. Under 5d99f34 the work and the expiry both wait for it (819, 844).
\* process-lock.mjs:79-85: the lock is taken at `link` (101), but the call resolves only after removeQuietly (101) and
\* sweep (85) answer: "linked" = the lock is held and the promise has not resolved. FixLockResolves: it resolves at link.
SLease == S.lease = "pending" /\ SU /\
  IF S.lock = "none" THEN S' = [S EXCEPT !.lease = IF FixLockResolves THEN "held" ELSE "linked", !.lock = "settle",
                                         !.pc = IF S.pc = "lock" /\ FixLockResolves THEN "ownerRead" ELSE S.pc]
  ELSE S' = [S EXCEPT !.lease = "busy", !.pc = IF S.pc = "lock" THEN "threw" ELSE S.pc,
                      !.result = IF S.pc = "lock" THEN "threw" ELSE S.result]
SLeaseResolve == S.lease = "linked" /\ SU /\
  S' = [S EXCEPT !.lease = "held", !.pc = IF S.pc = "lock" THEN "ownerRead" ELSE S.pc]
\* c2c6f07 535 `await state.read()`, before the deadline is set.
SOwnerRead == S.pc = "ownerRead" /\
  \/ S' = [S EXCEPT !.pc = "arm"] /\ SU
  \/ CanFault /\ Fault /\ S' = [S EXCEPT !.pc = "threw", !.result = "threw", !.lease = "free", !.lock = "none"]
     /\ UNCHANGED << now, rec, live, lib >>
\* c2c6f07 810-821: the work starts, then the deadline timer.
SArm == S.pc = "arm" /\ S' = [S EXCEPT !.pc = "racing", !.w = "read", !.dl = now + Deadline] /\ SU

WorkDone == S.w \in {"done", "err", "rejected"}
\* 830 `within(work, deadlineMs, true)` resolves with the work first (a microtask once it settles).
SFinish == S.pc = "racing" /\ WorkDone /\ SU /\
  S' = [S EXCEPT !.pc = IF S.w = "rejected" THEN "relThrow" ELSE "release"]
\* 834/840 `await this.releaseLease()` -- not under any timer; FixReleaseBounded bounds it (or does not await it).
SRelease == S.pc \in {"release", "relThrow"} /\ SU /\
  S' = [S EXCEPT !.result = IF S.pc = "release" THEN "returned" ELSE "threw", !.pc = "done",
                 !.lease = IF S.lease = "held" THEN "free" ELSE S.lease, !.lock = IF S.lock = "settle" THEN "none" ELSE S.lock]
SReleaseBounded == FixReleaseBounded /\ S.pc \in {"release", "relThrow"} /\ SU /\
  S' = [S EXCEPT !.result = IF S.pc = "release" THEN "returned" ELSE "threw", !.pc = "relLate"]
SRelLate == S.pc = "relLate" /\ SU /\ S' = [S EXCEPT !.pc = "done", !.lease = IF S.lease = "held" THEN "free" ELSE S.lease,
                                             !.lock = IF S.lock = "settle" THEN "none" ELSE S.lock]
\* 830/843-844: the deadline passed first. `late` awaits the lease, then expireSettle; the margin timer starts (845).
SExpire == S.pc = "racing" /\ ~WorkDone /\ now >= S.dl /\ SU /\
  S' = [S EXCEPT !.pc = "expiring", !.x = "lease", !.mg = IF ExpireMargin THEN now + Margin ELSE -1,
                 !.ab = IF LockInDeadline THEN S.ab ELSE TRUE]   \* c2c6f07: expireSettle at once (836)
\* 845-852: the margin ends first: answered; with off, owedUnsaved (876-880). The lease is released whenever it comes (849).
SMargin == S.pc = "expiring" /\ ExpireMargin /\ now >= S.mg /\ S.x # "done" /\ SU /\
  S' = [Answer("returned") EXCEPT !.unsaved = TRUE, !.fail = "debt"]
\* 845: the expiry finished first (urgent). 846 answered; 847 a refusal is thrown.
SExpDone == S.pc = "expiring" /\ S.x = "done" /\ SU /\ S' = Answer("returned")

\* --- expireSettle (889-911), after `await lease` (844)
SXLease == S.x = "lease" /\ S.lease \in {"held", "busy"} /\ SU /\
  S' = [S EXCEPT !.x = IF S.lease = "held" THEN "read" ELSE "rel", !.ab = TRUE]
\* 894 `await this.readRecord()`; 895 nothing after the answer; 905-909 a failure with off is owedUnsaved.
SXRead == S.x = "read" /\
  \/ CanFault /\ Fault /\ UNCHANGED << now, rec, live, lib >> /\
     S' = [S EXCEPT !.x = "rel", !.unsaved = S.unsaved \/ ~S.answered, !.fail = IF S.answered THEN S.fail ELSE "debt"]
  \/ LET rid == IF S.rid = 0 /\ ~MutPreFixExpire THEN rec.run ELSE S.rid IN       \* 898 runIdentity ??=
     SU /\
     IF S.answered THEN S' = [S EXCEPT !.x = "rel"]
     ELSE IF rid # rec.run THEN S' = [S EXCEPT !.x = "rel", !.rid = rid]                          \* 899
     ELSE IF SettledStop(rec) THEN S' = [S EXCEPT !.x = "rel", !.rid = rid, !.saw = TRUE]        \* 900
     ELSE S' = [S EXCEPT !.x = "commit", !.rid = rid]                                            \* 901: off
\* 903 persistDebt(late): one save (679-701); 689 refuses a commit once settle answered.
SXCommit == S.x = "commit" /\
  \/ S.answered /\ S' = [S EXCEPT !.x = "rel"] /\ SU
  \/ ~S.answered /\ CanFault /\ Fault /\ UNCHANGED << now, rec, live, lib >> /\
     S' = [S EXCEPT !.x = "rel", !.unsaved = TRUE, !.fail = "debt"]
  \/ ~S.answered /\ UNCHANGED << now, live, lib, faults >> /\
     IF SettledStop(rec) THEN rec' = rec /\ S' = [S EXCEPT !.x = "rel", !.saw = TRUE]
     ELSE rec' = [rec EXCEPT !.phase = "stopped", !.cleanup = "unconfirmed"]
          /\ S' = [S EXCEPT !.x = "rel", !.saw = TRUE, !.fail = "debt"]
\* 844 `finally { await this.releaseLease() }` (c2c6f07 824)
SXRel == S.x = "rel" /\ SU /\
  S' = [S EXCEPT !.x = "done", !.lease = IF S.lease = "held" THEN "free" ELSE S.lease,
                 !.lock = IF S.lock = "settle" THEN "none" ELSE S.lock]
\* 849: after an 'open' answer the lease is released once it is taken.
SLateRelease == S.answered /\ S.lease = "held" /\ S.x # "rel" /\ SU /\
  S' = [S EXCEPT !.lease = "free", !.lock = IF S.lock = "settle" THEN "none" ELSE S.lock]

\* --- the work (818-829) and settleOwned (985-1016)
WErr(why) == S' = [S EXCEPT !.w = "err", !.fail = IF S.ab THEN S.fail ELSE why,            \* 828: not after abandon
                     !.unsaved = S.unsaved \/ (FixOffHonest /\ ~S.ab /\ ~S.saw)]
\* 819 `await lease`: a refused lease rejects the work.
SWLease == S.w = "lease" /\ S.lease \in {"held", "busy"} /\ SU /\
  S' = [S EXCEPT !.w = IF S.lease = "held" THEN "read" ELSE "rejected"]
\* 820 `await this.readRecord()`, outside the try: a failure rejects the work (833-838 throws "The stop was not saved").
\* 821: after the deadline the work returns (the expiry speaks for it).
SWRead == S.w = "read" /\
  \/ CanFault /\ Fault /\ S' = [S EXCEPT !.w = "rejected"] /\ UNCHANGED << now, rec, live, lib >>
  \/ SU /\ IF S.ab /\ LockInDeadline THEN S' = [S EXCEPT !.w = "done"]
          ELSE S' = [S EXCEPT !.w = "soread", !.rid = rec.run]
\* 986 settleOwned's `await this.readRecord()`
SWSoRead == S.w = "soread" /\
  \/ CanFault /\ Fault /\ WErr("storage") /\ UNCHANGED << now, rec, live, lib >>
  \/ SU /\ IF SettledStop(rec) THEN S' = [S EXCEPT !.w = "done", !.saw = TRUE]
          ELSE S' = [S EXCEPT !.w = "tombread"]
\* 990 -> 805 writeTombstone's `await this.readRecord()`
SWTombRead == S.w = "tombread" /\
  \/ CanFault /\ Fault /\ WErr("storage") /\ UNCHANGED << now, rec, live, lib >>
  \/ SU /\ IF rec.phase \in STOPPING THEN S' = [S EXCEPT !.w = "remove", !.saw = TRUE, !.rh = rec.handle]
          ELSE S' = [S EXCEPT !.w = "tombcommit"]
\* 807 save: 688 checkAbandoned, 689 answered, then the commit sets phase 'stopping'
SWTombCommit == S.w = "tombcommit" /\
  \/ (S.ab \/ S.answered) /\ WErr("abandoned") /\ SU
  \/ ~(S.ab \/ S.answered) /\ CanFault /\ Fault /\ WErr("storage") /\ UNCHANGED << now, rec, live, lib >>
  \/ ~(S.ab \/ S.answered) /\ rec' = [rec EXCEPT !.phase = IF rec.phase \in STOPPING THEN rec.phase ELSE "stopping"]
     /\ S' = [S EXCEPT !.w = "remove", !.saw = TRUE, !.rh = rec.handle] /\ UNCHANGED << now, live, lib, faults >>
\* 1006-1007: checkAbandoned, then removeRoute (929-942, closeRoute) is issued ...
SWRemove == S.w = "remove" /\ SU /\
  \/ S.ab /\ WErr("abandoned")
  \/ ~S.ab /\ S' = [S EXCEPT !.w = IF S.rh = 0 THEN "final" ELSE "removing"]
\* ... and answered later: confirmed, or unconfirmed (cleanup_debt / provider_unavailable / busy).
SWRemoved == S.w = "removing" /\ UNCHANGED << now, rec, faults >> /\
  \/ live' = live \ {S.rh} /\ lib' = lib \ {S.rh} /\ S' = [S EXCEPT !.w = "final"]
  \/ S' = [S EXCEPT !.w = IF MutConfirmAll THEN "final" ELSE "debt", !.owed = ~MutConfirmAll] /\ UNCHANGED << live, lib >>
\* 1011 save stopped/settled;  1010 persistDebt (both not late: 681/688 checkAbandoned, 689 answered)
SWFinal == S.w = "final" /\
  \/ (S.ab \/ S.answered) /\ WErr("abandoned") /\ SU
  \/ ~(S.ab \/ S.answered) /\ CanFault /\ Fault /\ WErr("storage") /\ UNCHANGED << now, rec, live, lib >>
  \/ ~(S.ab \/ S.answered) /\ rec' = [rec EXCEPT !.phase = "stopped", !.cleanup = "settled"]
     /\ S' = [S EXCEPT !.w = "done", !.saw = TRUE] /\ UNCHANGED << now, live, lib, faults >>
SWDebt == S.w = "debt" /\
  \/ (S.ab \/ S.answered) /\ WErr("abandoned") /\ SU
  \/ ~(S.ab \/ S.answered) /\ CanFault /\ Fault /\ WErr("storage") /\ UNCHANGED << now, rec, live, lib >>
  \/ ~(S.ab \/ S.answered) /\ rec' = [rec EXCEPT !.phase = "stopped", !.cleanup = "unconfirmed"]
     /\ S' = [S EXCEPT !.w = "done", !.saw = TRUE, !.fail = "debt"] /\ UNCHANGED << now, live, lib, faults >>

\* --- after the answer: forward.start of the same app takes the lock (456-462) and reads the record (1263).
\* Busy while settle still holds the lock (its lease came late); a record not stopping is reattached and stays on.
SSuccTry == S.result # "none" /\ S.succ \in {"idle", "busy"} /\ SU /\
  IF S.lock = "none" THEN S' = [S EXCEPT !.lock = "succ", !.succ = IF rec.phase \in STOPPING THEN "settles" ELSE "on"]
  ELSE S' = [S EXCEPT !.succ = "busy", !.busyBad = S.busyBad \/ S.lease # "held"]

\* A timer, or a race that has settled, runs before time moves on (the event loop is not blocked).
SUrgent == (S.pc = "racing" /\ (WorkDone \/ now >= S.dl))
           \/ (FixReleaseBounded /\ S.pc \in {"release", "relThrow"})
           \/ (S.pc = "expiring" /\ (S.x = "done" \/ (ExpireMargin /\ now >= S.mg)))

SettleNext ==
  \/ SLease \/ SLeaseResolve \/ SOwnerRead \/ SArm \/ SFinish \/ SRelease \/ SReleaseBounded \/ SRelLate \/ SExpire \/ SMargin \/ SExpDone
  \/ SXLease \/ SXRead \/ SXCommit \/ SXRel \/ SLateRelease
  \/ SWLease \/ SWRead \/ SWSoRead \/ SWTombRead \/ SWTombCommit \/ SWRemove \/ SWRemoved \/ SWFinal \/ SWDebt
  \/ SSuccTry
\* Work after the answer keeps running (abandoned work, a late lease): only the answer is final.
SettleStep == SettleNext /\ (S.result # "none" => S'.result = S.result) /\ UNCHANGED << L, E, H, T, R, C >>

\* ============================================================================================================
\* FLOW lease: manager A reattached a session/attached route and is taking its owner lease back
\* (1829 `await adoptRouteLease`, its controlAttached 'adopt-lease' in flight) when the app calls release().
\* Manager B (the successor, same app, same home) then starts and takes the lease back too.
\* L.map[p]: the `leases` entry for this route's key in process p (attached-route.mjs:198): "none", "A" or "B".
ProcA == 1
ProcB == IF SameProcess THEN 1 ELSE 2

LInit == [a |-> "adopting", ar |-> "idle", aClosing |-> FALSE, aRL |-> FALSE, b |-> "waitLock", bRL |-> FALSE,
          lock |-> "A", map |-> [p \in {1, 2} |-> "none"], age |-> 0, alive |-> TRUE]
\* A's take-back began before B's (A holds ticket 1, B ticket 2: attached-route.mjs:559 takes it before any await).
Ticket(who) == IF who = "A" THEN 1 ELSE IF who = "B" THEN 2 ELSE 0

\* attached-route.mjs:574-578 + forward.mjs:1829: the controller accepts 'adopt-lease'; then, with no await between,
\* deps.current() (LeaseCurrent) and holdLease (206-216): the hold drops the key's entry and installs its own,
\* unless that entry's ticket is newer (LeaseTicket). `this.routeLease` is set when it returns.
LAAdopted == L.a = "adopting" /\
  IF ~L.alive THEN L' = [L EXCEPT !.a = "fence"]                                   \* adopt refused: no lease
  ELSE IF (LeaseCurrent /\ L.aClosing) \/ (LeaseTicket /\ Ticket(L.map[ProcA]) > Ticket("A"))
       THEN L' = [L EXCEPT !.a = "fence", !.aRL = TRUE, !.age = 0]                 \* entry null: no beats
  ELSE L' = [L EXCEPT !.a = "fence", !.aRL = TRUE, !.map[ProcA] = "A", !.age = 0]
\* 1833 `if (this.closing) await this.endRouteLease()`: stop() drops the entry only if it is still A's (580).
LAFence == L.a = "fence" /\
  IF L.aClosing /\ L.aRL THEN L' = [L EXCEPT !.a = "done", !.aRL = FALSE,
                                     !.map[ProcA] = IF L.map[ProcA] = "A" THEN "none" ELSE L.map[ProcA]]
  ELSE L' = [L EXCEPT !.a = "done"]
\* 2036-2038 release(): fence. The lease take-back is not an inflight effect, so 2042-2043 does not wait for it.
LARelease == L.ar = "idle" /\ ~L.aClosing /\ L' = [L EXCEPT !.ar = "end", !.aClosing = TRUE]
\* 2046 endRouteLease (only what `this.routeLease` holds now), 2047 releaseLease: the manager lock is free.
LARelEnd == L.ar = "end" /\
  L' = [L EXCEPT !.ar = "done", !.aRL = FALSE, !.lock = "none",
                 !.map[ProcA] = IF L.aRL /\ L.map[ProcA] = "A" THEN "none" ELSE L.map[ProcA]]
\* B: forward.start acquires the manager lock (456-462) ...
LBAcquire == L.b = "waitLock" /\ L.lock = "none" /\ L' = [L EXCEPT !.b = "adopting", !.lock = "B"]
\* ... startup -> qualifiedRecovery -> adoptPublication -> adoptRouteLease (same steps as A's).
LBAdopted == L.b = "adopting" /\
  IF ~L.alive THEN L' = [L EXCEPT !.b = "lost"]
  ELSE IF LeaseTicket /\ Ticket(L.map[ProcB]) > Ticket("B") THEN L' = [L EXCEPT !.b = "running", !.bRL = TRUE, !.age = 0]
  ELSE L' = [L EXCEPT !.b = "running", !.bRL = TRUE, !.map[ProcB] = "B", !.age = 0]
\* B releases or stops later: endRouteLease drops B's own entry only.
LBRelease == L.b = "running" /\ L' = [L EXCEPT !.b = "released", !.bRL = FALSE, !.lock = "none",
                                          !.map[ProcB] = IF L.map[ProcB] = "B" THEN "none" ELSE L.map[ProcB]]
\* holdLease's interval: every installed entry beats (attached-route.mjs:210).
LBeat == \E p \in {1, 2} : L.map[p] # "none" /\ L.alive /\ L.age > 0 /\ L' = [L EXCEPT !.age = 0]
Beating == \E p \in {1, 2} : L.map[p] # "none"
\* The controller's tick: an owner absent past the expiry is final (attached-route.mjs:1387-1389, 1560).
LExpire == L.alive /\ L.age > LeaseTicks /\ L' = [L EXCEPT !.alive = FALSE]

LeaseNext == (LAAdopted \/ LAFence \/ LARelease \/ LARelEnd \/ LBAcquire \/ LBAdopted \/ LBRelease \/ LBeat \/ LExpire)
             /\ UNCHANGED << now, rec, live, lib, faults, S, E, H, T, R, C >>
\* A live beater beats before its lease expires (assumption A2); an absent one lets it expire.
LUrgent == (Beating /\ L.age >= LeaseTicks /\ L.alive) \/ (L.alive /\ L.age > LeaseTicks)

\* ============================================================================================================
\* FLOW expiry: a session route that ends at E.end (its lifetime, view.expiresAt), proved by a check whose
\* validity (verification.validUntil = observed + 15 s, attached-route.mjs:1140) can run past that end.
EInit == [proof |-> -1, end |-> 2, alive |-> TRUE]
\* 1838/2200 setProof(proofOf(view)): any validity the check gives.
EVerify == E.alive /\ now < E.end /\ E.proof < 0 /\ \E v \in (now + 1)..(now + 3) : E' = [E EXCEPT !.proof = v]
\* The controller ends the session at its lifetime (attached-route.mjs:1559): on time.
EEnd == E.alive /\ now >= E.end /\ E' = [E EXCEPT !.alive = FALSE]
\* refreshLoop/watchLoop (2132-2181) see the ended route at their next check: markDown -> setProof(null).
EObserve == ~E.alive /\ E.proof >= 0 /\ E' = [E EXCEPT !.proof = -1]
ExpiryNext == (EVerify \/ EEnd \/ EObserve) /\ UNCHANGED << now, rec, live, lib, faults, S, L, H, T, R, C >>
EUrgent == E.alive /\ now >= E.end

\* currentAddress (301-308, offeredUntil 273-276) as snapshot() evaluates it at `now`.
On == E.proof >= 0 /\ (MutNoValidUntil \/ now < E.proof) /\ (FixExpiry => now < E.end)

\* ============================================================================================================
\* FLOW handover: manager A sent an allocation (performAllocation 1764, operation 1 write-ahead in the record,
\* phase 'starting') and the app calls release(). Manager B starts the same app.
HInit == [a |-> "sent", ar |-> "idle", lock |-> "A", b |-> "waitLock", loops |-> 0]
\* The provider creates A's route (library record first, then live) and expose() returns to A.
HLandA == H.a = "sent" /\ live' = live \cup {1} /\ lib' = lib \cup {1} /\ H' = [H EXCEPT !.a = "landed"]
          /\ UNCHANGED << now, rec, faults >>
\* The allocation fails with nothing created (retainFailedAllocation with an empty journal, 1805-1808).
HFailA == H.a = "sent" /\ H' = [H EXCEPT !.a = "done"] /\ UNCHANGED << now, rec, live, lib, faults >>
\* 1791 recordHandle -> 752 save: only `owns` (run id + generation, 683/710) guards it; no closing fence.
HRecordA == H.a = "landed" /\ UNCHANGED << now, live, lib, faults >> /\
  IF rec.run = 1 /\ Allowed(rec, [rec EXCEPT !.phase = "active"])
  THEN rec' = [rec EXCEPT !.handle = 1, !.phase = IF rec.phase \in STOPPING THEN rec.phase ELSE "active"]
       /\ H' = [H EXCEPT !.a = "done"]
  ELSE rec' = rec /\ H' = [H EXCEPT !.a = "orphan"]
\* 2036-2038 release(): fence; 2042-2043 wait for inflight effects at most deadlineMs; 2047 release the lock.
HRelease == H.ar = "idle" /\ H' = [H EXCEPT !.ar = "wait"] /\ UNCHANGED << now, rec, live, lib, faults >>
HReleaseLock == H.ar = "wait" /\ (FixHandover => H.a \in {"done", "orphan"}) /\
  H' = [H EXCEPT !.ar = "done", !.lock = "none"] /\ UNCHANGED << now, rec, live, lib, faults >>
\* B acquires the lock (470-477), startup reads the record (1263) and reconciles (1361-1382).
HBAcquire == H.b = "waitLock" /\ H.lock = "none" /\ H' = [H EXCEPT !.b = "journal", !.lock = "B"]
             /\ UNCHANGED << now, rec, live, lib, faults >>
\* 1367-1371: an operation without a handle is resolved through listRoutes (949-962) and saved.
HBJournal == H.b = "journal" /\ UNCHANGED << now, live, lib, faults >> /\
  IF rec.op # 0 /\ rec.handle = 0
  THEN IF rec.op \in lib THEN rec' = [rec EXCEPT !.handle = rec.op] /\ H' = [H EXCEPT !.b = "seed"]
       ELSE rec' = [rec EXCEPT !.op = 0] /\ H' = [H EXCEPT !.b = "seed"]
  ELSE rec' = rec /\ H' = [H EXCEPT !.b = "seed"]
\* 1282-1306: a run with a handle is recovered or settled first (not modelled further: safe here); a run without
\* one keeps its id and generation (1283, 1303-1304), so A's `owns` still holds.
HBSeed == H.b = "seed" /\ UNCHANGED << now, live, lib, faults >> /\
  IF rec.handle # 0 THEN rec' = rec /\ H' = [H EXCEPT !.b = "recovered"]
  ELSE rec' = [rec EXCEPT !.phase = "starting"] /\ H' = [H EXCEPT !.b = "alloc"]
\* 1733 allocate: save operationId 2, handle null -- whatever handle the record holds now.
HBAlloc == H.b = "alloc" /\ H.loops < 2 /\
  rec' = [rec EXCEPT !.op = 2, !.handle = 0, !.phase = "starting"] /\ H' = [H EXCEPT !.b = "guard", !.loops = H.loops + 1]
  /\ UNCHANGED << now, live, lib, faults >>
\* 1755 guardSend -> sendRefusal (333-341): refused -> 1759 clear the operation if no handle; observe again.
HBGuard == H.b = "guard" /\ UNCHANGED << now, live, lib, faults >> /\
  IF rec.op = 2 /\ rec.handle = 0 /\ rec.phase \notin STOPPING
  THEN rec' = rec /\ H' = [H EXCEPT !.b = "sent"]
  ELSE rec' = (IF rec.op = 2 /\ rec.handle = 0 THEN [rec EXCEPT !.op = 0] ELSE rec) /\ H' = [H EXCEPT !.b = "alloc"]
HLandB == H.b = "sent" /\ live' = live \cup {2} /\ lib' = lib \cup {2} /\ H' = [H EXCEPT !.b = "landed"]
          /\ UNCHANGED << now, rec, faults >>
HRecordB == H.b = "landed" /\ rec' = [rec EXCEPT !.handle = 2, !.phase = "active"] /\ H' = [H EXCEPT !.b = "running"]
            /\ UNCHANGED << now, live, lib, faults >>
HandoverNext == (HLandA \/ HFailA \/ HRecordA \/ HRelease \/ HReleaseLock \/ HBAcquire \/ HBJournal \/ HBSeed
                 \/ HBAlloc \/ HBGuard \/ HLandB \/ HRecordB) /\ UNCHANGED << S, L, E, T, R, C >>
HCustody(h) == (h = 1 /\ H.a = "landed") \/ (h = 2 /\ H.b = "landed")

\* ============================================================================================================
\* FLOW stop: one manager allocates route 1 while the person calls route.stop() (close).
TInit == [m |-> "alloc", c |-> "idle", closing |-> FALSE, owed |-> FALSE, wasStop |-> FALSE, result |-> "none"]
MarkStop(r) == T.wasStop \/ r.phase \in STOPPING
\* 1733 allocate's save (operationId, phase 'starting'); the store refuses it under a stop.
TMAlloc == T.m = "alloc" /\ UNCHANGED << now, live, lib >> /\
  IF T.closing THEN T' = [T EXCEPT !.m = "done"] /\ UNCHANGED << rec, faults >>        \* 1387 checkFenced
  ELSE \/ CanFault /\ Fault /\ T' = [T EXCEPT !.m = "done"] /\ UNCHANGED rec
       \/ LET n == [rec EXCEPT !.op = 1, !.phase = "starting"] IN
          IF Allowed(rec, n) THEN rec' = n /\ T' = [T EXCEPT !.m = "effect"] /\ UNCHANGED faults
          ELSE T' = [T EXCEPT !.m = "done"] /\ UNCHANGED << rec, faults >>
\* 1735 checkFenced, 1738 effect(): checkFenced, track, then the callback re-checks (716-719).
TMEffect == T.m = "effect" /\ T' = [T EXCEPT !.m = IF T.closing THEN "done" ELSE "guard"] /\ UNCHANGED << now, rec, live, lib, faults >>
\* 1755 guardSend (767-773): `await readRecord()`, sendRefusal, checkFenced. Nothing awaited between it and the call.
TMGuard == T.m = "guard" /\ UNCHANGED << now, rec, live, lib, faults >> /\
  T' = [T EXCEPT !.m = IF T.closing \/ rec.phase \in STOPPING \/ rec.op # 1 \/ rec.handle # 0 THEN "done" ELSE "sent"]
\* The provider creates the route (or fails having created nothing), then expose() returns.
TLand == T.m = "sent" /\ UNCHANGED << now, rec, faults >> /\
  \/ live' = live \cup {1} /\ lib' = lib \cup {1} /\ T' = [T EXCEPT !.m = "landed"]
  \/ T' = [T EXCEPT !.m = "done"] /\ UNCHANGED << live, lib >>
\* 1791 recordHandle: phase keepStop(run.phase, 'active') (756).
TMRecord == T.m = "landed" /\ UNCHANGED << now, live, lib >> /\
  \/ CanFault /\ Fault /\ T' = [T EXCEPT !.m = "done"] /\ UNCHANGED rec
  \/ LET n == [rec EXCEPT !.handle = 1, !.phase = IF ~MutNoKeepStop /\ rec.phase \in STOPPING THEN rec.phase ELSE "active"] IN
     /\ UNCHANGED faults /\ T' = [T EXCEPT !.m = "done", !.wasStop = MarkStop(rec)]
     /\ rec' = IF Allowed(rec, n) THEN n ELSE rec
InFlight == T.m \in {"effect", "guard", "sent", "landed"}
\* close() -> doClose: 2381 fence (sync).
TCFence == T.c = "idle" /\ T' = [T EXCEPT !.c = "tomb", !.closing = TRUE] /\ UNCHANGED << now, rec, live, lib, faults >>
\* 2389 writeTombstone (804-808): read, then save phase 'stopping'.
TCTomb == T.c = "tomb" /\ UNCHANGED << now, live, lib >> /\
  \/ CanFault /\ Fault /\ T' = [T EXCEPT !.c = "threw", !.result = "threw"] /\ UNCHANGED rec
  \/ UNCHANGED faults /\ T' = [T EXCEPT !.c = "wait", !.wasStop = TRUE] /\
     rec' = IF rec.phase \in STOPPING THEN rec ELSE [rec EXCEPT !.phase = "stopping"]
\* 2391 wait out every inflight effect.
TCWait == T.c = "wait" /\ (MutNoWaitInflight \/ ~InFlight) /\ T' = [T EXCEPT !.c = "journal"] /\ UNCHANGED << now, rec, live, lib, faults >>
\* 998-1004: an operation without a handle is resolved through the journal.
TCJournal == T.c = "journal" /\ UNCHANGED << now, live, lib >> /\
  IF rec.op # 0 /\ rec.handle = 0
  THEN \/ CanFault /\ Fault /\ T' = [T EXCEPT !.c = "remove", !.owed = TRUE] /\ UNCHANGED rec
       \/ UNCHANGED faults /\ T' = [T EXCEPT !.c = "remove"] /\
          rec' = IF rec.op \in lib THEN [rec EXCEPT !.handle = rec.op] ELSE [rec EXCEPT !.op = 0]
  ELSE T' = [T EXCEPT !.c = "remove"] /\ UNCHANGED << rec, faults >>
\* 1006-1008 removeRoute: confirmed, or owed.
TCRemove == T.c = "remove" /\ UNCHANGED << now, rec, faults >> /\
  IF rec.handle = 0 THEN T' = [T EXCEPT !.c = "commit"] /\ UNCHANGED << live, lib >>
  ELSE \/ live' = live \ {rec.handle} /\ lib' = lib \ {rec.handle} /\ T' = [T EXCEPT !.c = "commit"]
       \/ T' = [T EXCEPT !.c = "commit", !.owed = ~MutConfirmAll] /\ UNCHANGED << live, lib >>
\* 1010-1012: persistDebt or stopped/settled.
TCCommit == T.c = "commit" /\ UNCHANGED << now, live, lib >> /\
  \/ CanFault /\ Fault /\ T' = [T EXCEPT !.c = "threw", !.result = "threw"] /\ UNCHANGED rec
  \/ UNCHANGED faults /\ T' = [T EXCEPT !.c = "done", !.result = IF T.owed THEN "debt" ELSE "ok"] /\
     rec' = [rec EXCEPT !.phase = "stopped", !.cleanup = IF T.owed THEN "unconfirmed" ELSE "settled"]
StopNext == (TMAlloc \/ TMEffect \/ TMGuard \/ TLand \/ TMRecord \/ TCFence \/ TCTomb \/ TCWait \/ TCJournal \/ TCRemove \/ TCCommit)
            /\ UNCHANGED << S, L, E, H, R, C >>

\* ============================================================================================================
\* FLOW reboot: the record holds session route 1 from boot 1; the computer restarts; the app starts again.
RInit == [pc |-> "down", boot |-> 1, recBoot |-> 1]
RReboot == R.boot = 1 /\ R.pc = "down" /\ R' = [R EXCEPT !.boot = 2] /\ UNCHANGED << now, rec, live, lib, faults >>
\* startup (1263-1289): fromOtherBoot (785-790) -> qualifiedRecovery, or removeRoute(handle).
RStart == R.pc = "down" /\ UNCHANGED << now, rec, faults >> /\
  IF R.boot = R.recBoot THEN R' = [R EXCEPT !.pc = "recovered"] /\ UNCHANGED << live, lib >>
  ELSE \E answer \in (IF 1 \in lib THEN {"confirmed", "unconfirmed", "unavailable"} ELSE {"notfound"}) :
         /\ live' = IF answer = "confirmed" THEN live \ {1} ELSE live
         /\ lib' = IF answer = "confirmed" THEN lib \ {1} ELSE lib
         \* 798-801 removalOwed; MutPreFixBoot: the 0.6.0-next.2 rule (another boot = gone)
         /\ LET owed == IF MutPreFixBoot THEN answer # "confirmed" /\ R.boot = R.recBoot
                        ELSE answer # "confirmed" /\ ~(answer = "notfound" /\ R.boot # R.recBoot)
            IN R' = [R EXCEPT !.pc = IF owed THEN "debt" ELSE "fresh"]
\* 1290 persistDebt throws (nothing new opens); else 1291-1293 stopped/settled, a fresh run allocates route 2.
RFresh == R.pc = "fresh" /\ live' = live \cup {2} /\ lib' = lib \cup {2} /\ rec' = Rec(2, "active", 2, 0)
          /\ R' = [R EXCEPT !.pc = "running"] /\ UNCHANGED << now, faults >>
RebootNext == (RReboot \/ RStart \/ RFresh) /\ UNCHANGED << S, L, E, H, T, C >>

\* ============================================================================================================
\* FLOW secret: a provide-secret step of a stepped setup (walkOperation 1560-1575) or a plain one (1500-1509).
CInit == [pc |-> "offer", cfg |-> 0, offered |-> 0, bumps |-> 0, falseRefusal |-> FALSE]
\* The step is offered with view.scope.configurationRevision (or fresh.configuration.revision).
COffer == C.pc = "offer" /\ C' = [C EXCEPT !.pc = "answered", !.offered = C.cfg] /\ UNCHANGED << now, rec, live, lib, faults >>
\* Someone else changes the configuration (another app, the CLI).
COther == C.bumps < 1 /\ C' = [C EXCEPT !.cfg = C.cfg + 1, !.bumps = 1] /\ UNCHANGED << now, rec, live, lib, faults >>
\* 1675 api.storeSecret(...) -> embedding-services.mjs:381 compare(c, r.expectedConfigurationRevision): refused unless
\* it equals the current revision. c2c6f07 (FixSecretRev = FALSE) sent no expectedConfigurationRevision at all.
CStore == C.pc = "answered" /\ UNCHANGED << now, rec, live, lib, faults >> /\
  LET expected == IF FixSecretRev THEN C.offered ELSE -1 IN
  IF expected = C.cfg THEN C' = [C EXCEPT !.pc = "stored"]
  ELSE C' = [C EXCEPT !.pc = "refused", !.falseRefusal = (C.cfg = C.offered)]
\* 1575 runSetupAction with expectedConfigurationRevision = the offered one (setup-operations.mjs:261).
CRun == C.pc = "stored" /\ UNCHANGED << now, rec, live, lib, faults >> /\
  IF C.offered = C.cfg THEN C' = [C EXCEPT !.pc = "done"]
  ELSE C' = [C EXCEPT !.pc = "refused", !.falseRefusal = (C.cfg = C.offered)]
SecretNext == (COffer \/ COther \/ CStore \/ CRun) /\ UNCHANGED << S, L, E, H, T, R >>

\* ============================================================================================================
Urgent == CASE Flow = "settle" -> SUrgent
           [] Flow = "lease" -> LUrgent
           [] Flow = "expiry" -> EUrgent
           [] OTHER -> FALSE
Tick == now < TMax /\ ~Urgent /\ now' = now + 1 /\
        L' = (IF Flow = "lease" THEN [L EXCEPT !.age = L.age + 1] ELSE L) /\
        UNCHANGED << rec, live, lib, faults, S, E, H, T, R, C >>

Init ==
  /\ now = 0 /\ faults = 0
  /\ S = SInit /\ L = LInit /\ E = EInit /\ H = HInit /\ T = TInit /\ R = RInit /\ C = CInit
  /\ rec = CASE Flow = "settle" -> Rec(1, "active", 1, 0)
             [] Flow = "handover" -> Rec(1, "starting", 0, 1)
             [] Flow = "stop" -> Rec(1, "starting", 0, 0)
             [] Flow = "reboot" -> Rec(1, "active", 1, 0)
             [] OTHER -> NoRec
  /\ live = (IF Flow \in {"settle", "reboot"} THEN {1} ELSE {})
  /\ lib = live

Next ==
  \/ Tick
  \/ Flow = "settle" /\ SettleStep
  \/ Flow = "lease" /\ LeaseNext
  \/ Flow = "expiry" /\ ExpiryNext
  \/ Flow = "handover" /\ HandoverNext
  \/ Flow = "stop" /\ StopNext
  \/ Flow = "reboot" /\ RebootNext
  \/ Flow = "secret" /\ SecretNext

Spec == Init /\ [][Next]_vars

\* ============================================================================================================
\* Invariants, in the code's words.

TypeOK ==
  /\ now \in 0..TMax /\ faults \in 0..MaxFaults
  /\ rec.phase \in Phases /\ rec.cleanup \in {"settled", "unconfirmed"} /\ rec.handle \in 0..2 /\ rec.op \in 0..2
  /\ live \subseteq lib /\ lib \subseteq {1, 2}

\* I1. 'on' means proved and not expired: an address is shown only inside the proof's validUntil, while the
\* route itself has not ended (its expiresAt) and is held.
OnMeansProvedNotExpired == Flow = "expiry" /\ On => (now < E.proof /\ now < E.end /\ E.alive)

\* I2. Never two live addresses for one app while cleanup is owed: at most one address is live, and every live
\* address is the record's handle (its cleanup is owed and retried) or is in the hands of the call that created it.
OneLiveAddress == Cardinality(live) <= 1
EveryLiveRecorded == Flow = "handover" => \A h \in live : rec.handle = h \/ HCustody(h)

\* I3. A requested stop is never lost: after settle({ intent: 'off' }) returns, the stop is saved, or the caller got
\* an error. Honest form: the snapshot says 'off' only when the stop is saved.
StopSaved == rec.phase \in STOPPING
StopNeverLost == Flow = "settle" /\ S.result = "returned" => StopSaved \/ S.fail # "none" \/ S.unsaved
StopNeverLostHonest == Flow = "settle" /\ S.result = "returned" /\ SettleStatus = "off" => StopSaved
\* ... and what the person sees: a settle that answered 'off' is never followed by a start that turns the route on.
OffStaysOff == Flow = "settle" /\ S.succ = "on" => S.result = "threw" \/ SettleStatus # "off"
\* After settle answered, a start is refused busy only while settle's own lease is about to be given back (844/849):
\* the lease promise has resolved, so nothing but the release itself stands between the app and its lock.
BusyOnlyWhileGivingBack == Flow = "settle" => ~S.busyBad

\* I4. A stop is final until a new start: once a run is stopping or stopped it never becomes starting or active.
StopIsFinal == Flow = "stop" => (T.wasStop => rec.phase \in STOPPING)
\* ... and a stop saved as settled leaves nothing live (cleanup that is not confirmed is shown as owed).
NoLiveAfterSettledStop == (rec.phase = "stopped" /\ rec.cleanup = "settled") => live = {}

\* I5. A successor's heartbeat is never cleared by an older manager: while B runs on the route, B's beats run and
\* the controller keeps the route.
SuccessorBeatKept == Flow = "lease" /\ L.b = "running" => L.map[ProcB] = "B"
SuccessorRouteKept == Flow = "lease" /\ L.b = "running" => L.alive

\* I6. settle returns within deadline + a fixed margin, whatever storage or the lock does.
SettleInTime == Flow = "settle" /\ S.result = "none" => now <= Deadline + Margin

\* I7. A secret or value answer is refused only when the configuration really changed.
AnswerRefusedOnlyIfChanged == Flow = "secret" => ~C.falseRefusal
=============================================================================
