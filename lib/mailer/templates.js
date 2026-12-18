// The emails the site sends, in English (guests read them). Each returns
// { subject, text, html }; every value shown in the HTML is escaped.

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// The link that opens a booking without signing in (PLAN P4-2): it works once,
// for `minutes`.
export const bookingAccessEmail = ({ bookingNumber, link, minutes }) => {
  const subject = `Your Sentilow booking ${bookingNumber}`;
  const intro = `You asked to see booking ${bookingNumber} on the Sentilow website.`;
  const howLong = `This link opens it once and works for ${minutes} minutes:`;
  const ignore = "If you did not ask for this, you can ignore this email.";
  const text = ["Hello,", "", intro, howLong, "", link, "", ignore, "", "Sentilow"].join("\n");
  const html = [
    "<p>Hello,</p>",
    `<p>${escapeHtml(intro)}<br>${escapeHtml(howLong)}</p>`,
    `<p><a href="${escapeHtml(link)}">View booking ${escapeHtml(bookingNumber)}</a></p>`,
    `<p>${escapeHtml(ignore)}</p>`,
    "<p>Sentilow</p>",
  ].join("\n");
  return { subject, text, html };
};
