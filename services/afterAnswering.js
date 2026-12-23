// Work done after a request is answered (PLAN P4-2, P4-3), so an answer takes
// as long whether or not it found anything to send, and the booking emails a
// change queued go out without making the guest wait.
import { deliverDueEmails } from "../lib/emailOutbox.js";
import { FRONTEND_ORIGIN } from "./config.js";
import { trackUntilSettled } from "./inFlight.js";
import { providers } from "./providers.js";
import { stopping } from "./stopping.js";

// Work done after the request is answered (making and emailing a booking
// link), so a guest's request takes as long whether or not it finds anything:
// the booking lookup says nothing about whether it found a booking, not even
// by its timing. A failure is logged; the guest asks again. A shutdown waits
// for it (services/inFlight.js, PLAN #122).
const mailsInFlight = new Set();
export const afterAnswering = (label, work) => {
  const running = Promise.resolve()
    .then(work)
    .catch((error) => console.error(`[after answering] ${label} failed:`, error.message))
    .finally(() => mailsInFlight.delete(running));
  mailsInFlight.add(running);
  trackUntilSettled(running);
};

// Resolves once all such work started so far has finished. For tests.
export const mailSettled = () => Promise.all([...mailsInFlight]);

// Sends the booking emails waiting in the outbox (PLAN P4-3) after the answer:
// a payment, cancel or refund may have queued some. The email-delivery job
// sends whatever this does not. One run at a time on this server (a capture
// and its webhook arrive together): a call during a run makes it look again
// once it ends, so the provider is not sent two emails at once. Once the
// server is stopping, no email goes after the one under way, and the ones
// taken are handed back for the next run (#156).
let deliveringEmails = false;
let deliverEmailsAgain = false;
export const deliverEmailsSoon = () => {
  if (!providers.mailer) return;
  if (deliveringEmails) {
    deliverEmailsAgain = true;
    return;
  }
  deliveringEmails = true;
  afterAnswering("booking emails", async () => {
    try {
      do {
        deliverEmailsAgain = false;
        if (providers.mailer) {
          await deliverDueEmails({ mailer: providers.mailer, frontendOrigin: FRONTEND_ORIGIN, signal: stopping() });
        }
      } while (deliverEmailsAgain && !stopping().aborted);
    } finally {
      deliveringEmails = false;
    }
  });
};
