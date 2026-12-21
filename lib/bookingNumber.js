// Booking numbers (PLAN P4-2). A guest finds their booking with its number
// and their email, so the number must not be guessable: it comes from
// crypto.randomBytes alone, never from the clock (the old numbers were
// BK-<time in base 36><3 digits>).
//
// BK- and 12 characters of Crockford's base32 (digits and capital letters
// without I, L, O and U, which are misread): 60 random bits.
import { randomBytes as cryptoRandomBytes } from "node:crypto";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const LENGTH = 12;

export const BOOKING_NUMBER_PATTERN = /^BK-[0-9A-HJKMNP-TV-Z]{12}$/;

// `randomBytes` is replaceable only so a test can show the number depends on
// nothing else.
export const newBookingNumber = (randomBytes = cryptoRandomBytes) => {
  let bits = BigInt(`0x${randomBytes(8).toString("hex")}`);
  let text = "";
  for (let i = 0; i < LENGTH; i += 1) {
    text += ALPHABET[Number(bits & 31n)];
    bits >>= 5n;
  }
  return `BK-${text}`;
};
