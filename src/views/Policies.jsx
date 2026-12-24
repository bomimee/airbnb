import { Link } from "react-router";
import { useVillas } from "../context/contexts";
import { describeCancellationPolicy } from "../../lib/cancellation.js";
import { OPERATOR_NAME, POLICIES_UPDATED, SITE_NAME, STAY_TIMES, VILLA_ADDRESS } from "../../lib/site.js";
import { formatVillaDate } from "../utils/villaHelpers";

// The policy pages (PLAN P6-4): cancellation, house rules, terms and privacy.
// What can change lives in settings, not here: each villa's cancellation
// policy (the host's policy form), the house rules and the contact email
// (the host's site settings). The terms and privacy texts are drafts for the
// owner to review.

const page = { padding: "60px 24px 100px" };
const card = { maxWidth: "760px", margin: "0 auto", padding: "40px" };
const updated = { color: "var(--gray-500)", fontSize: "13px", marginBottom: "28px" };
const section = { fontSize: "18px", margin: "28px 0 10px" };
const text = { lineHeight: 1.7, color: "var(--gray-700)", marginBottom: "10px" };
const list = { paddingLeft: "20px", lineHeight: 1.8, color: "var(--gray-700)", marginBottom: "10px" };

function PolicyPage({ title, children }) {
  return (
    <div className="container animate-fade-in" style={page}>
      <article className="card" style={card}>
        <h1 style={{ fontSize: "30px", marginBottom: "6px" }}>{title}</h1>
        <p style={updated}>Last updated {formatVillaDate(POLICIES_UPDATED)}</p>
        {children}
      </article>
    </div>
  );
}

// "Write to us at …" with the address the host set, or nothing while it loads.
function ContactLine({ before = "Write to us at" }) {
  const { contactEmail } = useVillas();
  if (!contactEmail) return null;
  return (
    <p style={text}>
      {before} <a href={`mailto:${contactEmail}`}>{contactEmail}</a>.
    </p>
  );
}

export function CancellationPolicyPage() {
  const { villaIds, villasStatus, villaConfigs, villaProperties } = useVillas();
  return (
    <PolicyPage title="Cancellation policy">
      <p style={text}>
        Each villa has its own cancellation policy. The policy shown when you book is the one your booking keeps, even
        if we change it later: you see it on the checkout page and in your confirmation email.
      </p>

      {villasStatus === "loading" && <p style={updated}>Loading…</p>}
      {villasStatus === "error" && (
        <p style={text}>The villas&rsquo; policies could not be loaded. Please try again, or see the policy shown when you book.</p>
      )}
      {villaIds.map((villaId) => {
        const policy = villaProperties[villaId]?.cancellationPolicy;
        return (
          <section key={villaId}>
            <h2 style={section}>{villaConfigs[villaId]?.name || villaId}</h2>
            {policy ? (
              <ul style={list}>
                {describeCancellationPolicy(policy).map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            ) : (
              <p style={text}>Shown when you choose your dates.</p>
            )}
          </section>
        );
      })}

      <h2 style={section}>How days are counted</h2>
      <p style={text}>
        Days are calendar days in Bali time (WITA, UTC+8) up to the check-in date. For example, cancelling on June 1 for
        a June 15 check-in is 14 days before check-in.
      </p>

      <h2 style={section}>How to cancel</h2>
      <p style={text}>
        Sign in and cancel from <Link to="/account">My bookings</Link> until the day before check-in. It shows the refund
        before you confirm. From the check-in day on, bookings cannot be cancelled online: please contact us.
      </p>

      <h2 style={section}>Refunds</h2>
      <p style={text}>
        Refunds go back through PayPal to the account or card you paid with, in the currency you were charged. How long
        they take to reach you depends on PayPal and your bank. We email you when PayPal has sent the refund.
      </p>
      <p style={text}>
        If we cancel a confirmed booking ourselves, we refund everything you paid. If you ask us to cancel it for you,
        your booking&rsquo;s cancellation policy applies.
      </p>
      <ContactLine before="Questions? Write to us at" />
    </PolicyPage>
  );
}

export function HouseRulesPage() {
  const { houseRules, siteSettingsStatus } = useVillas();
  return (
    <PolicyPage title="House rules">
      <p style={text}>
        These rules apply to everyone staying at {SITE_NAME} and are part of our{" "}
        <Link to="/terms">Terms of Service</Link>.
      </p>
      <ul style={list}>
        <li>Check-in from {STAY_TIMES.checkInFrom}, check-out by {STAY_TIMES.checkOutBy}.</li>
        {houseRules.map((rule, index) => (
          <li key={index}>{rule}</li>
        ))}
      </ul>
      {siteSettingsStatus === "loading" && <p style={updated}>Loading…</p>}
      {siteSettingsStatus === "error" && <p style={text}>The rest of the rules could not be loaded. Please try again.</p>}
      <ContactLine before="Questions? Write to us at" />
    </PolicyPage>
  );
}

export function TermsPage() {
  return (
    <PolicyPage title="Terms of Service">
      <h2 style={section}>1. Who we are</h2>
      <p style={text}>
        {SITE_NAME} (this website) is operated by {OPERATOR_NAME} (&ldquo;we&rdquo;, &ldquo;us&rdquo;). We run the villas
        at {VILLA_ADDRESS} and take bookings for them here. &ldquo;You&rdquo; means the person who books or uses this
        website. By booking, you agree to these terms.
      </p>

      <h2 style={section}>2. Booking</h2>
      <ul style={list}>
        <li>
          When you go to checkout, your dates are held for you for a short time while you pay. If the time runs out
          before you pay, the hold ends and the dates are free again.
        </li>
        <li>
          Your booking is confirmed only when PayPal confirms your payment to us. We then email you a confirmation with
          your booking number.
        </li>
        <li>
          Prices are set and shown in US dollars. The total on the checkout page, with the taxes shown there, is what
          you pay. A later price change does not change your booking.
        </li>
        <li>
          The details you give for the lead guest must be true. You are responsible for everyone staying under your
          booking, and no more guests may stay than you booked for.
        </li>
      </ul>

      <h2 style={section}>3. Payment</h2>
      <p style={text}>
        Payments are made through PayPal. We never see or store your card or bank details.
      </p>

      <h2 style={section}>4. Cancellations and refunds</h2>
      <p style={text}>
        Each booking keeps the cancellation policy shown when it was made; see our{" "}
        <Link to="/cancellation-policy">Cancellation policy</Link>. You can cancel online until the day before check-in.
        Refunds go back through PayPal in the currency you were charged. If we cancel a confirmed booking ourselves, we
        refund everything you paid.
      </p>

      <h2 style={section}>5. Your stay</h2>
      <ul style={list}>
        <li>
          Check-in is from {STAY_TIMES.checkInFrom} and check-out by {STAY_TIMES.checkOutBy}.
        </li>
        <li>
          You and your guests follow the <Link to="/house-rules">House rules</Link>.
        </li>
        <li>You are responsible for damage to the villa or its contents caused during your stay, beyond normal wear.</li>
      </ul>

      <h2 style={section}>6. Reviews</h2>
      <p style={text}>
        A review you post shows your name, rating and comment to everyone. Do not post anything unlawful or anyone
        else&rsquo;s personal information; we may remove reviews that do.
      </p>

      <h2 style={section}>7. Our responsibility</h2>
      <p style={text}>
        We take reasonable care that the villas are safe and as described. We are not responsible for losses we could
        not reasonably foresee or control. Nothing in these terms limits rights you have under law that cannot be
        limited.
      </p>

      <h2 style={section}>8. Changes</h2>
      <p style={text}>
        We may update these terms and the house rules; the date at the top shows the latest version. A change never
        alters the price or the cancellation policy of a booking already made.
      </p>

      <h2 style={section}>9. Law</h2>
      <p style={text}>These terms are governed by the laws of the Republic of Indonesia.</p>

      <h2 style={section}>10. Contact</h2>
      <ContactLine />
    </PolicyPage>
  );
}

export function PrivacyPage() {
  return (
    <PolicyPage title="Privacy Policy">
      <p style={text}>
        {OPERATOR_NAME} operates {SITE_NAME} and decides how the personal data collected here is used. This policy says
        what we collect, why, who else handles it and for how long.
      </p>

      <h2 style={section}>What we collect</h2>
      <ul style={list}>
        <li>
          <strong>Your account:</strong> your name and email address, and your password, stored only as a one-way hash.
          If you sign in with Google, the id Google gives your account instead of a password.
        </li>
        <li>
          <strong>Your bookings:</strong> the villa, dates and number of guests; the lead guest&rsquo;s name, phone or
          WhatsApp number, nationality, arrival time and requests; what you paid and any refunds.
        </li>
        <li>
          <strong>What you write:</strong> messages about a booking, and reviews.
        </li>
        <li>
          <strong>From PayPal:</strong> the records of your payments and refunds, including any dispute you open with
          PayPal about a booking.
        </li>
        <li>
          <strong>Security records:</strong> to slow down attacks, the IP address of sign-in attempts and similar
          requests, with the account (or a scrambled form of the email address) they were for. They are kept for a
          short time, normally about a day. Our server logs record requests without your IP address or personal
          details.
        </li>
      </ul>
      <p style={text}>
        We never receive your card or bank details: PayPal handles them. We use no analytics or advertising trackers.
      </p>

      <h2 style={section}>Why we use it</h2>
      <ul style={list}>
        <li>To take and manage your booking, take payment, make refunds and prepare for your arrival.</li>
        <li>
          To email you what you need: your confirmation and receipt, check-in information, cancellations and refunds,
          and sign-in emails such as address checks and password resets. We send no marketing emails.
        </li>
        <li>To keep accounts and this website secure.</li>
        <li>To meet our legal, tax and accounting duties.</li>
      </ul>

      <h2 style={section}>Who handles it for us</h2>
      <ul style={list}>
        <li>PayPal: payments and refunds. PayPal&rsquo;s own privacy statement covers what you give PayPal.</li>
        <li>Resend: sends our emails.</li>
        <li>Neon: our database, in Singapore.</li>
        <li>Render: runs this website and its server (the server in Singapore).</li>
        <li>Cloudinary: stores and serves the villa photos. Your browser loads them from Cloudinary.</li>
        <li>Google Fonts: your browser loads this website&rsquo;s fonts from Google, which sees your IP address.</li>
        <li>Google sign-in: only if you choose to sign in with Google.</li>
        <li>Other booking sites we list the villas on: only which dates are booked, never who booked them.</li>
      </ul>
      <p style={text}>
        These providers may process data outside Indonesia, for example in Singapore or the United States. We do not
        sell your personal data.
      </p>

      <h2 style={section}>How long we keep it</h2>
      <ul style={list}>
        <li>Booking and payment records: as long as the law requires for tax and accounting.</li>
        <li>Your account: while you have it. To close it, write to us; we keep the booking and payment records above.</li>
        <li>
          The lead guest&rsquo;s details given for a booking that was never paid: deleted soon after its payment hold
          ends, unless a payment for it is still being checked with PayPal.
        </li>
        <li>Sign-in links and codes (address checks, password resets): deleted about a week after they stop working.</li>
        <li>Security records: a short time, normally about a day.</li>
      </ul>

      <h2 style={section}>Your browser</h2>
      <p style={text}>
        When you sign in, this website keeps your sign-in in your browser&rsquo;s local storage until you sign out.
        Signing in with Google uses a short-lived cookie. PayPal sets its own cookies when you pay. We use no advertising
        or analytics cookies.
      </p>

      <h2 style={section}>Your rights</h2>
      <p style={text}>
        You can ask us for a copy of your personal data, and ask us to correct or delete it. You may also have other
        rights under the data protection law that applies to you, including Indonesia&rsquo;s Personal Data Protection
        Law, such as the right to complain to the authority.
      </p>

      <h2 style={section}>Changes</h2>
      <p style={text}>We may update this policy. The date at the top shows the latest version.</p>

      <h2 style={section}>Contact</h2>
      <ContactLine />
    </PolicyPage>
  );
}
