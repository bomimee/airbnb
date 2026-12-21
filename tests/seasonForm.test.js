// PLAN P2-9: what the host's season form sends and how the list labels a
// season's price. Pure functions from src/utils/seasonForm.js, no DOM.
import { test } from "node:test";
import assert from "node:assert/strict";
import { newSeasonDraft, seasonBodyOf, seasonDraftOf, seasonPriceLabel } from "../src/utils/seasonForm.js";

const draft = (fields) => ({ ...newSeasonDraft({ startDate: "2031-07-01", endDate: "2031-07-31" }), name: "Peak", ...fields });

test("a new season starts at a fixed weekday price; the weekend price is optional and sent as null when empty", () => {
  assert.equal(newSeasonDraft().mode, "fixed");
  assert.deepEqual(seasonBodyOf(draft({ price: "250", weekendPrice: "320.5" })).body, {
    name: "Peak",
    startDate: "2031-07-01",
    endDate: "2031-07-31",
    yearly: false,
    pricePerNight: 250,
    weekendPricePerNight: 320.5,
    minNights: null,
  });
  assert.equal(seasonBodyOf(draft({ price: "250", weekendPrice: " " })).body.weekendPricePerNight, null);
  assert.match(seasonBodyOf(draft({ price: "", weekendPrice: "300" })).error, /평일 1박 요금/);
  assert.match(seasonBodyOf(draft({ price: "250", weekendPrice: "abc" })).error, /주말 1박 요금/);

  // A percentage season sends no weekend price, whatever was typed before switching.
  const percent = seasonBodyOf(draft({ mode: "percent", percent: "20", weekendPrice: "300" })).body;
  assert.equal(percent.adjustRate, 0.2);
  assert.equal("weekendPricePerNight" in percent, false);
  assert.equal("pricePerNight" in percent, false);
});

test("a saved season opens with its weekend price, and the list shows both prices", () => {
  const saved = {
    id: 7,
    name: "Peak",
    start_date: "2031-07-01",
    end_date: "2031-07-31",
    yearly: false,
    price_per_night: "250.00",
    weekend_price: "320.50",
    adjust_rate: null,
    min_nights: null,
  };
  assert.equal(seasonDraftOf(saved).weekendPrice, "320.5");
  assert.equal(seasonDraftOf({ ...saved, weekend_price: null }).weekendPrice, "");
  assert.equal(seasonPriceLabel(saved), "평일 $250 · 주말(금·토 밤) $320.5");
  assert.equal(seasonPriceLabel({ ...saved, weekend_price: null }), "1박 $250");
  assert.equal(seasonPriceLabel({ ...saved, price_per_night: null, weekend_price: null, adjust_rate: "0.2000" }), "평소 요금 +20%");
});
