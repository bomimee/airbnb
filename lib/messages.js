// Messages between a booking's guest and the host (PLAN P4-4): what a message
// and a saved reply may be, and who writes as which side. Pure; server.js and
// db.js do the rest.

// Characters, as the database counts them (char_length): a code point each.
export const MESSAGE_MAX = 2000;
export const SAVED_REPLY_TITLE_MAX = 80;
export const SAVED_REPLIES_MAX = 50;
// A new message is emailed to the other side this long after it was sent,
// unless they read it first: two people writing back and forth on the site
// are not emailed every line, and messages in a row are one email.
export const MESSAGE_EMAIL_DELAY_MINUTES = 5;
// ...but a first unread message waits no longer than this for the ones after
// it: someone writing every few minutes still reaches the other side.
export const MESSAGE_EMAIL_MAX_WAIT_MINUTES = 15;
// A conversation shows its last this many messages (db.js getBookingMessages).
export const MESSAGES_SHOWN = 500;
// A reader marks at most this many messages read at once (the ones shown).
export const READ_IDS_MAX = MESSAGES_SHOWN;
// A guest account sends at most this many messages an hour (each one may
// email the hosts). The hosts' replies are not limited.
export const GUEST_MESSAGES_PER_HOUR = 30;
// The inbox shows this much of each conversation's last message.
export const MESSAGE_PREVIEW_LENGTH = 140;

export const characters = (text) => [...text].length;

// Control characters other than tab and newline (NUL cannot even be stored).
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

// Text as typed: \r\n and \r become \n, control characters go, and the ends
// are trimmed. Null when it is not a string, or is far longer than
// `maxCharacters` before any work on it (a character is at most two UTF-16
// units; the rest is room for spaces trimmed off): a huge body is refused at
// once instead of being taken apart.
export const cleanText = (value, maxCharacters) => {
  if (typeof value !== "string" || value.length > maxCharacters * 4) return null;
  return value.replace(/\r\n?/g, "\n").replace(CONTROL, "").trim();
};

// A message body, or null when it is not 1 to MESSAGE_MAX characters of text.
export const readMessageBody = (value) => {
  const body = cleanText(value, MESSAGE_MAX);
  if (body === null) return null;
  const length = characters(body);
  return length >= 1 && length <= MESSAGE_MAX ? body : null;
};

// A saved reply { title, body }, or null when the title is not 1 to
// SAVED_REPLY_TITLE_MAX characters on one line or the body is not a message.
export const readSavedReply = (value) => {
  if (!value || typeof value !== "object") return null;
  const title = cleanText(value.title, SAVED_REPLY_TITLE_MAX);
  const body = readMessageBody(value.body);
  if (title === null || body === null || title.includes("\n")) return null;
  const length = characters(title);
  return length >= 1 && length <= SAVED_REPLY_TITLE_MAX ? { title, body } : null;
};

// The side `user` writes as in `booking`'s conversation: "guest" for its
// guest, "host" for a host or admin account, null for anyone else.
export const messageSideOf = (user, booking) => {
  if (Number(booking.guest_id) === Number(user.id)) return "guest";
  return ["host", "admin"].includes(user.role) ? "host" : null;
};

// The message ids a reader was shown and now marks read: 1 to READ_IDS_MAX
// positive whole numbers, each once. Null when they are not.
export const readMessageIds = (value) => {
  if (!Array.isArray(value) || value.length < 1 || value.length > READ_IDS_MAX) return null;
  if (!value.every((id) => Number.isSafeInteger(id) && id >= 1)) return null;
  return [...new Set(value)];
};

// The start of a message, for a list: its first MESSAGE_PREVIEW_LENGTH
// characters, and "…" when there is more.
export const previewOf = (body) =>
  characters(body) <= MESSAGE_PREVIEW_LENGTH ? body : `${[...body].slice(0, MESSAGE_PREVIEW_LENGTH).join("")}…`;

// What the guest's booking list and payment page say about the host's
// messages they have not read (PLAN #92); null when there are none.
export const newMessagesNote = (count) =>
  Number.isSafeInteger(count) && count > 0 ? `${count} new message${count === 1 ? "" : "s"} from the host` : null;
