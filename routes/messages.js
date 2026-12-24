// Messages between the host and a booking's guest, and saved replies (PLAN P4-4).
import express from "express";
import {
  addBookingMessage,
  addMessageTemplate,
  deleteMessageTemplate,
  getBookingMessages,
  getMessageInbox,
  getMessageTemplates,
  getVillaConfig,
  markBookingMessagesRead,
  markUnshownMessagesRead,
  takeRateLimitSlot,
  updateMessageTemplate,
} from "../db.js";
import { isAnswerError } from "../lib/httpErrors.js";
import {
  GUEST_MESSAGES_PER_HOUR,
  MESSAGE_EMAIL_DELAY_MINUTES,
  MESSAGE_MAX,
  MESSAGES_SHOWN,
  messageSideOf,
  previewOf,
  readMessageBody,
  readMessageIds,
  readSavedReply,
  SAVED_REPLIES_MAX,
  SAVED_REPLY_TITLE_MAX,
} from "../lib/messages.js";
import { errorForLog } from "../lib/redact.js";
import { deliverEmailsSoon } from "../services/afterAnswering.js";
import { authenticate, requireRole } from "../services/auth.js";
import { bookingFor } from "../services/bookings.js";
import { providers } from "../services/providers.js";
import { sendTooMany, villaIdParam } from "../services/requests.js";

const router = express.Router();
router.param("villaId", villaIdParam);

// ───────────── Booking messages (PLAN P4-4) ─────────────

const messageView = (row) => ({ id: row.id, from: row.sender, body: row.body, createdAt: row.created_at, readAt: row.read_at });

// The booking `id` from the path and the side the caller writes as in its
// conversation ("guest" for its guest, "host" for a host or admin account).
// Anyone else is answered 403, as for the booking itself (bookingFor).
// Returns { booking, side }, or null after answering.
const conversationFor = async (req, res) => {
  const booking = await bookingFor(req, res, { hostToo: true });
  return booking ? { booking, side: messageSideOf(req.user, booking) } : null;
};

// A message's email is due MESSAGE_EMAIL_DELAY_MINUTES after it: look then
// (the email-delivery job sends it otherwise, if this server stops first).
const deliverEmailsLater = () => {
  const timer = setTimeout(deliverEmailsSoon, MESSAGE_EMAIL_DELAY_MINUTES * 60_000 + 5_000);
  timer.unref?.();
};

// The booking's conversation, oldest first. `you`: the caller's side. A
// conversation longer than it shows reads what it cannot show, older than
// what it showed (#176); if that fails, the conversation is still shown.
router.get("/api/bookings/:id/messages", authenticate, async (req, res) => {
  try {
    const conversation = await conversationFor(req, res);
    if (!conversation) return;
    const messages = await getBookingMessages(conversation.booking.id);
    if (messages.length >= MESSAGES_SHOWN) {
      await markUnshownMessagesRead(conversation.booking.id, conversation.side, messages[0].id).catch((error) => {
        console.error("Failed to mark unshown messages read:", errorForLog(error));
      });
    }
    res.json({ messages: messages.map(messageView), you: conversation.side, maxLength: MESSAGE_MAX });
  } catch (error) {
    console.error("Failed to read messages:", errorForLog(error));
    res.status(500).json({ error: "Failed to load the messages" });
  }
});

// { body } adds a message from the caller's side. The other side is emailed
// a few minutes later unless they read it first (lib/emailOutbox.js).
router.post("/api/bookings/:id/messages", authenticate, async (req, res) => {
  try {
    const conversation = await conversationFor(req, res);
    if (!conversation) return;
    const body = readMessageBody(req.body?.body);
    if (body === null) return res.status(400).json({ error: `A message must be 1 to ${MESSAGE_MAX} characters` });
    if (conversation.side === "guest") {
      const slot = await takeRateLimitSlot({
        bucket: "message-guest",
        subject: String(req.user.id),
        limit: GUEST_MESSAGES_PER_HOUR,
        windowMinutes: 60,
      });
      if (!slot.allowed) {
        return sendTooMany(res, slot.retryAfterSeconds, {
          error: "You have sent too many messages in the last hour. Please try again later.",
          code: "TOO_MANY_MESSAGES",
        });
      }
    }
    const message = await addBookingMessage({
      bookingId: conversation.booking.id,
      sender: conversation.side,
      senderId: req.user.id,
      body,
      emailInMinutes: MESSAGE_EMAIL_DELAY_MINUTES,
    });
    res.status(201).json({ message: messageView(message) });
    if (providers.mailer) deliverEmailsLater();
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Failed to send a message:", errorForLog(error));
    res.status(500).json({ error: "Failed to send the message" });
  }
});

// { ids }: the messages the caller was shown on screen; those the other side
// wrote are read (and their email is not needed).
router.post("/api/bookings/:id/messages/read", authenticate, async (req, res) => {
  try {
    const conversation = await conversationFor(req, res);
    if (!conversation) return;
    const ids = readMessageIds(req.body?.ids);
    if (!ids) return res.status(400).json({ error: "ids must be a list of message ids" });
    res.json({ marked: await markBookingMessagesRead(conversation.booking.id, conversation.side, ids) });
  } catch (error) {
    console.error("Failed to mark messages read:", errorForLog(error));
    res.status(500).json({ error: "Failed to mark the messages read" });
  }
});

// The host's inbox: each booking with messages, unread guest messages first.
// The guest's name and address are shown to the host only (invariant 10).
router.get("/api/messages/inbox", authenticate, requireRole("host", "admin"), async (req, res) => {
  try {
    const rows = await getMessageInbox();
    const villaNames = {};
    for (const villaId of new Set(rows.map((row) => row.villa_id))) {
      const config = await getVillaConfig(villaId);
      villaNames[villaId] = typeof config?.name === "string" && config.name.trim() ? config.name.trim() : villaId;
    }
    const conversations = rows.map((row) => ({
      bookingId: row.booking_id,
      bookingNumber: row.booking_number,
      villaId: row.villa_id,
      villaName: villaNames[row.villa_id],
      checkInDate: row.check_in_date,
      checkOutDate: row.check_out_date,
      bookingStatus: row.booking_status,
      guestName: row.guest_name,
      guestEmail: row.guest_email,
      lastMessage: { from: row.last_sender, body: previewOf(row.last_body), createdAt: row.last_at },
      unread: row.unread,
      total: row.total,
    }));
    res.json({ conversations, unread: conversations.reduce((sum, c) => sum + c.unread, 0) });
  } catch (error) {
    console.error("Failed to read the inbox:", errorForLog(error));
    res.status(500).json({ error: "Failed to load the messages" });
  }
});

// The host's saved replies (check-in, Wi-Fi, airport pickup, ...): put into
// a reply on the booking page and edited before sending.
const savedReplyView = (row) => ({ id: row.id, title: row.title, body: row.body, updatedAt: row.updated_at });
const savedReplyIdOf = (req) => (/^\d{1,15}$/.test(req.params.id) ? Number(req.params.id) : 0);
const SAVED_REPLY_INVALID = `A saved reply needs a title of 1 to ${SAVED_REPLY_TITLE_MAX} characters on one line and a message of 1 to ${MESSAGE_MAX} characters`;

router.get("/api/message-templates", authenticate, requireRole("host", "admin"), async (req, res) => {
  try {
    res.json({
      templates: (await getMessageTemplates()).map(savedReplyView),
      titleMax: SAVED_REPLY_TITLE_MAX,
      bodyMax: MESSAGE_MAX,
      max: SAVED_REPLIES_MAX,
    });
  } catch (error) {
    console.error("Failed to read saved replies:", errorForLog(error));
    res.status(500).json({ error: "Failed to load the saved replies" });
  }
});

router.post("/api/message-templates", authenticate, requireRole("host", "admin"), async (req, res) => {
  const reply = readSavedReply(req.body);
  if (!reply) return res.status(400).json({ error: SAVED_REPLY_INVALID });
  try {
    const saved = await addMessageTemplate(reply, SAVED_REPLIES_MAX);
    if (!saved) return res.status(409).json({ error: `You can keep up to ${SAVED_REPLIES_MAX} saved replies. Delete one first.` });
    res.status(201).json({ template: savedReplyView(saved) });
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Failed to add a saved reply:", errorForLog(error));
    res.status(500).json({ error: "Failed to save the reply" });
  }
});

router.put("/api/message-templates/:id", authenticate, requireRole("host", "admin"), async (req, res) => {
  const id = savedReplyIdOf(req);
  if (!id) return res.status(400).json({ error: "Invalid saved reply id" });
  const reply = readSavedReply(req.body);
  if (!reply) return res.status(400).json({ error: SAVED_REPLY_INVALID });
  try {
    const saved = await updateMessageTemplate(id, reply);
    if (!saved) return res.status(404).json({ error: "There is no saved reply with that id" });
    res.json({ template: savedReplyView(saved) });
  } catch (error) {
    console.error("Failed to change a saved reply:", errorForLog(error));
    res.status(500).json({ error: "Failed to save the reply" });
  }
});

router.delete("/api/message-templates/:id", authenticate, requireRole("host", "admin"), async (req, res) => {
  const id = savedReplyIdOf(req);
  if (!id) return res.status(400).json({ error: "Invalid saved reply id" });
  try {
    if (!(await deleteMessageTemplate(id))) return res.status(404).json({ error: "There is no saved reply with that id" });
    res.json({ deleted: true });
  } catch (error) {
    console.error("Failed to delete a saved reply:", errorForLog(error));
    res.status(500).json({ error: "Failed to delete the reply" });
  }
});

export default router;
