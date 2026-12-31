------------------------------ MODULE LastingQuestion ------------------------------
(*
  One pending change of a lasting address, one possible yes, any sequence
  of observation results. The observation is its delivery to the manager.
  A guard result delivered after the answer has no effect. The model ends
  at the decision to accept the answer or reconsider the offer. It excludes
  writes, provider changes between reads, recovery and the effect of a stop.
  From test/model, run nice -n 19 npx -y everystate@0.4.2 LastingQuestion.tla
  or add -config LastingQuestionUnsafe.cfg to replay the one-read failure.
  Compare the two failed-read cases in lasting-address-changes.test.mjs.
*)
CONSTANT Confirm
VARIABLES phase, previous, last, answered
vars == <<phase, previous, last, answered>>
Readings == {"same", "unreadable", "ended", "wrong", "paused"}
Init == /\ phase = "asking" /\ previous = "same" /\ last = "same" /\ answered = FALSE
\* answer() wins the race. Ignore any guard read still in flight.
Yes == /\ phase = "asking" /\ phase' = "checking" /\ answered' = TRUE
       /\ previous' = "same" /\ last' = "same"
\* checkLastingQuestion reads serially within each phase.
Read(r) ==
  /\ phase \in {"asking", "checking"}
  /\ last' = r /\ previous' = last /\ UNCHANGED answered
  /\ phase' = IF r = "same" THEN (IF answered THEN "approved" ELSE "asking")
              ELSE IF ~Confirm \/ last = r THEN "reconsider" ELSE phase
Next == Yes \/ (\E r \in Readings: Read(r))
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"asking", "checking", "reconsider", "approved"}
          /\ previous \in Readings /\ last \in Readings /\ answered \in BOOLEAN
TwoReadings == phase = "reconsider" => (previous = last /\ last # "same")
OnlyAfterYes == phase = "approved" => (answered /\ last = "same")
=============================================================================
