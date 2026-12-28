// PLAN #184: the owner copies the villas' photos into dev:local's database to
// see them on the test site (scripts/copy-photos-to-local.mjs,
// lib/photoCopy.js). Here both databases are throwaway ones: the "site's" is
// read by a user who may only read villas, spaces and photos.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import pg from "pg";
import { startTestEnv } from "./helpers/testEnv.js";
import { runMigrations } from "../lib/migrations.js";
import { copyPhotos } from "../lib/photoCopy.js";

let env;
let site; // the site's database, as its owner
let local; // dev:local's database
let siteUrl; // the site's database, as the user who may only read photos
let port;

const DATA_URL = "data:image/png;base64,iVBORw0KGgo=";

const addVilla = async (pool, villaId) =>
  (await pool.query("INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ($1, $1, 100, 4) RETURNING id", [villaId]))
    .rows[0].id;
const addSection = async (pool, propertyId, key, name, order) =>
  (
    await pool.query(
      "INSERT INTO property_sections (property_id, section_key, section_name, sort_order) VALUES ($1, $2, $3, $4) RETURNING id",
      [propertyId, key, name, order],
    )
  ).rows[0].id;
const addPhoto = (
  pool,
  propertyId,
  url,
  { sectionId = null, cover = false, order = 0, storageKey = null, createdAt = "2026-01-01T00:00:00.123456Z" } = {},
) =>
  pool.query(
    "INSERT INTO property_photos (property_id, section_id, image_url, is_cover, sort_order, storage_key, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
    [propertyId, sectionId, url, cover, order, storageKey, createdAt],
  );
// A villa's photos as a page shows them, whatever their ids are.
const photosOf = async (pool, villaId) =>
  (
    await pool.query(
      `SELECT ph.image_url, ph.is_cover, ph.sort_order, ph.created_at::text AS created_at,
              s.section_key, s.section_name, s.sort_order AS section_order
         FROM property_photos ph
         JOIN properties p ON p.id = ph.property_id
         LEFT JOIN property_sections s ON s.id = ph.section_id
        WHERE p.villa_id = $1
        ORDER BY ph.id`,
      [villaId],
    )
  ).rows;
const queuedDeletions = async () =>
  (await local.query("SELECT storage_key FROM photo_deletions ORDER BY storage_key")).rows.map((row) => row.storage_key);

const runScript = ({ databaseUrl = siteUrl, devPort = port, args = [] } = {}) =>
  spawnSync(process.execPath, ["scripts/copy-photos-to-local.mjs", ...args], {
    env: { ...process.env, DATABASE_URL: databaseUrl, DEV_PG_PORT: String(devPort) },
    input: "",
    encoding: "utf8",
    timeout: 60_000,
  });

before(async () => {
  env = await startTestEnv();
  port = Number(new URL(env.databaseUrl).port);
  const siteOwnerUrl = await env.createDatabase();
  site = new pg.Pool({ connectionString: siteOwnerUrl });
  await env.pool.query("CREATE DATABASE sentilow_dev");
  local = new pg.Pool({ connectionString: env.databaseUrl.replace(/\/sentilow_test$/, "/sentilow_dev") });
  await runMigrations(site, { log: () => {} });
  await runMigrations(local, { log: () => {} });

  // Ids differ between the two databases.
  await addVilla(site, "site-only");
  const sunset = await addVilla(site, "sunset");
  await addVilla(site, "sunrise"); // no photos there
  const pool = await addSection(site, sunset, "pool", "Pool", 2);
  const bedroom = await addSection(site, sunset, "bedroom", "Bedroom", 1);
  await addPhoto(site, sunset, DATA_URL, { cover: true });
  await addPhoto(site, sunset, "https://res.cloudinary.com/x/sentilow/abc", { sectionId: pool, order: 2, storageKey: "sentilow/abc" });
  await addPhoto(site, sunset, `${DATA_URL}2`, { sectionId: bedroom, order: 1, createdAt: "2026-02-01T00:00:00Z" });

  const localSunrise = await addVilla(local, "sunrise");
  const localSunset = await addVilla(local, "sunset");
  await addVilla(local, "local-only");
  const oldSection = await addSection(local, localSunset, "pool", "Old pool", 9);
  await addPhoto(local, localSunset, "old", { sectionId: oldSection, cover: true, storageKey: "sentilow-dev/old" });
  await addPhoto(local, localSunrise, "kept", { cover: true });

  await env.pool.query("CREATE ROLE photo_reader LOGIN PASSWORD 'reader'");
  await site.query("GRANT SELECT ON properties, property_sections, property_photos TO photo_reader");
  siteUrl = siteOwnerUrl.replace("postgres:postgres@", "photo_reader:reader@");
});
after(async () => {
  await site?.end();
  await local?.end();
  await env?.stop();
});

test("a copy that fails part way leaves the test database's photos as they were", async () => {
  const photosBefore = await photosOf(local, "sunset");
  const source = new pg.Client({ connectionString: siteUrl });
  await source.connect();
  const target = await local.connect();
  try {
    let read = 0;
    const failing = {
      query: (text, values) => {
        if (/SELECT image_url/.test(text) && ++read === 2) return Promise.reject(new Error("connection lost"));
        return source.query(text, values);
      },
    };
    await assert.rejects(copyPhotos({ source: failing, target }), /connection lost/);
    // Both connections are out of their transactions.
    assert.equal((await target.query("SELECT count(*)::int AS n FROM property_photos")).rows[0].n, 2);
  } finally {
    await source.end();
    target.release();
  }
  assert.deepEqual(await photosOf(local, "sunset"), photosBefore);
  assert.deepEqual(await queuedDeletions(), []);
});

test("the script copies the photos and their spaces, reading nothing else, and again when run again", async () => {
  const onSite = await photosOf(site, "sunset");
  assert.equal(onSite.length, 3);
  const first = runScript();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /reading photos from \S+ on 127\.0\.0\.1 \(DATABASE_URL from your shell\); nothing is changed there/);
  assert.match(first.stdout, /sunset: 3 photo\(s\) copied, replacing 1 the test database had/);
  assert.match(first.stdout, /not copied \(no photos, or not a villa of the test database\): site-only, sunrise/);
  assert.ok(!`${first.stdout}${first.stderr}`.includes("reader@"), "the address's password is not printed");

  assert.deepEqual(await photosOf(local, "sunset"), onSite);
  // A villa without photos on the site keeps the test database's.
  assert.deepEqual((await photosOf(local, "sunrise")).map((photo) => photo.image_url), ["kept"]);
  // The replaced photo was the test site's own on Cloudinary, and goes there.
  assert.deepEqual(await queuedDeletions(), ["sentilow-dev/old"]);

  const second = runScript();
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(await photosOf(local, "sunset"), onSite);
  assert.equal((await local.query("SELECT count(*)::int AS n FROM property_sections")).rows[0].n, 2);
  // Removing a copy never asks Cloudinary to delete the site's photo.
  await local.query("DELETE FROM property_photos");
  assert.deepEqual(await queuedDeletions(), ["sentilow-dev/old"]);
  assert.deepEqual(await photosOf(site, "sunset"), onSite);
});

test("the script refuses the test database as its own source and unknown options, and says when dev:local is not running", () => {
  const itself = runScript({ databaseUrl: env.databaseUrl.replace(/\/sentilow_test$/, "/sentilow_dev") });
  assert.equal(itself.status, 1);
  assert.match(itself.stderr, /is the local test database itself/);
  const option = runScript({ args: ["--apply"] });
  assert.equal(option.status, 1);
  assert.match(option.stderr, /unknown option --apply/);
  const stopped = runScript({ devPort: 1 });
  assert.equal(stopped.status, 1);
  assert.match(stopped.stderr, /Start it with `npm run dev:local`/);
  assert.equal(stopped.stdout, "", "the site's database is not read");
});
