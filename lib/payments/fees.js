// What a payment's refunds cost the host (PLAN P3-7), in minor units. The
// guest got back `refundedMinor`; PayPal took `feeMinor` on the payment and
// gave back `feeReturnedMinor` of it with the refunds, so the host lost
// `feeKeptMinor`, the fee PayPal kept. Totals that depend on a fee PayPal did
// not report are null (unknown, never 0): the host checks them in PayPal.
//   feeMinor   the payment's fee, or null
//   refunds    [{ amountMinor, feeReturnedMinor (or null) }], finished ones
export const refundCosts = ({ feeMinor, refunds }) => {
  const refundedMinor = refunds.reduce((sum, refund) => sum + refund.amountMinor, 0);
  const feeReturnedMinor = refunds.some((refund) => refund.feeReturnedMinor === null)
    ? null
    : refunds.reduce((sum, refund) => sum + refund.feeReturnedMinor, 0);
  // PayPal never gives back more than it took; if it says so, nothing was lost.
  const feeKeptMinor = feeMinor === null || feeReturnedMinor === null ? null : Math.max(0, feeMinor - feeReturnedMinor);
  return { refundedMinor, feeMinor, feeReturnedMinor, feeKeptMinor };
};
