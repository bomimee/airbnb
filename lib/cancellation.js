// Cancellation refunds by how many days before check-in (at the villa) a stay
// is cancelled. The refund on cancel and the policy a quote shows both come
// from here. P3-1 makes these settings and fixes them on each booking
// (CLAUDE.md invariant 5).
import { addDays } from "./dates.js";

// Checked in order: the first tier whose `daysBefore` the cancellation meets.
// More than 7 days before: everything back; 2 to 7 days: half; later: nothing.
export const CANCELLATION_TIERS = [
  { daysBefore: 8, refundRate: 1 },
  { daysBefore: 2, refundRate: 0.5 },
];

export const refundRateFor = (daysUntilCheckIn) =>
  CANCELLATION_TIERS.find((tier) => daysUntilCheckIn >= tier.daysBefore)?.refundRate ?? 0;

// The policy for a stay starting on `checkInDate`, as of `today` (villa date):
// cancelled on or before `cancelBy`, `refundRate` of the total comes back;
// after the last tier, `afterLastTier`. Tiers whose day has passed are left
// out. Cancelling on `cancelBy` is `daysBefore` days ahead, so this agrees with
// refundRateFor.
export const cancellationPolicyFor = (checkInDate, today) => ({
  tiers: CANCELLATION_TIERS.map((tier) => ({
    cancelBy: addDays(checkInDate, -tier.daysBefore),
    refundRate: tier.refundRate,
  })).filter((tier) => tier.cancelBy >= today),
  afterLastTier: 0,
});
