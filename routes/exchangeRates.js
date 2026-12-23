// Exchange rates for approximate prices (PLAN P7-3). Anyone reads them: the
// guest screens add "≈ Rp 3,580,000" next to USD prices in the currency the
// guest picks (src/context/CurrencyProvider.jsx). Only rates at most a week
// old are given (lib/currency.js publicRates); the rates job keeps them
// (lib/jobs.js runExchangeRateUpdate). Prices and payments stay in USD.
import express from "express";
import { getExchangeRates } from "../db.js";
import { publicRates } from "../lib/currency.js";
import { todayInVillaTz } from "../lib/dates.js";
import { errorForLog } from "../lib/redact.js";

const router = express.Router();

// { base: "USD", rates: { CODE: { perUsd, rateDate } } }; rates is empty
// before the first fetch, or when every rate is too old.
router.get("/api/exchange-rates", async (req, res) => {
  try {
    const answer = publicRates(await getExchangeRates(), todayInVillaTz());
    // The rates change a few times a day at most.
    res.set("Cache-Control", "public, max-age=3600");
    res.json(answer);
  } catch (error) {
    console.error("Failed to read the exchange rates:", errorForLog(error));
    res.status(500).json({ error: "Failed to read the exchange rates" });
  }
});

export default router;
