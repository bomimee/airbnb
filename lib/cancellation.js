// Cancelling a booking (PLAN P3-1): whether it may be cancelled, and how much
// of what was paid comes back. Pure: dates are villa dates (YYYY-MM-DD, "today"
// at the villa) and amounts are integers in the currency's minor units
// (CLAUDE.md invariants 8 and 9). The quote, the cancellation preview and the
// cancel itself all come from here.
//
// A policy is { tiers: [{ daysBefore, refundRate, keepFirstNight? }, ...] }:
// cancelling at least `daysBefore` days before check-in gives `refundRate` back,
// the first tier that applies counting; after the last tier nothing comes back.
// A tier with keepFirstNight takes the first night's charge off what was paid
// before applying its rate (P3-6). A villa has one (properties.cancellation_policy,
// which the host edits) and each booking keeps the one it was made under
// (bookings.cancellation_policy, invariant 5), with its first night's charge
// (bookings.first_night_amount).
import { addDays, nightsBetween } from "./dates.js";
import { formatMinorUnits } from "./payments/money.js";

// D3 (owner, 2026-12-16): everything back up to 14 days before check-in (as
// the footer says), everything but the first night up to 7 days before,
// nothing after. New villas get it from the database default (migration 015),
// which must stay equal to this.
export const DEFAULT_CANCELLATION_POLICY = {
  tiers: [
    { daysBefore: 14, refundRate: 1 },
    { daysBefore: 7, refundRate: 1, keepFirstNight: true },
  ],
};

// Bookings made before P3-1 kept no policy. They were made while the code
// refunded everything more than 7 days ahead and half 2 to 7 days ahead, so
// that is theirs.
export const LEGACY_CANCELLATION_POLICY = {
  tiers: [
    { daysBefore: 8, refundRate: 1 },
    { daysBefore: 2, refundRate: 0.5 },
  ],
};

// Guests cancel online up to this many days before check-in: from the
// check-in day on, the stay has begun and only the host cancels it (#28).
export const GUEST_CANCEL_DAYS_BEFORE = 1;

export const MAX_CANCELLATION_TIERS = 4;
const MAX_DAYS_BEFORE = 365;
const TIER_FIELDS = ["daysBefore", "refundRate", "keepFirstNight"];

// A refund rate as whole percent, or null when it is not one (0.5 → 50).
const percentOf = (rate) => {
  if (typeof rate !== "number" || !Number.isFinite(rate)) return null;
  const percent = Math.round(rate * 100);
  return Math.abs(rate * 100 - percent) < 1e-9 ? percent : null;
};

// Why `policy` is not one, or null when it is: at most 4 tiers, each a whole
// number of days (1 to 365) and a whole percent above 0 up to 100, the days
// falling and the refunds never rising from one tier to the next. A later
// tier gives back no more than an earlier one for any amount: its percent is
// no higher, and once a tier keeps the first night, later ones keep it too.
//
// Bookings keep the policy they were made under, and it is read again when
// they are cancelled: never make these rules stricter without handling the
// policies already stored (#73). So a policy being saved (`stored: false`, the
// host's input) has only the known fields, but a stored one may carry others,
// which mean nothing and are ignored (P3-1 accepted them). keepFirstNight only
// means something since P3-6; before, no screen could store it.
export const cancellationPolicyError = (policy, { stored = false } = {}) => {
  if (!policy || typeof policy !== "object" || !Array.isArray(policy.tiers)) return "a policy has a list of tiers";
  if (policy.tiers.length > MAX_CANCELLATION_TIERS) return `at most ${MAX_CANCELLATION_TIERS} tiers`;
  let previous = null;
  for (const tier of policy.tiers) {
    if (!tier || typeof tier !== "object") return "each tier has daysBefore and refundRate";
    if (!stored && Object.keys(tier).some((key) => !TIER_FIELDS.includes(key))) {
      return "a tier has only daysBefore, refundRate and keepFirstNight";
    }
    const { daysBefore, refundRate, keepFirstNight = false } = tier;
    if (!Number.isInteger(daysBefore) || daysBefore < 1 || daysBefore > MAX_DAYS_BEFORE) {
      return `daysBefore is a whole number from 1 to ${MAX_DAYS_BEFORE}`;
    }
    const percent = percentOf(refundRate);
    if (percent === null || percent < 1 || percent > 100) return "refundRate is a whole percent above 0, up to 100%";
    if (typeof keepFirstNight !== "boolean") return "keepFirstNight is true or false";
    if (previous && daysBefore >= previous.daysBefore) return "each tier is fewer days before check-in than the one before";
    if (previous && percent > previous.percent) return "a later tier never refunds more than an earlier one";
    if (previous?.keepFirstNight && !keepFirstNight) return "once a tier keeps the first night, the later tiers keep it too";
    previous = { daysBefore, percent, keepFirstNight };
  }
  return null;
};

// The policy a stored value describes. A booking without one (made before
// P3-1) has the legacy policy. A stored value that is not a policy is an
// error, never "no refund".
export const readCancellationPolicy = (stored, { legacy = false } = {}) => {
  if (stored == null && legacy) return LEGACY_CANCELLATION_POLICY;
  const error = cancellationPolicyError(stored, { stored: true });
  if (error) throw new Error(`Invalid cancellation policy: ${error}`);
  return stored;
};

// A policy the host saves, as it is stored: only its fields, keepFirstNight
// only when true. Throws if it breaks a rule.
export const normalizeCancellationPolicy = (policy) => {
  const error = cancellationPolicyError(policy);
  if (error) throw new Error(`Invalid cancellation policy: ${error}`);
  return {
    tiers: policy.tiers.map(({ daysBefore, refundRate, keepFirstNight }) =>
      keepFirstNight ? { daysBefore, refundRate, keepFirstNight: true } : { daysBefore, refundRate },
    ),
  };
};

// The tier that applies `daysUntilCheckIn` days ahead, if any.
export const tierFor = (daysUntilCheckIn, policy) => policy.tiers.find((tier) => daysUntilCheckIn >= tier.daysBefore);

// `rate` of `amountMinor`, in minor units. Half a cent goes to the guest
// (#35: 50% of 273.01 USD is 136.51 USD).
export const refundOf = (amountMinor, rate) => {
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) throw new Error(`Invalid amount: ${amountMinor}`);
  const percent = percentOf(rate);
  if (percent === null || percent < 0 || percent > 100) throw new Error(`Invalid refund rate: ${rate}`);
  return Math.floor((amountMinor * percent + 50) / 100);
};

// What `tier` gives back of `amountMinor` paid, of which `firstNightMinor`
// for the first night: { refundRate, refundMinor, firstNightKeptMinor? }.
// Keeping the first night keeps at most what was paid. A paid booking whose
// tier keeps the first night must know it: never guessed.
const tierRefund = (tier, amountMinor, firstNightMinor) => {
  if (!tier) return { refundRate: 0, refundMinor: 0 };
  if (!tier.keepFirstNight || amountMinor === 0) {
    return { refundRate: tier.refundRate, refundMinor: refundOf(amountMinor, tier.refundRate) };
  }
  if (!Number.isSafeInteger(firstNightMinor) || firstNightMinor < 0) {
    throw new Error(`Invalid first night amount: ${firstNightMinor}`);
  }
  const kept = Math.min(firstNightMinor, amountMinor);
  return { refundRate: tier.refundRate, refundMinor: refundOf(amountMinor - kept, tier.refundRate), firstNightKeptMinor: kept };
};

// The policy for a stay starting on `checkInDate`, as of `today`, in dates:
// cancelled on or before `cancelBy`, `refundRate` comes back (of all but the
// first night when `keepFirstNight`); after the last tier, `afterLastTier`.
// Tiers whose day has passed are left out. Cancelling on `cancelBy` is
// `daysBefore` days ahead, so this agrees with tierFor. `firstNightAmount` (the
// quote's, firstNightCharge) is shown when a tier still to come keeps it.
export const cancellationPolicyFor = (checkInDate, today, policy, firstNightAmount) => {
  const tiers = policy.tiers
    .map((tier) => ({
      cancelBy: addDays(checkInDate, -tier.daysBefore),
      refundRate: tier.refundRate,
      ...(tier.keepFirstNight ? { keepFirstNight: true } : {}),
    }))
    .filter((tier) => tier.cancelBy >= today);
  return {
    tiers,
    afterLastTier: 0,
    ...(tiers.some((tier) => tier.keepFirstNight) ? { firstNightAmount } : {}),
  };
};

const daysText = (days) => `${days} day${days === 1 ? "" : "s"}`;

const refundText = ({ refundRate, firstNightKeptMinor }, currency) => {
  if (refundRate === 0) return "no refund";
  if (firstNightKeptMinor === undefined) return refundRate === 1 ? "full refund" : `${percentOf(refundRate)}% refund`;
  const firstNight = `the first night ($${formatMinorUnits(firstNightKeptMinor, currency)})`;
  return refundRate === 1 ? `full refund except ${firstNight}` : `${percentOf(refundRate)}% refund after ${firstNight}`;
};

// What the policy gives back when the guest asks to cancel on `today`, of
// `amountMinor` paid (`firstNightMinor` of it for the first night):
// { refundRate, refundMinor, firstNightKeptMinor?, reason }. It is what a
// guest cancelling online gets, and what the host is shown for a guest who
// asked them to cancel (#45 until P3-2), so going through the host does not
// skip the policy. From GUEST_CANCEL_DAYS_BEFORE days before check-in on,
// nothing.
export const policyRefund = ({ checkInDate, today, amountMinor, firstNightMinor, policy, currency = "USD" }) => {
  const daysBefore = nightsBetween(today, checkInDate);
  const tier = daysBefore >= GUEST_CANCEL_DAYS_BEFORE ? tierFor(daysBefore, policy) : undefined;
  const refund = tierRefund(tier, amountMinor, firstNightMinor);
  const when = daysBefore > 0 ? `${daysText(daysBefore)} before check-in` : daysBefore === 0 ? "on the check-in day" : "after check-in";
  return { ...refund, reason: `Cancelled ${when}: ${refundText(refund, currency)}.` };
};

// Cancelling the stay [checkInDate, checkOutDate) on `today`, by the guest or
// by the host, when `amountMinor` was paid (`firstNightMinor` of it for the
// first night):
//   { allowed: true, refundRate, refundMinor, firstNightKeptMinor?, reason }, or
//   { allowed: false, code, reason } with a reason a guest can read.
// A stay that has ended is never cancelled (it is a completed stay, #28). The
// guest cancels until GUEST_CANCEL_DAYS_BEFORE days before check-in, refunded
// by the policy; the host cancels until the stay ends and the guest gets
// everything back.
//
// A booking keeps its policy (invariant 5), but not this deadline nor the
// rules of cancellationPolicyError: making either stricter would change
// bookings already made, so do it only with a snapshot of them (#73).
export const cancellationOutcome = ({ checkInDate, checkOutDate, today, amountMinor, firstNightMinor, policy, by, currency = "USD" }) => {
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
  return { allowed: true, ...policyRefund({ checkInDate, today, amountMinor, firstNightMinor, policy, currency }) };
};

// A villa's policy in words for the cancellation policy page (PLAN P6-4), by
// how many days before check-in the guest cancels, so the page and the
// refunds come from the same tiers. A quote or booking words its own policy
// with dates (src/utils/villaHelpers.js cancellationPolicyLines).
export const describeCancellationPolicy = (policy) => {
  const days = (n) => (n === 1 ? "1 day" : `${n} days`);
  const refund = ({ refundRate, keepFirstNight = false }) => {
    const percent = percentOf(refundRate);
    if (!keepFirstNight) return percent === 100 ? "full refund" : `${percent}% refund`;
    return percent === 100
      ? "full refund except the first night"
      : `${percent}% refund after the first night`;
  };
  const lines = policy.tiers.map((tier, index) => {
    if (index === 0) return `${days(tier.daysBefore)} or more before check-in: ${refund(tier)}`;
    const upTo = policy.tiers[index - 1].daysBefore - 1;
    const when = upTo === tier.daysBefore ? days(upTo) : `${tier.daysBefore} to ${days(upTo)}`;
    return `${when} before check-in: ${refund(tier)}`;
  });
  const last = policy.tiers.at(-1);
  lines.push(last ? `Less than ${days(last.daysBefore)} before check-in: no refund` : "No refund at any time");
  return lines.map((line) => line[0].toUpperCase() + line.slice(1));
};
