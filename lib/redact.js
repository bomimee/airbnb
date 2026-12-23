// Email addresses taken out of text that is kept or logged (PLAN #169). A
// mail provider's refusal may name who the email was for, and the error kept
// in email_outbox.last_error outlives the account it was for (#131 closes it,
// and the host's dashboard shows the error).
//
// EMAIL_ADDRESS_PATTERN reads the same in JavaScript and in PostgreSQL's
// regular expressions for ASCII text (db.js closeGuestAccount uses it on the
// rows kept from before): the text on both sides of an @, up to a space,
// quote, angle bracket, parenthesis or separator. Each side is at most 254
// characters (an address is no longer), so a long text with no @ takes time
// in step with its length, not its square.
export const EMAIL_ADDRESS_PATTERN = '[^\\s@"<>,;:()]{1,254}@[^\\s@"<>,;:()]{1,254}';
const EMAIL_ADDRESS = new RegExp(EMAIL_ADDRESS_PATTERN, "g");

export const hideEmailAddresses = (text) => (typeof text === "string" ? text.replace(EMAIL_ADDRESS, "[address]") : text);

// What a log line says about an error (PLAN #173). A whole error object prints
// every field, and pg's `detail` quotes the row it refused
// (`Key (lower(email))=(guest@example.com) already exists`), so the server's
// logs print these instead:
//   - errorFieldsForLog: the fields that name the failure and carry nothing
//     about a person: a database error's code and constraint, PayPal's status,
//     issue and debug id (lib/payments/paypal.js). Not pg's `detail` or
//     `where`, which quote row values;
//   - errorTextForLog: the stack (or the message) with addresses hidden in
//     every line of the message. A pg message can quote a value (`invalid
//     input syntax for type bigint: "..."`). The stack's frames after it stay
//     as they are: a scoped package's path (`node_modules/@anthropic-ai/sdk/...`)
//     is not an address. Then the errors it wraps, as the whole object showed
//     them: the members of an AggregateError (connecting to every address of
//     a host failed) by message and fields, and its cause (pg-pool wraps a
//     connection timeout), at most three deep;
//   - errorForLog: both, for console.error(label, errorForLog(error)).
// None of them throws: they run in catch blocks, where a throw would leave
// the request unanswered.
const ERROR_FIELDS = ["code", "constraint", "status", "issue", "debugId"];
const STACK_FRAME = /^\s+at /;
const MAX_CAUSES = 3;
const MAX_MEMBERS = 5;
const UNDESCRIBED = "(the error could not be described)";

export const errorFieldsForLog = (error) => {
  try {
    return Object.fromEntries(
      ERROR_FIELDS.map((key) => [key, error?.[key]]).filter(([, value]) => typeof value === "string" || typeof value === "number"),
    );
  } catch {
    return {};
  }
};

const fieldsText = (error) =>
  Object.entries(errorFieldsForLog(error))
    .map(([key, value]) => `${key}=${value}`)
    .join(" ");

const messageOf = (error) => (typeof error?.message === "string" ? error.message : "");

// One error's own text: the stack, whose first lines are the message.
const ownText = (error) => {
  const message = messageOf(error);
  const stack = error instanceof Error && typeof error.stack === "string" ? error.stack : "";
  if (!stack) return hideEmailAddresses(message || String(error));
  const messageLines = message.split("\n").length;
  return stack
    .split("\n")
    .map((line, index) => (index >= messageLines && STACK_FRAME.test(line) ? line : hideEmailAddresses(line)))
    .join("\n");
};

const describe = (error, { fields, depth }) => {
  try {
    let text = ownText(error);
    const own = fields ? fieldsText(error) : "";
    if (own) text += `\n    (${own})`;
    const members = Array.isArray(error?.errors) ? error.errors : [];
    members.slice(0, MAX_MEMBERS).forEach((member, index) => {
      let line;
      try {
        const memberFields = fieldsText(member);
        line = `${hideEmailAddresses(messageOf(member) || String(member))}${memberFields ? ` (${memberFields})` : ""}`;
      } catch {
        line = UNDESCRIBED;
      }
      text += `\n    [errors ${index + 1}] ${line}`;
    });
    if (members.length > MAX_MEMBERS) text += `\n    [errors] ${members.length - MAX_MEMBERS} more`;
    if (error?.cause != null && depth < MAX_CAUSES) text += `\n    [cause] ${describe(error.cause, { fields: true, depth: depth + 1 })}`;
    return text;
  } catch {
    return UNDESCRIBED;
  }
};

// For a log that keeps the top error's fields apart (the server's
// unhandled-error line): the fields of what it wraps are in the text.
export const errorTextForLog = (error) => describe(error, { fields: false, depth: 0 });

export const errorForLog = (error) => describe(error, { fields: true, depth: 0 });
