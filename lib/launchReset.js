// Clearing the test data out of the site's database before launch (PLAN P6-3,
// D1). Until launch that database serves development and manual tests. At
// launch it keeps what the host built and loses what tests made:
//   kept: villas and their content, photos, prices, seasons, blocked dates,
//         channel calendars and what their syncs recorded, email texts,
//         saved replies, competitor notes,
//         the contact email and house rules, the exchange rates, and the
//         host's accounts;
//   cleared: every booking with its payments, refunds, messages, status
//         history, guest details, links and emails; every guest account with
//         its reviews, sign-in codes and links; the request counters.
// Photos stay where they are (rows that still hold a photo as a data URL
// included), so nothing on Cloudinary changes.
//
// scripts/reset-for-launch.mjs runs this against the database in DATABASE_URL;
// the owner runs that, after a backup (a Neon branch), right before launch.
// `client` is one connection inside a transaction (db.js withTransaction): the
// whole reset happens, or none of it.
//
// The lists match the schema that sql/migrations builds, but the database the
// reset runs on is older than the migrations and was never checked against
// them here. So the reset checks that database itself, and stops (the
// transaction rolls back) if it holds a table the lists do not name, or if a
// kept table would gain or lose a row (a cascade or trigger the migrations do
// not have, such as an old properties.host_id ON DELETE CASCADE).

// Deleted in this order: each table before the ones it references.
export const CLEARED_TABLES = [
  "webhook_events",
  "refunds",
  "payments",
  "email_outbox",
  "booking_access_links",
  "booking_messages",
  "booking_guest_details",
  "booking_events",
  "bookings",
  "villa_reviews",
  "email_verifications",
  "password_resets",
  "google_sign_in_codes",
  "rate_limit_events",
];

// Left as they are.
export const KEPT_TABLES = [
  "villa_configs",
  "properties",
  "property_sections",
  "property_photos",
  "photo_deletions",
  "availability_blocks",
  "date_pricing",
  "price_seasons",
  "competitor_listings",
  "external_calendars",
  "channel_nights",
  "channel_recordings",
  "channel_night_gaps",
  "ical_exports",
  "email_texts",
  "message_templates",
  "site_settings",
  "exchange_rates",
  "schema_migrations",
];

// users: guest accounts go, host and admin accounts stay.
const GUEST_ACCOUNTS = "role NOT IN ('host', 'admin')";

const countRows = async (client, tables) => {
  const counts = {};
  for (const table of tables) {
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${table}`);
    counts[table] = rows[0].n;
  }
  return counts;
};

// Tables in the database that neither list names: the reset does not know
// whether they hold test data, or whether deleting guest accounts breaks them.
const unlistedTables = async (client) => {
  const listed = new Set([...CLEARED_TABLES, ...KEPT_TABLES, "users"]);
  const { rows } = await client.query(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      ORDER BY table_name`,
  );
  return rows.map((row) => row.table_name).filter((name) => !listed.has(name));
};

// What a reset would do, changing nothing: { cleared: { table: rows },
// guestAccounts, keptAccounts: [{ email, role }], villas: [villa_id],
// kept: { table: rows }, unlisted: [table] }. With anything in unlisted the
// reset refuses to run.
export const launchResetReport = async (client) => {
  const cleared = await countRows(client, CLEARED_TABLES);
  const guests = await client.query(`SELECT count(*)::int AS n FROM users WHERE ${GUEST_ACCOUNTS}`);
  const keptAccounts = await client.query(
    `SELECT email, role FROM users WHERE NOT (${GUEST_ACCOUNTS}) ORDER BY role, email`,
  );
  const villas = await client.query("SELECT villa_id FROM properties ORDER BY villa_id");
  return {
    cleared,
    guestAccounts: guests.rows[0].n,
    keptAccounts: keptAccounts.rows,
    villas: villas.rows.map((row) => row.villa_id),
    kept: await countRows(client, KEPT_TABLES),
    unlisted: await unlistedTables(client),
  };
};

// Deletes the test data; returns how many rows went from each table. Throws,
// with nothing deleted once the caller rolls back, if the database holds a
// table the lists do not name or if a kept table's row count changes.
export const resetForLaunch = async (client) => {
  // Nothing else writes to these tables until the transaction ends (reads go
  // on). A connection that is writing makes this wait up to the transaction's
  // lock_timeout and then fail: the API should be suspended first.
  await client.query(`LOCK TABLE ${[...CLEARED_TABLES, "users", ...KEPT_TABLES].join(", ")} IN EXCLUSIVE MODE`);

  const unlisted = await unlistedTables(client);
  if (unlisted.length) {
    throw new Error(
      `the database has tables the reset does not know: ${unlisted.join(", ")}. Nothing was deleted; sort them into lib/launchReset.js first`,
    );
  }

  const keptBefore = await countRows(client, KEPT_TABLES);
  const deleted = {};
  for (const table of CLEARED_TABLES) {
    deleted[table] = (await client.query(`DELETE FROM ${table}`)).rowCount;
  }
  deleted.users = (await client.query(`DELETE FROM users WHERE ${GUEST_ACCOUNTS}`)).rowCount;

  const keptAfter = await countRows(client, KEPT_TABLES);
  const changed = KEPT_TABLES.filter((table) => keptAfter[table] !== keptBefore[table]);
  if (changed.length) {
    throw new Error(
      `deleting would also change kept tables (${changed
        .map((table) => `${table} ${keptBefore[table]} -> ${keptAfter[table]} rows`)
        .join(", ")}): this database cascades differently from the migrations. Nothing was deleted`,
    );
  }
  return deleted;
};
