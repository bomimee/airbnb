// Cancelling a booking (PLAN P3-1): whether it may be cancelled, and how much
// of what was paid comes back. Pure: dates are villa dates (YYYY-MM-DD, "today"
// at the villa) and amounts are integers in the currency's minor units
// (CLAUDE.md invariants 8 and 9). The quote, the cancellation preview and the
// cancel itself all come from here.
//
// A policy is { tiers: [{ daysBefore, refundRate }, ...] }: cancelling at least
// `daysBefore` days before check-in gives `refundRate` back, the first tier
// that applies counting; after the last tier nothing comes back. A villa has
// one (properties.cancellation_policy) and each booking keeps the one it was
// made under (bookings.cancellation_policy, invariant 5).
import { addDays, nightsBetween } from "./dates.js";

// 🔶 D3 default: everything back up to 14 days before check-in (as the footer
// says), half up to 7 days before, nothing after. New villas get it from the
// database default (migration 014), which must stay equal to this.
export const DEFAULT_CANCELLATION_POLICY = {
  tiers: [
    { daysBefore: 14, refundRate: 1 },
    { daysBefore: 7, refundRate: 0.5 },
  ],
};

// Bookings made before P3-1 kept no policy. They were made while the code
// refunded everything more than 7 days ahead and half 2 to 7 days ahead, so
// that is theirs. It gives back at least as much as the default on every day.
export const LEGACY_CANCELLATION_POLICY = {
  tiers: [
    { daysBefore: 8, refundRate: 1 },
    { daysBefore: 2, refundRate: 0.5 },
  ],
};

// Guests cancel online up to this many days before check-in: from the
// check-in day on, the stay has begun and only the host cancels it (#28).
export const GUEST_CANCEL_DAYS_BEFORE = 1;

const MAX_TIERS = 4;
const MAX_DAYS_BEFORE = 365;

// A refund rate as whole percent, or null when it is not one (0.5 → 50).
const percentOf = (rate) => {
  if (typeof rate !== "number" || !Number.isFinite(rate)) return null;
  const percent = Math.round(rate * 100);
  return Math.abs(rate * 100 - percent) < 1e-9 ? percent : null;
};

// Why `policy` is not one, or null when it is: at most 4 tiers, each a whole
// number of days (1 to 365) and a whole percent above 0 up to 100, the days
// falling and the refunds never rising from one tier to the next.
export const cancellationPolicyError = (policy) => {
  if (!policy || typeof policy !== "object" || !Array.isArray(policy.tiers)) return "a policy has a list of tiers";
  if (policy.tiers.length > MAX_TIERS) return `at most ${MAX_TIERS} tiers`;
  let previous = null;
  for (const tier of policy.tiers) {
    const { daysBefore, refundRate } = tier ?? {};
    if (!Number.isInteger(daysBefore) || daysBefore < 1 || daysBefore > MAX_DAYS_BEFORE) {
      return `daysBefore is a whole number from 1 to ${MAX_DAYS_BEFORE}`;
    }
    const percent = percentOf(refundRate);
    if (percent === null || percent < 1 || percent > 100) return "refundRate is a whole percent above 0, up to 100%";
    if (previous && daysBefore >= previous.daysBefore) return "each tier is fewer days before check-in than the one before";
    if (previous && percent > previous.percent) return "a later tier never refunds more than an earlier one";
    previous = { daysBefore, percent };
  }
  return null;
};

// The policy a stored value describes. A booking without one (made before
// P3-1) has the legacy policy. A stored value that is not a policy is an
// error, never "no refund".
export const readCancellationPolicy = (stored, { legacy = false } = {}) => {
  if (stored == null && legacy) return LEGACY_CANCELLATION_POLICY;
  const error = cancellationPolicyError(stored);
  if (error) throw new Error(`Invalid cancellation policy: ${error}`);
  return stored;
};

export const refundRateFor = (daysUntilCheckIn, policy) =>
  policy.tiers.find((tier) => daysUntilCheckIn >= tier.daysBefore)?.refundRate ?? 0;

// `rate` of `amountMinor`, in minor units. Half a cent goes to the guest
// (#35: 50% of 273.01 USD is 136.51 USD).
export const refundOf = (amountMinor, rate) => {
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) throw new Error(`Invalid amount: ${amountMinor}`);
  const percent = percentOf(rate);
  if (percent === null || percent < 0 || percent > 100) throw new Error(`Invalid refund rate: ${rate}`);
  return Math.floor((amountMinor * percent + 50) / 100);
};

// The policy for a stay starting on `checkInDate`, as of `today`, in dates:
// cancelled on or before `cancelBy`, `refundRate` comes back; after the last
// tier, `afterLastTier`. Tiers whose day has passed are left out. Cancelling
// on `cancelBy` is `daysBefore` days ahead, so this agrees with refundRateFor.
export const cancellationPolicyFor = (checkInDate, today, policy) => ({
  tiers: policy.tiers
    .map((tier) => ({ cancelBy: addDays(checkInDate, -tier.daysBefore), refundRate: tier.refundRate }))
    .filter((tier) => tier.cancelBy >= today),
  afterLastTier: 0,
});

const daysText = (days) => `${days} day${days === 1 ? "" : "s"}`;

// What the policy gives back when the guest asks to cancel on `today`, of
// `amountMinor` paid: { refundRate, refundMinor, reason }. It is what a guest
// cancelling online gets, and what the host is shown for a guest who asked
// them to cancel (#45 until P3-2), so going through the host does not skip the
// policy. From GUEST_CANCEL_DAYS_BEFORE days before check-in on, nothing.
export const policyRefund = ({ checkInDate, today, amountMinor, policy }) => {
  const daysBefore = nightsBetween(today, checkInDate);
  const refundRate = daysBefore >= GUEST_CANCEL_DAYS_BEFORE ? refundRateFor(daysBefore, policy) : 0;
  const refund = refundRate === 1 ? "full refund" : refundRate > 0 ? `${percentOf(refundRate)}% refund` : "no refund";
  const when = daysBefore > 0 ? `${daysText(daysBefore)} before check-in` : daysBefore === 0 ? "on the check-in day" : "after check-in";
  return { refundRate, refundMinor: refundOf(amountMinor, refundRate), reason: `Cancelled ${when}: ${refund}.` };
};

// Cancelling the stay [checkInDate, checkOutDate) on `today`, by the guest or
// by the host, when `amountMinor` was paid:
//   { allowed: true, refundRate, refundMinor, reason }, or
//   { allowed: false, code, reason } with a reason a guest can read.
// A stay that has ended is never cancelled (it is a completed stay, #28). The
// guest cancels until GUEST_CANCEL_DAYS_BEFORE days before check-in, refunded
// by the policy; the host cancels until the stay ends and the guest gets
// everything back.
//
// A booking keeps its policy (invariant 5), but not this deadline nor the
// rules of cancellationPolicyError: making either stricter would change
// bookings already made, so do it only with a snapshot of them (#73).
export const cancellationOutcome = ({ checkInDate, checkOutDate, today, amountMinor, policy, by }) => {
  if (by !== "guest" && by !== "host") throw new Error(`Unknown canceller: ${by}`);
  if (checkOutDate <= today) {
    return { allowed: false, code: "STAY_ENDED", reason: "This stay has ended, so it cannot be cancelled." };
  }
  if (by === "host") {
    return { allowed: true, refundRate: 1, refundMinor: refundOf(amountMinor, 1), reason: "Cancelled by the host: full refund." };
  }
  if (nightsBetween(today, checkInDate) < GUEST_CANCEL_DAYS_BEFORE) {
    return {
      allowed: false,
      code: "STAY_STARTED",
      reason: "Bookings cannot be cancelled online from the check-in day. Please contact the host.",
    };
  }
  return { allowed: true, ...policyRefund({ checkInDate, today, amountMinor, policy }) };
};
