// What a new password must be (PLAN P5-3): for sign-up, a reset link and a
// host account made with `npm run create-host`. Passwords already set keep
// working: the rules apply when a password is chosen.
//
// Length matters most, so the rule is short: at least 8 characters (a host's
// account, which refunds bookings and sees every guest, at least 12), not one
// of the passwords people use most, and not the account's own address. No
// rules about digits or symbols: they make passwords harder to remember, not
// to guess.

export const PASSWORD_MIN = 8;
export const HOST_PASSWORD_MIN = 12;
// The most a sign-in form takes (lib/validation.js). bcrypt reads the first
// 72 bytes; a longer password still works, the rest just adds nothing.
export const PASSWORD_MAX = 200;

// The passwords that top every list of leaked ones, as written or in other
// letter case, plus this site's own name.
const COMMON_PASSWORDS = new Set([
  "12345678",
  "123456789",
  "1234567890",
  "12341234",
  "11111111",
  "00000000",
  "87654321",
  "password",
  "password1",
  "password12",
  "password123",
  "passw0rd",
  "qwerty123",
  "qwertyuiop",
  "1q2w3e4r",
  "1qaz2wsx",
  "iloveyou",
  "sunshine",
  "princess",
  "football",
  "baseball",
  "welcome1",
  "letmein1",
  "abc12345",
  "abcd1234",
  "admin123",
  "superman",
  "trustno1",
  "sentilow",
  "sentilow1",
  "sentilow123",
  "balivilla",
]);

// Why `password` cannot be a new password, as a sentence for the guest, or
// null when it can. `email` is the account's address; `minLength` is
// HOST_PASSWORD_MIN for a host.
export const passwordProblem = (password, { email = null, minLength = PASSWORD_MIN } = {}) => {
  if (typeof password !== "string") return "Please choose a password.";
  if ([...password].length < minLength) return `Use at least ${minLength} characters for your password.`;
  if (password.length > PASSWORD_MAX) return `Use at most ${PASSWORD_MAX} characters for your password.`;
  const lower = password.trim().toLowerCase();
  if (COMMON_PASSWORDS.has(lower)) return "This password is too common. Please choose another one.";
  if (typeof email === "string" && lower === email.trim().toLowerCase()) return "Your password cannot be your email address.";
  return null;
};
