// Amounts in a currency's minor units (cents), as integers (CLAUDE.md
// invariant 8). Payment providers and the database speak decimal strings
// ("274.00"); these convert exactly, without floating-point arithmetic.

// Digits after the decimal point. Prices are USD (PayPal charges USD as is);
// IDR arrives with Xendit (P3-5).
const DECIMALS = { USD: 2, IDR: 0 };

export const currencyDecimals = (currency) => {
  const decimals = DECIMALS[currency];
  if (decimals === undefined) throw new Error(`Unsupported currency: ${currency}`);
  return decimals;
};

// "274.5" / "274.50" / 274.5 → 27450 for USD. null when the value is not a
// plain non-negative amount with at most the currency's decimals.
export const toMinorUnits = (amount, currency) => {
  const decimals = currencyDecimals(currency);
  const text = typeof amount === "number" ? (Number.isFinite(amount) ? amount.toFixed(decimals) : "") : String(amount ?? "").trim();
  const match = /^(\d{1,15})(?:\.(\d+))?$/.exec(text);
  if (!match) return null;
  const [, whole, fraction = ""] = match;
  if (fraction.length > decimals && !/^0*$/.test(fraction.slice(decimals))) return null;
  const minor = Number(whole) * 10 ** decimals + Number(fraction.slice(0, decimals).padEnd(decimals, "0") || 0);
  return Number.isSafeInteger(minor) ? minor : null;
};

// 27450 → "274.50" for USD; the form providers expect for amount values.
export const formatMinorUnits = (minor, currency) => {
  const decimals = currencyDecimals(currency);
  if (!Number.isSafeInteger(minor) || minor < 0) throw new Error(`Invalid amount: ${minor}`);
  if (decimals === 0) return String(minor);
  const text = String(minor).padStart(decimals + 1, "0");
  return `${text.slice(0, -decimals)}.${text.slice(-decimals)}`;
};
