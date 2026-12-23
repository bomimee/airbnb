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
