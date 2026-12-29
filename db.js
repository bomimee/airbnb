import pkg from "pg";
import dotenv from "dotenv";
import { parseBigintAsNumber, parseDateAsString } from "./lib/pgTypes.js";
import { getMigrationStatus, runMigrations } from "./lib/migrations.js";
import { addDays, eachNight, todayInVillaTz } from "./lib/dates.js";
import { seasonDatesText, seasonsLongerThan, seasonsShareANight } from "./lib/seasons.js";
import {
  MAX_HOLDS_PER_GUEST,
  MAX_HOLDS_PER_HOUR,
  MIN_MINUTES_LEFT_TO_PAY,
  nextHoldTerms,
  REHOLD_WINDOW_MINUTES,
} from "./lib/holds.js";
import {
  VILLA_CONFIG_PHOTO_KEYS,
  VILLA_CONTENT_KEYS,
  checkInput,
  propertyRoomsOf,
  villaCapacitySchema,
  villaPriceSchema,
} from "./lib/validation.js";
import { PAYPAL_ACTOR, STATUS_REASONS, SYSTEM_ACTOR } from "./lib/bookingStatus.js";
import { newBookingNumber } from "./lib/bookingNumber.js";
import { CAPTURE_ANSWER_WAIT_MINUTES, UNANSWERED_CAPTURE_RECHECK_HOURS } from "./lib/payments/timing.js";
import { isClosedAccountEmail } from "./lib/accountClose.js";
import { EMAIL_ADDRESS_PATTERN } from "./lib/redact.js";
import { MESSAGES_SHOWN } from "./lib/messages.js";

dotenv.config();

// Under `node --test`, refuse any database but a local one. A test that imports
// db.js (even indirectly, e.g. through lib/jobs.js) before startTestEnv() sets
// DATABASE_URL would otherwise build the pool from `.env`, and the test setup
// would then migrate and write to that database (2026-12-18 incident).
const isLoopbackDatabase = (url) => {
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);
  } catch {
    return false;
  }
};
if (process.env.NODE_TEST_CONTEXT && !isLoopbackDatabase(process.env.DATABASE_URL)) {
  throw new Error(
    "Tests may only use a local database. Import db.js (and modules that import it) after startTestEnv().",
  );
}

const { Pool, types } = pkg;

// Ids are BIGINT; read them as Numbers so `booking.guest_id === req.user.id` works.
types.setTypeParser(types.builtins.INT8, parseBigintAsNumber);
// Calendar dates (check-in, check-out, blocks) stay "YYYY-MM-DD" strings.
types.setTypeParser(types.builtins.DATE, parseDateAsString);

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // A request waits at most this long for a free connection instead of hanging
  // when every connection is busy (P3-3 review: a slow PayPal call holds one).
  connectionTimeoutMillis: 10000,
});

// The database closes connections on its own: Neon restarting or suspending a
// compute, maintenance, a network drop. node-postgres then raises 'error' on
// the connection's client, and on the pool too while the client sits idle
// there; an 'error' with no listener ended the server process (PLAN #119).
// Every client gets a listener for its whole life, so one taken from the pool
// (a transaction, a capture waiting for PayPal) is covered as well: the query
// it was running or runs next fails, the pool drops the client when it is
// released, and the next query opens a new connection. One log line per lost
// connection (a client can raise 'error' twice: the server's message, then the
// socket closing).
pool.on("connect", (client) => {
  let logged = false;
  client.on("error", (error) => {
    if (logged) return;
    logged = true;
    console.error(`[db] lost a database connection: ${error.message}`);
  });
});
// The client's own listener above logs it; the pool needs one of its own, or
// pool.emit("error") throws.
pool.on("error", () => {});

export const closePool = () => pool.end();

// Resolves once the database answers a query (GET /api/health, PLAN P6-3).
export const pingDatabase = async () => {
  await pool.query("SELECT 1");
};

// Schema lives in sql/migrations (PLAN P1-2). Booting never changes it:
// server.js only checks the status; `npm run migrate` applies.
export const migrateSchema = (options) => runMigrations(pool, options);
export const getSchemaStatus = () => getMigrationStatus(pool);

export const getAllVillaConfigs = async () => {
  const result = await pool.query("SELECT villa_id, config FROM villa_configs");
  return Object.fromEntries(result.rows.map((row) => [row.villa_id, row.config]));
};

// PLAN P2-1: a villa's price and guest limit live in properties, which is what
// bookings are charged and checked against. villa_configs keeps the copies an
// older host screen still edits there. During the transition such an edit
// reaches properties: a price or limit that differs from the stored config is
// the host's change and is written to properties too. One equal to the stored
// config is only the copy coming back and leaves properties alone, so a screen
// opened before a change in the pricing form does not undo it. A config
// without them (the current screens) keeps the stored copies.
const CONFIG_FIELDS_IN_PROPERTIES = [
  { key: "price", column: "price_per_night", schema: villaPriceSchema },
  { key: "capacity", column: "capacity", schema: villaCapacitySchema },
];

// What a save keeps of the stored config besides the content it sends (PLAN
// P5-4): the old photo fields (photos live in property_photos; the page no
// longer sees or sends these) and fields earlier screens wrote that the page
// no longer shows.
const keptOnSave = (stored) =>
  Object.fromEntries(Object.entries(stored ?? {}).filter(([key]) => !VILLA_CONTENT_KEYS.includes(key)));

export const upsertVillaConfigs = async (configs) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const [villaId, incoming] of Object.entries(configs)) {
      const stored = (
        await client.query("SELECT config FROM villa_configs WHERE villa_id = $1 FOR UPDATE", [villaId])
      ).rows[0]?.config;
      const content = Object.fromEntries(Object.entries(incoming).filter(([key]) => !VILLA_CONFIG_PHOTO_KEYS.includes(key)));
      const config = { ...keptOnSave(stored), ...content };
      for (const { key, column, schema } of CONFIG_FIELDS_IN_PROPERTIES) {
        if (!(key in incoming)) {
          if (stored && key in stored) config[key] = stored[key];
          continue;
        }
        if (stored && String(stored[key]) === String(incoming[key])) continue;
        const { data, error } = checkInput(schema, incoming[key]);
        if (error) throw Object.assign(new Error(`${villaId}.${key}: ${error}`), { status: 400 });
        await client.query(
          `UPDATE properties SET ${column} = $2, updated_at = NOW() WHERE villa_id = $1`,
          [villaId, data],
        );
      }
      await client.query(
        `INSERT INTO villa_configs (villa_id, config)
         VALUES ($1, $2)
         ON CONFLICT (villa_id)
         DO UPDATE SET config = EXCLUDED.config, updated_at = NOW()`,
        [villaId, config],
      );
      // The properties row's copy of the room counts and pool type follows the
      // content (#63); before, it kept what the first boot copied.
      const rooms = propertyRoomsOf(config);
      await client.query(
        `UPDATE properties
            SET bedrooms = COALESCE($2, bedrooms), baths = COALESCE($3, baths), pool_type = COALESCE($4, pool_type), updated_at = NOW()
          WHERE villa_id = $1
            AND (bedrooms IS DISTINCT FROM COALESCE($2, bedrooms) OR baths IS DISTINCT FROM COALESCE($3, baths)
                 OR pool_type IS DISTINCT FROM COALESCE($4, pool_type))`,
        [villaId, rooms.bedrooms, rooms.baths, rooms.poolType],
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

// An address finds its account in any letter case (#90, users_email_lower).
export const getUserByEmail = async (email) => {
  const result = await pool.query(
    `SELECT id, email, name, google_id, password_hash, role, email_verified_at, token_version FROM users WHERE lower(email) = lower($1) LIMIT 1`,
    [email],
  );
  return result.rows[0] || null;
};

export const getUserByGoogleId = async (googleId) => {
  const result = await pool.query(
    `SELECT id, email, name, google_id, role, email_verified_at, token_version FROM users WHERE google_id = $1 LIMIT 1`,
    [googleId],
  );
  return result.rows[0] || null;
};

export const getUserById = async (id) => {
  const result = await pool.query(
    `SELECT id, email, name, google_id, role, email_verified_at, token_version FROM users WHERE id = $1 LIMIT 1`,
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
     RETURNING id, email, name, google_id, role, email_verified_at, token_version`,
    [name, email, google_id, password_hash, role],
  );
  return result.rows[0];
};

// ───────────── Signing in with Google (PLAN P5-1) ─────────────

// Links a Google account to an account with this address that has neither a
// Google account nor a password (lib/googleSignIn.js says why): the account as
// it is now, or null when that is no longer so (another sign-in linked it
// first, or it changed since it was read).
export const linkGoogleAccount = async (userId, googleId, email) => {
  const result = await pool.query(
    `UPDATE users SET google_id = $2
      WHERE id = $1 AND email = $3 AND google_id IS NULL AND password_hash IS NULL
     RETURNING id, email, name, google_id, role, email_verified_at, token_version`,
    [userId, googleId, email],
  );
  return result.rows[0] || null;
};

// Keeps the one-time code a Google sign-in ended with, for `seconds`. Only its
// SHA-256 is stored, with the challenge of the browser that started the sign-in.
export const createGoogleSignInCode = async ({ userId, codeHash, challenge, seconds }) => {
  await pool.query(
    `INSERT INTO google_sign_in_codes (user_id, code_hash, challenge, expires_at)
     VALUES ($1, $2, $3, NOW() + make_interval(secs => $4))`,
    [userId, codeHash, challenge, seconds],
  );
};

// Uses a one-time code: its account, or null when there is no such code for
// this challenge, or it has expired or been used. One statement, so of two
// requests with one code only one signs in.
export const redeemGoogleSignInCode = async ({ codeHash, challenge }) => {
  const result = await pool.query(
    `WITH used AS (
       UPDATE google_sign_in_codes SET used_at = NOW()
        WHERE code_hash = $1 AND challenge = $2 AND used_at IS NULL AND expires_at > NOW()
       RETURNING user_id
     )
     SELECT u.id, u.email, u.name, u.google_id, u.role, u.email_verified_at, u.token_version
       FROM users u JOIN used ON used.user_id = u.id`,
    [codeHash, challenge],
  );
  return result.rows[0] || null;
};

// ───────────── Resetting a forgotten password (PLAN P5-3) ─────────────

// Keeps a link that sets a new password for the account at `email`, for
// `minutes`. Only the SHA-256 of the link's token is stored.
export const createPasswordReset = async ({ userId, email, tokenHash, minutes }) => {
  await pool.query(
    `INSERT INTO password_resets (user_id, email, token_hash, expires_at)
     VALUES ($1, $2, $3, NOW() + make_interval(mins => $4))`,
    [userId, email, tokenHash, minutes],
  );
};

// The account a reset link would change ({ id, email, role }), or null when
// there is no such link, it has expired or been used, or the account's
// address is no longer the one it was sent to. Changes nothing: the password
// is checked against the account's address and role before the link is used.
export const passwordResetAccount = async (tokenHash) => {
  const result = await pool.query(
    `SELECT u.id, u.email, u.role
       FROM password_resets r JOIN users u ON u.id = r.user_id AND u.email = r.email
      WHERE r.token_hash = $1 AND r.used_at IS NULL AND r.expires_at > NOW()`,
    [tokenHash],
  );
  return result.rows[0] || null;
};

// Uses a reset link: sets the account's new password, ends every sign-in made
// before it (token_version), confirms the address the link was sent to, and
// spends the account's other reset links. The account as it is now, or null
// when the link no longer works (as passwordResetAccount). The account's row
// is locked first, so two requests with one link, or with two links for one
// account, take turns (never a deadlock): the second finds its link spent.
export const redeemPasswordReset = async ({ tokenHash, passwordHash }) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const link = await client.query("SELECT user_id FROM password_resets WHERE token_hash = $1", [tokenHash]);
    if (!link.rows[0]) {
      await client.query("ROLLBACK");
      return null;
    }
    await client.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [link.rows[0].user_id]);
    const used = await client.query(
      `UPDATE password_resets r SET used_at = NOW()
         FROM users u
        WHERE r.token_hash = $1 AND r.used_at IS NULL AND r.expires_at > NOW()
          AND u.id = r.user_id AND u.email = r.email
       RETURNING r.user_id, r.email`,
      [tokenHash],
    );
    if (!used.rows[0]) {
      await client.query("ROLLBACK");
      return null;
    }
    const { user_id: userId, email } = used.rows[0];
    const changed = await client.query(
      `UPDATE users
          SET password_hash = $3, token_version = token_version + 1,
              email_verified_at = COALESCE(email_verified_at, NOW()), updated_at = NOW()
        WHERE id = $1 AND email = $2
       RETURNING id, email, name, google_id, role, email_verified_at, token_version`,
      [userId, email, passwordHash],
    );
    await client.query("UPDATE password_resets SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL", [userId]);
    await client.query("COMMIT");
    return changed.rows[0] || null;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

// ───────────── Host accounts (PLAN P5-3, npm run create-host) ─────────────

// A new host account whose address the owner vouches for. Null when an
// account already has the address (in any letter case).
export const createHostUser = async ({ name, email, passwordHash }) => {
  const result = await pool.query(
    `INSERT INTO users (name, email, password_hash, role, email_verified_at)
     VALUES ($1, $2, $3, 'host', NOW())
     ON CONFLICT DO NOTHING
     RETURNING id, email, name, role, email_verified_at, token_version`,
    [name, email, passwordHash],
  );
  return result.rows[0] || null;
};

// Makes the guest account at `email` a host with a new password, ending every
// sign-in made before (token_version): whoever chose its old password, a
// guest's 8 characters or someone who signed up with the owner's address
// first, cannot sign in as the host. Only an account whose address was
// confirmed. { user } when it was promoted; { role } when it is a host or
// admin already; { unconfirmed: true } when its address was never confirmed;
// null when there is no such account.
export const promoteUserToHost = async ({ email, passwordHash }) => {
  const result = await pool.query(
    `WITH found AS (SELECT id, role, email_verified_at FROM users WHERE lower(email) = lower($1) FOR UPDATE),
          promoted AS (
            UPDATE users
               SET role = 'host', password_hash = $2, token_version = users.token_version + 1, updated_at = NOW()
              FROM found
             WHERE users.id = found.id AND found.role = 'guest' AND found.email_verified_at IS NOT NULL
            RETURNING users.id, users.email, users.name, users.role, users.email_verified_at, users.token_version
          )
     SELECT (SELECT row_to_json(promoted) FROM promoted) AS user,
            (SELECT role FROM found) AS role,
            (SELECT email_verified_at IS NOT NULL FROM found) AS confirmed`,
    [email, passwordHash],
  );
  const row = result.rows[0];
  if (!row.role) return null;
  if (row.user) return { user: row.user };
  if (row.role === "guest" && !row.confirmed) return { unconfirmed: true };
  return { role: row.role };
};

// ───────────── Confirming an email address (PLAN P4-7) ─────────────

// Keeps a link that confirms `email` for the account, for `hours`. Only the
// SHA-256 of the link's token is stored.
export const createEmailVerification = async ({ userId, email, tokenHash, hours }) => {
  await pool.query(
    `INSERT INTO email_verifications (user_id, email, token_hash, expires_at)
     VALUES ($1, $2, $3, NOW() + make_interval(hours => $4))`,
    [userId, email, tokenHash, hours],
  );
};

// Uses a confirmation link and confirms its account's address: the account's
// id, or null when there is no such link, it has expired or been used, or the
// account's address is no longer the one it was sent to. One statement, so of
// two requests with one link only one uses it. An address keeps the time it
// was first confirmed.
export const redeemEmailVerification = async (tokenHash) => {
  const result = await pool.query(
    `WITH used AS (
       UPDATE email_verifications v SET used_at = NOW()
         FROM users u
        WHERE v.token_hash = $1 AND v.used_at IS NULL AND v.expires_at > NOW()
          AND u.id = v.user_id AND u.email = v.email
       RETURNING v.user_id, v.email
     )
     UPDATE users SET email_verified_at = COALESCE(users.email_verified_at, NOW())
       FROM used
      WHERE users.id = used.user_id AND users.email = used.email
      RETURNING users.id`,
    [tokenHash],
  );
  return result.rows[0] ? Number(result.rows[0].id) : null;
};

// Confirms the account's address while it is still `email` (Google sign-in,
// when Google says it verified that address).
export const confirmEmailOf = async (userId, email) => {
  await pool.query(
    "UPDATE users SET email_verified_at = COALESCE(email_verified_at, NOW()) WHERE id = $1 AND email = $2",
    [userId, email],
  );
};

// ───────────── Spent account links (PLAN P6-1, #96, #105) ─────────────

// Deletes Google sign-in codes, address confirmation links and password reset
// links that stopped working more than `keepDays` ago. A row past its
// expires_at never works again, used or not, so deleting it changes no
// answer; the counts that limit how many links go out are kept elsewhere
// (rate_limit_events). The counts of rows deleted from each table.
export const deleteSpentAccountLinks = async ({ keepDays }) => {
  const counts = {};
  for (const [name, table] of [
    ["googleCodes", "google_sign_in_codes"],
    ["emailLinks", "email_verifications"],
    ["passwordLinks", "password_resets"],
  ]) {
    const result = await pool.query(
      `DELETE FROM ${table} WHERE expires_at < NOW() - make_interval(days => $1)`,
      [keepDays],
    );
    counts[name] = result.rowCount;
  }
  return counts;
};

// ───────────── Closing a guest account (PLAN #131, lib/accountClose.js) ─────────────

// The account's bookings, and what of them still needs the account: stays to
// come (a live hold; a confirmed stay whose checkout day has not come in
// Bali); captures PayPal has not finished (PENDING; a call it did not answer,
// while PayPal may still finish it or the server still asks about it and has
// had no answer, #140, #144); refunds not settled (pending, or failed with
// money still owed, as the host's list counts them). Also told of, not
// counted against closing (#158): cancelled bookings marked paid with no
// payment row, from before online payment (the host refunded them by hand).
const closingCounts = async (client, userId, today) => {
  const result = await client.query(
    `SELECT
       (SELECT COUNT(*)::int FROM bookings b WHERE b.guest_id = $1) AS bookings,
       (SELECT COUNT(*)::int FROM bookings b
         WHERE b.guest_id = $1
           AND ((b.booking_status = 'pending' AND (b.hold_expires_at IS NULL OR b.hold_expires_at > NOW()))
             OR (b.booking_status = 'confirmed' AND b.check_out_date > $2::date))) AS upcoming,
       (SELECT COUNT(*)::int FROM payments p JOIN bookings b ON b.id = p.booking_id
         WHERE b.guest_id = $1 AND p.status = 'pending'
           AND (p.provider_capture_id IS NOT NULL
             OR (p.metadata->>'capture_unanswered_at')::timestamptz > clock_timestamp() - make_interval(mins => $3)
             OR ((p.metadata->>'capture_unanswered_at')::timestamptz > NOW() - make_interval(hours => $4)
               AND COALESCE((p.metadata->>'capture_unanswered_checked_at')::timestamptz
                              < (p.metadata->>'capture_unanswered_at')::timestamptz, TRUE)))) AS payments_in_progress,
       (SELECT COUNT(*)::int FROM refunds r JOIN bookings b ON b.id = r.booking_id
         WHERE b.guest_id = $1
           AND (r.status = 'pending'
             OR (r.status = 'failed' AND r.kind <> 'external'
               AND r.amount_minor - (${EXTERNAL_SINCE("succeeded")} - r.deducted_external_minor) > 0))) AS open_refunds,
       (SELECT COUNT(*)::int FROM bookings b
         WHERE b.guest_id = $1 AND b.booking_status = 'cancelled' AND b.payment_status = 'paid'
           AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.booking_id = b.id)) AS paid_without_record`,
    [userId, today, CAPTURE_ANSWER_WAIT_MINUTES, UNANSWERED_CAPTURE_RECHECK_HOURS],
  );
  const counts = result.rows[0];
  return {
    bookings: counts.bookings,
    upcoming: counts.upcoming,
    paymentsInProgress: counts.payments_in_progress,
    openRefunds: counts.open_refunds,
    paidWithoutRecord: counts.paid_without_record,
  };
};

const accountForClosing = (row) => ({
  id: Number(row.id),
  email: row.email,
  name: row.name,
  role: row.role,
  hasPassword: row.has_password,
  hasGoogle: row.has_google,
});
const ACCOUNT_FOR_CLOSING_COLUMNS =
  "id, email, name, role, password_hash IS NOT NULL AS has_password, google_id IS NOT NULL AS has_google";

// The account with `email` and its counts (closingCounts), or null.
export const guestAccountForClosing = async (email, today) => {
  const result = await pool.query(`SELECT ${ACCOUNT_FOR_CLOSING_COLUMNS} FROM users WHERE lower(email) = lower($1)`, [email]);
  if (!result.rows[0]) return null;
  const user = accountForClosing(result.rows[0]);
  return { user, ...(await closingCounts(pool, user.id, today)) };
};

// Closes account `userId` if it still has `email` and `problemOf` (given the
// account and its counts) finds nothing against it, under the guest's lock (a
// new booking takes it too, and refuses a closed account under it).
// { outcome: "closed", bookings, linksDeleted, emailsSkipped, reviewsRenamed },
// { outcome: "refused", problem } or { outcome: "not_found" }.
export const closeGuestAccountRow = ({ userId, email, today, closedName, closedEmail, problemOf }) =>
  withLocks([guestLock(userId)], async (client) => {
    const found = await client.query(`SELECT ${ACCOUNT_FOR_CLOSING_COLUMNS} FROM users WHERE id = $1 FOR UPDATE`, [userId]);
    if (!found.rows[0] || found.rows[0].email.toLowerCase() !== String(email).trim().toLowerCase()) return { outcome: "not_found" };
    const user = accountForClosing(found.rows[0]);
    const counts = await closingCounts(client, userId, today);
    const problem = problemOf({ user, ...counts });
    if (problem) return { outcome: "refused", problem };
    const taken = await client.query("SELECT 1 FROM users WHERE lower(email) = lower($1)", [closedEmail]);
    if (taken.rowCount > 0) {
      return { outcome: "refused", problem: { code: "ADDRESS_TAKEN", message: `Another account has the address ${closedEmail}.` } };
    }

    await client.query(
      `UPDATE users SET name = $2, email = $3, google_id = NULL, password_hash = NULL, email_verified_at = NULL,
              token_version = token_version + 1, updated_at = NOW()
        WHERE id = $1`,
      [userId, closedName, closedEmail],
    );
    let linksDeleted = 0;
    for (const table of ["google_sign_in_codes", "email_verifications", "password_resets"]) {
      linksDeleted += (await client.query(`DELETE FROM ${table} WHERE user_id = $1`, [userId])).rowCount;
    }
    const skipped = await client.query(
      "UPDATE email_outbox SET status = 'skipped', last_error = 'account closed' WHERE lower(recipient) = lower($1) AND status = 'pending'",
      [user.email],
    );
    // An error kept from before #169 may name the old address too.
    await client.query(
      "UPDATE email_outbox SET recipient = $2, last_error = regexp_replace(last_error, $3, '[address]', 'g') WHERE lower(recipient) = lower($1)",
      [user.email, closedEmail, EMAIL_ADDRESS_PATTERN],
    );
    // Reviews keep a copy of the name, shown on the villa's page.
    const reviews = await client.query("UPDATE villa_reviews SET guest_name = $2, updated_at = NOW() WHERE guest_id = $1", [userId, closedName]);
    return { outcome: "closed", bookings: counts.bookings, linksDeleted, emailsSkipped: skipped.rowCount, reviewsRenamed: reviews.rowCount };
  });

// ───────────── Rate limits (PLAN P1-8; P5-2 builds on this) ─────────────

// Events older than this are deleted: no limit looks back further.
const RATE_LIMIT_KEEP_HOURS = 24;

// Counts `subject`'s events in `bucket` over the last `windowMinutes` and, when
// there are fewer than `limit`, records one more. Under a lock on the bucket
// and subject, so concurrent requests (on any server instance) cannot both
// take the last slot. Returns { allowed: true, id } (the event, for
// releaseRateLimitSlot) or { allowed: false, retryAfterSeconds }.
export const takeRateLimitSlot = ({ bucket, subject, limit, windowMinutes }) =>
  withLocks([`rate:${bucket}:${subject}`], async (client) => {
    const window = await client.query(
      `SELECT COUNT(*)::int AS n,
              EXTRACT(EPOCH FROM MIN(created_at) + make_interval(mins => $3) - clock_timestamp())::float8 AS seconds_to_slot
         FROM rate_limit_events
        WHERE bucket = $1 AND subject = $2 AND created_at > clock_timestamp() - make_interval(mins => $3)`,
      [bucket, subject, windowMinutes],
    );
    if (window.rows[0].n >= limit) {
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(window.rows[0].seconds_to_slot)) };
    }
    const event = await client.query("INSERT INTO rate_limit_events (bucket, subject) VALUES ($1, $2) RETURNING id", [bucket, subject]);
    await client.query("DELETE FROM rate_limit_events WHERE created_at < NOW() - make_interval(hours => $1)", [RATE_LIMIT_KEEP_HOURS]);
    return { allowed: true, id: event.rows[0].id };
  });

// Deletes events older than RATE_LIMIT_KEEP_HOURS. takeRateLimitSlot does it
// too, but only when a new event is made: with no requests, old ones would
// stay (#132). Returns how many were deleted.
export const deleteOldRateLimitEvents = async () => {
  const result = await pool.query("DELETE FROM rate_limit_events WHERE created_at < NOW() - make_interval(hours => $1)", [
    RATE_LIMIT_KEEP_HOURS,
  ]);
  return result.rowCount;
};

// Gives back a slot takeRateLimitSlot took, for limits that count only some
// outcomes (a failed sign-in, PLAN P5-3): the slot is taken before the work,
// so concurrent requests cannot all pass, and given back when the outcome
// is one that does not count.
export const releaseRateLimitSlot = async (id) => {
  await pool.query("DELETE FROM rate_limit_events WHERE id = $1", [id]);
};

// A payment hold whose time is up, before the hold-expiry job (or the next
// write to the villa) marks it cancelled: lists show it as expired, not as a
// booking in progress (PLAN P3-4, #43).
const holdLapsed = (alias = "") =>
  `(${alias}booking_status = 'pending' AND (${alias}hold_expires_at IS NULL OR ${alias}hold_expires_at <= NOW()))`;

// The guest's own bookings, each with how many of the host's messages in its
// conversation they have not read (PLAN #92; booking_messages_unread).
export const getBookingsByUserId = async (userId) => {
  const result = await pool.query(
    `SELECT id, booking_number, villa_id, check_in_date, check_out_date, guests, nights, price_per_night, total_amount, payment_status, booking_status,
            hold_expires_at, ${holdLapsed()} AS hold_lapsed, created_at,
            (SELECT COUNT(*)::int FROM booking_messages m
              WHERE m.booking_id = bookings.id AND m.sender = 'host' AND m.read_at IS NULL) AS unread_messages
     FROM bookings
     WHERE guest_id = $1
     ORDER BY created_at DESC`,
    [userId],
  );
  return result.rows;
};

export const getAllBookings = async () => {
  const result = await pool.query(
    `SELECT b.id, b.booking_number, b.villa_id, b.guest_id, u.email AS guest_email, b.check_in_date, b.check_out_date, b.guests, b.nights, b.price_per_night, b.total_amount, b.payment_status, b.booking_status,
            b.hold_expires_at, ${holdLapsed("b.")} AS hold_lapsed, b.created_at,
            d.lead_guest_name, d.phone, d.nationality, d.arrival_time, d.special_requests, d.updated_at
     FROM bookings b
     LEFT JOIN users u ON u.id = b.guest_id
     LEFT JOIN booking_guest_details d ON d.booking_id = b.id
     ORDER BY b.created_at DESC`,
  );
  // Who is coming (PLAN P4-5), for the host's list.
  return result.rows.map(({ lead_guest_name, phone, nationality, arrival_time, special_requests, updated_at, ...booking }) => ({
    ...booking,
    guest_details: guestDetailsOf({ lead_guest_name, phone, nationality, arrival_time, special_requests, updated_at }),
  }));
};

// What channel calendars have given, for the host's booking list (PLAN #183,
// lib/hostBookingList.js channelStays): the nights they block, those recorded
// as passed, and the calendars. One statement, so a sync in between is seen
// whole or not at all. A calendar's address is a secret of the host's: it is
// read here to tell which site it is, and not sent on.
export const getChannelStayRows = async () => {
  const result = await pool.query(
    `SELECT
       (SELECT COALESCE(json_agg(json_build_object('villa_id', villa_id, 'source', source, 'external_uid', external_uid,
                                                   'start_date', start_date, 'end_date', end_date) ORDER BY id), '[]')
          FROM availability_blocks WHERE source LIKE 'ical:%') AS blocks,
       (SELECT COALESCE(json_agg(json_build_object('villa_id', villa_id, 'source', source, 'external_uid', external_uid,
                                                   'night', night) ORDER BY villa_id, source, night), '[]')
          FROM channel_nights) AS nights,
       (SELECT COALESCE(json_agg(json_build_object('id', id, 'name', name, 'url', url) ORDER BY id), '[]')
          FROM external_calendars) AS calendars`,
  );
  return result.rows[0];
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
// Waiting for a lock longer than LOCK_WAIT gives up with a 503 ("try again"):
// a capture holds a villa's locks while PayPal answers (P3-3), and waiters must
// not pile up and take every connection.
const LOCK_WAIT = "8s";
const busy = () => Object.assign(new Error("This villa's calendar is busy. Please try again in a moment."), { status: 503 });

const withLocks = async (keys, work) => {
  const client = await pool.connect();
  let connectionBroken = false;
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL lock_timeout = '${LOCK_WAIT}'`);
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
    if (error.code === "55P03") throw busy();
    throw error;
  } finally {
    client.release(connectionBroken || undefined);
  }
};

// Names who changes a booking's status in this transaction, and why (PLAN
// P3-4): the trigger from 019 records them with every change in
// booking_events. Call it in the transaction, right before the statement
// that changes a status (a later one in the same transaction may name another).
const actAs = (client, actor, reason) =>
  client.query("SELECT set_config('sentilow.actor', $1, true), set_config('sentilow.reason', $2, true)", [actor, reason]);

const conflict = (message) => Object.assign(new Error(message), { status: 409 });
const inMinutes = (seconds) => {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
};

// Pending bookings of the villa whose hold lapsed become cancelled (kept, not
// deleted). Call under the villa lock before writing nights: the exclusion
// constraint still counts them. The hold-expiry job also runs it (P3-4,
// expireLapsedHolds).
const cancelHoldsThatLapsed = async (client, villaId) => {
  await actAs(client, SYSTEM_ACTOR, STATUS_REASONS.holdLapsed);
  return client.query(
    `UPDATE bookings SET booking_status = 'cancelled', updated_at = NOW()
      WHERE villa_id = $1 AND ${holdLapsed()}`,
    [villaId],
  );
};

// The hold-expiry job (PLAN P3-4): every villa's lapsed holds, each under its
// villa's lock. Returns how many were cancelled. Safe to run twice at once:
// the second finds nothing left.
export const expireLapsedHolds = async () => {
  const villas = await pool.query(`SELECT DISTINCT villa_id FROM bookings WHERE ${holdLapsed()}`);
  let cancelled = 0;
  for (const { villa_id: villaId } of villas.rows) {
    // A villa busy past the lock wait is left to the next run; the others go on.
    try {
      const result = await withLocks([villaLock(villaId)], (client) => cancelHoldsThatLapsed(client, villaId));
      cancelled += result.rowCount;
    } catch (error) {
      console.error(`[jobs] hold expiry: villa ${villaId} skipped this run: ${error.message}`);
    }
  }
  return cancelled;
};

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
//
// `openHoldsOf` (a user id) answers for that guest: their own holds do not
// count, because a new request of theirs reuses or releases them
// (createBookingHold), except a hold whose payment PayPal may still be taking:
// a capture it is processing (#50), or a capture call it did not answer in the
// last CAPTURE_ANSWER_WAIT_MINUTES (#154). Their requests for other stays are
// refused meanwhile (#152), so its nights show taken to them too. (Asking for
// the same stay again still gets that hold back, or, for the unanswered one, a
// fresh hold in its place when it is about to end or the terms differ:
// #148(3).) Only the public calendar and availability pass it (PLAN P1-6);
// booking creation and host blocks see every hold. `your_payment` marks such
// a hold of theirs, so their calendar can say why its nights are taken (#163):
// it is about their own stay only (invariant 10).
export const getTakenRanges = async (villaId, from, to, db = pool, { openHoldsOf = null } = {}) => {
  const result = await db.query(
    `SELECT check_in_date AS start_date, check_out_date AS end_date,
            ($4::bigint IS NOT NULL AND guest_id IS NOT DISTINCT FROM $4::bigint AND booking_status = 'pending') AS your_payment
       FROM bookings
      WHERE villa_id = $1 AND ${ACTIVE_BOOKING}
        AND check_in_date < $3 AND check_out_date > $2
        AND NOT ($4::bigint IS NOT NULL AND guest_id IS NOT DISTINCT FROM $4::bigint
                 AND booking_status = 'pending' AND NOT ${PAYMENT_MAY_BE_TAKEN("$5")})
     UNION ALL
     SELECT start_date, end_date, false
       FROM availability_blocks
      WHERE villa_id = $1
        AND start_date < $3 AND end_date > $2
     ORDER BY start_date`,
    [villaId, from, to, openHoldsOf, CAPTURE_ANSWER_WAIT_MINUTES],
  );
  return result.rows;
};

// What holds a villa's nights of [from, to), for the host calendar (PLAN P2-4):
// the bookings (confirmed and completed stays, and payment holds still live,
// as ACTIVE_BOOKING counts them) with what tells them apart, and the blocks,
// the host's own and other channels' (with the channel's name). Nothing about
// who the guest is; the host's booking list shows that.
export const getHostCalendarHolds = async (villaId, from, to) => {
  const [bookings, blocks] = await Promise.all([
    pool.query(
      `SELECT id, booking_number, check_in_date, check_out_date, nights, guests, total_amount,
              booking_status, payment_status, hold_expires_at
         FROM bookings
        WHERE villa_id = $1 AND (${ACTIVE_BOOKING} OR booking_status = 'completed')
          AND check_in_date < $3 AND check_out_date > $2
        ORDER BY check_in_date, id`,
      [villaId, from, to],
    ),
    pool.query(
      `SELECT b.start_date, b.end_date, b.source, c.name AS channel
         FROM availability_blocks b
         LEFT JOIN external_calendars c ON b.source = 'ical:' || c.id
        WHERE b.villa_id = $1 AND b.start_date < $3 AND b.end_date > $2
        ORDER BY b.start_date`,
      [villaId, from, to],
    ),
  ]);
  return { bookings: bookings.rows, blocks: blocks.rows };
};

// Blocks as the nights they cover, per villa. Blocks may overlap; each night
// is listed once.
//   blockedDates:  the host's own blocks, { villaId: ["YYYY-MM-DD", ...] }
//   importedDates: nights imported from other channels (PLAN P1-7), with the
//                  channel names, { villaId: { "YYYY-MM-DD": "Airbnb" } }
export const getAllBlockedDates = async () => {
  const result = await pool.query(
    `SELECT b.villa_id, b.start_date, b.end_date, b.source, c.name AS channel
       FROM availability_blocks b
       LEFT JOIN external_calendars c ON b.source = 'ical:' || c.id
      ORDER BY b.villa_id, b.source, b.start_date`,
  );
  // Overlapping ranges of one villa and source are merged first, so a feed of
  // many overlapping long stays is not expanded night by night once per stay.
  const ranges = [];
  for (const row of result.rows) {
    const last = ranges.at(-1);
    if (last && last.villa_id === row.villa_id && last.source === row.source && row.start_date <= last.end_date) {
      if (row.end_date > last.end_date) last.end_date = row.end_date;
    } else {
      ranges.push({ ...row });
    }
  }
  const blockedDates = {};
  const importedDates = {};
  for (const row of ranges) {
    for (const night of eachNight(row.start_date, row.end_date)) {
      if (row.source === "manual") {
        (blockedDates[row.villa_id] ??= new Set()).add(night);
      } else {
        const channels = ((importedDates[row.villa_id] ??= {})[night] ??= new Set());
        channels.add(row.channel ?? "another channel");
      }
    }
  }
  for (const villaId of Object.keys(blockedDates)) blockedDates[villaId] = [...blockedDates[villaId]].sort();
  for (const nights of Object.values(importedDates)) {
    for (const night of Object.keys(nights)) nights[night] = [...nights[night]].sort().join(", ");
  }
  return { blockedDates, importedDates };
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

// Frees the host's own blocks on the nights [from, to). A block reaching
// outside the range keeps its nights there: it is replaced by the pieces
// before `from` and from `to` on, with the same reason and source. Under the
// villa lock: two unblocks cutting the same block at once would otherwise lose
// one (the second DELETE skips the row the first replaced and cannot see the
// new pieces).
// Blocks imported from other channels stay (#40): they are bookings made
// there, and the next sync removes them once the channel drops them.
// Returns { importedKept: true } when such a block still covers one of the nights.
export const unblockNights = (villaId, from, to) =>
  withLocks([villaLock(villaId)], async (client) => {
    await client.query(
      `WITH removed AS (
         DELETE FROM availability_blocks
          WHERE villa_id = $1 AND source = 'manual' AND start_date < $3 AND end_date > $2
         RETURNING villa_id, start_date, end_date, reason, created_at, source, external_uid
       )
       INSERT INTO availability_blocks (villa_id, start_date, end_date, reason, created_at, source, external_uid)
       SELECT villa_id, start_date, $2::date, reason, created_at, source, external_uid FROM removed WHERE start_date < $2::date
       UNION ALL
       SELECT villa_id, $3::date, end_date, reason, created_at, source, external_uid FROM removed WHERE end_date > $3::date`,
      [villaId, from, to],
    );
    const imported = await client.query(
      `SELECT 1 FROM availability_blocks
        WHERE villa_id = $1 AND source <> 'manual' AND start_date < $3 AND end_date > $2
        LIMIT 1`,
      [villaId, from, to],
    );
    return { importedKept: imported.rowCount > 0 };
  });

// ───────────── Channel calendars, iCal (PLAN P1-7) ─────────────

export const MAX_CALENDARS_PER_VILLA = 10;

// availability_blocks.source of the blocks imported from one calendar.
const sourceOfCalendar = (calendarId) => `ical:${calendarId}`;

// The token in the villa's export URL. `newToken` is stored first if the villa
// has none yet.
export const ensureIcalExportToken = async (villaId, newToken) => {
  await pool.query(
    `INSERT INTO ical_exports (villa_id, token) VALUES ($1, $2) ON CONFLICT (villa_id) DO NOTHING`,
    [villaId, newToken],
  );
  return getIcalExportToken(villaId);
};

export const getIcalExportToken = async (villaId) => {
  const result = await pool.query("SELECT token FROM ical_exports WHERE villa_id = $1", [villaId]);
  return result.rows[0]?.token ?? null;
};

// The old URL stops working at once.
export const replaceIcalExportToken = async (villaId, newToken) => {
  const result = await pool.query(
    `INSERT INTO ical_exports (villa_id, token) VALUES ($1, $2)
     ON CONFLICT (villa_id) DO UPDATE SET token = EXCLUDED.token, updated_at = NOW()
     RETURNING token`,
    [villaId, newToken],
  );
  return result.rows[0].token;
};

// What the villa's own feed shows: confirmed stays and the host's own blocks
// that end after `today`. Pending holds are left out, and so are blocks
// imported from other channels (each channel has its own bookings already,
// and sending them back would echo them). Only kinds, ids and dates.
export const getExportRanges = async (villaId, today) => {
  const result = await pool.query(
    `SELECT 'booking' AS kind, id, check_in_date AS start_date, check_out_date AS end_date
       FROM bookings
      WHERE villa_id = $1 AND booking_status = 'confirmed' AND check_out_date > $2
     UNION ALL
     SELECT 'block', id, start_date, end_date
       FROM availability_blocks
      WHERE villa_id = $1 AND source = 'manual' AND end_date > $2
     ORDER BY start_date, kind, id`,
    [villaId, today],
  );
  return result.rows;
};

const CALENDAR_COLUMNS = `c.id, c.villa_id, c.name, c.url, c.last_synced_at, c.last_error, c.created_at,
  (SELECT COUNT(*)::int FROM availability_blocks b
    WHERE b.villa_id = c.villa_id AND b.source = 'ical:' || c.id) AS imported_stays`;

export const listExternalCalendars = async (villaId) => {
  const result = await pool.query(
    `SELECT ${CALENDAR_COLUMNS} FROM external_calendars c WHERE c.villa_id = $1 ORDER BY c.created_at, c.id`,
    [villaId],
  );
  return result.rows;
};

export const listAllExternalCalendars = async () => {
  const result = await pool.query(`SELECT ${CALENDAR_COLUMNS} FROM external_calendars c ORDER BY c.id`);
  return result.rows;
};

export const getExternalCalendar = async (villaId, calendarId) => {
  const result = await pool.query(
    `SELECT ${CALENDAR_COLUMNS} FROM external_calendars c WHERE c.villa_id = $1 AND c.id = $2`,
    [villaId, calendarId],
  );
  return result.rows[0] ?? null;
};

// 409 past MAX_CALENDARS_PER_VILLA or for a URL the villa already has.
export const createExternalCalendar = ({ villaId, name, url }) =>
  withLocks([villaLock(villaId)], async (client) => {
    const count = await client.query("SELECT COUNT(*)::int AS n FROM external_calendars WHERE villa_id = $1", [villaId]);
    if (count.rows[0].n >= MAX_CALENDARS_PER_VILLA) {
      throw conflict(`A villa can have at most ${MAX_CALENDARS_PER_VILLA} channel calendars`);
    }
    try {
      const result = await client.query(
        `INSERT INTO external_calendars (villa_id, name, url) VALUES ($1, $2, $3) RETURNING id`,
        [villaId, name, url],
      );
      return result.rows[0].id;
    } catch (error) {
      if (error.code === "23505") throw conflict("This calendar address is already added");
      throw error;
    }
  });

// Removes the calendar and the nights imported from it (they open again,
// unless something else holds them). Null when the villa has no such calendar.
// The nights its blocks showed sold until then stay recorded (PLAN #138).
export const deleteExternalCalendar = (villaId, calendarId, today) =>
  withLocks([villaLock(villaId)], async (client) => {
    const removed = await client.query(
      "DELETE FROM external_calendars WHERE villa_id = $1 AND id = $2 RETURNING id, last_synced_at, nights_recorded_from",
      [villaId, calendarId],
    );
    if (removed.rowCount === 0) return null;
    const source = sourceOfCalendar(calendarId);
    const { last_synced_at: lastSyncedAt, nights_recorded_from: recordedFrom } = removed.rows[0];
    const confirmedEnd = confirmedNightsEnd(lastSyncedAt, today);
    if (confirmedEnd) await recordPassedChannelNights(client, villaId, source, confirmedEnd);
    // What the report must still know once the calendar is gone (#142): from
    // when its nights are recorded (a calendar synced only before 034 recorded
    // none: from today), and, as gaps, the nights no feed will tell of: those
    // after its last sync's day, and each of its stays still to come. For a
    // calendar synced only before 034 the nights before yesterday count as
    // unknown already (the report knows nights from yesterday at the latest).
    if (lastSyncedAt) {
      await client.query(
        `INSERT INTO channel_recordings (villa_id, source, recorded_from) VALUES ($1, $2, $3)
         ON CONFLICT (villa_id, source) DO NOTHING`,
        [villaId, source, recordedFrom ?? today],
      );
      const yesterday = addDays(today, -1);
      await recordChannelGap(client, villaId, source, recordedFrom || confirmedEnd > yesterday ? confirmedEnd : yesterday, today);
      const ahead = await client.query(
        "SELECT start_date, end_date FROM availability_blocks WHERE villa_id = $1 AND source = $2 AND end_date > $3 ORDER BY start_date, end_date",
        [villaId, source, today],
      );
      for (const stay of ahead.rows) {
        await recordChannelGap(client, villaId, source, stay.start_date > today ? stay.start_date : today, stay.end_date);
      }
    }
    const blocks = await client.query("DELETE FROM availability_blocks WHERE villa_id = $1 AND source = $2", [villaId, source]);
    return { removedStays: blocks.rowCount };
  });

// The database clock. A sync takes it before fetching, and stores it as
// last_synced_at, so a sync that fetched earlier never overwrites a later one.
export const databaseNow = async () => (await pool.query("SELECT clock_timestamp() AS now")).rows[0].now;

// Not over a sync that fetched later and succeeded.
export const recordCalendarSyncError = (calendarId, message, fetchedAt) =>
  pool.query(
    `UPDATE external_calendars SET last_error = $2
      WHERE id = $1 AND (last_synced_at IS NULL OR last_synced_at <= $3)`,
    [calendarId, message, fetchedAt],
  );

// The calendar's nights [from, to) may be missing from channel_nights (#142):
// no sync showed them. Nothing when the range is empty.
const recordChannelGap = async (client, villaId, source, from, to) => {
  if (!(from < to)) return;
  await client.query(
    "INSERT INTO channel_night_gaps (villa_id, source, from_night, to_night) VALUES ($1, $2, $3, $4)",
    [villaId, source, from, to],
  );
};

// Records in channel_nights each night before `before` that the calendar's
// blocks (`source`) hold, once a night: other channels' nights for the
// revenue report, kept after the sync lets them go (PLAN #138). Never fails
// on a night two blocks share (DO NOTHING): a sync that failed here would
// leave nights another channel sold open for booking.
const recordPassedChannelNights = (client, villaId, source, before) =>
  client.query(
    `INSERT INTO channel_nights (villa_id, night, source, external_uid)
     SELECT b.villa_id, b.start_date + g, b.source, b.external_uid
       FROM availability_blocks b,
            generate_series(0, LEAST(b.end_date, $3::date) - b.start_date - 1) AS g
      WHERE b.villa_id = $1 AND b.source = $2 AND b.start_date < $3::date
     ON CONFLICT (villa_id, night, source) DO NOTHING`,
    [villaId, source, before],
  );

// The end of the nights the calendar's blocks, as they are, show sold: up to
// and including the day of its last applied sync, and before `today`. A night
// after that day was last seen still to come, and the channel may have let
// it go since. Null before its first sync (it has no blocks).
const confirmedNightsEnd = (lastSyncedAt, today) => {
  if (!lastSyncedAt) return null;
  const end = addDays(todayInVillaTz(lastSyncedAt), 1);
  return end < today ? end : today;
};

// Makes the calendar's imported blocks exactly `stays` ([{ uid, start, end }]),
// under the villa lock that booking creation and host blocks take:
//   - its blocks no longer in the feed are deleted (only this calendar's);
//   - new ones are inserted, unchanged ones stay as they are;
//   - pending holds on those nights whose payment has not started are
//     cancelled: the nights are sold on the other channel, and a guest who paid
//     now would be double booked. A hold whose capture is in progress and a
//     confirmed booking are never cancelled here: they show up for the host as
//     conflicts (getImportConflicts);
//   - last_synced_at becomes fetchedAt and last_error is cleared;
//   - passed nights are recorded in channel_nights (PLAN #138): the next
//     day's sync keeps only the nights from yesterday on, and a channel may
//     stop listing a stay once it has passed. Before the change, those of its
//     blocks up to the day of the last sync (confirmedNightsEnd); after it,
//     those before `today`, which this feed just showed. nights_recorded_from
//     is set to yesterday at the first such sync: every night from then on is
//     recorded while syncs run.
// Returns null and changes nothing when the calendar is gone or a sync that
// fetched later was applied first. A feed with no stays at all, while this
// calendar still blocks nights after `today`, changes nothing either unless
// `releaseAll`: it returns { held: n } (n such blocks). A channel that answers
// with an empty calendar by mistake would otherwise open every night it sold.
export const applyCalendarImport = ({ villaId, calendarId, stays, fetchedAt, today, releaseAll = false }) =>
  withLocks([villaLock(villaId)], async (client) => {
    const calendar = await client.query(
      `SELECT id, last_synced_at, nights_recorded_from FROM external_calendars
        WHERE id = $1 AND villa_id = $2 AND (last_synced_at IS NULL OR last_synced_at <= $3)
        FOR UPDATE`,
      [calendarId, villaId, fetchedAt],
    );
    if (calendar.rowCount === 0) return null;
    const source = sourceOfCalendar(calendarId);
    if (stays.length === 0 && !releaseAll) {
      const current = await client.query(
        "SELECT COUNT(*)::int AS n FROM availability_blocks WHERE villa_id = $1 AND source = $2 AND end_date > $3",
        [villaId, source, today],
      );
      if (current.rows[0].n > 0) return { held: current.rows[0].n };
    }
    await cancelHoldsThatLapsed(client, villaId);
    const confirmedEnd = confirmedNightsEnd(calendar.rows[0].last_synced_at, today);
    if (confirmedEnd) await recordPassedChannelNights(client, villaId, source, confirmedEnd);
    // After days without a sync (#142): the nights after the last sync's day
    // and before yesterday (which this feed shows) may be missing.
    if (confirmedEnd && calendar.rows[0].nights_recorded_from) {
      await recordChannelGap(client, villaId, source, confirmedEnd, addDays(today, -1));
    }

    const feed = [villaId, source, stays.map((s) => s.uid), stays.map((s) => s.start), stays.map((s) => s.end)];
    const removed = await client.query(
      `DELETE FROM availability_blocks b
        WHERE b.villa_id = $1 AND b.source = $2
          AND NOT EXISTS (
            SELECT 1 FROM unnest($3::text[], $4::date[], $5::date[]) AS s(uid, start_date, end_date)
             WHERE s.uid = b.external_uid AND s.start_date = b.start_date AND s.end_date = b.end_date)`,
      feed,
    );
    const added = await client.query(
      `INSERT INTO availability_blocks (villa_id, start_date, end_date, source, external_uid)
       SELECT $1, s.start_date, s.end_date, $2, s.uid
         FROM unnest($3::text[], $4::date[], $5::date[]) AS s(uid, start_date, end_date)
        WHERE NOT EXISTS (
          SELECT 1 FROM availability_blocks b
           WHERE b.villa_id = $1 AND b.source = $2 AND b.external_uid = s.uid
             AND b.start_date = s.start_date AND b.end_date = s.end_date)`,
      feed,
    );
    await actAs(client, SYSTEM_ACTOR, STATUS_REASONS.channelBlock);
    const holds = await client.query(
      `UPDATE bookings SET booking_status = 'cancelled', updated_at = NOW()
        WHERE villa_id = $1 AND booking_status = 'pending' AND NOT ${CAPTURE_IN_PROGRESS}
          AND EXISTS (
            SELECT 1 FROM availability_blocks b
             WHERE b.villa_id = $1 AND b.source = $2
               AND b.start_date < bookings.check_out_date AND b.end_date > bookings.check_in_date)`,
      [villaId, source],
    );
    await recordPassedChannelNights(client, villaId, source, today);
    const recorded = await client.query(
      `UPDATE external_calendars
          SET last_synced_at = $2, last_error = NULL, nights_recorded_from = COALESCE(nights_recorded_from, $3)
        WHERE id = $1
        RETURNING nights_recorded_from`,
      [calendarId, fetchedAt, addDays(today, -1)],
    );
    // Kept after the calendar is removed (#142).
    await client.query(
      `INSERT INTO channel_recordings (villa_id, source, recorded_from) VALUES ($1, $2, $3)
       ON CONFLICT (villa_id, source) DO NOTHING`,
      [villaId, source, recorded.rows[0].nights_recorded_from],
    );
    return { stays: stays.length, added: added.rowCount, removed: removed.rowCount, holdsCancelled: holds.rowCount };
  });

// Direct bookings (confirmed, or a hold whose payment is in progress) that
// share nights with a booking imported from another channel: a double booking
// for the host to resolve. Nothing is cancelled for it automatically. For the
// host only: it carries booking numbers. Stays that ended by `today` are left out.
export const getImportConflicts = async (today) => {
  const result = await pool.query(
    `SELECT bk.id AS booking_id, bk.booking_number, bk.villa_id, bk.booking_status,
            bk.check_in_date, bk.check_out_date, c.id AS calendar_id, c.name AS channel,
            GREATEST(bk.check_in_date, b.start_date) AS start_date,
            LEAST(bk.check_out_date, b.end_date) AS end_date
       FROM availability_blocks b
       JOIN external_calendars c ON b.source = 'ical:' || c.id
       JOIN bookings bk ON bk.villa_id = b.villa_id
            AND bk.check_in_date < b.end_date AND bk.check_out_date > b.start_date
      WHERE ${ACTIVE_BOOKING} -- bookings' columns: the other two tables have none of these names
        AND bk.check_out_date > $1
      ORDER BY bk.check_in_date, bk.id, c.id, start_date`,
    [today],
  );
  return result.rows;
};

// hold_seconds_left comes from the database clock, so the checkout's countdown
// does not depend on the guest's clock.
// A booking (as `bookings`) with a capture PayPal has not finished: money may
// be on its way, so no second order is made for it and its hold is kept.
const CAPTURE_IN_PROGRESS =
  "EXISTS (SELECT 1 FROM payments p WHERE p.booking_id = bookings.id AND p.provider_capture_id IS NOT NULL AND p.status = 'pending')";

// A booking (as `bookings`) whose payment PayPal may still be taking: a
// capture it is processing, or, with no capture recorded, a capture call it did
// not answer in the last `minutes` (the parameter that holds
// CAPTURE_ANSWER_WAIT_MINUTES, #140). A payment PayPal refused once is pending
// again while it is captured again (reopenFailedPayment, #159).
const PAYMENT_MAY_BE_TAKEN = (minutes) =>
  `(${CAPTURE_IN_PROGRESS} OR EXISTS (SELECT 1 FROM payments p WHERE p.booking_id = bookings.id` +
  ` AND p.provider_capture_id IS NULL AND p.status = 'pending'` +
  ` AND (p.metadata->>'capture_unanswered_at')::timestamptz > clock_timestamp() - make_interval(mins => ${minutes})))`;

// A booking (as `bookings`) PayPal took no money for: no capture recorded,
// and no payment that succeeded (even if refunded since). Its nights count
// against the guest asking for them again (P1-8, nextHoldTerms).
const NEVER_CAPTURED =
  "NOT EXISTS (SELECT 1 FROM payments p WHERE p.booking_id = bookings.id" +
  " AND (p.provider_capture_id IS NOT NULL OR p.status IN ('succeeded', 'refunded')))";

const BOOKING_COLUMNS =
  "id, booking_number, villa_id, guest_id, check_in_date, check_out_date, guests, nights, " +
  "price_per_night, total_amount, first_night_amount, cancellation_policy, price_breakdown, payment_status, booking_status, hold_expires_at, hold_extended, created_at, " +
  "EXTRACT(EPOCH FROM hold_expires_at - clock_timestamp())::float8 AS hold_seconds_left";

// Makes a payment hold: a pending booking that keeps [checkInDate, checkOutDate)
// for HOLD_MINUTES (PLAN P1-4). One transaction under the guest's and the
// villa's locks:
//   1. the villa's lapsed holds are cancelled;
//   2. the same guest asking again for the same stay at the same price gets
//      their live hold back unchanged (reused: true; the hold is not extended),
//      while it has at least MIN_MINUTES_LEFT_TO_PAY left. A hold closer to its
//      end is cancelled and replaced by a fresh one, so a guest who comes back
//      late can still pay (P3-3, #42);
//   3. a guest who started MAX_HOLDS_PER_HOUR holds in the last hour gets a
//      429 (P1-8);
//   4. the guest's own holds on any of these nights that are live or ended
//      less than REHOLD_WINDOW_MINUTES ago set the new hold's end
//      (nextHoldTerms, P1-8): it keeps the earliest of the nights' ends, gets
//      the one extension, or is a 409 while a night's end has passed. Asking
//      again, with other guests or other dates, never makes a hold last longer;
//   5. a guest with another live hold whose payment PayPal may still be
//      taking gets a 409 until it is settled or the hold ends (#152);
//      otherwise their other live holds beyond MAX_HOLDS_PER_GUEST - 1 are
//      released, oldest first;
//   6. a booked or blocked night is a 409, and everything above rolls back,
//      so a failed request leaves the guest's existing hold alone;
//   7. insert. The exclusion constraint is the last line: 23P01 is a 409 too.
// Amounts come from the server's quote (invariant 4) and are stored with the
// booking, with the villa's cancellation policy and the first night's charge
// a tier may keep (invariant 5, P3-1, P3-6). A hold is reused only for the
// same amount, policy and first night, except that a hold PayPal is capturing
// comes back under the terms it was made with: the guest is paying for it as
// it is.
export const createBookingHold = ({
  villaId,
  guestId,
  checkInDate,
  checkOutDate,
  guests,
  nights,
  pricePerNight,
  totalAmount,
  firstNightAmount,
  cancellationPolicy,
  // The quote the hold is made from, kept for the booking page (P4-2, #62).
  priceBreakdown,
  // Who asks (PLAN P3-4, booking_events), e.g. "guest:12"; a host's own hold
  // says "host:3", as the host's cancel does.
  actor = `guest:${guestId}`,
  // Who is coming (PLAN P4-5, lib/guestDetails.js), when the guest gave it:
  // kept with the hold, new or asked for again. Null leaves what it has.
  guestDetails = null,
}) =>
  withLocks([guestLock(guestId), villaLock(villaId)], async (client) => {
    // An account closed after the request was signed in (PLAN #131): closing
    // takes the guest's lock too, so it is seen here.
    const account = await client.query("SELECT email FROM users WHERE id = $1", [guestId]);
    if (!account.rows[0] || isClosedAccountEmail(account.rows[0].email)) {
      throw Object.assign(new Error("Please sign in again."), { status: 401, code: "SIGNED_OUT" });
    }
    await cancelHoldsThatLapsed(client, villaId);

    const existing = await client.query(
      `SELECT ${BOOKING_COLUMNS} FROM bookings
        WHERE guest_id = $1 AND villa_id = $2 AND check_in_date = $3 AND check_out_date = $4
          AND guests = $5 AND total_amount = $6
          AND ((cancellation_policy = $8::jsonb AND first_night_amount = $9) OR ${CAPTURE_IN_PROGRESS})
          AND booking_status = 'pending' AND hold_expires_at > NOW()
          AND (hold_expires_at > clock_timestamp() + make_interval(mins => $7) OR ${CAPTURE_IN_PROGRESS})
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
      [guestId, villaId, checkInDate, checkOutDate, guests, totalAmount, MIN_MINUTES_LEFT_TO_PAY, JSON.stringify(cancellationPolicy), firstNightAmount],
    );
    if (existing.rowCount > 0) {
      if (guestDetails) await saveGuestDetails(client, existing.rows[0].id, guestDetails);
      return { booking: existing.rows[0], reused: true };
    }

    const started = await client.query(
      `SELECT COUNT(*)::int AS n,
              EXTRACT(EPOCH FROM MIN(created_at) + INTERVAL '1 hour' - clock_timestamp())::float8 AS seconds_to_slot
         FROM bookings
        WHERE guest_id = $1 AND created_at > clock_timestamp() - INTERVAL '1 hour'`,
      [guestId],
    );
    if (started.rows[0].n >= MAX_HOLDS_PER_HOUR) {
      const retryAfterSeconds = Math.max(1, Math.ceil(started.rows[0].seconds_to_slot));
      throw Object.assign(new Error(`You have started too many bookings in the last hour. Please try again in ${inMinutes(retryAfterSeconds)}.`), {
        status: 429,
        code: "TOO_MANY_HOLDS",
        retryAfterSeconds,
      });
    }

    // This guest's recent holds on these nights (P1-8): live, released by
    // another request or by a cancel, or lapsed less than the window ago, and
    // never paid for (a payment PayPal took, even if refunded since, is not
    // abuse). Each night is held until the latest of the holds on it ends; the
    // new hold keeps the earliest of those ends. Whether one that ended was
    // waiting on PayPal's answer about a capture call (#160).
    const recent = await client.query(
      `WITH recent AS (
         SELECT check_in_date, check_out_date, hold_expires_at, hold_extended,
                hold_expires_at <= clock_timestamp() AND EXISTS (
                  SELECT 1 FROM payments p
                   WHERE p.booking_id = bookings.id AND p.status = 'pending' AND p.metadata ? 'capture_unanswered_at'
                ) AS ended_unanswered
           FROM bookings
          WHERE guest_id = $1 AND villa_id = $2 AND check_in_date < $4 AND check_out_date > $3
            AND booking_status IN ('pending', 'cancelled') AND payment_status = 'pending'
            AND hold_expires_at > clock_timestamp() - make_interval(mins => $5)
            AND ${NEVER_CAPTURED}
       ), nights AS (
         SELECT night, MAX(r.hold_expires_at) AS ends_at
           FROM generate_series($3::date, $4::date - 1, INTERVAL '1 day') AS night
           JOIN recent r ON r.check_in_date <= night AND r.check_out_date > night
          GROUP BY night
       )
       SELECT MIN(ends_at) AS ends_at,
              EXTRACT(EPOCH FROM MIN(ends_at) - clock_timestamp())::float8 AS seconds_left,
              EXTRACT(EPOCH FROM MAX(ends_at) - clock_timestamp())::float8 AS latest_end_seconds_left,
              (SELECT BOOL_OR(hold_extended) FROM recent) AS extended,
              (SELECT BOOL_OR(ended_unanswered) FROM recent) AS ended_unanswered
         FROM nights`,
      [guestId, villaId, checkInDate, checkOutDate, REHOLD_WINDOW_MINUTES],
    );
    const previous = recent.rows[0].ends_at
      ? {
          secondsLeft: recent.rows[0].seconds_left,
          latestEndSecondsLeft: recent.rows[0].latest_end_seconds_left,
          extended: recent.rows[0].extended,
        }
      : null;
    const terms = nextHoldTerms(previous);
    if (terms.ended) {
      // A capture call PayPal never answered may still take money for the
      // ended hold: a late capture of it is refunded in full (decideCapture).
      const wait = inMinutes(terms.retryAfterSeconds);
      throw Object.assign(
        new Error(
          recent.rows[0].ended_unanswered
            ? `Your hold on these dates ended before PayPal answered about your payment. If PayPal took it, it will be refunded in full: check My bookings. So that other guests can book these dates too, you can hold them again in ${wait}.`
            : `Your hold on these dates has ended. So that other guests can book them too, you can hold them again in ${wait}.`,
        ),
        { status: 409, code: "HOLD_ENDED", retryAfterSeconds: terms.retryAfterSeconds },
      );
    }

    // The guest's own hold on these exact nights that is about to end: replaced,
    // unless PayPal is still processing a payment for it (that one comes back above).
    await actAs(client, actor, STATUS_REASONS.holdReplaced);
    await client.query(
      `UPDATE bookings SET booking_status = 'cancelled', updated_at = NOW()
        WHERE guest_id = $1 AND villa_id = $2 AND check_in_date = $3 AND check_out_date = $4
          AND booking_status = 'pending' AND NOT ${CAPTURE_IN_PROGRESS}`,
      [guestId, villaId, checkInDate, checkOutDate],
    );

    // A hold the guest may already have paid for is not let go for a new
    // search, and no second stay is held beside it: money PayPal takes late
    // would be left with no stay, or pay for a second stay on the same nights
    // (#152). The same stay asking again was answered or replaced above.
    // Whether such a hold shares nights with this request, and would count
    // among the recent holds above once it ends (#160).
    const paying = await client.query(
      `SELECT CEIL(EXTRACT(EPOCH FROM MAX(hold_expires_at) - clock_timestamp()))::int AS seconds_left,
              BOOL_OR(shares_nights) AS shares_nights
         FROM (SELECT hold_expires_at,
                      villa_id = $3 AND check_in_date < $5 AND check_out_date > $4
                        AND payment_status = 'pending' AND ${NEVER_CAPTURED} AS shares_nights
                 FROM bookings
                WHERE guest_id = $1 AND booking_status = 'pending' AND hold_expires_at > NOW()
                  AND ${PAYMENT_MAY_BE_TAKEN("$2")}) AS paying`,
      [guestId, CAPTURE_ANSWER_WAIT_MINUTES, villaId, checkInDate, checkOutDate],
    );
    if (paying.rows[0].seconds_left !== null) {
      // Until the hold ends: an unanswered call may stop counting sooner (once
      // CAPTURE_ANSWER_WAIT_MINUTES have passed), never later. If a night's
      // end among the recent holds above has passed by then, the request is
      // refused until the window after the latest of them is over, as
      // nextHoldTerms answers (#160): such a paying hold is one of them.
      let retryAfterSeconds = Math.max(paying.rows[0].seconds_left, 1);
      if (previous && previous.secondsLeft <= retryAfterSeconds) {
        const latestEnd = Math.max(previous.secondsLeft, previous.latestEndSecondsLeft ?? previous.secondsLeft);
        retryAfterSeconds = Math.max(retryAfterSeconds, Math.ceil(REHOLD_WINDOW_MINUTES * 60 + latestEnd));
      }
      const wait = inMinutes(retryAfterSeconds);
      throw Object.assign(
        new Error(
          paying.rows[0].shares_nights
            ? `PayPal may still be taking your payment for a stay you are holding on some of these nights. Check it in My bookings. So that other guests can book them too, you can hold these nights again in ${wait}.`
            : `PayPal may still be taking your payment for a stay you are holding. Check it in My bookings before holding other dates, or try again in ${wait}.`,
        ),
        { status: 409, code: "OTHER_PAYMENT_IN_PROGRESS", retryAfterSeconds },
      );
    }

    await actAs(client, actor, STATUS_REASONS.holdLimit);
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

    // Random, so it cannot be guessed (P4-2). 60 bits: two holds meeting on one
    // number is a unique-key error, never a shared booking.
    const bookingNumber = newBookingNumber();
    await actAs(client, actor, STATUS_REASONS.holdCreated);
    let booking;
    try {
      const result = await client.query(
        `INSERT INTO bookings (
           booking_number, villa_id, guest_id, check_in_date, check_out_date, guests, nights,
           price_per_night, total_amount, payment_status, booking_status, hold_expires_at, hold_extended,
           cancellation_policy, first_night_amount, price_breakdown
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', 'pending',
                   COALESCE($10::timestamptz, NOW() + make_interval(mins => $11)), $12, $13::jsonb, $14, $15::jsonb)
         RETURNING ${BOOKING_COLUMNS}`,
        [
          bookingNumber,
          villaId,
          guestId,
          checkInDate,
          checkOutDate,
          guests,
          nights,
          pricePerNight,
          totalAmount,
          terms.inherit ? recent.rows[0].ends_at : null,
          terms.minutes ?? 0,
          terms.extended,
          JSON.stringify(cancellationPolicy),
          firstNightAmount,
          priceBreakdown ? JSON.stringify(priceBreakdown) : null,
        ],
      );
      booking = result.rows[0];
    } catch (error) {
      if (error.code === "23P01") throw conflict("Selected dates are no longer available");
      throw error;
    }
    if (guestDetails) await saveGuestDetails(client, booking.id, guestDetails);
    return { booking, reused: false };
  });

// ───────────── Guest details (PLAN P4-5) ─────────────

const GUEST_DETAILS_COLUMNS = `lead_guest_name, phone, nationality, arrival_time, special_requests, updated_at`;

// A booking's guest details as the API gives them, or null.
const guestDetailsOf = (row) =>
  row && row.lead_guest_name
    ? {
        leadGuestName: row.lead_guest_name,
        phone: row.phone,
        nationality: row.nationality,
        arrivalTime: row.arrival_time ?? null,
        specialRequests: row.special_requests ?? null,
        updatedAt: row.updated_at ?? null,
      }
    : null;

// Keeps `details` (read by lib/guestDetails.js) as the booking's, in the
// caller's transaction (`db`: a client or the pool).
// A database error here is passed on without its detail, which quotes the
// row: guest details are never logged.
export const saveGuestDetails = async (db, bookingId, details) => {
  try {
    const result = await db.query(
      `INSERT INTO booking_guest_details (booking_id, lead_guest_name, phone, nationality, arrival_time, special_requests)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (booking_id) DO UPDATE SET
         lead_guest_name = EXCLUDED.lead_guest_name, phone = EXCLUDED.phone, nationality = EXCLUDED.nationality,
         arrival_time = EXCLUDED.arrival_time, special_requests = EXCLUDED.special_requests, updated_at = NOW()
       RETURNING ${GUEST_DETAILS_COLUMNS}`,
      [bookingId, details.leadGuestName, details.phone, details.nationality, details.arrivalTime, details.specialRequests],
    );
    return guestDetailsOf(result.rows[0]);
  } catch (error) {
    throw Object.assign(new Error(`The guest details of booking ${bookingId} could not be saved (${error.code ?? "no code"})`), {
      code: error.code,
    });
  }
};

export const updateGuestDetails = (bookingId, details) => saveGuestDetails(pool, bookingId, details);

export const getGuestDetails = async (bookingId) => {
  const result = await pool.query(`SELECT ${GUEST_DETAILS_COLUMNS} FROM booking_guest_details WHERE booking_id = $1`, [bookingId]);
  return guestDetailsOf(result.rows[0]);
};

// The details the guest gave last, with any of their bookings: the booking
// form starts from them. Null if none.
export const getLatestGuestDetails = async (guestId) => {
  const result = await pool.query(
    `SELECT ${GUEST_DETAILS_COLUMNS.split(", ").map((column) => `d.${column}`).join(", ")}
       FROM booking_guest_details d JOIN bookings b ON b.id = d.booking_id
      WHERE b.guest_id = $1
      ORDER BY d.updated_at DESC, d.booking_id DESC
      LIMIT 1`,
    [guestId],
  );
  return guestDetailsOf(result.rows[0]);
};

// How long an ended hold keeps its guest details after a capture call PayPal
// never answered about: as long as the host's payment list shows the call
// (getPaymentAttention), so the host can still reach the guest if PayPal
// shows money was taken. The host marking it checked does not shorten it.
const UNANSWERED_CAPTURE_DETAILS_DAYS = 90;

// Deletes the guest details (P4-5) of payment holds that ended unpaid (#94,
// D14): holds that lapsed, were let go, or were replaced by a fresh hold
// (which keeps its own copy). A cancelled booking stays cancelled (019), and
// money taken late for an ended hold is refunded in full, so these details
// are not needed again. Kept while money may have been taken:
//   - a payment succeeded or was refunded, or PayPal is processing a capture
//     (pending with a capture recorded). A payment PayPal refused (failed,
//     even with the declined capture kept, #161) took nothing.
//   - PayPal did not answer a capture call: while the call is still being
//     asked about (`unansweredCaptureHours` after it, lib/payments/timing.js),
//     and after that, if PayPal never answered, for
//     UNANSWERED_CAPTURE_DETAILS_DAYS (#148).
// A booking marked paid with no payment record (from before online payment,
// #158) keeps them too. Returns how many were deleted. The hold-expiry job
// runs it.
export const deleteEndedHoldGuestDetails = async ({ unansweredCaptureHours = UNANSWERED_CAPTURE_RECHECK_HOURS } = {}) => {
  const result = await pool.query(
    `DELETE FROM booking_guest_details d
      USING bookings
      WHERE bookings.id = d.booking_id
        AND bookings.booking_status = 'cancelled' AND bookings.payment_status = 'pending'
        AND NOT EXISTS (
          SELECT 1 FROM payments p
           WHERE p.booking_id = bookings.id
             AND (p.status IN ('succeeded', 'refunded') OR (p.status = 'pending' AND p.provider_capture_id IS NOT NULL)))
        AND NOT EXISTS (
          SELECT 1 FROM payments p
           WHERE p.booking_id = bookings.id AND p.metadata ? 'capture_unanswered_at'
             AND p.provider_capture_id IS NULL AND p.status = 'pending'
             AND ((p.metadata->>'capture_unanswered_at')::timestamptz > NOW() - make_interval(hours => $1)
                  OR (${NEVER_ANSWERED_CAPTURE}
                      AND (p.metadata->>'capture_unanswered_at')::timestamptz > NOW() - make_interval(days => $2))))`,
    [unansweredCaptureHours, UNANSWERED_CAPTURE_DETAILS_DAYS],
  );
  return result.rowCount;
};

// ───────────── Booking emails (PLAN P4-3) ─────────────

// Whether booking events queue emails: only while the server can send them
// (server.js sets it with its mailer). An event from while email was off gets
// no email later on, which would tell a guest of a payment days afterwards.
let emailQueueOn = false;
export const setEmailQueueOn = (on) => {
  emailQueueOn = Boolean(on);
};

// Runs `work` in a savepoint of the caller's transaction: an email that
// cannot be queued is logged and left out, and never undoes the payment,
// cancel or refund it is about.
const queueingEmails = async (client, label, work) => {
  if (!emailQueueOn) return;
  await client.query("SAVEPOINT queue_emails");
  try {
    await work();
    await client.query("RELEASE SAVEPOINT queue_emails");
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT queue_emails");
    console.error(`[mail] ${label}: its emails could not be queued:`, error.message);
  }
};

// `dueInMinutes`: first tried that long from now (a message's email, P4-4).
const insertEmail = (client, { kind, bookingId, recipient, dedupeKey, details = {}, dueInMinutes = 0 }) =>
  client.query(
    `INSERT INTO email_outbox (kind, booking_id, recipient, dedupe_key, details, next_attempt_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, NOW() + make_interval(mins => $6))
     ON CONFLICT (dedupe_key) DO NOTHING`,
    [kind, bookingId, recipient, dedupeKey, JSON.stringify(details), dueInMinutes],
  );

// The booking guest's address, or null when it is not one.
const guestEmailOf = async (client, bookingId) => {
  const result = await client.query("SELECT u.email FROM bookings b JOIN users u ON u.id = b.guest_id WHERE b.id = $1", [bookingId]);
  const email = result.rows[0]?.email;
  return typeof email === "string" && email.indexOf("@") > 0 ? email : null;
};

// The booking guest's address now, read before a guest email is drawn up and
// again just before it is sent (#158), or null. FOR SHARE waits for an
// account close still under way (it holds the user's row) and reads what it
// left.
export const currentGuestEmail = async (bookingId) => {
  const result = await pool.query(
    "SELECT u.email FROM bookings b JOIN users u ON u.id = b.guest_id WHERE b.id = $1 FOR SHARE OF u",
    [bookingId],
  );
  return result.rows[0]?.email ?? null;
};

// The same email to every host account (role host; not admin: the owner's
// call, 2026-12-21), one row each.
// `keyPart`: what the dedupe key names besides the kind (the booking, or a
// message: one email per event and host).
const queueHostEmails = (client, kind, bookingId, details, { keyPart = bookingId, dueInMinutes = 0 } = {}) =>
  client.query(
    `INSERT INTO email_outbox (kind, booking_id, recipient, dedupe_key, details, next_attempt_at)
     SELECT $1, $2, email, $3 || lower(email), $4::jsonb, NOW() + make_interval(mins => $5)
       FROM users
      WHERE role = 'host' AND position('@' IN email) > 1
      ORDER BY id
     ON CONFLICT (dedupe_key) DO NOTHING`,
    [kind, bookingId, `${kind}:${keyPart}:`, JSON.stringify(details), dueInMinutes],
  );

// A payment confirmed the booking: the guest's confirmation and receipt, and
// the hosts' notice. In the confirm's transaction (lib/payments/checkout.js).
export const queueBookingConfirmedEmails = (client, { bookingId, payment, capture }) =>
  queueingEmails(client, `booking ${bookingId}`, async () => {
    const paid = { amountMinor: capture.amountMinor, currency: capture.currency };
    const guest = await guestEmailOf(client, bookingId);
    if (guest) {
      await insertEmail(client, { kind: "booking_confirmed", bookingId, recipient: guest, dedupeKey: `booking_confirmed:${bookingId}` });
      await insertEmail(client, {
        kind: "payment_receipt",
        bookingId,
        recipient: guest,
        dedupeKey: `payment_receipt:${payment.id}`,
        details: { paymentId: payment.id, provider: payment.provider, ...paid },
      });
    }
    await queueHostEmails(client, "host_new_booking", bookingId, paid);
  });

// A confirmed booking was cancelled: the guest is told what happens with
// their money; the hosts are told when the guest cancelled. `refundHow`:
// "online" (a refund queued to the provider, `refundId`), "host" (one the
// host arranges) or "none". What the provider answers comes after: the email
// reads the refund row when it is drawn up.
export const queueCancellationEmails = (client, { bookingId, by, refundMinor, currency, refundHow, refundId = null }) =>
  queueingEmails(client, `booking ${bookingId}`, async () => {
    const details = { by, refundMinor, currency, refundHow, ...(refundId ? { refundId } : {}) };
    const guest = await guestEmailOf(client, bookingId);
    if (guest) await insertEmail(client, { kind: "booking_cancelled", bookingId, recipient: guest, dedupeKey: `booking_cancelled:${bookingId}`, details });
    if (by === "guest") await queueHostEmails(client, "host_booking_cancelled", bookingId, details);
  });

// The provider said a refund of ours went through (invariant 7).
const REFUND_EMAIL_KINDS = ["cancellation", "unconfirmed_payment"];
const queueRefundSentEmail = (client, refund) =>
  queueingEmails(client, `refund ${refund.id}`, async () => {
    if (!REFUND_EMAIL_KINDS.includes(refund.kind)) return;
    const guest = await guestEmailOf(client, refund.booking_id);
    if (!guest) return;
    await insertEmail(client, {
      kind: "refund_sent",
      bookingId: refund.booking_id,
      recipient: guest,
      dedupeKey: `refund_sent:${refund.id}`,
      details: { refundId: refund.id, kind: refund.kind, amountMinor: Number(refund.amount_minor), currency: refund.currency },
    });
  });

// Check-in reminders for confirmed stays starting from `firstDay` to
// `lastDay`, once each. A stay confirmed in the last day is left out: its
// confirmation says the same. Returns how many were queued.
export const queuePreArrivalEmails = async (firstDay, lastDay) => {
  if (!emailQueueOn) return 0;
  const result = await pool.query(
    `INSERT INTO email_outbox (kind, booking_id, recipient, dedupe_key)
     SELECT 'pre_arrival', b.id, u.email, 'pre_arrival:' || b.id
       FROM bookings b
       JOIN users u ON u.id = b.guest_id
      WHERE b.booking_status = 'confirmed'
        AND b.check_in_date BETWEEN $1::date AND $2::date
        AND position('@' IN u.email) > 1
        AND NOT EXISTS (
          SELECT 1 FROM email_outbox o
           WHERE o.booking_id = b.id AND o.kind = 'booking_confirmed' AND o.created_at > NOW() - INTERVAL '1 day'
        )
     ON CONFLICT (dedupe_key) DO NOTHING`,
    [firstDay, lastDay],
  );
  return result.rowCount;
};

// Takes up to `limit` emails that are due, oldest first, and moves each one's
// next try `leaseMinutes` on (counting the try), so another worker does not
// take it meanwhile; a worker that stops mid-send leaves it to be tried again
// then.
export const claimDueEmails = async (limit, leaseMinutes) => {
  const result = await pool.query(
    `UPDATE email_outbox
        SET attempts = attempts + 1, next_attempt_at = NOW() + make_interval(mins => $2::int)
      WHERE id IN (
        SELECT id FROM email_outbox
         WHERE status = 'pending' AND next_attempt_at <= NOW()
         ORDER BY next_attempt_at, id
         LIMIT $1
         FOR UPDATE SKIP LOCKED
      )
      RETURNING *`,
    [limit, leaseMinutes],
  );
  return result.rows.sort((a, b) => a.id - b.id);
};

// Hands back emails claimDueEmails took but that were not tried (the server
// was stopping, #127): due at once, and the try they never had not counted.
// Only while still as claimed (same try count, still pending).
export const releaseClaimedEmails = async (rows) => {
  if (rows.length === 0) return;
  await pool.query(
    `UPDATE email_outbox e SET attempts = e.attempts - 1, next_attempt_at = NOW()
       FROM unnest($1::bigint[], $2::int[]) AS c(id, attempts)
      WHERE e.id = c.id AND e.attempts = c.attempts AND e.status = 'pending'`,
    [rows.map((row) => row.id), rows.map((row) => row.attempts)],
  );
};

// Keeps what an email was first drawn up as (`rendered`, and what it told of
// a refund), so a try after a lost answer sends the same email under the same
// idempotency key: the provider takes it as the one it has.
export const saveRenderedEmail = async (id, facts) => {
  await pool.query("UPDATE email_outbox SET details = details || $2::jsonb WHERE id = $1", [id, JSON.stringify(facts)]);
};

// What the booking's cancellation email told the guest of the refund, once it
// was sent (refundStateOf), or null.
export const sentCancellationRefundState = async (bookingId) => {
  const result = await pool.query(
    "SELECT details->>'refundState' AS state FROM email_outbox WHERE booking_id = $1 AND kind = 'booking_cancelled' AND status = 'sent'",
    [bookingId],
  );
  return result.rows[0]?.state ?? null;
};

export const markEmailSent = async (id) => {
  await pool.query("UPDATE email_outbox SET status = 'sent', sent_at = NOW(), last_error = NULL WHERE id = $1 AND status = 'pending'", [id]);
};

// A try that failed: tried again in `retryInMinutes`, or failed for good when
// that is null.
export const markEmailAttemptFailed = async (id, { error, retryInMinutes }) => {
  await pool.query(
    `UPDATE email_outbox
        SET status = CASE WHEN $3::int IS NULL THEN 'failed' ELSE 'pending' END,
            next_attempt_at = CASE WHEN $3::int IS NULL THEN next_attempt_at ELSE NOW() + make_interval(mins => $3::int) END,
            last_error = $2
      WHERE id = $1 AND status = 'pending'`,
    [id, String(error).slice(0, 500), retryInMinutes],
  );
};

// An email that no longer applies when its time came.
export const markEmailSkipped = async (id, reason) => {
  await pool.query("UPDATE email_outbox SET status = 'skipped', last_error = $2 WHERE id = $1 AND status = 'pending'", [id, reason]);
};
// A guest email whose account was closed after it was queued or taken
// (#158): not sent, and it keeps the closed account's address, not the old
// one (as the close does for the emails it sees).
export const skipEmailOfClosedAccount = async (id, closedEmail) => {
  await pool.query(
    "UPDATE email_outbox SET status = 'skipped', last_error = 'account closed', recipient = $2 WHERE id = $1 AND status = 'pending'",
    [id, closedEmail],
  );
};

// What the host is shown (#88): emails that failed for good, and ones that
// failed and wait to be tried again, from the last 90 days, newest first.
export const getEmailAttention = async () => {
  const result = await pool.query(
    `SELECT o.id, o.kind, o.booking_id, b.booking_number, b.booking_status, o.recipient, o.status, o.attempts, o.last_error,
            o.created_at, o.next_attempt_at
       FROM email_outbox o
       -- A payment email to the host may name no booking (#91).
       LEFT JOIN bookings b ON b.id = o.booking_id
      WHERE (o.status = 'failed' OR (o.status = 'pending' AND o.last_error IS NOT NULL))
        AND o.created_at > NOW() - INTERVAL '90 days'
      ORDER BY o.created_at DESC, o.id DESC
      LIMIT 100`,
  );
  return result.rows;
};

// The host's retry of a failed email: due now, with all its tries again,
// drawn up afresh and sent under a new idempotency key (`hostRetries`).
// Null when it had not failed.
export const retryFailedEmail = async (id) => {
  const result = await pool.query(
    `UPDATE email_outbox
        SET status = 'pending', attempts = 0, next_attempt_at = NOW(), last_error = NULL,
            details = (details - 'rendered' - 'refundState')
                      || jsonb_build_object('hostRetries', COALESCE((details->>'hostRetries')::int, 0) + 1)
      WHERE id = $1 AND status = 'failed'
      RETURNING *`,
    [id],
  );
  return result.rows[0] || null;
};

// The host's opening paragraphs of guest emails, by kind (no row: default).
export const getEmailTexts = async () => {
  const result = await pool.query("SELECT kind, intro FROM email_texts");
  return Object.fromEntries(result.rows.map((row) => [row.kind, row.intro]));
};

// Sets the opening paragraph of a guest email; null goes back to the default.
export const setEmailText = async (kind, intro) => {
  if (intro === null) {
    await pool.query("DELETE FROM email_texts WHERE kind = $1", [kind]);
    return;
  }
  await pool.query(
    `INSERT INTO email_texts (kind, intro) VALUES ($1, $2)
     ON CONFLICT (kind) DO UPDATE SET intro = EXCLUDED.intro, updated_at = NOW()`,
    [kind, intro],
  );
};

// ───────────── Site settings (PLAN P6-4) ─────────────

const SITE_SETTINGS_COLUMNS = "contact_email, house_rules, contact_phone, instagram_url, facebook_url";
const siteSettingsOf = (row) => ({
  contactEmail: row.contact_email,
  houseRules: row.house_rules,
  contactPhone: row.contact_phone,
  instagramUrl: row.instagram_url,
  facebookUrl: row.facebook_url,
});

// The contact email, house rules, and the footer's phone number and social
// pages (migrations 031, 032: one row). Should the row be gone, it is put back
// with its defaults rather than failing every page.
export const getSiteSettings = async () => {
  const result = await pool.query(`SELECT ${SITE_SETTINGS_COLUMNS} FROM site_settings`);
  if (result.rows[0]) return siteSettingsOf(result.rows[0]);
  const restored = await pool.query(
    `INSERT INTO site_settings DEFAULT VALUES ON CONFLICT (id) DO UPDATE SET id = site_settings.id
     RETURNING ${SITE_SETTINGS_COLUMNS}`,
  );
  return siteSettingsOf(restored.rows[0]);
};

// Saves the email and rules, and each of the phone number and social pages
// that is given (one left out keeps what is saved); returns them as stored.
export const updateSiteSettings = async ({ contactEmail, houseRules, contactPhone, instagramUrl, facebookUrl }) => {
  const result = await pool.query(
    `INSERT INTO site_settings (contact_email, house_rules, contact_phone, instagram_url, facebook_url)
     VALUES ($1, $2::jsonb, COALESCE($3, ''), COALESCE($4, ''), COALESCE($5, ''))
     ON CONFLICT (id) DO UPDATE SET contact_email = EXCLUDED.contact_email,
       house_rules = EXCLUDED.house_rules,
       contact_phone = COALESCE($3, site_settings.contact_phone),
       instagram_url = COALESCE($4, site_settings.instagram_url),
       facebook_url = COALESCE($5, site_settings.facebook_url),
       updated_at = NOW()
     RETURNING ${SITE_SETTINGS_COLUMNS}`,
    [contactEmail, JSON.stringify(houseRules), contactPhone ?? null, instagramUrl ?? null, facebookUrl ?? null],
  );
  return siteSettingsOf(result.rows[0]);
};

// ───────────── Exchange rates (PLAN P7-3) ─────────────

// Keeps a provider's answer ({ rateDate, rates: { CODE: per dollar } }), one
// row per currency. A rate for an earlier day than the one kept is left out
// (two servers, or a late answer); the same day again counts as a fetch.
// Returns how many rows were written.
export const saveExchangeRates = async ({ rateDate, rates }) => {
  const codes = Object.keys(rates);
  const result = await pool.query(
    `INSERT INTO exchange_rates (currency, per_usd, rate_date)
     SELECT code, rate, $3::date FROM UNNEST($1::text[], $2::numeric[]) AS answer(code, rate)
     ON CONFLICT (currency) DO UPDATE
       SET per_usd = EXCLUDED.per_usd, rate_date = EXCLUDED.rate_date, fetched_at = NOW()
       WHERE exchange_rates.rate_date <= EXCLUDED.rate_date`,
    [codes, codes.map((code) => rates[code]), rateDate],
  );
  return result.rowCount;
};

// When the rates job last kept an answer (a Date), or null before the first.
export const lastExchangeRateFetch = async () => {
  const result = await pool.query("SELECT MAX(fetched_at) AS last FROM exchange_rates");
  return result.rows[0].last;
};

// Every kept rate: [{ currency, perUsd, rateDate }].
export const getExchangeRates = async () => {
  const result = await pool.query("SELECT currency, per_usd, rate_date FROM exchange_rates ORDER BY currency");
  return result.rows.map((row) => ({ currency: row.currency, perUsd: Number(row.per_usd), rateDate: row.rate_date }));
};

// ───────────── Booking messages (PLAN P4-4) ─────────────

// Saves a message in a booking's conversation and, in the same transaction,
// the email that tells the other side (unless email is off): the guest for a
// host's message, each host account for the guest's. First tried
// `emailInMinutes` from now; it is skipped if the message was read by then
// (lib/emailOutbox.js). Returns the message row.
export const addBookingMessage = ({ bookingId, sender, senderId, body, emailInMinutes }) =>
  withTransaction(async (client) => {
    const inserted = await client.query(
      `INSERT INTO booking_messages (booking_id, sender, sender_id, body) VALUES ($1, $2, $3, $4)
       RETURNING id, sender, body, read_at, created_at`,
      [bookingId, sender, senderId, body],
    );
    const message = inserted.rows[0];
    await queueingEmails(client, `message ${message.id}`, async () => {
      const details = { messageId: message.id };
      if (sender === "guest") {
        await queueHostEmails(client, "message_to_host", bookingId, details, { keyPart: message.id, dueInMinutes: emailInMinutes });
        return;
      }
      const guest = await guestEmailOf(client, bookingId);
      if (!guest) return;
      await insertEmail(client, {
        kind: "message_to_guest",
        bookingId,
        recipient: guest,
        dedupeKey: `message_to_guest:${message.id}`,
        details,
        dueInMinutes: emailInMinutes,
      });
    });
    return message;
  });

// A booking's conversation, oldest first (its last MESSAGES_SHOWN messages).
export const getBookingMessages = async (bookingId) => {
  const result = await pool.query(
    `SELECT * FROM (
       SELECT id, sender, body, read_at, created_at FROM booking_messages WHERE booking_id = $1 ORDER BY id DESC LIMIT ${MESSAGES_SHOWN}
     ) latest ORDER BY id`,
    [bookingId],
  );
  return result.rows;
};

// The other side's unread messages older than `oldestShownId`, the first of
// those the conversation showed `reader` ("guest" or "host", getBookingMessages),
// are read (#176): no screen ever puts them in front of anyone, so nothing
// else would read them, and the unread counts (the host's inbox, the guest's
// bookings) would never come down to 0. Returns how many were marked.
export const markUnshownMessagesRead = async (bookingId, reader, oldestShownId) => {
  const result = await pool.query(
    `UPDATE booking_messages SET read_at = NOW()
      WHERE booking_id = $1 AND sender <> $2 AND read_at IS NULL AND id < $3`,
    [bookingId, reader, oldestShownId],
  );
  return result.rowCount;
};

// The `reader` side ("guest" or "host") was shown messages `ids`: those of
// them the other side wrote in this booking's conversation are read. Only the
// ones shown: one written meanwhile stays unread, and its email still goes.
// Returns how many were marked.
export const markBookingMessagesRead = async (bookingId, reader, ids) => {
  const result = await pool.query(
    `UPDATE booking_messages SET read_at = NOW()
      WHERE booking_id = $1 AND sender <> $2 AND read_at IS NULL AND id = ANY($3::bigint[])`,
    [bookingId, reader, ids],
  );
  return result.rowCount;
};

// The host's inbox: each booking with messages, with its last message and how
// many of the guest's are unread. Unread conversations first, then the latest.
export const getMessageInbox = async () => {
  const result = await pool.query(
    `SELECT b.id AS booking_id, b.booking_number, b.villa_id, b.check_in_date, b.check_out_date, b.booking_status,
            u.name AS guest_name, u.email AS guest_email,
            last.sender AS last_sender, last.body AS last_body, last.created_at AS last_at,
            counts.total, counts.unread
       FROM (SELECT booking_id, COUNT(*)::int AS total,
                    COUNT(*) FILTER (WHERE sender = 'guest' AND read_at IS NULL)::int AS unread,
                    MAX(id) AS last_id
               FROM booking_messages
              GROUP BY booking_id) counts
       JOIN booking_messages last ON last.id = counts.last_id
       JOIN bookings b ON b.id = counts.booking_id
       JOIN users u ON u.id = b.guest_id
      ORDER BY (counts.unread > 0) DESC, last.created_at DESC, last.id DESC
      LIMIT 100`,
  );
  return result.rows;
};

// What a message email tells (lib/emailOutbox.js): `sender`'s unread messages
// in the booking's conversation after message `afterId` and up to message
// `upToId`, oldest first.
export const getUnreadMessages = async (bookingId, sender, afterId, upToId) => {
  const result = await pool.query(
    `SELECT id, body, created_at FROM booking_messages
      WHERE booking_id = $1 AND sender = $2 AND read_at IS NULL AND id > $3 AND id <= $4
      ORDER BY id`,
    [bookingId, sender, afterId, upToId],
  );
  return result.rows;
};

// The message the latest email of this kind to this address that went out
// was about (0 if none): it told of the unread messages up to that one.
export const lastMessageEmailSent = async (row) => {
  const result = await pool.query(
    `SELECT COALESCE(MAX((details->>'messageId')::bigint), 0) AS message_id FROM email_outbox
      WHERE booking_id = $1 AND kind = $2 AND lower(recipient) = lower($3) AND status = 'sent'`,
    [row.booking_id, row.kind, row.recipient],
  );
  return result.rows[0].message_id;
};

// Whether an email about a later message, of the same kind to the same
// address, went out or is waiting for its first try (due within the delay, or
// being sent now): it tells of this one's message too. One waiting out a
// failed try, or failed, does not.
export const laterMessageEmailCovers = async (row) => {
  const result = await pool.query(
    `SELECT 1 FROM email_outbox
      WHERE booking_id = $1 AND kind = $2 AND lower(recipient) = lower($3)
        AND (details->>'messageId')::bigint > $4
        AND (status = 'sent' OR (status = 'pending' AND last_error IS NULL))
      LIMIT 1`,
    [row.booking_id, row.kind, row.recipient, row.details.messageId],
  );
  return result.rowCount > 0;
};

// The host's saved replies, oldest first.
export const getMessageTemplates = async () =>
  (await pool.query("SELECT id, title, body, updated_at FROM message_templates ORDER BY id")).rows;

// Adds a saved reply unless there are `max` already (null then).
export const addMessageTemplate = ({ title, body }, max) =>
  withLocks(["message-templates"], async (client) => {
    const { n } = (await client.query("SELECT COUNT(*)::int AS n FROM message_templates")).rows[0];
    if (n >= max) return null;
    const result = await client.query(
      "INSERT INTO message_templates (title, body) VALUES ($1, $2) RETURNING id, title, body, updated_at",
      [title, body],
    );
    return result.rows[0];
  });

export const updateMessageTemplate = async (id, { title, body }) => {
  const result = await pool.query(
    "UPDATE message_templates SET title = $2, body = $3, updated_at = NOW() WHERE id = $1 RETURNING id, title, body, updated_at",
    [id, title, body],
  );
  return result.rows[0] || null;
};

export const deleteMessageTemplate = async (id) => (await pool.query("DELETE FROM message_templates WHERE id = $1", [id])).rowCount > 0;

// ───────────── PayPal checkout (PLAN P3-3) ─────────────

// Runs work(client) in a transaction without locks.
export const withTransaction = (work) => withLocks([], work);

// Runs work(client, booking) in a transaction holding the booking's guest and
// villa locks: the ones booking creation, blocks and the release of a guest's
// other holds take. The booking row is locked too, so the guest's own cancel
// (which takes no advisory lock, #42) waits as well. booking.hold_live: still
// pending and its hold ahead by the clock now, not when the transaction began
// (it may have waited for the locks). booking.nights_blocked: a block covers
// one of its nights, e.g. a booking imported from another channel after the
// hold was made (P1-7). Throws if the booking does not exist.
export const withBookingLocked = async (bookingId, work) => {
  const owner = await pool.query("SELECT guest_id, villa_id FROM bookings WHERE id = $1", [bookingId]);
  if (owner.rowCount === 0) throw new Error(`Booking ${bookingId} not found`);
  const { guest_id: guestId, villa_id: villaId } = owner.rows[0];
  return withLocks([guestLock(guestId), villaLock(villaId)], async (client) => {
    const result = await client.query(
      `SELECT *, (booking_status = 'pending' AND hold_expires_at > clock_timestamp()) AS hold_live,
              EXISTS (SELECT 1 FROM availability_blocks ab
                       WHERE ab.villa_id = bookings.villa_id
                         AND ab.start_date < bookings.check_out_date AND ab.end_date > bookings.check_in_date) AS nights_blocked
         FROM bookings WHERE id = $1 FOR UPDATE`,
      [bookingId],
    );
    return work(client, result.rows[0]);
  });
};

// A booking with how many seconds of its hold are left (null if none), and
// nights_blocked as withBookingLocked has it (read without the locks).
export const getBookingForPayment = async (bookingId) => {
  const result = await pool.query(
    `SELECT *, EXTRACT(EPOCH FROM hold_expires_at - clock_timestamp())::float8 AS hold_seconds_left,
            EXISTS (SELECT 1 FROM availability_blocks ab
                     WHERE ab.villa_id = bookings.villa_id
                       AND ab.start_date < bookings.check_out_date AND ab.end_date > bookings.check_in_date) AS nights_blocked
       FROM bookings WHERE id = $1`,
    [bookingId],
  );
  return result.rows[0] || null;
};

// A payment of the booking (other than `exceptPaymentId`), with no capture
// recorded, whose capture call PayPal did not answer in the last `minutes`
// (#140): PayPal may still be finishing it, so no other payment of the
// booking starts or is captured meanwhile (#162). Its id and PayPal order id,
// or null.
export const unansweredCaptureOf = async (bookingId, minutes, { exceptPaymentId = null, db = pool } = {}) => {
  const result = await db.query(
    `SELECT id, provider_reference AS order_id FROM payments
      WHERE booking_id = $1 AND ($3::bigint IS NULL OR id <> $3::bigint)
        AND provider_capture_id IS NULL AND status = 'pending'
        AND (metadata->>'capture_unanswered_at')::timestamptz > clock_timestamp() - make_interval(mins => $2)
      ORDER BY (metadata->>'capture_unanswered_at')::timestamptz DESC
      LIMIT 1`,
    [bookingId, minutes, exceptPaymentId],
  );
  const row = result.rows[0];
  return row ? { paymentId: row.id, orderId: row.order_id } : null;
};

// Other payments of the booking (than `exceptPaymentId`) that took money
// refunded in full for confirming nothing (an unconfirmed_payment refund,
// #167): { state, payments }, state "refunding" while any is not refunded yet
// (its refund pending, or failed and owed), "refunded" once all are (the
// refund succeeded, or the payment was refunded otherwise, as in PayPal's
// dashboard); or null when there are none.
export const unconfirmedRefundOf = async (bookingId, exceptPaymentId, db = pool) => {
  const result = await db.query(
    `SELECT COUNT(DISTINCT p.id)::int AS payments,
            BOOL_OR(r.status <> 'succeeded' AND p.status <> 'refunded') AS unfinished
       FROM refunds r
       JOIN payments p ON p.id = r.payment_id
      WHERE p.booking_id = $1 AND p.id <> $2 AND r.kind = 'unconfirmed_payment'`,
    [bookingId, exceptPaymentId],
  );
  const { payments, unfinished } = result.rows[0];
  return payments === 0 ? null : { state: unfinished ? "refunding" : "refunded", payments };
};

// Whether a booking was cancelled by a person (cancelBookingForHost: the
// guest or the host cancelled it), not let go as a hold (lapsed, replaced,
// released, another channel's booking): booking_events keeps why (#171).
export const cancelledByPerson = async (bookingId, db = pool) => {
  const result = await db.query("SELECT 1 FROM booking_events WHERE booking_id = $1 AND to_status = 'cancelled' AND reason = $2 LIMIT 1", [
    bookingId,
    STATUS_REASONS.cancelled,
  ]);
  return result.rowCount > 0;
};

// Whether another payment of the booking has a capture PayPal is still processing.
export const hasCaptureInProgress = async (bookingId, exceptPaymentId = null, db = pool) => {
  const result = await db.query(
    `SELECT 1 FROM payments
      WHERE booking_id = $1 AND ($2::bigint IS NULL OR id <> $2::bigint)
        AND provider_capture_id IS NOT NULL AND status = 'pending'
      LIMIT 1`,
    [bookingId, exceptPaymentId],
  );
  return result.rowCount > 0;
};

// The payment that paid the booking (PLAN P3-2): taken through a payment
// provider and not given back in full for confirming nothing (an
// unconfirmed_payment refund). With `refunded_minor`: what its refunds gave
// back (succeeded, of any kind), and `pending_refund_minor`: what refunds
// PayPal has not finished may still give back. Null when the booking was
// marked paid without one (seeded or old rows).
export const getPayingPayment = async (bookingId, db = pool) => {
  const result = await db.query(
    `SELECT p.*,
            (SELECT COALESCE(SUM(r.amount_minor), 0) FROM refunds r
              WHERE r.payment_id = p.id AND r.status = 'succeeded')::bigint AS refunded_minor,
            (SELECT COALESCE(SUM(r.amount_minor), 0) FROM refunds r
              WHERE r.payment_id = p.id AND r.status = 'pending')::bigint AS pending_refund_minor
       FROM payments p
      WHERE p.booking_id = $1 AND p.status IN ('succeeded', 'refunded')
        AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r.payment_id = p.id AND r.kind = 'unconfirmed_payment')
      ORDER BY p.id
      LIMIT 1`,
    [bookingId],
  );
  const payment = result.rows[0];
  return payment
    ? { ...payment, refunded_minor: Number(payment.refunded_minor), pending_refund_minor: Number(payment.pending_refund_minor) }
    : null;
};

// The booking row, locked for the caller's transaction: a cancel decides and
// writes under it, so two cancels of one booking, or a cancel and a capture
// (withBookingLocked locks the row too), take turns.
export const lockBookingRow = async (client, bookingId) => {
  const result = await client.query("SELECT * FROM bookings WHERE id = $1 FOR UPDATE", [bookingId]);
  return result.rows[0] || null;
};

// The next capture of a payment uses a new PayPal-Request-Id after PayPal gave
// a definite no (a declined card), so the buyer's next choice is not answered
// with the stored refusal. A capture that got no answer keeps its id.
export const noteCaptureRefused = async (client, paymentId) => {
  // A definite no also answers an earlier capture call that got none (#140).
  await client.query(
    `UPDATE payments
        SET metadata = (metadata - 'capture_unanswered_at')
                       || jsonb_build_object('capture_attempt', COALESCE((metadata->>'capture_attempt')::int, 0) + 1),
            updated_at = NOW()
      WHERE id = $1`,
    [paymentId],
  );
};

// A declined capture PayPal reported for the payment (#161): a definite no,
// as noteCaptureRefused records one, with the capture kept in
// declined_capture_ids so a later report of it changes nothing.
export const noteCaptureDeclined = async (client, paymentId, captureId) => {
  await client.query(
    `UPDATE payments
        SET metadata = (metadata - 'capture_unanswered_at')
                       || jsonb_build_object(
                            'capture_attempt', COALESCE((metadata->>'capture_attempt')::int, 0) + 1,
                            'declined_capture_ids', COALESCE(metadata->'declined_capture_ids', '[]'::jsonb) || to_jsonb($2::text)),
            updated_at = NOW()
      WHERE id = $1`,
    [paymentId, captureId],
  );
};

// A capture call of the payment that got no answer: PayPal may still finish
// it (PLAN #140). Kept in its metadata, by the database clock.
export const noteCaptureUnanswered = async (client, paymentId) => {
  await client.query(
    `UPDATE payments
        SET metadata = metadata || jsonb_build_object('capture_unanswered_at', clock_timestamp()),
            updated_at = NOW()
      WHERE id = $1`,
    [paymentId],
  );
};

// Whether a capture call of the payment got no answer in the last `minutes`.
export const captureUnansweredWithin = async (client, paymentId, minutes) => {
  const result = await client.query(
    `SELECT (metadata->>'capture_unanswered_at')::timestamptz > clock_timestamp() - make_interval(mins => $2) AS recent
       FROM payments WHERE id = $1`,
    [paymentId, minutes],
  );
  return result.rows[0]?.recent === true;
};

// A payment row for an order about to be created. `amount` (dollars) is kept
// for older readers; amount_minor is the charge.
export const createPaymentAttempt = async ({ bookingId, provider, amountMinor, amountDecimal, currency }) => {
  const result = await pool.query(
    `INSERT INTO payments (booking_id, provider, amount, amount_minor, currency, status, metadata)
     VALUES ($1, $2, $3, $4, $5, 'pending', '{}'::jsonb)
     RETURNING *`,
    [bookingId, provider, amountDecimal, amountMinor, currency],
  );
  return result.rows[0];
};

export const setPaymentOrder = async (paymentId, orderId, invoiceId) => {
  const result = await pool.query(
    `UPDATE payments SET provider_reference = $2, metadata = metadata || jsonb_build_object('invoice_id', $3::text), updated_at = NOW()
      WHERE id = $1 RETURNING *`,
    [paymentId, orderId, invoiceId],
  );
  return result.rows[0] || null;
};

// A payment PayPal refused (failed) whose order is captured again: pending
// again while the call is made, as a new payment is (#159). A call that gets
// no answer then leaves it as every other unanswered one: asked about again by
// the recheck job, shown being checked, counted as in progress. A definite no
// makes it failed again (markPaymentFailed), with that answer's reason.
export const reopenFailedPayment = async (client, paymentId) => {
  await client.query(
    `UPDATE payments SET status = 'pending', updated_at = NOW()
      WHERE id = $1 AND status = 'failed' AND provider_capture_id IS NULL`,
    [paymentId],
  );
};

// No money moved: the order was not created, or PayPal declined the capture.
export const markPaymentFailed = async (paymentId, reason, db = pool) => {
  await db.query(
    `UPDATE payments SET status = 'failed', metadata = metadata || jsonb_build_object('failure', $2::text), updated_at = NOW()
      WHERE id = $1 AND status = 'pending'`,
    [paymentId, reason],
  );
};

// The payment row of one PayPal order of one booking, locked for the caller's
// transaction.
export const lockPaymentForOrder = async (client, bookingId, orderId) => {
  const result = await client.query(
    `SELECT * FROM payments WHERE provider = 'paypal' AND provider_reference = $1 AND booking_id = $2 FOR UPDATE`,
    [orderId, bookingId],
  );
  return result.rows[0] || null;
};

// The same row, not locked: what a caller reads before taking the locks.
export const findPaymentForOrder = async (bookingId, orderId) => {
  const result = await pool.query(
    "SELECT * FROM payments WHERE provider = 'paypal' AND provider_reference = $1 AND booking_id = $2",
    [orderId, bookingId],
  );
  return result.rows[0] || null;
};

export const lockPaymentById = async (client, paymentId) => {
  const result = await client.query("SELECT * FROM payments WHERE id = $1 FOR UPDATE", [paymentId]);
  return result.rows[0] || null;
};

// The PayPal payment a webhook is about: by order id, else by capture id,
// else by the invoice id the order was created with.
export const findPayPalPayment = async ({ orderId = null, captureId = null, invoiceId = null }) => {
  const result = await pool.query(
    `SELECT * FROM payments
      WHERE provider = 'paypal'
        AND ((provider_reference = $1) OR (provider_capture_id = $2) OR (metadata->>'invoice_id' = $3))
      ORDER BY (provider_reference = $1) DESC NULLS LAST, (provider_capture_id = $2) DESC NULLS LAST
      LIMIT 1`,
    [orderId, captureId, invoiceId],
  );
  return result.rows[0] || null;
};

// Writes what PayPal said about the capture onto the payment row. `status` is
// the payment's new status, or null to leave it (a capture still pending). A
// payment PayPal refused before (failed) is pending again once it has a
// capture: PayPal is taking its money after all (a webhook, or an answer about
// an earlier call), and it is followed up as any capture in progress (#159).
// PayPal's fee (P3-7) is kept from a COMPLETED capture in the payment's
// currency (a PENDING one's breakdown may not be final); a later answer
// without it leaves the one known.
export const recordCapture = async (client, paymentId, capture, status) => {
  await client.query(
    `UPDATE payments
        SET provider_capture_id = $2,
            status = COALESCE($3, CASE WHEN status = 'failed' THEN 'pending' ELSE status END),
            metadata = metadata || jsonb_build_object('capture_status', $4::text),
            provider_fee_minor = CASE WHEN $4::text = 'COMPLETED' AND $6::text = currency
                                      THEN COALESCE($5::bigint, provider_fee_minor) ELSE provider_fee_minor END,
            updated_at = NOW()
      WHERE id = $1`,
    [paymentId, capture.id, status, capture.status, capture.feeMinor ?? null, capture.currency ?? null],
  );
};

// PayPal's fee on a capture already recorded, from a later answer (a webhook)
// when the first did not say (P3-7). A known value is never changed. The
// caller holds the booking's locks.
export const noteCaptureFee = async (client, paymentId, capture) => {
  if (capture.status !== "COMPLETED" || !Number.isSafeInteger(capture.feeMinor)) return;
  await client.query(
    `UPDATE payments SET provider_fee_minor = $2
      WHERE id = $1 AND provider_capture_id = $3 AND currency = $4 AND provider_fee_minor IS NULL`,
    [paymentId, capture.feeMinor, capture.id, capture.currency ?? null],
  );
};

// Confirms a pending booking; the caller holds withBookingLocked and decided
// with lib/payments/settle.js that this payment confirms it.
export const confirmBookingPaid = async (client, bookingId) => {
  await actAs(client, PAYPAL_ACTOR, STATUS_REASONS.paid);
  const result = await client.query(
    `UPDATE bookings SET payment_status = 'paid', booking_status = 'confirmed', updated_at = NOW()
      WHERE id = $1 AND booking_status = 'pending'
      RETURNING *`,
    [bookingId],
  );
  if (result.rowCount === 0) throw new Error(`Booking ${bookingId} is no longer pending`);
  return result.rows[0];
};

// The full refund of a capture that confirmed nothing. One per payment: asking
// again returns the existing row's id.
export const queueUnconfirmedPaymentRefund = async (client, { bookingId, paymentId, provider, amountMinor, currency }) => {
  const inserted = await client.query(
    `INSERT INTO refunds (booking_id, payment_id, provider, kind, amount_minor, currency)
     VALUES ($1, $2, $3, 'unconfirmed_payment', $4, $5)
     ON CONFLICT (payment_id) WHERE kind = 'unconfirmed_payment' DO NOTHING
     RETURNING id`,
    [bookingId, paymentId, provider, amountMinor, currency],
  );
  if (inserted.rowCount > 0) return inserted.rows[0].id;
  const existing = await client.query(
    "SELECT id FROM refunds WHERE payment_id = $1 AND kind = 'unconfirmed_payment'",
    [paymentId],
  );
  return existing.rows[0].id;
};

export const getRefundsForPayment = async (paymentId, db = pool) => {
  const result = await db.query("SELECT * FROM refunds WHERE payment_id = $1 ORDER BY id", [paymentId]);
  return result.rows;
};

// Refunds that were queued but never reached PayPal (no answer, or a restart
// in between): issueRefund sends them again with the same request id.
export const unsentRefundIds = async (paymentId = null, db = pool) => {
  const result = await db.query(
    `SELECT id FROM refunds
      WHERE status = 'pending' AND provider_refund_id IS NULL AND ($1::bigint IS NULL OR payment_id = $1::bigint)
      ORDER BY id`,
    [paymentId],
  );
  return result.rows.map((row) => row.id);
};

// Whether a refund of this capture is queued but its PayPal id is not recorded
// yet (its refund call may still be running).
export const hasUnrecordedRefundForCapture = async (client, provider, captureId) => {
  const result = await client.query(
    `SELECT 1 FROM refunds r JOIN payments p ON p.id = r.payment_id
      WHERE r.provider = $1 AND p.provider_capture_id = $2 AND r.status = 'pending' AND r.provider_refund_id IS NULL
      LIMIT 1`,
    [provider, captureId],
  );
  return result.rowCount > 0;
};

// A refund with the capture it gives back, locked for the caller's transaction.
export const lockRefundForIssue = async (client, refundId) => {
  const result = await client.query(
    `SELECT r.*, p.provider_capture_id
       FROM refunds r JOIN payments p ON p.id = r.payment_id
      WHERE r.id = $1
      FOR UPDATE OF r`,
    [refundId],
  );
  return result.rows[0] || null;
};

export const findRefundByProviderId = async (client, provider, providerRefundId) => {
  const result = await client.query(
    "SELECT * FROM refunds WHERE provider = $1 AND provider_refund_id = $2 FOR UPDATE",
    [provider, providerRefundId],
  );
  return result.rows[0] || null;
};

// The refund a cancellation gives back (PLAN P3-2), queued in the cancel's
// transaction. One per booking (unique index, 017). `status` is "failed" when
// no adapter can send it (a provider the server does not refund through), with
// the reason in `error`.
export const queueCancellationRefund = async (client, { bookingId, paymentId, provider, amountMinor, currency, status = "pending", error = null }) => {
  const result = await client.query(
    `INSERT INTO refunds (booking_id, payment_id, provider, kind, amount_minor, currency, status, last_error)
     VALUES ($1, $2, $3, 'cancellation', $4, $5, $6, $7)
     RETURNING id`,
    [bookingId, paymentId, provider, amountMinor, currency, status, error],
  );
  return result.rows[0].id;
};

// A refund someone made at the provider (PayPal's dashboard), told by its
// webhook: recorded against the payment it gave back, so a later cancel does
// not give it again. The caller locked the booking row. PayPal's fee given
// back is kept only for a finished one (recordRefundResult).
export const insertExternalRefund = async (
  client,
  { bookingId, paymentId, provider, providerRefundId, amountMinor, currency, status, feeReturnedMinor = null },
) => {
  const result = await client.query(
    `INSERT INTO refunds (booking_id, payment_id, provider, kind, amount_minor, currency, status, provider_refund_id,
       provider_fee_returned_minor)
     VALUES ($1, $2, $3, 'external', $4, $5, $6, $7, $8)
     RETURNING *`,
    [bookingId, paymentId, provider, amountMinor, currency, status, providerRefundId, status === "succeeded" ? feeReturnedMinor : null],
  );
  const refund = result.rows[0];
  if (status === "succeeded") await applySucceededRefund(client, refund);
  return refund;
};

// A failed refund sent again (the host's retry): pending, for `amountMinor`
// (what is still owed: less what was refunded at the provider since it was
// queued), with `deductedExternalMinor` the refunds made at the provider
// taken off so far (018), and a new attempt number so the provider gets a new
// request id instead of its stored refusal. What the provider called the
// failed one stays in last_error; no fee from it is kept (P3-7).
export const reopenFailedRefund = async (client, refundId, amountMinor, deductedExternalMinor) => {
  await client.query(
    `UPDATE refunds
        SET status = 'pending',
            amount_minor = $2,
            deducted_external_minor = $3,
            attempt = attempt + 1,
            last_error = CASE WHEN provider_refund_id IS NULL THEN last_error
                              ELSE CONCAT_WS(' ', last_error, '(earlier refund ' || provider_refund_id || ')') END,
            provider_refund_id = NULL,
            provider_fee_returned_minor = NULL,
            updated_at = NOW()
      WHERE id = $1 AND status = 'failed'`,
    [refundId, amountMinor, deductedExternalMinor],
  );
};

// Refunds made at the provider (PayPal's dashboard, 'external' rows) of the
// refund `r`'s payment after `r` was queued, in `status`: a failed refund the
// host then made by hand is not sent again (P3-2 review). While `r` waits for
// PayPal's answer none is recorded (the webhook waits, hasUnrecordedRefundForCapture),
// so all of them came after a failure.
const EXTERNAL_SINCE = (status) =>
  `(SELECT COALESCE(SUM(e.amount_minor), 0) FROM refunds e
     WHERE e.payment_id = r.payment_id AND e.kind = 'external' AND e.id > r.id
       AND e.status = '${status}')::bigint`;
// For a retry of a failed refund: what came back at the provider since it was
// queued (`succeededMinor`, of which `r.deducted_external_minor` an earlier
// retry already took off) and what PayPal is still processing (`pendingMinor`).
export const externalRefundsSince = async (client, refundId) => {
  const result = await client.query(
    `SELECT ${EXTERNAL_SINCE("succeeded")} AS succeeded, ${EXTERNAL_SINCE("pending")} AS pending FROM refunds r WHERE r.id = $1`,
    [refundId],
  );
  const row = result.rows[0];
  return { succeededMinor: Number(row?.succeeded ?? 0), pendingMinor: Number(row?.pending ?? 0) };
};

export const getRefundById = async (refundId, db = pool) => {
  const result = await db.query("SELECT * FROM refunds WHERE id = $1", [refundId]);
  return result.rows[0] || null;
};

// Money came back (invariant 7: only after the provider said so). A payment
// that confirmed nothing was given back whole. Otherwise the payment is
// refunded once its refunds that succeeded cover it, and the booking it paid
// says refunded or partially_refunded. The booking row is locked first, as a
// capture and a cancel lock it before the payment.
const applySucceededRefund = async (client, refund) => {
  await client.query("SELECT 1 FROM bookings WHERE id = $1 FOR UPDATE", [refund.booking_id]);
  if (refund.kind === "unconfirmed_payment") {
    await client.query("UPDATE payments SET status = 'refunded', updated_at = NOW() WHERE id = $1", [refund.payment_id]);
    await client.query(
      `UPDATE bookings SET payment_status = 'refunded', updated_at = NOW()
        WHERE id = $1 AND payment_status NOT IN ('paid', 'partially_refunded')`,
      [refund.booking_id],
    );
    return;
  }
  const totals = await client.query(
    `SELECT p.amount_minor,
            (SELECT COALESCE(SUM(r.amount_minor), 0) FROM refunds r WHERE r.payment_id = p.id AND r.status = 'succeeded') AS refunded,
            EXISTS (SELECT 1 FROM refunds r WHERE r.payment_id = p.id AND r.kind = 'unconfirmed_payment') AS unconfirmed
       FROM payments p WHERE p.id = $1`,
    [refund.payment_id],
  );
  const { amount_minor: amount, refunded, unconfirmed } = totals.rows[0];
  const whole = amount !== null && Number(refunded) >= Number(amount);
  if (whole) await client.query("UPDATE payments SET status = 'refunded', updated_at = NOW() WHERE id = $1", [refund.payment_id]);
  if (unconfirmed) return;
  await client.query(
    `UPDATE bookings SET payment_status = $2, updated_at = NOW()
      WHERE id = $1 AND payment_status IN ('paid', 'partially_refunded')`,
    [refund.booking_id, whole ? "refunded" : "partially_refunded"],
  );
};

// Records PayPal's answer to a refund. `succeeded` only after PayPal reports
// it done (invariant 7); then the payment and booking say what came back
// (applySucceededRefund). `feeReturnedMinor`: the part of PayPal's fee it gave
// back (P3-7), when it said. Kept only for a finished refund: what a failed or
// unfinished answer says is not what a retry or a later answer gives back.
export const recordRefundResult = async (client, refundId, { status, providerRefundId = null, error = null, feeReturnedMinor = null }) => {
  const result = await client.query(
    `UPDATE refunds
        SET status = $2,
            provider_refund_id = COALESCE($3, provider_refund_id),
            last_error = $4,
            provider_fee_returned_minor = CASE WHEN $6::boolean THEN COALESCE($5::bigint, provider_fee_returned_minor) END,
            updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [refundId, status, providerRefundId, error, feeReturnedMinor, status === "succeeded"],
  );
  const refund = result.rows[0];
  if (refund && status === "succeeded") {
    await applySucceededRefund(client, refund);
    await queueRefundSentEmail(client, refund);
  }
  return refund;
};

// The part of PayPal's fee a refund gave back, from a later answer (a webhook)
// when the first did not say (P3-7). A known value is never changed.
export const noteRefundFeeReturned = async (client, refundId, feeReturnedMinor) => {
  if (feeReturnedMinor === null || feeReturnedMinor === undefined) return;
  await client.query(
    "UPDATE refunds SET provider_fee_returned_minor = $2 WHERE id = $1 AND provider_fee_returned_minor IS NULL",
    [refundId, feeReturnedMinor],
  );
};

// The host's refund history (PLAN P3-7): payments with a refund that finished
// in the last `days` days, newest first, at most `limit`, with all their
// finished refunds and PayPal's fees. A refund in another currency than its
// payment (a capture PayPal took in another currency, refunded as taken) is
// left out: its amounts cannot be added to the payment's. Booking numbers
// only, no guest details.
export const getRefundHistory = async (days, limit) => {
  const result = await pool.query(
    `SELECT p.id AS payment_id, p.booking_id, b.booking_number, p.amount_minor, p.currency, p.provider_fee_minor,
            json_agg(json_build_object(
              'id', r.id, 'kind', r.kind, 'amount_minor', r.amount_minor,
              'fee_returned_minor', r.provider_fee_returned_minor, 'refunded_at', r.updated_at
            ) ORDER BY r.updated_at, r.id) AS refunds,
            MAX(r.updated_at) AS last_refunded_at
       FROM refunds r
       JOIN payments p ON p.id = r.payment_id
       JOIN bookings b ON b.id = p.booking_id
      WHERE r.status = 'succeeded' AND r.currency = p.currency
      GROUP BY p.id, b.booking_number
     HAVING MAX(r.updated_at) >= NOW() - make_interval(days => $1)
      ORDER BY MAX(r.updated_at) DESC, p.id DESC
      LIMIT $2`,
    [days, limit],
  );
  return result.rows;
};

// The rows of the revenue report (PLAN P7-2, lib/revenueReport.js) for the
// nights [from, to): every villa, the confirmed, completed and cancelled
// bookings with a night in it, the blocks on it, and the other channels'
// nights in it that syncs recorded (channel_nights, PLAN #138). For each
// villa, whether it has (or had: channel_recordings, #142) a calendar from
// another channel and the night from which all its calendars' nights are
// recorded (the latest of their recorded starts, removed calendars' too;
// null while a calendar it has has none), the nights of the year a sync
// may have missed (channel_night_gaps, #142), and the day each recording
// calendar last synced (a gap still open while its feed fails, #142). For
// each booking, what PayPal
// finished refunding of the payment that paid for it, what of it is still
// being refunded or failed, and whether such a payment exists: one that took
// money and was not refunded for not confirming the booking (kind
// 'unconfirmed_payment', as getPayingPayment picks it). USD only (invariant 8;
// IDR comes with Xendit, P3-5). Payments from before PayPal (amount_minor
// NULL) do not count.
export const getRevenueReportRows = async (from, to) => {
  const [villas, bookings, blocks, channelNights, [channelSyncs, channelGaps]] = await Promise.all([
    pool.query(
      `SELECT v.villa_id, v.name,
              (EXISTS (SELECT 1 FROM external_calendars e WHERE e.villa_id = v.villa_id)
                OR EXISTS (SELECT 1 FROM channel_recordings r WHERE r.villa_id = v.villa_id)) AS has_channel_calendar,
              CASE WHEN EXISTS (SELECT 1 FROM external_calendars e WHERE e.villa_id = v.villa_id AND e.nights_recorded_from IS NULL)
                   THEN NULL
                   ELSE GREATEST((SELECT MAX(e.nights_recorded_from) FROM external_calendars e WHERE e.villa_id = v.villa_id),
                                 (SELECT MAX(r.recorded_from) FROM channel_recordings r WHERE r.villa_id = v.villa_id))
              END AS channel_recorded_from
         FROM (SELECT COALESCE(p.villa_id, c.villa_id) AS villa_id,
                      COALESCE(NULLIF(c.config->>'name', ''), p.title, p.villa_id, c.villa_id) AS name
                 FROM properties p
                 FULL JOIN villa_configs c ON c.villa_id = p.villa_id) v
        ORDER BY v.villa_id`,
    ),
    pool.query(
      `WITH paying AS (
         SELECT p.id, p.booking_id
           FROM payments p
          WHERE p.status IN ('succeeded', 'refunded') AND p.amount_minor IS NOT NULL AND p.currency = 'USD'
            AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r.payment_id = p.id AND r.kind = 'unconfirmed_payment')
       )
       SELECT b.villa_id, b.check_in_date, b.check_out_date, b.booking_status, b.payment_status,
              b.total_amount::text AS total_amount, b.price_per_night::text AS price_per_night, b.price_breakdown,
              (SELECT COALESCE(SUM(r.amount_minor), 0)
                 FROM refunds r
                 JOIN paying ON paying.id = r.payment_id
                WHERE paying.booking_id = b.id AND r.status = 'succeeded' AND r.currency = 'USD')::bigint AS refunded_minor,
              (SELECT COALESCE(SUM(r.amount_minor), 0)
                 FROM refunds r
                 JOIN paying ON paying.id = r.payment_id
                WHERE paying.booking_id = b.id AND r.status IN ('pending', 'failed') AND r.currency = 'USD')::bigint
                AS unfinished_refund_minor,
              EXISTS (SELECT 1 FROM paying WHERE paying.booking_id = b.id) AS has_payment
         FROM bookings b
        WHERE b.booking_status IN ('confirmed', 'completed', 'cancelled')
          AND b.check_in_date < $2::date AND b.check_out_date > $1::date
        ORDER BY b.id`,
      [from, to],
    ),
    pool.query(
      `SELECT villa_id, start_date, end_date, source
         FROM availability_blocks
        WHERE start_date < $2::date AND end_date > $1::date
        ORDER BY id`,
      [from, to],
    ),
    pool.query(
      `SELECT DISTINCT villa_id, night
         FROM channel_nights
        WHERE night >= $1::date AND night < $2::date
        ORDER BY villa_id, night`,
      [from, to],
    ),
    // The last syncs before the gaps: a sync that ends an outage between the
    // two reads shows its nights twice (open and kept), never not at all.
    pool
      .query(
        `SELECT villa_id, last_synced_at FROM external_calendars
          WHERE nights_recorded_from IS NOT NULL AND last_synced_at IS NOT NULL
          ORDER BY villa_id, id`,
      )
      .then(async (syncs) => [
        syncs,
        await pool.query(
          `SELECT villa_id, from_night, to_night
             FROM channel_night_gaps
            WHERE from_night < $2::date AND to_night > $1::date
            ORDER BY villa_id, from_night, to_night`,
          [from, to],
        ),
      ]),
  ]);
  return {
    villas: villas.rows.map((row) => ({
      villaId: row.villa_id,
      name: row.name,
      hasChannelCalendar: row.has_channel_calendar,
      channelRecordedFrom: row.channel_recorded_from,
    })),
    bookings: bookings.rows.map((row) => ({
      villaId: row.villa_id,
      checkIn: row.check_in_date,
      checkOut: row.check_out_date,
      status: row.booking_status,
      paymentStatus: row.payment_status,
      totalAmount: row.total_amount,
      pricePerNight: row.price_per_night,
      priceBreakdown: row.price_breakdown,
      refundedMinor: Number(row.refunded_minor),
      unfinishedRefundMinor: Number(row.unfinished_refund_minor),
      hasPayment: row.has_payment,
    })),
    blocks: blocks.rows.map((row) => ({ villaId: row.villa_id, startDate: row.start_date, endDate: row.end_date, source: row.source })),
    channelNights: channelNights.rows.map((row) => ({ villaId: row.villa_id, night: row.night })),
    channelGaps: channelGaps.rows.map((row) => ({ villaId: row.villa_id, from: row.from_night, to: row.to_night })),
    channelSyncedOn: channelSyncs.rows.map((row) => ({ villaId: row.villa_id, day: todayInVillaTz(row.last_synced_at) })),
  };
};

// The payment of a capture.
export const findPaymentByCapture = async (client, provider, captureId) => {
  const result = await client.query("SELECT * FROM payments WHERE provider = $1 AND provider_capture_id = $2", [provider, captureId]);
  return result.rows[0] || null;
};

// What the host must look at (PLAN P3-2, #46): refunds the server could not
// finish, and webhook events it filed for a person, from the last 90 days. No
// guest details: booking numbers only.
export const ATTENTION_EVENT_OUTCOMES = [
  "refund_not_ours",
  "refund_failed",
  "needs_host_attention",
  "booking_mismatch",
  "payment_not_found",
  "capture_status_unexpected",
  "capture_amount_unreadable",
];
// The most events and captures the host's list shows (#153): the newest.
// capturesTruncated says there were more captures.
export const PAYMENT_ATTENTION_LIMIT = 100;
export const getPaymentAttention = async ({ unansweredCaptureHours = UNANSWERED_CAPTURE_RECHECK_HOURS, limit = PAYMENT_ATTENTION_LIMIT } = {}) => {
  const refunds = await pool.query(
    `SELECT * FROM (
       SELECT r.id, r.booking_id, b.booking_number, b.villa_id, r.kind, r.provider, r.amount_minor, r.currency,
              r.status, r.attempt, r.last_error, r.provider_refund_id, r.created_at, r.updated_at,
              -- What a retry of a failed one sends (retryRefund).
              CASE WHEN r.status = 'failed'
                   THEN r.amount_minor - (${EXTERNAL_SINCE("succeeded")} - r.deducted_external_minor)
                   ELSE r.amount_minor END AS still_owed_minor,
              ${EXTERNAL_SINCE("pending")} AS external_pending_minor
         FROM refunds r JOIN bookings b ON b.id = r.booking_id
        WHERE r.status IN ('pending', 'failed') AND r.kind <> 'external'
     ) open
      -- A failed refund made at the provider since is done.
      WHERE still_owed_minor > 0
      ORDER BY created_at DESC, id DESC`,
  );
  const events = await pool.query(
    `SELECT w.id, w.event_type, w.outcome, w.booking_id, b.booking_number, w.received_at
       FROM webhook_events w LEFT JOIN bookings b ON b.id = w.booking_id
      WHERE w.outcome = ANY($1::text[]) AND w.received_at > NOW() - INTERVAL '90 days'
      ORDER BY w.received_at DESC, w.id DESC
      LIMIT $2`,
    [ATTENTION_EVENT_OUTCOMES, limit],
  );
  // Capture calls PayPal never answered about (#148), in the last 90 days,
  // but those the host has checked in PayPal (noteUnansweredCaptureDismissed).
  // unanswered_at is the call as stored, which the host's check names.
  const captures = await pool.query(
    `SELECT p.id, p.booking_id, b.booking_number, b.villa_id, p.provider_reference AS order_id, p.amount_minor, p.currency,
            p.metadata->>'capture_unanswered_at' AS unanswered_at
       FROM payments p JOIN bookings b ON b.id = p.booking_id
      WHERE ${NEVER_ANSWERED_CAPTURE}
        AND (p.metadata->>'capture_unanswered_at')::timestamptz > NOW() - INTERVAL '90 days'
        AND p.metadata->>'capture_unanswered_dismissed_for' IS DISTINCT FROM p.metadata->>'capture_unanswered_at'
      ORDER BY (p.metadata->>'capture_unanswered_at')::timestamptz DESC, p.id DESC
      LIMIT $2`,
    [unansweredCaptureHours, limit + 1],
  );
  return {
    refunds: refunds.rows,
    events: events.rows,
    captures: captures.rows.slice(0, limit),
    capturesTruncated: captures.rows.length > limit,
  };
};

// What the host accounts are emailed about (PLAN #91): what getPaymentAttention
// lists, each told once to each host account (not an admin), by key:
//   - a refund PayPal refused, once per attempt (a retry that fails again is
//     told again), while some of it is still owed: not one the host has since
//     made in PayPal (as the dashboard and retryRefund count it), nor one
//     still pending (PayPal is working on it), nor while a refund made in
//     PayPal since is still pending there (the dashboard says to wait for it).
//     PayPal's only: the email tells the host to look in PayPal;
//   - a PayPal event the site could not settle, but a refund of ours PayPal
//     refused (`refund_failed`): its refund tells it. A dispute names no
//     booking, so its email has none;
//   - a capture call PayPal never answered in `unansweredCaptureHours` that
//     the host has not checked, once per call.
// Only those of the last `days` days: older ones are on the dashboard, and
// email turned on later does not tell of last month. Returns how many were
// queued (none while email is off). Each is asked again when its email is
// sent (paymentAttentionNow).
export const PAYMENT_ATTENTION_EMAIL_OUTCOMES = ATTENTION_EVENT_OUTCOMES.filter((outcome) => outcome !== "refund_failed");
export const queuePaymentAttentionEmails = async (days, { unansweredCaptureHours = UNANSWERED_CAPTURE_RECHECK_HOURS } = {}) => {
  if (!emailQueueOn) return 0;
  const result = await pool.query(
    `WITH items (item, booking_id, details, at) AS (
       SELECT 'refund:' || r.id || ':' || r.attempt, r.booking_id,
              jsonb_build_object('item', 'refund_failed', 'refundId', r.id, 'attempt', r.attempt, 'bookingNumber', b.booking_number,
                                 'amountMinor', r.amount_minor - (${EXTERNAL_SINCE("succeeded")} - r.deducted_external_minor),
                                 'currency', r.currency, 'refundKind', r.kind),
              r.updated_at
         FROM refunds r JOIN bookings b ON b.id = r.booking_id
        WHERE r.status = 'failed' AND r.kind <> 'external' AND r.provider = 'paypal'
          AND r.amount_minor - (${EXTERNAL_SINCE("succeeded")} - r.deducted_external_minor) > 0
          AND ${EXTERNAL_SINCE("pending")} = 0
          AND r.updated_at > NOW() - make_interval(days => $2)
       UNION ALL
       SELECT 'event:' || w.id, w.booking_id,
              jsonb_build_object('item', 'event', 'eventId', w.id, 'eventType', w.event_type, 'outcome', w.outcome,
                                 'bookingNumber', b.booking_number),
              w.received_at
         FROM webhook_events w LEFT JOIN bookings b ON b.id = w.booking_id
        WHERE w.outcome = ANY($3::text[]) AND w.received_at > NOW() - make_interval(days => $2)
       UNION ALL
       SELECT 'capture:' || p.id || ':' || (p.metadata->>'capture_unanswered_at'), p.booking_id,
              jsonb_build_object('item', 'unanswered_capture', 'paymentId', p.id, 'unansweredAt', p.metadata->>'capture_unanswered_at',
                                 'bookingNumber', b.booking_number, 'orderId', p.provider_reference,
                                 'amountMinor', p.amount_minor, 'currency', p.currency),
              (p.metadata->>'capture_unanswered_at')::timestamptz
         FROM payments p JOIN bookings b ON b.id = p.booking_id
        WHERE ${NEVER_ANSWERED_CAPTURE}
          AND (p.metadata->>'capture_unanswered_at')::timestamptz > NOW() - make_interval(days => $2)
          AND p.metadata->>'capture_unanswered_dismissed_for' IS DISTINCT FROM p.metadata->>'capture_unanswered_at'
     )
     INSERT INTO email_outbox (kind, booking_id, recipient, dedupe_key, details)
     SELECT 'host_payment_attention', i.booking_id, u.email, 'host_payment_attention:' || i.item || ':' || lower(u.email), i.details
       FROM items i CROSS JOIN users u
      WHERE u.role = 'host' AND position('@' IN u.email) > 1
      ORDER BY i.at, i.item, u.id
     ON CONFLICT (dedupe_key) DO NOTHING`,
    [unansweredCaptureHours, days, PAYMENT_ATTENTION_EMAIL_OUTCOMES],
  );
  return result.rowCount;
};

// What a payment email to the host (queuePaymentAttentionEmails) tells, as it
// stands when the email is sent, or null when it no longer needs the host:
// the queue job and the sending run 15 minutes apart, a failed send is tried
// again for hours, and the host may send it again days later (#91 review).
//   - a refund: still refused at the same attempt, some of it still owed and
//     no refund made in PayPal since still pending there. Gives
//     { amountMinor }, what is owed now: a host may have refunded part of it
//     in PayPal since;
//   - a capture call: the same call, still unanswered and not checked;
//   - an event: nothing on the site settles it. Always told.
export const paymentAttentionNow = async (details, { unansweredCaptureHours = UNANSWERED_CAPTURE_RECHECK_HOURS } = {}) => {
  if (details.item === "refund_failed") {
    const result = await pool.query(
      `SELECT r.amount_minor - (${EXTERNAL_SINCE("succeeded")} - r.deducted_external_minor) AS still_owed_minor
         FROM refunds r
        WHERE r.id = $1 AND r.status = 'failed' AND r.attempt = $2 AND ${EXTERNAL_SINCE("pending")} = 0`,
      [details.refundId, details.attempt],
    );
    const owed = Number(result.rows[0]?.still_owed_minor ?? 0);
    return owed > 0 ? { amountMinor: owed } : null;
  }
  if (details.item === "unanswered_capture") {
    const result = await pool.query(
      `SELECT 1 FROM payments p
        WHERE p.id = $2 AND ${NEVER_ANSWERED_CAPTURE}
          AND p.metadata->>'capture_unanswered_at' = $3
          AND p.metadata->>'capture_unanswered_dismissed_for' IS DISTINCT FROM p.metadata->>'capture_unanswered_at'`,
      [unansweredCaptureHours, details.paymentId, details.unansweredAt],
    );
    return result.rowCount > 0 ? {} : null;
  }
  return {};
};

// Stores a webhook event once. Returns the new row's id, or null when this
// event was stored before (a redelivery). In the caller's transaction, so a
// failed attempt leaves nothing and the redelivery is handled.
export const insertWebhookEvent = async (client, { provider, eventId, eventType, outcome, bookingId = null, paymentId = null, payload }) => {
  const result = await client.query(
    `INSERT INTO webhook_events (provider, event_id, event_type, outcome, booking_id, payment_id, payload)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (provider, event_id) DO NOTHING
     RETURNING id`,
    [provider, eventId, eventType, outcome, bookingId, paymentId, payload],
  );
  return result.rows[0]?.id ?? null;
};

export const setWebhookEventOutcome = async (client, id, outcome) => {
  await client.query("UPDATE webhook_events SET outcome = $2 WHERE id = $1", [id, outcome]);
};

// A confirmed or pending booking cancelled by `actor` (a guest or the host:
// lib/bookingStatus.js actorOf), in the caller's transaction. Null when it was
// neither.
export const cancelBookingForHost = async (bookingId, client, actor) => {
  await actAs(client, actor, STATUS_REASONS.cancelled);
  const result = await client.query(
    `UPDATE bookings
     SET booking_status = 'cancelled',
         updated_at = NOW()
     WHERE id = $1 AND booking_status IN ('confirmed', 'pending')
     RETURNING id, booking_number, villa_id, guest_id, check_in_date, check_out_date, guests, nights, price_per_night, total_amount, payment_status, booking_status, created_at`,
    [bookingId],
  );
  return result.rows[0] || null;
};

// A payment hold released by `actor`, in the caller's transaction. Null when
// the booking was no longer pending.
export const cancelPendingBooking = async (bookingId, client, actor) => {
  await actAs(client, actor, STATUS_REASONS.released);
  const result = await client.query(
    `UPDATE bookings
     SET booking_status = 'cancelled',
         updated_at = NOW()
     WHERE id = $1 AND booking_status = 'pending'
     RETURNING id, booking_number, villa_id, guest_id, check_in_date, check_out_date, guests, nights, price_per_night, total_amount, payment_status, booking_status, created_at`,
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

// ───────────── The booking page (PLAN P4-2) ─────────────

// The booking row with its hold's seconds left, as the booking page reads it.
const BOOKING_PAGE_SELECT = `SELECT b.*, EXTRACT(EPOCH FROM b.hold_expires_at - clock_timestamp())::float8 AS hold_seconds_left
   FROM bookings b`;

// The booking with this number, in any letter case (guests type it), or null.
// An exact match comes first.
export const getBookingByNumber = async (bookingNumber) => {
  const result = await pool.query(
    `${BOOKING_PAGE_SELECT}
      WHERE lower(b.booking_number) = lower($1)
      ORDER BY (b.booking_number = $1) DESC, b.id
      LIMIT 1`,
    [bookingNumber],
  );
  return result.rows[0] || null;
};

export const getBookingForPage = async (bookingId) => {
  const result = await pool.query(`${BOOKING_PAGE_SELECT} WHERE b.id = $1`, [bookingId]);
  return result.rows[0] || null;
};

// The booking with this number whose guest signs in with `email` (any letter
// case), as { id, booking_number, email } with the address the guest signed
// up with, or null.
export const findBookingByNumberAndEmail = async (bookingNumber, email) => {
  const result = await pool.query(
    `SELECT b.id, b.booking_number, u.email
       FROM bookings b JOIN users u ON u.id = b.guest_id
      WHERE lower(b.booking_number) = lower($1) AND lower(u.email) = lower($2)
        AND u.email_verified_at IS NOT NULL
      ORDER BY (b.booking_number = $1) DESC, b.id
      LIMIT 1`,
    [bookingNumber, email],
  );
  return result.rows[0] || null;
};

// The money of a booking, for its page: payments that took money (or are
// taking it: a capture PayPal is still processing), and every refund, oldest
// first. Orders the guest never paid are left out.
// `paymentBeingChecked`: a payment of the booking whose capture call PayPal
// did not answer in the last `answerWaitMinutes`, and that has no capture
// recorded: PayPal may still have taken the money (#140, #143).
export const getBookingMoney = async (bookingId, { answerWaitMinutes = 0 } = {}) => {
  const checking = await pool.query(
    `SELECT EXISTS (
       SELECT 1 FROM payments
        WHERE booking_id = $1 AND provider_capture_id IS NULL AND status = 'pending'
          AND (metadata->>'capture_unanswered_at')::timestamptz > clock_timestamp() - make_interval(mins => $2)
     ) AS checking`,
    [bookingId, answerWaitMinutes],
  );
  const payments = await pool.query(
    `SELECT id, provider, status, amount, amount_minor, currency, created_at
       FROM payments
      WHERE booking_id = $1 AND (status IN ('succeeded', 'refunded') OR provider_capture_id IS NOT NULL)
      ORDER BY id`,
    [bookingId],
  );
  const refunds = await pool.query(
    `SELECT id, kind, status, amount_minor, currency, created_at, updated_at
       FROM refunds
      WHERE booking_id = $1
      ORDER BY id`,
    [bookingId],
  );
  return { payments: payments.rows, refunds: refunds.rows, paymentBeingChecked: checking.rows[0].checking === true };
};

// A link that opens the booking once (booking_access_links). Only the token's
// hash is stored.
export const createBookingAccessLink = async ({ bookingId, tokenHash, minutes }) => {
  await pool.query(
    `INSERT INTO booking_access_links (booking_id, token_hash, expires_at)
     VALUES ($1, $2, NOW() + make_interval(mins => $3))`,
    [bookingId, tokenHash, minutes],
  );
};

// The booking id of a link that still works (unused and unexpired), or null.
// Reading it does not use it.
export const findBookingAccessLink = async (tokenHash) => {
  const result = await pool.query(
    "SELECT booking_id FROM booking_access_links WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW()",
    [tokenHash],
  );
  return result.rows[0] ? Number(result.rows[0].booking_id) : null;
};

// Uses the link whose token hashes to `tokenHash`: its booking id, or null when
// there is no such link, or it has expired or been used. One statement, so two
// requests with one link cannot both use it.
export const useBookingAccessLink = async (tokenHash) => {
  const result = await pool.query(
    `UPDATE booking_access_links SET used_at = NOW()
      WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW()
      RETURNING booking_id`,
    [tokenHash],
  );
  return result.rows[0] ? Number(result.rows[0].booking_id) : null;
};

// The stay-completion job (PLAN P3-4): confirmed stays whose checkout day has
// come (`today` in the villa's time zone, todayInVillaTz, #33) are completed,
// the same day cancelling them stops (lib/cancellation.js STAY_ENDED). Returns
// how many. Safe to run twice at once: the second finds them completed.
export const completeEndedStays = (today) =>
  withTransaction(async (client) => {
    await actAs(client, SYSTEM_ACTOR, STATUS_REASONS.stayEnded);
    const result = await client.query(
      `UPDATE bookings SET booking_status = 'completed', updated_at = NOW()
        WHERE booking_status = 'confirmed' AND check_out_date <= $1::date`,
      [today],
    );
    return result.rowCount || 0;
  });

// For the PayPal check jobs (PLAN P3-4): what has waited at least `minutes`
// since it last changed.
//   unsent refunds: queued, PayPal never answered (sent again with the same id)
//   pending captures: PayPal said PENDING; the payment of a booking's order
//     (not one recorded for the host to check: asking again changes nothing)
//   pending refunds: PayPal has them (its id is recorded) and said PENDING
export const unsentRefundIdsOlderThan = async (minutes) => {
  const result = await pool.query(
    `SELECT id FROM refunds
      WHERE status = 'pending' AND provider_refund_id IS NULL AND updated_at <= NOW() - make_interval(mins => $1)
      ORDER BY id`,
    [minutes],
  );
  return result.rows.map((row) => row.id);
};
export const pendingCapturesOlderThan = async (minutes) => {
  const result = await pool.query(
    `SELECT id, booking_id, provider_reference AS order_id FROM payments
      WHERE provider = 'paypal' AND provider_capture_id IS NOT NULL AND status = 'pending'
        AND metadata->>'capture_status' = 'PENDING'
        AND updated_at <= NOW() - make_interval(mins => $1)
      ORDER BY id`,
    [minutes],
  );
  return result.rows;
};
// Payments whose capture call got no answer (#140) and that have no capture
// recorded, last changed `minutes` ago or more and no more than `withinHours`
// after that call: the recheck job asks PayPal about them (#144).
export const unansweredCapturesOlderThan = async (minutes, withinHours) => {
  const result = await pool.query(
    `SELECT id, booking_id, provider_reference AS order_id, metadata->>'capture_unanswered_at' AS unanswered_at FROM payments
      WHERE provider = 'paypal' AND provider_capture_id IS NULL AND status = 'pending'
        AND (metadata->>'capture_unanswered_at')::timestamptz > NOW() - make_interval(hours => $2)
        AND updated_at <= NOW() - make_interval(mins => $1)
      ORDER BY id`,
    [minutes, withinHours],
  );
  return result.rows;
};
// A capture call PayPal never answered about, not even once when asked again
// for `hours` after it (#148): no capture recorded, and no answer since the
// call (capture_unanswered_checked_at, noteUnansweredCaptureChecked). $1 is
// `hours`.
const NEVER_ANSWERED_CAPTURE = `p.provider = 'paypal' AND p.provider_capture_id IS NULL AND p.status = 'pending'
  AND (p.metadata->>'capture_unanswered_at')::timestamptz <= NOW() - make_interval(hours => $1)
  AND COALESCE((p.metadata->>'capture_unanswered_checked_at')::timestamptz < (p.metadata->>'capture_unanswered_at')::timestamptz, TRUE)`;

// PayPal answered about a capture call that got none: no capture (#148).
// Kept only if that call (`unansweredAt`, as unansweredCapturesOlderThan read
// it) is still the latest: an answer about an older call says nothing about a
// newer one made while PayPal was being asked. updated_at is left as it was:
// it paces the rechecks.
export const noteUnansweredCaptureChecked = async (paymentId, unansweredAt) => {
  await pool.query(
    `UPDATE payments SET metadata = metadata || jsonb_build_object('capture_unanswered_checked_at', clock_timestamp())
      WHERE id = $1 AND status = 'pending' AND provider_capture_id IS NULL
        AND metadata->>'capture_unanswered_at' = $2`,
    [paymentId, unansweredAt],
  );
};

// The host checked in PayPal a capture call PayPal never answered about
// (#153), the call `unansweredAt` as the host's list showed it: it leaves the
// list until a newer call. The payment is left as it is. "dismissed" when it
// is now off the list (or already was, for that call), "not_found" for no
// such payment, "changed" when the payment is not listed for that call: a
// newer call came since, or PayPal answered, or it is not such a payment.
export const noteUnansweredCaptureDismissed = async (paymentId, unansweredAt, userId) => {
  const result = await pool.query(
    `UPDATE payments p
        SET metadata = p.metadata || jsonb_build_object(
              'capture_unanswered_dismissed_for', p.metadata->>'capture_unanswered_at',
              'capture_unanswered_dismissed_at', clock_timestamp(),
              'capture_unanswered_dismissed_by', $4::bigint)
      WHERE p.id = $2 AND ${NEVER_ANSWERED_CAPTURE}
        AND p.metadata->>'capture_unanswered_at' = $3
        AND p.metadata->>'capture_unanswered_dismissed_for' IS DISTINCT FROM $3`,
    [UNANSWERED_CAPTURE_RECHECK_HOURS, paymentId, unansweredAt, userId],
  );
  if (result.rowCount > 0) return "dismissed";
  const found = await pool.query(
    `SELECT p.metadata->>'capture_unanswered_at' = $3 AND p.metadata->>'capture_unanswered_dismissed_for' = $3
              AND ${NEVER_ANSWERED_CAPTURE} AS dismissed
       FROM payments p WHERE p.id = $2`,
    [UNANSWERED_CAPTURE_RECHECK_HOURS, paymentId, unansweredAt],
  );
  if (found.rowCount === 0) return "not_found";
  return found.rows[0].dismissed ? "dismissed" : "changed";
};

// Payments whose capture call PayPal never answered about in `hours`, that
// call not yet reported (noteUnansweredCaptureReported), with their booking
// number and the call (`unanswered_at`). Reported once per call, as the host's
// list takes one off per call (#153): a newer call on the same payment that
// goes a day unanswered too is reported again (#168).
export const unansweredCapturesNeverAnswered = async (hours) => {
  const result = await pool.query(
    `SELECT p.id, p.booking_id, b.booking_number, p.provider_reference AS order_id,
            p.metadata->>'capture_unanswered_at' AS unanswered_at
       FROM payments p JOIN bookings b ON b.id = p.booking_id
      WHERE ${NEVER_ANSWERED_CAPTURE}
        AND p.metadata->>'capture_unanswered_reported_for' IS DISTINCT FROM p.metadata->>'capture_unanswered_at'
      ORDER BY p.id`,
    [hours],
  );
  return result.rows;
};
export const noteUnansweredCaptureReported = async (paymentId, unansweredAt) => {
  await pool.query(
    `UPDATE payments
        SET metadata = metadata || jsonb_build_object('capture_unanswered_reported_for', $2::text, 'capture_unanswered_reported_at', clock_timestamp())
      WHERE id = $1`,
    [paymentId, unansweredAt],
  );
};

export const pendingRefundIdsOlderThan = async (minutes) => {
  const result = await pool.query(
    `SELECT id FROM refunds
      WHERE status = 'pending' AND provider_refund_id IS NOT NULL AND updated_at <= NOW() - make_interval(mins => $1)
      ORDER BY id`,
    [minutes],
  );
  return result.rows.map((row) => row.id);
};

export const getPropertyByVillaId = async (villaId) => {
  const result = await pool.query(
    "SELECT * FROM properties WHERE villa_id = $1 LIMIT 1",
    [villaId],
  );
  return result.rows[0] || null;
};

// The villa's content config (what the host's content form saves), or null.
export const getVillaConfig = async (villaId) => {
  const result = await pool.query("SELECT config FROM villa_configs WHERE villa_id = $1", [villaId]);
  return result.rows[0]?.config ?? null;
};

// Listings like a villa on other channels, kept by the host to compare prices
// (PLAN P2-6, D13). Fields arrive validated (competitorListingSchema), every one
// of them: an edit replaces the row's values.
const COMPETITOR_COLUMNS = {
  url: "url",
  name: "name",
  bedrooms: "bedrooms",
  baths: "baths",
  maxGuests: "max_guests",
  privatePool: "private_pool",
  area: "area",
  weekdayPrice: "weekday_price",
  weekendPrice: "weekend_price",
  weeklyDiscount: "weekly_discount",
  monthlyDiscount: "monthly_discount",
  cleaningFee: "cleaning_fee",
  checkedOn: "checked_on",
  note: "note",
};
const competitorLock = (villaId) => `competitors:${villaId}`;
const DUPLICATE_LINK = "This link is already in the villa's list";

export const listCompetitorListings = async (villaId) => {
  const result = await pool.query(
    "SELECT * FROM competitor_listings WHERE villa_id = $1 ORDER BY created_at, id",
    [villaId],
  );
  return result.rows;
};

// The new row, or a 409 when the villa already has `maxPerVilla` listings or
// this link. The count and the insert hold the villa's list lock.
export const createCompetitorListing = (villaId, fields, maxPerVilla) =>
  withLocks([competitorLock(villaId)], async (client) => {
    const count = await client.query("SELECT COUNT(*)::int AS n FROM competitor_listings WHERE villa_id = $1", [villaId]);
    if (count.rows[0].n >= maxPerVilla) {
      throw conflict(`A villa can keep at most ${maxPerVilla} listings to compare. Remove one first.`);
    }
    const columns = Object.values(COMPETITOR_COLUMNS);
    const values = Object.keys(COMPETITOR_COLUMNS).map((field) => fields[field]);
    try {
      const result = await client.query(
        `INSERT INTO competitor_listings (villa_id, ${columns.join(", ")})
         VALUES ($1, ${columns.map((_, i) => `$${i + 2}`).join(", ")})
         RETURNING *`,
        [villaId, ...values],
      );
      return result.rows[0];
    } catch (error) {
      if (error.code === "23505") throw conflict(DUPLICATE_LINK);
      throw error;
    }
  });

// The updated row; null when the villa has no such listing.
export const updateCompetitorListing = async (villaId, listingId, fields) => {
  const fieldNames = Object.keys(COMPETITOR_COLUMNS);
  const sets = fieldNames.map((field, i) => `${COMPETITOR_COLUMNS[field]} = $${i + 3}`);
  try {
    const result = await pool.query(
      `UPDATE competitor_listings SET ${sets.join(", ")}, updated_at = NOW()
        WHERE villa_id = $1 AND id = $2
        RETURNING *`,
      [villaId, listingId, ...fieldNames.map((field) => fields[field])],
    );
    return result.rows[0] || null;
  } catch (error) {
    if (error.code === "23505") throw conflict(DUPLICATE_LINK);
    throw error;
  }
};

// True when the villa had the listing.
export const deleteCompetitorListing = async (villaId, listingId) => {
  const result = await pool.query("DELETE FROM competitor_listings WHERE villa_id = $1 AND id = $2", [villaId, listingId]);
  return result.rowCount > 0;
};

// What PUT /api/properties/:villaId edits and returns (PLAN P2-1, P2-3), by API
// field. weekendPrice may be null: weekends at the base price.
const PRICING_COLUMNS = {
  pricePerNight: "price_per_night",
  cleaningFee: "cleaning_fee",
  taxRate: "tax_rate",
  capacity: "capacity",
  minNights: "min_nights",
  maxNights: "max_nights",
  bookingWindowMonths: "booking_window_months",
  weekendPrice: "weekend_price",
  weeklyDiscount: "weekly_discount",
  monthlyDiscount: "monthly_discount",
  // PLAN P3-6: JSONB, already checked and normalized (lib/cancellation.js).
  cancellationPolicy: "cancellation_policy",
};
const JSON_PRICING_FIELDS = new Set(["cancellationPolicy"]);
const PRICING_RETURNING = `villa_id, currency, ${Object.values(PRICING_COLUMNS).join(", ")}`;

// Sets the given fields (already validated) of a villa's prices and stay
// rules. Null when the villa has no properties row. Bookings already made keep
// their amounts (invariant 5): only new quotes and holds read these. A minimum
// above the stored maximum (or the reverse) is a 400 from properties_stay_rules.
// A new longest stay (maxNights) must leave room for every season still to
// come: checked under the seasons' lock, which saving a season also takes, so
// neither can slip past the other (#70). `today` is the villa's date.
export const updatePropertyPricing = async (villaId, fields, { today } = {}) => {
  const values = [villaId];
  const sets = [];
  for (const [field, column] of Object.entries(PRICING_COLUMNS)) {
    if (fields[field] === undefined) continue;
    const json = JSON_PRICING_FIELDS.has(field);
    values.push(json ? JSON.stringify(fields[field]) : fields[field]);
    sets.push(`${column} = $${values.length}${json ? "::jsonb" : ""}`);
  }
  const update = async (db) =>
    (
      await db.query(
        `UPDATE properties SET ${sets.join(", ")}, updated_at = NOW()
          WHERE villa_id = $1
          RETURNING ${PRICING_RETURNING}`,
        values,
      )
    ).rows[0] || null;
  try {
    if (fields.maxNights === undefined) return await update(pool);
    if (!today) throw new Error("updatePropertyPricing: today is needed to change maxNights");
    return await withLocks([seasonLock(villaId)], async (client) => {
      const shutOut = seasonsLongerThan(await seasonsOf(client, villaId), fields.maxNights, today);
      if (shutOut.length > 0) {
        const named = shutOut
          .map((season) => `${season.name} (${seasonDatesText(season)}, at least ${Number(season.min_nights)} nights)`)
          .join("; ");
        throw Object.assign(
          new Error(`maxNights: stays checking in during these seasons need more nights: ${named}. Lower their minimum stay first.`),
          { status: 400 },
        );
      }
      return update(client);
    });
  } catch (error) {
    if (error.code === "23514" && error.constraint === "properties_stay_rules") {
      throw Object.assign(new Error("minNights: must not be more than maxNights"), { status: 400 });
    }
    throw error;
  }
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

// storageKey: the photo's id in the photo storage (PLAN P5-4).
export const addPropertyPhoto = async ({ propertyId, sectionId, imageUrl, storageKey = null, isCover }) => {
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
      `INSERT INTO property_photos (property_id, section_id, image_url, storage_key, is_cover, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [propertyId, sectionId || null, imageUrl, storageKey, isCover || false, sortOrder],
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
    // Not this villa's photo: keep the cover it has (P5-2 review).
    if (!result.rows[0]) {
      await client.query("ROLLBACK");
      return null;
    }
    await client.query("COMMIT");
    return result.rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

// A photo of this villa only (#69): null when it has no such photo.
export const deletePropertyPhoto = async (propertyId, photoId) => {
  const result = await pool.query(
    "DELETE FROM property_photos WHERE id = $1 AND property_id = $2 RETURNING *",
    [photoId, propertyId],
  );
  return result.rows[0] || null;
};

// Sets the order of a villa's photos (#69): false, changing nothing, when an
// id is not one of this villa's photos.
const reorderRows = async (table, propertyId, ids) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (let i = 0; i < ids.length; i++) {
      const updated = await client.query(`UPDATE ${table} SET sort_order = $1 WHERE id = $2 AND property_id = $3`, [i, ids[i], propertyId]);
      if (updated.rowCount !== 1) {
        await client.query("ROLLBACK");
        return false;
      }
    }
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

export const reorderPropertyPhotos = (propertyId, photoIds) => reorderRows("property_photos", propertyId, photoIds);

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

// A section of this villa only (#69): null when it has no such section.
export const deletePropertySection = async (propertyId, sectionId) => {
  const result = await pool.query(
    "DELETE FROM property_sections WHERE id = $1 AND property_id = $2 RETURNING *",
    [sectionId, propertyId],
  );
  return result.rows[0] || null;
};

// True when the section is one of this villa's (#69).
export const propertySectionExists = async (propertyId, sectionId) =>
  (await pool.query("SELECT 1 FROM property_sections WHERE id = $1 AND property_id = $2", [sectionId, propertyId])).rowCount === 1;

export const reorderPropertySections = (propertyId, sectionIds) => reorderRows("property_sections", propertyId, sectionIds);

export const addSectionPhoto = async ({ propertyId, sectionId, imageUrl, storageKey = null }) => {
  const maxOrder = await pool.query(
    "SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_order FROM property_photos WHERE section_id = $1",
    [sectionId],
  );
  const sortOrder = maxOrder.rows[0].next_order;
  const result = await pool.query(
    `INSERT INTO property_photos (property_id, section_id, image_url, storage_key, is_cover, sort_order)
     VALUES ($1, $2, $3, $4, FALSE, $5)
     RETURNING *`,
    [propertyId, sectionId, imageUrl, storageKey, sortOrder],
  );
  return result.rows[0];
};

// A photo of this villa's section only (#69): null when there is no such photo.
export const deleteSectionPhoto = async (propertyId, sectionId, photoId) => {
  const result = await pool.query(
    "DELETE FROM property_photos WHERE id = $1 AND property_id = $2 AND section_id = $3 RETURNING *",
    [photoId, propertyId, sectionId],
  );
  return result.rows[0] || null;
};

// ───────────── Removing photos from the photo storage (PLAN P6-1, #109) ─────────────
// A trigger (030) queues the storage id of every deleted photo row in
// photo_deletions; lib/photoStorage/deletions.js removes them from the storage.

// Queued removals to try now: not tried (or made) in the last `retryAfterMinutes`,
// fewer than `maxAttempts` tries, and no photo uses the id again. Oldest first.
export const photoDeletionsDue = async ({ retryAfterMinutes, maxAttempts, limit }) =>
  (
    await pool.query(
      `SELECT d.storage_key, d.attempts
         FROM photo_deletions d
        WHERE d.attempts < $2
          AND COALESCE(d.last_tried_at, d.created_at) < NOW() - make_interval(mins => $1)
          AND NOT EXISTS (SELECT 1 FROM property_photos p WHERE p.storage_key = d.storage_key)
        ORDER BY d.id
        LIMIT $3`,
      [retryAfterMinutes, maxAttempts, limit],
    )
  ).rows;

// Whether a photo row uses the storage id (again): then it is not removed.
export const storageKeyInUse = async (storageKey) =>
  (await pool.query("SELECT 1 FROM property_photos WHERE storage_key = $1", [storageKey])).rowCount > 0;

// The storage no longer has the photo: its queued removal is done.
export const finishPhotoDeletion = async (storageKey) => {
  await pool.query("DELETE FROM photo_deletions WHERE storage_key = $1", [storageKey]);
};

// A try that failed, and why: the attempts it has had now.
export const notePhotoDeletionFailed = async (storageKey, reason) =>
  (
    await pool.query(
      `UPDATE photo_deletions SET attempts = attempts + 1, last_tried_at = NOW(), last_error = $2
        WHERE storage_key = $1 RETURNING attempts`,
      [storageKey, String(reason).slice(0, 500)],
    )
  ).rows[0]?.attempts ?? null;

// ───────────── Moving photos to the photo storage (PLAN P5-4) ─────────────
// scripts/move-photos-to-storage.mjs (lib/photoMove.js).

// The photos the database still holds as data URLs: [{ id, chars }].
export const photosHeldAsDataUrls = async () =>
  (await pool.query("SELECT id, length(image_url) AS chars FROM property_photos WHERE image_url LIKE 'data:%' ORDER BY id")).rows;

// A photo's data URL, or null when it holds one no longer.
export const photoDataUrlOf = async (id) =>
  (await pool.query("SELECT image_url FROM property_photos WHERE id = $1 AND image_url LIKE 'data:%'", [id])).rows[0]?.image_url ?? null;

// Points the photo at its copy in the storage, if it still holds `dataUrl`:
// false (changing nothing) when it was changed or removed meanwhile.
export const pointPhotoAtStorage = async ({ id, dataUrl, imageUrl, storageKey }) =>
  (
    await pool.query("UPDATE property_photos SET image_url = $3, storage_key = $4 WHERE id = $1 AND image_url = $2", [
      id,
      dataUrl,
      imageUrl,
      storageKey,
    ])
  ).rowCount === 1;

// Villas in villa_configs but not yet in properties get a properties row, and
// their photos and space sections from the config (once). Runs on every boot
// and on POST /api/admin/migrate; `migrated` counts the villas copied now.
// A photo the config holds itself (a data URL) stays in villa_configs only:
// property_photos takes addresses (037, PLAN #112), and an insert it refuses
// here would keep the server from starting.
const isPhotoAddress = (url) => !/^\s*data:/i.test(url);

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

      // A villa already in properties keeps its photos and sections as the
      // host left them: they are copied from villa_configs only once, with
      // the villa's properties row (PLAN P4-6). Copying them on every boot
      // added each photo again (property_photos has no unique key, #67).
      if (propertyResult.rows.length === 0) continue;
      const propertyId = propertyResult.rows[0].id;
      let notCopied = 0;
      const canCopy = (url) => {
        if (isPhotoAddress(url)) return true;
        notCopied += 1;
        return false;
      };

      if (config.image && canCopy(config.image)) {
        await client.query(
          `INSERT INTO property_photos (property_id, image_url, is_cover, sort_order)
           VALUES ($1, $2, TRUE, 0)`,
          [propertyId, config.image],
        );
      }

      let sortOrder = 1;
      for (const imgUrl of (config.gallery || []).filter(canCopy)) {
        await client.query(
          `INSERT INTO property_photos (property_id, image_url, is_cover, sort_order)
           VALUES ($1, $2, FALSE, $3)`,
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
        for (const photo of (section.photos || []).filter(canCopy)) {
          await client.query(
            `INSERT INTO property_photos (property_id, section_id, image_url, is_cover, sort_order)
             VALUES ($1, $2, $3, FALSE, $4)`,
            [propertyId, sectionId, photo, photoOrder++],
          );
        }
      }

      if (notCopied > 0) {
        console.log(
          `[Migration] ${villa_id}: ${notCopied} photo(s) held in villa_configs were not copied (the site keeps photo addresses only). Add them again on the host's villa content page.`,
        );
      }
      migrated++;
    }

    await client.query("COMMIT");
    console.log(`[Migration] Copied ${migrated} new villa(s) from villa_configs`);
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

// A villa's price rules change under one lock, so two saves cannot both pass
// the overlap check and then both insert (PLAN P2-2). A rule covers both its
// start and end day (lib/pricing.js nightlyRate), so ranges compare as '[]'.
// The database refuses two rules sharing a day too (012, PLAN P2-8).
const priceRuleLock = (villaId) => `price-rules:${villaId}`;
const PRICE_RULE_COLUMNS = "id, villa_id, start_date::text, end_date::text, price_per_night, label, created_at";

// The villa's rules sharing a day with any of `ranges`, other than `exceptId`.
const priceRulesOverlapping = async (db, villaId, ranges, exceptId = null) => {
  const result = await db.query(
    `SELECT ${PRICE_RULE_COLUMNS}
     FROM date_pricing
     WHERE villa_id = $1
       AND ($4::bigint IS NULL OR id <> $4)
       AND EXISTS (
         SELECT 1 FROM unnest($2::date[], $3::date[]) AS wanted(start_date, end_date)
         WHERE daterange(wanted.start_date, wanted.end_date, '[]')
               && daterange(date_pricing.start_date, date_pricing.end_date, '[]')
       )
     ORDER BY start_date, id`,
    [villaId, ranges.map((range) => range.startDate), ranges.map((range) => range.endDate), exceptId],
  );
  return result.rows;
};

// When the database refused a write for sharing a day with another rule (a
// write that skipped the lock got there first; 23P01), answer as the check
// under the lock does: { conflicts } with the rules it meets now. Looked up
// after the rollback, so if that rule is already gone again the answer is a
// plain 409 (no test can time this).
const refusedOverlap = (villaId, ranges, exceptId = null) => async (error) => {
  if (error.code !== "23P01") throw error;
  const conflicts = await priceRulesOverlapping(pool, villaId, ranges, exceptId);
  if (conflicts.length > 0) return { conflicts };
  throw conflict("These dates were given a price at the same time. Reload and try again.");
};

// New rules, one per range in `ranges` ({startDate, endDate}, not overlapping
// each other), at one price and label: all of them, or, when a rule of the
// villa already shares a day with one, none and { conflicts }.
export const createPriceRules = (villaId, ranges, { pricePerNight, label }) =>
  withLocks([priceRuleLock(villaId)], async (client) => {
    const conflicts = await priceRulesOverlapping(client, villaId, ranges);
    if (conflicts.length > 0) return { conflicts };
    const result = await client.query(
      `INSERT INTO date_pricing (villa_id, start_date, end_date, price_per_night, label)
       SELECT $1, wanted.start_date, wanted.end_date, $4, $5
       FROM unnest($2::date[], $3::date[]) AS wanted(start_date, end_date)
       RETURNING ${PRICE_RULE_COLUMNS}`,
      [villaId, ranges.map((range) => range.startDate), ranges.map((range) => range.endDate), pricePerNight, label],
    );
    return { rules: result.rows.sort((a, b) => a.start_date.localeCompare(b.start_date)) };
  }).catch(refusedOverlap(villaId, ranges));

// The villa's rule `ruleId` with every field replaced: { rule }, { notFound }
// when the villa has no such rule, or { conflicts } when another of its rules
// shares a day with the new range.
export const updatePriceRule = (villaId, ruleId, { startDate, endDate, pricePerNight, label }) =>
  withLocks([priceRuleLock(villaId)], async (client) => {
    const current = await client.query("SELECT id FROM date_pricing WHERE id = $1 AND villa_id = $2", [ruleId, villaId]);
    if (current.rows.length === 0) return { notFound: true };
    const conflicts = await priceRulesOverlapping(client, villaId, [{ startDate, endDate }], ruleId);
    if (conflicts.length > 0) return { conflicts };
    const result = await client.query(
      `UPDATE date_pricing
       SET start_date = $3, end_date = $4, price_per_night = $5, label = $6
       WHERE id = $1 AND villa_id = $2
       RETURNING ${PRICE_RULE_COLUMNS}`,
      [ruleId, villaId, startDate, endDate, pricePerNight, label],
    );
    return { rule: result.rows[0] };
  }).catch(refusedOverlap(villaId, [{ startDate, endDate }], ruleId));

// Whether the villa had the rule `ruleId` (now removed).
export const deletePriceRule = (villaId, ruleId) =>
  withLocks([priceRuleLock(villaId)], async (client) => {
    const result = await client.query("DELETE FROM date_pricing WHERE id = $1 AND villa_id = $2 RETURNING id", [
      ruleId,
      villaId,
    ]);
    return result.rows.length > 0;
  });

// ── Seasons (PLAN P2-5) ──

// A villa's seasons change under one lock: the database keeps one-year seasons
// from sharing a night (013), but yearly ones only this check does.
const seasonLock = (villaId) => `price-seasons:${villaId}`;
const SEASON_COLUMNS =
  "id, villa_id, name, start_date::text, end_date::text, yearly, price_per_night, weekend_price, adjust_rate, min_nights, created_at";

const seasonsOf = async (db, villaId) =>
  (await db.query(`SELECT ${SEASON_COLUMNS} FROM price_seasons WHERE villa_id = $1 ORDER BY start_date, id`, [villaId]))
    .rows;

export const getSeasonsByVillaId = (villaId) => seasonsOf(pool, villaId);

// The villa's seasons of the same kind as `wanted` that share a night with it,
// other than `exceptId`. A one-year season may sit inside a yearly one.
const seasonConflicts = (seasons, wanted, exceptId) =>
  seasons.filter(
    (season) => String(season.id) !== String(exceptId) && season.yearly === wanted.yearly && seasonsShareANight(season, wanted),
  );

const asSeasonRow = ({ startDate, endDate, yearly }) => ({ start_date: startDate, end_date: endDate, yearly });
const seasonValues = (fields) => [
  fields.name,
  fields.startDate,
  fields.endDate,
  fields.yearly,
  fields.pricePerNight,
  fields.adjustRate,
  fields.minNights,
  fields.weekendPricePerNight ?? null,
];

// The database refused a one-year season for sharing a night with another (a
// write that skipped the lock got there first; 23P01): answer as the check
// does, with the seasons it meets now, else a plain 409.
const refusedSeasonOverlap = (villaId, fields, exceptId = null) => async (error) => {
  if (error.code !== "23P01") throw error;
  const conflicts = seasonConflicts(await seasonsOf(pool, villaId), asSeasonRow(fields), exceptId);
  if (conflicts.length > 0) return { conflicts };
  throw conflict("These dates were given a season at the same time. Reload and try again.");
};

// The villa's longest stay when a season's minimum stay is longer, else null:
// no stay could check in during that season. Read under the seasons' lock,
// which a change of the longest stay also takes (#70).
const seasonLongerThanVilla = async (db, villaId, fields) => {
  if (fields.minNights === null) return null;
  const result = await db.query("SELECT max_nights FROM properties WHERE villa_id = $1", [villaId]);
  const maxNights = result.rows[0] ? Number(result.rows[0].max_nights) : null;
  return maxNights !== null && fields.minNights > maxNights ? maxNights : null;
};

// A new season of the villa: { season }, { conflicts } when a season of the
// same kind already shares a night with it, or { villaMaxNights } when its
// minimum stay is longer than the villa's longest.
export const createSeason = (villaId, fields) =>
  withLocks([seasonLock(villaId)], async (client) => {
    const villaMaxNights = await seasonLongerThanVilla(client, villaId, fields);
    if (villaMaxNights !== null) return { villaMaxNights };
    const conflicts = seasonConflicts(await seasonsOf(client, villaId), asSeasonRow(fields));
    if (conflicts.length > 0) return { conflicts };
    const result = await client.query(
      `INSERT INTO price_seasons (villa_id, name, start_date, end_date, yearly, price_per_night, adjust_rate, min_nights, weekend_price)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING ${SEASON_COLUMNS}`,
      [villaId, ...seasonValues(fields)],
    );
    return { season: result.rows[0] };
  }).catch(refusedSeasonOverlap(villaId, fields));

// The villa's season `seasonId` with every field replaced: { season },
// { notFound }, or { conflicts } or { villaMaxNights } as for a new one (its
// own old dates aside). A weekend price left out (undefined) stays as stored
// while the season keeps a fixed price (PLAN P2-9); a percentage has none.
export const updateSeason = (villaId, seasonId, fields) =>
  withLocks([seasonLock(villaId)], async (client) => {
    const seasons = await seasonsOf(client, villaId);
    const stored = seasons.find((season) => String(season.id) === String(seasonId));
    if (!stored) return { notFound: true };
    const weekendPricePerNight =
      fields.pricePerNight === null ? null : fields.weekendPricePerNight === undefined ? stored.weekend_price : fields.weekendPricePerNight;
    const villaMaxNights = await seasonLongerThanVilla(client, villaId, fields);
    if (villaMaxNights !== null) return { villaMaxNights };
    const conflicts = seasonConflicts(seasons, asSeasonRow(fields), seasonId);
    if (conflicts.length > 0) return { conflicts };
    const result = await client.query(
      `UPDATE price_seasons
       SET name = $3, start_date = $4, end_date = $5, yearly = $6, price_per_night = $7, adjust_rate = $8, min_nights = $9,
           weekend_price = $10
       WHERE id = $1 AND villa_id = $2
       RETURNING ${SEASON_COLUMNS}`,
      [seasonId, villaId, ...seasonValues({ ...fields, weekendPricePerNight })],
    );
    return { season: result.rows[0] };
  }).catch(refusedSeasonOverlap(villaId, fields, seasonId));

// Whether the villa had the season `seasonId` (now removed).
export const deleteSeason = (villaId, seasonId) =>
  withLocks([seasonLock(villaId)], async (client) => {
    const result = await client.query("DELETE FROM price_seasons WHERE id = $1 AND villa_id = $2 RETURNING id", [
      seasonId,
      villaId,
    ]);
    return result.rows.length > 0;
  });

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
