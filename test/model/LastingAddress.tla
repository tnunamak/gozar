---- MODULE LastingAddress ----
(*
  One managed public address (8443), one earlier free slot (443), one pause
  and one successful reopen. See lasting-address.test.mjs. From test/model:
    nice -n 19 npx -y everystate@0.4.2 -workers 4 LastingAddress.tla
  LastingAddressKeep.cfg checks progress. LastingAddressUnsafe.cfg removes the
  stop fence. Setting KeepWatching to FALSE simulates a watch that exits
  on save failure. LastingAddressEdit.cfg checks the managed response to a
  provider edit, including a restart. Set HandleEdits to FALSE to reproduce
  the endless retry in 909c215.

  The forward record keeps its exact handle until the durable record has an
  operation ID. Then it saves that ID alone before ensureRoute. Under the
  reservation lock, ensure saves the next generation's empty-slot intent,
  writes just that slot, and saves the receipt. A refusal leaves the slot
  suspended. A lost answer leaves the intent for readback. A change of
  audience, a move or an outside ending requires approval before allocation.
  A missing public rule after an interrupted delete is an outside ending.

  The provider step is one conditional write. Reads that can race a write
  are represented by refusal or outside close. With no running manager a
  durable rule can stand until restart. No account switch,
  concurrent managers, clock, or proof age. Handle 2 means operation only.
  An open "done" hands off to the next watch. Progress assumes the app returns,
  successful reads, writes and proof, and no further stop, crash or edit.
  StopCompletes assumes eventual successful cleanup. The close is ordered
  after an already applied write, or fences it before it starts. We end at
  the first successful fresh allocation, without modelling its own failures.
*)
EXTENDS Naturals
CONSTANTS StopFence, KeepWatching, HandleEdits
VARIABLES phase, record, rule, change, yes, stop, op, handle, gen, outside, refused
vars == <<phase, record, rule, change, yes, stop, op, handle, gen, outside, refused>>
auth == <<change, yes, stop, outside>>
route == <<record, rule, op, handle, gen>>
Init == /\ phase = "watch" /\ record = "active" /\ rule = "8443"
        /\ change \in {"listener","facts","protection","private","move"}
        /\ yes = FALSE /\ stop = FALSE /\ op \in BOOLEAN /\ handle = 0
        /\ gen = 0 /\ outside = FALSE /\ refused = FALSE

\* keepLasting detects a wrong listener, changed protection or a new audience.
\* A failed markDown or pause-intent save leaves the watch running.
Down == /\ phase = "watch" /\ phase' = "pause"
        /\ UNCHANGED <<route,auth,refused>>
SaveFails == /\ phase \in {"watch","pause","recover","paused"}
             /\ phase' = IF KeepWatching THEN phase ELSE "abandoned"
             /\ UNCHANGED <<route,auth,refused>>
\* While an open rule awaits a decision, checkLastingQuestion still watches the port. See LastingQuestion.tla.
AskOpen == /\ phase = "watch" /\ rule = "8443" /\ change \in {"facts","move"}
           /\ phase' = "guard" /\ UNCHANGED <<route,auth,refused>>
Guard == /\ phase = "guard" /\ phase' = "pause" /\ UNCHANGED <<route,auth,refused>>
OpenAnswer == /\ phase = "guard" /\ rule = "8443" /\ yes' \in BOOLEAN
              /\ phase' = IF ~yes' THEN "closing" ELSE IF change = "facts" THEN "done" ELSE "pause"
              /\ UNCHANGED <<route,change,stop,outside,refused>>
SavePause == /\ phase = "pause" /\ phase' = "delete"
             /\ record' = IF change = "private" \/ (change = "move" /\ yes) THEN "releasing" ELSE "suspending"
             /\ UNCHANGED <<rule,op,handle,gen,auth,refused>>
\* removeListener. On refusal look again. A crash can lose the reply.
Delete == /\ phase = "delete" /\ rule = "8443" /\ rule' = "absent" /\ phase' = "confirm"
          /\ UNCHANGED <<record,op,handle,gen,auth,refused>>
PauseRefused == /\ phase = "delete" /\ rule = "8443" /\ phase' = "watch"
                /\ UNCHANGED <<route,auth,refused>>
SavePaused == /\ phase = "confirm"
              /\ record' = IF record = "releasing" THEN record ELSE "suspended"
              /\ phase' = IF record = "releasing" THEN "drop" ELSE "paused"
              /\ UNCHANGED <<rule,op,handle,gen,auth,refused>>

\* Close outside or restart after delete but before saving the pause.
Outside == /\ rule = "8443" /\ phase # "done" /\ rule' = "absent"
           /\ outside' = TRUE /\ yes' = FALSE
           /\ UNCHANGED <<phase,record,op,handle,gen,change,stop,refused>>
SeeGone == /\ phase \in {"watch","pause","delete","recover","receipt"} /\ rule = "absent"
           /\ record # "suspended" /\ phase' = "drop" /\ outside' = TRUE /\ yes' = FALSE
           /\ UNCHANGED <<route,change,stop,refused>>
\* Drop only after closing. Ordinary publishFlow asks for the new offer.
Drop == /\ phase = "drop" /\ rule = "absent" /\ record' = "empty"
        /\ phase' = IF yes /\ change = "move" THEN "allocate" ELSE "ask"
        /\ UNCHANGED <<rule,op,handle,gen,auth,refused>>
Decide == /\ phase = "paused"
          /\ phase' = CASE change = "private" -> "drop"
                        [] yes /\ change = "move" -> "drop"
                        [] yes \/ change = "listener" -> "renew"
                        [] OTHER -> "ask"
          /\ UNCHANGED <<route,auth,refused>>
\* askApproval saves the answer before renewal. A no starts cleanup.
Answer == /\ phase = "ask" /\ yes' \in BOOLEAN
          /\ phase' = IF ~yes' THEN "closing" ELSE
                IF record = "empty" THEN "allocate" ELSE IF change = "move" THEN "drop" ELSE "renew"
          /\ UNCHANGED <<route,change,stop,outside,refused>>
\* approveDurableConsent can update a paused pin without opening it.
Renew == /\ phase = "renew" /\ phase' = "bind" /\ UNCHANGED <<route,auth,refused>>
\* resumeLasting: bind an adopted route, then journal the operation alone.
Bind == /\ phase = "bind" /\ op' = TRUE /\ phase' = "journal"
        /\ UNCHANGED <<record,rule,handle,gen,auth,refused>>
Journal == /\ phase = "journal" /\ handle' = 2 /\ phase' = "prepare"
           /\ UNCHANGED <<record,rule,op,gen,auth,refused>>
\* The two generations abstract old vs current, including repeated refusals.
Intent == /\ phase = "prepare" /\ gen' = 1 /\ record' = "creating" /\ phase' = "send"
          /\ UNCHANGED <<rule,op,handle,auth,refused>>
Put == /\ phase = "send" /\ rule' = "8443" /\ phase' \in {"receipt","recover"}
       /\ UNCHANGED <<record,op,handle,gen,auth,refused>>
Refuse == /\ phase = "send" /\ phase' = "undo" /\ refused' = TRUE
          /\ UNCHANGED <<route,auth>>
Undo == /\ phase = "undo" /\ record' = "suspended" /\ phase' = "recover"
        /\ UNCHANGED <<rule,op,handle,gen,auth,refused>>
\* Exact readback after success, a lost reply or a restart.
Receipt == /\ phase = "receipt" /\ rule = "8443" /\ record' = "active" /\ phase' = "recover"
           /\ UNCHANGED <<rule,op,handle,gen,auth,refused>>
\* reconcile/recordHandle can recover the generation through the operation.
Recover == /\ phase = "recover" /\ (handle = gen \/ (op /\ handle = 2))
           /\ (rule = "8443" \/ record = "suspended") /\ handle' = gen
           /\ phase' = CASE record = "suspended" -> "paused"
                         [] record = "creating" -> "receipt"
                         [] gen = 1 -> "done" [] OTHER -> "watch"
           /\ UNCHANGED <<record,rule,op,gen,auth,refused>>
Crash == /\ phase \notin {"off","done","closing","stopping","removed"} /\ phase' = "off"
         /\ UNCHANGED <<route,auth,refused>>
Restart == /\ phase = "off"
           /\ phase' = IF record = "empty" THEN "ask" ELSE "recover"
           /\ UNCHANGED <<route,auth,refused>>
\* A stop fences a send. A write already applied is cleaned through its intent.
Stop == /\ phase # "done" /\ ~stop /\ stop' = TRUE
        /\ UNCHANGED <<phase,route,change,yes,outside,refused>>
CloseBegin == /\ (stop \/ phase = "closing") /\ phase \notin {"stopping","removed","done"}
              /\ (handle = gen \/ (op /\ handle = 2))
              /\ phase' = "stopping" /\ record' = "releasing" /\ handle' = gen
              /\ UNCHANGED <<op,gen,rule,auth,refused>>
CloseWrite == /\ phase = "stopping" /\ handle = gen /\ rule' = "absent" /\ phase' = "removed"
              /\ UNCHANGED <<record,op,handle,gen,auth,refused>>
CloseSaved == /\ phase = "removed" /\ record' = "empty" /\ phase' = "done"
              /\ UNCHANGED <<op,handle,gen,rule,auth,refused>>
Close == CloseBegin \/ CloseWrite \/ CloseSaved
\* Fresh allocation after the retained rule has gone and a new offer was approved.
Allocate == /\ phase = "allocate" /\ phase' = "done" /\ record' = "active"
            /\ rule' = IF change = "private" THEN "tailnet" ELSE "443"
            /\ UNCHANGED <<op,handle,gen,auth,refused>>
Progress == SavePause \/ Delete \/ SavePaused \/ SeeGone \/ Drop \/ Decide \/ Answer
            \/ Renew \/ Bind \/ Journal \/ Intent \/ Put \/ Undo \/ Receipt \/ Recover \/ Restart \/ Allocate
Next == Stop \/ Close \/ ((~stop \/ ~StopFence) /\ (Progress \/ Down \/ SaveFails \/ AskOpen \/ Guard \/ OpenAnswer \/ Crash \/ Refuse \/ PauseRefused \/ Outside))

TypeOK == /\ phase \in {"watch","guard","pause","delete","confirm","paused","ask","renew","bind","journal",
                         "prepare","send","undo","receipt","recover","off","drop","allocate","closing","stopping","removed","abandoned","done"}
          /\ record \in {"active","suspending","suspended","creating","releasing","empty"}
          /\ rule \in {"8443","443","tailnet","absent"} /\ change \in {"listener","facts","protection","private","move"}
          /\ yes \in BOOLEAN /\ stop \in BOOLEAN /\ outside \in BOOLEAN /\ refused \in BOOLEAN
          /\ op \in BOOLEAN /\ handle \in {0,1,2} /\ gen \in 0..1
Watched == rule # "absent" => phase \in {"watch","guard","pause","delete","receipt","recover","off","done","closing","stopping"}
Recoverable == handle = gen \/ (op /\ handle = 2)
StopWins == (phase = "done" /\ stop) => rule = "absent"
ClosedBeforeQuestion == (phase = "ask" \/ (phase = "guard" /\ change = "private")) => rule = "absent"
NewSlotNeedsYes == rule \in {"443","tailnet"} => yes /\ (outside \/ change \in {"private","move"})
SameAddress == (phase = "done" /\ yes /\ ~stop /\ ~outside /\ change \in {"facts","protection"}) => rule = "8443"
RefusalKeepsPin == (refused /\ ~outside /\ ~stop) => record # "empty" /\ rule # "443"
OutsideNeedsYes == (outside /\ rule # "absent") => yes
PrivateNeedsYes == (change = "private" /\ phase = "done" /\ rule # "absent") => yes /\ rule = "tailnet"
StopSpec == Init /\ [][Next]_vars /\ WF_vars(Close)
StopCompletes == stop ~> (phase = "done" /\ rule = "absent")
\* With the app back and no new faults, a saved yes can finish at its slot.
Ready == /\ yes = TRUE /\ outside = FALSE /\ stop = FALSE /\ change \in {"facts","protection"} /\ phase = "renew"
         /\ record = "suspended" /\ rule = "absent" /\ op \in BOOLEAN /\ handle = 0 /\ gen = 0 /\ refused = FALSE
RecoverySpec == Ready /\ [][Progress]_vars /\ WF_vars(Progress)
Back == <>(phase = "done" /\ rule = "8443")

\* Cut the same run at the first read after a provider edit. A rename keeps
\* the approved audience. A changed rule ends that approval. Without a
\* receipt, even a change of just the public switch cannot be attributed.
\* End at the next decision that the app can act on. No further read failures
\* or edits except the person clearing a rule after the inspection message.
EditInit == /\ change \in {"rename","renameGone","privateSwitch","redirect","noReceipt"}
            /\ phase \in {"off","watch"} /\ stop = FALSE /\ yes = FALSE
            /\ record = IF change = "noReceipt" THEN "creating" ELSE "active"
            /\ rule = CASE change = "rename" -> "old"
                        [] change = "renameGone" -> "absent"
                        [] change = "redirect" -> "foreign"
                        [] OTHER -> "private"
            /\ outside = FALSE /\ refused = FALSE /\ op = TRUE /\ handle = 1 /\ gen = 1
ReadEdit == /\ phase = "watch"
            /\ phase' = IF ~HandleEdits THEN "watch" ELSE
                          IF record = "creating" THEN "inspect" ELSE "settle"
            /\ UNCHANGED <<auth,route,refused>>
\* Re-read the recorded name before retiring it. A rule at another target
\* is left alone. An unchanged old rule is removed before the new opening.
SettleEdit == /\ phase = "settle" /\ record' = "empty"
              /\ outside' = (rule # "old")
              /\ rule' = IF rule = "foreign" THEN rule ELSE "absent"
              /\ phase' = IF outside' THEN "ask" ELSE "rename"
              /\ UNCHANGED <<change,yes,stop,refused,op,handle,gen>>
NewName == /\ phase = "rename" /\ rule = "absent" /\ rule' = "new"
           /\ record' = "active" /\ phase' = "done"
           /\ UNCHANGED <<auth,refused,op,handle,gen>>
PersonClears == /\ phase = "inspect" /\ rule' = "absent" /\ phase' = "settle"
                /\ UNCHANGED <<record,op,handle,gen,auth,refused>>
EditRestart == /\ phase = "off" /\ phase' = "watch" /\ UNCHANGED <<route,auth,refused>>
EditNext == EditRestart \/ ReadEdit \/ SettleEdit \/ NewName \/ PersonClears
EditSpec == EditInit /\ [][EditNext]_vars /\ WF_vars(EditNext)
NoTakeover == /\ (change = "redirect" => rule = "foreign")
              /\ (rule = "new" => change = "rename" /\ ~outside)
              /\ (phase = "ask" => outside /\ rule \in {"absent","foreign"})
              /\ (change = "noReceipt" /\ phase = "inspect" => rule = "private")
EditProgress == /\ (change = "rename" => <>(phase = "done" /\ rule = "new"))
                /\ (change # "rename" => <>(phase = "ask"))
                /\ (change = "noReceipt" => <>(phase = "inspect"))
====
