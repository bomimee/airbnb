// The booking emails' texts and the ones that need the host (PLAN P4-3, #88).
import express from "express";
import { getEmailAttention, getEmailTexts, retryFailedEmail, setEmailText } from "../db.js";
import {
  DEFAULT_INTROS,
  EMAIL_INTRO_MAX,
  GUEST_EMAIL_KINDS,
  HOST_EMAIL_KINDS,
  readEmailIntro,
} from "../lib/mailer/bookingEmails.js";
import { errorForLog } from "../lib/redact.js";
import { deliverEmailsSoon } from "../services/afterAnswering.js";
import { authenticate, requireRole } from "../services/auth.js";
import { providers } from "../services/providers.js";
import { villaIdParam } from "../services/requests.js";

const router = express.Router();
router.param("villaId", villaIdParam);

// ───────────── Booking emails (PLAN P4-3, #88) ─────────────

const emailItemOf = (row) => ({
  id: row.id,
  kind: row.kind,
  toHost: HOST_EMAIL_KINDS.includes(row.kind),
  bookingId: row.booking_id,
  bookingNumber: row.booking_number,
  bookingStatus: row.booking_status,
  recipient: row.recipient,
  status: row.status,
  attempts: row.attempts,
  lastError: row.last_error,
  createdAt: row.created_at,
  nextAttemptAt: row.status === "pending" ? row.next_attempt_at : null,
});

const emailTextItems = (custom) =>
  GUEST_EMAIL_KINDS.map((kind) => ({
    kind,
    intro: custom[kind] ?? DEFAULT_INTROS[kind],
    defaultIntro: DEFAULT_INTROS[kind],
    custom: custom[kind] !== undefined,
  }));

// The opening paragraph of each guest email, as the host wrote it or the
// default. The rest of each email (dates, prices, policy, address) is the
// booking's own and is not edited.
router.get("/api/email-texts", authenticate, requireRole("host", "admin"), async (req, res) => {
  try {
    res.json({ texts: emailTextItems(await getEmailTexts()), maxLength: EMAIL_INTRO_MAX, mailOn: Boolean(providers.mailer) });
  } catch (error) {
    console.error("Failed to read email texts:", errorForLog(error));
    res.status(500).json({ error: "Failed to read the email texts" });
  }
});

// { intro: text } sets it; { intro: null } goes back to the default.
router.put("/api/email-texts/:kind", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { kind } = req.params;
  if (!GUEST_EMAIL_KINDS.includes(kind)) return res.status(400).json({ error: "There is no such guest email" });
  const raw = req.body?.intro;
  const intro = raw === null ? null : readEmailIntro(raw);
  if (raw !== null && intro === null) {
    return res.status(400).json({ error: `The opening paragraph must be 1 to ${EMAIL_INTRO_MAX} characters` });
  }
  try {
    await setEmailText(kind, intro);
    const text = emailTextItems(await getEmailTexts()).find((item) => item.kind === kind);
    res.json({ text });
  } catch (error) {
    console.error("Failed to save an email text:", errorForLog(error));
    res.status(500).json({ error: "Failed to save the email text" });
  }
});

// Emails that failed for good, and ones that failed and will be tried again,
// for the host (#88). `mailOn`: false when the server has no mail provider
// (nothing is queued then).
router.get("/api/email-outbox/attention", authenticate, requireRole("host", "admin"), async (req, res) => {
  try {
    res.json({ emails: (await getEmailAttention()).map(emailItemOf), mailOn: Boolean(providers.mailer) });
  } catch (error) {
    console.error("Failed to read the email outbox:", errorForLog(error));
    res.status(500).json({ error: "Failed to read the emails" });
  }
});

// The host's retry of a failed email: sent again now, with all its tries.
router.post("/api/email-outbox/:id/retry", authenticate, requireRole("host", "admin"), async (req, res) => {
  const id = /^\d{1,15}$/.test(req.params.id) ? Number(req.params.id) : 0;
  if (!id) return res.status(400).json({ error: "Invalid email id" });
  if (!providers.mailer) return res.status(503).json({ error: "Email is off on this server, so nothing can be sent." });
  try {
    const row = await retryFailedEmail(id);
    if (!row) return res.status(404).json({ error: "There is no failed email with that id" });
    res.json({ email: { id: row.id, kind: row.kind, status: row.status } });
    deliverEmailsSoon();
  } catch (error) {
    console.error("Failed to retry an email:", errorForLog(error));
    res.status(500).json({ error: "Failed to retry the email" });
  }
});

export default router;
