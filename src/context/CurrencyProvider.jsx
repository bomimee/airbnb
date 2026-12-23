import { useCallback, useEffect, useMemo, useState } from "react";
import { apiFetch } from "../api/client";
import { DISPLAY_CURRENCIES, PRICE_CURRENCY, approxText, isDisplayCurrency } from "../../lib/currency.js";
import { CurrencyContext } from "./contexts";

// The currency a guest picked for approximate prices (PLAN P7-3), kept in this
// browser. Prices themselves are always shown and charged in USD.
const CURRENCY_KEY = "sentilow_currency";

const storedCurrency = () => {
  try {
    const stored = localStorage.getItem(CURRENCY_KEY);
    return isDisplayCurrency(stored) ? stored : PRICE_CURRENCY;
  } catch {
    return PRICE_CURRENCY;
  }
};

// Reads the exchange rates once (GET /api/exchange-rates) and shares the
// picked currency. With no rates (the server has none, or could not be
// reached) there is nothing to pick and only USD prices show.
export function CurrencyProvider({ children }) {
  const [rates, setRates] = useState({});
  const [picked, setPicked] = useState(storedCurrency);

  useEffect(() => {
    let live = true;
    apiFetch("/api/exchange-rates").then((res) => {
      const answer = res.data?.rates;
      if (live && res.ok && answer && typeof answer === "object" && !Array.isArray(answer)) setRates(answer);
    });
    return () => {
      live = false;
    };
  }, []);

  const setCurrency = useCallback((next) => {
    const currency = isDisplayCurrency(next) ? next : PRICE_CURRENCY;
    setPicked(currency);
    try {
      if (currency === PRICE_CURRENCY) localStorage.removeItem(CURRENCY_KEY);
      else localStorage.setItem(CURRENCY_KEY, currency);
    } catch {
      // Storage refused (private browsing): the choice lasts this visit.
    }
  }, []);

  const value = useMemo(() => {
    // USD while the picked currency has no rate (yet): nothing approximate shows.
    const currency = Object.hasOwn(rates, picked) ? picked : PRICE_CURRENCY;
    return {
      currency,
      // The currencies there is a rate for, in the picker's order.
      choices: DISPLAY_CURRENCIES.filter((choice) => Object.hasOwn(rates, choice.code)),
      setCurrency,
      // { perUsd, rateDate } of the shown currency, or null for USD.
      rate: currency === PRICE_CURRENCY ? null : rates[currency],
      // "≈ Rp 3,580,000" for a USD amount, or null.
      approx: (usdAmount) => approxText(usdAmount, currency, rates),
    };
  }, [rates, picked, setCurrency]);

  return <CurrencyContext.Provider value={value}>{children}</CurrencyContext.Provider>;
}
