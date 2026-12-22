// PLAN P3-1: cancelling a booking, as pure functions (lib/cancellation.js):
// who may cancel when, and how much comes back. PLAN P3-6: tiers that keep the
// first night's charge (D3, owner 2026-12-16).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_CANCELLATION_POLICY as D3,
  GUEST_CANCEL_DAYS_BEFORE,
  LEGACY_CANCELLATION_POLICY as LEGACY,
  cancellationOutcome,
  cancellationPolicyError,
  cancellationPolicyFor,
  describeCancellationPolicy,
  normalizeCancellationPolicy,
  policyRefund,
  readCancellationPolicy,
  refundOf,
  tierFor,
} from "../lib/cancellation.js";
import { addDays, nightsBetween } from "../lib/dates.js";

// The default from P3-1 until the owner's decision: half from 7 days.
const HALF = { tiers: [{ daysBefore: 14, refundRate: 1 }, { daysBefore: 7, refundRate: 0.5 }] };

test("D3 (owner, 2026-12-16): everything back 14 or more days before check-in, all but the first night 7 to 13 days, nothing later", () => {
  assert.deepEqual(D3, {
    tiers: [
      { daysBefore: 14, refundRate: 1 },
      { daysBefore: 7, refundRate: 1, keepFirstNight: true },
    ],
  });
  assert.deepEqual(
    [30, 14, 13, 8, 7, 6, 1, 0, -1].map((days) => tierFor(days, D3) ?? null),
    [D3.tiers[0], D3.tiers[0], D3.tiers[1], D3.tiers[1], D3.tiers[1], null, null, null, null],
  );
});

test("a booking from before P3-1 keeps the tiers it was made under: more than 7 days all, 2 to 7 half", () => {
  assert.equal(readCancellationPolicy(null, { legacy: true }), LEGACY);
  assert.deepEqual([30, 8, 7, 2, 1, 0].map((days) => tierFor(days, LEGACY)?.refundRate ?? 0), [1, 1, 0.5, 0.5, 0, 0]);
  assert.throws(() => readCancellationPolicy(null), /Invalid cancellation policy/, "a villa always has one");
  assert.throws(
    () => readCancellationPolicy({ tiers: [{ daysBefore: 0, refundRate: 1 }] }, { legacy: true }),
    /Invalid cancellation policy/,
    "a stored policy that is not one is an error, not the legacy one",
  );
  assert.equal(readCancellationPolicy(D3), D3);
  assert.equal(readCancellationPolicy(HALF), HALF, "a booking made under the P3-1 default keeps it");
});

test("a policy: up to 4 tiers of whole days (1-365) and whole percents above 0, days falling, refunds never rising", () => {
  for (const policy of [
    D3,
    HALF,
    LEGACY,
    { tiers: [] },
    { tiers: [{ daysBefore: 365, refundRate: 0.01 }] },
    { tiers: [{ daysBefore: 30, refundRate: 1 }, { daysBefore: 20, refundRate: 1 }, { daysBefore: 10, refundRate: 0.29 }, { daysBefore: 1, refundRate: 0.1 }] },
    { tiers: [{ daysBefore: 14, refundRate: 1, keepFirstNight: false }, { daysBefore: 7, refundRate: 1, keepFirstNight: true }] },
    { tiers: [{ daysBefore: 14, refundRate: 1, keepFirstNight: true }, { daysBefore: 7, refundRate: 0.5, keepFirstNight: true }] },
  ]) {
    assert.equal(cancellationPolicyError(policy), null, JSON.stringify(policy));
  }
  const tier = (daysBefore, refundRate, more = {}) => ({ daysBefore, refundRate, ...more });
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
    ["keepFirstNight as text", { tiers: [tier(14, 1, { keepFirstNight: "yes" })] }],
    ["an unknown field", { tiers: [tier(14, 1, { refundAmount: 100 })] }],
    // 90% of everything can be more than all but the first night.
    ["the first night kept, then not", { tiers: [tier(14, 1, { keepFirstNight: true }), tier(7, 0.9)] }],
  ]) {
    assert.notEqual(cancellationPolicyError(policy), null, what);
  }
});

test("a policy is stored in one form: keepFirstNight only when true", () => {
  const typed = {
    tiers: [
      { daysBefore: 14, refundRate: 1, keepFirstNight: false },
      { daysBefore: 7, refundRate: 1, keepFirstNight: true },
    ],
  };
  assert.deepEqual(normalizeCancellationPolicy(typed), D3);
  assert.deepEqual(typed.tiers[0].keepFirstNight, false, "the policy given is not changed");
  assert.throws(() => normalizeCancellationPolicy({ tiers: [{ daysBefore: 0, refundRate: 1 }] }), /Invalid cancellation policy/);
  assert.throws(
    () => normalizeCancellationPolicy({ tiers: [{ daysBefore: 14, refundRate: 1, note: "x" }] }),
    /Invalid cancellation policy/,
    "the host saves only known fields",
  );
});

test("a stored policy with a field the code does not know is still read: P3-1 accepted those, and stricter rules must not break them (#73)", () => {
  const stored = { tiers: [{ daysBefore: 14, refundRate: 1, note: "set by hand" }, { daysBefore: 7, refundRate: 0.5 }] };
  assert.equal(cancellationPolicyError(stored, { stored: true }), null);
  assert.equal(readCancellationPolicy(stored), stored);
  assert.deepEqual(
    policyRefund({ checkInDate: "2031-07-20", today: "2031-07-10", amountMinor: 27300, firstNightMinor: null, policy: stored }),
    { refundRate: 0.5, refundMinor: 13650, reason: "Cancelled 10 days before check-in: 50% refund." },
    "read the same as without the field",
  );
  // What a stored policy still may not be: anything the code cannot read one way.
  for (const bad of [
    { tiers: [{ daysBefore: 14, refundRate: 1, keepFirstNight: "yes" }] },
    { tiers: [{ daysBefore: 14, refundRate: 1, keepFirstNight: true }, { daysBefore: 7, refundRate: 0.5 }] },
  ]) {
    assert.throws(() => readCancellationPolicy(bad), /Invalid cancellation policy/, JSON.stringify(bad));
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

// 273 USD paid, of which 100.50 USD for the first night.
const STAY = { checkInDate: "2031-07-20", checkOutDate: "2031-07-23", amountMinor: 27300, firstNightMinor: 10050 };
const outcomeOn = (daysBefore, by, policy = D3, stay = STAY) =>
  cancellationOutcome({ ...stay, today: addDays(stay.checkInDate, -daysBefore), policy, by });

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
    refundRate: 1,
    refundMinor: 17250,
    firstNightKeptMinor: 10050,
    reason: "Cancelled 13 days before check-in: full refund except the first night ($100.50).",
  });
  assert.equal(outcomeOn(7, "guest").refundMinor, 17250);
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
  assert.deepEqual(outcomeOn(13, "guest", HALF), {
    allowed: true,
    refundRate: 0.5,
    refundMinor: 13650,
    reason: "Cancelled 13 days before check-in: 50% refund.",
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

test("a tier that keeps the first night takes it off first, then refunds its rate of the rest; never below nothing", () => {
  const halfAfter = { tiers: [{ daysBefore: 10, refundRate: 0.5, keepFirstNight: true }] };
  assert.deepEqual(outcomeOn(10, "guest", halfAfter), {
    allowed: true,
    refundRate: 0.5,
    refundMinor: 8625,
    firstNightKeptMinor: 10050,
    reason: "Cancelled 10 days before check-in: 50% refund after the first night ($100.50).",
  });
  // A one-night stay: the first night is all the nights; the cleaning fee comes back.
  assert.equal(outcomeOn(10, "guest", D3, { ...STAY, amountMinor: 38600, firstNightMinor: 33600 }).refundMinor, 5000);
  // Never more kept than was paid.
  const small = outcomeOn(10, "guest", D3, { ...STAY, amountMinor: 5000 });
  assert.deepEqual([small.refundMinor, small.firstNightKeptMinor], [0, 5000]);
  // Nothing paid: nothing to keep, and no first night needed.
  assert.equal(outcomeOn(10, "guest", D3, { ...STAY, amountMinor: 0, firstNightMinor: null }).refundMinor, 0);
  // Paid, but the booking never kept its first night: an error, never a guess.
  for (const firstNightMinor of [null, undefined, -1, 100.5]) {
    assert.throws(() => outcomeOn(10, "guest", D3, { ...STAY, firstNightMinor }), /first night/, String(firstNightMinor));
  }
  // A tier that keeps nothing does not need it.
  assert.equal(outcomeOn(10, "guest", HALF, { ...STAY, firstNightMinor: null }).refundMinor, 13650);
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
    policyRefund({ ...STAY, today: addDays(STAY.checkInDate, -daysBefore), policy });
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
  const paid = { amountMinor: 10000, firstNightMinor: 3000 };
  for (const policy of [D3, HALF, LEGACY]) {
    for (let daysAhead = 1; daysAhead <= 20; daysAhead++) {
      const today = addDays(checkIn, -daysAhead);
      const shownPolicy = cancellationPolicyFor(checkIn, today, policy, 30);
      for (const tier of shownPolicy.tiers) assert.ok(tier.cancelBy >= today, "no tier whose day has passed");
      const shown = shownPolicy.tiers.find((tier) => today <= tier.cancelBy);
      const tier = tierFor(nightsBetween(today, checkIn), policy);
      assert.equal(shown?.refundRate ?? shownPolicy.afterLastTier, tier?.refundRate ?? 0, `cancelling ${daysAhead} days ahead`);
      assert.equal(shown?.keepFirstNight ?? false, tier?.keepFirstNight ?? false, `cancelling ${daysAhead} days ahead`);
      const expected = !shown ? 0 : refundOf(paid.amountMinor - (shown.keepFirstNight ? paid.firstNightMinor : 0), shown.refundRate);
      const outcome = cancellationOutcome({ checkInDate: checkIn, checkOutDate: addDays(checkIn, 2), today, ...paid, policy, by: "guest" });
      assert.equal(outcome.refundMinor, expected, `cancelling ${daysAhead} days ahead`);
    }
  }
  assert.deepEqual(cancellationPolicyFor(checkIn, "2031-06-01", D3, 100.5), {
    tiers: [
      { cancelBy: "2031-06-24", refundRate: 1 },
      { cancelBy: "2031-07-01", refundRate: 1, keepFirstNight: true },
    ],
    afterLastTier: 0,
    firstNightAmount: 100.5,
  });
  assert.deepEqual(cancellationPolicyFor(checkIn, "2031-06-28", D3, 100.5).tiers, [{ cancelBy: "2031-07-01", refundRate: 1, keepFirstNight: true }]);
  // The first night is shown only when a tier still to come keeps it.
  assert.deepEqual(cancellationPolicyFor(checkIn, "2031-06-01", HALF, 100.5), {
    tiers: [
      { cancelBy: "2031-06-24", refundRate: 1 },
      { cancelBy: "2031-07-01", refundRate: 0.5 },
    ],
    afterLastTier: 0,
  });
  assert.deepEqual(cancellationPolicyFor(checkIn, "2031-07-05", D3, 100.5), { tiers: [], afterLastTier: 0 });
});

test("the booking screen words a quote's policy from its dates and refunds", async () => {
  const { cancellationPolicyLines, formatVillaDate } = await import("../src/utils/villaHelpers.js");
  assert.equal(formatVillaDate("2027-01-03"), "Jan 3, 2027");
  assert.equal(formatVillaDate("2031-12-31"), "Dec 31, 2031");
  assert.deepEqual(cancellationPolicyLines(cancellationPolicyFor("2031-07-08", "2031-06-01", D3, 100.5)), [
    "Full refund if cancelled by Jun 24, 2031",
    "Full refund except the first night ($100.50) if cancelled by Jul 1, 2031",
    "No refund after that",
  ]);
  assert.deepEqual(cancellationPolicyLines(cancellationPolicyFor("2031-07-08", "2031-06-01", HALF, 100.5)), [
    "Full refund if cancelled by Jun 24, 2031",
    "50% refund if cancelled by Jul 1, 2031",
    "No refund after that",
  ]);
  const halfAfter = { tiers: [{ daysBefore: 7, refundRate: 0.5, keepFirstNight: true }] };
  assert.deepEqual(cancellationPolicyLines(cancellationPolicyFor("2031-07-08", "2031-06-01", halfAfter, 336)), [
    "50% refund after the first night ($336) if cancelled by Jul 1, 2031",
    "No refund after that",
  ]);
  assert.deepEqual(cancellationPolicyLines(cancellationPolicyFor("2031-07-08", "2031-07-05", D3, 100.5)), ["No refund if cancelled"]);
});

test("the cancellation policy page words each villa's policy by days before check-in (P6-4)", () => {
  assert.deepEqual(describeCancellationPolicy(D3), [
    "14 days or more before check-in: full refund",
    "7 to 13 days before check-in: full refund except the first night",
    "Less than 7 days before check-in: no refund",
  ]);
  // The page says what the refund code does on each boundary day.
  assert.deepEqual(
    [14, 13, 7, 6].map((days) => tierFor(days, D3) ?? null),
    [D3.tiers[0], D3.tiers[1], D3.tiers[1], null],
  );
  assert.deepEqual(describeCancellationPolicy(HALF), [
    "14 days or more before check-in: full refund",
    "7 to 13 days before check-in: 50% refund",
    "Less than 7 days before check-in: no refund",
  ]);
  const steps = {
    tiers: [
      { daysBefore: 8, refundRate: 1 },
      { daysBefore: 7, refundRate: 0.5, keepFirstNight: true },
      { daysBefore: 1, refundRate: 0.25, keepFirstNight: true },
    ],
  };
  assert.equal(cancellationPolicyError(steps), null);
  assert.deepEqual(describeCancellationPolicy(steps), [
    "8 days or more before check-in: full refund",
    "7 days before check-in: 50% refund after the first night",
    "1 to 6 days before check-in: 25% refund after the first night",
    "Less than 1 day before check-in: no refund",
  ]);
  assert.deepEqual(describeCancellationPolicy(LEGACY), [
    "8 days or more before check-in: full refund",
    "2 to 7 days before check-in: 50% refund",
    "Less than 2 days before check-in: no refund",
  ]);
  assert.deepEqual(describeCancellationPolicy({ tiers: [] }), ["No refund at any time"]);
});
