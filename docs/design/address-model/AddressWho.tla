----------------------------- MODULE AddressWho -----------------------------
(* Who closed a public address? "Ended outside" in ../durable-routes.md, one step for each write. README.md names the code of each step.
     slot  what stands at "/": nothing, our exact rule, our rule with the switch turned to private, or another program
     mine  Gozar wrote what stands there; FALSE: a person did, by hand
     st    our record: "none", "creating" (we note that we are going to write), "open", "suspending", "suspended", "releasing", "lost",
           "moved" (address_changed: our rule may stand under the computer's old name)
     named the computer has the name that our record was written under. slot is always what stands under the name of the record
     here  Tailscale is signed in to the account that our record was written under. It keeps the rules of each account apart: slot is what
           stands in ours, and it is public only while ours is signed in
     rcpt  the record has the receipt: the rule was seen after our write
     note  the stop note: "ended" (outside, or in doubt) or "user" (gozar stop)
     yes   the approval that `forward` keeps for itself: "ok" or "ended"
     shut  the person's last word: closed
     noted the record names its account. The record of an earlier version doesn't, until a good look notes it; seen: such a look has been
     got   this call has spent a new approval; half: this start finishes a pause that was cut off
   Between two steps a person can do something to the port, and a kill can end the call. ensureRoute looks twice, and between the two looks it
   can finish a pause that was cut off: each is a step of its own, for a person can close the address between any two of them. Calls don't
   overlap: they hold one lock. Left out: Tailscale away (nothing is written then), an unknown outcome of a write other than after an error
   answer, hand-back, adoption, the private address, two routes. *)
EXTENDS Integers
CONSTANTS App,        \* "direct": ensureRoute, suspendRoute, stopRoute. "forward": forward, which keeps a yes of its own
          Without,    \* the one rule that is left out, or "nothing"
          Outside,    \* how often somebody does something to the port
          Kills,
          Renames,    \* how often the computer gets another name, or its old one back
          Switches,   \* how often Tailscale is switched to another account, or back
          Old         \* did an earlier version make the route? "no", "yes", or "seen": yes, and nobody switches before a good look
VARIABLES slot, mine, st, rcpt, note, yes, shut, goal, pc, left, kills, named, renames, here, switches, undone, hurt, lied, stuck, asked, got, half, noted, seen
vars == <<slot, mine, st, rcpt, note, yes, shut, goal, pc, left, kills, named, renames, here, switches, undone, hurt, lied, stuck, asked, got, half, noted, seen>>
Has(r) == Without # r
Init == /\ slot = "none" /\ mine = FALSE /\ st = "none" /\ rcpt = FALSE /\ note = "none" /\ yes = "ended" /\ shut = TRUE
        /\ goal = "none" /\ pc = "idle" /\ left = Outside /\ kills = Kills /\ named = TRUE /\ renames = Renames
        /\ here = TRUE /\ switches = Switches
        /\ undone = FALSE /\ hurt = FALSE /\ lied = FALSE /\ stuck = FALSE /\ asked = FALSE /\ got = FALSE /\ half = FALSE
        /\ noted = TRUE /\ seen = TRUE

MayStand == st \in {"creating", "open", "suspending", "releasing"} \/ (st = "moved" /\ Has("rename"))
Seen == IF here THEN slot ELSE "none"                                 \* without the rule "account" a look can't tell the accounts apart
Unproven == Seen = "alt" /\ ~rcpt                                      \* our "/" with another switch, and only the note that we began
Gone == Seen # "ours" /\ ~Unproven /\ (named \/ Has("rename"))       \* the look reads under the name of the record
Ended == /\ MayStand /\ Gone
         /\ (rcpt \/ Has("begun")) /\ (st # "creating" \/ Has("creating")) /\ (st # "suspending" \/ Has("suspending"))
Ports == <<slot, mine>>
Rec == <<st, rcpt>>
Flags == <<undone, hurt, lied, stuck, asked>>
Env == <<left, kills, named, renames, here, switches>>
Call == <<got, half>>

(* The end of a call, and what it says *)
End == goal' = "none" /\ pc' = "idle"
Closed(s, m) == lied' = (lied \/ (m /\ s \in {"ours", "alt"}))         \* it says "closed", and what we wrote still stands
Needless == left = Outside /\ kills = Kills /\ switches = Switches /\ note = "ended" /\ goal # "press"
Ask == End /\ asked' = (asked \/ Needless)

Ours == Seen = "ours" \/ (Seen = "alt" /\ (rcpt \/ ~Has("exact")))
Delete == IF Ours THEN /\ slot' = "none" /\ mine' = FALSE /\ hurt' = (hurt \/ (~mine /\ ~rcpt /\ slot = "alt"))
          ELSE UNCHANGED <<Ports, hurt>>

(* ---- the entrances ---- *)
Begin(g) == pc = "idle" /\ goal' = g
Start == Begin("start") /\ pc' = (IF App = "direct" THEN "look" ELSE "drop") /\ UNCHANGED <<yes, shut, note>>
Press == Begin("press") /\ pc' = (IF App = "direct" THEN "look" ELSE "drop") /\ UNCHANGED <<yes, shut, note>>
Pause == App = "direct" /\ MayStand /\ note # "user" /\ st # "releasing" /\ Begin("pause") /\ pc' = "look" /\ UNCHANGED <<yes, shut, note>>
Stop == Begin("stop") /\ st # "none" /\ note' = "user" /\ shut' = TRUE /\ pc' = "remove" /\ UNCHANGED yes
Leave == App = "forward" /\ st # "none" /\ Begin("leave") /\ pc' = "drop" /\ UNCHANGED <<yes, shut, note>>   \* forward's stop, settle, close
Dismiss == App = "forward" /\ st = "releasing" /\ note # "user" /\ Begin("dismiss") /\ pc' = "dismiss" /\ UNCHANGED <<yes, shut, note>>
Enter == (Start \/ Press \/ Pause \/ Stop \/ Leave \/ Dismiss) /\ UNCHANGED <<Ports, Rec, Env, Flags, Call>>

(* Another account is signed in: the look says so, and the call ends there. Nothing is written but "releasing", and the route stays listed. *)
(* A record that names no account: the computer has another name there, and Tailscale says whether an account that it still has could have ours *)
Guess == Without \notin {"guess", "before"}
Away == ~here /\ Has("account") /\ st # "none" /\ (noted \/ Guess)
At(p) == pc = p /\ ~Away
Looking == pc \in {"look", "half", "look2", "delete", "closing", "refused", "receipt", "removing", "keepdelete"} \/ (pc = "drop" /\ MayStand)
SayAway == Away /\ Looking /\ End /\ st' = (IF pc = "drop" THEN "releasing" ELSE st) /\ UNCHANGED <<Ports, rcpt, note, yes, shut, Env, Flags, Call>>

(* ---- ensureRoute and suspendRoute: the look ---- *)
Dead == note = "ended" /\ st = "none"                                 \* a note whose route is gone says nothing any more
Finish == /\ MayStand /\ note # "none"                                \* a closing that was begun is finished first, also before a press
          /\ (rcpt \/ Has("finish")) /\ (note # "user" \/ Has("userfinish"))
Fresh == /\ At("look") /\ st = "none" /\ ~(named /\ here) /\ named' = TRUE /\ here' = TRUE /\ slot' = "none" /\ mine' = FALSE        \* a new route is written under the name and the account of today
         /\ UNCHANGED <<Rec, note, yes, shut, goal, pc, left, kills, renames, switches, Flags, Call>>
Moved == ~named \/ st = "moved"                                       \* a start and a pause can't go on: the address is another one
Look ==
  /\ At("look") /\ (st = "none" => named /\ here) /\ UNCHANGED <<Ports, yes, Env, undone, hurt>> /\ half' = FALSE
  /\ shut' = (shut /\ goal # "press")     \* a press counts from the look: before it, nobody can tell which came first
  /\ got' = ((note # "none" /\ goal = "press") \/ st = "none")
  /\ LET keep == UNCHANGED <<Rec, note, lied, stuck, asked>>
     IN CASE Dead -> note' = "none" /\ UNCHANGED <<Rec, goal, pc, lied, stuck, asked>>
          [] Finish -> pc' = "close" /\ UNCHANGED goal /\ keep
          [] ~Dead /\ ~Finish /\ note # "none" /\ goal # "press" -> Ask /\ Closed(slot, mine) /\ UNCHANGED <<Rec, note, stuck>>
          [] ~Finish /\ Moved /\ (note = "none" \/ goal = "press") ->                                       \* only "moved" is saved, and only when our rule may stand
               End /\ st' = (IF MayStand /\ goal # "pause" THEN "moved" ELSE st) /\ UNCHANGED <<rcpt, note, lied, stuck, asked>>
          [] note = "none" /\ ~Moved /\ Ended -> note' = "ended" /\ pc' = "close" /\ UNCHANGED <<Rec, goal, lied, stuck, asked>>
          [] ~Finish /\ ~Moved /\ MayStand /\ ((note = "none" /\ ~Ended) \/ (note # "none" /\ goal = "press")) ->
               IF Unproven THEN End /\ UNCHANGED <<Rec, note, lied, stuck, asked>>                       \* "uncertain"
               ELSE IF goal = "pause" THEN st' = "suspending" /\ pc' = "delete" /\ UNCHANGED <<rcpt, goal, note, lied, stuck, asked>>
               ELSE /\ pc' \in (IF st = "suspending" THEN {"half", "look2"} ELSE {"look2"})              \* a pause with a debt goes on
                    /\ UNCHANGED goal /\ keep
          [] OTHER -> IF st = "none" /\ goal # "press" /\ App = "direct" THEN End /\ keep              \* no route, no yes
                      ELSE pc' = "look2" /\ UNCHANGED goal /\ keep

(* a start finishes a pause that was cut off. What somebody did since the look above is seen, noted and closed, and the start goes on *)
Half ==
  /\ At("half") /\ half' = TRUE /\ UNCHANGED <<yes, shut, Env, undone, lied, stuck, asked, got, goal>>
  /\ IF ~named THEN pc' = "look2" /\ UNCHANGED <<Ports, Rec, note, hurt>>
     ELSE IF slot # "ours" /\ ~Unproven /\ Has("race") THEN note' = "ended" /\ pc' = "close" /\ UNCHANGED <<Ports, Rec, hurt>>
     ELSE IF Unproven THEN pc' = "look2" /\ UNCHANGED <<Ports, Rec, note, hurt>>
     ELSE Delete /\ pc' = "paused" /\ UNCHANGED <<Rec, note>>

(* the second look, and the gate in front of the only step that opens an address again: without a new approval our own record must say that
   we took the rule down, and no note may stand *)
Gate == Has("gate") /\ ~got /\ ((note # "none" /\ Has("gatenote")) \/ MayStand)
Look2 ==
  /\ At("look2") /\ UNCHANGED <<Ports, yes, shut, Env, undone, hurt, Call>>
  /\ IF ~named THEN End /\ st' = (IF MayStand THEN "moved" ELSE st) /\ UNCHANGED <<rcpt, note, lied, stuck, asked>>
     ELSE IF MayStand /\ slot # "none"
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
  /\ At("closing") /\ Delete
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
  /\ At("delete") /\ UNCHANGED <<yes, shut, Env, undone, lied, stuck, asked, Call>>
  /\ IF ~named THEN End /\ UNCHANGED <<Ports, Rec, note, hurt>>
     ELSE IF slot # "ours" /\ ~Unproven /\ Has("race") THEN note' = "ended" /\ pc' = "close" /\ UNCHANGED <<Ports, Rec, goal, hurt>>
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
  /\ \/ ~(named /\ here) /\ End /\ st' = "lost" /\ UNCHANGED <<Ports, undone>>
     \/ ~here /\ pc' = "receipt" /\ UNCHANGED <<st, goal, Ports, undone>>                                \* switched between the read and the write, and both lists were the same: it went to the other account
     \/ named /\ here /\ slot = "none" /\ slot' = "ours" /\ mine' = TRUE /\ undone' = (undone \/ shut) /\ pc' = "receipt" /\ UNCHANGED <<st, goal>>
     \/ named /\ here /\ slot # "none" /\ End /\ st' = "lost" /\ UNCHANGED <<Ports, undone>>
     \/ named /\ pc' = "refused" /\ UNCHANGED <<st, goal, Ports, undone>>                                \* an error answer: nothing was written
(* the look after an error answer: the rules are as before, or somebody changed them and nobody can tell *)
Refused ==
  /\ At("refused") /\ End /\ UNCHANGED <<Ports, rcpt, note, yes, shut, Env, Flags, Call>>
  /\ \/ slot = "none" /\ st' = (IF Has("refused") THEN "lost" ELSE st)
     \/ left < Outside /\ st' = st
Receipt ==
  /\ At("receipt") /\ UNCHANGED <<Ports, note, yes, shut, Env, Flags, Call>>
  /\ IF ~named THEN End /\ st' = "moved" /\ rcpt' = rcpt
     ELSE IF slot = "ours" THEN rcpt' = TRUE /\ st' = "open" /\ pc' = "clear" /\ UNCHANGED goal
     ELSE End /\ rcpt' = rcpt /\ st' = IF slot = "none" /\ ~Has("readback") THEN "lost" ELSE "creating"
Clear == pc = "clear" /\ note' = "none" /\ End /\ UNCHANGED <<Ports, Rec, yes, shut, Env, Flags, Call>>

(* removal: gozar stop, the end of a half stop, and forward's release *)
Remove ==
  /\ pc = "remove" /\ UNCHANGED <<Ports, rcpt, note, yes, shut, Env, undone, hurt, stuck, asked, Call>>
  /\ IF MayStand \/ st = "moved" THEN st' = "releasing" /\ pc' = "removing" /\ UNCHANGED <<goal, lied>>
     ELSE st' = "none" /\ UNCHANGED lied /\ (IF App = "forward" /\ goal \in {"start", "press", "leave"} /\ note # "user" THEN pc' = "dropped" /\ UNCHANGED goal ELSE End)
Removing ==
  /\ At("removing") /\ Delete /\ UNCHANGED <<Rec, note, yes, shut, Env, undone, lied, stuck, asked, Call>>
  /\ IF Ours \/ slot # "alt" THEN pc' = "removed" /\ UNCHANGED goal ELSE End
Removed ==
  /\ pc = "removed" /\ st' = "none" /\ rcpt' = FALSE /\ UNCHANGED <<Ports, note, yes, shut, Env, undone, hurt, stuck, asked, Call>>
  /\ IF App = "forward" /\ note # "user" THEN pc' = "dropped" /\ UNCHANGED <<goal, lied>> ELSE End /\ Closed(slot, mine)

(* forward: whatever it held is released first; the release refuses while the ending is unknown to forward *)
Drop ==
  /\ pc = "drop" /\ (~Away \/ ~MayStand) /\ UNCHANGED <<Ports, yes, shut, goal, Env, Flags, Call>>
  /\ IF st = "none" THEN pc' = "dropped" /\ UNCHANGED <<Rec, note>>
     ELSE IF ~Has("forward") THEN pc' = "remove" /\ UNCHANGED <<Rec, note>>
     ELSE IF note = "ended" THEN pc' = (IF MayStand THEN "close" ELSE "endyes") /\ UNCHANGED <<Rec, note>>
     ELSE IF Ended THEN note' = "ended" /\ pc' = "close" /\ UNCHANGED Rec
     ELSE IF MayStand \/ st = "moved" THEN st' = "releasing" /\ pc' = (IF st = "moved" /\ ~Has("rename") THEN "removing" ELSE "keepdelete") /\ UNCHANGED <<rcpt, note>>
     ELSE pc' = "remove" /\ UNCHANGED <<Rec, note>>
KeepDelete ==
  /\ At("keepdelete") /\ UNCHANGED <<Rec, yes, shut, Env, undone, lied, stuck, asked, Call>>
  /\ IF Gone /\ Has("race") THEN note' = "ended" /\ pc' = "close" /\ UNCHANGED <<Ports, goal, hurt>>
     ELSE IF Unproven THEN End /\ UNCHANGED <<Ports, note, hurt>>
     ELSE UNCHANGED goal /\ Delete /\ pc' = "removed" /\ UNCHANGED note
EndYes == /\ pc = "endyes" /\ yes' = "ended" /\ pc' = "remove" /\ asked' = (asked \/ Needless)
          /\ UNCHANGED <<Ports, Rec, note, shut, goal, Env, undone, hurt, lied, stuck, Call>>
Dropped ==
  /\ pc = "dropped" /\ note' = (IF note = "ended" THEN "none" ELSE note) /\ UNCHANGED <<Ports, Rec, Env, Flags, Call>>
  /\ (IF goal = "press" THEN yes' = "ok" /\ shut' = FALSE ELSE UNCHANGED <<yes, shut>>)      \* forward asks when nothing is left of the old route
  /\ IF goal = "leave" \/ yes' # "ok" \/ note = "user" THEN End ELSE pc' = "look" /\ UNCHANGED goal

(* dismiss: the app gives up a leftover that Gozar can't clear, and the rule stays where it is. Nobody can tell any more what becomes of it, so
   the note comes first and the call is refused; the app ends its yes, and only then the record goes *)
DismissAsk ==
  /\ pc = "dismiss" /\ UNCHANGED <<Ports, yes, shut, Env, Flags, Call>>
  /\ IF Has("dismiss") THEN note' = "ended" /\ pc' = "dismissyes" /\ UNCHANGED <<Rec, goal>>
     ELSE End /\ st' = "none" /\ rcpt' = FALSE /\ note' = "none"
DismissYes == pc = "dismissyes" /\ yes' = "ended" /\ pc' = "dismissed" /\ UNCHANGED <<Ports, Rec, note, shut, goal, Env, Flags, Call>>
Dismissed == /\ pc = "dismissed" /\ End /\ st' = "none" /\ rcpt' = FALSE /\ note' = "none"
             /\ mine' = FALSE                                             \* given up: from here on the rule is nobody's, like one that a person wrote
             /\ UNCHANGED <<slot, yes, shut, Env, Flags, Call>>

(* ---- the world ---- *)
(* A rule that a person put there and took away again after our look saw "/" empty ends nothing of ours. *)
SeenGone == pc \in {"look2", "intent", "put", "refused", "paused", "closed", "removed", "dropped"}
Ending == shut \/ mine \/ (rcpt /\ ~SeenGone)
Person == /\ here /\ left > 0 /\ left' = left - 1 /\ UNCHANGED <<Rec, note, yes, goal, pc, kills, named, renames, here, switches, Flags, Call>>
  /\ \/ slot = "ours" /\ slot' = "none" /\ mine' = FALSE /\ shut' = Ending         \* tailscale funnel --https=PORT off
     \/ slot = "ours" /\ slot' = "alt" /\ shut' = Ending /\ UNCHANGED mine         \* made private
     \/ slot = "ours" /\ slot' = "theirs" /\ mine' = FALSE /\ shut' = Ending
     \/ slot = "theirs" /\ slot' = "none" /\ UNCHANGED <<mine, shut>>
     \/ slot = "alt" /\ slot' \in {"ours", "none"} /\ mine' = (mine /\ slot' = "ours") /\ shut' = (IF slot' = "ours" THEN FALSE ELSE shut)
     \/ slot = "none" /\ slot' \in {"ours", "alt"} /\ mine' = FALSE /\ shut' = (IF slot' = "ours" THEN FALSE ELSE shut)
Kill == pc # "idle" /\ kills > 0 /\ kills' = kills - 1 /\ End /\ UNCHANGED <<Ports, Rec, note, yes, shut, left, named, renames, here, switches, Flags, Call>>
Rename == st # "none" /\ renames > 0 /\ renames' = renames - 1 /\ named' = ~named /\ UNCHANGED <<Ports, Rec, note, yes, shut, goal, pc, left, kills, here, switches, Flags, Call>>
Switch == st # "none" /\ (Old = "seen" => seen) /\ switches > 0 /\ switches' = switches - 1 /\ here' = ~here /\ UNCHANGED <<Ports, Rec, note, yes, shut, goal, pc, left, kills, named, renames, Flags, Call>>
(* gozar allow: the person's own word, typed in a terminal. It takes the note away and looks at nothing. *)
Allow == pc = "idle" /\ note # "none" /\ note' = "none" /\ shut' = FALSE /\ UNCHANGED <<Ports, Rec, yes, goal, pc, Env, Flags, Call>>
Step == Enter \/ SayAway \/ Fresh \/ Look \/ Half \/ Look2 \/ Close \/ Closing \/ ClosedNow \/ PauseDelete \/ Paused \/ Intent \/ Put \/ Refused \/ Receipt \/ Clear \/ Remove \/ Removing
        \/ Removed \/ Drop \/ KeepDelete \/ EndYes \/ Dropped \/ DismissAsk \/ DismissYes \/ Dismissed \/ Person \/ Kill \/ Rename \/ Switch \/ Allow
(* Every look at the status that finds our exact rule notes the account. The version before noted it only in ensureRoute, which forward
   doesn't call for a route that stands *)
Status == /\ here /\ named /\ slot = "ours" /\ rcpt /\ ~seen /\ seen' = TRUE /\ noted' = Has("before")
          /\ UNCHANGED <<Ports, Rec, note, yes, shut, goal, pc, Env, Flags, Call>>
Next == \/ Status
        \/ Step /\ IF pc = "intent" /\ pc' = "put" THEN noted' = (Old = "no" \/ st # "none") /\ seen' = noted' ELSE UNCHANGED <<noted, seen>>
Spec == Init /\ [][Next]_vars

NotUndone == ~undone      \* what a person closed is not opened again without a new yes
HandsOff == ~hurt         \* a rule that we can't prove to be ours is not removed
TrueWord == ~lied         \* "closed" is said only when nothing that we wrote still stands
Listed == ~(st = "none" /\ mine /\ slot \in {"ours", "alt"})   \* while a rule that we wrote may stand, in whichever account, the route is listed
PressOpens == ~stuck      \* a new yes for exactly this address opens it
NoNeedless == ~asked      \* without a kill, and with nobody at the port, nobody is asked
Reaches == ~(st = "open" /\ slot = "ours" /\ left = 0 /\ kills = 0)   \* must be false: else the model never gets anywhere
=============================================================================
