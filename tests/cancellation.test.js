// PLAN P3-1: cancelling a booking, as pure functions (lib/cancellation.js):
// who may cancel when, and how much comes back.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_CANCELLATION_POLICY as D3,
  GUEST_CANCEL_DAYS_BEFORE,
  LEGACY_CANCELLATION_POLICY as LEGACY,
  cancellationOutcome,
  cancellationPolicyError,
  cancellationPolicyFor,
  policyRefund,
  readCancellationPolicy,
  refundOf,
  refundRateFor,
} from "../lib/cancellation.js";
import { addDays, nightsBetween } from "../lib/dates.js";

test("D3: everything back 14 or more days before check-in, half 7 to 13 days, nothing later", () => {
  assert.deepEqual(
    [30, 14, 13, 8, 7, 6, 1, 0, -1].map((days) => refundRateFor(days, D3)),
    [1, 1, 0.5, 0.5, 0.5, 0, 0, 0, 0],
  );
});

test("a booking from before P3-1 keeps the tiers it was made under: more than 7 days all, 2 to 7 half", () => {
  assert.equal(readCancellationPolicy(null, { legacy: true }), LEGACY);
  assert.deepEqual([30, 8, 7, 2, 1, 0].map((days) => refundRateFor(days, LEGACY)), [1, 1, 0.5, 0.5, 0, 0]);
  for (let days = -1; days <= 30; days++) {
    assert.ok(refundRateFor(days, LEGACY) >= refundRateFor(days, D3), `${days} days: never less than D3`);
  }
  assert.throws(() => readCancellationPolicy(null), /Invalid cancellation policy/, "a villa always has one");
  assert.throws(
    () => readCancellationPolicy({ tiers: [{ daysBefore: 0, refundRate: 1 }] }, { legacy: true }),
    /Invalid cancellation policy/,
    "a stored policy that is not one is an error, not the legacy one",
  );
  assert.equal(readCancellationPolicy(D3), D3);
});

test("a policy: up to 4 tiers of whole days (1-365) and whole percents above 0, days falling, refunds never rising", () => {
  for (const policy of [
    D3,
    LEGACY,
    { tiers: [] },
    { tiers: [{ daysBefore: 365, refundRate: 0.01 }] },
    { tiers: [{ daysBefore: 30, refundRate: 1 }, { daysBefore: 20, refundRate: 1 }, { daysBefore: 10, refundRate: 0.29 }, { daysBefore: 1, refundRate: 0.1 }] },
  ]) {
    assert.equal(cancellationPolicyError(policy), null, JSON.stringify(policy));
  }
  const tier = (daysBefore, refundRate) => ({ daysBefore, refundRate });
  for (const [what, policy] of [
    ["nothing", null],
    ["no tiers", {}],
    ["tiers that are not a list", { tiers: { daysBefore: 14, refundRate: 1 } }],
    ["five tiers", { tiers: [tier(50, 1), tier(40, 1), tier(30, 1), tier(20, 1), tier(10, 1)] }],
    ["a tier that is nothing", { tiers: [null] }],
    ["0 days", { tiers: [tier(0, 1)] }],
    ["366 days", { tiers: [tier(366, 1)] }],
    ["half a day", { tiers: [tier(1.5, 1)] }],
    ["days as text", { tiers: [tier("14", 1)] }],
    ["a 0% tier", { tiers: [tier(14, 0)] }],
    ["over 100%", { tiers: [tier(14, 1.01)] }],
    ["half a percent", { tiers: [tier(14, 0.505)] }],
    ["a rate as text", { tiers: [tier(14, "1")] }],
    ["the same days twice", { tiers: [tier(14, 1), tier(14, 0.5)] }],
    ["days rising", { tiers: [tier(7, 0.5), tier(14, 1)] }],
    ["a refund rising", { tiers: [tier(14, 0.5), tier(7, 1)] }],
  ]) {
    assert.notEqual(cancellationPolicyError(policy), null, what);
  }
});

test("refunds are whole cents, and half a cent goes to the guest (#35)", () => {
  assert.equal(refundOf(27300, 0.5), 13650, "half of 273 USD is 136.50 USD, not 137");
  assert.equal(refundOf(27301, 0.5), 13651, "136.505 USD → 136.51 USD");
  assert.equal(refundOf(27303, 0.33), 9010, "9009.99 cents → 9010");
  assert.equal(refundOf(100, 0.29), 29, "0.29 × 100 is 28.999999999999996 in floating point");
  assert.equal(refundOf(1, 0.5), 1);
  assert.equal(refundOf(0, 1), 0);
  assert.equal(refundOf(38600, 1), 38600);
  assert.equal(refundOf(38600, 0), 0);
  assert.equal(refundOf(9_999_999_999, 1), 9_999_999_999, "the largest total a booking holds, in cents");
  assert.equal(refundOf(1_234_567, 0.5), 617_284, "IDR, whole rupiah (P3-5)");
  for (const [amount, rate] of [[100.5, 0.5], [-1, 1], [100, 0.505], [100, 1.5], [100, -0.5], ["100", 1]]) {
    assert.throws(() => refundOf(amount, rate), /Invalid/, `${amount} × ${rate}`);
  }
});

const STAY = { checkInDate: "2031-07-20", checkOutDate: "2031-07-23" };
const outcomeOn = (daysBefore, by, policy = D3) =>
  cancellationOutcome({ ...STAY, today: addDays(STAY.checkInDate, -daysBefore), amountMinor: 27300, policy, by });

test("the guest cancels up to the day before check-in and gets what the policy gives (#28)", () => {
  assert.equal(GUEST_CANCEL_DAYS_BEFORE, 1);
  assert.deepEqual(outcomeOn(14, "guest"), {
    allowed: true,
    refundRate: 1,
    refundMinor: 27300,
    reason: "Cancelled 14 days before check-in: full refund.",
  });
  assert.deepEqual(outcomeOn(13, "guest"), {
    allowed: true,
    refundRate: 0.5,
    refundMinor: 13650,
    reason: "Cancelled 13 days before check-in: 50% refund.",
  });
  assert.equal(outcomeOn(7, "guest").refundMinor, 13650);
  assert.deepEqual(outcomeOn(6, "guest"), {
    allowed: true,
    refundRate: 0,
    refundMinor: 0,
    reason: "Cancelled 6 days before check-in: no refund.",
  });
  assert.deepEqual(outcomeOn(1, "guest"), {
    allowed: true,
    refundRate: 0,
    refundMinor: 0,
    reason: "Cancelled 1 day before check-in: no refund.",
  });
  assert.equal(outcomeOn(1, "guest", LEGACY).refundRate, 0);
  assert.equal(outcomeOn(2, "guest", LEGACY).refundMinor, 13650);
  // The check-in day and the nights of the stay: only the host.
  for (const daysBefore of [0, -1, -2]) {
    assert.deepEqual(outcomeOn(daysBefore, "guest"), {
      allowed: false,
      code: "STAY_STARTED",
      reason: "Bookings cannot be cancelled online from the check-in day. Please contact the host.",
    }, `${-daysBefore} days into the stay`);
  }
});

test("the host cancels until the stay ends, and the guest gets everything back; an ended stay is not cancelled", () => {
  for (const daysBefore of [30, 13, 1, 0, -2]) {
    assert.deepEqual(outcomeOn(daysBefore, "host"), {
      allowed: true,
      refundRate: 1,
      refundMinor: 27300,
      reason: "Cancelled by the host: full refund.",
    }, `${daysBefore} days before check-in`);
  }
  // The check-out day (3 nights after check-in) and later: the stay is over.
  for (const daysBefore of [-3, -10]) {
    for (const by of ["guest", "host"]) {
      assert.deepEqual(outcomeOn(daysBefore, by), {
        allowed: false,
        code: "STAY_ENDED",
        reason: "This stay has ended, so it cannot be cancelled.",
      }, `${by}, ${-daysBefore} days after check-in`);
    }
  }
  assert.throws(() => outcomeOn(30, "admin"), /Unknown canceller/);
});

test("what the policy gives a guest who asks the host: the guest's own refund before check-in, nothing from the check-in day", () => {
  // Shown to the host beside the full refund (P3-1 review, #45).
  const askedOn = (daysBefore, policy = D3) =>
    policyRefund({ checkInDate: STAY.checkInDate, today: addDays(STAY.checkInDate, -daysBefore), amountMinor: 27300, policy });
  for (const daysBefore of [30, 14, 13, 7, 6, 1]) {
    const { allowed, ...asOnline } = outcomeOn(daysBefore, "guest");
    assert.equal(allowed, true);
    assert.deepEqual(askedOn(daysBefore), asOnline, `${daysBefore} days before check-in`);
  }
  assert.equal(askedOn(3, LEGACY).refundMinor, 13650);
  assert.deepEqual(askedOn(0), { refundRate: 0, refundMinor: 0, reason: "Cancelled on the check-in day: no refund." });
  assert.deepEqual(askedOn(-1), { refundRate: 0, refundMinor: 0, reason: "Cancelled after check-in: no refund." });
  assert.deepEqual(askedOn(0, { tiers: [{ daysBefore: 1, refundRate: 1 }] }).refundRate, 0);
});

test("the policy a quote shows gives the refund a guest's cancellation on each day gets", () => {
  const checkIn = "2031-07-08";
  for (const policy of [D3, LEGACY]) {
    for (let daysAhead = 1; daysAhead <= 20; daysAhead++) {
      const today = addDays(checkIn, -daysAhead);
      const shownPolicy = cancellationPolicyFor(checkIn, today, policy);
      for (const tier of shownPolicy.tiers) assert.ok(tier.cancelBy >= today, "no tier whose day has passed");
      const shown = shownPolicy.tiers.find((tier) => today <= tier.cancelBy)?.refundRate ?? shownPolicy.afterLastTier;
      assert.equal(shown, refundRateFor(nightsBetween(today, checkIn), policy), `cancelling ${daysAhead} days ahead`);
      const outcome = cancellationOutcome({ checkInDate: checkIn, checkOutDate: addDays(checkIn, 2), today, amountMinor: 100, policy, by: "guest" });
      assert.equal(outcome.refundRate, shown, `cancelling ${daysAhead} days ahead`);
    }
  }
  assert.deepEqual(cancellationPolicyFor(checkIn, "2031-06-01", D3), {
    tiers: [
      { cancelBy: "2031-06-24", refundRate: 1 },
      { cancelBy: "2031-07-01", refundRate: 0.5 },
    ],
    afterLastTier: 0,
  });
  assert.deepEqual(cancellationPolicyFor(checkIn, "2031-06-28", D3).tiers, [{ cancelBy: "2031-07-01", refundRate: 0.5 }]);
});

test("the booking screen words a quote's policy from its dates and refunds", async () => {
  const { cancellationPolicyLines, formatVillaDate } = await import("../src/utils/villaHelpers.js");
  assert.equal(formatVillaDate("2027-01-03"), "Jan 3, 2027");
  assert.equal(formatVillaDate("2031-12-31"), "Dec 31, 2031");
  assert.deepEqual(cancellationPolicyLines(cancellationPolicyFor("2031-07-08", "2031-06-01", D3)), [
    "Full refund if cancelled by Jun 24, 2031",
    "50% refund if cancelled by Jul 1, 2031",
    "No refund after that",
  ]);
  assert.deepEqual(cancellationPolicyLines(cancellationPolicyFor("2031-07-08", "2031-07-05", D3)), ["No refund if cancelled"]);
});
