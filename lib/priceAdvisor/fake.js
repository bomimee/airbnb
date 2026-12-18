// A stand-in for ./claude.js in tests (PLAN P2-7): the same method, no
// network. Tests steer the next answers with nextAnswer and read what was
// sent in `calls`.
import { PriceAdvisorError } from "./claude.js";

export const FAKE_ADVICE = {
  summary: "비교한 숙소와 요금이 비슷합니다.",
  suggestions: [],
};

export const createFakePriceAdvisor = () => {
  const calls = [];
  const plans = [];
  return {
    provider: "fake",
    model: "fake-price-advisor",
    calls,
    // The next answer (first in, first used):
    //   { output }                      the answer's JSON (default FAKE_ADVICE)
    //   { error: { kind, status } }     the call fails (see PriceAdvisorError)
    //   { delayMs }                     the answer comes slowly
    //   { until }                       the answer waits for this promise (the test releases it)
    nextAnswer: (plan) => plans.push(plan),
    advise: async (request) => {
      calls.push(request);
      const plan = plans.shift() ?? {};
      if (plan.delayMs) await new Promise((resolve) => setTimeout(resolve, plan.delayMs));
      if (plan.until) await plan.until;
      if (plan.error) {
        throw new PriceAdvisorError(`fake: ${plan.error.kind}`, { kind: plan.error.kind, status: plan.error.status ?? null });
      }
      return { output: plan.output ?? FAKE_ADVICE, model: "fake-price-advisor" };
    },
  };
};
