import { useCurrency } from "../context/contexts";
import { PRICE_CURRENCY } from "../../lib/currency.js";

// Picks the currency for approximate prices (PLAN P7-3). Hidden while there
// are no exchange rates: then only USD prices show.
export default function CurrencyPicker({ style }) {
  const { currency, choices, setCurrency } = useCurrency();
  if (choices.length === 0) return null;
  return (
    <select
      aria-label="Show approximate prices in"
      title="Prices are in US dollars. Pick a currency to also see a rough amount in it."
      value={currency}
      onChange={(event) => setCurrency(event.target.value)}
      style={{
        padding: "6px 8px",
        borderRadius: "8px",
        border: "1px solid var(--gray-200)",
        background: "var(--neutral-white, #fff)",
        color: "var(--primary)",
        fontSize: "13px",
        cursor: "pointer",
        ...style,
      }}
    >
      <option value={PRICE_CURRENCY}>USD ($)</option>
      {choices.map((choice) => (
        <option key={choice.code} value={choice.code}>
          {choice.code} ({choice.prefix.trim()})
        </option>
      ))}
    </select>
  );
}
