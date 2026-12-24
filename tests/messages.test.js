// PLAN P4-4: messages between a booking's guest and the host. Only the two
// sides of a booking read or write its conversation (others 403); a new
// message emails the other side a few minutes later through the outbox
// (PLAN P4-3), unless it was read by then. Hosts keep saved replies. With the
// fake mailer: no test sends an email.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";
import { createFakeMailer } from "../lib/mailer/fake.js";
import {
  GUEST_MESSAGES_PER_HOUR,
  MESSAGE_EMAIL_DELAY_MINUTES,
  MESSAGE_EMAIL_MAX_WAIT_MINUTES,
  MESSAGE_MAX,
  SAVED_REPLIES_MAX,
  newMessagesNote,
  readMessageBody,
  readMessageIds,
  readSavedReply,
} from "../lib/messages.js";

let env;
let server;
let outbox;
let mailer;
let host;
let secondHost;
let admin;
let guest;
let stranger;
let villaId;
let bookingId;
let bookingNumber;

const FRONTEND = "http://localhost:5173";

before(async () => {
  env = await startTestEnv();
  server = await import("../server.js");
  outbox = await import("../lib/emailOutbox.js");
  host = await env.createUser({ role: "host" });
  secondHost = await env.createUser({ role: "host" });
  admin = await env.createUser({ role: "admin" });
  mailer = createFakeMailer();
  server.setMailer(mailer);
});
after(async () => {
  server?.setMailer(null);
  await env?.stop();
});
beforeEach(async () => {
  server.setMailer(mailer);
  guest = await env.createUser({ name: "Ana Guest" });
  stranger = await env.createUser();
  villaId = await env.seedVilla();
  bookingId = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(10), checkOut: daysFromNow(12) });
  bookingNumber = (await rows("SELECT booking_number FROM bookings WHERE id = $1", [bookingId]))[0].booking_number;
  // Each test reads only its own emails (not the sign-up confirmations).
  mailer.sent.length = 0;
});

const rows = async (sql, params) => (await env.pool.query(sql, params)).rows;
const thread = (who, id = bookingId) => env.api(`/api/bookings/${id}/messages`, { token: who?.token });
const send = (who, body, id = bookingId) =>
  env.api(`/api/bookings/${id}/messages`, { method: "POST", token: who?.token, body: { body } });
const markRead = (who, ids, id = bookingId) =>
  env.api(`/api/bookings/${id}/messages/read`, { method: "POST", token: who?.token, body: { ids } });
const inbox = (who) => env.api("/api/messages/inbox", { token: who?.token });
const outboxOf = (id = bookingId) => rows("SELECT * FROM email_outbox WHERE booking_id = $1 ORDER BY id", [id]);
const makeDue = (id = bookingId) =>
  env.pool.query("UPDATE email_outbox SET next_attempt_at = NOW() - INTERVAL '1 second' WHERE booking_id = $1 AND status = 'pending'", [id]);
const deliver = () => outbox.deliverDueEmails({ mailer, frontendOrigin: FRONTEND });
const mailTo = (address) => mailer.sent.filter((mail) => mail.to === address);
const sent = async (who, body) => {
  const res = await send(who, body);
  assert.equal(res.status, 201, res.text);
  return res.json.message;
};

test("a message is 1 to 2000 characters of text: trimmed, line ends made \\n, control characters dropped", () => {
  assert.equal(MESSAGE_MAX, 2000);
  assert.equal(readMessageBody("  Hello!\r\nWhat time?  "), "Hello!\nWhat time?");
  assert.equal(readMessageBody("a\u0000b\u0007c\td"), "abc\td");
  assert.equal(readMessageBody("😀".repeat(2000)), "😀".repeat(2000), "counted in characters, as the database does");
  for (const bad of ["", "   \n ", "\u0000", "x".repeat(2001), 42, null, undefined, ["hi"]]) {
    assert.equal(readMessageBody(bad), null, JSON.stringify(bad));
  }
  const started = Date.now();
  assert.equal(readMessageBody("x".repeat(50_000_000)), null);
  assert.ok(Date.now() - started < 200, "a huge body is refused before it is taken apart");
  assert.deepEqual(readMessageIds([3, 1, 3]), [3, 1]);
  for (const bad of [[], ["1"], [0], [-1], [1.5], Array.from({ length: 501 }, (_, i) => i + 1), 7, null]) {
    assert.equal(readMessageIds(bad), null, JSON.stringify(bad).slice(0, 40));
  }
  assert.deepEqual(readSavedReply({ title: "  체크인 방법 ", body: " Door code: 1234\r\n" }), { title: "체크인 방법", body: "Door code: 1234" });
  for (const bad of [{ title: "", body: "x" }, { title: "x".repeat(81), body: "x" }, { title: "x", body: "" }, { title: "x", body: "y".repeat(2001) }, {}, null]) {
    assert.equal(readSavedReply(bad), null, JSON.stringify(bad));
  }
});

test("only the booking's guest and the hosts read and write its conversation: others 403, signed out 401", async () => {
  const empty = await thread(guest);
  assert.equal(empty.status, 200, empty.text);
  assert.deepEqual(empty.json, { messages: [], you: "guest", maxLength: 2000 });
  assert.equal((await thread(host)).json.you, "host");
  assert.equal((await thread(admin)).json.you, "host");

  assert.equal((await thread(stranger)).status, 403);
  assert.equal((await thread(null)).status, 401);
  assert.equal((await thread(guest, 99999999)).status, 404);
  assert.equal((await thread(guest, "abc")).status, 400);
  assert.equal((await send(stranger, "Hi there")).status, 403);
  assert.equal((await send(null, "Hi there")).status, 401);
  assert.equal((await markRead(stranger, [1])).status, 403);
  assert.deepEqual(await rows("SELECT * FROM booking_messages WHERE booking_id = $1", [bookingId]), []);

  const first = await sent(guest, "  Hello!\r\nWhat time can we check in?  ");
  assert.equal(first.body, "Hello!\nWhat time can we check in?");
  assert.equal(first.from, "guest");
  assert.equal(first.readAt, null);
  await sent(host, "From 3 PM.");
  await sent(admin, "And check-out is by 11 AM.");

  const seen = await thread(guest);
  assert.deepEqual(
    seen.json.messages.map((m) => [m.from, m.body]),
    [
      ["guest", "Hello!\nWhat time can we check in?"],
      ["host", "From 3 PM."],
      ["host", "And check-out is by 11 AM."],
    ],
  );
  assert.ok(seen.json.messages.every((m) => typeof m.id === "number" && m.createdAt));
  assert.ok(!JSON.stringify(seen.json).includes(host.email) && !JSON.stringify(seen.json).includes("sender_id"), "no host account details");
  const stored = await rows("SELECT sender, sender_id FROM booking_messages WHERE booking_id = $1 ORDER BY id", [bookingId]);
  assert.deepEqual(stored.map((r) => [r.sender, Number(r.sender_id)]), [["guest", guest.id], ["host", host.id], ["host", admin.id]]);

  // Another guest's own booking does not show this one's messages.
  const theirs = await env.seedBooking({ villaId: await env.seedVilla(), guestId: stranger.id, checkIn: daysFromNow(20), checkOut: daysFromNow(21) });
  assert.deepEqual((await thread(stranger, theirs)).json.messages, []);
});

test("a message that is not 1 to 2000 characters is refused, and nothing is saved", async () => {
  for (const body of ["", "   ", "\u0000\u0007", "x".repeat(2001), 12, null]) {
    const res = await send(guest, body);
    assert.equal(res.status, 400, `${JSON.stringify(body)}: ${res.text}`);
  }
  assert.equal((await env.api(`/api/bookings/${bookingId}/messages`, { method: "POST", token: guest.token, body: {} })).status, 400);
  assert.equal((await send(guest, "x".repeat(1_000_000))).status, 400, "a huge body");
  assert.deepEqual(await rows("SELECT * FROM booking_messages WHERE booking_id = $1", [bookingId]), []);
  assert.equal((await sent(guest, "é".repeat(2000))).body.length, 2000);
});

test("each side marks read only the other side's messages it was shown, in this booking", async () => {
  const g1 = await sent(guest, "One");
  const g2 = await sent(guest, "Two");
  const h1 = await sent(host, "Reply");

  const byGuest = await markRead(guest, [g1.id, g2.id, h1.id]);
  assert.equal(byGuest.status, 200, byGuest.text);
  assert.equal(byGuest.json.marked, 1, "the host's message only, not the guest's own");
  const byHost = await markRead(host, [g1.id]);
  assert.equal(byHost.json.marked, 1, "only the one the host was shown");
  const readAt = Object.fromEntries((await thread(admin)).json.messages.map((m) => [m.id, m.readAt]));
  assert.ok(readAt[g1.id] && readAt[h1.id]);
  assert.equal(readAt[g2.id], null);
  assert.equal((await markRead(host, [g1.id])).json.marked, 0, "already read");
  for (const ids of ["x", [], [-1], [1.5], null, g2.id]) assert.equal((await markRead(host, ids)).status, 400, JSON.stringify(ids));

  // Another booking's messages are not marked from this one.
  const theirs = await env.seedBooking({ villaId: await env.seedVilla(), guestId: stranger.id, checkIn: daysFromNow(40), checkOut: daysFromNow(41) });
  const other = await env.api(`/api/bookings/${theirs}/messages`, { method: "POST", token: stranger.token, body: { body: "Hi" } });
  assert.equal((await markRead(host, [other.json.message.id])).json.marked, 0);
  assert.equal((await thread(host, theirs)).json.messages[0].readAt, null);
});

test("the host's inbox lists each conversation with its last message and unread guest messages, unread first", async () => {
  const otherGuest = await env.createUser({ name: "Ben Guest" });
  const other = await env.seedBooking({ villaId: await env.seedVilla(), guestId: otherGuest.id, checkIn: daysFromNow(30), checkOut: daysFromNow(33) });
  await env.api(`/api/bookings/${other}/messages`, { method: "POST", token: host.token, body: { body: "Welcome!" } });
  const answer = await env.api(`/api/bookings/${other}/messages`, { method: "POST", token: otherGuest.token, body: { body: "Thank you" } });
  await env.api(`/api/bookings/${other}/messages/read`, { method: "POST", token: host.token, body: { ids: [answer.json.message.id] } });
  await sent(guest, "Is there parking?");
  await sent(guest, `Also: ${"a".repeat(200)}`);

  const res = await inbox(host);
  assert.equal(res.status, 200, res.text);
  const mine = res.json.conversations.filter((c) => [bookingId, other].includes(c.bookingId));
  assert.deepEqual(
    mine.map((c) => [c.bookingId, c.unread, c.total, c.lastMessage.from, c.guestName]),
    [
      [bookingId, 2, 2, "guest", "Ana Guest"],
      [other, 0, 2, "guest", "Ben Guest"],
    ],
  );
  const [conversation] = mine;
  assert.equal(conversation.bookingNumber, bookingNumber);
  assert.equal(conversation.villaName, `Villa ${villaId}`);
  assert.equal(conversation.checkInDate, daysFromNow(10));
  assert.equal(conversation.lastMessage.body, `Also: ${"a".repeat(134)}…`, "a preview of 140 characters");
  const firstRead = res.json.conversations.findIndex((c) => c.unread === 0);
  assert.ok(firstRead === -1 || res.json.conversations.slice(firstRead).every((c) => c.unread === 0), "unread first");
  assert.ok(res.json.unread >= 2);

  assert.equal((await inbox(admin)).status, 200);
  assert.equal((await inbox(guest)).status, 403);
  assert.equal((await inbox(null)).status, 401);
});

test("the guest's own booking list counts the host's messages they have not read, per booking (#92)", async () => {
  const other = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(20), checkOut: daysFromNow(22) });
  const someoneElses = await env.seedBooking({ villaId, guestId: stranger.id, checkIn: daysFromNow(30), checkOut: daysFromNow(32) });
  const unreadOf = async (who = guest) => {
    const res = await env.api("/api/bookings/me", { token: who.token });
    assert.equal(res.status, 200, res.text);
    return Object.fromEntries(res.json.bookings.map((booking) => [booking.id, booking.unread_messages]));
  };
  assert.deepEqual(await unreadOf(), { [bookingId]: 0, [other]: 0 });
  const first = (await send(host, "Welcome!")).json.message;
  assert.equal((await send(admin, "Airport pickup is at 3pm.")).status, 201, "an admin writes as the host");
  assert.equal((await send(guest, "Thank you")).status, 201, "the guest's own: not counted");
  assert.equal((await send(host, "For the other stay", other)).status, 201);
  assert.equal((await send(host, "Not yours", someoneElses)).status, 201);
  assert.deepEqual(await unreadOf(), { [bookingId]: 2, [other]: 1 });
  assert.deepEqual(await unreadOf(stranger), { [someoneElses]: 1 });
  // Read on the booking page: the count goes down; the host reading the
  // guest's message changes nothing here.
  assert.equal((await markRead(guest, [first.id])).status, 200);
  const guestsOwn = (await thread(host)).json.messages.find((message) => message.from === "guest");
  assert.equal((await markRead(host, [guestsOwn.id])).status, 200);
  assert.deepEqual(await unreadOf(), { [bookingId]: 1, [other]: 1 });
  // The hosts' list does not carry it: their count is the inbox's.
  const hostList = await env.api("/api/bookings", { token: host.token });
  assert.equal(hostList.status, 200);
  assert.ok(hostList.json.bookings.every((booking) => !("unread_messages" in booking)));
});

test("opening a conversation longer than the screen shows reads the other side's messages it can never show, and nothing else (#176)", async () => {
  const otherBooking = await env.seedBooking({ villaId, guestId: stranger.id, checkIn: daysFromNow(50), checkOut: daysFromNow(52) });
  const say = (booking, sender, body, read = false) =>
    rows(
      `INSERT INTO booking_messages (booking_id, sender, sender_id, body, read_at)
       VALUES ($1, $2, $3, $4, CASE WHEN $5 THEN NOW() END) RETURNING id`,
      [booking, sender, sender === "guest" ? guest.id : null, body, read],
    );
  await say(otherBooking, "host", "Another stay's, older");
  await say(bookingId, "host", "Old one");
  await say(bookingId, "host", "Old two");
  await say(bookingId, "guest", "Old question");
  // The 500 the screen shows: the host's first, the guest's, read, then the
  // host's newest. Another stay's conversation goes on after.
  await say(bookingId, "host", "Edge");
  await env.pool.query(
    `INSERT INTO booking_messages (booking_id, sender, sender_id, body, read_at)
     SELECT $1, 'guest', $2, 'Message ' || g, NOW() FROM generate_series(1, 498) g`,
    [bookingId, guest.id],
  );
  const [newest] = await say(bookingId, "host", "Newest");
  await say(otherBooking, "host", "Another stay's, newer");
  const unreadBy = async (sender, booking = bookingId) =>
    (await rows("SELECT body FROM booking_messages WHERE booking_id = $1 AND sender = $2 AND read_at IS NULL ORDER BY id", [booking, sender])).map(
      (row) => row.body,
    );
  const guestCount = async () =>
    (await env.api("/api/bookings/me", { token: guest.token })).json.bookings.find((booking) => booking.id === bookingId).unread_messages;
  assert.equal(await guestCount(), 4);
  assert.equal((await thread(stranger)).status, 403);
  assert.deepEqual(await unreadBy("host"), ["Old one", "Old two", "Edge", "Newest"], "someone else's look reads nothing");
  assert.deepEqual(await unreadBy("guest"), ["Old question"]);

  const opened = await thread(guest);
  assert.equal(opened.status, 200, opened.text);
  assert.equal(opened.json.messages.length, 500);
  assert.equal(opened.json.messages.at(-1).id, newest.id);
  assert.equal(opened.json.messages[0].body, "Edge");
  assert.ok(!opened.json.messages.some((message) => message.body.startsWith("Old")), "older than the screen");
  assert.deepEqual(await unreadBy("host"), ["Edge", "Newest"], "those on the screen wait until they are in front of the guest");
  assert.deepEqual(await unreadBy("guest"), ["Old question"], "the guest's own stays as it was");
  assert.equal(await guestCount(), 2);
  assert.deepEqual(await unreadBy("host", otherBooking), ["Another stay's, older", "Another stay's, newer"], "another booking's stay unread");

  const conversation = async () => (await inbox(host)).json.conversations.find((c) => c.bookingId === bookingId);
  assert.equal((await conversation()).unread, 1);
  assert.equal((await thread(host)).status, 200);
  assert.deepEqual(await unreadBy("guest"), []);
  assert.equal((await conversation()).unread, 0);
  assert.deepEqual(await unreadBy("host"), ["Edge", "Newest"], "the host's look reads only the guest's");

  // Marking them is not worth failing to show the conversation: a test-only
  // trigger refuses every update of the messages.
  const logged = [];
  const errors = console.error;
  try {
    await env.pool.query("CREATE FUNCTION test_176_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$");
    await env.pool.query("CREATE TRIGGER test_176_refuse BEFORE UPDATE ON booking_messages FOR EACH STATEMENT EXECUTE FUNCTION test_176_refuse()");
    console.error = (...args) => logged.push(args.join(" "));
    const shown = await thread(guest);
    assert.equal(shown.status, 200, shown.text);
    assert.equal(shown.json.messages.length, 500);
  } finally {
    console.error = errors;
    await env.pool.query("DROP TRIGGER IF EXISTS test_176_refuse ON booking_messages; DROP FUNCTION IF EXISTS test_176_refuse()");
  }
  assert.ok(logged.some((line) => line.startsWith("Failed to mark unshown messages read:")), logged.join("\n"));
});

test("newMessagesNote: what the guest's screens say about unread messages from the host (#92)", () => {
  assert.equal(newMessagesNote(0), null);
  assert.equal(newMessagesNote(undefined), null);
  assert.equal(newMessagesNote(-1), null);
  assert.equal(newMessagesNote("2"), null, "a count, not text");
  assert.equal(newMessagesNote(1), "1 new message from the host");
  assert.equal(newMessagesNote(3), "3 new messages from the host");
});

test("a guest's message emails each host account (not an admin) a few minutes later, unless a host read it first", async () => {
  const before = Date.now();
  await sent(guest, "Can we <b>arrive</b> early?");
  const queued = await outboxOf();
  assert.deepEqual(queued.map((row) => [row.kind, row.recipient]).sort(), [
    ["message_to_host", host.email],
    ["message_to_host", secondHost.email],
  ].sort());
  for (const row of queued) {
    const wait = (new Date(row.next_attempt_at) - before) / 60000;
    assert.ok(wait > MESSAGE_EMAIL_DELAY_MINUTES - 0.5 && wait < MESSAGE_EMAIL_DELAY_MINUTES + 0.5, `due in ${wait} minutes`);
  }
  assert.equal(MESSAGE_EMAIL_DELAY_MINUTES, 5);
  await deliver();
  assert.equal(mailer.sent.length, 0, "not yet");

  await makeDue();
  await deliver();
  assert.equal(mailTo(admin.email).length, 0);
  const [mail] = mailTo(host.email);
  assert.equal(mail.subject, `New message from the guest of booking ${bookingNumber}`);
  assert.ok(mail.text.includes("Can we <b>arrive</b> early?"), mail.text);
  assert.ok(mail.text.includes(`Reply on the booking page: ${FRONTEND}/bookings/${bookingNumber}#messages`), mail.text);
  assert.ok(mail.html.includes("Can we &lt;b&gt;arrive&lt;/b&gt; early?") && !mail.html.includes("<b>arrive"));
  assert.ok(!mail.text.includes(guest.email) && !mail.text.includes("Ana Guest"), "no guest details");
  assert.equal(mailTo(secondHost.email).length, 1);

  const read = await sent(guest, "Thanks!");
  await markRead(host, [read.id]);
  await makeDue();
  assert.deepEqual(await deliver(), { sent: 0, retrying: 0, failed: 0, notNeeded: 2 });
  const later = (await outboxOf()).slice(2);
  assert.deepEqual(later.map((row) => [row.status, row.last_error]), [
    ["skipped", "the message was read"],
    ["skipped", "the message was read"],
  ]);
});

test("a host's replies email the guest once for messages in a row, and an admin's reply as the host's", async () => {
  await sent(host, "Check-in is from 3 PM.");
  await sent(admin, "Wi-Fi: Sentilow / sunset2027");
  const queued = await outboxOf();
  assert.deepEqual(queued.map((row) => [row.kind, row.recipient]), [
    ["message_to_guest", guest.email],
    ["message_to_guest", guest.email],
  ]);
  await makeDue();
  assert.deepEqual(await deliver(), { sent: 1, retrying: 0, failed: 0, notNeeded: 1 });
  const [first, second] = await outboxOf();
  assert.deepEqual([first.status, first.last_error], ["skipped", "a later email covers it"]);
  assert.equal(second.status, "sent");
  const [mail] = mailTo(guest.email);
  assert.equal(mail.subject, `New message from your host about booking ${bookingNumber}`);
  const one = mail.text.indexOf("Check-in is from 3 PM.");
  const two = mail.text.indexOf("Wi-Fi: Sentilow / sunset2027");
  assert.ok(one > 0 && two > one, mail.text);
  assert.ok(mail.text.includes("2 messages"), mail.text);
  assert.ok(mail.text.includes(`Reply on your booking page: ${FRONTEND}/bookings/${bookingNumber}#messages`), mail.text);
  assert.equal(mailTo(host.email).length + mailTo(admin.email).length, 0, "the hosts are not emailed their own replies");

  // One the guest read before its time: no email.
  const seen = await sent(host, "See you soon!");
  await markRead(guest, [seen.id]);
  await makeDue();
  assert.deepEqual(await deliver(), { sent: 0, retrying: 0, failed: 0, notNeeded: 1 });
  assert.equal((await outboxOf()).at(-1).last_error, "the message was read");
});

test("a later email holds an earlier one back only while it is waiting for its first try, and never past the longest wait", async () => {
  const rowOf = async (messageId) => (await rows("SELECT * FROM email_outbox WHERE (details->>'messageId')::bigint = $1 AND recipient = $2", [messageId, host.email]))[0];
  const dueNow = (messageId) =>
    env.pool.query("UPDATE email_outbox SET next_attempt_at = NOW() - INTERVAL '1 second' WHERE (details->>'messageId')::bigint = $1", [messageId]);

  // A later one waiting out a failed try (a mail provider outage) does not.
  const a = await sent(guest, "First");
  const b = await sent(guest, "Second");
  await env.pool.query(
    "UPDATE email_outbox SET attempts = 1, last_error = 'down', next_attempt_at = NOW() + INTERVAL '60 minutes' WHERE (details->>'messageId')::bigint = $1",
    [b.id],
  );
  await dueNow(a.id);
  await deliver();
  assert.equal((await rowOf(a.id)).status, "sent");
  assert.ok(mailTo(host.email).at(-1).text.includes("First"));

  // Nor a failed one.
  const c = await sent(guest, "Third");
  const d = await sent(guest, "Fourth");
  await env.pool.query("UPDATE email_outbox SET status = 'failed', attempts = 6 WHERE (details->>'messageId')::bigint = $1", [d.id]);
  await dueNow(c.id);
  await deliver();
  assert.equal((await rowOf(c.id)).status, "sent");

  // One about to go out does, until the first unread message has waited
  // MESSAGE_EMAIL_MAX_WAIT_MINUTES: then this one goes now.
  assert.equal(MESSAGE_EMAIL_MAX_WAIT_MINUTES, 15);
  await markRead(host, [a.id, b.id, c.id, d.id]);
  const e = await sent(guest, "Fifth");
  const f = await sent(guest, "Sixth");
  await dueNow(e.id);
  await deliver();
  assert.deepEqual([(await rowOf(e.id)).status, (await rowOf(e.id)).last_error], ["skipped", "a later email covers it"]);
  const g = await sent(guest, "Seventh");
  // "Fifth", the first unread one, was sent 16 minutes ago.
  await env.pool.query("UPDATE booking_messages SET created_at = NOW() - INTERVAL '16 minutes' WHERE id = $1", [e.id]);
  await dueNow(f.id);
  mailer.sent.length = 0;
  await deliver();
  assert.equal((await rowOf(f.id)).status, "sent", "the guest has waited long enough");
  const [mail] = mailTo(host.email);
  assert.ok(mail.text.includes("Fifth") && mail.text.includes("Sixth") && !mail.text.includes("Seventh"), mail.text);
  assert.equal((await rowOf(g.id)).status, "pending", "the next one still goes");
});

test("an earlier message left unread is still emailed when only a later one was read", async () => {
  // The reader marks only the messages it was shown: one committed after the
  // thread was read stays unread though a later one was marked.
  await sent(guest, "Is there parking?");
  const second = await sent(guest, "Also, could we have a crib?");
  await markRead(host, [second.id]);
  await makeDue();
  assert.deepEqual(await deliver(), { sent: 2, retrying: 0, failed: 0, notNeeded: 2 });
  for (const address of [host.email, secondHost.email]) {
    const [mail] = mailTo(address);
    assert.ok(mail.text.includes("Is there parking?") && !mail.text.includes("a crib"), mail.text);
  }
});

test("after an email went out, the next messages in a row are emailed once, telling only of them", async () => {
  const dueNow = (messageId) =>
    env.pool.query("UPDATE email_outbox SET next_attempt_at = NOW() - INTERVAL '1 second' WHERE (details->>'messageId')::bigint = $1", [messageId]);
  const first = await sent(host, "Your booking is all set.");
  await makeDue();
  await deliver();
  assert.equal(mailTo(guest.email).length, 1);

  // The guest reads the emails, not the site: the first message stays
  // unread. Hours later the host sends three in a row.
  await env.pool.query("UPDATE booking_messages SET created_at = NOW() - INTERVAL '4 hours' WHERE id = $1", [first.id]);
  mailer.sent.length = 0;
  await sent(host, "Check-in is from 3 PM.");
  await sent(host, "Wi-Fi: Sentilow / sunset2027");
  await sent(host, "Airport pickup is 300k IDR.");
  await makeDue();
  assert.deepEqual(await deliver(), { sent: 1, retrying: 0, failed: 0, notNeeded: 2 });
  const [mail] = mailTo(guest.email);
  assert.ok(mail.text.includes("3 messages"), mail.text);
  assert.ok(mail.text.includes("Check-in") && mail.text.includes("Wi-Fi") && mail.text.includes("Airport pickup"), mail.text);
  assert.ok(!mail.text.includes("Your booking is all set."), "told already");

  // One waiting out a failed try is not sent again once a later email told of its message.
  const towels = await sent(host, "Towels are in the cupboard.");
  await env.pool.query(
    "UPDATE email_outbox SET attempts = 1, last_error = 'down', next_attempt_at = NOW() + INTERVAL '60 minutes' WHERE (details->>'messageId')::bigint = $1",
    [towels.id],
  );
  const pool = await sent(host, "The pool is cleaned on Mondays.");
  mailer.sent.length = 0;
  await dueNow(pool.id);
  await deliver();
  await dueNow(towels.id);
  await deliver();
  const told = mailTo(guest.email);
  assert.equal(told.length, 1);
  assert.ok(told[0].text.includes("Towels") && told[0].text.includes("Mondays"), told[0].text);
  const towelsRow = (await outboxOf()).find((row) => row.details.messageId === towels.id);
  assert.deepEqual([towelsRow.status, towelsRow.last_error], ["skipped", "a later email covers it"]);
});

test("a failed message email is listed for the host and sent again, drawn up afresh under a new key", async () => {
  const message = await sent(guest, "Is the pool heated?");
  await env.pool.query("UPDATE email_outbox SET status = 'failed', attempts = 6, last_error = 'down' WHERE booking_id = $1", [bookingId]);
  const listed = await env.api("/api/email-outbox/attention", { token: host.token });
  const mine = listed.json.emails.filter((email) => email.bookingId === bookingId);
  assert.deepEqual(mine.map((email) => [email.kind, email.toHost]), [["message_to_host", true], ["message_to_host", true]]);

  const row = (await outboxOf()).find((r) => r.recipient === host.email);
  const again = await env.api(`/api/email-outbox/${row.id}/retry`, { token: host.token, body: {} });
  assert.equal(again.status, 200, again.text);
  await server.mailSettled();
  const [mail] = mailTo(host.email);
  assert.ok(mail.text.includes("Is the pool heated?"));
  assert.equal(mail.idempotencyKey, `sentilow-email-${row.id}-r1`);
  assert.ok(message);
});

test("with email off a message is still saved and nothing is queued", async () => {
  server.setMailer(null);
  try {
    await sent(guest, "Hello?");
    await sent(host, "Hi!");
    assert.deepEqual(await outboxOf(), []);
    assert.equal((await thread(guest)).json.messages.length, 2);
  } finally {
    server.setMailer(mailer);
  }
});

test(`a guest may send ${30} messages an hour; the hosts are not limited`, async () => {
  assert.equal(GUEST_MESSAGES_PER_HOUR, 30);
  for (let i = 1; i <= GUEST_MESSAGES_PER_HOUR; i += 1) await sent(guest, `Message ${i}`);
  const refused = await send(guest, "One more");
  assert.equal(refused.status, 429, refused.text);
  assert.ok(Number(refused.headers.get("retry-after")) > 0);
  assert.match(refused.json.error, /too many messages/i);
  assert.equal((await thread(guest)).json.messages.length, GUEST_MESSAGES_PER_HOUR);
  for (let i = 0; i < 3; i += 1) await sent(host, `Reply ${i}`);
});

test("saved replies: the hosts add, edit and delete them; guests cannot", async () => {
  const call = (who, path = "", method = "GET", body) =>
    env.api(`/api/message-templates${path}`, { method, token: who?.token, body });
  const list = await call(host);
  assert.equal(list.status, 200, list.text);
  assert.deepEqual([list.json.titleMax, list.json.bodyMax, list.json.max], [80, 2000, SAVED_REPLIES_MAX]);

  const added = await call(host, "", "POST", { title: " 체크인 방법 ", body: "Check-in is from 3 PM.\r\nDoor code: 1234" });
  assert.equal(added.status, 201, added.text);
  const { id } = added.json.template;
  assert.deepEqual([added.json.template.title, added.json.template.body], ["체크인 방법", "Check-in is from 3 PM.\nDoor code: 1234"]);
  const edited = await call(admin, `/${id}`, "PUT", { title: "Check-in", body: "From 3 PM. Door code: 4321" });
  assert.equal(edited.status, 200, edited.text);
  assert.ok((await call(host)).json.templates.some((t) => t.id === id && t.title === "Check-in" && t.body === "From 3 PM. Door code: 4321"));

  for (const body of [{ title: "", body: "x" }, { title: "x".repeat(81), body: "x" }, { title: "x", body: "" }, { title: "x", body: "y".repeat(2001) }]) {
    assert.equal((await call(host, "", "POST", body)).status, 400, JSON.stringify(body).slice(0, 60));
    assert.equal((await call(host, `/${id}`, "PUT", body)).status, 400);
  }
  assert.equal((await call(guest)).status, 403);
  assert.equal((await call(guest, "", "POST", { title: "x", body: "y" })).status, 403);
  assert.equal((await call(guest, `/${id}`, "PUT", { title: "x", body: "y" })).status, 403);
  assert.equal((await call(guest, `/${id}`, "DELETE")).status, 403);
  assert.equal((await call(null)).status, 401);
  assert.equal((await call(host, "/abc", "PUT", { title: "x", body: "y" })).status, 400);
  assert.equal((await call(host, "/99999999", "PUT", { title: "x", body: "y" })).status, 404);
  assert.equal((await call(host, "/99999999", "DELETE")).status, 404);

  const removed = await call(host, `/${id}`, "DELETE");
  assert.equal(removed.status, 200, removed.text);
  assert.ok(!(await call(host)).json.templates.some((t) => t.id === id));

  // At most SAVED_REPLIES_MAX of them.
  const have = (await call(host)).json.templates.length;
  await env.pool.query(
    "INSERT INTO message_templates (title, body) SELECT 'Filler ' || n, 'Body' FROM generate_series(1, $1) AS n",
    [SAVED_REPLIES_MAX - have],
  );
  const full = await call(host, "", "POST", { title: "One too many", body: "x" });
  assert.equal(full.status, 409, full.text);
  await env.pool.query("DELETE FROM message_templates WHERE title LIKE 'Filler %'");
});
