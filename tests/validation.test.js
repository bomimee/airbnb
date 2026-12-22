// PLAN P1-5: request schemas (lib/validation.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bookingRequestSchema,
  blockRequestSchema,
  calendarQuerySchema,
  checkInput,
  propertyRoomsOf,
  villaParamSchema,
} from "../lib/validation.js";

test("the room counts and pool type copied to properties: only values that fit its columns (#63)", () => {
  assert.deepEqual(propertyRoomsOf({ bedrooms: "4", baths: 3.5, poolType: "Private infinity pool" }), {
    bedrooms: 4,
    baths: 3.5,
    poolType: "Private infinity pool",
  });
  assert.deepEqual(propertyRoomsOf({ bedrooms: " 2 ", baths: "2.25", poolType: "" }), { bedrooms: 2, baths: 2.3, poolType: "" });
  assert.deepEqual(propertyRoomsOf({ bedrooms: "4 + den", baths: 100, poolType: "x".repeat(101) }), {
    bedrooms: null,
    baths: null,
    poolType: null,
  });
  assert.deepEqual(propertyRoomsOf({ bedrooms: 0, baths: -1 }), { bedrooms: null, baths: null, poolType: null });
  assert.deepEqual(propertyRoomsOf({ bedrooms: 2.5 }), { bedrooms: null, baths: null, poolType: null });
  assert.deepEqual(propertyRoomsOf(null), { bedrooms: null, baths: null, poolType: null });
});

test("villa ids are short slugs: NUL bytes, paths, spaces and long ids are refused", () => {
  for (const ok of ["sunrise", "villa-1a2b3c4d", "Villa_2", "a".repeat(50)]) {
    assert.deepEqual(checkInput(villaParamSchema, { villaId: ok }), { data: { villaId: ok } }, ok);
  }
  for (const bad of ["", "sun\u0000rise", "../sunrise", "sun rise", "a".repeat(51), 7, null, undefined, ["sunrise"]]) {
    assert.match(checkInput(villaParamSchema, { villaId: bad }).error, /^villaId: must be a villa id/, JSON.stringify(bad));
  }
});

const goodBooking = { villaId: "sunrise", checkInDate: "2031-07-08", checkOutDate: "2031-07-10", guests: 2 };

test("a booking request keeps only villaId, dates and guests", () => {
  const { data } = checkInput(bookingRequestSchema, { ...goodBooking, totalAmount: 1, currency: "krw" });
  assert.deepEqual(data, goodBooking);
});

test("a booking request needs a whole number of guests from 1", () => {
  for (const guests of [0, -1, 2.5, "2", null, undefined, [2], Number.NaN]) {
    const { error } = checkInput(bookingRequestSchema, { ...goodBooking, guests });
    assert.match(error ?? "", /^guests: /, JSON.stringify(guests));
  }
});

test("a booking request needs real YYYY-MM-DD dates, check-out after check-in, at most 365 nights", () => {
  for (const [checkInDate, checkOutDate] of [
    ["2031-02-29", "2031-03-02"],
    ["20310708", "20310710"],
    ["today", "2031-07-10"],
    [20310708, "2031-07-10"],
    [["2031-07-08"], "2031-07-10"],
    ["2031-07-08", undefined],
    ["2031-07-10", "2031-07-08"],
    ["2031-07-08", "2031-07-08"],
    ["2031-07-08", "9999-12-31"],
    ["2031-07-08", "2032-07-08"], // 366 nights
  ]) {
    const { error } = checkInput(bookingRequestSchema, { ...goodBooking, checkInDate, checkOutDate });
    assert.match(error ?? "", /^checkInDate\/checkOutDate: /, `${checkInDate}..${checkOutDate}`);
  }
  assert.ok(checkInput(bookingRequestSchema, { ...goodBooking, checkOutDate: "2032-07-07" }).data, "365 nights");
});

test("a request body that is not an object is a 400 too", () => {
  for (const body of [null, undefined, [], "text", 3]) {
    assert.ok(checkInput(bookingRequestSchema, body).error, JSON.stringify(body));
  }
});

test("calendar and block ranges keep their limits; a block reason is optional text up to 500 characters", () => {
  assert.ok(checkInput(calendarQuerySchema, { from: "2031-07-08", to: "2032-07-08" }).data, "366 nights");
  assert.match(checkInput(calendarQuerySchema, { from: "2031-07-08", to: "2032-07-09" }).error, /^from\/to: .*366/);
  const block = { startDate: "2031-07-08", endDate: "2031-07-09" };
  for (const reason of [undefined, null, "", "maintenance", "x".repeat(500)]) {
    assert.ok(checkInput(blockRequestSchema, { ...block, reason }).data, JSON.stringify(reason));
  }
  for (const reason of ["x".repeat(501), 5, { text: "x" }]) {
    assert.match(checkInput(blockRequestSchema, { ...block, reason }).error, /^reason: /, JSON.stringify(reason));
  }
});
