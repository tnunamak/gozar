// When a published address that fails a re-check is withdrawn.
//
// A re-check that got no usable answer says nothing about the address: one lost packet looks the same as a dead relay. So the
// address stays published while the route's controller looks again a few times, quickly, and only repeated failure withdraws it.
// (HAProxy does the same with `fall` and `fastinter`; Route 53 and AWS load balancers also count consecutive failures.) A check that
// was answered, but not by this app, withdraws the address at once: visitors would reach something else.
//
// The proof that is kept is the old one, with the time it was taken. Only its end moves, once: to just after the latest withdrawal. A
// relay that is looked at every minute has an old proof when it fails, and a proof past its end reads as a route that is over.

/** The pauses before the second, third and fourth look, in awake time. */
export const RECHECK_PAUSES_MS = Object.freeze([1_000, 2_000, 4_000]);
/** The longest an address stays published after its first failed re-check: the three pauses, and three checks of at most 5 s each. */
export const WITHDRAW_WITHIN_MS = 22_000;
// The controller withdraws on its next tick (1 s at most) after the bound. The proof ends a little later, for a controller that hangs.
const END_AFTER_MS = 3_000;

// The reasons (proof-failure.mjs) that mean "no usable answer".
const NO_ANSWER = new Set(['TIMEOUT', 'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT', 'ENETDOWN', 'ENETUNREACH', 'EHOSTDOWN',
  'EHOSTUNREACH', 'HOST_UNREACHABLE', 'EADDRNOTAVAIL', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
  // The relay answered for itself: it cannot reach the tunnel now, or asks to slow down. A 500 is an app's own error, and this app's gate
  // never gives it to a check, so it may be someone else's app.
  'HTTP_429', 'HTTP_502', 'HTTP_503', 'HTTP_504',
  // This app answered, but its timed stream came late or was cut off.
  'FRAMES_BUFFERED', 'STREAM_INCOMPLETE',
  // The check itself could not be done or recorded on this computer: the saved settings could not be read, or the disk is full.
  'SETTINGS_UNREADABLE', 'ENOSPC', 'EDQUOT']);

/** Did this failed check leave open whether the address still leads to this app? */
export const inconclusive = failure => failure?.step === 'name-server' ? failure.reason !== 'DNS_PRIVATE_ADDRESS' : NO_ANSWER.has(failure?.reason);

/** Counts the failed re-checks of one published address. Every `awake` is the controller's awake time (lease-clock.mjs). */
export function proofPatience() {
  let since = null, due = null, looks = 0;
  const reset = () => { since = null; due = null; looks = 0; };
  return {
    reset,
    /** True from the first inconclusive failure until a check passes or the address is withdrawn. */
    get waiting() { return since !== null; },
    /** A re-check failed. True: keep the address, another look is planned. False: withdraw it now. */
    failed(failure, awake) {
      if (!inconclusive(failure) || looks >= RECHECK_PAUSES_MS.length || (since !== null && awake - since >= WITHDRAW_WITHIN_MS)) { reset(); return false; }
      since ??= awake;
      due = awake + RECHECK_PAUSES_MS[looks++];
      return true;
    },
    /** How long from `awake` the kept proof may still count. */
    validFor: awake => since === null ? 0 : Math.max(0, since + WITHDRAW_WITHIN_MS + END_AFTER_MS - awake),
    /**
     * What is due now: 'check' (once per planned look), 'withdraw' (the bound has passed, even if a check still hangs) or null.
     * `busy`: a check is still ending. A look asked for now would only join it, so the planned look waits for the next tick.
     */
    tick(awake, busy = false) {
      if (since === null) return null;
      if (awake - since >= WITHDRAW_WITHIN_MS) { reset(); return 'withdraw'; }
      if (due === null || awake < due || busy) return null;
      due = null;
      return 'check';
    },
  };
}
