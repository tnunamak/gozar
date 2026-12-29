---- MODULE LastingAddress ----
(*
  One public durable rule, one manager, the original slot and an earlier free slot.
  Code at 203e149. See test/node/lasting-address.test.mjs. From test/model run
    nice -n 19 npx -y everystate@0.4.2 -workers 4 LastingAddress.tla
  LastingAddressKeep.cfg checks the stronger same-address promise (fails on main).
  LastingAddressUnsafe.cfg ignores a stop after a yes (must fail).

  One recovery cycle ends on a new allocation or a refusal. No fairness, account
  changes, partial provider reads, clock, or proof age. A provider write is the
  atomic compare-and-set. Crashing before a save also models a failed disk write.
  "absent" looks identical after our delete and an outside delete. Only our
  model's history knows which happened. The manager cannot consult that history.
*)
EXTENDS Naturals
CONSTANT StopFence
VARIABLES phase, record, rule, change, misses, revoked, closed, lostPin, resumed, answered
vars == <<phase, record, rule, change, misses, revoked, closed, lostPin, resumed, answered>>
history == <<closed, lostPin, resumed, answered>>

Init == phase = "held" /\ record = "active" /\ rule = "ours" /\ change = "none"
        /\ misses = 0 /\ revoked = FALSE /\ closed = FALSE /\ lostPin = FALSE /\ resumed = FALSE /\ answered = FALSE

\* refreshLoop: network absence does not count. Two other failed proofs cause replacement.
Look == phase = "held" /\ rule = "ours" /\ \E result \in {"network","verified","failed"} :
        /\ misses' = CASE result = "verified" -> 0 [] result = "failed" -> misses + 1 [] OTHER -> misses
        /\ phase' = IF misses' = 2 THEN "remove" ELSE phase
        /\ UNCHANGED <<record,rule,change,revoked,history>>

\* suspendRoute (explicit API, never called by forward on this revision).
SavePause == phase = "held" /\ rule = "ours" /\ phase' = "delete" /\ record' = "suspending"
             /\ UNCHANGED <<rule,change,misses,revoked,history>>
Delete == phase = "delete" /\ rule = "ours" /\ rule' = "absent" /\ phase' = "confirm"
          /\ UNCHANGED <<record,change,misses,revoked,history>>
PauseFails == phase = "delete" /\ rule = "ours" /\ phase' = "off" /\ record' = "debt"
              /\ UNCHANGED <<rule,change,misses,revoked,history>>
SavePaused == phase = "confirm" /\ record' = "suspended" /\ phase' = "paused"
              /\ UNCHANGED <<rule,change,misses,revoked,history>>

\* ensureRoute on the retained handle: save the intent, put the same rule, receipt.
SaveOpen == phase = "paused" /\ record' = "creating" /\ phase' = "put"
            /\ UNCHANGED <<rule,change,misses,revoked,history>>
Put == phase = "put" /\ rule' = "ours" /\ phase' = "receipt"
       /\ UNCHANGED <<record,change,misses,revoked,history>>
Receipt == phase = "receipt" /\ record' = "active" /\ phase' = "held" /\ misses' = 0
           /\ UNCHANGED <<rule,change,revoked,history>>

\* A provider-side close of a standing rule. sendRemoval with keepIfEnded must see this.
CloseOutside == rule = "ours" /\ phase # "done" /\ rule' = "absent" /\ closed' = TRUE
                /\ UNCHANGED <<record,phase,change,misses,revoked,lostPin,resumed,answered>>
SeeGone == phase \in {"held","delete"} /\ rule = "absent" /\ phase' = "remove"
           /\ UNCHANGED <<record,rule,change,misses,revoked,history>>

\* A manager can restart on either side of a provider write or a saved answer.
Crash == phase \notin {"off","done"} /\ phase' = "off" /\ misses' = 0
         /\ UNCHANGED <<record,rule,change,revoked,history>>
Restart == phase = "off" /\ \E need \in {"none","facts","protection"} :
           /\ change' = IF change = "none" THEN need ELSE change
           /\ phase' = IF record = "empty" THEN (IF change' = "none" THEN "allocate" ELSE "asking")
                       ELSE IF record = "active" /\ rule = "ours" /\ change' = "none" THEN "held" ELSE "remove"
           /\ UNCHANGED <<record,rule,misses,revoked,history>>

\* startup/qualifiedRecovery or reestablish: settle first, including a paused handle.
\* If the public rule may have stood and is absent, endApproval precedes dropping the record.
EndApproval == phase \in {"remove","releasing"} /\ rule = "absent" /\ record # "suspended" /\ change # "ended"
               /\ change' = "ended" /\ UNCHANGED <<record,phase,rule,misses,revoked,history>>
SaveRelease == phase = "remove" /\ (rule = "ours" \/ record = "suspended" \/ change = "ended")
               /\ phase' = (IF record = "suspended" THEN "drop" ELSE "releasing")
               /\ record' = (IF record = "suspended" THEN record ELSE "releasing")
               /\ UNCHANGED <<rule,change,misses,revoked,history>>
Remove == phase = "releasing" /\ (rule = "ours" \/ change = "ended")
          /\ phase' = "drop" /\ rule' = "absent"
          /\ UNCHANGED <<record,change,misses,revoked,history>>
Drop == phase = "drop" /\ record' = "empty" /\ lostPin' = ~closed
        /\ phase' = (IF change = "none" THEN "allocate" ELSE "asking")
        /\ UNCHANGED <<rule,change,misses,revoked,closed,resumed,answered>>

\* publishFlow: even a yes for a previously paused address is now for a fresh allocation.
\* The old rule cannot be deleted from the provider while asked: it is already gone.
\* stopRoute can still write a stop file while asked or after the answer.
StopOutside == phase \in {"asking","allocate"} /\ revoked' = TRUE
               /\ UNCHANGED <<phase,record,rule,change,misses,history>>
Yes == phase = "asking" /\ phase' = "allocate" /\ change' = "none" /\ answered' = TRUE
       /\ UNCHANGED <<record,rule,misses,revoked,closed,lostPin,resumed>>
No == phase = "asking" /\ phase' = "done" /\ UNCHANGED <<record,rule,change,misses,revoked,history>>
Allocate == phase = "allocate" /\ phase' = "done" /\ resumed' = ~((StopFence \/ ~answered) /\ revoked)
            /\ rule' = (IF resumed' THEN "new" ELSE "absent")
            /\ UNCHANGED <<record,change,misses,revoked,closed,lostPin,answered>>

Next == Look \/ SavePause \/ Delete \/ PauseFails \/ SavePaused \/ SaveOpen \/ Put \/ Receipt
        \/ CloseOutside \/ SeeGone \/ Crash \/ Restart \/ EndApproval \/ SaveRelease \/ Remove \/ Drop
        \/ StopOutside \/ Yes \/ No \/ Allocate

TypeOK == phase \in {"held","delete","confirm","paused","put","receipt","off","remove","releasing","drop","asking","allocate","done"}
          /\ record \in {"active","suspending","suspended","creating","debt","releasing","empty"}
          /\ rule \in {"ours","absent","new"} /\ change \in {"none","facts","protection","ended"}
          /\ misses \in 0..2 /\ revoked \in BOOLEAN /\ closed \in BOOLEAN /\ lostPin \in BOOLEAN /\ resumed \in BOOLEAN /\ answered \in BOOLEAN
OutsideNeedsYes == (closed /\ resumed) => answered
StopWins == ~(revoked /\ resumed)
ClosedBeforeQuestion == phase = "asking" => rule = "absent"
PauseKeepsPin == phase \in {"delete","confirm","paused","put","receipt"} => ~lostPin
SameAddress == ~lostPin
====
