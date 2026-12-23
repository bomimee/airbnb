// A stand-in for ./frankfurter.js in tests and `npm run e2e` (PLAN P7-3): the
// same method, no network. Tests steer the next answers with nextAnswer and
// read what was asked in `calls`.
import { ExchangeRateError, PRICE_CURRENCY, parseRateAnswer } from "../currency.js";

// Round numbers near real rates, one per display currency.
export const FAKE_RATES = {
  IDR: 16000,
  AUD: 1.5,
  NZD: 1.7,
  SGD: 1.35,
  EUR: 0.9,
  GBP: 0.8,
  KRW: 1400,
  JPY: 150,
  CNY: 7.2,
  INR: 85,
};

export const createFakeExchangeRates = ({ rates = FAKE_RATES } = {}) => {
  const calls = [];
  const plans = [];
  return {
    provider: "fake",
    calls,
    // The next answer (first in, first used):
    //   { rates, rateDate }   these rates, for this day (default: `rates`, today)
    //   { error }             the call fails with this message
    nextAnswer: (plan) => plans.push(plan),
    latest: async ({ today }) => {
      calls.push({ today });
      const plan = plans.shift() ?? {};
      if (plan.error) throw new ExchangeRateError(plan.error);
      return parseRateAnswer({ amount: 1, base: PRICE_CURRENCY, date: plan.rateDate ?? today, rates: plan.rates ?? rates }, { today });
    },
  };
};
