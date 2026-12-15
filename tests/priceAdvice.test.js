// PLAN P2-7: the comparison of P2-6 goes to Claude for a summary in Korean and
// price suggestions. Only the comparison is sent (no links, names, notes,
// guests or bookings). The answer is checked against the pricing form's limits
// and never changes a price. No test calls the network: the Claude adapter is
// given a stand-in client.
import { test } from "node:test";
import assert from "node:assert/strict";
import { APIConnectionError, APIError } from "@anthropic-ai/sdk";
import { marketReport } from "../lib/marketComparison.js";
import { PRICE_ADVICE_SCHEMA, SUGGESTION_FIELDS, priceAdviceRequest, readPriceAdvice } from "../lib/priceAdvice.js";
import {
  adviceFromResponse,
  claudePriceAdvisorFromEnv,
  createClaudePriceAdvisor,
  devLocalAdvisorEnv,
  PRICE_ADVICE_MODEL,
  PriceAdvisorError,
} from "../lib/priceAdvisor/claude.js";

const today = "2026-12-15";
const ours = { bedrooms: 3, weekdayPrice: 180, weekendPrice: 220, weeklyDiscount: 0.1, monthlyDiscount: 0.2, cleaningFee: 50 };
const listing = (overrides) => ({
  id: 1,
  url: "https://www.airbnb.com/rooms/111?adults=2",
  name: "Villa Kayu",
  bedrooms: 3,
  baths: 3,
  maxGuests: 6,
  privatePool: true,
  area: "Canggu",
  weekdayPrice: 200,
  weekendPrice: 250,
  weeklyDiscount: 0.1,
  monthlyDiscount: 0.25,
  cleaningFee: 60,
  checkedOn: "2026-12-01",
  note: "asked the owner by phone",
  createdAt: "2026-12-01T03:00:00.000Z",
  updatedAt: "2026-12-01T03:00:00.000Z",
  ...overrides,
});
const report = marketReport({
  ours,
  listings: [
    listing({ id: 1 }),
    listing({
      id: 2,
      url: "https://www.booking.com/hotel/id/laut.html",
      name: "Villa Laut",
      weekdayPrice: 160,
      weekendPrice: null,
      weeklyDiscount: 0,
      monthlyDiscount: 0,
      cleaningFee: null,
      privatePool: null,
      area: "",
      checkedOn: "2026-09-01",
      note: "",
    }),
    listing({ id: 3, url: "https://www.agoda.com/big-villa", name: "Big Villa", bedrooms: 5 }),
  ],
  today,
});

test("the request carries the comparison and the villa's prices, and nothing the host typed about a listing but its specs", () => {
  const request = priceAdviceRequest(report, { today, villa: { maxGuests: 6, baths: 3 } });
  assert.equal(typeof request.system, "string");
  assert.deepEqual(request.schema, PRICE_ADVICE_SCHEMA);
  const data = JSON.parse(request.prompt);
  assert.equal(data.today, today);
  assert.equal(data.currency, "USD");
  assert.equal(data.rules.maxDiscountPercent, 20);
  assert.equal(data.rules.staleAfterDays, 60);
  assert.deepEqual(data.ourVilla, {
    bedrooms: 3,
    baths: 3,
    maxGuests: 6,
    weekdayPrice: 180,
    weekendPrice: 220,
    weeklyDiscountPercent: 10,
    monthlyDiscountPercent: 20,
    cleaningFee: 50,
  });
  // Only the listings with the villa's bedroom count, by letter.
  assert.deepEqual(data.listings.map((l) => l.label), ["A", "B"]);
  assert.deepEqual(data.listings[1], {
    label: "B",
    platform: "Booking.com",
    bedrooms: 3,
    baths: 3,
    maxGuests: 6,
    privatePool: null,
    area: null,
    weekdayPrice: 160,
    weekendPrice: null,
    weeklyDiscountPercent: 0,
    monthlyDiscountPercent: 0,
    cleaningFee: null,
    checkedOn: "2026-09-01",
    stale: true,
  });
  // Rows as the screen shows them; discounts in percent and points.
  const row = (item) => data.comparison.find((r) => r.item === item);
  assert.deepEqual(row("weekdayPrice"), { item: "weekdayPrice", unit: "USD", ours: 180, median: 180, min: 160, max: 200, count: 2, difference: 0 });
  assert.deepEqual(row("monthlyDiscount"), { item: "monthlyDiscount", unit: "percent", ours: 20, median: 12.5, min: 0, max: 25, count: 2, difference: 7.5 });
  assert.equal(data.comparison.length, report.comparison.rows.length);

  const sent = request.system + request.prompt;
  for (const secret of ["airbnb.com/rooms", "adults=2", "Villa Kayu", "Villa Laut", "by phone", "Big Villa", "agoda"]) {
    assert.ok(!sent.includes(secret), secret);
  }
});

test("the villa's specs are left out when unknown, and there is no request without a comparable listing", () => {
  const data = JSON.parse(priceAdviceRequest(report, { today, villa: {} }).prompt);
  assert.equal(data.ourVilla.baths, null);
  assert.equal(data.ourVilla.maxGuests, null);
  const none = marketReport({ ours, listings: [listing({ bedrooms: 5 })], today });
  assert.throws(() => priceAdviceRequest(none, { today, villa: {} }), RangeError);
});

test("suggestions are kept only when the pricing form would take them and they change a value", () => {
  const advice = readPriceAdvice(
    {
      summary: "  평일 요금은 중앙값과 같습니다.  ",
      suggestions: [
        { field: "weekendPrice", value: 239.999, reason: " 주말 수요 " },
        { field: "weeklyDiscountPercent", value: 12.5, reason: "7박 평균이 높습니다" },
        { field: "monthlyDiscountPercent", value: 25, reason: "상한을 넘음" },
        { field: "weekdayPrice", value: 180, reason: "지금과 같음" },
        { field: "weekendPrice", value: 260, reason: "같은 항목 두 번째" },
        { field: "cleaningFee", value: -5, reason: "음수" },
        { field: "taxRate", value: 10, reason: "모르는 항목" },
        { field: "weekdayPrice", value: 0.5, reason: "1달러 미만" },
        { field: "weekdayPrice", value: 100001, reason: "상한 초과" },
        "not an object",
        { field: "cleaningFee", value: "40", reason: "숫자가 아님" },
        { field: "cleaningFee", value: 0, reason: "청소비 없음" },
        { field: "weekdayPrice", value: 195, reason: "" },
      ],
    },
    ours,
  );
  assert.deepEqual(advice, {
    summary: "평일 요금은 중앙값과 같습니다.",
    suggestions: [
      { field: "weekendPrice", current: 220, suggested: 240, reason: "주말 수요" },
      { field: "weeklyDiscount", current: 0.1, suggested: 0.125, reason: "7박 평균이 높습니다" },
      { field: "cleaningFee", current: 50, suggested: 0, reason: "청소비 없음" },
      { field: "pricePerNight", current: 180, suggested: 195, reason: "" },
    ],
  });
});

test("a weekend price is a change only when it differs from what weekend nights cost now", () => {
  const noWeekendPrice = { ...ours, weekendPrice: null };
  const advice = readPriceAdvice(
    {
      summary: "요약",
      suggestions: [
        { field: "weekendPrice", value: 180, reason: "평일과 같음" },
        { field: "weekendPrice", value: 210, reason: "주말을 올림" },
      ],
    },
    noWeekendPrice,
  );
  assert.deepEqual(advice.suggestions, [{ field: "weekendPrice", current: null, suggested: 210, reason: "주말을 올림" }]);
});

test("an answer without a summary or a suggestion list is not read", () => {
  for (const output of [null, "text", [], {}, { summary: "", suggestions: [] }, { summary: "  ", suggestions: [] }, { summary: 5, suggestions: [] }, { summary: "요약" }, { summary: "요약", suggestions: {} }]) {
    assert.equal(readPriceAdvice(output, ours), null, JSON.stringify(output));
  }
});

test("the answer's schema is one structured outputs take: closed objects, the five fields, no numeric or length limits", () => {
  assert.deepEqual(SUGGESTION_FIELDS, ["weekdayPrice", "weekendPrice", "weeklyDiscountPercent", "monthlyDiscountPercent", "cleaningFee"]);
  assert.deepEqual(PRICE_ADVICE_SCHEMA.required, ["summary", "suggestions"]);
  const item = PRICE_ADVICE_SCHEMA.properties.suggestions.items;
  assert.deepEqual(item.properties.field.enum, SUGGESTION_FIELDS);
  assert.deepEqual(item.required, ["field", "value", "reason"]);
  const objects = [];
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.type === "object") objects.push(node);
    for (const key of ["minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems", "multipleOf"]) {
      assert.ok(!(key in node), key);
    }
    Object.values(node).forEach(walk);
  };
  walk(PRICE_ADVICE_SCHEMA);
  assert.equal(objects.length, 2);
  for (const object of objects) assert.equal(object.additionalProperties, false);
});

const fakeClient = (answer) => {
  const sent = [];
  return {
    sent,
    beta: {
      messages: {
        create: async (params) => {
          sent.push(params);
          if (answer instanceof Error) throw answer;
          return answer;
        },
      },
    },
  };
};
const textAnswer = (text, extra = {}) => ({
  model: PRICE_ADVICE_MODEL,
  stop_reason: "end_turn",
  content: [{ type: "thinking", thinking: "", signature: "sig" }, { type: "text", text }],
  ...extra,
});

test("the Claude adapter asks Claude Opus 5.5 for JSON in the schema, with the default refusal fallback", async () => {
  assert.equal(PRICE_ADVICE_MODEL, "claude-opus-5-5");
  const client = fakeClient(textAnswer('{"summary":"요약","suggestions":[]}'));
  const advisor = createClaudePriceAdvisor({ client });
  assert.equal(advisor.model, PRICE_ADVICE_MODEL);
  const answer = await advisor.advise({ system: "system text", prompt: "{\"a\":1}", schema: PRICE_ADVICE_SCHEMA });
  assert.deepEqual(answer, { output: { summary: "요약", suggestions: [] }, model: PRICE_ADVICE_MODEL });
  assert.equal(client.sent.length, 1);
  const params = client.sent[0];
  assert.equal(params.model, PRICE_ADVICE_MODEL);
  assert.deepEqual(params.betas, ["server-side-fallback-2026-07-01"]);
  assert.equal(params.fallbacks, "default");
  assert.deepEqual(params.output_config, { effort: "medium", format: { type: "json_schema", schema: PRICE_ADVICE_SCHEMA } });
  assert.equal(params.system, "system text");
  assert.deepEqual(params.messages, [{ role: "user", content: "{\"a\":1}" }]);
  assert.ok(Number.isInteger(params.max_tokens) && params.max_tokens >= 4000);
  assert.equal("thinking" in params, false, "Claude Opus 5.5 always thinks; effort sets how much");
});

test("a refusal, a cut-off answer or one that is not JSON is an error; after a fallback the substitute's text is read", () => {
  const kindOf = (fn) => {
    try {
      fn();
    } catch (error) {
      assert.ok(error instanceof PriceAdvisorError);
      return error.kind;
    }
    return "no error";
  };
  assert.equal(kindOf(() => adviceFromResponse({ ...textAnswer(""), content: [], stop_reason: "refusal", stop_details: { category: "cyber" } })), "refused");
  assert.equal(kindOf(() => adviceFromResponse(textAnswer('{"summary":"cut', { stop_reason: "max_tokens" }))), "incomplete");
  assert.equal(kindOf(() => adviceFromResponse(textAnswer("not json"))), "invalid");
  assert.equal(kindOf(() => adviceFromResponse({ ...textAnswer(""), content: [] })), "invalid");

  const afterFallback = adviceFromResponse({
    model: "claude-opus-5",
    stop_reason: "end_turn",
    content: [
      { type: "text", text: '{"summary":"partial' },
      { type: "fallback", from: { model: PRICE_ADVICE_MODEL }, to: { model: "claude-opus-5" } },
      { type: "text", text: '{"summary":"대체 모델","suggestions":[]}' },
    ],
  });
  assert.deepEqual(afterFallback, { output: { summary: "대체 모델", suggestions: [] }, model: "claude-opus-5" });
});

test("API errors: a refused key or request is 'rejected', an outage or rate limit 'unavailable'", async () => {
  const kindOf = async (error) => {
    try {
      await createClaudePriceAdvisor({ client: fakeClient(error) }).advise({ system: "s", prompt: "{}", schema: PRICE_ADVICE_SCHEMA });
    } catch (caught) {
      assert.ok(caught instanceof PriceAdvisorError);
      return [caught.kind, caught.status];
    }
    return ["no error"];
  };
  const apiError = (status) =>
    APIError.generate(status, { type: "error", error: { type: "some_error", message: "m" } }, "m", new Headers());
  assert.deepEqual(await kindOf(apiError(401)), ["rejected", 401]);
  assert.deepEqual(await kindOf(apiError(400)), ["rejected", 400]);
  assert.deepEqual(await kindOf(apiError(429)), ["unavailable", 429]);
  assert.deepEqual(await kindOf(apiError(529)), ["unavailable", 529]);
  assert.deepEqual(await kindOf(new APIConnectionError({ message: "offline" })), ["unavailable", null]);
});

test("the server uses Claude only when ANTHROPIC_API_KEY is set; dev:local blanks it unless --claude", () => {
  assert.equal(claudePriceAdvisorFromEnv({}), null);
  assert.equal(claudePriceAdvisorFromEnv({ ANTHROPIC_API_KEY: "  " }), null);
  const advisor = claudePriceAdvisorFromEnv({ ANTHROPIC_API_KEY: "sk-ant-test-not-a-key" });
  assert.equal(advisor.provider, "claude");
  assert.equal(advisor.model, PRICE_ADVICE_MODEL);

  const env = { ANTHROPIC_API_KEY: "sk-ant-test-not-a-key" };
  assert.deepEqual(devLocalAdvisorEnv(env).overrides, { ANTHROPIC_API_KEY: "" });
  assert.deepEqual(devLocalAdvisorEnv(env, { claude: true }).overrides, {});
  assert.match(devLocalAdvisorEnv(env, { claude: true }).notice, /on/);
  assert.ok(!devLocalAdvisorEnv(env, { claude: true }).notice.includes("sk-ant"), "never prints the key");
  assert.throws(() => devLocalAdvisorEnv({}, { claude: true }), /ANTHROPIC_API_KEY/);
});
