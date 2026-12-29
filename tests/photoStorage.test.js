// PLAN P5-4: villa photos live on Cloudinary, not in the database.
//   - the host's browser gets a signed upload form (POST /api/photo-uploads),
//     uploads the photo straight to Cloudinary, and adds it with Cloudinary's
//     answer; the server checks that answer's signature and that the photo was
//     uploaded with a form it signed, and builds the address itself;
//   - removing a photo removes it from Cloudinary too, after answering;
//   - without Cloudinary settings, adding photos is refused (503) and the site
//     still shows the photos it has;
//   - the villa content page saves its fields only (checked, under 1 MB, #99):
//     the old photo fields are ignored, unknown fields refused;
//   - the photos held as data URLs move to Cloudinary with
//     scripts/move-photos-to-storage.mjs (lib/photoMove.js).
// Cloudinary is lib/photoStorage/fakeCloudinary.js: no test calls it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv } from "./helpers/testEnv.js";
import { createFakeCloudinary } from "../lib/photoStorage/fakeCloudinary.js";
import { createCloudinaryStorage, signParams, PhotoStorageError } from "../lib/photoStorage/cloudinary.js";
import { photoStorageSettings, devLocalPhotoStorageEnv, PHOTO_STORAGE_KEY_NAMES } from "../lib/photoStorage/config.js";
import { movePhotosToStorage, photoMoveReport, oldConfigPhotoCount } from "../lib/photoMove.js";

let env;
let server;
let db;
let host;
let guest;
let villaId;
let cloud;
let storage;
let deletions;

before(async () => {
  env = await startTestEnv();
  server = await import("../server.js");
  db = await import("../db.js");
  deletions = await import("../lib/photoStorage/deletions.js");
  host = await env.createUser({ role: "host" });
  guest = await env.createUser();
  villaId = await env.seedVilla({ price: 100 });
  cloud = createFakeCloudinary();
  storage = createCloudinaryStorage(cloud.settings, { fetch: cloud.fetch, now: cloud.now });
  server.setPhotoStorage(storage);
});
after(() => env?.stop());

const jpeg = `data:image/jpeg;base64,/9j/${"A".repeat(400)}`;
// sha1("public_id=sentilow/0123456789abcdef01234567&version=1700000000" + "abcd")
const KNOWN_ANSWER_SIGNATURE = "99fd231146a82f5f4617b0da842876e606c6ee9c";
const asHost = (path, options = {}) => env.api(path, { token: host.token, ...options });
const uploadForm = async () => {
  const res = await asHost("/api/photo-uploads", { method: "POST" });
  assert.equal(res.status, 200, res.text);
  return res.json;
};
// What the host's browser does: the photo to Cloudinary with a signed form.
const uploaded = async (file = jpeg) => {
  const { status, body } = cloud.receiveUpload({ ...(await uploadForm()).fields, file });
  assert.equal(status, 200, JSON.stringify(body));
  return body;
};
const addPhoto = (body, villa = villaId) => asHost(`/api/properties/${villa}/photos`, { body });
const propertyIdOf = async (villa) => Number((await env.pool.query("SELECT id FROM properties WHERE villa_id = $1", [villa])).rows[0].id);
// The queued removal of a stored photo (030, #109), and moving its last try back.
const queued = async (storageKey) =>
  (await env.pool.query("SELECT attempts, last_error FROM photo_deletions WHERE storage_key = $1", [storageKey])).rows;
const sinceLastTry = (storageKey, minutes) =>
  env.pool.query(
    `UPDATE photo_deletions SET created_at = NOW() - make_interval(mins => $2),
            last_tried_at = CASE WHEN last_tried_at IS NULL THEN NULL ELSE NOW() - make_interval(mins => $2) END
      WHERE storage_key = $1`,
    [storageKey, minutes],
  );
const withoutStorage = async (fn) => {
  server.setPhotoStorage(null);
  try {
    await fn();
  } finally {
    server.setPhotoStorage(storage);
  }
};

test("Cloudinary's signature: its documented example", () => {
  // cloudinary.com/documentation/authentication_signatures
  const params = { eager: "w_400,h_300,c_pad|w_260,h_200,c_crop", public_id: "sample_image", timestamp: 1315060510 };
  assert.equal(signParams(params, "abcd"), "bfd09f95f331f558cbd1320e67aa8d488770583e");
  // file, cloud_name, resource_type and api_key, and empty values, are not signed.
  assert.equal(
    signParams({ ...params, file: "data:...", api_key: "1", cloud_name: "c", resource_type: "image", folder: "", tags: undefined }, "abcd"),
    "bfd09f95f331f558cbd1320e67aa8d488770583e",
  );
  assert.equal(signParams({ allowed_formats: ["jpg", "png"] }, "s"), signParams({ allowed_formats: "jpg,png" }, "s"));

  // Cloudinary's answer to an upload is signed as sha1("public_id=<id>&version=<v>" + secret)
  // (its Node SDK's verify_api_response_signature); this one worked out by hand.
  const own = createCloudinaryStorage({ cloudName: "c", apiKey: "k", apiSecret: "abcd", folder: "sentilow" });
  const answer = { public_id: "sentilow/0123456789abcdef01234567", version: 1700000000, format: "jpg" };
  assert.equal(own.isOwnUpload({ ...answer, signature: "1f8d9bda44d39aa9b4f7e9b55c8aa3f3b0a4d0fd" }), false);
  assert.equal(own.isOwnUpload({ ...answer, signature: KNOWN_ANSWER_SIGNATURE }), true);
});

test("photo storage settings: all three keys or none; a folder of its own for dev:local", () => {
  assert.equal(photoStorageSettings({}).enabled, false);
  assert.match(photoStorageSettings({ CLOUDINARY_CLOUD_NAME: "a" }).problem, /CLOUDINARY_API_KEY/);
  const full = { CLOUDINARY_CLOUD_NAME: " demo ", CLOUDINARY_API_KEY: "123", CLOUDINARY_API_SECRET: "s" };
  assert.deepEqual(photoStorageSettings(full), {
    enabled: true,
    provider: "cloudinary",
    cloudName: "demo",
    apiKey: "123",
    apiSecret: "s",
    folder: "sentilow",
  });
  assert.equal(photoStorageSettings({ ...full, CLOUDINARY_FOLDER: "site/villas" }).folder, "site/villas");
  for (const folder of ["../x", "a b", "a//b", "/a", "a/"]) {
    assert.equal(photoStorageSettings({ ...full, CLOUDINARY_FOLDER: folder }).enabled, false, folder);
  }
  assert.equal(photoStorageSettings({ ...full, CLOUDINARY_CLOUD_NAME: "https://res.cloudinary.com/demo" }).enabled, false);

  const off = devLocalPhotoStorageEnv(full);
  assert.deepEqual(Object.keys(off.overrides).sort(), [...PHOTO_STORAGE_KEY_NAMES].sort());
  assert.ok(Object.values(off.overrides).every((value) => value === ""));
  assert.deepEqual(devLocalPhotoStorageEnv(full, { cloudinary: true }).overrides, { CLOUDINARY_FOLDER: "sentilow-dev" });
  assert.throws(() => devLocalPhotoStorageEnv({}, { cloudinary: true }), /--cloudinary/);
});

test("an upload form is for hosts only, signed, with an id of its own each time", async () => {
  assert.equal((await env.api("/api/photo-uploads", { method: "POST" })).status, 401);
  assert.equal((await env.api("/api/photo-uploads", { method: "POST", token: guest.token })).status, 403);
  const form = await uploadForm();
  const again = await uploadForm();
  assert.equal(form.uploadUrl, "https://api.cloudinary.com/v1_1/fake-cloud/image/upload");
  assert.match(form.fields.public_id, /^sentilow-test\/[0-9a-f]{24}$/);
  assert.notEqual(form.fields.public_id, again.fields.public_id);
  assert.equal(form.fields.api_key, cloud.settings.apiKey);
  assert.equal(form.fields.allowed_formats, "jpg,png,webp,avif,heic");
  assert.ok(!JSON.stringify(form).includes(cloud.settings.apiSecret), "the secret never leaves the server");
  // The form cannot be changed: Cloudinary refuses another id or other formats.
  assert.equal(cloud.receiveUpload({ ...form.fields, public_id: "sentilow-test/other", file: jpeg }).status, 401);
  assert.equal(cloud.receiveUpload({ ...form.fields, allowed_formats: "svg", file: jpeg }).status, 401);
  assert.equal(cloud.receiveUpload({ ...form.fields, file: "data:image/svg+xml;base64,PHN2Zz4=" }).status, 400);
  assert.equal(cloud.receiveUpload({ ...form.fields, overwrite: "true", file: jpeg }).status, 401);
  // Used twice, the form keeps the photo first uploaded with it.
  const first = cloud.receiveUpload({ ...form.fields, file: jpeg }).body;
  const second = cloud.receiveUpload({ ...form.fields, file: `data:image/png;base64,iVBORw0KGgo${"A".repeat(40)}` }).body;
  assert.equal(second.version, first.version);
  assert.equal(second.format, "jpg");
  // It is good for an hour.
  cloud.advance(61 * 60 * 1000);
  assert.equal(cloud.receiveUpload({ ...again.fields, file: jpeg }).status, 400);
  assert.equal(cloud.receiveUpload({ ...(await uploadForm()).fields, file: jpeg }).status, 200);

  await withoutStorage(async () => {
    const off = await asHost("/api/photo-uploads", { method: "POST" });
    assert.equal(off.status, 503);
    assert.equal(off.json.code, "STORAGE_OFF");
  });
});

test("a photo is added with Cloudinary's answer; the server builds its address", async () => {
  const upload = await uploaded();
  const res = await addPhoto({ upload, is_cover: true });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json.image_url, `https://res.cloudinary.com/fake-cloud/image/upload/v${upload.version}/${upload.public_id}.jpg`);
  assert.equal(res.json.storage_key, upload.public_id);
  assert.equal(res.json.is_cover, true);
  const photos = (await env.api(`/api/properties/${villaId}/photos`)).json;
  assert.ok(photos.some((photo) => photo.id === res.json.id && photo.image_url === res.json.image_url));

  // Once only.
  const again = await addPhoto({ upload });
  assert.equal(again.status, 409);
  assert.equal(again.json.code, "PHOTO_ADDED_ALREADY");

  // Only a genuine answer to a form this server signed.
  const other = createFakeCloudinary({ apiSecret: "another-account-secret" });
  const otherStorage = createCloudinaryStorage(other.settings, { fetch: other.fetch, now: other.now });
  const foreign = other.receiveUpload({ ...otherStorage.uploadForm().fields, file: jpeg }).body;
  const fresh = await uploaded();
  const elsewhere = { public_id: "elsewhere/0123456789abcdef01234567", version: 5 };
  for (const [what, forged] of [
    ["another version", { ...fresh, version: fresh.version + 1 }],
    ["another id", { ...fresh, public_id: "sentilow-test/0123456789abcdef01234567" }],
    ["another account's upload", foreign],
    ["another folder, signed with our secret", { ...elsewhere, format: "jpg", signature: signParams(elsewhere, cloud.settings.apiSecret) }],
  ]) {
    const refused = await addPhoto({ upload: forged });
    assert.equal(refused.status, 400, `${what}: ${refused.text}`);
    assert.equal(refused.json.code, "UPLOAD_NOT_OURS", what);
  }
  // A photo itself, or an address, is no longer taken.
  for (const body of [{ image_url: jpeg }, { image_url: "https://photos.example.test/a.jpg" }, { upload: { ...fresh, format: "svg" } }]) {
    assert.equal((await addPhoto(body)).status, 400, JSON.stringify(body).slice(0, 80));
  }
  // A guest cannot add one.
  assert.equal((await env.api(`/api/properties/${villaId}/photos`, { token: guest.token, body: { upload: fresh } })).status, 403);

  await withoutStorage(async () => {
    const off = await addPhoto({ upload: fresh });
    assert.equal(off.status, 503);
    assert.equal(off.json.code, "STORAGE_OFF");
    // The photos the site has still show.
    assert.ok((await env.api(`/api/properties/${villaId}/photos`)).json.length > 0);
  });
});

test("a removed photo is removed from Cloudinary too; a failure there leaves the removal done", async () => {
  const added = (await addPhoto({ upload: await uploaded() })).json;
  const removed = await asHost(`/api/properties/${villaId}/photos/${added.id}`, { method: "DELETE" });
  assert.equal(removed.status, 200, removed.text);
  await server.mailSettled();
  assert.ok(cloud.destroyed.includes(added.storage_key));
  assert.ok(!cloud.photos.has(added.storage_key));
  assert.deepEqual(await queued(added.storage_key), [], "nothing left to retry");

  // A section photo too.
  const section = (await asHost(`/api/properties/${villaId}/sections`, { body: { section_key: "pool", section_name: "Pool" } })).json;
  const sectionPhoto = await asHost(`/api/properties/${villaId}/sections/${section.id}/photos`, { body: { upload: await uploaded() } });
  assert.equal(sectionPhoto.status, 201, sectionPhoto.text);
  assert.equal(sectionPhoto.json.section_id, section.id);
  assert.ok(sectionPhoto.json.storage_key);
  await asHost(`/api/properties/${villaId}/sections/${section.id}/photos/${sectionPhoto.json.id}`, { method: "DELETE" });
  await server.mailSettled();
  assert.ok(cloud.destroyed.includes(sectionPhoto.json.storage_key));

  // A photo from before (no storage id) is only removed from the database.
  const propertyId = await propertyIdOf(villaId);
  const old = (
    await env.pool.query("INSERT INTO property_photos (property_id, image_url) VALUES ($1, 'https://photos.example.test/old.jpg') RETURNING id", [propertyId])
  ).rows[0];
  const destroyedBefore = cloud.destroyed.length;
  assert.equal((await asHost(`/api/properties/${villaId}/photos/${old.id}`, { method: "DELETE" })).status, 200);
  await server.mailSettled();
  assert.equal(cloud.destroyed.length, destroyedBefore);

  // Cloudinary failing: the photo is off the site all the same, and it is logged.
  const kept = (await addPhoto({ upload: await uploaded() })).json;
  cloud.failNext("destroy", 500);
  const logged = [];
  const original = console.error;
  console.error = (...args) => logged.push(args.join(" "));
  try {
    assert.equal((await asHost(`/api/properties/${villaId}/photos/${kept.id}`, { method: "DELETE" })).status, 200);
    await server.mailSettled();
  } finally {
    console.error = original;
  }
  assert.ok(logged.some((line) => line.includes(`${kept.storage_key} could not be removed from the photo storage`)), logged.join("\n"));
  assert.ok(!(await env.api(`/api/properties/${villaId}/photos`)).json.some((photo) => photo.id === kept.id));
  // ...and it is tried again (#109): not at once, then by the hourly job.
  assert.equal((await queued(kept.storage_key))[0]?.attempts, 1);
  assert.deepEqual(await deletions.runPhotoDeletions({ photoStorage: storage }), { removed: 0, failed: 0 }, "not before an hour");
  await sinceLastTry(kept.storage_key, 61);
  assert.deepEqual(await deletions.runPhotoDeletions({ photoStorage: storage }), { removed: 1, failed: 0 });
  assert.ok(cloud.destroyed.includes(kept.storage_key));
  assert.deepEqual(await queued(kept.storage_key), []);

  // A photo of another folder (a local copy of the site's database, used with
  // dev:local --cloudinary) is never removed from Cloudinary.
  const sitePhoto = (
    await env.pool.query("INSERT INTO property_photos (property_id, image_url, storage_key) VALUES ($1, $2, $3) RETURNING id", [
      propertyId,
      "https://res.cloudinary.com/fake-cloud/image/upload/v1/sentilow/0123456789abcdef01234567.jpg",
      "sentilow/0123456789abcdef01234567",
    ])
  ).rows[0];
  const destroyedNow = cloud.destroyed.length;
  console.error = (...args) => logged.push(args.join(" "));
  try {
    assert.equal((await asHost(`/api/properties/${villaId}/photos/${sitePhoto.id}`, { method: "DELETE" })).status, 200);
    await server.mailSettled();
  } finally {
    console.error = original;
  }
  assert.equal(cloud.destroyed.length, destroyedNow);
  assert.ok(logged.some((line) => line.includes("not a photo of the folder sentilow-test")), logged.join("\n"));
  await assert.rejects(storage.destroy("sentilow-test/../x"), PhotoStorageError);
  // Its removal stays queued with the reason, and stops after a day of tries.
  const [foreign] = await queued("sentilow/0123456789abcdef01234567");
  assert.match(foreign.last_error, /not a photo of the folder sentilow-test/);
  await env.pool.query("UPDATE photo_deletions SET attempts = $2 WHERE storage_key = $1", [
    "sentilow/0123456789abcdef01234567",
    deletions.PHOTO_DELETION_MAX_ATTEMPTS,
  ]);
  await sinceLastTry("sentilow/0123456789abcdef01234567", 61);
  assert.deepEqual(await deletions.runPhotoDeletions({ photoStorage: storage }), { removed: 0, failed: 0 });
});

test("a photo removed while the photo storage is off is removed from Cloudinary once it is on; an id used again is kept (#109)", async () => {
  const added = (await addPhoto({ upload: await uploaded() })).json;
  await withoutStorage(async () => {
    assert.equal((await asHost(`/api/properties/${villaId}/photos/${added.id}`, { method: "DELETE" })).status, 200);
    await server.mailSettled();
    await sinceLastTry(added.storage_key, 61);
    assert.deepEqual(await deletions.runPhotoDeletions({ photoStorage: null }), { skipped: "photo storage off" });
  });
  assert.ok(!cloud.destroyed.includes(added.storage_key), "not removed while off");
  assert.equal((await queued(added.storage_key))[0]?.attempts, 0);
  assert.deepEqual(await deletions.runPhotoDeletions({ photoStorage: storage }), { removed: 1, failed: 0 });
  assert.ok(cloud.destroyed.includes(added.storage_key));

  // Removing a whole villa queues its photos too (the trigger sees every deleted row).
  const otherVilla = await env.seedVilla({ price: 100 });
  const photo = (await asHost(`/api/properties/${otherVilla}/photos`, { body: { upload: await uploaded() } })).json;
  await env.pool.query("DELETE FROM properties WHERE villa_id = $1", [otherVilla]);
  assert.equal((await queued(photo.storage_key)).length, 1);

  // A queued id that a photo uses again is not removed from Cloudinary.
  await env.pool.query("INSERT INTO property_photos (property_id, image_url, storage_key) VALUES ($1, $2, $3)", [
    await propertyIdOf(villaId),
    `https://res.cloudinary.com/fake-cloud/image/upload/v1/${photo.storage_key}.jpg`,
    photo.storage_key,
  ]);
  await sinceLastTry(photo.storage_key, 61);
  const destroyedBefore = cloud.destroyed.length;
  assert.equal(await deletions.removeStoredPhoto(storage, photo.storage_key), true);
  assert.equal(cloud.destroyed.length, destroyedBefore);
  assert.deepEqual(await queued(photo.storage_key), []);
});

test("a body over 1 MB is refused on the photo routes", async () => {
  const big = await addPhoto({ image_url: `data:image/jpeg;base64,${"A".repeat(2_000_000)}` });
  assert.equal(big.status, 413);
});

test("villa content: saved field by field, without photos; unknown fields refused (#99)", async () => {
  const villa = await env.seedVilla({ price: 120 });
  // A config from before: old photo fields and a field an earlier screen wrote.
  await env.pool.query(
    `UPDATE villa_configs SET config = config || $2::jsonb WHERE villa_id = $1`,
    [villa, JSON.stringify({ tagline: "Old tagline", image: jpeg, gallery: [jpeg], spaceSections: [{ key: "pool", photos: [jpeg] }], legacyNote: "kept" })],
  );

  const shown = (await env.api("/api/villa-configs")).json[villa];
  assert.deepEqual(Object.keys(shown).sort(), ["capacity", "name", "price", "tagline"]);

  const save = (config) => asHost("/api/villa-configs", { method: "PUT", body: { configs: { [villa]: config } } });
  // A page opened before this change sends the photo fields: ignored.
  const saved = await save({ ...shown, tagline: "New tagline", image: "https://evil.test/x.jpg", gallery: [], spaceSections: [] });
  assert.equal(saved.status, 200, saved.text);
  const stored = (await env.pool.query("SELECT config FROM villa_configs WHERE villa_id = $1", [villa])).rows[0].config;
  assert.equal(stored.tagline, "New tagline");
  assert.equal(stored.image, jpeg, "the old photo fields are left as they were");
  assert.deepEqual(stored.gallery, [jpeg]);
  assert.equal(stored.legacyNote, "kept");
  assert.equal((await env.api("/api/villa-configs")).json[villa].tagline, "New tagline");

  // An empty field an older screen stored does not block the save.
  await env.pool.query(`UPDATE villa_configs SET config = config || '{"location": null}'::jsonb WHERE villa_id = $1`, [villa]);
  const withEmpty = (await env.api("/api/villa-configs")).json[villa];
  assert.equal(withEmpty.location, null);
  assert.equal((await save(withEmpty)).status, 200);
  assert.equal("location" in (await env.api("/api/villa-configs")).json[villa], false);
  // "__proto__" is no villa id (it would be dropped, answered 200).
  const proto = await asHost("/api/villa-configs", { method: "PUT", body: JSON.parse('{"configs": {"__proto__": {"name": "x"}}}') });
  assert.equal(proto.status, 400);

  const unknown = await save({ ...shown, website: "https://evil.test" });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.json.error, `${villa}: is not a villa field: website`);
  const long = await save({ ...shown, name: "x".repeat(201) });
  assert.equal(long.status, 400);
  assert.match(long.json.error, new RegExp(`^${villa}\\.name: `));
  assert.equal((await save({ ...shown, amenities: "pool" })).status, 400);
  assert.equal((await save("not a villa")).status, 400);
  const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`villa-many-${i}`, { name: "x" }]));
  assert.equal((await asHost("/api/villa-configs", { method: "PUT", body: { configs: many } })).status, 400);
  assert.equal((await env.api("/api/villa-configs", { method: "PUT", token: guest.token, body: { configs: {} } })).status, 403);
});

test("moving the photos held in the database to Cloudinary", async (t) => {
  // The move runs before 037 (#112), which allows no such photo from then on.
  await env.pool.query("ALTER TABLE property_photos DROP CONSTRAINT property_photos_address_only");
  t.after(async () => {
    await env.pool.query("DELETE FROM property_photos WHERE image_url LIKE 'data:%'");
    await env.pool.query("ALTER TABLE property_photos ADD CONSTRAINT property_photos_address_only CHECK (image_url !~* '^\\s*data:')");
  });
  const villa = await env.seedVilla();
  const propertyId = await propertyIdOf(villa);
  const insert = async (imageUrl) =>
    Number((await env.pool.query("INSERT INTO property_photos (property_id, image_url) VALUES ($1, $2) RETURNING id", [propertyId, imageUrl])).rows[0].id);
  // Photos of other tests' villas may be held too: count from here.
  const before = await photoMoveReport(db);
  const a = await insert(jpeg);
  const b = await insert(`data:image/png;base64,iVBORw0KGgo${"A".repeat(100)}`);
  const svg = await insert("data:image/svg+xml;base64,PHN2Zz4=");
  const elsewhere = await insert("https://photos.example.test/kept.jpg");

  const report = await photoMoveReport(db);
  assert.equal(report.photos, before.photos + 3);
  assert.equal(typeof report.megabytes, "number");
  assert.equal(oldConfigPhotoCount({ v: { image: jpeg, gallery: [jpeg, "https://x.test/a.jpg"], spaceSections: [{ photos: [jpeg] }, null] }, w: null }), 3);

  const lines = [];
  const first = await movePhotosToStorage({ db, storage, log: (line) => lines.push(line) });
  assert.ok(first.moved >= 2);
  assert.deepEqual(first.failed.map((failure) => failure.id), [svg]);
  assert.match(first.failed[0].reason, /not allowed/);
  const rows = Object.fromEntries(
    (await env.pool.query("SELECT id, image_url, storage_key FROM property_photos WHERE property_id = $1", [propertyId])).rows.map((row) => [Number(row.id), row]),
  );
  for (const [id, format] of [[a, "jpg"], [b, "png"]]) {
    assert.match(rows[id].storage_key, /^sentilow-test\/[0-9a-f]{24}$/);
    assert.equal(rows[id].image_url, `https://res.cloudinary.com/fake-cloud/image/upload/v${cloud.photos.get(rows[id].storage_key).version}/${rows[id].storage_key}.${format}`);
  }
  assert.equal(rows[svg].image_url, "data:image/svg+xml;base64,PHN2Zz4=", "a refused photo stays where it was");
  assert.equal(rows[svg].storage_key, null);
  assert.equal(rows[elsewhere].image_url, "https://photos.example.test/kept.jpg");
  assert.equal(rows[elsewhere].storage_key, null);
  assert.ok(lines.some((line) => line.includes(`photo ${a}: moved`)));

  // Again: only what is left (the refused one).
  const second = await movePhotosToStorage({ db, storage });
  assert.equal(second.moved, 0);
  assert.equal(second.failed.length, 1);

  // A photo changed while it uploaded keeps its change; the upload goes again.
  const changing = await insert(jpeg);
  const racing = {
    ...storage,
    uploadDataUrl: async (dataUrl) => {
      const result = await storage.uploadDataUrl(dataUrl);
      await env.pool.query("UPDATE property_photos SET image_url = $2 WHERE id = $1", [changing, "https://photos.example.test/replaced.jpg"]);
      return result;
    },
  };
  const destroyedBefore = cloud.destroyed.length;
  const third = await movePhotosToStorage({ db, storage: racing });
  assert.equal(third.moved, 0);
  assert.equal(third.unchanged, 1);
  assert.equal(cloud.destroyed.length, destroyedBefore + 1);
  const changed = (await env.pool.query("SELECT image_url, storage_key FROM property_photos WHERE id = $1", [changing])).rows[0];
  assert.deepEqual(changed, { image_url: "https://photos.example.test/replaced.jpg", storage_key: null });

  // Cloudinary out of reach: reported, nothing changed.
  const unreachable = createCloudinaryStorage(cloud.settings, {
    fetch: async () => {
      throw new TypeError("fetch failed");
    },
    now: cloud.now,
  });
  await assert.rejects(unreachable.destroy("x"), PhotoStorageError);
  const fourth = await movePhotosToStorage({ db, storage: unreachable });
  assert.equal(fourth.moved, 0);
  assert.ok(fourth.failed.every((failure) => /could not be reached/.test(failure.reason)));
  // Anything other than the storage failing stops the move.
  await assert.rejects(
    movePhotosToStorage({ db, storage: { ...storage, uploadDataUrl: async () => { throw new Error("bug"); } } }),
    /bug/,
  );
});

test("photo removals stop between photos once the server is stopping, and the next run goes on (#127)", async () => {
  const keys = ["sentilow-test/stop127a", "sentilow-test/stop127b"];
  for (const key of keys) {
    await env.pool.query("INSERT INTO photo_deletions (storage_key, created_at) VALUES ($1, NOW() - INTERVAL '2 hours')", [key]);
  }
  const stopping = new AbortController();
  const destroyed = [];
  const stoppingStorage = {
    destroy: async (key) => {
      stopping.abort();
      destroyed.push(key);
      return "ok";
    },
  };
  assert.deepEqual(await deletions.runPhotoDeletions({ photoStorage: stoppingStorage, signal: stopping.signal }), {
    removed: 1,
    failed: 0,
    stopped: true,
  });
  assert.equal(destroyed.length, 1);
  const left = keys.filter((key) => !destroyed.includes(key));
  assert.deepEqual((await queued(left[0])).length, 1, "the other stays queued");
  assert.deepEqual(await deletions.runPhotoDeletions({ photoStorage: stoppingStorage }), { removed: 1, failed: 0 });
  assert.deepEqual(destroyed.sort(), keys);
});

test("a photo removal waiting on Cloudinary is cut off once the server is stopping, and is no failed try (#155)", async () => {
  const key = "sentilow-test/155155155155155155155155";
  await env.pool.query("INSERT INTO photo_deletions (storage_key, created_at) VALUES ($1, NOW() - INTERVAL '2 hours')", [key]);
  // Cloudinary takes the call and does not answer.
  let calls = 0;
  const silent = createCloudinaryStorage(cloud.settings, {
    fetch: (url, { signal }) => {
      calls += 1;
      return new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
    now: cloud.now,
  });
  const stopping = new AbortController();
  const started = Date.now();
  const run = deletions.runPhotoDeletions({ photoStorage: silent, signal: stopping.signal });
  while (calls === 0) await new Promise((resolve) => setTimeout(resolve, 10));
  stopping.abort();
  assert.deepEqual(await run, { removed: 0, failed: 0, stopped: true });
  assert.ok(Date.now() - started < 5000, "not held for the call's own time limit");
  assert.deepEqual(await queued(key), [{ attempts: 0, last_error: null }], "not counted as a failed try");

  // The next run removes it.
  assert.deepEqual(await deletions.runPhotoDeletions({ photoStorage: storage }), { removed: 1, failed: 0 });
  assert.deepEqual(await queued(key), []);
});

test("a photo removal sent after the answer is cut off once the server is stopping, and is no failed try (#156)", async () => {
  const added = (await addPhoto({ upload: await uploaded() })).json;
  let calls = 0;
  const silent = createCloudinaryStorage(cloud.settings, {
    fetch: (url, { signal }) => {
      calls += 1;
      return new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
    now: cloud.now,
  });
  const stopping = await import("../services/stopping.js");
  server.setPhotoStorage(silent);
  try {
    assert.equal((await asHost(`/api/properties/${villaId}/photos/${added.id}`, { method: "DELETE" })).status, 200);
    while (calls === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    const started = Date.now();
    stopping.beginStopping();
    await server.mailSettled();
    assert.ok(Date.now() - started < 5000, "not held for the call's own time limit");
    assert.deepEqual(await queued(added.storage_key), [{ attempts: 0, last_error: null }], "not counted as a failed try");
  } finally {
    stopping.resetStoppingForTests();
    server.setPhotoStorage(storage);
  }
  await sinceLastTry(added.storage_key, 120);
  assert.deepEqual(await deletions.runPhotoDeletions({ photoStorage: storage }), { removed: 1, failed: 0 });
  assert.ok(cloud.destroyed.includes(added.storage_key));
});
