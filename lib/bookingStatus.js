// A booking's status and the changes it may make (PLAN P3-4):
//
//   pending ──> confirmed ──> completed
//      │            │
//      └──────> cancelled <──┘
//
// pending is a payment hold (P1-4); confirmed, paid; completed, the stay has
// ended; cancelled, released or cancelled. completed and cancelled are final.
// The database refuses any other change and records every change, with who
// made it and why, in booking_events (019, record_booking_status);
// tests/booking-status.test.js checks that the two tables agree.

export const BOOKING_STATUSES = ["pending", "confirmed", "completed", "cancelled"];

export const BOOKING_TRANSITIONS = Object.freeze({
  pending: Object.freeze(["confirmed", "cancelled"]),
  confirmed: Object.freeze(["completed", "cancelled"]),
  completed: Object.freeze([]),
  cancelled: Object.freeze([]),
});

export const canChangeStatus = (from, to) => (BOOKING_TRANSITIONS[from] ?? []).includes(to);

// Who changed a status, as booking_events.actor: a signed-in person
// ("guest:12", "host:3", "admin:1"), the server on its own ("system"), or
// PayPal's answer about a payment ("paypal"). "unknown" in the table means a
// change the code did not name.
export const actorOf = (user) => `${user.role}:${user.id}`;
export const SYSTEM_ACTOR = "system";
export const PAYPAL_ACTOR = "paypal";

// Why, as booking_events.reason.
export const STATUS_REASONS = Object.freeze({
  holdCreated: "hold_created",
  holdLapsed: "hold_lapsed",
  holdReplaced: "hold_replaced",
  holdLimit: "hold_limit",
  channelBlock: "channel_block",
  paid: "payment_captured",
  released: "released",
  cancelled: "cancelled",
  stayEnded: "stay_ended",
});
