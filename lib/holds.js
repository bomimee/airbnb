// Payment holds (PLAN P1-4). A new booking is `pending`: it keeps its nights
// from other guests for HOLD_MINUTES while the guest pays, then lapses unless a
// payment confirmed it. One guest holds at most MAX_HOLDS_PER_GUEST stays at a
// time; a new request releases their oldest holds, so one account cannot hold
// the whole calendar. While PayPal may still be taking a payment for one of
// them, a request for another stay is refused instead (#152). Settings: change
// them here.
export const HOLD_MINUTES = 15;
export const MAX_HOLDS_PER_GUEST = 1;
// A PayPal order is made only for a hold with at least this much time left,
// so the guest has time to approve it in the PayPal window (P3-3, #42).
// Asking for the same stay again replaces a hold closer to its end.
export const MIN_MINUTES_LEFT_TO_PAY = 3;

// Hold abuse (PLAN P1-8, owner default 🔶 D9):
// A guest asking again for nights of one of their own holds that is live or
// ended less than REHOLD_WINDOW_MINUTES ago gets that hold's end time: asking
// again (other guests, other dates) never makes a hold last longer. Once that
// end has passed, those nights are refused to them until the window is over.
export const REHOLD_WINDOW_MINUTES = 30;
// ...except once per run of holds: when less than MIN_MINUTES_LEFT_TO_PAY is
// left, the new hold gets this long, so a guest who came back late can still
// pay (P3-3).
export const HOLD_EXTENSION_MINUTES = 10;
// Holds one account may start in an hour (asking again for the same live hold
// does not count).
export const MAX_HOLDS_PER_HOUR = 10;
// Accounts made from one IP address in an hour (sign-up and first Google sign-in).
export const MAX_SIGNUPS_PER_IP_PER_HOUR = 5;

// What the new hold of a guest gets, given their recent holds on the same
// nights of the same villa. Each night they cover is held until the latest of
// those holds on it ends. `previous` is null when there are none, else
//   secondsLeft          until the earliest of the nights' ends (≤ 0: ended),
//   latestEndSecondsLeft until the latest of them (once the window after it
//                        is over, every night is free for this guest again),
//   extended             whether any of the holds used the one extension.
// Returns
//   { minutes, extended }               a fresh hold, or the one extension;
//   { inherit: true, extended }         the earliest end time;
//   { ended: true, retryAfterSeconds }  refused until the window is over.
export const nextHoldTerms = (previous) => {
  if (!previous) return { minutes: HOLD_MINUTES, extended: false };
  if (previous.secondsLeft <= 0) {
    const latestEnd = Math.max(previous.secondsLeft, previous.latestEndSecondsLeft ?? previous.secondsLeft);
    return { ended: true, retryAfterSeconds: Math.max(1, Math.ceil(REHOLD_WINDOW_MINUTES * 60 + latestEnd)) };
  }
  if (previous.secondsLeft < MIN_MINUTES_LEFT_TO_PAY * 60 && !previous.extended) {
    return { minutes: HOLD_EXTENSION_MINUTES, extended: true };
  }
  return { inherit: true, extended: previous.extended };
};
