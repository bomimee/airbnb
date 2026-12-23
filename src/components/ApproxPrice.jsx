import { useCurrency } from "../context/contexts";
import { formatVillaDate } from "../utils/villaHelpers";

// Approximate prices in the currency the guest picked (PLAN P7-3), next to a
// USD price. Nothing shows while that is USD or has no rate. Only words: the
// USD amount is what is charged.

const rateNote = (rate) => `at the European Central Bank rate for ${formatVillaDate(rate.rateDate)}`;

// "≈ Rp 3,580,000", small, for a nightly rate.
export default function ApproxPrice({ usd, style }) {
  const { approx, rate } = useCurrency();
  const text = approx(usd);
  if (!text) return null;
  return (
    <span
      className="approx-price"
      title={`Approximate, ${rateNote(rate)}. You pay in US dollars.`}
      style={{ fontSize: "13px", fontWeight: 500, color: "var(--gray-500)", ...style }}
    >
      {text}
    </span>
  );
}

// Under a total: the approximate amount and how the guest is charged.
export function ApproxTotal({ usd }) {
  const { approx, rate } = useCurrency();
  const text = approx(usd);
  if (!text) return null;
  return (
    <div className="approx-total" style={{ fontSize: "12.5px", color: "var(--gray-500)", textAlign: "right", lineHeight: 1.5 }}>
      <div>
        {text} {rateNote(rate)}
      </div>
      <div>You are charged in US dollars; PayPal or your card issuer may convert it at a different rate.</div>
    </div>
  );
}
