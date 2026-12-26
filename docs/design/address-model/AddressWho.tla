----------------------------- MODULE AddressWho -----------------------------
(* Who closed a public address? "Ended outside" in ../durable-routes.md, one step for each write. README.md names the code of each step.
     slot  what stands at "/": nothing, our exact rule, our rule with the switch turned to private, or another program
     mine  Gozar wrote what stands there; FALSE: a person did, by hand
     st    our record: "none", "creating" (we note that we are going to write), "open", "suspending", "suspended", "releasing", "lost"
     rcpt  the record has the receipt: the rule was seen after our write
     note  the stop note: "ended" (outside, or in doubt) or "user" (gozar stop)
     yes   the approval that `forward` keeps for itself: "ok" or "ended"
     shut  the person's last word: closed
     got   this call has spent a new approval; half: this start finishes a pause that was cut off
   Between two steps a person can do something to the port, and a kill can end the call. ensureRoute looks twice, and between the two looks it
   can finish a pause that was cut off: each is a step of its own, for a person can close the address between any two of them. Calls don't
   overlap: they hold one lock. A write and the look right after a write that failed are one step here. Left out: a computer that is renamed, Tailscale away (nothing is
   written then), hand-back, adoption, the private address, two routes. *)
EXTENDS Integers
CONSTANTS App,        \* "direct": ensureRoute, suspendRoute, stopRoute. "forward": forward, which keeps a yes of its own
          Without,    \* the one rule that is left out, or "nothing"
          Outside,    \* how often somebody does something to the port
          Kills
VARIABLES slot, mine, st, rcpt, note, yes, shut, goal, pc, left, kills, undone, hurt, lied, stuck, asked, got, half
vars == <<slot, mine, st, rcpt, note, yes, shut, goal, pc, left, kills, undone, hurt, lied, stuck, asked, got, half>>
Has(r) == Without # r
Init == /\ slot = "none" /\ mine = FALSE /\ st = "none" /\ rcpt = FALSE /\ note = "none" /\ yes = "ended" /\ shut = TRUE
        /\ goal = "none" /\ pc = "idle" /\ left = Outside /\ kills = Kills
        /\ undone = FALSE /\ hurt = FALSE /\ lied = FALSE /\ stuck = FALSE /\ asked = FALSE /\ got = FALSE /\ half = FALSE

MayStand == st \in {"creating", "open", "suspending", "releasing"}
Unproven == slot = "alt" /\ ~rcpt                                      \* our "/" with another switch, and only the note that we began
Ended == /\ MayStand /\ slot # "ours" /\ ~Unproven
         /\ (rcpt \/ Has("begun")) /\ (st # "creating" \/ Has("creating")) /\ (st # "suspending" \/ Has("suspending"))
Ports == <<slot, mine>>
Rec == <<st, rcpt>>
Flags == <<undone, hurt, lied, stuck, asked>>
Env == <<left, kills>>
Call == <<got, half>>

(* The end of a call, and what it says *)
End == goal' = "none" /\ pc' = "idle"
Closed(s, m) == lied' = (lied \/ (m /\ s \in {"ours", "alt"}))         \* it says "closed", and what we wrote still stands
Ask == End /\ asked' = (asked \/ (left = Outside /\ kills = Kills /\ note = "ended" /\ goal # "press"))

Ours == slot = "ours" \/ (slot = "alt" /\ (rcpt \/ ~Has("exact")))
Delete == IF Ours THEN /\ slot' = "none" /\ mine' = FALSE /\ hurt' = (hurt \/ (~mine /\ ~rcpt /\ slot = "alt"))
          ELSE UNCHANGED <<Ports, hurt>>

(* ---- the entrances ---- *)
Begin(g) == pc = "idle" /\ goal' = g
Start == Begin("start") /\ pc' = (IF App = "direct" THEN "look" ELSE "drop") /\ UNCHANGED <<yes, shut, note>>
Press == Begin("press") /\ pc' = (IF App = "direct" THEN "look" ELSE "drop") /\ UNCHANGED <<yes, shut, note>>
Pause == App = "direct" /\ MayStand /\ note # "user" /\ st # "releasing" /\ Begin("pause") /\ pc' = "look" /\ UNCHANGED <<yes, shut, note>>
Stop == Begin("stop") /\ st # "none" /\ note' = "user" /\ shut' = TRUE /\ pc' = "remove" /\ UNCHANGED yes
Leave == App = "forward" /\ st # "none" /\ Begin("leave") /\ pc' = "drop" /\ UNCHANGED <<yes, shut, note>>   \* forward's stop, settle, close
Enter == (Start \/ Press \/ Pause \/ Stop \/ Leave) /\ UNCHANGED <<Ports, Rec, Env, Flags, Call>>

(* ---- ensureRoute and suspendRoute: the look ---- *)
Dead == note = "ended" /\ st = "none"                                 \* a note whose route is gone says nothing any more
Finish == /\ MayStand /\ note # "none"                                \* a closing that was begun is finished first, also before a press
          /\ (rcpt \/ Has("finish")) /\ (note # "user" \/ Has("userfinish"))
Look ==
  /\ pc = "look" /\ UNCHANGED <<Ports, yes, Env, undone, hurt>> /\ half' = FALSE
  /\ shut' = (shut /\ goal # "press")     \* a press counts from the look: before it, nobody can tell which came first
  /\ got' = ((note # "none" /\ goal = "press") \/ st = "none")
  /\ LET keep == UNCHANGED <<Rec, note, lied, stuck, asked>>
     IN CASE Dead -> note' = "none" /\ UNCHANGED <<Rec, goal, pc, lied, stuck, asked>>
          [] Finish -> pc' = "close" /\ UNCHANGED goal /\ keep
          [] ~Dead /\ ~Finish /\ note # "none" /\ goal # "press" -> Ask /\ Closed(slot, mine) /\ UNCHANGED <<Rec, note, stuck>>
          [] note = "none" /\ Ended -> note' = "ended" /\ pc' = "close" /\ UNCHANGED <<Rec, goal, lied, stuck, asked>>
          [] ~Finish /\ MayStand /\ ((note = "none" /\ ~Ended) \/ (note # "none" /\ goal = "press")) ->
               IF Unproven THEN End /\ UNCHANGED <<Rec, note, lied, stuck, asked>>                       \* "uncertain"
               ELSE IF goal = "pause" THEN st' = "suspending" /\ pc' = "delete" /\ UNCHANGED <<rcpt, goal, note, lied, stuck, asked>>
               ELSE /\ pc' \in (IF st = "suspending" THEN {"half", "look2"} ELSE {"look2"})              \* a pause with a debt goes on
                    /\ UNCHANGED goal /\ keep
          [] OTHER -> IF st = "none" /\ goal # "press" /\ App = "direct" THEN End /\ keep              \* no route, no yes
                      ELSE pc' = "look2" /\ UNCHANGED goal /\ keep

(* a start finishes a pause that was cut off. What somebody did since the look above is seen, noted and closed, and the start goes on *)
Half ==
  /\ pc = "half" /\ half' = TRUE /\ UNCHANGED <<yes, shut, Env, undone, lied, stuck, asked, got, goal>>
  /\ IF slot # "ours" /\ ~Unproven /\ Has("race") THEN note' = "ended" /\ pc' = "close" /\ UNCHANGED <<Ports, Rec, hurt>>
     ELSE IF Unproven THEN pc' = "look2" /\ UNCHANGED <<Ports, Rec, note, hurt>>
     ELSE Delete /\ pc' = "paused" /\ UNCHANGED <<Rec, note>>

(* the second look, and the gate in front of the only step that opens an address again: without a new approval our own record must say that
   we took the rule down, and no note may stand *)
Gate == Has("gate") /\ ~got /\ ((note # "none" /\ Has("gatenote")) \/ MayStand)
Look2 ==
  /\ pc = "look2" /\ UNCHANGED <<Ports, yes, shut, Env, undone, hurt, Call>>
  /\ IF MayStand /\ slot # "none"
     THEN IF slot = "ours" THEN rcpt' = TRUE /\ st' = "open" /\ pc' = "clear" /\ UNCHANGED <<goal, note, lied, stuck, asked>>
          ELSE End /\ UNCHANGED <<Rec, note, lied, stuck, asked>>                                        \* "uncertain"
     ELSE IF slot = "none"
     THEN IF ~Gate THEN pc' = "intent" /\ UNCHANGED <<goal, Rec, note, lied, stuck, asked>>
          ELSE IF MayStand THEN note' = "ended" /\ pc' = "close" /\ UNCHANGED <<goal, Rec, lied, stuck, asked>>
          ELSE Ask /\ UNCHANGED <<Rec, note, lied, stuck>>
     ELSE IF slot = "ours" /\ goal = "press" /\ st # "none" /\ Has("takeover") THEN rcpt' = TRUE /\ st' = "open" /\ pc' = "clear" /\ UNCHANGED <<goal, note, lied, stuck, asked>>
     ELSE End /\ stuck' = (stuck \/ (goal = "press" /\ slot = "ours" /\ st # "none")) /\ UNCHANGED <<Rec, note, lied, asked>>

(* the ending: the note stands already; then our own "/" goes, then "suspended" *)
Close ==
  /\ pc = "close" /\ st' = "suspending" /\ pc' = "closing" /\ UNCHANGED <<Ports, rcpt, note, yes, shut, goal, Env, Flags, Call>>
Closing ==
  /\ pc = "closing" /\ Delete
  /\ IF Ours \/ slot # "alt" THEN pc' = "closed" /\ UNCHANGED goal ELSE End
  /\ UNCHANGED <<Rec, note, yes, shut, Env, undone, lied, stuck, asked, Call>>
ClosedNow ==
  /\ pc = "closed" /\ st' = "suspended" /\ rcpt' = FALSE
  /\ half' = FALSE /\ UNCHANGED got
  /\ IF half THEN pc' = "look2" /\ UNCHANGED <<goal, lied, asked>>
     ELSE IF goal = "press" /\ App = "direct" /\ got THEN pc' = "look" /\ UNCHANGED <<goal, lied, asked>>
     ELSE IF App = "forward" /\ goal \in {"start", "press", "leave"} THEN pc' = "endyes" /\ UNCHANGED <<goal, lied, asked>>
     ELSE Ask /\ Closed(slot, mine)
  /\ UNCHANGED <<Ports, note, yes, shut, Env, undone, hurt, stuck>>

(* a pause: the look is part of the write, so what somebody did since the look above is seen *)
PauseDelete ==
  /\ pc = "delete" /\ UNCHANGED <<yes, shut, Env, undone, lied, stuck, asked, Call>>
  /\ IF slot # "ours" /\ ~Unproven /\ Has("race") THEN note' = "ended" /\ pc' = "close" /\ UNCHANGED <<Ports, Rec, goal, hurt>>
     ELSE IF Unproven THEN End /\ UNCHANGED <<Ports, Rec, note, hurt>>
     ELSE Delete /\ pc' = "paused" /\ UNCHANGED <<Rec, note, goal>>
Paused ==
  /\ pc = "paused" /\ st' = "suspended" /\ rcpt' = FALSE /\ half' = FALSE
  /\ IF half THEN pc' = "look2" /\ UNCHANGED <<goal, lied>> ELSE End /\ Closed(slot, mine)
  /\ UNCHANGED <<Ports, note, yes, shut, Env, undone, hurt, stuck, asked, got>>

(* opening: note what we are going to write, write it, look, receipt, take the stop note away *)
Intent ==
  /\ pc = "intent" /\ st' = "creating" /\ rcpt' = FALSE /\ pc' = "put" /\ UNCHANGED <<Ports, note, yes, shut, goal, Env, Flags, Call>>
Put ==
  /\ pc = "put" /\ UNCHANGED <<rcpt, note, yes, shut, Env, hurt, lied, stuck, asked, Call>>
  /\ \/ slot = "none" /\ slot' = "ours" /\ mine' = TRUE /\ undone' = (undone \/ shut) /\ pc' = "receipt" /\ UNCHANGED <<st, goal>>
     \/ slot # "none" /\ End /\ st' = "lost" /\ UNCHANGED <<Ports, undone>>
     \/ End /\ st' = (IF Has("refused") THEN "lost" ELSE st) /\ UNCHANGED <<Ports, undone>>             \* Tailscale refused it: nothing was written
Receipt ==
  /\ pc = "receipt" /\ UNCHANGED <<Ports, note, yes, shut, Env, Flags, Call>>
  /\ IF slot = "ours" THEN rcpt' = TRUE /\ st' = "open" /\ pc' = "clear" /\ UNCHANGED goal
     ELSE End /\ rcpt' = rcpt /\ st' = IF slot = "none" /\ ~Has("readback") THEN "lost" ELSE "creating"
Clear == pc = "clear" /\ note' = "none" /\ End /\ UNCHANGED <<Ports, Rec, yes, shut, Env, Flags, Call>>

(* removal: gozar stop, the end of a half stop, and forward's release *)
Remove ==
  /\ pc = "remove" /\ UNCHANGED <<Ports, rcpt, note, yes, shut, Env, undone, hurt, stuck, asked, Call>>
  /\ IF MayStand THEN st' = "releasing" /\ pc' = "removing" /\ UNCHANGED <<goal, lied>>
     ELSE st' = "none" /\ UNCHANGED lied /\ (IF App = "forward" /\ goal \in {"start", "press", "leave"} /\ note # "user" THEN pc' = "dropped" /\ UNCHANGED goal ELSE End)
Removing ==
  /\ pc = "removing" /\ Delete /\ UNCHANGED <<Rec, note, yes, shut, Env, undone, lied, stuck, asked, Call>>
  /\ IF Ours \/ slot # "alt" THEN pc' = "removed" /\ UNCHANGED goal ELSE End
Removed ==
  /\ pc = "removed" /\ st' = "none" /\ rcpt' = FALSE /\ UNCHANGED <<Ports, note, yes, shut, Env, undone, hurt, stuck, asked, Call>>
  /\ IF App = "forward" /\ note # "user" THEN pc' = "dropped" /\ UNCHANGED <<goal, lied>> ELSE End /\ Closed(slot, mine)

(* forward: whatever it held is released first; the release refuses while the ending is unknown to forward *)
Drop ==
  /\ pc = "drop" /\ UNCHANGED <<Ports, yes, shut, goal, Env, Flags, Call>>
  /\ IF st = "none" THEN pc' = "dropped" /\ UNCHANGED <<Rec, note>>
     ELSE IF ~Has("forward") THEN pc' = "remove" /\ UNCHANGED <<Rec, note>>
     ELSE IF note = "ended" THEN pc' = (IF MayStand THEN "close" ELSE "endyes") /\ UNCHANGED <<Rec, note>>
     ELSE IF Ended THEN note' = "ended" /\ pc' = "close" /\ UNCHANGED Rec
     ELSE IF MayStand THEN st' = "releasing" /\ pc' = "keepdelete" /\ UNCHANGED <<rcpt, note>>
     ELSE pc' = "remove" /\ UNCHANGED <<Rec, note>>
KeepDelete ==
  /\ pc = "keepdelete" /\ UNCHANGED <<Rec, yes, shut, Env, undone, lied, stuck, asked, Call>>
  /\ IF slot # "ours" /\ ~Unproven /\ Has("race") THEN note' = "ended" /\ pc' = "close" /\ UNCHANGED <<Ports, goal, hurt>>
     ELSE IF Unproven THEN End /\ UNCHANGED <<Ports, note, hurt>>
     ELSE UNCHANGED goal /\ Delete /\ pc' = "removed" /\ UNCHANGED note
EndYes == pc = "endyes" /\ yes' = "ended" /\ pc' = "remove" /\ UNCHANGED <<Ports, Rec, note, shut, goal, Env, Flags, Call>>
Dropped ==
  /\ pc = "dropped" /\ note' = (IF note = "ended" THEN "none" ELSE note) /\ UNCHANGED <<Ports, Rec, Env, Flags, Call>>
  /\ (IF goal = "press" THEN yes' = "ok" /\ shut' = FALSE ELSE UNCHANGED <<yes, shut>>)      \* forward asks when nothing is left of the old route
  /\ IF goal = "leave" \/ yes' # "ok" \/ note = "user" THEN End ELSE pc' = "look" /\ UNCHANGED goal

(* ---- the world ---- *)
(* A rule that a person put there and took away again after our look saw "/" empty ends nothing of ours. *)
SeenGone == pc \in {"look2", "intent", "put", "paused", "closed", "removed", "dropped"}
Ending == shut \/ mine \/ (rcpt /\ ~SeenGone)
Person == /\ left > 0 /\ left' = left - 1 /\ UNCHANGED <<Rec, note, yes, goal, pc, kills, Flags, Call>>
  /\ \/ slot = "ours" /\ slot' = "none" /\ mine' = FALSE /\ shut' = Ending         \* tailscale funnel --https=PORT off
     \/ slot = "ours" /\ slot' = "alt" /\ shut' = Ending /\ UNCHANGED mine         \* made private
     \/ slot = "ours" /\ slot' = "theirs" /\ mine' = FALSE /\ shut' = Ending
     \/ slot = "theirs" /\ slot' = "none" /\ UNCHANGED <<mine, shut>>
     \/ slot = "alt" /\ slot' \in {"ours", "none"} /\ mine' = (mine /\ slot' = "ours") /\ shut' = (IF slot' = "ours" THEN FALSE ELSE shut)
     \/ slot = "none" /\ slot' \in {"ours", "alt"} /\ mine' = FALSE /\ shut' = (IF slot' = "ours" THEN FALSE ELSE shut)
Kill == pc # "idle" /\ kills > 0 /\ kills' = kills - 1 /\ End /\ UNCHANGED <<Ports, Rec, note, yes, shut, left, Flags, Call>>
Next == Enter \/ Look \/ Half \/ Look2 \/ Close \/ Closing \/ ClosedNow \/ PauseDelete \/ Paused \/ Intent \/ Put \/ Receipt \/ Clear \/ Remove \/ Removing
        \/ Removed \/ Drop \/ KeepDelete \/ EndYes \/ Dropped \/ Person \/ Kill
Spec == Init /\ [][Next]_vars

NotUndone == ~undone      \* what a person closed is not opened again without a new yes
HandsOff == ~hurt         \* a rule that we can't prove to be ours is not removed
TrueWord == ~lied         \* "closed" is said only when nothing that we wrote still stands
PressOpens == ~stuck      \* a new yes for exactly this address opens it
NoNeedless == ~asked      \* without a kill, and with nobody at the port, nobody is asked
Reaches == ~(st = "open" /\ slot = "ours" /\ left = 0 /\ kills = 0)   \* must be false: else the model never gets anywhere
=============================================================================
