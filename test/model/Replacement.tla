------------------------------ MODULE Replacement ------------------------------
(*
  A managed opening after cleanup. The app may need its new name before it
  can answer. A provider write can outlive the process that sent it. Crash
  discards the local check, including between the put and its receipt.
  A stop can race a rule restored by its owner. A successful deletion
  ends ownership even when the next observation finds an identical rule.
  The provider is available for cleanup. While the process is dead nothing
  can inspect or withdraw a rule. We check the decision at recovery.
  Run from test/model with nice -n 19 npx --offline -y everystate@0.4.2
  -config Replacement.cfg Replacement.tla. Other configs replay 71b9e5a.
*)
CONSTANT Fault
VARIABLES phase, disk, lost, late, known, checked, answer, rule, armed, none
vars == <<phase,disk,lost,late,known,checked,answer,rule,armed,none>>
inputs == <<lost,late>>
Init == /\ phase = "intent" /\ disk = "intent" /\ lost \in BOOLEAN /\ late \in BOOLEAN
        /\ known = ~late /\ checked = FALSE /\ answer = "app" /\ rule = "absent"
        /\ armed = TRUE /\ none = FALSE
Crash == /\ phase # "done" /\ phase' = IF disk = "deleting" THEN "retry"
                ELSE IF rule = "ours" /\ disk \in {"intent","receipt"} THEN "recover" ELSE disk
         /\ known' = ~late /\ checked' = FALSE /\ none' = FALSE
         /\ UNCHANGED <<inputs,disk,answer,rule,armed>>
Tell == /\ phase = "intent" /\ phase' = "check" /\ known' = (known \/ Fault # "host")
        /\ UNCHANGED <<inputs,disk,checked,answer,rule,armed,none>>
Check == /\ phase = "check" /\ checked' = (known /\ ~(lost /\ Fault = "id"))
         /\ phase' = IF checked' \/ (lost /\ Fault = "id") THEN "put" ELSE "blocked"
         /\ UNCHANGED <<inputs,disk,known,answer,rule,armed,none>>
Conflict == /\ phase = "put" /\ phase' = "intent" /\ checked' = FALSE
            /\ UNCHANGED <<inputs,disk,known,answer,rule,armed,none>>
Put == /\ phase = "put" /\ phase' = "written" /\ rule' = "ours"
       /\ answer' \in {"app","404","silent","wrong"}
       /\ UNCHANGED <<inputs,disk,known,checked,armed,none>>
Receipt == /\ phase = "written" /\ phase' = "after" /\ disk' = "receipt"
           /\ UNCHANGED <<inputs,known,checked,answer,rule,armed,none>>
After == /\ phase \in {"after","recover"}
         /\ known' = TRUE
         /\ phase' = IF answer = "app" \/ (Fault = "after" /\ answer # "wrong")
                       \/ (Fault = "recovery" /\ phase = "recover") THEN "kept" ELSE "remove"
         /\ disk' = IF phase' = "kept" THEN "kept" ELSE disk
         /\ UNCHANGED <<inputs,checked,answer,rule,armed,none>>
Stop == /\ phase = "kept" /\ phase' = "remove"
        /\ UNCHANGED <<inputs,disk,known,checked,answer,rule,armed,none>>
Begin == /\ phase = "remove" /\ disk' = "deleting" /\ phase' = "delete"
         /\ armed' = (Fault = "deletion")
         /\ UNCHANGED <<inputs,known,checked,answer,rule,none>>
Delete == /\ phase = "delete" /\ rule' = "absent" /\ phase' = "paused"
          /\ none' = TRUE /\ UNCHANGED <<inputs,disk,known,checked,answer,armed>>
Restore == /\ phase \in {"paused","retry"} /\ rule = "absent"
           /\ rule' = "foreign" /\ phase' = "retry"
           /\ UNCHANGED <<inputs,disk,known,checked,answer,armed,none>>
Retry == /\ phase = "retry" /\ phase' = "done"
         /\ rule' = IF armed THEN "absent" ELSE rule
         /\ none' = IF Fault = "exposure" THEN none ELSE rule' = "absent"
         /\ UNCHANGED <<inputs,disk,known,checked,answer,armed>>
Next == Crash \/ Tell \/ Check \/ Conflict \/ Put \/ Receipt \/ After \/ Stop
        \/ Begin \/ Delete \/ Restore \/ Retry
Spec == Init /\ [][Next]_vars
Checked == phase = "written" => checked
Host == phase # "blocked"
Proven == phase = "kept" => answer = "app"
Honest == phase = "done" /\ none => rule = "absent"
Ownership == phase = "retry" /\ rule = "foreign" => ~armed
=============================================================================
