------------------------------ MODULE Replacement ------------------------------
(*
  A first opening or a replacement. The app may need its new name before it
  can answer. A provider write can outlive the process that sent it. Crash
  discards the local check, including between the put and its receipt.
  After a pause, another program can put the rule back.
  The provider is available for cleanup. While the process is dead nothing
  can inspect or withdraw a rule. We check the decision at recovery.
  Run from test/model with nice -n 19 npx --offline -y everystate@0.4.2
  -config Replacement.cfg Replacement.tla. Other configs replay past faults.
*)
CONSTANT Fault
VARIABLES phase, disk, lost, late, known, checked, answer, rule, none
vars == <<phase,disk,lost,late,known,checked,answer,rule,none>>
inputs == <<lost,late>>
Init == /\ phase \in {"start","intent"} /\ disk = phase /\ lost \in BOOLEAN /\ late \in BOOLEAN
        /\ known = ~late /\ checked = FALSE /\ answer = "app" /\ rule = "absent"
        /\ none = FALSE
Crash == /\ phase # "done"
         /\ phase' = IF rule = "ours" /\ disk \in {"intent","receipt"} THEN "recover"
                     ELSE IF disk = "approved" /\ Fault = "approval" THEN "intent" ELSE disk
         /\ known' = ~late /\ checked' = FALSE /\ none' = FALSE
         /\ UNCHANGED <<inputs,disk,answer,rule>>
Approve == /\ phase = "start" /\ phase' = "approved" /\ disk' = "approved"
           /\ UNCHANGED <<inputs,known,checked,answer,rule,none>>
Stale == /\ phase = "approved" /\ phase' = IF Fault = "stale" THEN "intent" ELSE "approved"
         /\ UNCHANGED <<inputs,disk,known,checked,answer,rule,none>>
\* Only the uninterrupted first allocation can proceed without a bound host.
\* A crash after the mark recovers at intent, before any new provider write.
Mark == /\ phase = "approved" /\ disk' = "intent" /\ phase' = "first"
        /\ UNCHANGED <<inputs,known,checked,answer,rule,none>>
First == /\ phase = "first" /\ phase' = "kept" /\ disk' = "kept" /\ rule' = "ours"
         /\ known' = TRUE /\ UNCHANGED <<inputs,checked,answer,none>>
Tell == /\ phase = "intent" /\ phase' = "check"
        /\ known' = (known \/ (disk # "approved" /\ Fault # "host"))
        /\ UNCHANGED <<inputs,disk,checked,answer,rule,none>>
Check == /\ phase = "check" /\ checked' = (known /\ ~(lost /\ Fault = "id"))
         /\ phase' = IF checked' \/ (lost /\ Fault = "id") THEN "put" ELSE "blocked"
         /\ UNCHANGED <<inputs,disk,known,answer,rule,none>>
\* A conflict retracts only the first put's mark. A replacement retains the
\* earlier write and the host binding but must challenge the listener again.
Conflict == /\ phase \in {"first","put"} /\ checked' = FALSE
            /\ phase' = IF phase = "first" THEN "approved" ELSE "check"
            /\ disk' = IF phase = "first" THEN "approved" ELSE disk
            /\ UNCHANGED <<inputs,known,answer,rule,none>>
Put == /\ phase = "put" /\ phase' = "written" /\ rule' = "ours"
       /\ answer' \in {"app","404","silent","wrong"}
       /\ UNCHANGED <<inputs,disk,known,checked,none>>
Receipt == /\ phase = "written" /\ phase' = "after" /\ disk' = "receipt"
           /\ UNCHANGED <<inputs,known,checked,answer,rule,none>>
After == /\ phase \in {"after","recover"}
         /\ known' = TRUE
         /\ phase' = IF answer = "app" \/ (Fault = "after" /\ answer # "wrong")
                       \/ (Fault = "recovery" /\ phase = "recover") THEN "kept" ELSE "remove"
         /\ disk' = IF phase' = "kept" THEN "kept" ELSE disk
         /\ UNCHANGED <<inputs,checked,answer,rule,none>>
Pause == /\ phase \in {"kept","remove"} /\ phase' = "paused" /\ disk' = "paused"
         /\ rule' = "absent" /\ none' = TRUE
         /\ UNCHANGED <<inputs,known,checked,answer>>
Restore == /\ phase = "paused" /\ rule = "absent" /\ rule' = "foreign"
           /\ UNCHANGED <<phase,inputs,disk,known,checked,answer,none>>
Observe == /\ phase = "paused" /\ phase' = "done"
           /\ none' = IF Fault = "exposure" THEN none ELSE rule = "absent"
           /\ UNCHANGED <<inputs,disk,known,checked,answer,rule>>
Next == Crash \/ Approve \/ Stale \/ Mark \/ First \/ Tell \/ Check \/ Conflict \/ Put
        \/ Receipt \/ After \/ Pause \/ Restore \/ Observe
Spec == Init /\ [][Next]_vars
Checked == phase = "written" => checked
Host == phase # "blocked"
Proven == phase = "kept" => answer = "app"
Honest == phase = "done" /\ none => rule = "absent"
=============================================================================
