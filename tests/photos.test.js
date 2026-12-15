// Villa photos copied from villa_configs into property_photos (PLAN P4-6, #67).
// The server runs the copy on every boot and on the admin's
// POST /api/admin/migrate; it used to add every photo in villa_configs again
// each time (property_photos has no unique key for ON CONFLICT to hit).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv } from "./helpers/testEnv.js";

let env;
let host;
let migrateVillaConfigsToNewTables;
before(async () => {
  env = await startTestEnv();
  host = await env.createUser({ role: "host" });
  ({ migrateVillaConfigsToNewTables } = await import("../db.js"));
});
after(() => env?.stop());

const COVER = "https://photos.example.test/cover.jpg";
const G1 = "https://photos.example.test/garden.jpg";
const G2 = "https://photos.example.test/terrace.jpg";
const P1 = "https://photos.example.test/pool.jpg";
const PHOTO_CONFIG = {
  image: COVER,
  gallery: [G1, G2],
  spaceSections: [{ id: "pool", label: "Pool", photos: [P1] }],
};

const photosOf = async (villaId) => (await env.api(`/api/properties/${villaId}/photos`)).json;
const sectionsOf = async (villaId) => (await env.api(`/api/properties/${villaId}/sections`)).json;
const coversOf = (photos) => photos.filter((photo) => photo.is_cover).map((photo) => photo.image_url);

// A villa only in villa_configs, with photos there, as before its first boot.
const villaOnlyInConfigs = async () => {
  const villaId = await env.seedVilla();
  await env.pool.query("DELETE FROM properties WHERE villa_id = $1", [villaId]);
  await env.pool.query("UPDATE villa_configs SET config = config || $2::jsonb WHERE villa_id = $1", [
    villaId,
    JSON.stringify(PHOTO_CONFIG),
  ]);
  return villaId;
};

test("a villa's photos are copied from villa_configs once; later boots and the admin's migrate add none (PLAN P4-6)", async () => {
  const villaId = await villaOnlyInConfigs();
  await migrateVillaConfigsToNewTables();
  const first = await photosOf(villaId);
  assert.deepEqual(first.map((photo) => photo.image_url).sort(), [COVER, G1, G2, P1].sort());
  assert.deepEqual(coversOf(first), [COVER]);
  assert.equal((await sectionsOf(villaId)).length, 1);

  await migrateVillaConfigsToNewTables();
  const admin = await env.createUser({ role: "admin" });
  assert.equal((await env.api("/api/admin/migrate", { method: "POST", token: admin.token })).status, 200);
  const later = await photosOf(villaId);
  assert.deepEqual(later.map((photo) => photo.id), first.map((photo) => photo.id), "the same rows, none added");
  assert.deepEqual(coversOf(later), [COVER]);
  assert.equal((await sectionsOf(villaId)).length, 1);
});

test("after a boot the cover the host chose and the photos the host removed stay that way", async () => {
  const villaId = await villaOnlyInConfigs();
  await migrateVillaConfigsToNewTables();
  const photos = await photosOf(villaId);
  const terrace = photos.find((photo) => photo.image_url === G2);
  const garden = photos.find((photo) => photo.image_url === G1);
  const base = `/api/properties/${villaId}/photos`;
  assert.equal((await env.api(`${base}/${terrace.id}/set-cover`, { method: "POST", token: host.token })).status, 200);
  assert.equal((await env.api(`${base}/${garden.id}`, { method: "DELETE", token: host.token })).status, 200);

  await migrateVillaConfigsToNewTables();
  const after = await photosOf(villaId);
  assert.deepEqual(coversOf(after), [G2]);
  assert.equal(after.some((photo) => photo.image_url === G1), false, "the removed photo is not back");
  assert.equal(after.length, 3);
});

test("a villa already in properties gets no photos from villa_configs on boot", async () => {
  // Its photos are the host's (property_photos); the copy in villa_configs is
  // only a fallback for screens, not a source to add from again.
  const villaId = await env.seedVilla();
  await env.pool.query("UPDATE villa_configs SET config = config || $2::jsonb WHERE villa_id = $1", [
    villaId,
    JSON.stringify(PHOTO_CONFIG),
  ]);
  await migrateVillaConfigsToNewTables();
  assert.deepEqual(await photosOf(villaId), []);
  assert.deepEqual(await sectionsOf(villaId), []);
});
