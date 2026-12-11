// Payment holds (PLAN P1-4). A new booking is `pending`: it keeps its nights
// from other guests for HOLD_MINUTES while the guest pays, then lapses unless a
// payment confirmed it. One guest holds at most MAX_HOLDS_PER_GUEST stays at a
// time; a new request releases their oldest holds, so one account cannot hold
// the whole calendar. Settings: change them here.
export const HOLD_MINUTES = 15;
export const MAX_HOLDS_PER_GUEST = 1;
// A PayPal order is made only for a hold with at least this much time left,
// so the guest has time to approve it in the PayPal window (P3-3, #42).
// Asking for the same stay again replaces a hold closer to its end.
export const MIN_MINUTES_LEFT_TO_PAY = 3;
