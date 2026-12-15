// The Claude API behind the price summary (PLAN P2-7). On only when
// ANTHROPIC_API_KEY is set; tests use ./fake.js and dev:local blanks the key.
// It asks once per call and returns the answer's JSON; lib/priceAdvice.js
// builds the request and checks the answer.
import Anthropic, { APIError } from "@anthropic-ai/sdk";

export const PRICE_ADVICE_MODEL = "claude-opus-5-5";

// Every key the price summary reads. Tests and dev:local blank them.
export const PRICE_ADVISOR_KEY_NAMES = ["ANTHROPIC_API_KEY"];

// A declined request is retried server-side on the model Anthropic recommends
// for the kind of refusal, within the same call.
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

// Room for the model's thinking as well as the answer (a few thousand tokens).
const MAX_TOKENS = 16000;

// kind: "refused" (Claude declined), "incomplete" (cut off), "invalid" (not
// JSON), "rejected" (the API refused the request or the key), "unavailable"
// (no answer: network, overload, rate limit). status: the API's HTTP status.
export class PriceAdvisorError extends Error {
  constructor(message, { kind, status = null } = {}) {
    super(message);
    this.name = "PriceAdvisorError";
    this.kind = kind;
    this.status = status;
  }
}

// The answer's JSON from a Messages API response. After a fallback, only the
// text after the last switch is the substitute model's answer.
export const adviceFromResponse = (response) => {
  if (response.stop_reason === "refusal") {
    const category = response.stop_details?.category ?? "no category";
    throw new PriceAdvisorError(`Claude declined (${category})`, { kind: "refused" });
  }
  if (response.stop_reason === "max_tokens") {
    throw new PriceAdvisorError("the answer was cut off at max_tokens", { kind: "incomplete" });
  }
  const blocks = response.content ?? [];
  const lastSwitch = blocks.map((block) => block.type).lastIndexOf("fallback");
  const text = blocks
    .slice(lastSwitch + 1)
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
  try {
    return { output: JSON.parse(text), model: response.model };
  } catch {
    throw new PriceAdvisorError(`the answer is not JSON (stop_reason ${response.stop_reason})`, { kind: "invalid" });
  }
};

const RETRYABLE_STATUSES = new Set([408, 409, 429]);

export const createClaudePriceAdvisor = ({ client }) => ({
  provider: "claude",
  model: PRICE_ADVICE_MODEL,
  advise: async ({ system, prompt, schema }) => {
    let response;
    try {
      response = await client.beta.messages.create({
        model: PRICE_ADVICE_MODEL,
        max_tokens: MAX_TOKENS,
        betas: [FALLBACK_BETA],
        fallbacks: "default",
        output_config: { effort: "medium", format: { type: "json_schema", schema } },
        system,
        messages: [{ role: "user", content: prompt }],
      });
    } catch (error) {
      const status = error instanceof APIError && typeof error.status === "number" ? error.status : null;
      const rejected = status !== null && status >= 400 && status < 500 && !RETRYABLE_STATUSES.has(status);
      throw new PriceAdvisorError(`Claude API: ${error.message}`, { kind: rejected ? "rejected" : "unavailable", status });
    }
    return adviceFromResponse(response);
  },
});

// The adapter for the server's environment, or null when the key is not set.
// The key is passed explicitly, so no other credential on the machine is used.
export const claudePriceAdvisorFromEnv = (env) => {
  const apiKey = typeof env.ANTHROPIC_API_KEY === "string" ? env.ANTHROPIC_API_KEY.trim() : "";
  if (!apiKey) return null;
  return createClaudePriceAdvisor({ client: new Anthropic({ apiKey, timeout: 120_000, maxRetries: 2 }) });
};

// What scripts/harness/dev-local.mjs sets: the key is blanked, so a local
// server never makes a paid call, unless it runs with --claude. Returns the
// variables to overwrite and a line to print (never the key).
export const devLocalAdvisorEnv = (env, { claude = false } = {}) => {
  if (!claude) {
    return {
      overrides: Object.fromEntries(PRICE_ADVISOR_KEY_NAMES.map((name) => [name, ""])),
      notice: "price summary off; add --claude to use ANTHROPIC_API_KEY from .env (each summary is a paid call)",
    };
  }
  if (!claudePriceAdvisorFromEnv(env)) throw new Error("--claude: ANTHROPIC_API_KEY is not set in .env");
  return { overrides: {}, notice: `price summary on (${PRICE_ADVICE_MODEL}; each summary is a paid call)` };
};
