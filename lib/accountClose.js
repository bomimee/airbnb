// Closing a guest account when its owner asks (PLAN #131). The privacy policy
// says "To close it, write to us; we keep the booking and payment records":
// the owner runs `npm run close-account` (scripts/close-account.mjs) against
// the site's database.
//
// The account is made anonymous, never deleted: bookings.guest_id is ON DELETE
// CASCADE (001), so deleting the users row would take the booking records with
// it. Cleared: the name (shown as CLOSED_ACCOUNT_NAME, also on the guest's
// reviews), the email address (replaced by closedAccountEmail, which no mail
// reaches and no one can sign up with), the password, the Google link, the
// address check, and the open sign-in links; every sign-in ends
// (token_version, and a closed account is refused wherever a token or a
// booking request still names it). Emails still waiting to go to the old
// address are not sent, and no email row keeps it. Kept: bookings with the
// details given for them (lead guest, phone, nationality, arrival, requests:
// the policy counts them as booking records), payments, refunds, messages and
// the reviews' text.
//
// Not closed while the account's bookings still need it: a stay to come (a
// live hold, a confirmed stay not over in Bali), money PayPal may still be
// taking, or a refund not settled. Hosts and admins are not closed this way.
// The report also tells of cancelled bookings marked paid with no payment
// record (paidWithoutRecord, #158): from before online payment, refunded by
// hand if at all, which only the owner can check. An email queued for the
// account as it closes, or taken for sending just before, is not sent either
// (emailOutbox.js reads the guest's address again before each guest email).
//
// db.js is loaded inside the functions, not at the top: importing this file
// (as emailOutbox.js does for isClosedAccountEmail) opens no connection.
import { todayInVillaTz } from "./dates.js";

export const CLOSED_ACCOUNT_NAME = "Former guest";
// .invalid is reserved (RFC 2606): no mail is ever delivered there.
const CLOSED_DOMAIN = "closed.invalid";
export const closedAccountEmail = (userId) => `closed-${userId}@${CLOSED_DOMAIN}`;
export const isClosedAccountEmail = (address) => typeof address === "string" && address.toLowerCase().endsWith(`@${CLOSED_DOMAIN}`);

export class AccountCloseError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "AccountCloseError";
    this.code = code;
  }
}

// --email <address> [--apply], also as --email=<address>.
export const parseCloseAccountArgs = (argv) => {
  const options = { email: null, apply: false };
  for (let i = 0; i < argv.length; i += 1) {
    const [flag, inline] = argv[i].split(/=(.*)/s);
    if (flag === "--email") {
      const next = inline ?? argv[(i += 1)];
      if (next === undefined || next.startsWith("--")) throw new Error("--email needs a value");
      options.email = next.trim();
    } else if (flag === "--apply" && inline === undefined) {
      options.apply = true;
    } else {
      throw new Error(`Unknown option ${argv[i]}`);
    }
  }
  if (!options.email) throw new Error("--email <address> is required");
  return options;
};

// Why the account cannot be closed now, from its counts, or null.
const problemOf = (account) => {
  if (isClosedAccountEmail(account.user.email)) return { code: "ALREADY_CLOSED", message: "This account is closed already." };
  if (account.user.role !== "guest") {
    return { code: "NOT_GUEST", message: `This is a ${account.user.role} account. Only guest accounts are closed this way.` };
  }
  if (account.upcoming > 0) {
    return {
      code: "UPCOMING_STAY",
      message: `It has ${account.upcoming} stay(s) to come (a payment in progress or a confirmed stay not over yet). Close it after the stay, or once the guest has cancelled.`,
    };
  }
  if (account.paymentsInProgress > 0) {
    return { code: "PAYMENT_IN_PROGRESS", message: "PayPal may still be taking a payment of it. Close it once the payment is settled (the host screen shows it)." };
  }
  if (account.openRefunds > 0) {
    return { code: "REFUND_OPEN", message: "A refund of it is not settled yet. Close it once PayPal has finished the refund." };
  }
  return null;
};

// What closing the account with `email` would do, changing nothing: the
// account, how many bookings it keeps, and the problem that stops it (null
// when it can be closed). Null when no account has the address.
export const accountCloseReport = async ({ email, today = todayInVillaTz() }) => {
  const { guestAccountForClosing } = await import("../db.js");
  const account = await guestAccountForClosing(email, today);
  if (!account) return null;
  return { ...account, problem: problemOf(account) };
};

// Closes the account with `email`, which must be account `userId` (the one the
// owner saw in the report). Checked again under the guest's lock, which a new
// booking also takes, so no booking appears in between. Throws
// AccountCloseError; returns what was done.
export const closeGuestAccount = async ({ email, userId, today = todayInVillaTz() }) => {
  const { closeGuestAccountRow } = await import("../db.js");
  const result = await closeGuestAccountRow({
    email,
    userId,
    today,
    closedName: CLOSED_ACCOUNT_NAME,
    closedEmail: closedAccountEmail(userId),
    problemOf,
  });
  if (result.outcome === "not_found") {
    throw new AccountCloseError(`No account ${userId} has the address ${email}. Nothing was changed.`, "NOT_FOUND");
  }
  if (result.outcome === "refused") throw new AccountCloseError(`${result.problem.message} Nothing was changed.`, result.problem.code);
  return {
    userId,
    closedEmail: closedAccountEmail(userId),
    bookingsKept: result.bookings,
    linksDeleted: result.linksDeleted,
    emailsSkipped: result.emailsSkipped,
    reviewsRenamed: result.reviewsRenamed,
  };
};
