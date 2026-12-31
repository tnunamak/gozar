------------------------------ MODULE LastingQuestion ------------------------------
(*
  One lasting route. The manager can crash after every durable write, or
  after the provider applies a rule. The durable engine remembers that a
  generation existed even after retirement. A saved handle may have no URL.
  A manual edit is observed at the next guard reading. "none" must then
  be withdrawn immediately, even while confirming a change. A yes is only
  in memory until approval is saved. No concurrent managers or stop.
  From test/model, run nice -n 19 npx -y everystate@0.4.2 LastingQuestion.tla
  or add -config LastingQuestionUnsafe.cfg to replay the one-read failure.
  The Rename, Watch and Catalog configs replay the missing URL after a crash,
  the stopped guard and the first unreadable offer in lasting-replacement.test.mjs.
  Writes model only durable milestones that affect the next decision. A new
  attempt checks again on conflict. The check and provider call are separate,
  so a crash loses both the local check and the remembered rename.
*)
CONSTANTS Confirm, Fault
VARIABLES phase, previous, last, answered, saved, origin, restored, checked, remembered, saysNone
disk == <<saved, origin>>
extra == <<disk, restored, checked, remembered, saysNone>>
vars == <<phase, previous, last, answered, extra>>
Readings == {"same", "unreadable", "ended", "wrong", "paused", "restored"}
reset == /\ previous' = "same" /\ last' = "same" /\ answered' = FALSE
Init == /\ phase = "intent" /\ previous = "same" /\ last = "same" /\ answered = FALSE
        /\ saved = "intent" /\ origin = FALSE /\ restored = FALSE /\ checked = FALSE /\ remembered = FALSE /\ saysNone = FALSE
\* The first put, receipt, handle, URL, pause, question and final approval.
Write(from, to) == /\ phase = from /\ phase' = to /\ saved' = to /\ reset
                   /\ saysNone' = (to \in {"paused", "asking"})
                   /\ origin' = (origin \/ to = "url") /\ UNCHANGED <<restored,checked,remembered>>
Crash == /\ saysNone' = FALSE /\ reset /\ phase' = saved
         /\ checked' = FALSE /\ remembered' = FALSE /\ UNCHANGED <<disk,restored>>
Rename == /\ phase \in {"put","receipt","handle","url","paused","approved"}
          /\ phase' = "retired" /\ saved' = "retired" /\ reset
          /\ remembered' = TRUE /\ saysNone' = FALSE /\ UNCHANGED <<origin,restored,checked>>
\* A blocked target remains paused. Only a successful check can reach send,
\* except in the old guard that believed an absent URL meant first creation.
Prepare == /\ phase = "replacement"
           /\ IF Fault = "rename" /\ ~origin /\ ~remembered
              THEN /\ phase' = "send" /\ checked' = FALSE
              ELSE /\ checked' \in BOOLEAN /\ phase' = IF checked' THEN "send" ELSE "waiting"
           /\ UNCHANGED <<previous,last,answered,disk,restored,remembered,saysNone>>
Retry == /\ phase \in {"send","waiting"} /\ phase' = "replacement"
         /\ checked' = FALSE /\ UNCHANGED <<previous,last,answered,disk,restored,remembered,saysNone>>
Replace == /\ phase = "send" /\ phase' = "replaced"
           /\ UNCHANGED <<previous,last,answered,extra>>
Restore == /\ phase = "asking" /\ ~restored /\ restored' = TRUE
           /\ UNCHANGED <<phase,previous,last,answered,disk,checked,remembered,saysNone>>
Catalog == /\ phase = "catalog" /\ UNCHANGED <<answered, extra>>
           /\ previous' = last /\ last' \in {"same","unreadable"}
           /\ phase' = IF last' = "same" THEN "checking"
                       ELSE IF Fault = "catalog" \/ last = last' THEN "reconsider" ELSE "catalog"
\* answer() wins the race. Ignore any guard read still in flight.
Yes == /\ phase = "asking" /\ phase' = "catalog" /\ answered' = TRUE /\ UNCHANGED extra
       /\ previous' = "same" /\ last' = "same"
\* checkLastingQuestion reads serially within each phase.
Read(r) ==
  /\ phase \in {"asking", "checking"}
  /\ (r = "restored") = restored
  /\ last' = r /\ previous' = last /\ UNCHANGED <<answered,disk,restored,checked,remembered>>
  /\ saysNone' = IF restored /\ (phase = "checking" \/ Fault # "watch") THEN FALSE ELSE saysNone
  /\ phase' = IF r = "same" THEN (IF answered THEN "approved" ELSE "asking")
              ELSE IF ~Confirm \/ last = r THEN "reconsider" ELSE phase
Next == \/ Write("intent","put") \/ Write("put","receipt") \/ Write("receipt","handle")
        \/ Write("handle","url") \/ Write("url","paused") \/ Write("paused","asking")
        \/ Write("approved","accepted") \/ Write("retired","replacement")
        \/ Crash \/ Rename \/ Prepare \/ Retry \/ Replace \/ Restore \/ Catalog
        \/ Yes \/ (\E r \in Readings: Read(r))
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"intent","put","receipt","handle","url","paused","asking","catalog","checking",
                            "reconsider","approved","accepted","retired","replacement","waiting","send","replaced"}
          /\ previous \in Readings /\ last \in Readings /\ answered \in BOOLEAN /\ saysNone \in BOOLEAN
TwoReadings == phase = "reconsider" => (previous = last /\ last # "same")
NoBlindReplacement == phase = "replaced" => checked
Watching == last = "restored" => ~saysNone
OnlyAfterYes == phase = "approved" => (answered /\ last = "same")
=============================================================================
