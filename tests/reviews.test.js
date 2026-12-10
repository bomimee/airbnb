import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";

let env;
let guest;
let stranger;
before(async () => {
  env = await startTestEnv();
  guest = await env.createUser();
  stranger = await env.createUser();
});
after(() => env?.stop());

const postReview = (token, villaId, rating, comment) =>
  env.api(`/api/properties/${villaId}/reviews`, { token, body: { rating, comment } });
const editReview = (token, reviewId, rating, comment) =>
  env.api(`/api/reviews/${reviewId}`, { method: "PUT", token, body: { rating, comment } });
const deleteReview = (token, reviewId) =>
  env.api(`/api/reviews/${reviewId}`, { method: "DELETE", token });

const villaWithCompletedStay = async (guestId) => {
  const villaId = await env.seedVilla();
  await env.seedBooking({
    villaId, guestId, checkIn: daysFromNow(-10), checkOut: daysFromNow(-7), bookingStatus: "completed",
  });
  return villaId;
};

test("only a guest with a completed stay can review the villa", async () => {
  const villaId = await villaWithCompletedStay(guest.id);
  assert.equal((await postReview(stranger.token, villaId, 5, "Never stayed")).status, 403);

  const created = await postReview(guest.token, villaId, 5, "Lovely stay");
  assert.equal(created.status, 201);
  assert.equal(created.json.review.guest_id, guest.id);
});

test("a guest can edit their own review; someone else cannot", async () => {
  const villaId = await villaWithCompletedStay(guest.id);
  const reviewId = (await postReview(guest.token, villaId, 5, "Lovely stay")).json.review.id;

  assert.equal((await editReview(stranger.token, reviewId, 1, "Defaced")).status, 404);

  const edited = await editReview(guest.token, reviewId, 4, "Still lovely");
  assert.equal(edited.status, 200);
  assert.equal(edited.json.review.rating, 4);
  assert.equal(edited.json.review.comment, "Still lovely");
});

test("a guest can delete their own review; someone else cannot", async () => {
  const villaId = await villaWithCompletedStay(guest.id);
  const reviewId = (await postReview(guest.token, villaId, 5, "Lovely stay")).json.review.id;

  assert.equal((await deleteReview(stranger.token, reviewId)).status, 404);
  assert.equal((await env.api(`/api/properties/${villaId}/reviews`)).json.reviews.length, 1);

  assert.equal((await deleteReview(guest.token, reviewId)).status, 200);
  assert.equal((await env.api(`/api/properties/${villaId}/reviews`)).json.reviews.length, 0);
});
