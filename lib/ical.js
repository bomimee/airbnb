// iCalendar (RFC 5545) for channel sync (PLAN P1-7): reading another
// channel's feed into ranges of nights, and writing a villa's own feed.
// Pure functions: no network, no database.
//
// Nights follow the stay convention [start, end) (CLAUDE.md invariant 2). An
// all-day event (DTSTART;VALUE=DATE) already is one: DTEND is exclusive. An
// event with times is read in villa time and rounded toward blocking, with
// noon as the line (a stay's guest leaves in the morning, the next arrives in
// the afternoon): it takes the night of its start date, and the night before
// when it starts before noon; the night of its end date when it ends after
// noon. 14:00 on the 10th to 11:00 on the 12th is the nights of the 10th and
// 11th, like a stay; starting at 02:00 on the 10th adds the 9th, ending at
// 18:00 on the 12th adds the 12th.
// A blocked night too many costs a sale; one too few is a double booking.
import { Buffer } from "node:buffer";
import { createHash, createHmac } from "node:crypto";
import { addDays, addMonths, isDateString, nightsBetween, VILLA_TIME_ZONE } from "./dates.js";

export class IcalError extends Error {}

// An imported feed may describe at most this many current or future stays.
export const MAX_IMPORTED_STAYS = 1000;
// Events starting later than this are not imported (no booking reaches them).
export const IMPORT_HORIZON_MONTHS = 36;
const MAX_UID_LENGTH = 255;

const MS_PER_DAY = 86_400_000;

// ───────────── Reading ─────────────

// Lines of the file with folding undone: a line break followed by one space or
// tab continues the previous line (RFC 5545 3.1).
export const unfoldLines = (text) =>
  text
    .replace(/\r\n|\r/g, "\n")
    .replace(/\n[ \t]/g, "")
    .split("\n");

// NAME;PARAM=a;PARAM="quoted;:value":VALUE → { name, params, value }, or null
// for a line without a value. Parameter values in quotes may hold ; and :.
const parseContentLine = (line) => {
  let inQuotes = false;
  let colon = -1;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (c === '"') inQuotes = !inQuotes;
    else if (c === ":" && !inQuotes) {
      colon = i;
      break;
    }
  }
  if (colon < 0) return null;
  const parts = [];
  let current = "";
  inQuotes = false;
  for (const c of line.slice(0, colon)) {
    if (c === '"') inQuotes = !inQuotes;
    if (c === ";" && !inQuotes) {
      parts.push(current);
      current = "";
    } else current += c;
  }
  parts.push(current);
  const params = {};
  for (const part of parts.slice(1)) {
    const eq = part.indexOf("=");
    if (eq > 0) params[part.slice(0, eq).trim().toUpperCase()] = part.slice(eq + 1).trim().replace(/^"|"$/g, "");
  }
  return { name: parts[0].trim().toUpperCase(), params, value: line.slice(colon + 1) };
};

// TEXT values escape \ ; , and newlines (RFC 5545 3.3.11).
const unescapeText = (value) =>
  value.replace(/\\([\\;,nN])/g, (_, c) => (c === "n" || c === "N" ? "\n" : c));

const DATE_VALUE = /^(\d{4})(\d{2})(\d{2})$/;

// A real date of the years 0001-9999. Not isDateString: a feed may carry
// nonsense centuries away (years below 100 included), which importedStays
// skips instead of refusing the feed for it.
const isCalendarDate = (date) => {
  const [year, month, day] = date.split("-").map(Number);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return day <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
};
const DATE_TIME_VALUE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/;

// A DTSTART/DTEND property → { date } for a date, or { date, time, utc, tzid }.
const parseDateProperty = (property) => {
  const value = property.value.trim();
  const isDateOnly = (property.params.VALUE || "").toUpperCase() === "DATE" || DATE_VALUE.test(value);
  if (isDateOnly) {
    const match = DATE_VALUE.exec(value);
    const date = match && `${match[1]}-${match[2]}-${match[3]}`;
    if (!date || !isCalendarDate(date)) throw new IcalError(`${property.name} is not a date: ${value.slice(0, 40)}`);
    return { date };
  }
  const match = DATE_TIME_VALUE.exec(value);
  const date = match && `${match[1]}-${match[2]}-${match[3]}`;
  const time = match && [Number(match[4]), Number(match[5]), Number(match[6])];
  if (!date || !isCalendarDate(date) || time[0] > 23 || time[1] > 59 || time[2] > 60) {
    throw new IcalError(`${property.name} is not a date or date-time: ${value.slice(0, 40)}`);
  }
  return { date, time, utc: match[7] === "Z", tzid: property.params.TZID || null };
};

// UNTIL=20200101 or UNTIL=20200101T000000Z → "2020-01-01", else null.
const ruleUntil = (property) => {
  const match = property && /(?:^|;)UNTIL=(\d{4})(\d{2})(\d{2})/i.exec(property.value);
  const date = match && `${match[1]}-${match[2]}-${match[3]}`;
  return date && isDateString(date) ? date : null;
};

const DURATION = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;

// DURATION → milliseconds (a negative one counts as zero).
const parseDuration = (property) => {
  const match = DURATION.exec(property.value.trim().toUpperCase());
  if (!match || match[0] === "P" || match[0].endsWith("T")) {
    throw new IcalError(`DURATION is not a duration: ${property.value.slice(0, 40)}`);
  }
  const [, sign, weeks = 0, days = 0, hours = 0, minutes = 0, seconds = 0] = match;
  const ms = ((Number(weeks) * 7 + Number(days)) * 24 * 3600 + Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)) * 1000;
  return sign === "-" ? 0 : ms;
};

// The events of a calendar file. Throws IcalError when the text is not a
// complete calendar: a feed that is cut off or is an error page must not be
// read as "no bookings" (the sync would then free every imported night).
// Only properties of a VEVENT itself count, not those of a VALARM inside it,
// and VTIMEZONE's DTSTART is not an event.
export const parseCalendar = (text) => {
  if (typeof text !== "string") throw new IcalError("The feed is not text");
  const stack = [];
  const events = [];
  let sawCalendar = false;
  let current = null;
  for (const raw of unfoldLines(text.replace(/^\uFEFF/, ""))) {
    if (raw.trim() === "") continue;
    const line = parseContentLine(raw);
    if (!line) continue;
    if (line.name === "BEGIN") {
      const component = line.value.trim().toUpperCase();
      if (stack.length === 0 && component !== "VCALENDAR") throw new IcalError("Not an iCalendar file");
      if (component === "VCALENDAR") {
        if (stack.length > 0) throw new IcalError("A calendar inside a calendar");
        sawCalendar = true;
      }
      stack.push(component);
      if (component === "VEVENT") current = { properties: {}, rules: 0 };
      continue;
    }
    if (line.name === "END") {
      const component = line.value.trim().toUpperCase();
      const open = stack.pop();
      if (open !== component) throw new IcalError(`END:${component} does not close ${open ?? "anything"}`);
      if (component === "VEVENT") {
        events.push(current);
        current = null;
      }
      continue;
    }
    if (stack.length === 0) throw new IcalError("Not an iCalendar file");
    // The first value wins: DTSTART, DTEND, UID ... appear once in an event.
    if (current && stack[stack.length - 1] === "VEVENT") {
      if (!(line.name in current.properties)) current.properties[line.name] = line;
      if (line.name === "RRULE") current.rules += 1;
    }
  }
  if (!sawCalendar) throw new IcalError("Not an iCalendar file");
  if (stack.length > 0) throw new IcalError(`The feed ends inside ${stack[stack.length - 1]}`);

  return events.map(({ properties, rules }) => {
    if (!properties.DTSTART) throw new IcalError("An event has no DTSTART");
    return {
      uid: properties.UID ? unescapeText(properties.UID.value).trim() : "",
      start: parseDateProperty(properties.DTSTART),
      end: properties.DTEND ? parseDateProperty(properties.DTEND) : null,
      durationMs: properties.DURATION ? parseDuration(properties.DURATION) : null,
      cancelled: (properties.STATUS?.value || "").trim().toUpperCase() === "CANCELLED",
      // A free (transparent) event does not occupy the villa.
      free: (properties.TRANSP?.value || "").trim().toUpperCase() === "TRANSPARENT",
      // Repeats are not expanded; importedStays refuses a feed that has them.
      repeats: Boolean(properties.RRULE || properties.RDATE),
      // The RRULE's UNTIL as a date, when it has one and is the only way the
      // event repeats (no RDATE, no second RRULE).
      repeatUntil: properties.RDATE || rules > 1 ? null : ruleUntil(properties.RRULE),
    };
  });
};

const zoneFormats = new Map();
const zoneFormat = (timeZone) => {
  if (!zoneFormats.has(timeZone)) {
    zoneFormats.set(
      timeZone,
      new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }),
    );
  }
  return zoneFormats.get(timeZone);
};

const knownZone = (timeZone) => {
  try {
    zoneFormat(timeZone);
    return true;
  } catch {
    zoneFormats.delete(timeZone);
    return false;
  }
};

// The wall-clock fields at instant `ms` in `timeZone`.
const wallClock = (ms, timeZone) => {
  const parts = {};
  for (const { type, value } of zoneFormat(timeZone).formatToParts(new Date(ms))) parts[type] = value;
  return parts;
};

// Milliseconds the zone's wall clock is ahead of UTC at instant `ms`.
const zoneOffset = (ms, timeZone) => {
  const p = wallClock(ms, timeZone);
  return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)) - Math.floor(ms / 1000) * 1000;
};

// A date-time value as an instant in the zone it is written in: UTC, its
// TZID, or villa time for floating times. { ms, zoneKnown: false } when the
// TZID is one this runtime does not know (e.g. a Windows zone name): it is
// then read as villa time, and the caller widens the range.
const toInstant = ({ date, time, utc, tzid }, villaTimeZone) => {
  const wall = Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), time[0], time[1], time[2]);
  if (utc) return { ms: wall, zoneKnown: true };
  const zoneKnown = !tzid || knownZone(tzid);
  const zone = tzid && zoneKnown ? tzid : villaTimeZone;
  const guess = wall - zoneOffset(wall, zone);
  return { ms: wall - zoneOffset(guess, zone), zoneKnown };
};

const villaDateOf = (ms, villaTimeZone) => {
  const p = wallClock(ms, villaTimeZone);
  return `${String(p.year).padStart(4, "0")}-${p.month}-${p.day}`;
};

const secondsOfDayAtVilla = (ms, villaTimeZone) => {
  const p = wallClock(ms, villaTimeZone);
  return Number(p.hour) * 3600 + Number(p.minute) * 60 + Number(p.second);
};
const afterNoonAtVilla = (ms, villaTimeZone) => secondsOfDayAtVilla(ms, villaTimeZone) > 12 * 3600;
const beforeNoonAtVilla = (ms, villaTimeZone) => secondsOfDayAtVilla(ms, villaTimeZone) < 12 * 3600;

// Ends past these are cut here, before any date is made from them: "until the
// year 10000" stays a long range instead of a date that cannot be written.
// importedStays then cuts every stay at its horizon anyway.
const LAST_INSTANT = Date.UTC(9998, 0, 1);
const LAST_DATE = "9998-01-01";
const cappedDate = (date) => (isDateString(date) && date < LAST_DATE ? date : LAST_DATE);

// The nights [start, end) an event keeps at the villa.
export const eventNights = (event, villaTimeZone = VILLA_TIME_ZONE) => {
  if (!event.start.time) {
    const start = event.start.date;
    let end;
    if (event.end && event.end.time) {
      const { ms, zoneKnown } = toInstant(event.end, villaTimeZone);
      const capped = Math.min(ms, LAST_INSTANT);
      end = addDays(villaDateOf(capped, villaTimeZone), afterNoonAtVilla(capped, villaTimeZone) || !zoneKnown ? 1 : 0);
    } else if (event.end) end = event.end.date;
    else if (event.durationMs !== null) end = cappedDate(addDays(start, Math.min(Math.ceil(event.durationMs / MS_PER_DAY), 4_000_000)));
    else end = addDays(start, 1);
    return { start, end: end > start ? end : addDays(start, 1) };
  }
  const begin = toInstant(event.start, villaTimeZone);
  let finish = begin;
  if (event.end) finish = toInstant(event.end.time ? event.end : { ...event.end, time: [0, 0, 0] }, villaTimeZone);
  else if (event.durationMs !== null) finish = { ms: begin.ms + event.durationMs, zoneKnown: begin.zoneKnown };
  const finishMs = Math.min(finish.ms, LAST_INSTANT);
  // A zone read as villa time may be up to a day off either way.
  const start = addDays(
    villaDateOf(begin.ms, villaTimeZone),
    -(beforeNoonAtVilla(begin.ms, villaTimeZone) ? 1 : 0) - (begin.zoneKnown ? 0 : 1),
  );
  const end = addDays(
    villaDateOf(finishMs, villaTimeZone),
    (afterNoonAtVilla(finishMs, villaTimeZone) ? 1 : 0) + (finish.zoneKnown ? 0 : 1),
  );
  return { start, end: end > start ? end : addDays(start, 1) };
};

// Stored UIDs are at most 255 characters, without control characters
// (PostgreSQL refuses NUL); a missing one is made from the event's dates.
const storedUid = (uid, nights) => {
  // eslint-disable-next-line no-control-regex
  const clean = uid.replace(/[\u0000-\u001f\u007f]/g, "");
  if (!clean) return `no-uid:${nights.start}/${nights.end}`;
  if (clean.length <= MAX_UID_LENGTH) return clean;
  return `sha256:${createHash("sha256").update(clean).digest("hex")}`;
};

const latest = (a, b) => (a > b ? a : b);
const earliest = (a, b) => (a < b ? a : b);

// The stays an import keeps: { uid, start, end } for every event that is not
// cancelled or free, cut to the nights from yesterday to the horizon (later
// nights cannot be booked yet, and an event "until 9999" must not become
// millions of nights; yesterday's night stays in case a request still counts
// it as today around midnight). The horizon is a week past the longest
// booking window, so a window that moves on at midnight, before the next
// sync, still finds its last night covered. Same event and range listed
// twice → once.
// Throws IcalError for an event that still repeats (only its first occurrence
// could be read, and the others would look open), a date this code cannot
// represent, or more than MAX_IMPORTED_STAYS stays.
export const importedStays = (events, today, villaTimeZone = VILLA_TIME_ZONE) => {
  const horizon = addDays(addMonths(today, IMPORT_HORIZON_MONTHS), 7);
  const firstNight = addDays(today, -1);
  // A one-off event whose written dates are days outside the window cannot
  // keep a night (rounding and time zones move them by two days at most). It
  // is skipped before any date is made from it, so nonsense centuries away
  // does not refuse the feed. A repeating one may still reach the window.
  const wellBefore = addDays(firstNight, -3);
  const wellAfter = addDays(horizon, 3);
  const yearOf = (date) => Number(date.slice(0, 4));
  const outsideWindow = (event) => {
    if (event.repeats) return false;
    if (event.start.date >= wellAfter) return true;
    // An end before its start still keeps the start's night (eventNights).
    if (event.start.date >= wellBefore) return false;
    if (event.end) return event.end.date < wellBefore;
    if (event.durationMs === null) return true;
    return yearOf(event.start.date) + Math.ceil(event.durationMs / (365 * MS_PER_DAY)) + 1 < yearOf(wellBefore);
  };
  const stays = new Map();
  for (const event of events) {
    if (event.cancelled || event.free || outsideWindow(event)) continue;
    let nights;
    try {
      nights = eventNights(event, villaTimeZone);
    } catch {
      nights = null;
    }
    if (!nights || !isDateString(nights.start) || !isDateString(nights.end)) {
      throw new IcalError("An event has a date out of range");
    }
    if (event.repeats) {
      // A repeat that ended before today (its last occurrence too) is history.
      // DTSTART is always an occurrence, even after an earlier UNTIL.
      const lastStart = event.repeatUntil && latest(event.repeatUntil, nights.start);
      const lastEnd = lastStart && addDays(lastStart, nightsBetween(nights.start, nights.end) + 1);
      if (lastEnd && isDateString(lastEnd) && lastEnd <= today) continue;
      throw new IcalError("The feed has a repeating event; repeating events are not supported. Block those dates here instead");
    }
    if (nights.end <= firstNight || nights.start >= horizon) continue;
    const uid = storedUid(event.uid, nights);
    const start = latest(nights.start, firstNight);
    const end = earliest(nights.end, horizon);
    stays.set(`${uid}\n${start}\n${end}`, { uid, start, end });
    if (stays.size > MAX_IMPORTED_STAYS) {
      throw new IcalError(`The feed has more than ${MAX_IMPORTED_STAYS} current bookings`);
    }
  }
  return [...stays.values()].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
};

// ───────────── Writing ─────────────

const escapeText = (value) => String(value).replace(/[\\;,]/g, (c) => `\\${c}`).replace(/\r\n|\r|\n/g, "\\n");

// Lines longer than 75 octets are folded (RFC 5545 3.1), never inside a
// UTF-8 character.
const foldLine = (line) => {
  const pieces = [];
  let current = "";
  let octets = 0;
  for (const char of line) {
    const size = Buffer.byteLength(char, "utf8");
    const limit = pieces.length === 0 ? 75 : 74; // continuation lines start with a space
    if (octets + size > limit) {
      pieces.push(current);
      current = "";
      octets = 0;
    }
    current += char;
    octets += size;
  }
  pieces.push(current);
  return pieces.join("\r\n ");
};

const compactDate = (date) => date.replace(/-/g, "");

// A UID that stays the same while the export token does, and says nothing
// about the booking (its id would show how many bookings there are).
export const exportUid = (token, kind, id) =>
  `${createHmac("sha256", token).update(`${kind}:${id}`).digest("hex").slice(0, 32)}@sentilow`;

// The villa's feed: each range [start, end) becomes an all-day event that
// says only "Not available" (no guest, no booking number: invariant 10).
// `stamp` is the export time as YYYYMMDDTHHMMSSZ.
export const buildCalendar = ({ name, ranges, stamp }) => {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Sentilow//Villa availability//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeText(name)}`,
  ];
  for (const range of ranges) {
    if (!isDateString(range.start) || !isDateString(range.end) || nightsBetween(range.start, range.end) < 1) {
      throw new TypeError(`Not a range of nights: ${range.start} - ${range.end}`);
    }
    lines.push(
      "BEGIN:VEVENT",
      `UID:${escapeText(range.uid)}`,
      `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${compactDate(range.start)}`,
      `DTEND;VALUE=DATE:${compactDate(range.end)}`,
      "SUMMARY:Not available",
      "TRANSP:OPAQUE",
      "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR");
  return `${lines.map(foldLine).join("\r\n")}\r\n`;
};

// "YYYYMMDDTHHMMSSZ" for an instant (UTC, as DTSTAMP must be).
export const icalTimestamp = (date = new Date()) => `${date.toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;
