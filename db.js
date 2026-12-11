import pkg from "pg";
import dotenv from "dotenv";
import { parseBigintAsNumber, parseDateAsString } from "./lib/pgTypes.js";
import { getMigrationStatus, runMigrations } from "./lib/migrations.js";
import { eachNight } from "./lib/dates.js";
import { HOLD_MINUTES, MAX_HOLDS_PER_GUEST } from "./lib/holds.js";

dotenv.config();

const { Pool, types } = pkg;

// Ids are BIGINT; read them as Numbers so `booking.guest_id === req.user.id` works.
types.setTypeParser(types.builtins.INT8, parseBigintAsNumber);
// Calendar dates (check-in, check-out, blocks) stay "YYYY-MM-DD" strings.
types.setTypeParser(types.builtins.DATE, parseDateAsString);

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

export const closePool = () => pool.end();

// Schema lives in sql/migrations (PLAN P1-2). Booting never changes it:
// server.js only checks the status; `npm run migrate` applies.
export const migrateSchema = (options) => runMigrations(pool, options);
export const getSchemaStatus = () => getMigrationStatus(pool);

export const getAllVillaConfigs = async () => {
  const result = await pool.query("SELECT villa_id, config FROM villa_configs");
  const configs = {};
  for (const row of result.rows) {
    const configSize = JSON.stringify(row.config).length;
    console.log(
      `[DB getAll] villaId=${row.villa_id} ` +
      `configSize=${(configSize / 1024 / 1024).toFixed(2)}MB ` +
      `hasImage=${!!row.config.image} galleryCount=${(row.config.gallery || []).length}`
    );
    configs[row.villa_id] = row.config;
  }
  return configs;
};

export const upsertVillaConfigs = async (configs) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const [villaId, config] of Object.entries(configs)) {
      const configJson = JSON.stringify(config);
      console.log(
        `[DB upsert] villaId=${villaId} jsonLength=${configJson.length} ` +
        `hasImage=${!!config.image} galleryCount=${(config.gallery || []).length}`
      );
      await client.query(
        `INSERT INTO villa_configs (villa_id, config)
         VALUES ($1, $2)
         ON CONFLICT (villa_id)
         DO UPDATE SET config = EXCLUDED.config, updated_at = NOW()`,
        [villaId, config],
      );
      console.log(`[DB upsert] villaId=${villaId} saved OK`);
    }
    await client.query("COMMIT");
    console.log("[DB upsert] COMMIT OK");
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("[DB upsert] ROLLBACK:", error.message);
    throw error;
  } finally {
    client.release();
  }
};

export const getUserByEmail = async (email) => {
  const result = await pool.query(
    `SELECT id, email, name, google_id, password_hash, role FROM users WHERE email = $1 LIMIT 1`,
    [email],
  );
  return result.rows[0] || null;
};

export const getUserByGoogleId = async (googleId) => {
  const result = await pool.query(
    `SELECT id, email, name, google_id, role FROM users WHERE google_id = $1 LIMIT 1`,
    [googleId],
  );
  return result.rows[0] || null;
};

export const getUserById = async (id) => {
  const result = await pool.query(
    `SELECT id, email, name, google_id, role FROM users WHERE id = $1 LIMIT 1`,
    [id],
  );
  return result.rows[0] || null;
};

export const createUser = async ({
  name,
  email,
  google_id = null,
  password_hash = null,
  role = "guest",
}) => {
  const result = await pool.query(
    `INSERT INTO users (name, email, google_id, password_hash, role)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, email, name, google_id, role`,
    [name, email, google_id, password_hash, role],
  );
  return result.rows[0];
};

export const getBookingsByUserId = async (userId) => {
  const result = await pool.query(
    `SELECT id, booking_number, villa_id, check_in_date, check_out_date, guests, nights, price_per_night, total_amount, payment_status, booking_status, created_at
     FROM bookings
     WHERE guest_id = $1
     ORDER BY created_at DESC`,
    [userId],
  );
  return result.rows;
};

export const getAllBookings = async () => {
  const result = await pool.query(
    `SELECT b.id, b.booking_number, b.villa_id, b.guest_id, u.email AS guest_email, b.check_in_date, b.check_out_date, b.guests, b.nights, b.price_per_night, b.total_amount, b.payment_status, b.booking_status, b.created_at
     FROM bookings b
     LEFT JOIN users u ON u.id = b.guest_id
     ORDER BY b.created_at DESC`,
  );
  return result.rows;
};

// The bookings that hold their nights; the one place this is defined.
// Confirmed bookings, and pending ones while their payment hold lasts (P1-4).
// A pending row whose hold lapsed is free here even before cancelHoldsThatLapsed
// marks it cancelled; the exclusion constraint (003) still counts it, which is
// why every writer cancels lapsed holds first.
const ACTIVE_BOOKING =
  "(booking_status = 'confirmed' OR (booking_status = 'pending' AND hold_expires_at > NOW()))";

const villaLock = (villaId) => `villa-nights:${villaId}`;
const guestLock = (guestId) => `guest-holds:${guestId}`;

// Runs `work(client)` in a transaction holding the given locks, so writes that
// read a villa's nights (or a guest's holds) and then change them do not
// interleave. Locks are taken in sorted order, so two transactions cannot wait
// on each other. Transaction-level advisory locks also hold behind Neon's
// transaction-mode pooler. The hash is only ever an argument, never a result
// column (BIGINT results above 2^53 throw, lib/pgTypes.js), and single bigint
// keys cannot collide with the migration runner's two int4 keys.
const withLocks = async (keys, work) => {
  const client = await pool.connect();
  let connectionBroken = false;
  try {
    await client.query("BEGIN");
    for (const key of [...keys].sort()) {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
    }
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      connectionBroken = true;
    }
    throw error;
  } finally {
    client.release(connectionBroken || undefined);
  }
};

const conflict = (message) => Object.assign(new Error(message), { status: 409 });

// Pending bookings of the villa whose hold lapsed become cancelled (kept, not
// deleted). Call under the villa lock before writing nights: the exclusion
// constraint still counts them. P3-4 also runs this on a schedule.
const cancelHoldsThatLapsed = (db, villaId) =>
  db.query(
    `UPDATE bookings SET booking_status = 'cancelled', updated_at = NOW()
      WHERE villa_id = $1 AND booking_status = 'pending'
        AND (hold_expires_at IS NULL OR hold_expires_at <= NOW())`,
    [villaId],
  );

// Stays and blocks are [start, end) ranges of nights, so two ranges share a
// night when each starts before the other ends.
const findBookingConflict = async (db, villaId, checkInDate, checkOutDate, excludeBookingId = null) => {
  const result = await db.query(
    `SELECT 1
     FROM bookings
     WHERE villa_id = $1
       AND ${ACTIVE_BOOKING}
       AND ($4::bigint IS NULL OR id <> $4::bigint)
       AND check_in_date < $3 AND check_out_date > $2
     LIMIT 1`,
    [villaId, checkInDate, checkOutDate, excludeBookingId],
  );
  return result.rowCount > 0;
};

export const isBookingConflict = (villaId, checkInDate, checkOutDate, excludeBookingId = null) =>
  findBookingConflict(pool, villaId, checkInDate, checkOutDate, excludeBookingId);

// Every range of nights in [from, to) that cannot be booked: active bookings
// and host blocks (PLAN P1-3). Only the dates come back, never who holds them,
// because the public calendar is built from this (invariant 10).
export const getTakenRanges = async (villaId, from, to, db = pool) => {
  const result = await db.query(
    `SELECT check_in_date AS start_date, check_out_date AS end_date
       FROM bookings
      WHERE villa_id = $1 AND ${ACTIVE_BOOKING}
        AND check_in_date < $3 AND check_out_date > $2
     UNION ALL
     SELECT start_date, end_date
       FROM availability_blocks
      WHERE villa_id = $1
        AND start_date < $3 AND end_date > $2
     ORDER BY start_date`,
    [villaId, from, to],
  );
  return result.rows;
};

// Host blocks as the nights they cover, per villa: { villaId: ["YYYY-MM-DD", ...] }.
// Blocks may overlap; each night is listed once.
export const getAllBlockedDates = async () => {
  const result = await pool.query(
    `SELECT villa_id, start_date, end_date FROM availability_blocks ORDER BY villa_id, start_date`,
  );
  const nightsByVilla = new Map();
  for (const row of result.rows) {
    if (!nightsByVilla.has(row.villa_id)) nightsByVilla.set(row.villa_id, new Set());
    const nights = nightsByVilla.get(row.villa_id);
    for (const night of eachNight(row.start_date, row.end_date)) nights.add(night);
  }
  const blockedDates = {};
  for (const [villaId, nights] of nightsByVilla) blockedDates[villaId] = [...nights].sort();
  return blockedDates;
};

// Blocks the nights [startDate, endDate) unless an active booking (a confirmed
// stay or a live hold) has one of them; then returns null and stores nothing
// (invariant 3). Same villa lock as booking creation.
export const createBlockUnlessBooked = ({ villaId, startDate, endDate, reason = null }) =>
  withLocks([villaLock(villaId)], async (client) => {
    await cancelHoldsThatLapsed(client, villaId);
    if (await findBookingConflict(client, villaId, startDate, endDate)) return null;
    const result = await client.query(
      `INSERT INTO availability_blocks (villa_id, start_date, end_date, reason)
       VALUES ($1, $2, $3, $4)
       RETURNING id, villa_id, start_date, end_date, reason, created_at`,
      [villaId, startDate, endDate, reason],
    );
    return result.rows[0];
  });

// Frees the nights [from, to). A block reaching outside the range keeps its
// nights there: it is replaced by the pieces before `from` and from `to` on,
// with the same reason. Under the villa lock: two unblocks cutting the same
// block at once would otherwise lose one (the second DELETE skips the row the
// first replaced and cannot see the new pieces). P1-7: this removes blocks of
// every source and copies only these columns; imported blocks need their own rule.
export const unblockNights = (villaId, from, to) =>
  withLocks([villaLock(villaId)], (client) =>
    client.query(
      `WITH removed AS (
         DELETE FROM availability_blocks
          WHERE villa_id = $1 AND start_date < $3 AND end_date > $2
         RETURNING villa_id, start_date, end_date, reason, created_at
       )
       INSERT INTO availability_blocks (villa_id, start_date, end_date, reason, created_at)
       SELECT villa_id, start_date, $2::date, reason, created_at FROM removed WHERE start_date < $2::date
       UNION ALL
       SELECT villa_id, $3::date, end_date, reason, created_at FROM removed WHERE end_date > $3::date`,
      [villaId, from, to],
    ),
  );

const BOOKING_COLUMNS =
  "id, booking_number, villa_id, guest_id, check_in_date, check_out_date, guests, nights, " +
  "price_per_night, total_amount, payment_status, booking_status, hold_expires_at, created_at";

// Makes a payment hold: a pending booking that keeps [checkInDate, checkOutDate)
// for HOLD_MINUTES (PLAN P1-4). One transaction under the guest's and the
// villa's locks:
//   1. the villa's lapsed holds are cancelled;
//   2. the same guest asking again for the same stay at the same price gets
//      their live hold back unchanged (reused: true; the hold is not extended);
//   3. the guest's other live holds beyond MAX_HOLDS_PER_GUEST - 1 are
//      released, oldest first;
//   4. a booked or blocked night is a 409, and everything above rolls back,
//      so a failed request leaves the guest's existing hold alone;
//   5. insert. The exclusion constraint is the last line: 23P01 is a 409 too.
// Amounts come from the server's quote (invariant 4) and are stored with the
// booking (invariant 5).
export const createBookingHold = ({ villaId, guestId, checkInDate, checkOutDate, guests, nights, pricePerNight, totalAmount }) =>
  withLocks([guestLock(guestId), villaLock(villaId)], async (client) => {
    await cancelHoldsThatLapsed(client, villaId);

    const existing = await client.query(
      `SELECT ${BOOKING_COLUMNS} FROM bookings
        WHERE guest_id = $1 AND villa_id = $2 AND check_in_date = $3 AND check_out_date = $4
          AND guests = $5 AND total_amount = $6
          AND booking_status = 'pending' AND hold_expires_at > NOW()
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
      [guestId, villaId, checkInDate, checkOutDate, guests, totalAmount],
    );
    if (existing.rowCount > 0) return { booking: existing.rows[0], reused: true };

    await client.query(
      `UPDATE bookings SET booking_status = 'cancelled', updated_at = NOW()
        WHERE id IN (
          SELECT id FROM bookings
           WHERE guest_id = $1 AND booking_status = 'pending' AND hold_expires_at > NOW()
           ORDER BY created_at DESC, id DESC
          OFFSET $2
        )`,
      [guestId, MAX_HOLDS_PER_GUEST - 1],
    );

    if ((await getTakenRanges(villaId, checkInDate, checkOutDate, client)).length > 0) {
      throw conflict("Selected dates are no longer available");
    }

    // Timestamp-based prefix + random suffix: practically collision-free
    const bookingNumber = `BK-${Date.now().toString(36).toUpperCase()}${Math.floor(100 + Math.random() * 900)}`;
    try {
      const result = await client.query(
        `INSERT INTO bookings (
           booking_number, villa_id, guest_id, check_in_date, check_out_date, guests, nights,
           price_per_night, total_amount, payment_status, booking_status, hold_expires_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', 'pending', NOW() + make_interval(mins => $10))
         RETURNING ${BOOKING_COLUMNS}`,
        [bookingNumber, villaId, guestId, checkInDate, checkOutDate, guests, nights, pricePerNight, totalAmount, HOLD_MINUTES],
      );
      return { booking: result.rows[0], reused: false };
    } catch (error) {
      if (error.code === "23P01") throw conflict("Selected dates are no longer available");
      throw error;
    }
  });

export const createPayment = async ({
  bookingId,
  provider,
  provider_reference,
  amount,
  currency = "USD",
  status = "pending",
  payment_method = null,
  metadata = {},
}) => {
  const result = await pool.query(
    `INSERT INTO payments (booking_id, provider, provider_reference, amount, currency, status, payment_method, metadata)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     RETURNING id, booking_id, provider, provider_reference, amount, currency, status, payment_method, metadata, created_at`,
    [
      bookingId,
      provider,
      provider_reference,
      amount,
      currency,
      status,
      payment_method,
      metadata,
    ],
  );
  return result.rows[0];
};

export const getPaymentByProviderReference = async (providerReference) => {
  const result = await pool.query(
    `SELECT * FROM payments WHERE provider_reference = $1 LIMIT 1`,
    [providerReference],
  );
  return result.rows[0] || null;
};

export const updatePaymentStatus = async (paymentId, status) => {
  const result = await pool.query(
    `UPDATE payments SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
    [status, paymentId],
  );
  return result.rows[0] || null;
};

// Confirms a booking whose payment succeeded, only while its hold is live. The
// constraint and the hold keep its nights free of other stays.
//   { outcome: "confirmed", booking }          this call confirmed it
//   { outcome: "already_confirmed", booking }  confirmed before (capture and webhook
//                                              both arrive): nothing to do, no refund
//   { outcome: "not_live", booking }           cancelled, or its hold lapsed: nothing
//                                              changed; P3-3 refunds that payment
//   { outcome: "not_found", booking: null }
// The second query runs only after the UPDATE found nothing to confirm; it is a
// new statement, so it sees a concurrent confirmation that the UPDATE waited for.
export const markBookingPaid = async (bookingId) => {
  const updated = await pool.query(
    `UPDATE bookings SET payment_status = 'paid', booking_status = 'confirmed', updated_at = NOW()
      WHERE id = $1 AND booking_status = 'pending' AND hold_expires_at > NOW()
      RETURNING *`,
    [bookingId],
  );
  if (updated.rowCount > 0) return { outcome: "confirmed", booking: updated.rows[0] };
  const current = await pool.query("SELECT * FROM bookings WHERE id = $1", [bookingId]);
  const booking = current.rows[0] || null;
  if (!booking) return { outcome: "not_found", booking: null };
  return { outcome: booking.booking_status === "confirmed" ? "already_confirmed" : "not_live", booking };
};

export const cancelBooking = async (bookingId, guestId) => {
  const result = await pool.query(
    `UPDATE bookings
     SET booking_status = 'cancelled',
         updated_at = NOW()
     WHERE id = $1 AND guest_id = $2 AND booking_status IN ('confirmed', 'pending')
     RETURNING id, booking_number, villa_id, guest_id, check_in_date, check_out_date, guests, nights, price_per_night, total_amount, payment_status, booking_status, created_at`,
    [bookingId, guestId],
  );
  return result.rows[0] || null;
};

export const cancelBookingForHost = async (bookingId) => {
  const result = await pool.query(
    `UPDATE bookings
     SET booking_status = 'cancelled',
         updated_at = NOW()
     WHERE id = $1 AND booking_status IN ('confirmed', 'pending')
     RETURNING id, booking_number, villa_id, guest_id, check_in_date, check_out_date, guests, nights, price_per_night, total_amount, payment_status, booking_status, created_at`,
    [bookingId],
  );
  return result.rows[0] || null;
};

export const cancelPendingBooking = async (bookingId) => {
  const result = await pool.query(
    `UPDATE bookings
     SET booking_status = 'cancelled',
         updated_at = NOW()
     WHERE id = $1 AND booking_status = 'pending'
     RETURNING id, booking_number, villa_id, guest_id, check_in_date, check_out_date, guests, nights, price_per_night, total_amount, payment_status, booking_status, created_at`,
    [bookingId],
  );
  return result.rows[0] || null;
};

export const markBookingFailed = async (bookingId) => {
  const result = await pool.query(
    `UPDATE bookings SET payment_status = 'failed', booking_status = 'cancelled', updated_at = NOW() WHERE id = $1 RETURNING *`,
    [bookingId],
  );
  return result.rows[0] || null;
};

export const markBookingRefunded = async (bookingId) => {
  const result = await pool.query(
    `UPDATE bookings SET payment_status = 'refunded', updated_at = NOW() WHERE id = $1 RETURNING *`,
    [bookingId],
  );
  return result.rows[0] || null;
};

export const getBookingById = async (bookingId) => {
  const result = await pool.query(
    "SELECT * FROM bookings WHERE id = $1 LIMIT 1",
    [bookingId],
  );
  return result.rows[0] || null;
};

export const completePastBookings = async () => {
  const result = await pool.query(
    `UPDATE bookings SET booking_status = 'completed', updated_at = NOW()
     WHERE booking_status = 'confirmed' AND check_out_date < CURRENT_DATE`,
  );
  return result.rowCount || 0;
};

export const getPaymentByBookingId = async (bookingId) => {
  const result = await pool.query(
    "SELECT * FROM payments WHERE booking_id = $1 ORDER BY created_at DESC LIMIT 1",
    [bookingId],
  );
  return result.rows[0] || null;
};

export const updatePaymentProviderReference = async (paymentId, providerReference) => {
  const result = await pool.query(
    "UPDATE payments SET provider_reference = $1, updated_at = NOW() WHERE id = $2 RETURNING *",
    [providerReference, paymentId],
  );
  return result.rows[0] || null;
};

export const getPropertyByVillaId = async (villaId) => {
  const result = await pool.query(
    "SELECT * FROM properties WHERE villa_id = $1 LIMIT 1",
    [villaId],
  );
  return result.rows[0] || null;
};

export const upsertProperty = async ({
  villaId,
  title,
  tagline,
  description,
  shortDescription,
  location,
  pricePerNight,
  capacity,
  bedrooms,
  baths,
  poolType,
  amenities,
}) => {
  const result = await pool.query(
    `INSERT INTO properties (villa_id, title, tagline, description, short_description, location, price_per_night, capacity, bedrooms, baths, pool_type, amenities)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (villa_id)
     DO UPDATE SET title=EXCLUDED.title, tagline=EXCLUDED.tagline, description=EXCLUDED.description,
       short_description=EXCLUDED.short_description, location=EXCLUDED.location, price_per_night=EXCLUDED.price_per_night,
       capacity=EXCLUDED.capacity, bedrooms=EXCLUDED.bedrooms, baths=EXCLUDED.baths,
       pool_type=EXCLUDED.pool_type, amenities=EXCLUDED.amenities, updated_at=NOW()
     RETURNING *`,
    [villaId, title, tagline || "", description || "", shortDescription || "", location || "", pricePerNight || 0, capacity || 2, bedrooms || 1, baths || 1.0, poolType || "", JSON.stringify(amenities || [])],
  );
  return result.rows[0];
};

export const getPropertyPhotos = async (villaId) => {
  const result = await pool.query(
    `SELECT pp.id, pp.image_url, pp.is_cover, pp.section_id, pp.sort_order, pp.created_at
     FROM property_photos pp
     JOIN properties p ON p.id = pp.property_id
     WHERE p.villa_id = $1
     ORDER BY pp.sort_order, pp.created_at`,
    [villaId],
  );
  return result.rows;
};

export const addPropertyPhoto = async ({ propertyId, sectionId, imageUrl, isCover }) => {
  const maxOrder = await pool.query(
    "SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_order FROM property_photos WHERE property_id = $1 AND section_id IS NOT DISTINCT FROM $2",
    [propertyId, sectionId || null],
  );
  const sortOrder = maxOrder.rows[0].next_order;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (isCover) {
      await client.query(
        "UPDATE property_photos SET is_cover = FALSE WHERE property_id = $1",
        [propertyId],
      );
    }
    const result = await client.query(
      `INSERT INTO property_photos (property_id, section_id, image_url, is_cover, sort_order)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [propertyId, sectionId || null, imageUrl, isCover || false, sortOrder],
    );
    await client.query("COMMIT");
    return result.rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

export const setPropertyCover = async (propertyId, photoId) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "UPDATE property_photos SET is_cover = FALSE WHERE property_id = $1",
      [propertyId],
    );
    const result = await client.query(
      "UPDATE property_photos SET is_cover = TRUE WHERE id = $1 AND property_id = $2 RETURNING *",
      [photoId, propertyId],
    );
    await client.query("COMMIT");
    return result.rows[0] || null;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

export const deletePropertyPhoto = async (photoId) => {
  const result = await pool.query(
    "DELETE FROM property_photos WHERE id = $1 RETURNING *",
    [photoId],
  );
  return result.rows[0] || null;
};

export const reorderPropertyPhotos = async (photoIds) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (let i = 0; i < photoIds.length; i++) {
      await client.query(
        "UPDATE property_photos SET sort_order = $1 WHERE id = $2",
        [i, photoIds[i]],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

export const getPropertySections = async (villaId) => {
  const sectionsResult = await pool.query(
    `SELECT ps.id, ps.section_key, ps.section_name, ps.sort_order
     FROM property_sections ps
     JOIN properties p ON p.id = ps.property_id
     WHERE p.villa_id = $1
     ORDER BY ps.sort_order`,
    [villaId],
  );
  const sections = sectionsResult.rows;

  for (const section of sections) {
    const photosResult = await pool.query(
      `SELECT id, image_url, sort_order FROM property_photos WHERE section_id = $1 ORDER BY sort_order`,
      [section.id],
    );
    section.photos = photosResult.rows;
  }

  return sections;
};

export const createPropertySection = async ({ propertyId, sectionKey, sectionName }) => {
  const maxOrder = await pool.query(
    "SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_order FROM property_sections WHERE property_id = $1",
    [propertyId],
  );
  const sortOrder = maxOrder.rows[0].next_order;
  const result = await pool.query(
    `INSERT INTO property_sections (property_id, section_key, section_name, sort_order)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (property_id, section_key)
     DO UPDATE SET section_name = EXCLUDED.section_name
     RETURNING *`,
    [propertyId, sectionKey, sectionName, sortOrder],
  );
  return result.rows[0];
};

export const deletePropertySection = async (sectionId) => {
  const result = await pool.query(
    "DELETE FROM property_sections WHERE id = $1 RETURNING *",
    [sectionId],
  );
  return result.rows[0] || null;
};

export const reorderPropertySections = async (sectionIds) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (let i = 0; i < sectionIds.length; i++) {
      await client.query(
        "UPDATE property_sections SET sort_order = $1 WHERE id = $2",
        [i, sectionIds[i]],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

export const addSectionPhoto = async ({ propertyId, sectionId, imageUrl }) => {
  const maxOrder = await pool.query(
    "SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_order FROM property_photos WHERE section_id = $1",
    [sectionId],
  );
  const sortOrder = maxOrder.rows[0].next_order;
  const result = await pool.query(
    `INSERT INTO property_photos (property_id, section_id, image_url, is_cover, sort_order)
     VALUES ($1, $2, $3, FALSE, $4)
     RETURNING *`,
    [propertyId, sectionId, imageUrl, sortOrder],
  );
  return result.rows[0];
};

export const deleteSectionPhoto = async (photoId) => {
  const result = await pool.query(
    "DELETE FROM property_photos WHERE id = $1 RETURNING *",
    [photoId],
  );
  return result.rows[0] || null;
};

export const migrateVillaConfigsToNewTables = async () => {
  const configsResult = await pool.query("SELECT villa_id, config FROM villa_configs");
  const client = await pool.connect();
  let migrated = 0;

  try {
    await client.query("BEGIN");

    for (const row of configsResult.rows) {
      const { villa_id, config } = row;

      const propertyResult = await client.query(
        `INSERT INTO properties (villa_id, title, tagline, description, short_description, location, price_per_night, capacity, bedrooms, baths, pool_type, amenities)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (villa_id) DO NOTHING
         RETURNING id`,
        [
          villa_id,
          config.name || villa_id,
          config.tagline || "",
          config.description || "",
          config.shortDescription || "",
          config.location || "",
          config.price || 0,
          config.capacity || 2,
          config.bedrooms || 1,
          config.baths || "1.0",
          config.poolType || "",
          JSON.stringify(config.amenities || []),
        ],
      );

      if (propertyResult.rows.length === 0) {
        const existing = await client.query("SELECT id FROM properties WHERE villa_id = $1", [villa_id]);
        if (existing.rows.length === 0) continue;
      }

      const propertyId = propertyResult.rows[0]?.id || (await client.query("SELECT id FROM properties WHERE villa_id = $1", [villa_id])).rows[0].id;

      if (config.image) {
        await client.query(
          `INSERT INTO property_photos (property_id, image_url, is_cover, sort_order)
           VALUES ($1, $2, TRUE, 0)
           ON CONFLICT DO NOTHING`,
          [propertyId, config.image],
        );
      }

      let sortOrder = 1;
      for (const imgUrl of (config.gallery || [])) {
        await client.query(
          `INSERT INTO property_photos (property_id, image_url, is_cover, sort_order)
           VALUES ($1, $2, FALSE, $3)
           ON CONFLICT DO NOTHING`,
          [propertyId, imgUrl, sortOrder++],
        );
      }

      for (const section of (config.spaceSections || [])) {
        const sectionResult = await client.query(
          `INSERT INTO property_sections (property_id, section_key, section_name, sort_order)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (property_id, section_key)
           DO UPDATE SET section_name = EXCLUDED.section_name
           RETURNING id`,
          [propertyId, section.id, section.label, sortOrder++],
        );
        const sectionId = sectionResult.rows[0].id;

        let photoOrder = 1;
        for (const photo of (section.photos || [])) {
          await client.query(
            `INSERT INTO property_photos (property_id, section_id, image_url, is_cover, sort_order)
             VALUES ($1, $2, $3, FALSE, $4)
             ON CONFLICT DO NOTHING`,
            [propertyId, sectionId, photo, photoOrder++],
          );
        }
      }

      migrated++;
    }

    await client.query("COMMIT");
    console.log(`[Migration] Migrated ${migrated} villa configs to new tables`);
    return { success: true, migrated };
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("[Migration] Failed:", error.message);
    throw error;
  } finally {
    client.release();
  }
};

// ── Date Pricing CRUD ──

export const getDatePricingByVillaId = async (villaId) => {
  const result = await pool.query(
    `SELECT id, villa_id, start_date::text, end_date::text, price_per_night, label, created_at
     FROM date_pricing
     WHERE villa_id = $1
     ORDER BY start_date`,
    [villaId],
  );
  return result.rows;
};

export const getAllDatePricing = async () => {
  const result = await pool.query(
    `SELECT id, villa_id, start_date::text, end_date::text, price_per_night, label, created_at
     FROM date_pricing
     ORDER BY villa_id, start_date`,
  );
  return result.rows;
};

export const upsertDatePricing = async ({ villaId, startDate, endDate, pricePerNight, label }) => {
  const result = await pool.query(
    `INSERT INTO date_pricing (villa_id, start_date, end_date, price_per_night, label)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, villa_id, start_date::text, end_date::text, price_per_night, label, created_at`,
    [villaId, startDate, endDate, pricePerNight, label || null],
  );
  return result.rows[0];
};

export const deleteDatePricing = async (pricingId) => {
  const result = await pool.query(
    `DELETE FROM date_pricing WHERE id = $1 RETURNING *`,
    [pricingId],
  );
  return result.rows[0] || null;
};

export const findDatePricingOverlap = async (villaId, startDate, endDate, excludeId = null) => {
  const result = await pool.query(
    `SELECT id, villa_id, start_date::text, end_date::text, price_per_night, label
     FROM date_pricing
     WHERE villa_id = $1
       AND ($2::date, $3::date) OVERLAPS (start_date, end_date)
       AND ($4::BIGINT IS NULL OR id != $4)
     ORDER BY start_date
     LIMIT 1`,
    [villaId, startDate, endDate, excludeId],
  );
  return result.rows[0] || null;
};

// ── Reviews ──

export const getVillaReviews = async (villaId) => {
  const result = await pool.query(
    `SELECT vr.id, vr.villa_id, vr.guest_id, vr.guest_name, vr.rating, vr.comment, vr.created_at::text, vr.updated_at::text
     FROM villa_reviews vr
     WHERE vr.villa_id = $1
     ORDER BY vr.created_at DESC`,
    [villaId],
  );
  return result.rows;
};

export const hasCompletedBooking = async (villaId, guestId) => {
  const result = await pool.query(
    `SELECT 1 FROM bookings
     WHERE villa_id = $1 AND guest_id = $2 AND booking_status = 'completed'
     LIMIT 1`,
    [villaId, guestId],
  );
  return result.rowCount > 0;
};

export const createVillaReview = async ({ villaId, guestId, guestName, rating, comment }) => {
  const result = await pool.query(
    `INSERT INTO villa_reviews (villa_id, guest_id, guest_name, rating, comment)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (villa_id, guest_id)
     DO UPDATE SET rating = EXCLUDED.rating, comment = EXCLUDED.comment, updated_at = NOW()
     RETURNING id, villa_id, guest_id, guest_name, rating, comment, created_at::text, updated_at::text`,
    [villaId, guestId, guestName, rating, comment],
  );
  return result.rows[0];
};

export const updateVillaReview = async (reviewId, guestId, { rating, comment }) => {
  const result = await pool.query(
    `UPDATE villa_reviews
     SET rating = $1, comment = $2, updated_at = NOW()
     WHERE id = $3 AND guest_id = $4
     RETURNING id, villa_id, guest_id, guest_name, rating, comment, created_at::text, updated_at::text`,
    [rating, comment, reviewId, guestId],
  );
  return result.rows[0] || null;
};

export const deleteVillaReview = async (reviewId, guestId) => {
  const result = await pool.query(
    "DELETE FROM villa_reviews WHERE id = $1 AND guest_id = $2 RETURNING *",
    [reviewId, guestId],
  );
  return result.rows[0] || null;
};
